import { randomUUID } from "node:crypto";
import { Redis } from "ioredis";
import { afterAll, describe, expect, it } from "vitest";
import { loadConfig } from "../src/config/index.js";
import { sharedStateErrors } from "../src/entries/metrics.js";
import { RunManager, type RunHandle, type RunManagerOptions, type SessionLock } from "../src/runs/manager.js";
import type { AgentRunner, RunContext, RunInput, RunOutcome } from "../src/runs/types.js";
import { createRedis, RedisDedupe, RedisSessionLock, SESSION_LOCK_RENEW_MS, SESSION_LOCK_TTL_MS } from "../src/state/redis.js";
import { RedisTriageRegistry } from "../src/triage/registry.js";

// Against a real Redis or Valkey: NEOTAGS_TEST_REDIS_URL (CI runs one as a service), e.g.
// docker run --rm -p 127.0.0.1:6379:6379 valkey/valkey:8.1-alpine; NEOTAGS_TEST_REDIS_URL=redis://127.0.0.1:6379
const url = process.env.NEOTAGS_TEST_REDIS_URL;
const quiet = { info: () => {}, warn: () => {} };
const clients: Redis[] = [];
afterAll(() => clients.forEach((c) => c.disconnect()));

async function until(cond: () => boolean | Promise<boolean>, timeoutMs = 2000): Promise<void> {
  const end = Date.now() + timeoutMs;
  while (!(await cond())) {
    if (Date.now() > end) throw new Error("timed out");
    await new Promise((r) => setTimeout(r, 10));
  }
}

/** One "Pod"'s client, connected (commands sent before that fail: there is no offline queue). */
async function client(bot: string): Promise<Redis> {
  const c = createRedis(url!, bot, quiet);
  clients.push(c);
  await until(() => c.status === "ready");
  return c;
}
/** Every test gets its own bot prefix. */
const bot = () => `t${randomUUID().slice(0, 8)}`;

function controlled() {
  const pending: { input: RunInput; ctx: RunContext; finish: (o: RunOutcome) => void }[] = [];
  const runner: AgentRunner = {
    run: (input, ctx) =>
      new Promise<RunOutcome>((resolve, reject) => {
        pending.push({ input, ctx, finish: resolve });
        ctx.signal.addEventListener("abort", () => reject(new Error("aborted")), { once: true });
      }),
  };
  return { runner, pending };
}
const done: RunOutcome = { state: "done", answer: "ok", steps: 1, toolCalls: 0, usage: { inputTokens: 1, outputTokens: 1 } };

const managerOptions = (runner: AgentRunner, sessionLock: SessionLock): RunManagerOptions => ({
  runner,
  concurrency: 4,
  perUserPerHour: 100,
  maxSteps: 30,
  maxInputTokens: 100_000,
  wallClockSec: { o2: 600, slack: 360, job: 600, triage: 600 },
  finalReserveSec: 90,
  sessionLock,
  lockRetryMs: 50,
});
const manager = (runner: AgentRunner, sessionLock: SessionLock) => new RunManager(managerOptions(runner, sessionLock));

function submit(m: RunManager, sessionId: string): RunHandle {
  const r = m.submit({ source: "o2", sessionId, question: "why?" });
  if (!r.ok) throw new Error(r.code);
  return r.run;
}

describe("redis config", () => {
  const load = (yaml: string, env: Record<string, string> = {}) =>
    loadConfig({ SLACK_BOT_TOKEN: "x", SLACK_SIGNING_SECRET: "y", NEOTAGS_CONFIG: "f", ...env }, () => yaml);

  it("is off unless configured", () => {
    expect(load("").secrets.redisUrl).toBeUndefined();
  });

  it("reads the URL from the env var it names", () => {
    expect(load("redis:\n  urlFromEnv: REDIS_URL\n", { REDIS_URL: "rediss://:pw@redis.example.com:6379" }).secrets.redisUrl).toBe("rediss://:pw@redis.example.com:6379");
    expect(() => load("redis:\n  urlFromEnv: REDIS_URL\n")).toThrow("missing required env var REDIS_URL");
  });

  it("locks for 60s, renewed every 20s", () => {
    expect([SESSION_LOCK_TTL_MS, SESSION_LOCK_RENEW_MS]).toEqual([60_000, 20_000]);
  });
});

it.runIf(process.env.CI)("has a Redis in CI", () => {
  expect(url, "NEOTAGS_TEST_REDIS_URL").toBeTruthy();
});

describe.runIf(url)("shared state on Redis", () => {
  it("handles an event once across two Pods, and again after forget", async () => {
    const b = bot();
    const pod1 = new RedisDedupe((await client(b)), "pod-1", quiet);
    const pod2 = new RedisDedupe((await client(b)), "pod-2", quiet);
    expect(await pod1.isDuplicate("Ev1")).toBe(false);
    expect(await pod2.isDuplicate("Ev1")).toBe(true);
    const raw = new Redis(url!);
    clients.push(raw);
    expect(await raw.get(`${b}:slack:event:Ev1`)).toBe("pod-1");
    expect(await raw.pttl(`${b}:slack:event:Ev1`)).toBeGreaterThan(9 * 60_000);

    await pod2.forget("Ev1");
    expect(await pod1.isDuplicate("Ev1")).toBe(false);
    expect(await pod2.isDuplicate("Ev1")).toBe(true);
  });

  it("runs a session on one Pod at a time; the other waits its turn", async () => {
    const b = bot();
    const a = controlled();
    const c = controlled();
    const m1 = manager(a.runner, new RedisSessionLock((await client(b)), quiet));
    const m2 = manager(c.runner, new RedisSessionLock((await client(b)), quiet));
    const r1 = submit(m1, "s1");
    const r2 = submit(m2, "s1");
    await until(() => a.pending.length + c.pending.length === 1);
    // Several retries go by: the second is still waiting.
    await new Promise((r) => setTimeout(r, 200));
    expect(a.pending.length + c.pending.length).toBe(1);
    const [first, second, firstPod, secondPod] = a.pending.length ? [r1, r2, a, c] : [r2, r1, c, a];
    expect([first.state, second.state]).toEqual(["running", "queued"]);

    firstPod.pending[0]!.finish(done);
    await first.result;
    await until(() => second.state === "running");
    secondPod.pending[0]!.finish(done);
    expect((await second.result).state).toBe("done");
  });

  it("keeps a running holder's lock past its TTL, and frees a killed holder's within it", async () => {
    const b = bot();
    const holderClient = await client(b);
    const holder = new RedisSessionLock(holderClient, quiet, 600, 200);
    const other = new RedisSessionLock((await client(b)), quiet, 600, 200);
    expect(await holder.acquire("s1", "run-a")).toBe(true);
    await new Promise((r) => setTimeout(r, 900));
    expect(await other.acquire("s1", "run-b")).toBe(false);

    holderClient.disconnect(); // killed: no release, no renewal
    const killed = Date.now();
    await until(() => other.acquire("s1", "run-b"), 2000);
    expect(Date.now() - killed).toBeLessThan(600 + 200);
    // Stops the dead holder's renewals, whose failures would count in later tests.
    await holder.releaseAll();
    await other.releaseAll();
  });

  it("releases only its own lock", async () => {
    const b = bot();
    const raw = new Redis(url!);
    clients.push(raw);
    const a = new RedisSessionLock((await client(b)), quiet, 200, 60_000);
    const c = new RedisSessionLock((await client(b)), quiet, 200, 60_000);
    expect(await a.acquire("s1", "run-a")).toBe(true);
    await c.release("s1", "run-a");
    await a.release("s1", "run-x");
    expect(await raw.get(`${b}:session:s1`)).toBe("run-a");

    // a's lock expires unrenewed and c takes it; a's late release must not drop c's.
    await until(async () => (await raw.get(`${b}:session:s1`)) === null);
    expect(await c.acquire("s1", "run-c")).toBe(true);
    await a.release("s1", "run-a");
    expect(await raw.get(`${b}:session:s1`)).toBe("run-c");
  });

  it("releases every lock it holds on shutdown", async () => {
    const b = bot();
    const a = new RedisSessionLock((await client(b)), quiet);
    const c = new RedisSessionLock((await client(b)), quiet);
    expect(await a.acquire("s1", "r1")).toBe(true);
    expect(await a.acquire("s2", "r2")).toBe(true);
    await a.releaseAll();
    expect([await c.acquire("s1", "r3"), await c.acquire("s2", "r4")]).toEqual([true, true]);
    await c.releaseAll();
  });

  it("falls back and counts when Redis is too slow", async () => {
    const b = bot();
    const admin = new Redis(url!);
    clients.push(admin);
    const dedupe = new RedisDedupe((await client(b)), "pod-1", quiet);
    const lock = new RedisSessionLock((await client(b)), quiet);
    await dedupe.isDuplicate("warm-up");
    const before = { ...sharedStateErrors };
    await admin.call("CLIENT", "PAUSE", "1000", "WRITE");
    const t = Date.now();
    const [seen, locked] = await Promise.all([dedupe.isDuplicate("Ev1"), lock.acquire("s1", "r1")]);
    expect([seen, locked]).toEqual([false, true]);
    expect(Date.now() - t).toBeLessThan(800);
    await admin.call("CLIENT", "UNPAUSE");
    expect(sharedStateErrors.dedupe - before.dedupe).toBe(1);
    expect(sharedStateErrors.session_lock - before.session_lock).toBe(1);

    // The timed-out SET lands once the pause ends; the run that went ahead still releases it.
    await until(async () => (await admin.get(`${b}:session:s1`)) === "r1");
    await lock.release("s1", "r1");
    expect(await admin.get(`${b}:session:s1`)).toBeNull();
  });

  it("stops renewing a lock that is no longer its run's, and says so once", async () => {
    const b = bot();
    const raw = new Redis(url!);
    clients.push(raw);
    const warnings: unknown[] = [];
    const lock = new RedisSessionLock(await client(b), { info: () => {}, warn: (...a: unknown[]) => void warnings.push(a) }, 60_000, 50);
    expect(await lock.acquire("s1", "r1")).toBe(true);
    await raw.set(`${b}:session:s1`, "r2"); // expired and taken by another Pod's run
    await new Promise((r) => setTimeout(r, 300));
    expect(warnings).toHaveLength(1);
    await lock.release("s1", "r1");
    expect(await raw.get(`${b}:session:s1`)).toBe("r2");
  });

  it("lets one Pod triage a firing and one post each thread's reply; every Pod sees the threads, the snapshot and the memory", async () => {
    const b = bot();
    const pod1 = new RedisTriageRegistry(await client(b), quiet);
    const pod2 = new RedisTriageRegistry(await client(b), quiet);
    const c1 = { channel: "C1", ts: "1.1" };
    const c2 = { channel: "C2", ts: "2.2" };
    await pod1.join("f1", c1);
    await pod2.join("f1", c2);
    await pod2.join("f1", c2);
    expect([await pod1.claim("f1"), await pod2.claim("f1")]).toEqual([true, false]);
    expect([await pod2.claimReply("f1", c1), await pod1.claimReply("f1", c1)]).toEqual([true, false]);
    await pod2.setReply("f1", c1, "1.5");
    const threads = await pod1.threads("f1");
    expect(threads.sort((x, y) => x.channel.localeCompare(y.channel))).toEqual([{ ...c1, reply: "1.5" }, c2]);
    // A post that failed gives its claim up: another try can claim it.
    expect(await pod1.claimReply("f1", c2)).toBe(true);
    await pod1.releaseReply("f1", c2);
    expect(await pod2.claimReply("f1", c2)).toBe(true);
    await pod1.publish("f1", { seq: 2, rendered: { text: "t", blocks: [] } });
    expect(await pod2.snapshot("f1")).toEqual({ seq: 2, rendered: { text: "t", blocks: [] } });
    expect(await pod2.snapshot("f2")).toBeUndefined();
    // A follow-up on any Pod finds what the triage left for it.
    const alert = { identity: "o2" as const, channel: "C1", ts: "1.1", org: "default", alertId: "a", alertName: "A", groupKey: "", groupLabels: {}, firingStartedAt: 1, status: "firing" as const, priority: null, refireCount: 0, baseUrl: "https://o2.example.com", edited: false };
    const memory = { v: 1 as const, record: "triage/2026-12-06/a-0123456789abcdef", alert, evidence: [{ id: "E1", server: "o2", tool: "SearchSQL", args: {} }] };
    await pod1.remember("f1", memory);
    expect(await pod2.memory("f1")).toEqual(memory);
    expect(await pod2.memory("f2")).toBeUndefined();
    const raw = new Redis(url!);
    clients.push(raw);
    expect(await raw.pttl(`${b}:triage:replies:f1`)).toBeGreaterThan(23 * 3600_000);
    expect(await raw.pttl(`${b}:triage:memory:f1`)).toBeGreaterThan(23 * 3600_000);
  });

  it("shares exact marks and a text alert's first post across Pods, and opens a new window after it", async () => {
    const b = bot();
    const pod1 = new RedisTriageRegistry(await client(b), quiet);
    const pod2 = new RedisTriageRegistry(await client(b), quiet);
    await pod1.markExact({ channel: "C1", ts: "1.1" });
    expect([await pod2.isExact({ channel: "C1", ts: "1.1" }), await pod2.isExact({ channel: "C1", ts: "1.2" })]).toEqual([true, false]);
    expect(await pod1.firstSeen("k", 100, 300)).toBe(100);
    expect(await pod2.firstSeen("k", 200, 300)).toBe(100);
    // Redis expires the key on its own clock: fake timers can't advance it.
    await new Promise((r) => setTimeout(r, 400));
    expect(await pod2.firstSeen("k", 300, 300)).toBe(300);
  });

  it("lets the first firing of an alert lead its burst on any Pod, shares its members and mark, and ends it on close or after its window", async () => {
    const b = bot();
    const pod1 = new RedisTriageRegistry(await client(b), quiet);
    const pod2 = new RedisTriageRegistry(await client(b), quiet);
    const m = (firing: string) => ({ firing, channel: "C1", groupKey: `pod=${firing}`, labels: { pod: firing } });
    expect(await pod1.joinBurst("default/A1", m("f1"), 300)).toBe("f1");
    expect(await pod2.joinBurst("default/A1", m("f2"), 300)).toBe("f1");
    expect(await pod2.joinBurst("default/A2", m("g1"), 300)).toBe("g1");
    expect(await pod2.burst("f1")).toEqual({ members: [m("f1"), m("f2")], gathered: false });
    await pod1.gathered("f1", "https://example.slack.com/archives/C1/p1");
    expect(await pod2.burst("f1")).toEqual({ members: [m("f1"), m("f2")], gathered: true, link: "https://example.slack.com/archives/C1/p1" });
    await pod2.gathered("g1", undefined);
    expect(await pod1.burst("g1")).toEqual({ members: [m("g1")], gathered: true });
    // Only the leader ends its burst early.
    await pod2.closeBurst("default/A2", "f1");
    expect(await pod1.joinBurst("default/A2", m("g2"), 300)).toBe("g1");
    await pod2.closeBurst("default/A2", "g1");
    expect(await pod1.joinBurst("default/A2", m("g3"), 300)).toBe("g3");
    // Redis expires the key on its own clock: fake timers can't advance it.
    await new Promise((r) => setTimeout(r, 400));
    expect(await pod2.joinBurst("default/A1", m("f3"), 300)).toBe("f3");
  });
});

describe("shared state without a reachable Redis", () => {
  // Nothing listens on port 1: every call fails at once.
  const down = () => {
    const c = createRedis("redis://127.0.0.1:1", bot(), quiet);
    clients.push(c);
    return c;
  };

  it("dedupes on this Pod only, and counts it", async () => {
    const before = sharedStateErrors.dedupe;
    const d = new RedisDedupe(down(), "pod-1", quiet);
    expect(await d.isDuplicate("Ev1")).toBe(false);
    expect(await d.isDuplicate("Ev1")).toBe(true);
    await d.forget("Ev1");
    expect(await d.isDuplicate("Ev1")).toBe(false);
    expect(sharedStateErrors.dedupe - before).toBe(4);
  });

  it("keeps one run per session on this Pod, and counts it", async () => {
    const before = sharedStateErrors.session_lock;
    const { runner, pending } = controlled();
    const m = manager(runner, new RedisSessionLock(down(), quiet));
    const r1 = submit(m, "s1");
    const r2 = submit(m, "s1");
    await until(() => r1.state === "running");
    expect(r2.state).toBe("queued");
    pending[0]!.finish(done);
    await until(() => r2.state === "running");
    pending[1]!.finish(done);
    expect((await r2.result).state).toBe("done");
    // Two acquires and their releases.
    expect(sharedStateErrors.session_lock - before).toBe(4);
  });

  it("triages on this Pod alone, and counts it", async () => {
    const before = sharedStateErrors.triage;
    const r = new RedisTriageRegistry(down(), quiet);
    await r.join("f1", { channel: "C1", ts: "1.1" });
    expect([await r.claim("f1"), await r.claim("f1")]).toEqual([true, false]);
    expect(await r.threads("f1")).toEqual([{ channel: "C1", ts: "1.1" }]);
    expect(sharedStateErrors.triage - before).toBe(4);
  });
});

describe("RunManager with a shared session lock", () => {
  it("drops the lock of a run cancelled while it was asking for it", async () => {
    let grant!: (got: boolean) => void;
    const released: string[] = [];
    const lock: SessionLock = {
      acquire: () => new Promise<boolean>((r) => (grant = r)),
      release: async (_s: string, runId: string) => void released.push(runId),
      releaseAll: async () => {},
    };
    const { runner, pending } = controlled();
    const m = manager(runner, lock);
    const run = submit(m, "s1");
    expect(run.cancel()).toBe(true);
    grant(true);
    expect((await run.result).state).toBe("cancelled");
    await until(() => released.length === 1);
    expect(released).toEqual([run.id]);
    expect(pending).toHaveLength(0);
  });

  it("fails a run whose start throws after the lock, instead of an unhandled rejection", async () => {
    const lock: SessionLock = { acquire: async () => true, release: async () => {}, releaseAll: async () => {} };
    const { runner } = controlled();
    const m = new RunManager({
      ...managerOptions(runner, lock),
      // Read in start(), once the lock is granted.
      get botName(): string {
        throw new Error("boom");
      },
    });
    expect((await submit(m, "s1").result).state).toBe("failed");
  });

  it("counts a run asking for the lock as holding its slot", async () => {
    let grant!: (got: boolean) => void;
    const lock: SessionLock = {
      acquire: () => new Promise<boolean>((r) => (grant = r)),
      release: async () => {},
      releaseAll: async () => {},
    };
    const { runner, pending } = controlled();
    const m = new RunManager({ ...managerOptions(runner, lock), concurrency: 1 });
    submit(m, "s1");
    expect(m.stats()).toEqual({ running: 1, queued: 0 });
    expect(m.wouldQueue("s2")).toBe(true);
    grant(true);
    await until(() => pending.length === 1);
    expect(m.stats()).toEqual({ running: 1, queued: 0 });
    pending[0]!.finish(done);
  });
});
