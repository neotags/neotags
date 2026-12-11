import type { ServerResponse } from "node:http";
import type { AddressInfo } from "node:net";
import { afterEach, describe, expect, it } from "vitest";
import { createPortServer, type PortServer } from "../src/entries/http.js";
import { createMetrics } from "../src/entries/metrics.js";
import { RunManager } from "../src/runs/manager.js";
import type { AgentRunner, RunInput, RunOutcome } from "../src/runs/types.js";
import { Slots } from "../src/sandbox/slots.js";

/** Runs that never finish on their own; enough to hold them running or queued. */
const runner: AgentRunner = {
  run: (_input, ctx) => new Promise<RunOutcome>((_, reject) => ctx.signal.addEventListener("abort", () => reject(new Error("aborted")), { once: true })),
};

const manager = (concurrency = 1) =>
  new RunManager({
    runner,
    concurrency,
    selfLimited: ["job"],
    perUserPerHour: 100,
    maxSteps: 30,
    maxInputTokens: 100_000,
    wallClockSec: { o2: 600, slack: 360, job: 600, triage: 600 },
    finalReserveSec: 90,
    abortGraceMs: 50,
  });

const q = (sessionId: string, extra: Partial<RunInput> = {}): RunInput => ({ source: "o2", sessionId, question: "why?", ...extra });

/** The samples of a metrics page, `name{labels}` to value. */
function samples(page: string): Record<string, number> {
  const out: Record<string, number> = {};
  for (const line of page.split("\n")) {
    if (!line || line.startsWith("#")) continue;
    const m = /^(\S+) (\d+)$/.exec(line);
    if (!m) throw new Error(`not a sample: ${line}`);
    out[m[1]!] = Number(m[2]);
  }
  return out;
}

const managers: RunManager[] = [];
let servers: PortServer[] = [];
afterEach(async () => {
  await Promise.all(managers.splice(0).map((m) => m.drain(0)));
  await Promise.all(servers.map((s) => s.close(0)));
  servers = [];
});

describe("metrics", () => {
  it("is all zeros, with the capacities, when nothing runs", () => {
    const runs = manager(4);
    const page = createMetrics({ runs, capacity: 4, jobSlots: new Slots(2), draining: () => false })();
    expect(samples(page)).toEqual({
      'neotags_runs{pool="agent",state="running"}': 0,
      'neotags_runs{pool="agent",state="queued"}': 0,
      'neotags_runs{pool="job",state="running"}': 0,
      'neotags_runs{pool="job",state="queued"}': 0,
      'neotags_run_capacity{pool="agent"}': 4,
      'neotags_run_capacity{pool="job"}': 2,
      neotags_draining: 0,
      'neotags_shared_state_errors_total{op="dedupe"}': 0,
      'neotags_shared_state_errors_total{op="session_lock"}': 0,
      'neotags_shared_state_errors_total{op="triage"}': 0,
    });
    expect(page).toContain("# TYPE neotags_shared_state_errors_total counter");
    expect(page.endsWith("\n")).toBe(true);
  });

  it("has an empty job pool without jobsApi", () => {
    const s = samples(createMetrics({ runs: manager(), capacity: 1, draining: () => false })());
    expect(s['neotags_run_capacity{pool="job"}']).toBe(0);
    expect(s['neotags_runs{pool="job",state="running"}']).toBe(0);
  });

  it("counts running and queued runs of both pools", async () => {
    const runs = manager(1);
    managers.push(runs);
    const slots = new Slots(1);
    runs.submit(q("s1"));
    runs.submit(q("s2"));
    // A routine's run holds a job slot, not one of the agent pool.
    runs.submit(q("job:r:p", { source: "job" }));
    await slots.acquire(1000);
    const waiting = slots.acquire(10_000).catch(() => {});
    const s = samples(createMetrics({ runs, capacity: 1, jobSlots: slots, draining: () => false })());
    expect(s['neotags_runs{pool="agent",state="running"}']).toBe(1);
    expect(s['neotags_runs{pool="agent",state="queued"}']).toBe(1);
    expect(s['neotags_runs{pool="job",state="running"}']).toBe(1);
    expect(s['neotags_runs{pool="job",state="queued"}']).toBe(1);
    slots.release();
    await waiting;
    slots.release();
  });

  it("shows the drain", () => {
    let draining = false;
    const metrics = createMetrics({ runs: manager(), capacity: 1, draining: () => draining });
    expect(samples(metrics()).neotags_draining).toBe(0);
    draining = true;
    expect(samples(metrics()).neotags_draining).toBe(1);
  });

  it("names no session or user", () => {
    const runs = manager(1);
    managers.push(runs);
    runs.submit(q("session-1234", { user: "someone@example.com" }));
    runs.submit(q("session-5678", { user: "other@example.com" }));
    const page = createMetrics({ runs, capacity: 1, draining: () => false })();
    expect(page).not.toMatch(/session-|example\.com|why\?/);
  });
});

describe("GET /metrics on the port server", () => {
  async function serve() {
    let draining = false;
    const route = async (_req: unknown, res: ServerResponse) => void res.writeHead(200).end("route");
    const server = createPortServer({
      routes: { "/internal/": route },
      log: { error: () => {} },
      name: "test",
      metrics: createMetrics({ runs: manager(), capacity: 1, draining: () => draining }),
    });
    servers.push(server);
    await server.listen(0, "127.0.0.1");
    const url = `http://127.0.0.1:${(server.server.address() as AddressInfo).port}`;
    return {
      url,
      drain: () => {
        draining = true;
        server.drain();
      },
    };
  }

  it("answers without a key, in the text format", async () => {
    const { url } = await serve();
    const res = await fetch(`${url}/metrics`);
    expect(res.status).toBe(200);
    expect(res.headers.get("content-type")).toBe("text/plain; version=0.0.4; charset=utf-8");
    expect(samples(await res.text()).neotags_draining).toBe(0);
  });

  it("keeps answering /metrics and /healthz while draining; routes get 503", async () => {
    const { url, drain } = await serve();
    drain();
    const metrics = await fetch(`${url}/metrics`);
    expect(samples(await metrics.text()).neotags_draining).toBe(1);
    expect((await fetch(`${url}/healthz`)).status).toBe(200);
    const routed = await fetch(`${url}/internal/v1/runs`, { method: "POST" });
    expect(routed.status).toBe(503);
    expect(routed.headers.get("retry-after")).toBe("5");
    expect(routed.headers.get("connection")).toBe("close");
    expect(await routed.json()).toEqual({ detail: { code: "shutting_down", message: "shutting down; ask again" } });
    expect((await fetch(`${url}/nope`)).status).toBe(404);
  });

  it("is 404 without metrics", async () => {
    const server = createPortServer({ routes: {}, log: { error: () => {} }, name: "test" });
    servers.push(server);
    await server.listen(0, "127.0.0.1");
    const res = await fetch(`http://127.0.0.1:${(server.server.address() as AddressInfo).port}/metrics`);
    expect(res.status).toBe(404);
  });
});
