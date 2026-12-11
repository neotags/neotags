import type { HistoryTurn } from "../runs/types.js";
import type { AlertEvent } from "./event.js";
import type { Evidence } from "./ledger.js";
import type { TriageOutput } from "./output.js";
import type { Lang } from "./render.js";
import type { PhaseRecord } from "./service.js";
import { messageText, type SlackMessageLike } from "./slack.js";

/** `@bot <anything but a triage command>` in a thread with a triage (src/entries/slack.ts). */
export interface FollowUp {
  channel: string;
  threadTs: string;
  /** The mention's ts: the thread's messages before it are the conversation so far. */
  ts: string;
  user: string;
  /** The question, the bot's mention stripped. */
  text: string;
  /** The bot's user id: its messages in the thread are the assistant's turns. */
  botUserId: string;
}

/**
 * What a follow-up run is told of the triage it follows: the alert, the answer the reply shows (`detail` included)
 * and the evidence that answer rests on, each entry with the query that ran and the start of its output. Kept in the
 * firing store when the triage ends, and rebuilt from the run record when the store has lost it.
 */
export interface TriageMemory {
  v: 1;
  record: string;
  alert: AlertEvent;
  /** The run whose answer the reply shows; none when neither answered. */
  shown?: "full" | "first_look";
  answer?: TriageOutput;
  /** The triage's evidence, then what earlier follow-ups queried (their ids continue the triage's). */
  evidence: Evidence[];
  /** Alert id → folder id the shown run learned: its alert evidence links to the alert's page. */
  folders?: Record<string, string>;
  /** A burst's groups (each group's labels), when the triage covered more than one. */
  groups?: Record<string, string>[];
}

/** A run record as a follow-up reads it back: the alert, the runs and a burst's groups. */
export interface RunRecord {
  alert: AlertEvent;
  phases: { firstLook?: PhaseRecord; full?: PhaseRecord };
  groups?: { labels: Record<string, string> }[];
}

/** Evidence output a follow-up gets, per entry: enough to recall what a query showed, not the whole result. */
export const MEMORY_OUTPUT_CHARS = 1000;
/** Evidence a memory keeps at most, the triage's first: follow-ups that keep querying can't grow it without bound. */
const MEMORY_EVIDENCE = 120;
/** Thread messages a follow-up gets, the latest ones, and the characters of each. */
const HISTORY_TURNS = 20;
const TURN_CHARS = 2000;
/**
 * Groups of a burst listed for a model, in the triage's runs and a follow-up's: a storm across hundreds of pods would
 * otherwise fill the context.
 */
export const MODEL_GROUPS = 100;

const capped = (e: Evidence): Evidence => ({ ...e, ...(e.output && { output: e.output.slice(0, MEMORY_OUTPUT_CHARS) }) });

/** The memory of a triage from what its run record keeps (run.json): the answer shown, its run's evidence, the groups. */
export function memoryOf(record: string, run: RunRecord): TriageMemory {
  const [shown, phase] = run.phases.full?.output ? (["full", run.phases.full] as const) : run.phases.firstLook?.output ? (["first_look", run.phases.firstLook] as const) : [];
  const groups = (run.groups ?? []).slice(0, MODEL_GROUPS).map((g) => g.labels);
  return {
    v: 1,
    record,
    alert: run.alert,
    ...(shown && { shown, answer: phase.output }),
    evidence: (phase?.evidence ?? []).map(capped),
    ...(phase?.folders && Object.keys(phase.folders).length > 0 && { folders: phase.folders }),
    ...(groups.length > 1 && { groups }),
  };
}

/**
 * The memory after a follow-up: `evidence` (its own entries) and its alert folders added, so the next follow-up can
 * cite them. Merged into the latest memory, since another follow-up may have added to it meanwhile: both numbered
 * their entries after the memory they started from, so an id already taken gets the next free one. Ids only matter
 * to later citations; the answers already posted show numbered links, not ids.
 */
export function withFollowUp(latest: TriageMemory, evidence: readonly Evidence[], folders: Record<string, string>): TriageMemory {
  const have = new Set(latest.evidence.map((e) => e.id));
  let next = 1 + Math.max(0, ...latest.evidence.map((e) => Number(e.id.slice(1)) || 0));
  const added = evidence.map((e) => {
    const id = have.has(e.id) ? `E${next}` : e.id;
    next = Math.max(next, Number(id.slice(1)) + 1);
    have.add(id);
    return capped({ ...e, id });
  });
  const allFolders = { ...folders, ...latest.folders };
  return {
    ...latest,
    evidence: [...latest.evidence, ...added].slice(0, MEMORY_EVIDENCE),
    ...(Object.keys(allFolders).length > 0 && { folders: allFolders }),
  };
}

/** A run record read back from the store; undefined for one that isn't a triage's run.json. */
export function parseRunRecord(body: string): RunRecord | undefined {
  try {
    const r = JSON.parse(body) as { v?: unknown; alert?: unknown; phases?: unknown; groups?: unknown };
    if (r.v !== 1 || typeof r.alert !== "object" || !r.alert || typeof r.phases !== "object" || !r.phases) return undefined;
    if (r.groups !== undefined && !Array.isArray(r.groups)) return undefined;
    return r as RunRecord;
  } catch {
    return undefined;
  }
}

const iso = (us: number) => new Date(Math.floor(us / 1000)).toISOString();

/** The memory as the run's page context gets it: per evidence entry what ran, its window and what it returned. */
export function memoryContext(m: TriageMemory): Record<string, unknown> {
  const evidence = m.evidence.map((e) => ({
    id: e.id,
    tool: e.tool,
    ...(e.sql
      ? { stream: e.sql.stream_name, sql: e.sql.request_body.query.sql, start: iso(e.sql.request_body.query.start_time), end: iso(e.sql.request_body.query.end_time) }
      : e.promql
        ? { promql: e.promql.query, ...(e.promql.start && { start: e.promql.start }), ...(e.promql.end && { end: e.promql.end }) }
        : { args: e.args }),
    ...(e.output && { output: e.output }),
  }));
  return { ...(m.shown && { shown: m.shown, answer: m.answer }), ...(m.groups && { groups: m.groups }), evidence };
}

/** Slack markup in a message's text as people read it: mentions as `@U…`, links as their label. */
const plainSlack = (s: string, botUserId: string) =>
  s
    .replace(new RegExp(`<@${botUserId}(?:\\|[^>]*)?>\\s*`, "g"), "")
    .replace(/<@([UW][A-Z0-9]+)(?:\|[^>]*)?>/g, "@$1")
    .replace(/<(https?:[^>|]+)\|([^>]+)>/g, "$2")
    .replace(/<(https?:[^>]+)>/g, "$1")
    .replace(/&lt;/g, "<")
    .replace(/&gt;/g, ">")
    .replace(/&amp;/g, "&")
    .trim();

/**
 * The thread's conversation before the follow-up, oldest first: people's messages as user turns (with who wrote
 * them), the bot's earlier follow-up answers as assistant turns. The alert post is in the context, and the triage's
 * own replies are its memory, so neither is repeated; `skip` drops those and the bot's replies that aren't answers
 * (a follow-up still running, or one that failed). The latest HISTORY_TURNS messages are kept.
 */
export function threadHistory(messages: SlackMessageLike[], f: Pick<FollowUp, "threadTs" | "ts" | "botUserId">, skip: (m: SlackMessageLike) => boolean): HistoryTurn[] {
  const turns: HistoryTurn[] = [];
  for (const m of messages) {
    if (!m.ts || m.ts === f.threadTs || Number(m.ts) >= Number(f.ts) || skip(m)) continue;
    const text = plainSlack(messageText(m), f.botUserId).slice(0, TURN_CHARS);
    if (!text) continue;
    if (m.user === f.botUserId) turns.push({ role: "assistant", content: text });
    else turns.push({ role: "user", content: `${m.user ? `@${m.user}` : "a bot"}: ${text}` });
  }
  return turns.slice(-HISTORY_TURNS);
}

/** What the follow-up run is told, in code, outside the untrusted tags. */
export const FOLLOW_UP_NOTES = [
  "Someone asked the question in the alert's Slack thread, after the triage in <page_context>: `triage.answer` is what the triage reply shows, with `detail` its full reasoning, and `triage.evidence` the results it rests on (and what earlier follow-ups in the thread queried), each with the query that ran, its window and the start of its output. Answer the question: explain the triage, check it, dig further or correct it, as asked. Query again when the question needs data the evidence doesn't hold, or a window it didn't cover; say so plainly when the triage was wrong.",
  "When `triage.groups` is set the triage covered a burst of this alert's groups; `thread_alert`, when set, is the group whose thread the question was asked in: answer for that group, using the triage's evidence where it covers it.",
  "Cite results inline as [E<n>]: the triage's ids from `triage.evidence`, or the ids printed before your own tool results. Code turns them into numbered links to the query in O2; never write URLs or queries in the text. Write times in UTC.",
  "Your answer is posted as it is in the thread and read on a phone: the answer first, in a few short sentences or bullets; Slack formatting only (*bold*, bullets), no headings or tables.",
];

/** The thread's language, which the answer keeps whatever the question's. */
export const FOLLOW_UP_LANGUAGE: Record<Lang, string> = {
  en: "Answer in English, whatever the question's language.",
  zh: "Answer in Simplified Chinese, whatever the question's language. Keep metric, label, host, alert, query and id names as they are.",
};

/** What the asker alone is told when a follow-up can't start, in the thread's language. */
export const FOLLOW_UP_NOTICE: Record<Lang, Record<"noRecord" | "pending" | "lost" | "platform", string>> = {
  en: {
    noRecord: "I can't tell which triage this thread's reply is, so I can't answer with its context.",
    pending: "I'm still triaging this alert; ask again once the reply above is final. If it stays as it is, `triage again` runs a new triage.",
    lost: "I can't find this triage's record, so I can't answer with its context. `triage again` runs a new triage.",
    platform: "I don't query this alert's O2 platform or org any more, so I can't answer about it.",
  },
  zh: {
    noRecord: "无法确定本线程中的回复对应哪一次分析，因此无法基于它回答。",
    pending: "这条告警还在分析中，请等上方回复更新为最终结论后再问。如果一直没有更新，可以用 `triage again` 重新分析。",
    lost: "找不到这次分析的记录，因此无法基于它回答。可以用 `triage again` 重新分析。",
    platform: "我已不再查询这条告警所在的 O2 平台或组织，无法回答。",
  },
};
