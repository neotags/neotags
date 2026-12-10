import { panelTool, sqlCallArgs, type SqlCallArgs } from "../gateway/o2-events.js";
import { splitToolName } from "../guardrails/tools.js";

/** One query a triage run made, numbered in call order: what the answer cites as [E<n>]. */
export interface Evidence {
  id: string;
  /** The MCP server and the O2 tool (tools_call unwrapped). */
  server: string;
  tool: string;
  /** The O2 org the server queries, when it is the run's org's server (triage.platforms). */
  org?: string;
  /** The arguments that ran (after the tool guard's defaults). */
  args: Record<string, unknown>;
  /** SearchSQL: the query as it ran, with its window. */
  sql?: SqlCallArgs;
  /** PrometheusRangeQuery: the PromQL and its window as given. */
  promql?: { query: string; start?: string; end?: string };
  /** GetAlert, ListAlerts of one alert: the alert it read, for a link to its page. */
  alertId?: string;
  /** What the tool returned, as the observer saw it (capped). */
  output?: string;
}

/** Most entries a run gets; later calls are not numbered, so the answer can't cite past what is shown. */
const MAX_ENTRIES = 60;

/**
 * The evidence ledger of one triage run: every MCP query that ran gets an id, written before its result so the model
 * can cite it, and code builds the links from what actually ran (never from what the model writes).
 */
export class Ledger {
  private byCall = new Map<string, Evidence>();
  private list: Evidence[];
  /** Alert id → folder id, from ListAlerts results: an alert's page needs its folder. */
  private folders = new Map<string, string>();
  /** The next entry's number, after `prior`'s. */
  private next: number;
  private added = 0;

  /**
   * @param orgOf the O2 org an MCP server queries (its entry in triage.platforms, reversed).
   * @param prior an earlier run's entries the answer may cite too (a follow-up's triage), and the alert folders that run
   *   learned, so its alert evidence still links to the alert's page; new entries are numbered after its ids.
   */
  constructor(
    private orgOf: (server: string) => string | undefined,
    prior: { evidence?: readonly Evidence[]; folders?: Readonly<Record<string, string>> } = {},
  ) {
    this.list = [...(prior.evidence ?? [])];
    this.next = 1 + Math.max(0, ...this.list.map((e) => Number(e.id.slice(1)) || 0));
    for (const [alert, folder] of Object.entries(prior.folders ?? {})) this.folders.set(alert, folder);
  }

  /** RunInput.annotateTool: numbers a successful MCP call and tells the model how to cite it. */
  annotate = (call: { id: string; name: string; args: unknown; isError: boolean }): string | undefined => {
    if (call.isError || !splitToolName(call.name) || this.added >= MAX_ENTRIES) return undefined;
    const t = panelTool(call.name, call.args);
    if (!t.server) return undefined;
    const id = `E${this.next++}`;
    this.added++;
    const org = this.orgOf(t.server);
    const e: Evidence = { id, server: t.server, tool: t.tool, args: t.args, ...(org && { org }) };
    if (t.tool === "SearchSQL") {
      const sql = sqlCallArgs(t.args);
      if (sql) e.sql = sql;
    } else if (t.tool === "PrometheusRangeQuery" && typeof t.args.query === "string") {
      e.promql = { query: t.args.query, ...(typeof t.args.start === "string" && { start: t.args.start }), ...(typeof t.args.end === "string" && { end: t.args.end }) };
    } else if (t.tool === "GetAlert" && typeof t.args.alert_id === "string") {
      e.alertId = t.args.alert_id;
    }
    this.byCall.set(call.id, e);
    this.list.push(e);
    return `Evidence ${id}: cite this result as [${id}].`;
  };

  /** RunObserver.toolEnd: keeps what the call returned with its entry, and the folders ListAlerts named. */
  record(end: { id: string; output: string }): void {
    const e = this.byCall.get(end.id);
    if (!e) return;
    e.output = end.output;
    if (e.tool === "ListAlerts") {
      const items = listedAlerts(end.output);
      for (const a of items) this.folders.set(a.alert_id, a.folder_id);
      if (items.length === 1) e.alertId = items[0]!.alert_id;
    }
  }

  folderOf(alertId: string): string | undefined {
    return this.folders.get(alertId);
  }

  /** Alert id → folder id, as a record keeps it. */
  folderMap(): Record<string, string> {
    return Object.fromEntries(this.folders);
  }

  get(id: string): Evidence | undefined {
    return this.list.find((e) => e.id === id);
  }

  entries(): readonly Evidence[] {
    return this.list;
  }
}

/** The alerts of a ListAlerts result (its JSON, after any evidence line the annotation put first). */
function listedAlerts(output: string): { alert_id: string; folder_id: string }[] {
  const json = output.slice(output.indexOf("{"));
  try {
    const items = (JSON.parse(json) as { items?: unknown }).items;
    if (!Array.isArray(items)) return [];
    return items.filter((a): a is { alert_id: string; folder_id: string } => typeof a?.alert_id === "string" && typeof a?.folder_id === "string");
  } catch {
    return [];
  }
}

/** The O2 web app's logs page with the query, window and org that ran: the panel's own "View in Logs" scheme. */
export function logsLink(baseUrl: string, org: string, sql: SqlCallArgs): string {
  const q = sql.request_body.query;
  const params = new URLSearchParams({
    org_identifier: org,
    stream_type: sql.stream_type,
    stream: sql.stream_name,
    refresh: "0",
    sql_mode: "true",
    quick_mode: "false",
    show_histogram: "true",
    from: String(q.start_time),
    to: String(q.end_time),
    query: Buffer.from(q.sql, "utf8").toString("base64"),
    fn_editor: "false",
  });
  return `${baseUrl}/web/logs?${params.toString()}`;
}
