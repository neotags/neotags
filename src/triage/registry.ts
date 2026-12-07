import type { Redis } from "ioredis";
import type { Logger } from "pino";
import { sharedStateErrors } from "../gateway/metrics.js";
import type { Rendered } from "./render.js";

/** One Slack message an alert firing was posted as: its channel and ts. */
export interface AlertThread {
  channel: string;
  ts: string;
}

/** Where the triage of a firing stands, as every thread shows it: replies are posted or updated to this. */
export interface Snapshot {
  /** Grows with each phase, so a reply posted from an older snapshot can tell it is behind. */
  seq: number;
  rendered: Rendered;
}

/** A thread and the bot's reply in it: a ts once posted, "posting" while one Pod is posting it. */
export interface ThreadState extends AlertThread {
  reply?: string;
}

/**
 * The threads of each firing (one alert can post to several channels) and who analyses it: one Pod claims the
 * firing and runs the triage once; every thread gets the same replies. Redis across Pods, this Pod's memory without.
 */
export interface TriageRegistry {
  /** Adds a thread to the firing (idempotent). */
  join(firing: string, thread: AlertThread): Promise<void>;
  /** True for the one caller that is to run this firing's triage. */
  claim(firing: string): Promise<boolean>;
  threads(firing: string): Promise<ThreadState[]>;
  /** True for the one caller that is to post the reply in this thread. */
  claimReply(firing: string, thread: AlertThread): Promise<boolean>;
  setReply(firing: string, thread: AlertThread, replyTs: string): Promise<void>;
  /** Gives up a claimed reply that couldn't be posted, so a later fan-out claims and posts it again. */
  releaseReply(firing: string, thread: AlertThread): Promise<void>;
  publish(firing: string, s: Snapshot): Promise<void>;
  snapshot(firing: string): Promise<Snapshot | undefined>;
  /** Records that this message carries `o2_alert` metadata: it is triaged by that, never parsed as text. */
  markExact(thread: AlertThread): Promise<void>;
  isExact(thread: AlertThread): Promise<boolean>;
  /**
   * When a text alert's posts started: `atUs` for the first post of `key` in a window of `windowMs`, the first one's
   * time for any later post in it. Posts of one window are one firing.
   */
  firstSeen(key: string, atUs: number, windowMs: number): Promise<number>;
}

/** How long a firing's threads, replies and snapshot are kept: longer than a triage, shorter than a re-fire's TTL. */
export const REGISTRY_TTL_MS = 24 * 3600_000;
export const POSTING = "posting";
/** How long an exact mark is kept: past any delay between a message's event and its metadata event. */
export const EXACT_TTL_MS = 10 * 60_000;

const threadId = (t: AlertThread) => `${t.channel}/${t.ts}`;

interface Entry {
  claimed: boolean;
  threads: Map<string, ThreadState>;
  snapshot?: Snapshot;
  expires: number;
}

/** This Pod's registry: one replica, tests, and the fallback while Redis fails. */
export class MemoryTriageRegistry implements TriageRegistry {
  private firings = new Map<string, Entry>();
  private exact = new Map<string, number>();
  private seen = new Map<string, { atUs: number; expires: number }>();

  constructor(
    private ttlMs = REGISTRY_TTL_MS,
    private now: () => number = Date.now,
  ) {}

  private entry(firing: string): Entry {
    const t = this.now();
    for (const [k, e] of this.firings) if (e.expires <= t) this.firings.delete(k);
    let e = this.firings.get(firing);
    if (!e) {
      e = { claimed: false, threads: new Map(), expires: t + this.ttlMs };
      this.firings.set(firing, e);
    }
    return e;
  }

  async join(firing: string, thread: AlertThread): Promise<void> {
    const e = this.entry(firing);
    if (!e.threads.has(threadId(thread))) e.threads.set(threadId(thread), { ...thread });
  }

  async claim(firing: string): Promise<boolean> {
    const e = this.entry(firing);
    if (e.claimed) return false;
    e.claimed = true;
    return true;
  }

  async threads(firing: string): Promise<ThreadState[]> {
    return [...this.entry(firing).threads.values()].map((t) => ({ ...t }));
  }

  async claimReply(firing: string, thread: AlertThread): Promise<boolean> {
    const t = this.entry(firing).threads.get(threadId(thread));
    if (!t || t.reply) return false;
    t.reply = POSTING;
    return true;
  }

  async setReply(firing: string, thread: AlertThread, replyTs: string): Promise<void> {
    const t = this.entry(firing).threads.get(threadId(thread));
    if (t) t.reply = replyTs;
  }

  async releaseReply(firing: string, thread: AlertThread): Promise<void> {
    const t = this.entry(firing).threads.get(threadId(thread));
    if (t?.reply === POSTING) delete t.reply;
  }

  async publish(firing: string, s: Snapshot): Promise<void> {
    this.entry(firing).snapshot = s;
  }

  async snapshot(firing: string): Promise<Snapshot | undefined> {
    return this.entry(firing).snapshot;
  }

  async markExact(thread: AlertThread): Promise<void> {
    this.exact.set(threadId(thread), this.now() + EXACT_TTL_MS);
  }

  async isExact(thread: AlertThread): Promise<boolean> {
    const t = this.now();
    for (const [k, exp] of this.exact) if (exp <= t) this.exact.delete(k);
    return this.exact.has(threadId(thread));
  }

  async firstSeen(key: string, atUs: number, windowMs: number): Promise<number> {
    const t = this.now();
    for (const [k, s] of this.seen) if (s.expires <= t) this.seen.delete(k);
    const s = this.seen.get(key);
    if (s) return s.atUs;
    this.seen.set(key, { atUs, expires: t + windowMs });
    return atUs;
  }
}

/**
 * The registry on Redis: `triage:claim:<firing>` (SET NX), `triage:threads:<firing>` and `triage:replies:<firing>`
 * (hashes by `<channel>/<ts>`; a reply is claimed with HSETNX), `triage:snapshot:<firing>`, all expiring after
 * REGISTRY_TTL_MS; `triage:exact:<channel>/<ts>` (EXACT_TTL_MS) and `triage:seen:<key>` (SET NX, the window). While
 * Redis fails, this Pod's own registry answers: a firing may then be analysed twice, never not at all.
 */
export class RedisTriageRegistry implements TriageRegistry {
  private local: MemoryTriageRegistry;

  constructor(
    private client: Redis,
    private log: Pick<Logger, "warn">,
    private ttlMs = REGISTRY_TTL_MS,
  ) {
    this.local = new MemoryTriageRegistry(ttlMs);
  }

  /** The client's commandTimeout (createRedis) bounds each command; a failure falls back to this Pod's registry. */
  private async op<T>(what: string, redis: () => Promise<T>, local: () => Promise<T>): Promise<T> {
    try {
      return await redis();
    } catch (err) {
      sharedStateErrors.triage++;
      this.log.warn({ err: (err as Error)?.message ?? String(err), op: "triage" }, `redis triage ${what} failed; using this pod's own state`);
      return local();
    }
  }

  private keys(firing: string) {
    return { claim: `triage:claim:${firing}`, threads: `triage:threads:${firing}`, replies: `triage:replies:${firing}`, snapshot: `triage:snapshot:${firing}` };
  }

  join(firing: string, thread: AlertThread): Promise<void> {
    const k = this.keys(firing);
    return this.op(
      "join",
      async () => {
        await this.client.multi().hsetnx(k.threads, threadId(thread), JSON.stringify(thread)).pexpire(k.threads, this.ttlMs).exec();
      },
      () => this.local.join(firing, thread),
    );
  }

  claim(firing: string): Promise<boolean> {
    return this.op(
      "claim",
      async () => (await this.client.set(this.keys(firing).claim, "1", "PX", this.ttlMs, "NX")) === "OK",
      () => this.local.claim(firing),
    );
  }

  threads(firing: string): Promise<ThreadState[]> {
    const k = this.keys(firing);
    return this.op(
      "threads",
      async () => {
        const [threads, replies] = await Promise.all([this.client.hgetall(k.threads), this.client.hgetall(k.replies)]);
        return Object.entries(threads).map(([id, json]) => {
          const t = JSON.parse(json) as AlertThread;
          const reply = replies[id];
          return { channel: t.channel, ts: t.ts, ...(reply && { reply }) };
        });
      },
      () => this.local.threads(firing),
    );
  }

  claimReply(firing: string, thread: AlertThread): Promise<boolean> {
    const k = this.keys(firing);
    return this.op(
      "claim reply",
      async () => {
        const [[, set] = []] = (await this.client.multi().hsetnx(k.replies, threadId(thread), POSTING).pexpire(k.replies, this.ttlMs).exec()) ?? [];
        return set === 1;
      },
      () => this.local.claimReply(firing, thread),
    );
  }

  setReply(firing: string, thread: AlertThread, replyTs: string): Promise<void> {
    const k = this.keys(firing);
    return this.op(
      "set reply",
      async () => {
        await this.client.multi().hset(k.replies, threadId(thread), replyTs).pexpire(k.replies, this.ttlMs).exec();
      },
      () => this.local.setReply(firing, thread, replyTs),
    );
  }

  // Only the caller that claimed the reply holds POSTING, so it can drop the field without checking it first.
  releaseReply(firing: string, thread: AlertThread): Promise<void> {
    return this.op(
      "release reply",
      async () => {
        await this.client.hdel(this.keys(firing).replies, threadId(thread));
      },
      () => this.local.releaseReply(firing, thread),
    );
  }

  publish(firing: string, s: Snapshot): Promise<void> {
    return this.op(
      "publish",
      async () => {
        await this.client.set(this.keys(firing).snapshot, JSON.stringify(s), "PX", this.ttlMs);
      },
      () => this.local.publish(firing, s),
    );
  }

  snapshot(firing: string): Promise<Snapshot | undefined> {
    return this.op(
      "snapshot",
      async () => {
        const v = await this.client.get(this.keys(firing).snapshot);
        return v ? (JSON.parse(v) as Snapshot) : undefined;
      },
      () => this.local.snapshot(firing),
    );
  }

  markExact(thread: AlertThread): Promise<void> {
    return this.op(
      "mark exact",
      async () => {
        await this.client.set(`triage:exact:${threadId(thread)}`, "1", "PX", EXACT_TTL_MS);
      },
      () => this.local.markExact(thread),
    );
  }

  isExact(thread: AlertThread): Promise<boolean> {
    return this.op(
      "is exact",
      async () => (await this.client.exists(`triage:exact:${threadId(thread)}`)) === 1,
      () => this.local.isExact(thread),
    );
  }

  firstSeen(key: string, atUs: number, windowMs: number): Promise<number> {
    const k = `triage:seen:${key}`;
    return this.op(
      "first seen",
      async () => {
        if ((await this.client.set(k, String(atUs), "PX", windowMs, "NX")) === "OK") return atUs;
        const v = Number(await this.client.get(k));
        return Number.isFinite(v) && v > 0 ? v : atUs;
      },
      () => this.local.firstSeen(key, atUs, windowMs),
    );
  }
}
