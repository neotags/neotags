import { pino } from "pino";
import { describe, expect, it } from "vitest";
import { MemoryArtifactStore } from "../src/artifacts/index.js";
import { loadConfig } from "../src/config/index.js";
import { MemoryTriageRegistry } from "../src/triage/registry.js";
import type { RunHandle, SubmitResult } from "../src/runs/manager.js";
import type { RunInput, RunObserver, RunResult } from "../src/runs/types.js";
import { parseAlertEvent, type AlertEvent } from "../src/triage/event.js";
import { Ledger, logsLink } from "../src/triage/ledger.js";
import type { TriageOutput } from "../src/triage/output.js";
import { renderTriage, type Rendered } from "../src/triage/render.js";
import { recordKey, TriageService, type TriageSlack } from "../src/triage/service.js";
import { messageText } from "../src/triage/slack.js";
import { cleanTitle, parseAlertMessage } from "../src/triage/text.js";

const BASE = "https://o2.example.com";
const payload = (over: Record<string, unknown> = {}) => ({
  v: 1,
  org: "default",
  alert_id: "3N41mN98noPaX3Ie15ZkXSLujKB",
  alert_name: "[obs]_CollectorRestarted",
  group_key: "cluster=c1,pod=p1",
  group_labels: { cluster: "c1", pod: "p1" },
  firing_started_at: 1796549774980630,
  status: "firing",
  priority: 3,
  refire_count: 0,
  base_url: `${BASE}/`,
  ...over,
});
const slackEvent = (p: unknown, type = "message_metadata_posted") => ({
  type,
  channel_id: "C1",
  message_ts: "1796549775.173209",
  metadata: { event_type: "o2_alert", event_payload: p },
});

const sqlArgs = (sql: string) => ({ request_body: { query: { sql, start_time: 1796544000000000, end_time: 1796556000000000 } } });

describe("parseAlertEvent", () => {
  it("reads an O2 alert post", () => {
    expect(parseAlertEvent(slackEvent(payload()))).toMatchObject({
      channel: "C1",
      ts: "1796549775.173209",
      org: "default",
      alertName: "[obs]_CollectorRestarted",
      groupLabels: { cluster: "c1", pod: "p1" },
      firingStartedAt: 1796549774980630,
      status: "firing",
      baseUrl: BASE,
      edited: false,
    });
    expect(parseAlertEvent(slackEvent(payload(), "message_metadata_updated"))?.edited).toBe(true);
  });

  it("ignores other metadata, other events and payloads that don't fit", () => {
    expect(parseAlertEvent({ ...slackEvent(payload()), metadata: { event_type: "task_created", event_payload: payload() } })).toBeUndefined();
    expect(parseAlertEvent({ ...slackEvent(payload()), type: "message" })).toBeUndefined();
    expect(parseAlertEvent(slackEvent(payload({ v: 2 })))).toBeUndefined();
    expect(parseAlertEvent(slackEvent(payload({ org: "../etc" })))).toBeUndefined();
    expect(parseAlertEvent(slackEvent(payload({ status: "pending" })))).toBeUndefined();
    expect(parseAlertEvent(null)).toBeUndefined();
  });
});

describe("Ledger", () => {
  it("numbers the MCP calls that ran, unwraps tools_call, and skips failures and the bot's own tools", () => {
    const l = new Ledger((s) => (s === "o2" ? "default" : undefined));
    expect(l.annotate({ id: "a", name: "read_skill_ref", args: {}, isError: false })).toBeUndefined();
    expect(l.annotate({ id: "b", name: "o2__SearchSQL", args: sqlArgs('SELECT * FROM "triggers" LIMIT 5'), isError: false })).toBe("Evidence E1: cite this result as [E1].");
    expect(l.annotate({ id: "c", name: "o2__SearchSQL", args: sqlArgs("SELECT 1"), isError: true })).toBeUndefined();
    expect(l.annotate({ id: "d", name: "o2__tools_call", args: { tool: "GetAlert", args: { alert_id: "x" } }, isError: false })).toBe("Evidence E2: cite this result as [E2].");
    expect(l.annotate({ id: "e", name: "o2__PrometheusRangeQuery", args: { query: "up", start: "2026-12-06T09:00:00Z", end: "2026-12-06T10:00:00Z" }, isError: false })).toBeDefined();
    l.record({ id: "b", output: "5 rows" });
    expect(l.get("E1")).toMatchObject({ server: "o2", org: "default", tool: "SearchSQL", output: "5 rows", sql: { stream_name: "triggers" } });
    expect(l.get("E2")).toMatchObject({ tool: "GetAlert", args: { alert_id: "x" } });
    expect(l.get("E3")?.promql).toEqual({ query: "up", start: "2026-12-06T09:00:00Z", end: "2026-12-06T10:00:00Z" });
  });

  it("links a query to the O2 logs page with the SQL, window and org that ran", () => {
    const sql = 'SELECT k8s_event_reason, count(*) FROM "k8s_events" WHERE k8s_object_name = \'gpu-15\' GROUP BY 1 LIMIT 20';
    const url = new URL(logsLink(BASE, "default", { stream_name: "k8s_events", stream_type: "logs", request_body: { query: { sql, start_time: 1, end_time: 2 } } }));
    expect(url.origin + url.pathname).toBe(`${BASE}/web/logs`);
    expect(Object.fromEntries(url.searchParams)).toMatchObject({ org_identifier: "default", stream: "k8s_events", stream_type: "logs", sql_mode: "true", from: "1", to: "2" });
    expect(Buffer.from(url.searchParams.get("query")!, "base64").toString("utf8")).toBe(sql);
  });
});

const out = (over: Partial<TriageOutput> = {}): TriageOutput => ({
  verdict: "duplicate",
  confidence: "high",
  urgency: "watch",
  state: "normal since 2026-12-06 09:40 UTC",
  reason: "Same OOM <event> as CollectorOOMKilled & co.",
  cause: "restart ← node OOM ← joint-dpa pods without limits",
  impact: "none found",
  rule: "priority fits",
  evidence: [
    { id: "E1", finding: "24 SystemOOM events" },
    { id: "E9", finding: "made up" },
  ],
  next_actions: [{ action: "Set memory limits", who: "workload owners" }],
  ...over,
});
const alert = parseAlertEvent(slackEvent(payload()))!;
const blockText = (r: Rendered) => JSON.stringify(r.blocks);

describe("renderTriage", () => {
  it("links cited evidence from the ledger, flags ids the run never had, and escapes model text", () => {
    const l = new Ledger(() => "default");
    l.annotate({ id: "b", name: "o2__SearchSQL", args: sqlArgs('SELECT * FROM "k8s_events" LIMIT 5'), isError: false });
    const r = renderTriage({ out: out(), ledger: l, alert, phase: { kind: "first_look" } });
    const t = blockText(r);
    expect(t).toContain("*Duplicate* (confidence high) · Watch");
    expect(t).toContain(`<${BASE}/web/logs?`);
    expect(t).toContain("2026-12-06 08:00–11:20 UTC");
    expect(t).toContain("which no query of this run has");
    expect(t).toContain("Same OOM &lt;event&gt; as CollectorOOMKilled &amp; co.");
    expect(t).not.toContain("triage.rate");
    expect(r.text).toMatch(/^Duplicate \(high\) · Watch: /);
  });

  it("shows the rating buttons on the full triage, with the record key", () => {
    const r = renderTriage({ out: out({ revision: "kept" }), ledger: new Ledger(() => undefined), alert, phase: { kind: "full", at: new Date("2026-12-06T09:41:00Z") }, ratingKey: "triage/2026-12-06/C1-1796549775173209" });
    const t = blockText(r);
    expect(t).toContain("updated 09:41 UTC · first look kept");
    expect(t).toContain('"value":"triage/2026-12-06/C1-1796549775173209|up"');
    expect(t).toContain('"action_id":"triage.rate.down"');
  });
});

describe("messageText", () => {
  it("reads a Block Kit post and its attachments", () => {
    expect(
      messageText({
        text: "fallback",
        blocks: [{ type: "section", text: { text: "*[obs]_CollectorRestarted* is firing" } }, { type: "context", elements: [{ text: "Fired 09:36 UTC" }] }],
        attachments: [{ text: "Impact: queues lost" }],
      }),
    ).toBe("*[obs]_CollectorRestarted* is firing\nFired 09:36 UTC\nImpact: queues lost");
    expect(messageText({ text: "only text" })).toBe("only text");
  });
});

// ------------------------------------------------------------------------------------------- TriageService --

const LIVE = "https://o2-live.example.com";
const cfgYaml = `
mcp:
  servers:
    - { name: o2, url: http://o2.test/mcp, allowTools: [SearchSQL] }
    - { name: o2live, url: http://o2-live.test/mcp, allowTools: [SearchSQL] }
skillPacks: { packs: [issue-triage-moose] }
o2Gateway: { enabled: true }
agent: { entries: { triage: [issue-triage-moose] } }
triage:
  enabled: true
  channels: [C1]
  platforms:
    - { baseUrl: ${BASE}/, orgs: { default: o2 } }
    - { baseUrl: ${LIVE}, orgs: { default: o2live } }
`;
const env = { SLACK_BOT_TOKEN: "x", SLACK_SIGNING_SECRET: "y", O2_AGENT_API_KEY: "k", NEOTAGS_CONFIG: "f" };
const cfg = loadConfig(env, () => cfgYaml);

/** A RunManager whose runs make the given calls and return the given outputs, in submit order. */
function fakeRuns(plans: ({ output?: TriageOutput; state?: RunResult["state"]; reason?: string } | "refuse")[]) {
  const inputs: RunInput[] = [];
  return {
    inputs,
    submit(input: RunInput, observer: RunObserver = {}): SubmitResult {
      inputs.push(input);
      const plan = plans.shift() ?? {};
      if (plan === "refuse") return { ok: false, code: "shutting_down", message: "draining" };
      const id = `run${inputs.length}`;
      // One query per run through the run's server, as the runner reports it.
      const tool = `${input.mcp?.only?.[0] ?? "o2"}__SearchSQL`;
      input.annotateTool?.({ id: "q1", name: tool, args: sqlArgs('SELECT * FROM "triggers" LIMIT 10'), isError: false });
      observer.toolEnd?.({ id: "q1", name: tool, isError: false, output: "10 rows" });
      const result: RunResult = {
        id,
        sessionId: input.sessionId,
        state: plan.state ?? "done",
        answer: "",
        ...(plan.output && { output: plan.output }),
        ...(plan.reason && { reason: plan.reason }),
        steps: 1,
        toolCalls: 1,
        usage: { inputTokens: 1, outputTokens: 1 },
        durationMs: 42_000,
      };
      return { ok: true, run: { id, sessionId: input.sessionId, state: "done", result: Promise.resolve(result) } as unknown as RunHandle };
    },
  };
}

function fakeSlack() {
  const calls: { op: string; channel: string; ts: string; m?: Rendered; metadata?: unknown }[] = [];
  let replies = 0;
  const slack: TriageSlack = {
    async reply(channel, threadTs, m, metadata) {
      calls.push({ op: "reply", channel, ts: threadTs, m, metadata });
      return `1796549800.${String(100 + replies++).padStart(6, "0")}`;
    },
    async update(channel, ts, m) {
      calls.push({ op: "update", channel, ts, m });
    },
    async messageText() {
      return "*[obs]_CollectorRestarted* is firing\nImpact: ...";
    },
  };
  return { slack, calls };
}

const log = pino({ level: "silent" });

async function settle(t: TriageService) {
  expect(await t.drain(1000)).toBe(true);
}

describe("TriageService", () => {
  const at = new Date("2026-12-06T09:37:00Z");

  it("posts at once, then the first look, then the full triage in the same reply, and records both runs", async () => {
    const runs = fakeRuns([{ output: out() }, { output: out({ verdict: "real", revision: "revised" }) }]);
    const { slack, calls } = fakeSlack();
    const store = new MemoryArtifactStore();
    const t = new TriageService({ cfg, runs, slack, registry: new MemoryTriageRegistry(), store, version: "issue-triage-moose@0.4.0", log, now: () => at });
    await t.onAlert(alert);
    await settle(t);

    const key = recordKey(alert);
    expect(key).toMatch(/^triage\/2026-12-06\/3N41mN98noPaX3Ie15ZkXSLujKB-[0-9a-f]{16}$/);
    expect(calls.map((c) => c.op)).toEqual(["reply", "update", "update"]);
    expect(calls[0]).toMatchObject({ channel: "C1", ts: alert.ts, metadata: { event_type: "neotags_triage" } });
    expect(blockText(calls[1]!.m!)).toContain("First look");
    expect(blockText(calls[2]!.m!)).toContain("*Real*");
    expect(blockText(calls[2]!.m!)).toContain(`${key}|up`);
    expect(calls.slice(1).every((c) => c.ts === "1796549800.000100")).toBe(true);

    // Both runs: source triage, the org's server only, structured output; the full run sees the first look.
    expect(runs.inputs.map((i) => i.source)).toEqual(["triage", "triage"]);
    expect(runs.inputs[0]).toMatchObject({ mcp: { only: ["o2"] }, budget: { maxSteps: 6, wallClockSec: 150 }, sessionId: `triage:${key.slice(7)}` });
    expect(runs.inputs[0]!.context).toMatchObject({ alert: { name: alert.alertName, org: "default", onset: "2026-12-06T09:36:14.980Z" }, message: expect.stringContaining("is firing") });
    expect(runs.inputs[1]!.context).toMatchObject({ first_look: { verdict: "duplicate" } });
    expect(runs.inputs[1]!.budget).toBeUndefined();

    const rec = JSON.parse((await store.get(`${key}/run.json`))!.body);
    expect(rec).toMatchObject({ v: 1, threads: [{ channel: "C1", ts: alert.ts, reply: "1796549800.000100" }], version: "issue-triage-moose@0.4.0", phases: { firstLook: { runId: "run1" }, full: { runId: "run2", output: { verdict: "real" } } } });
    expect(rec.phases.full.evidence[0]).toMatchObject({ id: "E1", output: "10 rows", sql: { stream_name: "triggers" } });
  });

  const twoChannels = loadConfig(env, () => cfgYaml.replace("channels: [C1]", "channels: [C1, C2]"));
  const inC2 = { ...alert, channel: "C2", ts: "1796549776.000001" };

  it("triages a firing posted to two channels once, on one Pod, and shows the same result in both threads", async () => {
    const registry = new MemoryTriageRegistry(); // shared, as Redis is across Pods
    const runs1 = fakeRuns([{ output: out() }, { output: out({ verdict: "real", revision: "revised" }) }]);
    const runs2 = fakeRuns([]);
    const { slack, calls } = fakeSlack(); // one Slack app, whichever Pod calls it: calls stay in order
    const pod1 = new TriageService({ cfg: twoChannels, runs: runs1, slack, registry, log, now: () => at });
    const pod2 = new TriageService({ cfg: twoChannels, runs: runs2, slack, registry, log, now: () => at });
    await pod1.onAlert(alert);
    await pod2.onAlert(inC2);
    await settle(pod1);
    await settle(pod2);

    expect(runs1.inputs).toHaveLength(2);
    expect(runs2.inputs).toHaveLength(0);
    expect(calls.filter((c) => c.op === "reply").map((c) => c.channel).sort()).toEqual(["C1", "C2"]);
    // Each thread's last message is the full triage, with the one firing's rating buttons.
    for (const channel of ["C1", "C2"]) {
      const last = blockText(calls.filter((c) => c.channel === channel).at(-1)!.m!);
      expect(last).toContain("*Real*");
      expect(last).toContain(`${recordKey(alert)}|up`);
    }
  });

  it("gives a thread that joins after the triage finished the result, without running again", async () => {
    const runs = fakeRuns([{ output: out() }, { output: out({ verdict: "real", revision: "revised" }) }]);
    const { slack, calls } = fakeSlack();
    const t = new TriageService({ cfg: twoChannels, runs, slack, registry: new MemoryTriageRegistry(), log, now: () => at });
    await t.onAlert(alert);
    await settle(t);
    await t.onAlert(inC2);
    await settle(t);
    expect(runs.inputs).toHaveLength(2);
    const late = calls.filter((c) => c.channel === "C2");
    expect(late.map((c) => c.op)).toEqual(["reply"]);
    expect(blockText(late[0]!.m!)).toContain(`${recordKey(alert)}|up`);
  });

  it("keeps the first look, rateable, when the full run gives no output", async () => {
    const runs = fakeRuns([{ output: out() }, { state: "failed", reason: "model unavailable" }]);
    const { slack, calls } = fakeSlack();
    const t = new TriageService({ cfg, runs, slack, registry: new MemoryTriageRegistry(), log, now: () => at });
    await t.onAlert(alert);
    await settle(t);
    const last = blockText(calls.at(-1)!.m!);
    expect(last).toContain("*Duplicate*");
    expect(last).toContain("the full triage didn't finish (model unavailable)");
    expect(last).toContain("triage.rate.up");
  });

  it("posts a thread's reply at the next phase when Slack refused it, instead of leaving the thread without one", async () => {
    const runs = fakeRuns([{ output: out() }, { output: out({ verdict: "real", revision: "revised" }) }]);
    const { slack, calls } = fakeSlack();
    let failures = 1;
    const flaky: TriageSlack = {
      ...slack,
      async reply(channel, threadTs, m, metadata) {
        if (failures-- > 0) throw new Error("not_in_channel");
        return slack.reply(channel, threadTs, m, metadata);
      },
    };
    const t = new TriageService({ cfg, runs, slack: flaky, registry: new MemoryTriageRegistry(), log, now: () => at });
    await t.onAlert(alert);
    await settle(t);
    expect(calls.map((c) => c.op)).toEqual(["reply", "update"]);
    expect(blockText(calls[0]!.m!)).toContain("First look");
    expect(blockText(calls[1]!.m!)).toContain("*Real*");
  });

  it("says so when neither run gives an answer", async () => {
    const runs = fakeRuns(["refuse", "refuse"]);
    const { slack, calls } = fakeSlack();
    const t = new TriageService({ cfg, runs, slack, registry: new MemoryTriageRegistry(), log, now: () => at });
    await t.onAlert(alert);
    await settle(t);
    expect(blockText(calls.at(-1)!.m!)).toContain("couldn't finish");
  });

  it("triages a firing once, and only a firing's first post in a triage channel of a listed platform and org", async () => {
    const runs = fakeRuns([]);
    const { slack, calls } = fakeSlack();
    const t = new TriageService({ cfg, runs, slack, registry: new MemoryTriageRegistry(), log, now: () => at });
    const skip: AlertEvent[] = [
      { ...alert, channel: "C2" },
      { ...alert, status: "resolved" },
      { ...alert, edited: true },
      { ...alert, refireCount: 1 },
      { ...alert, baseUrl: "https://o2-staging.example.com" },
      { ...alert, org: "other" },
    ];
    for (const e of skip) await t.onAlert(e);
    await t.onAlert(alert);
    await t.onAlert(alert); // redelivered
    await settle(t);
    expect(calls.filter((c) => c.op === "reply")).toHaveLength(1);
  });

  it("queries another platform's alert with that platform's server, and links its evidence there", async () => {
    const runs = fakeRuns([{ output: out() }, { output: out({ verdict: "real", revision: "revised" }) }]);
    const { slack, calls } = fakeSlack();
    const t = new TriageService({ cfg, runs, slack, registry: new MemoryTriageRegistry(), log, now: () => at });
    await t.onAlert({ ...alert, baseUrl: LIVE });
    await settle(t);
    expect(runs.inputs.map((i) => i.mcp)).toEqual([{ only: ["o2live"] }, { only: ["o2live"] }]);
    expect(blockText(calls.at(-1)!.m!)).toContain(`<${LIVE}/web/logs?`);
  });

  it("stores a rating next to the run record and thanks the clicker; anything else is not a rating", async () => {
    const store = new MemoryArtifactStore();
    const t = new TriageService({ cfg, runs: fakeRuns([]), slack: fakeSlack().slack, registry: new MemoryTriageRegistry(), store, log, now: () => at });
    const key = recordKey(alert);
    expect(await t.onRate(`${key}|down`, "U1", { channel: "C1", messageTs: "1796549800.000100" })).toContain("👎");
    const listed = await store.list(`${key}/feedback/`);
    expect(listed.keys).toHaveLength(1);
    expect(JSON.parse((await store.get(listed.keys[0]!))!.body)).toMatchObject({ rating: "down", user: "U1", channel: "C1", messageTs: "1796549800.000100" });
    expect(await t.onRate("jobs/x|up", "U1", { channel: "C1" })).toBeUndefined();
    expect(await t.onRate(`${key}/../jobs|up`, "U1", { channel: "C1" })).toBeUndefined();
  });

  describe("text alerts", () => {
    const textCfg = loadConfig(env, () => `${cfgYaml.replace("channels: [C1]", "channels: [C1, C2]")}  textAlerts: { enabled: true, bots: [BHOOK1], graceSec: 0 }\n`);
    const twoRuns = () => fakeRuns([{ output: out() }, { output: out({ verdict: "real", revision: "revised" }) }]);

    it("triages an O2 post from its text, once for the same title in its window, in each thread", async () => {
      const runs = twoRuns();
      const { slack, calls } = fakeSlack();
      const store = new MemoryArtifactStore();
      const t = new TriageService({ cfg: textCfg, runs, slack, registry: new MemoryTriageRegistry(), store, log, now: () => at });
      await t.onMessage(parseAlertMessage(o2Post())!);
      await t.onMessage(parseAlertMessage(o2Post({ channel: "C2", ts: "1796652900.000001" }))!);
      await settle(t);

      expect(runs.inputs).toHaveLength(2);
      expect(runs.inputs[0]).toMatchObject({ mcp: { only: ["o2"] } });
      expect(runs.inputs[0]!.context).toMatchObject({
        alert: { name: "[critical] [obs]_CollectorRestarted on kube_pod_container_status_restarts_total", identity: "text", org: "default", first_posted_at: "2026-12-07T14:13:43.812Z" },
        message: expect.stringContaining("Cluster: c1"),
      });
      expect(runs.inputs[0]!.notes!.join("\n")).toContain("without O2's identity");
      expect(calls.filter((c) => c.op === "reply").map((c) => c.channel).sort()).toEqual(["C1", "C2"]);
      for (const channel of ["C1", "C2"]) {
        const last = blockText(calls.filter((c) => c.channel === channel).at(-1)!.m!);
        expect(last).toContain("identified from the message text");
        expect(last).toMatch(/triage\/2026-12-07\/text-[0-9a-f]{16}\|up/);
      }
      expect((await store.list("triage/2026-12-07/text-")).keys).toHaveLength(1);
    });

    it("leaves alone another tool's post, one its o2_alert metadata marked, another bot's post and a recovery", async () => {
      const runs = twoRuns();
      const { slack, calls } = fakeSlack();
      const t = new TriageService({ cfg: textCfg, runs, slack, registry: new MemoryTriageRegistry(), log, now: () => at });
      await t.onAlert(alert);
      await t.onMessage(parseAlertMessage(grafanaPost({ ts: "1796652900.000001" }))!);
      await t.onMessage(parseAlertMessage(o2Post({ ts: alert.ts }))!);
      await t.onMessage(parseAlertMessage(o2Post({ bot_id: "BOTHER1", ts: "1796652901.000001" }))!);
      await t.onMessage(parseAlertMessage(o2Post({ ts: "1796652902.000001" }, "[ok] [obs]_CollectorRestarted on kube_pod_container_status_restarts_total"))!);
      await t.onMessage(parseAlertMessage(o2Post({ ts: "1796652903.000001", metadata: { event_type: "o2_alert" } }))!);
      await settle(t);
      expect(runs.inputs).toHaveLength(2);
      expect(runs.inputs[0]!.context).toMatchObject({ alert: { id: alert.alertId } });
      expect(calls.filter((c) => c.op === "reply")).toHaveLength(1);
    });

    it("queries the platform and org a post links to", async () => {
      const runs = twoRuns();
      const t = new TriageService({ cfg: textCfg, runs, slack: fakeSlack().slack, registry: new MemoryTriageRegistry(), log, now: () => at });
      await t.onMessage(parseAlertMessage(o2Post({}, undefined, LIVE))!);
      await settle(t);
      expect(runs.inputs.map((i) => i.mcp)).toEqual([{ only: ["o2live"] }, { only: ["o2live"] }]);
    });
  });
});

/** An incoming webhook's post of another tool's alert: it links to no O2. */
const grafanaPost = (over: Record<string, unknown> = {}) => ({
  type: "message",
  subtype: "bot_message",
  channel: "C1",
  ts: "1796652823.812289",
  bot_id: "BHOOK1",
  text: "",
  attachments: [
    {
      title: ":fire:[FIRING:2] [关注][裸金属]裸金属监控Agent不在线",
      title_link: "https://grafana.example.com/alerting/grafana/abc/view?orgId=1",
      text: "*告警类型:* Platform_Compute_BaremetalMonitorAgentDown\n*告警状态:* firing\n*告警详情:* ```name: dgx0024```",
    },
  ],
  ...over,
});

/** The same webhook's post of an O2 http destination's alert: its title links to the alert on its O2. */
const o2Post = (over: Record<string, unknown> = {}, title = "[critical] [obs]_CollectorRestarted on kube_pod_container_status_restarts_total", base = BASE) =>
  grafanaPost({
    attachments: [
      {
        blocks: [
          { type: "section", text: { type: "mrkdwn", text: `*<${base}/web/short/7217d816d2730095?org_identifier=default|${title}>*` } },
          { type: "section", text: { type: "mrkdwn", text: "Cluster: c1" } },
        ],
      },
    ],
    ...over,
  });

describe("parseAlertMessage", () => {
  it("reads a bot post's title, links and status", () => {
    expect(parseAlertMessage(o2Post())).toEqual({
      channel: "C1",
      ts: "1796652823.812289",
      botId: "BHOOK1",
      title: "[critical] [obs]_CollectorRestarted on kube_pod_container_status_restarts_total",
      resolved: false,
      text: expect.stringContaining("Cluster: c1"),
      links: [`${BASE}/web/short/7217d816d2730095?org_identifier=default`],
      hasO2Metadata: false,
    });
    expect(parseAlertMessage(grafanaPost())).toMatchObject({ title: "[关注][裸金属]裸金属监控Agent不在线", links: ["https://grafana.example.com/alerting/grafana/abc/view?orgId=1"] });
    expect(parseAlertMessage(o2Post({}, "[ok] [obs]_CollectorRestarted on kube_pod_container_status_restarts_total"))?.resolved).toBe(true);
    expect(parseAlertMessage(grafanaPost({ attachments: [{ title: "[RESOLVED] disk full" }] }))?.resolved).toBe(true);
    expect(parseAlertMessage(grafanaPost({ attachments: [{ title: "disk full", text: "*告警状态:* resolved" }] }))?.resolved).toBe(true);
    expect(parseAlertMessage(grafanaPost({ metadata: { event_type: "o2_alert" } }))?.hasO2Metadata).toBe(true);
  });

  it("is not a person's message, a thread reply, an edit or a post without a title", () => {
    expect(parseAlertMessage({ type: "message", channel: "C1", ts: "1.1", user: "U1", text: "hi" })).toBeUndefined();
    expect(parseAlertMessage(grafanaPost({ thread_ts: "1796652800.000001" }))).toBeUndefined();
    expect(parseAlertMessage(grafanaPost({ subtype: "message_changed" }))).toBeUndefined();
    expect(parseAlertMessage(grafanaPost({ attachments: [{ title: ":fire:" }] }))).toBeUndefined();
  });

  it("cleans a title of links, emoji codes and status tags, keeping underscores", () => {
    expect(cleanTitle("<https://o2.example.com/short/x|*[sg-globalswitch]_PostgresDown*> :rotating_light: [FIRING]")).toBe("[sg-globalswitch]_PostgresDown");
  });
});

describe("triage config", () => {
  it("needs channels, platforms with orgs whose servers exist, one org per server, and the triage entry's packs", () => {
    expect(() => loadConfig(env, () => "triage: { enabled: true }")).toThrow(/at least one channel[\s\S]*at least one O2 platform[\s\S]*entry's skill packs/);
    expect(() => loadConfig(env, () => `${cfgYaml}\n  firstLook: { maxSteps: 99 }`)).toThrow(/agent.maxSteps/);
    expect(() => loadConfig(env, () => cfgYaml.replace("{ default: o2 }", "{ default: nope }"))).toThrow(/MCP server .*nope.* is not in mcp.servers/);
    expect(() => loadConfig(env, () => cfgYaml.replace("{ default: o2live }", "{ default: o2 }"))).toThrow(/MCP server .*o2.* already queries org default of https:\/\/o2.example.com/);
    expect(() => loadConfig(env, () => cfgYaml.replace(LIVE, BASE))).toThrow(/platform https:\/\/o2.example.com is listed twice/);
    expect(() => loadConfig(env, () => cfgYaml.replace("{ default: o2live }", "{}"))).toThrow(/a platform needs at least one org/);
    expect(cfg.triage.platforms[0]!.baseUrl).toBe(BASE);
    expect(cfg.agent.wallClockSec.triage).toBe(600);
    const text = (s: string) => () => loadConfig(env, () => `${cfgYaml}  textAlerts: { enabled: true${s} }\n`);
    expect(text("")).toThrow(/needs bot ids/);
    expect(text(`, bots: ["*"]`)).not.toThrow();
  });
});
