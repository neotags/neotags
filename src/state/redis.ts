import { Redis } from "ioredis";
import type { Logger } from "pino";
import { sharedStateErrors, type SharedStateOp } from "../gateway/metrics.js";
import { Dedupe, type EventDedupe } from "../gateway/dedupe.js";
import type { SessionLock } from "../runs/manager.js";

// Shared state across replicas (docs/design/004-shared-state.md). Every call fails within OP_TIMEOUT_MS when Redis
// is down or slow, and the caller falls back to this Pod's own state: Redis never decides whether a question is answered.

export const OP_TIMEOUT_MS = 500;
// A TLS handshake can take longer than one command; commands still fail at once until it is done.
const CONNECT_TIMEOUT_MS = 2000;
export const DEDUPE_TTL_MS = 10 * 60_000;
export const SESSION_LOCK_TTL_MS = 60_000;
export const SESSION_LOCK_RENEW_MS = 20_000;

type Log = Pick<Logger, "info" | "warn">;

/** A client for `url` (redis:// or rediss:// for TLS) whose keys all start with `<bot>:`. */
export function createRedis(url: string, bot: string, log: Log): Redis {
  const client = new Redis(url, {
    keyPrefix: `${bot}:`,
    connectTimeout: CONNECT_TIMEOUT_MS,
    commandTimeout: OP_TIMEOUT_MS,
    // Fail at once while disconnected instead of queueing: a queued command would outlive its caller's fallback.
    enableOfflineQueue: false,
    maxRetriesPerRequest: 0,
  });
  // One line per outage, not one per reconnect attempt.
  let down = false;
  client.on("error", (err: Error) => {
    if (down) return;
    down = true;
    log.warn({ err: err.message }, "redis unavailable; using this pod's own state");
  });
  client.on("ready", () => {
    if (down) log.info("redis available again");
    down = false;
  });
  return client;
}

function fellBack(log: Log, op: SharedStateOp, err: unknown, what: string): void {
  sharedStateErrors[op]++;
  log.warn({ err: (err as Error)?.message ?? String(err), op }, `redis ${what} failed; using this pod's own state`);
}

/** Slack event dedupe across Pods: `SET slack:event:<id> <pod> NX PX`; this Pod's `Dedupe` while Redis fails. */
export class RedisDedupe implements EventDedupe {
  private local: Dedupe;

  constructor(
    private client: Redis,
    private pod: string,
    private log: Log,
    private ttlMs = DEDUPE_TTL_MS,
  ) {
    this.local = new Dedupe(ttlMs);
  }

  async isDuplicate(eventId: string): Promise<boolean> {
    // Recorded here too, so a retry to this Pod during an outage is still caught.
    const seenHere = this.local.isDuplicate(eventId);
    try {
      return (await this.client.set(`slack:event:${eventId}`, this.pod, "PX", this.ttlMs, "NX")) === null;
    } catch (err) {
      fellBack(this.log, "dedupe", err, "dedupe");
      return seenHere;
    }
  }

  async forget(eventId: string): Promise<void> {
    this.local.forget(eventId);
    try {
      await this.client.del(`slack:event:${eventId}`);
    } catch (err) {
      fellBack(this.log, "dedupe", err, "dedupe forget");
    }
  }
}

// Only the holder (the value is its run id) may extend or drop a lock.
const RENEW = `if redis.call("get", KEYS[1]) == ARGV[1] then return redis.call("pexpire", KEYS[1], ARGV[2]) else return 0 end`;
const RELEASE = `if redis.call("get", KEYS[1]) == ARGV[1] then return redis.call("del", KEYS[1]) else return 0 end`;

/**
 * One run per session across Pods: `SET session:<id> <runId> NX PX`, renewed while the run goes, so a killed holder's
 * lock expires within the TTL.
 */
export class RedisSessionLock implements SessionLock {
  private held = new Map<string, { runId: string; timer: NodeJS.Timeout }>();

  constructor(
    private client: Redis,
    private log: Log,
    private ttlMs = SESSION_LOCK_TTL_MS,
    private renewMs = SESSION_LOCK_RENEW_MS,
  ) {}

  async acquire(sessionId: string, runId: string): Promise<boolean> {
    try {
      if ((await this.client.set(`session:${sessionId}`, runId, "PX", this.ttlMs, "NX")) === null) return false;
    } catch (err) {
      // The run goes ahead under this Pod's own lock: at worst the session runs on two Pods at once. Held as if
      // granted, since a timed-out SET may still land; renewal and release only touch the key if it did.
      fellBack(this.log, "session_lock", err, "session lock");
    }
    const timer = setInterval(() => void this.renew(sessionId, runId), this.renewMs);
    timer.unref();
    this.held.set(sessionId, { runId, timer });
    return true;
  }

  private async renew(sessionId: string, runId: string): Promise<void> {
    try {
      const ok = await this.client.eval(RENEW, 1, `session:${sessionId}`, runId, this.ttlMs);
      if (ok !== 0) return;
      const h = this.held.get(sessionId);
      if (h?.runId !== runId) return;
      clearInterval(h.timer);
      this.held.delete(sessionId);
      this.log.warn({ session: sessionId, runId }, "session lock is not this run's (expired or never set); the run goes on");
    } catch (err) {
      fellBack(this.log, "session_lock", err, "session lock renewal");
    }
  }

  async release(sessionId: string, runId: string): Promise<void> {
    const h = this.held.get(sessionId);
    if (h?.runId !== runId) return;
    clearInterval(h.timer);
    this.held.delete(sessionId);
    try {
      await this.client.eval(RELEASE, 1, `session:${sessionId}`, runId);
    } catch (err) {
      // It expires within the TTL.
      fellBack(this.log, "session_lock", err, "session lock release");
    }
  }

  async releaseAll(): Promise<void> {
    await Promise.all([...this.held].map(([sessionId, h]) => this.release(sessionId, h.runId)));
  }
}
