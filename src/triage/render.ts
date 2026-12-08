import type { AlertEvent } from "./event.js";
import { logsLink, type Evidence, type Ledger } from "./ledger.js";
import { SHOWN_ACTIONS, SHOWN_CHARS, SHOWN_EVIDENCE, type TriageOutput } from "./output.js";

/** Button action of a rating; its value is `<record key>|up` or `<record key>|down`. Not `<skill>:<action>`. */
export const RATE_ACTION = "triage.rate";

const VERDICT: Record<TriageOutput["verdict"], string> = {
  real: "Real",
  false_positive: "False positive",
  duplicate: "Duplicate",
  unconfirmed: "Unconfirmed",
};
const URGENCY: Record<TriageOutput["urgency"], string> = { act_now: "Act now", watch: "Watch", no_action: "No action" };

/** Slack section text is at most 3000 characters; a link that would not fit is left out, the query stays. */
const SECTION_CHARS = 3000;
const QUERY_CHARS = 400;

/** mrkdwn control characters in text the model or the alert wrote. */
export const esc = (s: string) => s.replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;");
const cut = (s: string, n: number) => (s.length > n ? `${s.slice(0, n - 1)}…` : s);
/** Backticks would end the code span. */
const code = (s: string) => `\`${cut(s.replace(/`/g, "'").replace(/\s+/g, " ").trim(), QUERY_CHARS)}\``;

const pad = (n: number) => String(n).padStart(2, "0");
/** `2026-12-06 09:30 UTC` from microseconds. */
export function utc(us: number): string {
  const d = new Date(Math.floor(us / 1000));
  return `${d.getUTCFullYear()}-${pad(d.getUTCMonth() + 1)}-${pad(d.getUTCDate())} ${pad(d.getUTCHours())}:${pad(d.getUTCMinutes())} UTC`;
}
function window(fromUs: number, toUs: number): string {
  const a = utc(fromUs);
  const b = utc(toUs);
  // Same day: the end time only.
  return a.slice(0, 10) === b.slice(0, 10) ? `${a.slice(0, 16)}–${b.slice(11)}` : `${a.slice(0, 16)} – ${b}`;
}

/** One evidence line: the model's finding, then what ran, its window and a link to open it in O2. */
function evidenceLine(e: Evidence | undefined, id: string, finding: string, baseUrl: string): string {
  if (!e) return `• ${esc(finding)} _(cites ${esc(id)}, which no query of this run has)_`;
  const where = e.sql ? `${e.org ?? e.server}, ${e.sql.stream_name}` : (e.org ?? e.server);
  if (e.sql) {
    const q = e.sql.request_body.query;
    const head = `• *${e.id}* ${esc(finding)}\n${code(q.sql)} · ${esc(where)} · ${window(q.start_time, q.end_time)}`;
    if (e.org) {
      const line = `${head} · <${logsLink(baseUrl, e.org, e.sql)}|open in O2>`;
      if (line.length <= SECTION_CHARS) return line;
    }
    return head;
  }
  if (e.promql) {
    const span = e.promql.start && e.promql.end ? ` · ${esc(e.promql.start)} – ${esc(e.promql.end)}` : "";
    return `• *${e.id}* ${esc(finding)}\n${code(e.promql.query)} · ${esc(where)}, PromQL${span}`;
  }
  return `• *${e.id}* ${esc(finding)}\n${esc(e.tool)} · ${esc(where)}`;
}

export type Phase = { kind: "first_look" } | { kind: "full"; at: Date } | { kind: "first_look_failed" };

export interface Rendered {
  text: string;
  blocks: unknown[];
}

const section = (text: string) => ({ type: "section", text: { type: "mrkdwn", text: cut(text, SECTION_CHARS) } });
const context = (text: string) => ({ type: "context", elements: [{ type: "mrkdwn", text: cut(text, 2000) }] });

function status(phase: Phase, out: TriageOutput | undefined): string {
  if (phase.kind === "first_look") return ":mag: *First look* · investigating further, this reply will be updated";
  if (phase.kind === "first_look_failed") return ":mag: *Triage* · no first look (it didn't finish in time) · investigating";
  const rev = out?.revision ? ` · first look ${out.revision}` : "";
  return `:mag: *Triage* · updated ${pad(phase.at.getUTCHours())}:${pad(phase.at.getUTCMinutes())} UTC${rev}`;
}

/** The reply before any answer: posted at once, so the thread shows the alert is being looked at. */
export function renderPending(): Rendered {
  const t = ":mag: *Triage* · looking into this alert…";
  return { text: "Looking into this alert…", blocks: [context(t)] };
}

/**
 * The triage reply: a status line, the verdict, the cause, evidence lines with links built from the ledger, next
 * actions, and the rating buttons. `ratingKey` is the run record's key the ratings are stored under; `ratingTrace`,
 * the triage's traceparent, puts each rating in the triage's trace.
 */
export function renderTriage(o: { out: TriageOutput; ledger: Ledger; alert: AlertEvent; phase: Phase; ratingKey?: string; ratingTrace?: string; footer?: string }): Rendered {
  const { out, ledger, alert, phase } = o;
  // Each field as much as the reply shows of it (the output itself is never cut), escaped.
  const f = (field: keyof typeof SHOWN_CHARS, s: string) => esc(cut(s, SHOWN_CHARS[field]));
  const verdict = `*${VERDICT[out.verdict]}* (confidence ${out.confidence}) · ${URGENCY[out.urgency]} · ${f("state", out.state)}`;
  const blocks: unknown[] = [context(status(phase, out)), section(`${verdict}\n${f("reason", out.reason)}${out.duplicate_of ? `\nDuplicate of: ${f("duplicate_of", out.duplicate_of)}` : ""}`)];
  blocks.push(section(`*Cause*: ${f("cause", out.cause)}\n*Impact*: ${f("impact", out.impact)}\n*Rule*: ${f("rule", out.rule)}`));
  if (out.evidence.length) {
    blocks.push(section("*Evidence*"));
    for (const ev of out.evidence.slice(0, SHOWN_EVIDENCE)) blocks.push(section(evidenceLine(ledger.get(ev.id), ev.id, cut(ev.finding, SHOWN_CHARS.finding), alert.baseUrl)));
  }
  const actions = out.next_actions.slice(0, SHOWN_ACTIONS);
  if (actions.length) blocks.push(section(`*Next actions*\n${actions.map((a) => `• ${f("action", a.action)} (${f("who", a.who)})`).join("\n")}`));
  if (out.not_checked) blocks.push(section(`*Not checked*: ${f("not_checked", out.not_checked)}`));
  if (o.footer) blocks.push(context(o.footer));
  if (o.ratingKey && phase.kind === "full") {
    const value = (r: "up" | "down") => `${o.ratingKey}|${r}${o.ratingTrace ? `|${o.ratingTrace}` : ""}`;
    blocks.push({
      type: "actions",
      elements: [
        { type: "button", action_id: `${RATE_ACTION}.up`, text: { type: "plain_text", text: "👍 Helpful" }, value: value("up") },
        { type: "button", action_id: `${RATE_ACTION}.down`, text: { type: "plain_text", text: "👎 Not helpful" }, value: value("down") },
      ],
    });
  }
  return { text: `${VERDICT[out.verdict]} (${out.confidence}) · ${URGENCY[out.urgency]}: ${cut(out.reason, 200)}`, blocks };
}

/** The first look didn't come back: the reply says the triage goes on. */
export function renderNoFirstLook(): Rendered {
  return { text: "Investigating this alert…", blocks: [context(status({ kind: "first_look_failed" }, undefined))] };
}

/** The full run failed too: what is left is to say so, with what the first look found when there was one. */
export function renderFailed(reason: string): Rendered {
  const t = `:warning: *Triage* · couldn't finish (${esc(cut(reason, 200))}). Triage this alert by hand.`;
  return { text: "Triage couldn't finish.", blocks: [context(t)] };
}
