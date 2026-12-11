import { pino } from "pino";
import { SpanStatusCode } from "@opentelemetry/api";
import { InMemorySpanExporter, type ReadableSpan } from "@opentelemetry/sdk-trace";
import { beforeEach, describe, expect, it, vi } from "vitest";
import { MemoryArtifactStore } from "../src/artifacts/index.js";
import { loadConfig } from "../src/config/index.js";
import { MemoryTriageRegistry } from "../src/triage/registry.js";
import type { RunHandle, SubmitResult } from "../src/runs/manager.js";
import type { RunInput, RunObserver, RunResult } from "../src/runs/types.js";
import { alertEventIssue, firingKey, parseAlertEvent, type AlertEvent } from "../src/triage/event.js";
import { withFollowUp, type FollowUp } from "../src/triage/followup.js";
import { Ledger, logsLink } from "../src/triage/ledger.js";
import { evidenceUrl, metricsLink, o2Shortener } from "../src/triage/links.js";
import { FIRST_LOOK_SCHEMA, FULL_SCHEMA, SHOWN_ACTIONS, SHOWN_CHARS, SHOWN_EVIDENCE, type TriageOutput } from "../src/triage/output.js";
import { outputValidator } from "../src/runs/output.js";
import { citedIds, groupsLine, renderFollowUp, renderPending, renderTriage, type Rendered } from "../src/triage/render.js";
import { recordKey, TRIAGE_COMMAND, TriageService, type TriageCommand, type TriageSlack } from "../src/triage/service.js";
import { messageText, triageSlack, type SlackMessageLike, type TriageWebApi } from "../src/triage/slack.js";
import { cleanTitle, parseAlertMessage } from "../src/triage/text.js";
import { startTelemetry } from "../src/telemetry/index.js";

// The global tracer provider can be set once per process; vitest runs each test file in its own.
const exporter = new InMemorySpanExporter();
const telemetry = startTelemetry({ exporter })!;
const flushed = async (): Promise<ReadableSpan[]> => {
  await telemetry.flush();
  return exporter.getFinishedSpans();
};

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

  // A post that fails the schema is dropped; the Slack entry logs why, so a lost triage is never silent.
  it("says why an o2_alert event isn't read, and nothing for other apps' metadata", () => {
    expect(alertEventIssue(slackEvent(payload()))).toBeUndefined();
    expect(alertEventIssue(slackEvent(payload({ status: "pending", org: "../etc" })))).toMatch(/^org: .+; status: .+$/);
    expect(alertEventIssue({ ...slackEvent(payload()), channel_id: undefined })).toBe("no channel_id or message_ts");
    expect(alertEventIssue({ ...slackEvent(payload()), metadata: { event_type: "task_created", event_payload: {} } })).toBeUndefined();
    expect(alertEventIssue(null)).toBeUndefined();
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

  it("numbers a follow-up's queries after the triage's evidence, which stays citable and keeps its alert links", () => {
    const evidence = [
      { id: "E1", server: "o2", tool: "SearchSQL", args: {} },
      { id: "E7", server: "o2", org: "default", tool: "GetAlert", args: {}, alertId: "3N2RK" },
    ];
    const l = new Ledger(() => "default", { evidence, folders: { "3N2RK": "753" } });
    expect(l.annotate({ id: "a", name: "o2__SearchSQL", args: sqlArgs("SELECT 1"), isError: false })).toBe("Evidence E8: cite this result as [E8].");
    // The folder came from the triage's ListAlerts: the follow-up never ran one, yet the alert still links to its page.
    expect(evidenceUrl(l.get("E7")!, BASE, l)).toBe(`${BASE}/web/alerts/detail/3N2RK?folder=753&org_identifier=default`);
  });
});

const out = (over: Partial<TriageOutput> = {}): TriageOutput => ({
  verdict: "duplicate",
  confidence: "high",
  urgency: "watch",
  state: "normal since 2026-12-06 09:40 UTC",
  summary: "Same OOM <event> as CollectorOOMKilled & co. [E1]",
  problem: "collector restarted 3 times on c1 since 09:30 UTC [E1][E9]",
  cause: "node OOM from joint-dpa pods without limits (E1)",
  impact: "none found",
  actions: [{ action: "Set memory limits", who: "workload owners" }],
  evidence: [
    { id: "E1", label: "SystemOOM events" },
    { id: "E9", label: "made up" },
  ],
  ...over,
});
const alert = parseAlertEvent(slackEvent(payload()))!;
const blockText = (r: Rendered) => JSON.stringify(r.blocks);
const FULL_AT = { kind: "full", at: new Date("2026-12-06T09:41:00Z") } as const;

describe("renderTriage", () => {
  const refs = new Map([
    ["E1", { url: "https://o2.example.com/web/short/abc?org_identifier=default", fallbackLabel: "SQL · k8s_events" }],
    ["E2", { url: `https://o2.example.com/web/metrics?query=${"q".repeat(400)}`, fallbackLabel: "PromQL" }],
    ["E3", { fallbackLabel: "GetAlert" }],
  ]);

  it("puts the verdict, its details in grey and the summary first, then one line each, with evidence only as numbered links", () => {
    const r = renderTriage({ out: out({ rule: "fires on one sample [E2]" }), refs, lang: "en", phase: FULL_AT });
    const [status, verdict, details, summary, lines, actions, references] = r.blocks as { type: string; text?: { text: string }; elements?: { text: string }[] }[];
    expect(status!.elements![0]!.text).toBe(":mag: *Triage* · updated 09:41 UTC");
    expect(verdict!.text!.text).toBe(":link: *Duplicate*");
    expect(details!.type).toBe("context");
    expect(details!.elements![0]!.text).toBe("Watch · confidence high · normal since 2026-12-06 09:40 UTC");
    expect(summary!.text!.text).toBe(
      "*Summary:* Same OOM &lt;event&gt; as CollectorOOMKilled &amp; co. <https://o2.example.com/web/short/abc?org_identifier=default|[1]>",
    );
    // E9 is no query of this run: its citation is dropped. E2's link is too long to put inline.
    expect(lines!.text!.text).toBe(
      "*Problem:* collector restarted 3 times on c1 since 09:30 UTC <https://o2.example.com/web/short/abc?org_identifier=default|[1]>\n*Cause:* node OOM from joint-dpa pods without limits <https://o2.example.com/web/short/abc?org_identifier=default|[1]>\n*Impact:* none found\n*Rule:* fires on one sample [2]",
    );
    expect(actions!.text!.text).toBe("*Next steps*\n• Set memory limits (workload owners)");
    expect(references!.elements!.map((e) => e.text)).toEqual([
      "*References*",
      "<https://o2.example.com/web/short/abc?org_identifier=default|[1] SystemOOM events>",
      `<https://o2.example.com/web/metrics?query=${"q".repeat(400)}|[2] PromQL>`,
    ]);
    expect(r.text).toBe("Duplicate · Watch: Same OOM <event> as CollectorOOMKilled & co.");
  });

  it("leaves out the rule when it fits, and numbers listed evidence nobody cited after the cited", () => {
    const t = blockText(renderTriage({ out: out({ evidence: [{ id: "E3", label: "the rule" }, { id: "E1", label: "SystemOOM events" }] }), refs, lang: "en", phase: FULL_AT }));
    expect(t).not.toContain("*Rule:*");
    expect(t).toContain("[2] the rule");
    expect(t).not.toContain("<undefined");
  });

  it("shows the first look short: the verdict, summary, problem and references, no actions or buttons", () => {
    const t = blockText(renderTriage({ out: out(), refs, lang: "en", phase: { kind: "first_look" }, ratingKey: "triage/2026-12-06/C1-0123456789abcdef" }));
    expect(t).toContain("*First look* · investigating further");
    expect(t).toContain("*Problem:*");
    expect(t).not.toContain("*Cause:*");
    expect(t).not.toContain("Next steps");
    expect(t).not.toContain("triage.rate");
  });

  it("writes its labels in the channel's language", () => {
    const r = renderTriage({
      out: out({ verdict: "real", urgency: "act_now", revision: "revised" }),
      refs,
      lang: "zh",
      phase: FULL_AT,
      ratingKey: "triage/2026-12-06/C1-0123456789abcdef",
      footer: { queries: 12, seconds: 40, onsetUs: 1796549774980630, identity: "o2" },
    });
    const t = blockText(r);
    // Slack ends *bold* only before a space or ASCII punctuation: the full-width colon goes inside it.
    for (const s of [":red_circle: *真实告警*", "立即处理 · 置信度高", "*结论：* ", "*问题：* ", "*原因：* ", "*影响：* ", "*建议*", "• Set memory limits（workload owners）", "*参考*", "09:41 UTC 更新 · 首轮结论已修正", "12 次查询 · 40 秒 · 触发 2026-12-06 09:36 UTC", "👍 有帮助"]) {
      expect(t).toContain(s);
    }
    expect(r.text).toMatch(/^真实告警 · 立即处理: /);
  });

  it("shows the rating buttons on the full triage, with the record key", () => {
    const t = blockText(renderTriage({ out: out({ revision: "kept" }), refs, lang: "en", phase: FULL_AT, ratingKey: "triage/2026-12-06/C1-1796549775173209" }));
    expect(t).toContain("updated 09:41 UTC · first look kept");
    expect(t).toContain('"value":"triage/2026-12-06/C1-1796549775173209|up"');
    expect(t).toContain('"action_id":"triage.rate.down"');
  });

  it("shows each field only up to its length, and only the first actions and references", () => {
    const many = new Map(Array.from({ length: SHOWN_EVIDENCE + 1 }, (_, i) => [`E${i + 1}`, { fallbackLabel: `ref ${i + 1}` }]));
    const long = out({
      summary: "s",
      problem: "p",
      cause: `${"r".repeat(SHOWN_CHARS.cause)}TAIL`,
      evidence: [...many.keys()].map((id) => ({ id, label: `label ${id}` })),
      actions: Array.from({ length: SHOWN_ACTIONS + 1 }, (_, i) => ({ action: `action ${i + 1}`, who: "owners" })),
    });
    const t = blockText(renderTriage({ out: long, refs: many, lang: "en", phase: FULL_AT }));
    expect(t).toContain(`${"r".repeat(SHOWN_CHARS.cause - 1)}…`);
    expect(t).not.toContain("TAIL");
    expect(t).toContain(`[${SHOWN_EVIDENCE}] label E${SHOWN_EVIDENCE}`);
    expect(t).not.toContain(`label E${SHOWN_EVIDENCE + 1}`);
    expect(t).toContain(`action ${SHOWN_ACTIONS}`);
    expect(t).not.toContain(`action ${SHOWN_ACTIONS + 1}`);
  });

  it("finds every cited id in order, then the listed ones", () => {
    expect(citedIds(out({ rule: "see [E4, E2]", actions: [{ action: "check （E7）", who: "x" }] }))).toEqual(["E1", "E9", "E4", "E2", "E7"]);
  });

  // Unshortened links can be ~300 characters each: a section full of them would pass Slack's 3000 and be cut mid-link.
  it("falls back to plain [n] markers when inline links would take a section past Slack's limit", () => {
    const long = new Map(Array.from({ length: 8 }, (_, i) => [`E${i + 1}`, { url: `https://o2.example.com/web/logs?q=${String(i).repeat(260)}`, fallbackLabel: "SQL" }]));
    const cites = "[E1][E2][E3][E4][E5][E6][E7][E8]";
    const many = out({ problem: `p ${cites}`, cause: `c ${cites}`, impact: `i ${cites}`, evidence: [] });
    const lines = (renderTriage({ out: many, refs: long, lang: "en", phase: FULL_AT }).blocks[4] as { text: { text: string } }).text.text;
    expect(lines).toBe(`*Problem:* p [1][2][3][4][5][6][7][8]\n*Cause:* c [1][2][3][4][5][6][7][8]\n*Impact:* i [1][2][3][4][5][6][7][8]`);
  });

  it("renders a follow-up's Markdown as mrkdwn, escaped, with its citations as numbered links", () => {
    const r = renderFollowUp({ answer: "## Why\n**Real**: <!channel> see [E1], not [E4]\n- one [E3]", refs, labels: new Map([["E1", "OOM events"]]), lang: "en", footer: { queries: 2, seconds: 30 } });
    const [body, references, footer] = r.blocks as { text?: { text: string }; elements?: { text: string }[] }[];
    expect(body!.text!.text).toBe("*Why*\n*Real*: &lt;!channel&gt; see <https://o2.example.com/web/short/abc?org_identifier=default|[1]>, not \n• one [2]");
    expect(references!.elements!.map((e) => e.text)).toEqual(["*References*", "<https://o2.example.com/web/short/abc?org_identifier=default|[1] OOM events>", "[2] GetAlert"]);
    expect(footer!.elements![0]!.text).toBe("2 queries · 30 s");
    expect(r.text).toBe("## Why Real: &lt;!channel&gt; see , not - one");
  });

  it("makes a heading one bold line, whatever bold it had inside", () => {
    const text = (answer: string) => {
      const [body] = renderFollowUp({ answer, refs, labels: new Map(), lang: "en", footer: { queries: 0, seconds: 1 } }).blocks as { text: { text: string } }[];
      return body!.text.text;
    };
    expect(text("## **Why**\nbecause")).toBe("*Why*\nbecause");
    expect(text("## **Why** it matters")).toBe("*Why it matters*");
    expect(text("### Why *now*")).toBe("*Why now*");
  });

  it("merges two follow-ups that started from the same memory, renumbering the later one's ids", () => {
    const e = (id: string, tool: string) => ({ id, server: "o2", tool, args: {} });
    const start = { v: 1 as const, record: recordKey(alert), alert, evidence: [e("E1", "SearchSQL")] };
    // Both numbered their one query E2; the first merged already.
    const afterFirst = withFollowUp(start, [e("E2", "GetAlert")], {});
    const afterSecond = withFollowUp(afterFirst, [e("E2", "PrometheusRangeQuery")], { a: "f" });
    expect(afterSecond.evidence.map((x) => `${x.id} ${x.tool}`)).toEqual(["E1 SearchSQL", "E2 GetAlert", "E3 PrometheusRangeQuery"]);
    expect(afterSecond.folders).toEqual({ a: "f" });
  });
});

describe("evidence links", () => {
  it("opens PromQL in the metrics page with its window, and an alert on its page once its folder is known", () => {
    const l = new Ledger(() => "default");
    l.annotate({ id: "p", name: "o2__PrometheusRangeQuery", args: { query: 'up{job="kubelet"}', start: "2026-12-08T20:00:00Z", end: "2026-12-08T21:00:00Z" }, isError: false });
    l.annotate({ id: "g", name: "o2__tools_call", args: { tool: "GetAlert", args: { alert_id: "3N2RK" } }, isError: false });
    const metrics = new URL(evidenceUrl(l.get("E1")!, BASE, l)!);
    expect(`${metrics.origin}${metrics.pathname}`).toBe(`${BASE}/web/metrics`);
    expect(Object.fromEntries(metrics.searchParams)).toEqual({
      org_identifier: "default",
      query_type: "promql",
      query: Buffer.from('up{job="kubelet"}').toString("base64"),
      from: "1796760000000000",
      to: "1796763600000000",
    });
    // No ListAlerts yet: the alert's folder is unknown, so no link.
    expect(evidenceUrl(l.get("E2")!, BASE, l)).toBeUndefined();
    l.annotate({ id: "a", name: "o2__tools_call", args: { tool: "ListAlerts", args: {} }, isError: false });
    l.record({ id: "a", output: 'Evidence E3: cite this result as [E3].\n{"total":1,"items":[{"alert_id":"3N2RK","folder_id":"753","name":"x"}]}' });
    expect(evidenceUrl(l.get("E2")!, BASE, l)).toBe(`${BASE}/web/alerts/detail/3N2RK?folder=753&org_identifier=default`);
    expect(evidenceUrl(l.get("E3")!, BASE, l)).toBe(`${BASE}/web/alerts/detail/3N2RK?folder=753&org_identifier=default`);
    expect(metricsLink(BASE, "default", { query: "up" })).toBe(`${BASE}/web/metrics?org_identifier=default&query_type=promql&query=dXA%3D`);
  });

  it("shortens through O2's short-URL API with the MCP server's headers, and only for O2 MCP servers", async () => {
    const calls: { url: string; init: RequestInit }[] = [];
    const fetchFn = (async (url: string, init: RequestInit) => {
      calls.push({ url, init });
      return new Response(JSON.stringify({ short_url: "https://o2.example.com/web/short/76de?org_identifier=default" }), { status: 200 });
    }) as unknown as typeof fetch;
    const servers: { name: string; url: string; headersFromEnv: Record<string, string> }[] = [
      { name: "o2", url: "http://o2.test:5080/api/default/mcp", headersFromEnv: { Authorization: "O2_AUTH" } },
      { name: "other", url: "http://tools.test/mcp", headersFromEnv: {} },
    ];
    const shorten = o2Shortener(servers, { O2_AUTH: "Basic abc" }, fetchFn);
    expect(await shorten("o2", `${BASE}/web/logs?q=1`)).toBe("https://o2.example.com/web/short/76de?org_identifier=default");
    expect(calls[0]!.url).toBe("http://o2.test:5080/api/default/short");
    expect(calls[0]!.init.headers).toMatchObject({ Authorization: "Basic abc" });
    expect(JSON.parse(String(calls[0]!.init.body))).toEqual({ original_url: `${BASE}/web/logs?q=1` });
    expect(await shorten("other", `${BASE}/web/logs?q=1`)).toBeUndefined();
    const failing = o2Shortener(servers, {}, (async () => new Response("no", { status: 403 })) as unknown as typeof fetch);
    expect(await failing("o2", `${BASE}/web/logs?q=1`)).toBeUndefined();
  });
});

describe("triage output schema", () => {
  // A sound answer must not be lost to a length the model can't count: two prod runs failed on fields a few
  // characters over their caps. Only what code relies on rejects a submit.
  it("accepts any length and count of text and items, and rejects what code relies on", () => {
    const full = outputValidator(FULL_SCHEMA);
    const long = out({
      revision: "kept",
      cause: "x".repeat(5000),
      detail: "d".repeat(20000),
      evidence: Array.from({ length: 20 }, (_, i) => ({ id: `E${i + 1}`, label: "y".repeat(500) })),
      actions: Array.from({ length: 9 }, () => ({ action: "z".repeat(2000), who: "owners" })),
    });
    expect(full(long)).toBe(true);
    expect(outputValidator(FIRST_LOOK_SCHEMA)(out())).toBe(true);
    expect(full(out())).toBe(false); // no revision
    expect(full({ ...long, verdict: "maybe" })).toBe(false);
    expect(full({ ...long, evidence: [{ id: "first", label: "f" }] })).toBe(false);
    expect(full({ ...long, cause: "" })).toBe(false);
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

describe("triageSlack thread", () => {
  // A thread past one page of replies: its triage reply sits deep in it, the question at its end.
  it("keeps the first message, the bot's metadata replies and the latest messages, however long the thread", async () => {
    const all: SlackMessageLike[] = Array.from({ length: 1200 }, (_, i) => ({ ts: `1796549775.${String(i).padStart(6, "0")}`, user: "U5", text: `m${i}` }));
    all[500] = { ...all[500]!, user: BOT, metadata: { event_type: "neotags_triage", event_payload: { v: 1, firing: "f" } } };
    const replies = async (a: { cursor?: string }) => {
      const from = Number(a.cursor ?? 0);
      return { messages: all.slice(from, from + 200), ...(from + 200 < all.length && { response_metadata: { next_cursor: String(from + 200) } }) };
    };
    const api = { conversations: { replies } } as unknown as TriageWebApi;
    const got = await triageSlack(api).thread("C1", all[0]!.ts!);
    expect(got[0]).toBe(all[0]);
    expect(got.map((m) => m.text)).toContain("m500");
    expect(got.at(-1)).toBe(all[1199]);
    expect(got).toHaveLength(1 + 1 + 200);
  });

  // Slack doesn't document the page order of conversations.replies, and repeats the parent on every page.
  it("keeps the latest messages whatever order the pages come in, and the parent once", async () => {
    const parent: SlackMessageLike = { ts: "1796549775.000000", text: "alert" };
    const replies = Array.from({ length: 600 }, (_, i): SlackMessageLike => ({ ts: `1796549776.${String(i).padStart(6, "0")}`, user: "U5", text: `m${i}` }));
    // Newest page first: 400-599, then 200-399, then 0-199, each with the parent.
    const pages = [2, 1, 0].map((p) => [parent, ...replies.slice(p * 200, p * 200 + 200)]);
    const api = { conversations: { replies: async (a: { cursor?: string }) => {
      const i = Number(a.cursor ?? 0);
      return { messages: pages[i], ...(i + 1 < pages.length && { response_metadata: { next_cursor: String(i + 1) } }) };
    } } } as unknown as TriageWebApi;
    const got = await triageSlack(api).thread("C1", parent.ts!);
    expect(got.filter((m) => m === parent)).toHaveLength(1);
    expect(got).toHaveLength(1 + 200);
    expect(got[1]!.text).toBe("m400");
    expect(got.at(-1)!.text).toBe("m599");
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
  burst: { quietSec: 0 }
`;
const env = { SLACK_BOT_TOKEN: "x", SLACK_SIGNING_SECRET: "y", O2_AGENT_API_KEY: "k", NEOTAGS_CONFIG: "f" };
const cfg = loadConfig(env, () => cfgYaml);

/**
 * A RunManager whose runs make the given calls and return the given outputs, in submit order. A plan's `during` runs
 * while its run is under way, and the run's result waits for it (a firing joining a burst mid-run).
 */
function fakeRuns(plans: ({ output?: TriageOutput; answer?: string; state?: RunResult["state"]; reason?: string; during?: () => Promise<void> } | "refuse")[]) {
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
        answer: plan.answer ?? "",
        ...(plan.output && { output: plan.output }),
        ...(plan.reason && { reason: plan.reason }),
        steps: 1,
        toolCalls: 1,
        usage: { inputTokens: 1, outputTokens: 1 },
        durationMs: 42_000,
      };
      const settled = plan.during ? plan.during().then(() => result) : Promise.resolve(result);
      return { ok: true, run: { id, sessionId: input.sessionId, state: "done", result: settled } as unknown as RunHandle };
    },
  };
}

/**
 * Slack as triage sees it; `posts` are the messages `message()` returns, `threads` what `replies()` returns, by
 * `<channel>/<ts>`. `thread()` is a thread's first message, the bot's replies (as `BOT`, with their metadata, as last
 * updated) and what people `said` in it. With `afterSaid`, a reply is timed just after the latest thing said, as in a
 * conversation; else from a fixed clock.
 */
function fakeSlack(posts: Record<string, SlackMessageLike> = {}, threads: Record<string, SlackMessageLike[]> = {}, o: { afterSaid?: boolean } = {}) {
  const calls: { op: string; channel: string; ts: string; m?: Rendered; metadata?: unknown; text?: string; user?: string }[] = [];
  const said: (SlackMessageLike & { channel: string })[] = [];
  const replies: (SlackMessageLike & { channel: string })[] = [];
  const first = (channel: string, ts: string) => posts[`${channel}/${ts}`] ?? { text: "*[obs]_CollectorRestarted* is firing\nImpact: ..." };
  const slack: TriageSlack = {
    async reply(channel, threadTs, m, metadata) {
      calls.push({ op: "reply", channel, ts: threadTs, m, metadata });
      const ts =
        o.afterSaid && said.length
          ? (Math.max(...said.map((m) => Number(m.ts)), ...replies.map((m) => Number(m.ts))) + 0.000001).toFixed(6)
          : `1796549800.${String(100 + replies.length).padStart(6, "0")}`;
      replies.push({ channel, ts, thread_ts: threadTs, user: BOT, bot_id: "BMOOSE1", text: m.text, blocks: m.blocks as SlackMessageLike["blocks"], metadata });
      return ts;
    },
    async update(channel, ts, m, metadata) {
      calls.push({ op: "update", channel, ts, m, ...(metadata && { metadata }) });
      const r = replies.find((x) => x.channel === channel && x.ts === ts);
      if (r) Object.assign(r, { text: m.text, blocks: m.blocks, ...(metadata && { metadata }) });
    },
    async message(channel, ts) {
      return first(channel, ts);
    },
    async thread(channel, ts) {
      const rest = [...replies, ...said].filter((m) => m.channel === channel && m.thread_ts === ts).sort((a, b) => Number(a.ts) - Number(b.ts));
      return [{ ts, ...first(channel, ts) }, ...rest];
    },
    async replies(channel, threadTs) {
      return threads[`${channel}/${threadTs}`] ?? [];
    },
    async permalink(channel, ts) {
      return `https://example.slack.com/archives/${channel}/p${ts.replace(".", "")}`;
    },
    async notice(channel, threadTs, user, text) {
      calls.push({ op: "notice", channel, ts: threadTs, user, text });
    },
  };
  return { slack, calls, said };
}

const BOT = "UBOT1";

const log = pino({ level: "silent" });

async function settle(t: TriageService) {
  expect(await t.drain(1000)).toBe(true);
}

/** A real logger whose lines are kept: `[msg, fields]`. */
function recordingLog() {
  const lines: [string, Record<string, unknown>][] = [];
  const log = pino({ level: "info" }, { write: (s: string) => void lines.push([JSON.parse(s).msg, JSON.parse(s)]) });
  return { lines, log };
}

describe("TriageService", () => {
  // Every o2_alert event leaves a line, so a post moose skipped and one it never got can be told apart.
  it("logs each alert event and why one isn't triaged", async () => {
    const { lines, log: rec } = recordingLog();
    const runs = fakeRuns([{ output: out() }, { output: out({ revision: "kept" }) }]);
    const t = new TriageService({ cfg, runs, slack: fakeSlack().slack, registry: new MemoryTriageRegistry(), log: rec, now: () => at });
    const ev = (p: Record<string, unknown>, type?: string, ts?: string) => ({ ...parseAlertEvent(slackEvent(payload(p), type))!, ...(ts && { ts }) });
    await t.onAlert(ev({ status: "resolved" }, undefined, "1796549775.000001"));
    await t.onAlert(ev({}, "message_metadata_updated", "1796549775.000002"));
    await t.onAlert(ev({ refire_count: 2 }, undefined, "1796549775.000003"));
    await t.onAlert({ ...ev({}), channel: "C9" });
    await t.onAlert(ev({ base_url: "https://other.example.com/" }, undefined, "1796549775.000004"));
    await t.onAlert(ev({}));
    await settle(t);
    const skipped = lines.filter(([m]) => m === "triage: alert not triaged").map(([, f]) => f.why);
    expect(skipped).toEqual(["status resolved", "an edit of the post", "a re-fire of a firing", "channel not in triage.channels", "O2 platform not in triage.platforms"]);
    expect(lines.find(([m]) => m === "triage: alert event")?.[1]).toMatchObject({ channel: "C1", ts: alert.ts, status: "firing", edited: false, refireCount: 0 });
    expect(runs.inputs).toHaveLength(2);
    // The triaged post's trail, layer by layer, all on its firing.
    const firing = lines.find(([m]) => m === "triage: firing claimed")![1].firing;
    const trail = lines.filter(([, f]) => f.firing === firing).map(([m, f]) => (m === "triage: run finished" ? `${m} ${f.phase} ${f.state}` : m));
    expect(trail).toEqual(["triage: firing claimed", "triage: reply posted", "triage started", "triage: burst gathered", "triage: run finished first_look done", "triage: run finished full done", "triage done"]);
    const traceId = lines.find(([m]) => m === "triage started")![1].traceId;
    expect(traceId).toMatch(/^[0-9a-f]{32}$/);
    expect(lines.find(([m]) => m === "triage done")![1].traceId).toBe(traceId);
  });

  it("keeps a failed reply edit on the firing's trail", async () => {
    const { lines, log: rec } = recordingLog();
    const base = fakeSlack().slack;
    const slack: TriageSlack = { ...base, update: async () => Promise.reject(new Error("msg_too_long")) };
    const t = new TriageService({ cfg, runs: fakeRuns([{ output: out() }, { output: out({ revision: "kept" }) }]), slack, registry: new MemoryTriageRegistry(), log: rec, now: () => at });
    await t.onAlert(alert);
    await settle(t);
    const failed = lines.filter(([m]) => m === "triage: reply update failed").map(([, f]) => f);
    expect(failed).toHaveLength(2); // the first look and the final reply
    expect(failed[0]).toMatchObject({ channel: "C1", ts: alert.ts, replyTs: "1796549800.000100", firing: lines.find(([m]) => m === "triage: firing claimed")![1].firing });
  });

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
    expect(blockText(calls[2]!.m!)).toContain("*Real alert*");
    expect(blockText(calls[2]!.m!)).toContain(`${key}|up`);
    expect(calls.slice(1).every((c) => c.ts === "1796549800.000100")).toBe(true);

    // Both runs: source triage, the org's server only, structured output; the full run sees the first look.
    expect(runs.inputs.map((i) => i.source)).toEqual(["triage", "triage"]);
    expect(runs.inputs[0]).toMatchObject({ mcp: { only: ["o2"] }, budget: { maxSteps: 10, wallClockSec: 150 }, sessionId: `triage:${key.slice(7)}` });
    expect(runs.inputs[0]!.context).toMatchObject({ alert: { name: alert.alertName, org: "default", onset: "2026-12-06T09:36:14.980Z" }, message: expect.stringContaining("is firing") });
    expect(runs.inputs[1]!.context).toMatchObject({ first_look: { verdict: "duplicate" } });
    expect(runs.inputs[1]!.budget).toBeUndefined();

    const rec = JSON.parse((await store.get(`${key}/run.json`))!.body);
    expect(rec).toMatchObject({ v: 1, threads: [{ channel: "C1", ts: alert.ts, reply: "1796549800.000100" }], version: "issue-triage-moose@0.4.0", phases: { firstLook: { runId: "run1" }, full: { runId: "run2", output: { verdict: "real" } } } });
    expect(rec.phases.full.evidence[0]).toMatchObject({ id: "E1", output: "10 rows", sql: { stream_name: "triggers" } });
  });

  it("writes a channel's language and links the evidence through the shortener", async () => {
    const zhCfg = loadConfig(env, () => `${cfgYaml}  channelLanguages: { C1: zh }\n`);
    const runs = fakeRuns([{ output: out() }, { output: out({ verdict: "real", revision: "kept" }) }]);
    const { slack, calls } = fakeSlack();
    const shortened: string[] = [];
    const shorten = async (server: string, url: string) => {
      shortened.push(`${server} ${url.split("?")[0]}`);
      return "https://o2.example.com/web/short/e1?org_identifier=default";
    };
    const t = new TriageService({ cfg: zhCfg, runs, slack, registry: new MemoryTriageRegistry(), shorten, log, now: () => at });
    await t.onAlert(alert);
    await settle(t);
    expect(runs.inputs.every((i) => i.notes!.some((n) => n.includes("Simplified Chinese")))).toBe(true);
    const last = blockText(calls.at(-1)!.m!);
    expect(last).toContain("*真实告警*");
    expect(last).toContain("<https://o2.example.com/web/short/e1?org_identifier=default|[1] SystemOOM events>");
    expect(shortened).toEqual([`o2 ${BASE}/web/logs`, `o2 ${BASE}/web/logs`]); // E1 of each run; E9 isn't a query
    expect(await t.onRate(`${recordKey(alert)}|up`, "U1", { channel: "C1" })).toBe("已记录 👍，谢谢");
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
      expect(last).toContain("*Real alert*");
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
    expect(blockText(calls[1]!.m!)).toContain("*Real alert*");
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

  describe("traces", () => {
    // Earlier tests' spans may still sit in the batch queue.
    beforeEach(async () => {
      await flushed();
      exporter.reset();
    });
    const rootOf = async () => {
      const spans = await flushed();
      const roots = spans.filter((s) => s.name === "triage");
      expect(roots).toHaveLength(1);
      return { root: roots[0]!, spans };
    };

    it("puts a triage in one trace: the alert and verdict on its root, both runs and the ratings under it", async () => {
      const runs = fakeRuns([{ output: out() }, { output: out({ verdict: "real", revision: "revised" }) }]);
      const { slack, calls } = fakeSlack();
      const store = new MemoryArtifactStore();
      const t = new TriageService({ cfg, runs, slack, registry: new MemoryTriageRegistry(), store, captureContent: true, log, now: () => at });
      await t.onAlert(alert);
      await settle(t);
      const key = recordKey(alert);
      const { root } = await rootOf();
      const { traceId, spanId } = root.spanContext();

      expect(root.parentSpanContext).toBeUndefined();
      expect(root.attributes).toMatchObject({
        "gen_ai.agent.name": "triage",
        "gen_ai.conversation.id": `triage:${key.slice(7)}`,
        "neotags.triage.record": key,
        "neotags.triage.identity": "o2",
        "neotags.triage.requested": false,
        "neotags.alert.name": "[obs]_CollectorRestarted",
        "neotags.alert.id": "3N41mN98noPaX3Ie15ZkXSLujKB",
        "neotags.alert.priority": 3,
        "neotags.triage.outcome": "triaged",
        "neotags.triage.first_look.state": "done",
        "neotags.triage.full.state": "done",
        "neotags.triage.verdict": "real",
        "neotags.triage.revision": "revised",
        "neotags.triage.threads": 1,
      });
      expect(root.events.map((e) => e.name)).toEqual(["reply.pending", "reply.first_look", "reply.final"]);
      expect(String(root.attributes["gen_ai.input.messages"])).toContain("is firing");
      expect(JSON.parse(JSON.parse(String(root.attributes["gen_ai.output.messages"]))[0].content)).toMatchObject({ verdict: "real" });
      expect(root.status.code).not.toBe(SpanStatusCode.ERROR);

      // Both runs hang under the root, told apart by phase; the record names the trace.
      const traceparent = `00-${traceId}-${spanId}-01`;
      expect(runs.inputs.map((i) => [i.phase, i.traceparent])).toEqual([["first_look", traceparent], ["full", traceparent]]);
      expect(JSON.parse((await store.get(`${key}/run.json`))!.body).traceId).toBe(traceId);

      // The button carries the traceparent; its click is a span in the same trace.
      const up = JSON.stringify(calls.at(-1)!.m!.blocks).match(/"value":"([^"]+\|up[^"]*)"/)![1]!;
      expect(up).toBe(`${key}|up|${traceparent}`);
      exporter.reset();
      expect(await t.onRate(up, "U1", { channel: "C1" })).toContain("👍");
      const [rate] = (await flushed()).filter((s) => s.name === "triage.rate");
      expect(rate!.spanContext().traceId).toBe(traceId);
      expect(rate!.parentSpanContext?.spanId).toBe(spanId);
      expect(rate!.attributes).toMatchObject({ "neotags.triage.record": key, "neotags.triage.rating": "up", "user.id": "U1" });
    });

    it("marks a triage neither run answered as failed, without content unless it is captured", async () => {
      const t = new TriageService({ cfg, runs: fakeRuns(["refuse", "refuse"]), slack: fakeSlack().slack, registry: new MemoryTriageRegistry(), log, now: () => at });
      await t.onAlert(alert);
      await settle(t);
      const { root } = await rootOf();
      expect(root.status).toMatchObject({ code: SpanStatusCode.ERROR, message: "the runs didn't start" });
      expect(root.attributes["neotags.triage.outcome"]).toBe("failed");
      expect(root.attributes["neotags.triage.verdict"]).toBeUndefined();
      expect(root.attributes["gen_ai.input.messages"]).toBeUndefined();
    });

    it("marks a triage that broke after its runs answered as an error, keeping the verdict", async () => {
      // The final reply can't be published: the registry (Redis) fails.
      class Broken extends MemoryTriageRegistry {
        override async publish(firing: string, s: Parameters<MemoryTriageRegistry["publish"]>[1]) {
          if (s.seq === 3) throw new Error("registry down");
          return super.publish(firing, s);
        }
      }
      const t = new TriageService({ cfg, runs: fakeRuns([{ output: out() }, { output: out({ verdict: "real", revision: "revised" }) }]), slack: fakeSlack().slack, registry: new Broken(), log, now: () => at });
      await t.onAlert(alert);
      await settle(t);
      const { root } = await rootOf();
      expect(root.status).toMatchObject({ code: SpanStatusCode.ERROR, message: "registry down" });
      expect(root.attributes).toMatchObject({ "neotags.triage.outcome": "triaged", "neotags.triage.verdict": "real", "error.type": "error" });
    });

    it("gives a first look shown alone no revision, even when its output has one", async () => {
      const t = new TriageService({ cfg, runs: fakeRuns([{ output: out({ revision: "kept" }) }, "refuse"]), slack: fakeSlack().slack, registry: new MemoryTriageRegistry(), log, now: () => at });
      await t.onAlert(alert);
      await settle(t);
      const { root } = await rootOf();
      expect(root.attributes).toMatchObject({ "neotags.triage.outcome": "first_look_only", "neotags.triage.verdict": "duplicate" });
      expect(root.attributes["neotags.triage.revision"]).toBeUndefined();
    });

    it("still records a rating from a button without a traceparent, as its own trace", async () => {
      const t = new TriageService({ cfg, runs: fakeRuns([]), slack: fakeSlack().slack, registry: new MemoryTriageRegistry(), log, now: () => at });
      expect(await t.onRate(`${recordKey(alert)}|down`, "U1", { channel: "C1" })).toContain("👎");
      const [rate] = (await flushed()).filter((s) => s.name === "triage.rate");
      expect(rate!.parentSpanContext).toBeUndefined();
      expect(rate!.attributes).toMatchObject({ "neotags.triage.record": recordKey(alert), "neotags.triage.rating": "down" });
    });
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
      const { lines, log: rec } = recordingLog();
      const t = new TriageService({ cfg: textCfg, runs, slack, registry: new MemoryTriageRegistry(), log: rec, now: () => at });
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
      // Each post says why it wasn't read as text.
      expect(lines.filter(([m]) => m === "triage: post not read as text").map(([, f]) => f.why)).toEqual([
        "no link to a platform in triage.platforms",
        "bot not in triage.textAlerts.bots",
        "a resolved post",
        "it carries o2_alert metadata",
        "its o2_alert metadata event arrived",
      ]);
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

describe("alert bursts", () => {
  /** One alert's storm: a firing per pod, each posted as its own message in C1. */
  const storm = (n: number, alertId = alert.alertId) =>
    Array.from({ length: n }, (_, i): AlertEvent => ({ ...alert, alertId, groupKey: `cluster=c1,pod=p${i + 1}`, groupLabels: { cluster: "c1", pod: `p${i + 1}` }, ts: `1796549775.${String(i + 1).padStart(6, "0")}` }));
  const replyLink = "https://example.slack.com/archives/C1/p1796549800000100";
  const at = new Date("2026-12-06T09:37:00Z");

  it("triages a burst of 20 posts of one alert once, names every group, and links the other threads to it", async () => {
    await flushed();
    exporter.reset();
    const runs = fakeRuns([{ output: out() }, { output: out({ verdict: "real", revision: "kept" }) }]);
    const { slack, calls } = fakeSlack();
    const store = new MemoryArtifactStore();
    const t = new TriageService({ cfg, runs, slack, registry: new MemoryTriageRegistry(), store, log, now: () => at });
    const posts = storm(20);
    for (const e of posts) await t.onAlert(e);
    await settle(t);

    // One triage: a first look and a full run, both given every group.
    expect(runs.inputs).toHaveLength(2);
    for (const i of runs.inputs) {
      expect(i.context!.groups).toHaveLength(20);
      expect(i.context!.groups).toContainEqual({ cluster: "c1", pod: "p20" });
      expect(i.notes!.some((n) => n.includes("fired for 20 groups"))).toBe(true);
    }
    // Every thread has one reply: the first post's is the triage, updated in place; the others link to it.
    const replies = calls.filter((c) => c.op === "reply");
    expect(replies.map((c) => c.ts)).toEqual(posts.map((p) => p.ts));
    const updates = calls.filter((c) => c.op === "update");
    expect(updates.map((c) => c.ts)).toEqual(["1796549800.000100", "1796549800.000100"]);
    const final = blockText(updates.at(-1)!.m!);
    expect(final).toContain("*Real alert*");
    expect(final).toContain("*Groups (20):* cluster=c1 · pod=p1, pod=p2, pod=p3");
    for (const r of replies.slice(1)) {
      expect(r.m!.text).toBe("Triage · triaged with 19 other groups of this alert: see the triage");
      expect(blockText(r.m!)).toContain(`<${replyLink}|see the triage>`);
    }

    const rec = JSON.parse((await store.get(`${recordKey(alert)}/run.json`))!.body);
    expect(rec.groups).toHaveLength(20);
    const root = (await flushed()).filter((s) => s.name === "triage");
    expect(root).toHaveLength(1);
    expect(root[0]!.attributes["neotags.triage.groups"]).toBe(20);
    expect(root[0]!.attributes["neotags.triage.group_keys"]).toEqual(posts.map((p) => p.groupKey));

    // The burst closed when its full run started: the alert's next firing leads a triage of its own.
    await t.onAlert(storm(21)[20]!);
    await settle(t);
    expect(runs.inputs).toHaveLength(4);
    expect(calls.filter((c) => c.ts === "1796549775.000021").map((c) => c.op)).toEqual(["reply"]);
    expect(calls.some((c) => c.ts === "1796549775.000021" && c.m!.text.includes("triaged with"))).toBe(false);
  });

  it("gives the full run the firings that joined during the first look, and says the first look didn't see them", async () => {
    const posts = storm(21);
    let t!: TriageService;
    const runs = fakeRuns([{ output: out(), during: () => t.onAlert(posts[20]!) }, { output: out({ verdict: "real", revision: "kept" }) }]);
    const { slack, calls } = fakeSlack();
    t = new TriageService({ cfg, runs, slack, registry: new MemoryTriageRegistry(), log, now: () => at });
    for (const e of posts.slice(0, 20)) await t.onAlert(e);
    await settle(t);

    const [first, full] = runs.inputs;
    expect(first!.context!.groups).toHaveLength(20);
    expect(full!.context!.groups).toHaveLength(21);
    expect(full!.context!.groups).toContainEqual({ cluster: "c1", pod: "p21" });
    expect(full!.notes!.some((n) => n.includes("fired for 21 groups"))).toBe(true);
    expect(full!.notes!.some((n) => n.includes("The first look saw 20 of these groups"))).toBe(true);
    expect(first!.notes!.some((n) => n.includes("The first look saw"))).toBe(false);
    expect(blockText(calls.filter((c) => c.op === "update").at(-1)!.m!)).toContain("*Groups (21):*");
    expect(calls.find((c) => c.op === "reply" && c.ts === posts[20]!.ts)!.m!.text).toContain("triaged with 20 other groups");
  });

  it("answers a follow-up in a member's thread with the leader's triage, about the member's own group", async () => {
    // The leader's firing started the day before the members'. The third joins while the first look runs, after the
    // leader gathered: its short reply names the leader's record from the leader's firing key alone (leaderTriage).
    const posts = storm(3).map((e, i) => ({ ...e, firingStartedAt: i === 0 ? e.firingStartedAt - 12 * 3600e6 : e.firingStartedAt + i * 30e6 }));
    let t!: TriageService;
    const runs = fakeRuns([{ output: out(), during: () => t.onAlert(posts[2]!) }, { output: out({ verdict: "real", revision: "revised" }) }, { answer: "It is real [E1]." }]);
    // Each post carries its o2_alert metadata, as Slack returns the thread's first message.
    const meta = (e: AlertEvent): SlackMessageLike => ({ ts: e.ts, metadata: { event_type: "o2_alert", event_payload: payload({ group_key: e.groupKey, group_labels: e.groupLabels, firing_started_at: e.firingStartedAt }) } });
    const { slack, calls } = fakeSlack(Object.fromEntries(posts.map((e) => [`C1/${e.ts}`, meta(e)])));
    t = new TriageService({ cfg, runs, slack, registry: new MemoryTriageRegistry(), log, now: () => at });
    for (const e of posts.slice(0, 2)) await t.onAlert(e);
    await settle(t);

    const leader = { triage: firingKey(posts[0]!), record: recordKey(posts[0]!) };
    expect(leader.record).toMatch(/^triage\/2026-12-05\//);
    const memberReply = calls.find((c) => c.op === "reply" && c.ts === posts[2]!.ts)!;
    expect(memberReply.metadata).toEqual({ event_type: "neotags_triage", event_payload: { v: 1, firing: firingKey(posts[2]!), ...leader } });

    expect(await t.onFollowUp({ channel: "C1", threadTs: posts[2]!.ts, ts: "1796549950.000001", user: "U7", text: "why real?", botUserId: BOT })).toBe(true);
    await settle(t);
    const f = runs.inputs[2]!;
    expect(f).toMatchObject({ phase: "followup", sessionId: runs.inputs[0]!.sessionId });
    expect(f.context).toMatchObject({
      alert: { group_labels: { pod: "p1" } },
      thread_alert: { group_labels: { pod: "p3" } },
      triage: { shown: "full", answer: { verdict: "real" }, groups: [{ cluster: "c1", pod: "p1" }, { cluster: "c1", pod: "p2" }, { cluster: "c1", pod: "p3" }] },
    });
    expect(blockText(calls.at(-1)!.m!)).toContain("It is real");
  });

  it("triages different alerts posted within seconds of each other on their own", async () => {
    const runs = fakeRuns([]);
    const { slack, calls } = fakeSlack();
    const t = new TriageService({ cfg, runs, slack, registry: new MemoryTriageRegistry(), log, now: () => at });
    const ids = ["3N50aAlertOneAAAAAAAAAAAAAA", "3N50bAlertTwoBBBBBBBBBBBBBB", "3N50cAlertThreeCCCCCCCCCCCC"];
    // Three alerts within 5 seconds, each with the same group labels: only the alert id tells them apart.
    const posts = ids.map((alertId, i) => ({ ...alert, alertId, alertName: `[obs]_Rule${i}`, ts: `179654977${5 + 2 * i}.000001` }));
    for (const e of posts) await t.onAlert(e);
    await settle(t);

    expect(runs.inputs).toHaveLength(6);
    expect(new Set(runs.inputs.map((i) => i.sessionId)).size).toBe(3);
    expect(runs.inputs.some((i) => i.context!.groups)).toBe(false);
    for (const p of posts) expect(calls.filter((c) => c.op === "reply" && c.ts === p.ts)).toHaveLength(1);
    expect(calls.some((c) => c.m?.text.includes("triaged with"))).toBe(false);
    expect(calls.filter((c) => c.op === "update")).toHaveLength(6);
  });

  it("triages each firing alone when bursts are off", async () => {
    const off = loadConfig(env, () => cfgYaml.replace("burst: { quietSec: 0 }", "burst: { enabled: false }"));
    const runsOff = fakeRuns([]);
    const u = new TriageService({ cfg: off, runs: runsOff, slack: fakeSlack().slack, registry: new MemoryTriageRegistry(), log, now: () => at });
    for (const e of storm(3)) await u.onAlert(e);
    await settle(u);
    expect(runsOff.inputs).toHaveLength(6);
    expect(runsOff.inputs.some((i) => i.context!.groups)).toBe(false);
  });

  it("keeps a burst open for its window, the leader among its members, until its leader closes it", async () => {
    let clock = 0;
    const r = new MemoryTriageRegistry(undefined, () => clock);
    const m = (firing: string) => ({ firing, channel: "C1", groupKey: firing, labels: {} });
    expect(await r.joinBurst("k", m("f1"), 1000)).toBe("f1");
    expect(await r.joinBurst("k", m("f2"), 1000)).toBe("f1");
    expect((await r.burst("f1")).members.map((x) => x.firing)).toEqual(["f1", "f2"]);
    clock += 1000;
    expect(await r.joinBurst("k", m("f3"), 1000)).toBe("f3");
    await r.closeBurst("k", "f1"); // its window ended: the burst is f3's now
    expect(await r.joinBurst("k", m("f4"), 1000)).toBe("f3");
    await r.closeBurst("k", "f3");
    expect(await r.joinBurst("k", m("f5"), 1000)).toBe("f5");
  });

  it("names a burst's groups by the labels that tell them apart, after the ones they share, within Slack's limit", () => {
    expect(groupsLine([{ cluster: "c1", pod: "p1" }, { cluster: "c1", pod: "p2", node: "n2" }])).toBe("cluster=c1 · pod=p1, pod=p2 node=n2");
    expect(groupsLine([{ host: "a" }, { host: "b" }, {}])).toBe("host=a, host=b, –");
    const many = groupsLine(Array.from({ length: 25 }, (_, i) => ({ pod: `p${i}` })));
    expect(many.endsWith("pod=p19, +5")).toBe(true);
    // Long values: as many groups as fit, then the count of the rest; escaped, never cut through an entity.
    const long = Array.from({ length: 38 }, (_, i) => ({ cluster: "c1", pod: `collector-${"x".repeat(50)}-${i}&y` }));
    const line = groupsLine(long, 1980);
    expect(line.length).toBeLessThanOrEqual(1980);
    const shown = line.split(", ").filter((p) => p.includes("collector-")).length;
    expect(shown).toBeGreaterThan(0);
    expect(line.endsWith(`, +${38 - shown}`)).toBe(true);
    expect(line).not.toMatch(/&(?!amp;)/);
    // Shared labels that grow when escaped still leave room for the groups, and end on a whole entity.
    const amp = groupsLine([{ a: "&".repeat(600), b: "1" }, { a: "&".repeat(600), b: "2" }], 1000);
    expect(amp.length).toBeLessThanOrEqual(1000);
    expect(amp).toMatch(/&amp;… · b=1, b=2$/);
  });

  it("spaces Slack posts a second apart per channel, not across channels, and doesn't hold edits", async () => {
    const times: [string, number][] = [];
    const api = {
      chat: {
        postMessage: async (a: { channel: string }) => (times.push([`post ${a.channel}`, Date.now()]), { ts: "1.1" }),
        update: async (a: { channel: string }) => void times.push([`update ${a.channel}`, Date.now()]),
        postEphemeral: async () => ({}),
        getPermalink: async () => ({ permalink: replyLink }),
      },
      conversations: { history: async () => ({ messages: [] }), replies: async () => ({ messages: [] }) },
    };
    // A 50 ms gap on the real clock: the pacer sleeps with node:timers/promises, which vitest's fake timers don't drive.
    const s = triageSlack(api, 50);
    const m = { text: "t", blocks: [] };
    const meta = { event_type: "neotags_triage", event_payload: {} };
    const start = Date.now();
    await Promise.all([s.reply("C1", "1.0", m, meta), s.reply("C1", "2.0", m, meta), s.reply("C1", "3.0", m, meta), s.update("C1", "1.1", m), s.reply("C2", "4.0", m, meta)]);
    const at = (op: string) => times.filter(([k]) => k === op).map(([, t]) => t - start);
    const c1 = at("post C1");
    expect(c1).toHaveLength(3);
    expect(c1[1]! - c1[0]!).toBeGreaterThanOrEqual(45);
    expect(c1[2]! - c1[1]!).toBeGreaterThanOrEqual(45);
    expect(at("update C1")[0]).toBeLessThan(40);
    expect(at("post C2")[0]).toBeLessThan(40);
    expect(await s.permalink("C1", "1.1")).toBe(replyLink);
  });

  it("counts other groups, not other firings: a group firing again in its burst says so", async () => {
    const refire = (e: AlertEvent, ts: string) => ({ ...e, firingStartedAt: e.firingStartedAt + 30_000_000, ts });
    const textOf = async (posts: AlertEvent[], again: AlertEvent) => {
      let t!: TriageService;
      const runs = fakeRuns([{ output: out(), during: () => t.onAlert(again) }, { output: out() }]);
      const { slack, calls } = fakeSlack();
      t = new TriageService({ cfg, runs, slack, registry: new MemoryTriageRegistry(), log, now: () => at });
      for (const e of posts) await t.onAlert(e);
      await settle(t);
      expect(runs.inputs).toHaveLength(2);
      return calls.find((c) => c.op === "reply" && c.ts === again.ts)!.m!.text;
    };
    const [p1] = storm(1);
    expect(await textOf([p1!], refire(p1!, "1796549790.000001"))).toBe("Triage · this group fired again within the alert's burst: see the triage");
    const three = storm(3);
    expect(await textOf(three, refire(three[0]!, "1796549790.000002"))).toContain("triaged with 2 other groups");
  });

  it("shows a member firing's other threads the short reply, not 'looking into this alert'", async () => {
    const both = loadConfig(env, () => cfgYaml.replace("channels: [C1]", "channels: [C1, C2]"));
    const { slack, calls } = fakeSlack();
    const t = new TriageService({ cfg: both, runs: fakeRuns([]), slack, registry: new MemoryTriageRegistry(), log, now: () => at });
    const [leader, member] = storm(2);
    await t.onAlert(leader!);
    await t.onAlert(member!);
    await t.onAlert({ ...member!, channel: "C2", ts: "1796549776.000009" });
    await settle(t);
    const c2 = calls.filter((c) => c.channel === "C2");
    expect(c2.length).toBeGreaterThan(0);
    expect(c2.some((c) => c.m!.text.includes("looking into"))).toBe(false);
    expect(c2.at(-1)!.m!.text).toContain("triaged with 1 other group");
  });

  it("triages a burst on one Pod, whichever Pod each post reaches, and replies once in every thread", async () => {
    const registry = new MemoryTriageRegistry(); // shared, as Redis is across Pods
    const { slack, calls } = fakeSlack();
    const runs = [fakeRuns([]), fakeRuns([])];
    const pods = runs.map((r) => new TriageService({ cfg, runs: r, slack, registry, log, now: () => at }));
    const posts = storm(10);
    for (const [i, e] of posts.entries()) await pods[i % 2]!.onAlert(e);
    for (const p of pods) await settle(p);
    expect(runs.map((r) => r.inputs.length)).toEqual([2, 0]);
    for (const p of posts) expect(calls.filter((c) => c.op === "reply" && c.ts === p.ts)).toHaveLength(1);
  });

  it("replies once to a firing that joins just before the leader marks the burst gathered, and one just after", async () => {
    // The two orders the gathered mark must handle: joined before it (the leader posts) and after it, before the
    // leader reads the members (both may post; the reply claim keeps it to one).
    class Hooked extends MemoryTriageRegistry {
      before?: () => Promise<void>;
      after?: () => Promise<void>;
      override async gathered(leader: string, link: string | undefined): Promise<void> {
        await this.before?.();
        await super.gathered(leader, link);
        await this.after?.();
      }
    }
    const registry = new Hooked();
    const { slack, calls } = fakeSlack();
    const runs = fakeRuns([]);
    const t = new TriageService({ cfg, runs, slack, registry, log, now: () => at });
    const [leader, early, late] = storm(3);
    registry.before = () => t.onAlert(early!);
    registry.after = () => t.onAlert(late!);
    await t.onAlert(leader!);
    await settle(t);
    expect(runs.inputs).toHaveLength(2);
    for (const p of [early!, late!]) {
      const replies = calls.filter((c) => c.op === "reply" && c.ts === p.ts);
      expect(replies).toHaveLength(1);
      expect(replies[0]!.m!.text).toContain("triaged with 2 other groups");
    }
  });

  describe("on a clock the test moves", () => {
    // The gather wait and a member's late check run on setTimeout and Date.now: fake timers drive both.
    beforeEach(() => void vi.useFakeTimers());
    // What a timer starts runs on promises: let those settle before looking.
    const flush = async () => {
      for (let i = 0; i < 200; i++) await Promise.resolve();
    };

    it("waits until no firing joined for quietSec, and no longer than windowSec", async () => {
      const quiet = loadConfig(env, () => cfgYaml.replace("burst: { quietSec: 0 }", "burst: { quietSec: 10, windowSec: 60 }"));
      try {
        const runs = fakeRuns([]);
        const t = new TriageService({ cfg: quiet, runs, slack: fakeSlack().slack, registry: new MemoryTriageRegistry(), log, now: () => at });
        const posts = storm(4);
        await t.onAlert(posts[0]!);
        // Joins at 3 s, 6 s and 14 s: the counts at 0, 10 and 20 s differ, the one at 30 s doesn't.
        for (const [ms, e] of [[3000, posts[1]], [3000, posts[2]], [8000, posts[3]]] as const) {
          await vi.advanceTimersByTimeAsync(ms);
          await t.onAlert(e!);
        }
        await vi.advanceTimersByTimeAsync(15_000); // 29 s
        await flush();
        expect(runs.inputs).toHaveLength(0);
        await vi.advanceTimersByTimeAsync(1000); // 30 s
        await flush();
        expect(runs.inputs[0]!.context!.groups).toHaveLength(4);
      } finally {
        vi.useRealTimers();
      }

      const capped = loadConfig(env, () => cfgYaml.replace("burst: { quietSec: 0 }", "burst: { quietSec: 10, windowSec: 30 }"));
      vi.useFakeTimers();
      try {
        const { lines, log: rec } = recordingLog();
        const runs = fakeRuns([]);
        const t = new TriageService({ cfg: capped, runs, slack: fakeSlack().slack, registry: new MemoryTriageRegistry(), log: rec, now: () => at });
        const posts = storm(7);
        await t.onAlert(posts[0]!);
        // A firing every 5 s (at 4, 9, ... 29 s) never lets the burst go quiet: the window ends the wait at 30 s.
        await vi.advanceTimersByTimeAsync(4000);
        for (const e of posts.slice(1)) {
          await t.onAlert(e);
          await vi.advanceTimersByTimeAsync(5000);
        }
        await flush();
        expect(runs.inputs[0]!.context!.groups).toHaveLength(7);
        expect(lines.find(([m]) => m === "triage: burst gathered")![1]).toMatchObject({ groups: 7, waitedMs: 30_000 });
      } finally {
        vi.useRealTimers();
      }
    });

    it("triages a member's firing itself when its leader never gathers the burst, and a late leader leaves it be", async () => {
      try {
        const { lines, log: rec } = recordingLog();
        const registry = new MemoryTriageRegistry(); // shared, as Redis is across Pods
        // The leader's Pod hangs on its first post (as one that died would) until the test lets it go on.
        let release!: () => void;
        const gate = new Promise<void>((r) => (release = r));
        const leaderSlack = fakeSlack();
        const stuck: TriageSlack = { ...leaderSlack.slack, reply: async (...a) => (await gate, leaderSlack.slack.reply(...a)) };
        const leaderRuns = fakeRuns([]);
        const pod1 = new TriageService({ cfg, runs: leaderRuns, slack: stuck, registry, log, now: () => at });
        const memberRuns = fakeRuns([{ output: out() }, { output: out({ verdict: "real", revision: "kept" }) }]);
        const { slack, calls } = fakeSlack();
        const pod2 = new TriageService({ cfg, runs: memberRuns, slack, registry, log: rec, now: () => at });
        const [leader, member] = storm(2);
        await pod1.onAlert(leader!);
        await pod2.onAlert(member!);
        await vi.advanceTimersByTimeAsync(179_000); // the window (120 s) plus the grace (60 s), less a second
        await flush();
        expect(memberRuns.inputs).toHaveLength(0);
        await vi.advanceTimersByTimeAsync(1000);
        await flush();
        expect(leaderRuns.inputs).toHaveLength(0);
        expect(memberRuns.inputs).toHaveLength(2);
        expect(memberRuns.inputs[0]!.context!.groups).toBeUndefined();
        expect(lines.some(([m]) => m === "triage: burst never gathered; triaging the firing alone")).toBe(true);
        expect(blockText(calls.filter((c) => c.op === "update").at(-1)!.m!)).toContain("*Real alert*");
        // The member's reply first named the leader's triage; each update names what it shows now: its own.
        expect(calls.filter((c) => c.op === "update").at(-1)!.metadata).toEqual({ event_type: "neotags_triage", event_payload: { v: 1, firing: firingKey(member!), record: recordKey(member!) } });

        // The leader was only slow: it gathers now, but the member's own triage stays in the member's thread.
        release();
        await vi.advanceTimersByTimeAsync(10);
        await flush();
        expect(leaderRuns.inputs).toHaveLength(2);
        expect(leaderSlack.calls.some((c) => c.m?.text.includes("triaged with"))).toBe(false);
      } finally {
        vi.useRealTimers();
      }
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

describe("triage command", () => {
  const at = new Date("2026-12-08T18:40:00Z");
  const twoRuns = () => fakeRuns([{ output: out() }, { output: out({ verdict: "real", revision: "revised" }) }]);
  const asked = (over: Partial<TriageCommand> = {}): TriageCommand => ({ channel: "C1", threadTs: alert.ts, ts: "1796755300.000001", user: "U7", again: false, ...over });
  /** The alert message as conversations.history returns it with include_all_metadata. */
  const posted = (p: Record<string, unknown>): SlackMessageLike => ({ ts: alert.ts, bot_id: "BMOOSE1", text: "", metadata: { event_type: "o2_alert", event_payload: p }, attachments: [{ title: "[obs]_CollectorRestarted", text: "Cluster: c1" }] });

  it("triages an alert that resolved and repeated, from its metadata, and tells the run it was asked for", async () => {
    const runs = twoRuns();
    const { slack, calls } = fakeSlack({ [`C1/${alert.ts}`]: posted(payload({ status: "resolved", refire_count: 3 })) });
    const t = new TriageService({ cfg, runs, slack, registry: new MemoryTriageRegistry(), log, now: () => at });
    await t.onCommand(asked());
    await settle(t);
    expect(runs.inputs).toHaveLength(2);
    expect(runs.inputs[0]!.context).toMatchObject({ alert: { id: alert.alertId, status: "resolved" }, message: expect.stringContaining("Cluster: c1") });
    expect(runs.inputs[0]!.notes!.join("\n")).toMatch(/asked for this triage[\s\S]*resolved now/);
    expect(calls.map((c) => c.op)).toEqual(["reply", "update", "update"]);
    expect(blockText(calls.at(-1)!.m!)).toContain(`${recordKey(alert)}|up`);
  });

  it("points to the triage already in the thread, and runs a new one on `again`", async () => {
    const runs = fakeRuns([{ output: out() }, { output: out() }, { output: out() }, { output: out({ verdict: "real", revision: "revised" }) }]);
    const { slack, calls } = fakeSlack({ [`C1/${alert.ts}`]: posted(payload()) });
    const t = new TriageService({ cfg, runs, slack, registry: new MemoryTriageRegistry(), log, now: () => at });
    await t.onAlert(alert);
    await settle(t);
    await t.onCommand(asked());
    await settle(t);
    expect(runs.inputs).toHaveLength(2);
    expect(calls.at(-1)).toMatchObject({ op: "notice", user: "U7", text: expect.stringContaining("triaged already: see my reply above") });

    await t.onCommand(asked({ again: true }));
    await settle(t);
    expect(runs.inputs).toHaveLength(4);
    const replies = calls.filter((c) => c.op === "reply");
    expect(replies).toHaveLength(2);
    const last = blockText(calls.at(-1)!.m!);
    expect(last).toContain("*Real alert*");
    expect(last).not.toContain(`${recordKey(alert)}|up`);
  });

  it("triages a post without metadata from its text", async () => {
    const runs = twoRuns();
    const post = o2Post({ ts: "1796652823.812289" });
    const { slack } = fakeSlack({ "C1/1796652823.812289": post });
    const t = new TriageService({ cfg, runs, slack, registry: new MemoryTriageRegistry(), log, now: () => at });
    await t.onCommand(asked({ threadTs: "1796652823.812289" }));
    await settle(t);
    expect(runs.inputs).toHaveLength(2);
    expect(runs.inputs[0]!.context).toMatchObject({ alert: { identity: "text", name: "[critical] [obs]_CollectorRestarted on kube_pod_container_status_restarts_total" } });
  });

  it("triages a thread that doesn't start with an alert as the issue it reports, with the replies before the request", async () => {
    const runs = twoRuns();
    const threadTs = "1796755000.000100";
    const notice = { ts: threadTs, bot_id: "BMOOSE1", text: ":warning: Routine `o2-alert-digest` delivered without the classify run's result\n• Step: `classify`" };
    const replies = [
      { ts: "1796755100.000001", user: "U5", text: "what does it mean?" },
      { ts: "1796755200.000001", bot_id: "BOTHER1", text: "" },
      { ts: "1796755300.000001", user: "U7", text: "<@UBOT> triage" },
      { ts: "1796755400.000001", user: "U6", text: "the root cause is ..." },
    ];
    const { lines, log: rec } = recordingLog();
    const { slack, calls } = fakeSlack({ [`C1/${threadTs}`]: notice }, { [`C1/${threadTs}`]: replies });
    const t = new TriageService({ cfg, runs, slack, registry: new MemoryTriageRegistry(), log: rec, now: () => at });
    await t.onCommand(asked({ threadTs }));
    await settle(t);
    expect(runs.inputs).toHaveLength(2);
    // Queried in the first platform's org; only the replies before the request, the empty one left out.
    expect(runs.inputs[0]!.mcp).toEqual({ only: ["o2"] });
    expect(runs.inputs[0]!.context).toEqual({
      alert: { identity: "request", org: "default", posted_at: "2026-12-08T18:36:40.000Z", o2_base_url: BASE },
      message: expect.stringContaining("delivered without the classify run's result"),
      thread: [{ at: "2026-12-08T18:38:20.000Z", from: "user U5", text: "what does it mean?" }],
    });
    expect(runs.inputs[0]!.question).toMatch(/^Triage the issue the Slack thread/);
    expect(runs.inputs[1]!.question).toMatch(/what drove it, not only what failed/);
    const notes = runs.inputs[0]!.notes!.join("\n");
    expect(notes).toContain("doesn't start with an O2 alert");
    expect(notes).not.toContain("after the alert was posted");
    const final = blockText(calls.at(-1)!.m!);
    expect(final).toContain("not an alert, triaged on request");
    expect(final).toMatch(/triage\/2026-12-08\/request-[0-9a-f]{16}\|up/);
    expect(lines.find(([m]) => m === "triage requested")![1]).toMatchObject({ identity: "request", ts: threadTs });
  });

  it("triages a thread on request in the org its first message links to", async () => {
    const runs = twoRuns();
    const { slack } = fakeSlack({ "C1/1.1": { ts: "1.1", user: "U5", text: `errors on <${LIVE}/web/logs?org_identifier=default|this query> since 9:00` } });
    const t = new TriageService({ cfg, runs, slack, registry: new MemoryTriageRegistry(), log, now: () => at });
    await t.onCommand(asked({ threadTs: "1.1" }));
    await settle(t);
    expect(runs.inputs.map((i) => i.mcp)).toEqual([{ only: ["o2live"] }, { only: ["o2live"] }]);
    expect(runs.inputs[0]!.context).toMatchObject({ alert: { identity: "request", o2_base_url: LIVE } });
  });

  it("says and logs why a request starts no triage", async () => {
    const runs = fakeRuns([{ output: out() }, { output: out() }]);
    const other = posted(payload({ base_url: "https://o2-other.example.com/" }));
    const { lines, log: rec } = recordingLog();
    const { slack, calls } = fakeSlack({ "C1/2.2": { ...other, ts: "2.2" }, [`C1/${alert.ts}`]: posted(payload()) });
    const t = new TriageService({ cfg, runs, slack, registry: new MemoryTriageRegistry(), log: rec, now: () => at });
    await t.onCommand(asked({ threadTs: "2.2" }));
    await t.onCommand(asked());
    await settle(t);
    await t.onCommand(asked());
    expect(runs.inputs).toHaveLength(2);
    expect(calls.filter((c) => c.op === "notice").map((c) => c.text)).toEqual([
      expect.stringContaining("I don't triage alerts from https://o2-other.example.com"),
      expect.stringContaining("This thread is triaged already"),
    ]);
    expect(lines.filter(([m]) => m === "triage: request not triaged").map(([, f]) => [f.ts, f.why])).toEqual([
      ["2.2", "O2 platform not in triage.platforms"],
      [alert.ts, "triaged already"],
    ]);
  });

  it("says so when Slack refuses to read the thread's first message", async () => {
    const runs = fakeRuns([]);
    const { slack, calls } = fakeSlack();
    const refusing: TriageSlack = { ...slack, message: async () => Promise.reject(new Error("not_in_channel")) };
    const t = new TriageService({ cfg, runs, slack: refusing, registry: new MemoryTriageRegistry(), log, now: () => at });
    await t.onCommand(asked());
    await settle(t);
    expect(runs.inputs).toHaveLength(0);
    expect(calls).toEqual([expect.objectContaining({ op: "notice", user: "U7", text: expect.stringContaining("couldn't read this thread's first message") })]);
  });

  it("is `triage`, `triage this` or `triage it`, with an optional `again`, and nothing longer", () => {
    for (const s of ["triage", " Triage this", "triage again", "triage it again."]) expect(TRIAGE_COMMAND.test(s), s).toBe(true);
    expect(TRIAGE_COMMAND.exec("triage this again")?.[1]).toBeTruthy();
    for (const s of ["triage this alert and explain the cause", "why did this fire? triage", "triaged?"]) expect(TRIAGE_COMMAND.test(s), s).toBe(false);
  });
});

describe("follow-ups", () => {
  const at = new Date("2026-12-06T09:37:00Z");
  const zhCfg = loadConfig(env, () => `${cfgYaml}  channelLanguages: { C1: zh }\n`);
  const asked = (text: string, ts = "1796549950.000001"): FollowUp => ({ channel: "C1", threadTs: alert.ts, ts, user: "U7", text, botUserId: BOT });
  const triageRuns = (...more: Parameters<typeof fakeRuns>[0]) => fakeRuns([{ output: out() }, { output: out({ revision: "kept", detail: "the OOM events match the restarts" }) }, ...more]);

  it("answers in a triaged thread with the triage's answer, evidence and the thread so far, in the channel's language", async () => {
    const runs = triageRuns({ answer: "**不是误报**：重启与 OOM 同时发生 [E1]，过去 24 小时又有 2 次 [E2]。" });
    const { slack, calls, said } = fakeSlack();
    const t = new TriageService({ cfg: zhCfg, runs, slack, registry: new MemoryTriageRegistry(), log, now: () => at });
    await t.onAlert(alert);
    await settle(t);
    said.push({ channel: "C1", thread_ts: alert.ts, ts: "1796549900.000001", user: "U5", text: "looks like yesterday's" });
    said.push({ channel: "C1", thread_ts: alert.ts, ts: "1796549950.000001", user: "U7", text: `<@${BOT}> why do you think it's a false positive?` });
    expect(await t.onFollowUp(asked("why do you think it's a false positive?"))).toBe(true);
    await settle(t);

    const f = runs.inputs[2]!;
    expect(f).toMatchObject({ source: "triage", phase: "followup", sessionId: runs.inputs[0]!.sessionId, user: "U7", question: "why do you think it's a false positive?", mcp: { only: ["o2"] } });
    expect(f.outputSchema).toBeUndefined();
    expect(f.context).toMatchObject({
      alert: { name: alert.alertName, onset: "2026-12-06T09:36:14.980Z" },
      message: expect.stringContaining("is firing"),
      triage: { shown: "full", answer: { verdict: "duplicate", detail: "the OOM events match the restarts" }, evidence: [{ id: "E1", tool: "SearchSQL", stream: "triggers", sql: 'SELECT * FROM "triggers" LIMIT 10', output: "10 rows" }] },
    });
    // The triage's reply is its memory and the question is the question: only the rest of the thread is history.
    expect(f.history).toEqual([{ role: "user", content: "@U5: looks like yesterday's" }]);
    expect(f.notes!.join("\n")).toContain("Answer in Simplified Chinese");

    const replies = calls.filter((c) => c.op === "reply");
    expect(replies.map((c) => c.metadata)).toEqual([
      { event_type: "neotags_triage", event_payload: { v: 1, firing: firingKey(alert), record: recordKey(alert) } },
      { event_type: "neotags_triage", event_payload: { v: 1, firing: firingKey(alert), record: recordKey(alert), followup: true } },
    ]);
    const last = calls.at(-1)!;
    expect(last).toMatchObject({ op: "update", ts: "1796549800.000101" });
    const [body, references, footer] = last.m!.blocks as { text?: { text: string }; elements?: { text: string }[] }[];
    expect(body!.text!.text).toMatch(/^\*不是误报\*：重启与 OOM 同时发生 <https:\/\/o2\.example\.com\/web\/logs\?[^|]+\|\[1\]>，过去 24 小时又有 2 次 <[^|]+\|\[2\]>。$/);
    // The triage's evidence keeps its label; the follow-up's own query is named by what ran.
    expect(references!.elements!.map((e) => e.text.replace(/^<[^|]+\|/, "").replace(/>$/, ""))).toEqual(["*参考*", "[1] SystemOOM events", "[2] SQL · triggers"]);
    expect(footer!.elements![0]!.text).toBe("1 次查询 · 42 秒");
  });

  it("after a restart, answers from the run record in the store, and says so when there is none", async () => {
    const store = new MemoryArtifactStore();
    const { slack, calls } = fakeSlack();
    const before = new TriageService({ cfg, runs: fakeRuns([{ output: out() }, { output: out({ verdict: "real", revision: "revised" }) }]), slack, registry: new MemoryTriageRegistry(), store, log, now: () => at });
    await before.onAlert(alert);
    await settle(before);

    const runs = fakeRuns([{ answer: "It is real: [E1]." }]);
    const after = new TriageService({ cfg, runs, slack, registry: new MemoryTriageRegistry(), store, log, now: () => at });
    expect(await after.onFollowUp(asked("check the last 24 h too"))).toBe(true);
    await settle(after);
    expect(runs.inputs[0]!.context).toMatchObject({ triage: { shown: "full", answer: { verdict: "real" }, evidence: [{ id: "E1", output: "10 rows" }] } });
    expect(runs.inputs[0]!.notes!.join("\n")).toContain("Answer in English");
    expect(blockText(calls.at(-1)!.m!)).toContain("It is real");

    const lost = new TriageService({ cfg, runs, slack, registry: new MemoryTriageRegistry(), log, now: () => at });
    expect(await lost.onFollowUp(asked("and now?", "1796549990.000001"))).toBe(true);
    await settle(lost);
    expect(runs.inputs).toHaveLength(1);
    expect(calls.at(-1)).toMatchObject({ op: "notice", user: "U7", text: expect.stringContaining("can't find this triage's record") });
  });

  it("says so in the thread when the follow-up run gives no answer, and why", async () => {
    const runs = triageRuns({ state: "failed", reason: "model unavailable" }, { answer: "  " });
    const { slack, calls } = fakeSlack();
    const t = new TriageService({ cfg, runs, slack, registry: new MemoryTriageRegistry(), log, now: () => at });
    await t.onAlert(alert);
    await settle(t);
    await t.onFollowUp(asked("why?"));
    await settle(t);
    expect(calls.at(-1)).toMatchObject({ op: "update", ts: "1796549800.000101" });
    expect(blockText(calls.at(-1)!.m!)).toContain("I couldn't answer that (model unavailable)");
    // A run that finished without text did start: it says the model gave no answer.
    await t.onFollowUp(asked("and now?", "1796549990.000001"));
    await settle(t);
    expect(blockText(calls.at(-1)!.m!)).toContain("I couldn't answer that (the model gave no answer)");
  });

  it("leaves an empty mention, a thread without a triage and other apps' metadata to the router", async () => {
    const runs = fakeRuns([]);
    const { slack, said } = fakeSlack();
    const registry = new MemoryTriageRegistry();
    const t = new TriageService({ cfg, runs, slack, registry, log, now: () => at });
    expect(await t.onFollowUp(asked("what is this?"))).toBe(false);
    expect(await t.onFollowUp({ ...asked("what is this?"), channel: "C9" })).toBe(false);
    // Another app's message with our metadata names a record of its choosing: it isn't a triage reply.
    await registry.remember(firingKey(alert), { v: 1, record: recordKey(alert), alert, evidence: [] });
    said.push({ channel: "C1", thread_ts: alert.ts, ts: "1796549800.000500", user: "UOTHER", metadata: { event_type: "neotags_triage", event_payload: { v: 1, firing: firingKey(alert), record: recordKey(alert) } } });
    expect(await t.onFollowUp(asked("what is this?"))).toBe(false);
    // A bare mention in a triaged thread gets the router's help, not a model run with no question.
    await slack.reply("C1", alert.ts, renderPending("en"), { event_type: "neotags_triage", event_payload: { v: 1, firing: firingKey(alert), record: recordKey(alert) } });
    expect(await t.onFollowUp(asked("  "))).toBe(false);
    expect(await t.onFollowUp(asked("what is this?"))).toBe(true);
    await settle(t);
    expect(runs.inputs).toHaveLength(1);
  });

  it("says so while the triage is under way, in the channel's language, and how to run a new one", async () => {
    const zhCfg = loadConfig(env, () => `${cfgYaml}  channelLanguages: { C1: zh }\n`);
    for (const [c, text] of [[cfg, "`triage again` runs a new triage"], [zhCfg, "这条告警还在分析中"]] as const) {
      const runs = fakeRuns([]);
      const { slack, calls } = fakeSlack();
      const registry = new MemoryTriageRegistry();
      const t = new TriageService({ cfg: c, runs, slack, registry, log, now: () => at });
      const firing = firingKey(alert);
      await registry.publish(firing, { seq: 1, rendered: renderPending("en"), shows: { firing, record: recordKey(alert) } });
      await slack.reply("C1", alert.ts, renderPending("en"), { event_type: "neotags_triage", event_payload: { v: 1, firing, record: recordKey(alert) } });
      expect(await t.onFollowUp(asked("what is this?"))).toBe(true);
      await settle(t);
      expect(runs.inputs).toHaveLength(0);
      expect(calls.at(-1)).toMatchObject({ op: "notice", user: "U7", text: expect.stringContaining(text) });
    }
  });

  it("follows the thread's latest triage, after `triage again`", async () => {
    const runs = fakeRuns([{ answer: "ok" }]);
    const { slack } = fakeSlack();
    const registry = new MemoryTriageRegistry();
    const t = new TriageService({ cfg, runs, slack, registry, log, now: () => at });
    const again = `${firingKey(alert)}#again:1796549900.000001`;
    for (const firing of [firingKey(alert), again]) {
      await registry.remember(firing, { v: 1, record: recordKey(alert, firing), alert, evidence: [] });
      await slack.reply("C1", alert.ts, renderPending("en"), { event_type: "neotags_triage", event_payload: { v: 1, firing, record: recordKey(alert, firing) } });
    }
    expect(await t.onFollowUp(asked("and now?"))).toBe(true);
    await settle(t);
    expect(runs.inputs[0]!.sessionId).toBe(`triage:${recordKey(alert, again).slice("triage/".length)}`);
  });

  it("says why a follow-up the run manager refused didn't start", async () => {
    const runs = triageRuns("refuse");
    const { slack, calls } = fakeSlack();
    const t = new TriageService({ cfg, runs, slack, registry: new MemoryTriageRegistry(), log, now: () => at });
    await t.onAlert(alert);
    await settle(t);
    await t.onFollowUp(asked("why?"));
    await settle(t);
    expect(blockText(calls.at(-1)!.m!)).toContain("I couldn't answer that (draining)");
  });

  it("carries a follow-up's queries into the next one, and its answer into the next one's history; not a failed one", async () => {
    const runs = triageRuns({ answer: "First answer [E2]." }, { state: "failed", reason: "model unavailable" }, { answer: "Third." });
    const { slack, said } = fakeSlack({}, {}, { afterSaid: true });
    const t = new TriageService({ cfg, runs, slack, registry: new MemoryTriageRegistry(), log, now: () => at });
    await t.onAlert(alert);
    await settle(t);
    const ask = async (text: string, ts: string) => {
      said.push({ channel: "C1", thread_ts: alert.ts, ts, user: "U7", text: `<@${BOT}> ${text}` });
      await t.onFollowUp(asked(text, ts));
      await settle(t);
    };
    await ask("one", "1796549901.000001");
    await ask("two", "1796549902.000001");
    await ask("three", "1796549903.000001");
    const [, second, third] = runs.inputs.slice(2);
    // The first follow-up's own query (E2, after the triage's E1) is the second's evidence too; the failed second
    // follow-up added nothing.
    for (const i of [second, third]) expect(i!.context).toMatchObject({ triage: { evidence: [{ id: "E1" }, { id: "E2" }] } });
    // The failed follow-up's reply isn't a turn of the history; the first's answer is.
    expect(third!.history).toEqual([
      { role: "user", content: "@U7: one" },
      { role: "assistant", content: expect.stringContaining("First answer") },
      { role: "user", content: "@U7: two" },
    ]);
  });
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
    expect(() => loadConfig(env, () => cfgYaml.replace("burst: { quietSec: 0 }", "burst: { quietSec: 200 }"))).toThrow(/must not exceed triage.burst.windowSec/);
    expect(() => loadConfig(env, () => `${cfgYaml}  channelLanguages: { C9: zh }\n`)).toThrow(/"C9"\s*\],\s*"message": "not one of triage.channels"/);
    expect(() => loadConfig(env, () => cfgYaml.replace("{ default: o2 }", "{ default: nope }"))).toThrow(/MCP server .*nope.* is not in mcp.servers/);
    expect(() => loadConfig(env, () => cfgYaml.replace("{ default: o2live }", "{ default: o2 }"))).toThrow(/MCP server .*o2.* already queries org default of https:\/\/o2.example.com/);
    expect(() => loadConfig(env, () => cfgYaml.replace(LIVE, BASE))).toThrow(/platform https:\/\/o2.example.com is listed twice/);
    expect(() => loadConfig(env, () => `${cfgYaml}  requestOrg: { baseUrl: ${LIVE}, org: other }\n`)).toThrow(/org other of https:\/\/o2-live.example.com is not in triage.platforms/);
    expect(loadConfig(env, () => `${cfgYaml}  requestOrg: { baseUrl: ${LIVE}/, org: default }\n`).triage.requestOrg).toEqual({ baseUrl: LIVE, org: "default" });
    // Two orgs on the first platform: no default, whatever order the config's map arrives in.
    const twoOrgs = cfgYaml.replace("{ default: o2 }", "{ default: o2, other: o2live }").replace(`    - { baseUrl: ${LIVE}, orgs: { default: o2live } }\n`, "");
    expect(() => loadConfig(env, () => twoOrgs)).toThrow(/the first platform \(https:\/\/o2.example.com\) has several orgs: set triage.requestOrg/);
    expect(loadConfig(env, () => `${twoOrgs}  requestOrg: { baseUrl: ${BASE}, org: other }\n`).triage.requestOrg).toEqual({ baseUrl: BASE, org: "other" });
    expect(() => loadConfig(env, () => cfgYaml.replace("{ default: o2live }", "{}"))).toThrow(/a platform needs at least one org/);
    expect(cfg.triage.platforms[0]!.baseUrl).toBe(BASE);
    expect(cfg.agent.wallClockSec.triage).toBe(600);
    const text = (s: string) => () => loadConfig(env, () => `${cfgYaml}  textAlerts: { enabled: true${s} }\n`);
    expect(text("")).toThrow(/needs bot ids/);
    expect(text(`, bots: ["*"]`)).not.toThrow();
  });
});
