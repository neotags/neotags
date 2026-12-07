import type { Logger } from "pino";
import type { ArtifactStore } from "../artifacts/index.js";
import type { Config } from "../config/index.js";
import type { EventDedupe } from "../gateway/dedupe.js";
import type { RunManager } from "../runs/index.js";
import type { RunInput, RunResult } from "../runs/types.js";
import { firingKey, type AlertEvent } from "./event.js";
import { Ledger, type Evidence } from "./ledger.js";
import { FIRST_LOOK_SCHEMA, FULL_SCHEMA, type TriageOutput } from "./output.js";
import { renderFailed, renderNoFirstLook, renderPending, renderTriage, utc, type Rendered } from "./render.js";

/** Metadata of the bot's own triage replies: another event type than O2's, so a reply never starts a triage. */
export const REPLY_EVENT_TYPE = "neotags_triage";

/** What the service needs of Slack; the gateway implements it with the bot's client. */
export interface TriageSlack {
  /** Posts a thread reply; returns its ts. */
  reply(channel: string, threadTs: string, m: Rendered, metadata: { event_type: string; event_payload: Record<string, unknown> }): Promise<string>;
  update(channel: string, ts: string, m: Rendered): Promise<void>;
  /** The alert message as text (best effort): what the rule's author wrote, the scope and value. */
  messageText(channel: string, ts: string): Promise<string | undefined>;
}

export interface TriageOptions {
  cfg: Pick<Config, "triage">;
  runs: Pick<RunManager, "submit">;
  slack: TriageSlack;
  /** Keys are firings: O2 posts a firing once, and a redelivered event must not start a second triage. */
  dedupe: EventDedupe;
  /** Run records and ratings, under triage/; without one they are only logged. */
  store?: ArtifactStore;
  /** Agent versions (skill packs) of the triage entry, kept with each record. */
  version?: string;
  log: Pick<Logger, "info" | "warn" | "error">;
  now?: () => Date;
}

/** Longest alert message text the model gets. */
const MESSAGE_CHARS = 6000;
/** Evidence output kept in a record, per entry. */
const RECORD_OUTPUT_CHARS = 4000;

const NOTES = [
  "This answer goes to the alert's Slack thread through submit_output: code writes the message from it, so the skill's Slack form and its link rules don't apply.",
  "Cite evidence only by the ids printed before tool results ([E1], [E2], ...); put them in `evidence`, never write URLs. Write times in UTC.",
];

const FIRST_LOOK =
  "Triage the O2 alert in <page_context>: a first look, posted at once while a full triage runs after it. Use a few queries only: read the rule, check its trigger history around the onset and the state now, and the data the rule watches. Deliver the result with submit_output.";
const FULL =
  "Triage the O2 alert in <page_context> in full, as your skill packs describe. `first_look` in <page_context> is a short earlier run's answer: check it, don't trust it; its evidence ids belong to that run, not to yours. Deliver the result with submit_output, with `revision` against the first look.";

export interface PhaseRecord {
  runId: string;
  traceId?: string;
  state: RunResult["state"];
  reason?: string;
  durationMs: number;
  steps: number;
  toolCalls: number;
  model?: string;
  output?: TriageOutput;
  evidence: Evidence[];
}

/**
 * Alert triage (docs/design/006-alert-triage.md, step 1): for each new firing in a triage channel, one thread reply,
 * first the first look, then the full triage in its place, with the rating buttons. Runs are read-only agent runs of
 * source `triage`, limited to the alert's org's MCP server.
 */
export class TriageService {
  private inflight = new Set<Promise<void>>();

  constructor(private o: TriageOptions) {}

  private now(): Date {
    return this.o.now?.() ?? new Date();
  }

  /** Whether this event starts a triage; logs why not. Only a firing's first post does. */
  private accepts(e: AlertEvent): boolean {
    const t = this.o.cfg.triage;
    const skip = (why: string) => {
      this.o.log.info({ channel: e.channel, ts: e.ts, alert: e.alertName, status: e.status, why }, "triage: alert not triaged");
      return false;
    };
    if (!t.channels.includes(e.channel)) return false;
    if (e.status !== "firing" || e.edited || e.refireCount > 0) return false;
    if (e.baseUrl !== t.o2BaseUrl?.replace(/\/+$/, "")) return skip("posted by another O2 platform");
    if (!Object.hasOwn(t.orgs, e.org)) return skip("org not in triage.orgs");
    return true;
  }

  /** A Slack `o2_alert` event: starts a triage in the background when it is a new firing. */
  async onAlert(e: AlertEvent): Promise<void> {
    if (!this.o.cfg.triage.enabled || !this.accepts(e)) return;
    const key = `triage:${firingKey(e)}`;
    if (await this.o.dedupe.isDuplicate(key)) return;
    const p = this.triage(e).catch((err: unknown) => this.o.log.error({ err, channel: e.channel, ts: e.ts }, "triage failed"));
    this.inflight.add(p);
    void p.finally(() => this.inflight.delete(p));
  }

  private async triage(e: AlertEvent): Promise<void> {
    const server = this.o.cfg.triage.orgs[e.org]!;
    const started = this.now();
    const recordKey = `triage/${started.toISOString().slice(0, 10)}/${e.channel}-${e.ts.replace(".", "")}`;
    const replyTs = await this.o.slack.reply(e.channel, e.ts, renderPending(), { event_type: REPLY_EVENT_TYPE, event_payload: { v: 1, firing: firingKey(e) } });
    this.o.log.info({ channel: e.channel, ts: e.ts, replyTs, alert: e.alertName, firing: firingKey(e) }, "triage started");
    const message = await this.o.slack.messageText(e.channel, e.ts).catch(() => undefined);
    const context: Record<string, unknown> = {
      alert: {
        name: e.alertName,
        id: e.alertId,
        org: e.org,
        group_labels: e.groupLabels,
        priority: e.priority,
        onset: new Date(Math.floor(e.firingStartedAt / 1000)).toISOString(),
        o2_base_url: e.baseUrl,
      },
      ...(message && { message: message.slice(0, MESSAGE_CHARS) }),
    };
    const notes = [...NOTES, `The alert's org is ${e.org}; query it with the ${server}__ tools.`];
    const base = { source: "triage" as const, sessionId: `triage:${e.channel}:${e.ts}`, notes, mcp: { only: [server] } };
    const orgOf = (s: string) => (s === server ? e.org : undefined);

    const record: Record<string, unknown> = { v: 1, alert: e, replyTs, startedAt: started.toISOString(), ...(this.o.version && { version: this.o.version }) };
    const phases: Record<string, PhaseRecord> = {};

    const first = await this.phase({ ...base, question: FIRST_LOOK, context, outputSchema: FIRST_LOOK_SCHEMA, budget: this.o.cfg.triage.firstLook }, orgOf);
    if (first) phases.firstLook = first.record;
    const firstOut = first?.record.output;
    await this.update(e.channel, replyTs, firstOut ? renderTriage({ out: firstOut, ledger: first!.ledger, alert: e, phase: { kind: "first_look" } }) : renderNoFirstLook());

    const full = await this.phase({ ...base, question: FULL, context: { ...context, ...(firstOut && { first_look: firstOut }) }, outputSchema: FULL_SCHEMA }, orgOf);
    if (full) phases.full = full.record;
    const fullOut = full?.record.output;
    const footer = full ? `${full.record.toolCalls} queries · ${Math.round(full.record.durationMs / 1000)} s · onset ${utc(e.firingStartedAt)}` : undefined;
    if (fullOut) {
      await this.update(e.channel, replyTs, renderTriage({ out: fullOut, ledger: full!.ledger, alert: e, phase: { kind: "full", at: this.now() }, ratingKey: recordKey, ...(footer && { footer }) }));
    } else if (firstOut) {
      // The first look stays up, said to be all there is; it can still be rated.
      const why = `the full triage didn't finish (${full?.record.reason ?? "not started"}): this is the first look`;
      await this.update(e.channel, replyTs, renderTriage({ out: firstOut, ledger: first!.ledger, alert: e, phase: { kind: "full", at: this.now() }, ratingKey: recordKey, footer: why }));
    } else {
      await this.update(e.channel, replyTs, renderFailed(full?.record.reason ?? first?.record.reason ?? "the runs didn't start"));
    }
    record.phases = phases;
    record.endedAt = this.now().toISOString();
    await this.save(`${recordKey}/run.json`, record);
    this.o.log.info(
      { channel: e.channel, ts: e.ts, replyTs, record: recordKey, firstLook: first?.record.state, full: full?.record.state, verdict: (fullOut ?? firstOut)?.verdict },
      "triage done",
    );
  }

  /** One run with its own ledger; undefined when it couldn't be submitted (queue full, shutting down). */
  private async phase(input: RunInput, orgOf: (server: string) => string | undefined): Promise<{ record: PhaseRecord; ledger: Ledger } | undefined> {
    const ledger = new Ledger(orgOf);
    const submitted = this.o.runs.submit({ ...input, annotateTool: ledger.annotate }, { toolEnd: (c) => ledger.record(c) });
    if (!submitted.ok) {
      this.o.log.warn({ sessionId: input.sessionId, code: submitted.code, why: submitted.message }, "triage run not started");
      return undefined;
    }
    const r = await submitted.run.result;
    const record: PhaseRecord = {
      runId: r.id,
      ...(r.traceId && { traceId: r.traceId }),
      state: r.state,
      ...(r.reason && { reason: r.reason }),
      durationMs: r.durationMs,
      steps: r.steps,
      toolCalls: r.toolCalls,
      ...(r.model && { model: r.model }),
      ...(r.output !== undefined && (r.state === "done" || r.state === "budget_exhausted") && { output: r.output as TriageOutput }),
      evidence: ledger.entries().map((x) => ({ ...x, ...(x.output && { output: x.output.slice(0, RECORD_OUTPUT_CHARS) }) })),
    };
    return { record, ledger };
  }

  private async update(channel: string, ts: string, m: Rendered): Promise<void> {
    try {
      await this.o.slack.update(channel, ts, m);
    } catch (err) {
      this.o.log.warn({ err, channel, ts }, "triage: reply update failed");
    }
  }

  private async save(key: string, body: unknown): Promise<void> {
    if (!this.o.store) return;
    try {
      await this.o.store.put(key, JSON.stringify(body));
    } catch (err) {
      this.o.log.warn({ err, key }, "triage: record not saved");
    }
  }

  /**
   * A rating button: `value` is `<record key>|up` or `|down`. Stored next to the run record, one object per click
   * (the last one per user counts), and logged. Returns what the clicker is told, or undefined for a value that isn't
   * a triage rating.
   */
  async onRate(value: string, user: string, where: { channel: string; messageTs?: string }): Promise<string | undefined> {
    const m = /^(triage\/\d{4}-\d{2}-\d{2}\/[A-Za-z0-9]+-\d+)\|(up|down)$/.exec(value);
    if (!m) return undefined;
    const [, key, rating] = m;
    const at = this.now();
    const fb = { v: 1, rating, user, at: at.toISOString(), channel: where.channel, ...(where.messageTs && { messageTs: where.messageTs }) };
    this.o.log.info({ record: key, rating, user, channel: where.channel }, "triage rated");
    await this.save(`${key}/feedback/${at.getTime()}-${user}.json`, fb);
    return rating === "up" ? "Thanks, recorded 👍" : "Thanks, recorded 👎. A reply in the thread saying what was wrong helps most.";
  }

  /** Waits for the triages under way (each ends when its runs do: the RunManager drains them). */
  async drain(timeoutMs: number): Promise<boolean> {
    if (!this.inflight.size) return true;
    // ES2024's Promise.withResolvers isn't in this project's lib.
    const timeout = new Promise<false>((r) => setTimeout(r, timeoutMs, false).unref());
    return Promise.race([Promise.allSettled([...this.inflight]).then(() => true), timeout]);
  }
}
