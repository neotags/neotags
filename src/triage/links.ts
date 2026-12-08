import type { Evidence, Ledger } from "./ledger.js";
import { logsLink } from "./ledger.js";

/** Microseconds of an RFC 3339 time or epoch seconds, as O2's pages take `from` and `to`; undefined when unreadable. */
function micros(t: string | undefined): number | undefined {
  if (!t) return undefined;
  const ms = /^\d+(\.\d+)?$/.test(t) ? Number(t) * 1000 : Date.parse(t);
  return Number.isFinite(ms) ? Math.round(ms * 1000) : undefined;
}

/** O2's metrics page with a PromQL query and its window: the page's own share-link scheme (buildMetricsUrl). */
export function metricsLink(baseUrl: string, org: string, promql: NonNullable<Evidence["promql"]>): string {
  const params = new URLSearchParams({ org_identifier: org, query_type: "promql", query: Buffer.from(promql.query, "utf8").toString("base64") });
  const from = micros(promql.start);
  const to = micros(promql.end);
  if (from !== undefined && to !== undefined && to > from) {
    params.set("from", String(from));
    params.set("to", String(to));
  }
  return `${baseUrl}/web/metrics?${params.toString()}`;
}

/** An alert's status page (its state and history, read-only), as the O2 panel opens it. */
export function alertLink(baseUrl: string, org: string, alertId: string, folderId: string): string {
  return `${baseUrl}/web/alerts/detail/${encodeURIComponent(alertId)}?${new URLSearchParams({ folder: folderId, org_identifier: org }).toString()}`;
}

/**
 * Where an evidence entry opens in O2, built from what ran: SQL in the logs page, PromQL in the metrics page, an
 * alert's tools on its status page (when the run listed the alert's folder). Undefined for anything else, and for a
 * server outside the alert's platform (no org).
 */
export function evidenceUrl(e: Evidence, baseUrl: string, ledger: Pick<Ledger, "folderOf">): string | undefined {
  if (!e.org) return undefined;
  if (e.sql) return logsLink(baseUrl, e.org, e.sql);
  if (e.promql) return metricsLink(baseUrl, e.org, e.promql);
  if (e.alertId) {
    const folder = ledger.folderOf(e.alertId);
    if (folder) return alertLink(baseUrl, e.org, e.alertId, folder);
  }
  return undefined;
}

/** Shortens an O2 link through the MCP server's O2 (its short-URL API); undefined when it can't. */
export type Shortener = (server: string, url: string) => Promise<string | undefined>;

const SHORTEN_TIMEOUT_MS = 5000;

/**
 * A Shortener for MCP servers that are O2's own endpoint (`…/api/<org>/mcp`): it posts to `…/api/<org>/short` with
 * the server's configured headers (the service account), and returns O2's `/web/short/<id>` link. A server whose URL
 * is not an O2 MCP endpoint is not shortened.
 */
export function o2Shortener(
  servers: readonly { name: string; url: string; headersFromEnv: Record<string, string> }[],
  env: NodeJS.ProcessEnv,
  fetchFn: typeof fetch = fetch,
): Shortener {
  const endpoints = new Map<string, { url: string; headers: Record<string, string> }>();
  for (const s of servers) {
    const m = /^(.*\/api\/[^/]+)\/mcp\/?$/.exec(s.url);
    if (!m) continue;
    const headers: Record<string, string> = { "content-type": "application/json" };
    for (const [h, v] of Object.entries(s.headersFromEnv)) if (env[v]) headers[h] = env[v]!;
    endpoints.set(s.name, { url: `${m[1]}/short`, headers });
  }
  return async (server, url) => {
    const ep = endpoints.get(server);
    if (!ep) return undefined;
    try {
      const r = await fetchFn(ep.url, { method: "POST", headers: ep.headers, body: JSON.stringify({ original_url: url }), signal: AbortSignal.timeout(SHORTEN_TIMEOUT_MS) });
      if (!r.ok) return undefined;
      const short = ((await r.json()) as { short_url?: unknown }).short_url;
      return typeof short === "string" && /^https?:\/\//.test(short) ? short : undefined;
    } catch {
      return undefined;
    }
  };
}
