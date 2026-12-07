import { createHash } from "node:crypto";
import type { Logger } from "pino";
import type { ArtifactStore } from "../artifacts/index.js";
import type { Config } from "../config/index.js";
import type { RunManager } from "../runs/index.js";
import type { RunInput, RunResult } from "../runs/types.js";
import { firingKey, type AlertEvent } from "./event.js";
import { Ledger, type Evidence } from "./ledger.js";
import { FIRST_LOOK_SCHEMA, FULL_SCHEMA, type TriageOutput } from "./output.js";
import { POSTING, type AlertThread, type Snapshot, type TriageRegistry } from "./registry.js";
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
  /** A firing's threads and who analyses it, across Pods: one triage per firing, its replies in every thread. */
  registry: TriageRegistry;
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
 * Where a firing's run record and ratings live: the same for every Pod and every thread of the firing. The day is the
 * firing's start (UTC); the name, its alert id and a hash of the firing key.
 */
export function recordKey(e: Pick<AlertEvent, "org" | "alertId" | "groupKey" | "firingStartedAt">): string {
  const day = new Date(Math.floor(e.firingStartedAt / 1000)).toISOString().slice(0, 10);
  const id = e.alertId.replace(/[^A-Za-z0-9_-]/g, "_");
  return `triage/${day}/${id}-${createHash("sha256").update(firingKey(e)).digest("hex").slice(0, 16)}`;
}

const RATING = /^(triage\/\d{4}-\d{2}-\d{2}\/[A-Za-z0-9_-]+-[0-9a-f]{16})\|(up|down)$/;

/**
 * Alert triage (docs/design/006-alert-triage.md, step 1). One triage per firing, however many channels the alert was
 * posted to: the first event of a firing claims it (TriageRegistry) and runs a first look, then the full triage; every
 * thread of the firing gets one reply that shows the same result, with the same rating buttons. Runs are read-only
 * agent runs of source `triage`, limited to the alert's org's MCP server.
 */
export class TriageService {
  private inflight = new Set<Promise<void>>();

  constructor(private o: TriageOptions) {}

  private now(): Date {
    return this.o.now?.() ?? new Date();
  }

  /**
   * The MCP server that queries this event's org, when the event is a firing's post in a triage channel from a
   * listed platform and org; else undefined, logged when the post is in a triage channel.
   */
  private serverFor(e: AlertEvent): string | undefined {
    const t = this.o.cfg.triage;
    const skip = (why: string) => {
      this.o.log.info({ channel: e.channel, ts: e.ts, alert: e.alertName, status: e.status, baseUrl: e.baseUrl, org: e.org, why }, "triage: alert not triaged");
      return undefined;
    };
    if (!t.channels.includes(e.channel)) return undefined;
    if (e.status !== "firing" || e.edited || e.refireCount > 0) return undefined;
    const platform = t.platforms.find((p) => p.baseUrl === e.baseUrl);
    if (!platform) return skip("O2 platform not in triage.platforms");
    if (!Object.hasOwn(platform.orgs, e.org)) return skip("org not in its platform's orgs");
    return platform.orgs[e.org];
  }

  private background(p: Promise<void>, ctx: object): void {
    const tracked = p.catch((err: unknown) => this.o.log.error({ err, ...ctx }, "triage failed"));
    this.inflight.add(tracked);
    void tracked.finally(() => this.inflight.delete(tracked));
  }

  /**
   * A Slack `o2_alert` event. The thread joins its firing; the first event of the firing starts the triage, any later
   * one (another channel's post of the same firing) gets the replies the others have.
   */
  async onAlert(e: AlertEvent): Promise<void> {
    const server = this.o.cfg.triage.enabled ? this.serverFor(e) : undefined;
    if (!server) return;
    const firing = firingKey(e);
    const thread = { channel: e.channel, ts: e.ts };
    await this.o.registry.join(firing, thread);
    const ctx = { channel: e.channel, ts: e.ts, firing };
    if (await this.o.registry.claim(firing)) this.background(this.triage(e, firing, server), ctx);
    else {
      this.o.log.info({ ...ctx, alert: e.alertName }, "triage: another thread of a firing under triage");
      this.background(this.catchUp(firing, thread), ctx);
    }
  }

  /**
   * The triage's own fan-out: every thread of the firing shows `s`, posted where there is no reply yet, updated where
   * there is. A reply another call is posting is left to it: that call brings its reply up to date itself.
   */
  private async fanOut(firing: string, s: Snapshot): Promise<void> {
    for (const t of await this.o.registry.threads(firing)) {
      if (t.reply === POSTING) continue;
      if (t.reply) await this.update(t.channel, t.reply, s.rendered);
      else if (await this.o.registry.claimReply(firing, t)) await this.post(firing, t, s.rendered);
    }
  }

  private async post(firing: string, t: AlertThread, m: Rendered): Promise<string | undefined> {
    try {
      const replyTs = await this.o.slack.reply(t.channel, t.ts, m, { event_type: REPLY_EVENT_TYPE, event_payload: { v: 1, firing } });
      await this.o.registry.setReply(firing, t, replyTs);
      return replyTs;
    } catch (err) {
      this.o.log.warn({ err, channel: t.channel, ts: t.ts }, "triage: reply not posted");
      return undefined;
    }
  }

  /**
   * A thread that joined a firing already under triage, on whichever Pod got its event: unless the triage has posted
   * there already, it posts what the other threads show, then updates its reply until that is still the latest
   * snapshot once updated (the triage may have published while this reply was being posted or updated).
   */
  private async catchUp(firing: string, thread: AlertThread): Promise<void> {
    if (!(await this.o.registry.claimReply(firing, thread))) return;
    let shown = (await this.o.registry.snapshot(firing)) ?? { seq: 0, rendered: renderPending() };
    const replyTs = await this.post(firing, thread, shown.rendered);
    if (!replyTs) return;
    for (;;) {
      const latest = await this.o.registry.snapshot(firing);
      if (!latest || latest.seq <= shown.seq) return;
      shown = latest;
      await this.update(thread.channel, replyTs, shown.rendered);
    }
  }

  private async show(firing: string, seq: number, rendered: Rendered): Promise<void> {
    const s = { seq, rendered };
    await this.o.registry.publish(firing, s);
    await this.fanOut(firing, s);
  }

  private async triage(e: AlertEvent, firing: string, server: string): Promise<void> {
    const key = recordKey(e);
    await this.show(firing, 1, renderPending());
    this.o.log.info({ channel: e.channel, ts: e.ts, alert: e.alertName, firing, record: key }, "triage started");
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
    const base = { source: "triage" as const, sessionId: `triage:${key.slice("triage/".length)}`, notes, mcp: { only: [server] } };
    const orgOf = (s: string) => (s === server ? e.org : undefined);
    const started = this.now();
    const phases: Record<string, PhaseRecord> = {};

    const first = await this.phase({ ...base, question: FIRST_LOOK, context, outputSchema: FIRST_LOOK_SCHEMA, budget: this.o.cfg.triage.firstLook }, orgOf);
    if (first) phases.firstLook = first.record;
    const firstOut = first?.record.output;
    await this.show(firing, 2, firstOut ? renderTriage({ out: firstOut, ledger: first!.ledger, alert: e, phase: { kind: "first_look" } }) : renderNoFirstLook());

    const full = await this.phase({ ...base, question: FULL, context: { ...context, ...(firstOut && { first_look: firstOut }) }, outputSchema: FULL_SCHEMA }, orgOf);
    if (full) phases.full = full.record;
    const fullOut = full?.record.output;
    const at = this.now();
    let final: Rendered;
    if (fullOut) {
      const footer = `${full!.record.toolCalls} queries · ${Math.round(full!.record.durationMs / 1000)} s · onset ${utc(e.firingStartedAt)}`;
      final = renderTriage({ out: fullOut, ledger: full!.ledger, alert: e, phase: { kind: "full", at }, ratingKey: key, footer });
    } else if (firstOut) {
      // The first look stays up, said to be all there is; it can still be rated.
      const footer = `the full triage didn't finish (${full?.record.reason ?? "not started"}): this is the first look`;
      final = renderTriage({ out: firstOut, ledger: first!.ledger, alert: e, phase: { kind: "full", at }, ratingKey: key, footer });
    } else {
      final = renderFailed(full?.record.reason ?? first?.record.reason ?? "the runs didn't start");
    }
    await this.show(firing, 3, final);

    const threads = await this.o.registry.threads(firing);
    await this.save(`${key}/run.json`, {
      v: 1,
      alert: e,
      firing,
      threads,
      startedAt: started.toISOString(),
      endedAt: this.now().toISOString(),
      ...(this.o.version && { version: this.o.version }),
      phases,
    });
    this.o.log.info(
      { firing, record: key, threads: threads.length, firstLook: first?.record.state, full: full?.record.state, verdict: (fullOut ?? firstOut)?.verdict },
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
   * A rating button: `value` is `<record key>|up` or `|down`, the same in every thread of a firing. Stored next to the
   * run record, one object per click with the thread it came from (the last one per user counts), and logged. Returns
   * what the clicker is told, or undefined for a value that isn't a triage rating.
   */
  async onRate(value: string, user: string, where: { channel: string; messageTs?: string }): Promise<string | undefined> {
    const m = RATING.exec(value);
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
