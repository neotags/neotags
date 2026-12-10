import { SHOWN_ACTIONS, SHOWN_CHARS, SHOWN_EVIDENCE, type TriageOutput } from "./output.js";

/** Button action of a rating; its value is `<record key>|up` or `<record key>|down`. Not `<skill>:<action>`. */
export const RATE_ACTION = "triage.rate";

/** The reply's language: the labels code writes; the model writes its text in it too (triage.channelLanguages). */
export type Lang = "en" | "zh";
export const LANGS = ["en", "zh"] as const;

interface Labels {
  verdict: Record<TriageOutput["verdict"], string>;
  urgency: Record<TriageOutput["urgency"], string>;
  confidence: (c: TriageOutput["confidence"]) => string;
  summary: string;
  problem: string;
  cause: string;
  impact: string;
  rule: string;
  actions: string;
  references: string;
  duplicateOf: string;
  pending: string;
  firstLook: string;
  noFirstLook: string;
  updated: (hhmm: string, revision?: TriageOutput["revision"]) => string;
  failed: (reason: string) => string;
  queries: (n: number, seconds: number) => string;
  onset: (at: string) => string;
  firstPosted: (at: string) => string;
  requested: (at: string) => string;
  unfinished: (reason: string) => string;
  helpful: string;
  notHelpful: string;
  groups: (n: number) => string;
  grouped: (others: number | undefined, link?: string) => string;
  followUpPending: string;
  followUpFailed: (reason: string) => string;
}

const LABELS: Record<Lang, Labels> = {
  en: {
    verdict: { real: ":red_circle: *Real alert*", false_positive: ":white_check_mark: *False positive*", duplicate: ":link: *Duplicate*", unconfirmed: ":grey_question: *Unconfirmed*" },
    urgency: { act_now: "Act now", watch: "Watch", no_action: "No action" },
    confidence: (c) => `confidence ${c}`,
    summary: "Summary",
    problem: "Problem",
    cause: "Cause",
    impact: "Impact",
    rule: "Rule",
    actions: "Next steps",
    references: "References",
    duplicateOf: "Duplicate of",
    pending: ":mag: *Triage* · looking into this alert…",
    firstLook: ":mag: *First look* · investigating further, this reply will be updated",
    noFirstLook: ":mag: *Triage* · no first look (it didn't finish in time) · investigating",
    updated: (t, r) => `:mag: *Triage* · updated ${t} UTC${r ? ` · first look ${r}` : ""}`,
    failed: (why) => `:warning: *Triage* · couldn't finish (${why}). Triage this alert by hand.`,
    queries: (n, s) => `${n} queries · ${s} s`,
    onset: (at) => `onset ${at}`,
    firstPosted: (at) => `first posted ${at} · identified from the message text`,
    requested: (at) => `posted ${at} · not an alert, triaged on request`,
    unfinished: (why) => `the full triage didn't finish (${why}): this is the first look`,
    helpful: "👍 Helpful",
    notHelpful: "👎 Not helpful",
    groups: (n) => `*Groups (${n}):*`,
    grouped: (n, link) =>
      `:link: *Triage* · ${n === undefined ? "triaged with the other groups of this alert" : n === 0 ? "this group fired again within the alert's burst" : `triaged with ${n} other ${n === 1 ? "group" : "groups"} of this alert`}${link ? `: <${link}|see the triage>` : ", in the thread of its first post"}`,
    followUpPending: ":mag: looking into it…",
    followUpFailed: (why) => `:warning: I couldn't answer that (${why}). Ask again in a moment.`,
  },
  zh: {
    verdict: { real: ":red_circle: *真实告警*", false_positive: ":white_check_mark: *误报*", duplicate: ":link: *重复告警*", unconfirmed: ":grey_question: *未确认*" },
    urgency: { act_now: "立即处理", watch: "需关注", no_action: "无需处理" },
    confidence: (c) => `置信度${{ high: "高", medium: "中", low: "低" }[c]}`,
    summary: "结论",
    problem: "问题",
    cause: "原因",
    impact: "影响",
    rule: "规则",
    actions: "建议",
    references: "参考",
    duplicateOf: "重复于",
    pending: ":mag: *Triage* · 正在分析这条告警…",
    firstLook: ":mag: *初步结论* · 完整分析进行中，本条消息稍后更新",
    noFirstLook: ":mag: *Triage* · 初步分析未及时完成 · 继续分析中",
    updated: (t, r) => `:mag: *Triage* · ${t} UTC 更新${r ? ` · 首轮结论${{ kept: "保持", revised: "已修正", overturned: "已推翻" }[r]}` : ""}`,
    failed: (why) => `:warning: *Triage* · 未能完成（${why}），请人工排查。`,
    queries: (n, s) => `${n} 次查询 · ${s} 秒`,
    onset: (at) => `触发 ${at}`,
    firstPosted: (at) => `首次发布 ${at} · 按消息文本识别`,
    requested: (at) => `发布 ${at} · 非告警消息，应请求分析`,
    unfinished: (why) => `完整分析未完成（${why}），以上为初步结论`,
    helpful: "👍 有帮助",
    notHelpful: "👎 没帮助",
    groups: (n) => `*分组（${n}）：*`,
    grouped: (n, link) =>
      `:link: *Triage* · ${n === undefined ? "与本告警的其他分组一起分析" : n === 0 ? "该分组在本告警的这一批中再次触发" : `与本告警的其他 ${n} 个分组一起分析`}${link ? `：<${link}|查看分析>` : "，见其首条告警的线程"}`,
    followUpPending: ":mag: 正在查看…",
    followUpFailed: (why) => `:warning: 未能回答（${why}），请稍后再问。`,
  },
};

/** Slack limits: section text 3000 characters, a context element 2000, at most 10 elements per context. */
const SECTION_CHARS = 3000;
const CONTEXT_CHARS = 2000;
/** Longest link put inline after a claim; a longer one (an unshortened query) is only in the references. */
const INLINE_URL_CHARS = 300;
/** Groups of a burst the reply names at most; the rest are counted. */
const SHOWN_GROUPS = 20;

/** mrkdwn control characters in text the model or the alert wrote. */
export const esc = (s: string) => s.replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;");
const cut = (s: string, n: number) => (s.length > n ? `${s.slice(0, n - 1)}…` : s);

const pad = (n: number) => String(n).padStart(2, "0");
/** `2026-12-06 09:30 UTC` from microseconds. */
export function utc(us: number): string {
  const d = new Date(Math.floor(us / 1000));
  return `${d.getUTCFullYear()}-${pad(d.getUTCMonth() + 1)}-${pad(d.getUTCDate())} ${pad(d.getUTCHours())}:${pad(d.getUTCMinutes())} UTC`;
}

export type Phase = { kind: "first_look" } | { kind: "full"; at: Date } | { kind: "first_look_failed" };

export interface Rendered {
  text: string;
  blocks: unknown[];
}

/** One cited result: its link in O2 when there is one, and a fallback label from what ran. */
export interface EvidenceRef {
  url?: string;
  fallbackLabel: string;
}

export interface TriageFooter {
  queries: number;
  seconds: number;
  /** The firing's start (µs) and how the alert was identified. */
  onsetUs: number;
  identity: "o2" | "text" | "request";
  /** The full run gave no answer: why, and the first look is what is shown. */
  unfinished?: string;
}

const section = (text: string) => ({ type: "section", text: { type: "mrkdwn", text: cut(text, SECTION_CHARS) } });
const context = (...texts: string[]) => ({ type: "context", elements: texts.slice(0, 10).map((t) => ({ type: "mrkdwn", text: cut(t, CONTEXT_CHARS) })) });

// A citation group the model writes: [E3], [E3, E5], (E3), （E3、E5）.
const CITATION = /[[(（]\s*(E\d{1,3}(?:\s*[,，、;；]\s*E\d{1,3})*)\s*[\])）]/g;

/**
 * Numbers the cited evidence in order of first citation, then any listed but not cited: [E5] becomes [1], a link to
 * the query in O2. Ids no query of the run has are dropped.
 */
class Citations {
  readonly order: string[] = [];

  constructor(private refs: ReadonlyMap<string, EvidenceRef>) {}

  private number(id: string): number | undefined {
    if (!this.refs.has(id)) return undefined;
    let i = this.order.indexOf(id);
    if (i < 0) i = this.order.push(id) - 1;
    return i + 1;
  }

  /** `s` cut to `n` characters, escaped, with its citations as numbered links (`inline`) or plain `[n]` markers. */
  text(s: string, n: number, inline = true): string {
    return esc(cut(s, n)).replace(CITATION, (_m, ids: string) =>
      (ids.match(/E\d+/g) ?? [])
        .map((id) => {
          const k = this.number(id);
          if (k === undefined || k > SHOWN_EVIDENCE) return "";
          const url = this.refs.get(id)!.url;
          return inline && url && url.length <= INLINE_URL_CHARS ? `<${url}|[${k}]>` : `[${k}]`;
        })
        .join(""),
    );
  }

  /** Listed evidence nobody cited still gets a number, after the cited ones. */
  include(ids: string[]): void {
    for (const id of ids) this.number(id);
  }
}

/**
 * A section whose citations are links, unless the links would take it past Slack's limit: then plain `[n]` markers
 * (the references keep the links), never a cut through a link.
 */
function linked(build: (inline: boolean) => string) {
  const t = build(true);
  return section(t.length <= SECTION_CHARS ? t : build(false));
}

/** Plain text of a field for the notification line: citations dropped. */
const plain = (s: string) => s.replace(CITATION, "").replace(/\s+/g, " ").trim();

/** Every evidence id a text cites, in order of first citation. */
export function citedIn(text: string): string[] {
  return [...new Set([...text.matchAll(CITATION)].flatMap((m) => m[1]!.match(/E\d+/g) ?? []))];
}

/** Every evidence id the output cites inline or lists, in order of first appearance: the ones the reply links. */
export function citedIds(out: TriageOutput): string[] {
  const texts = [out.summary, out.problem, out.cause, out.impact, out.rule ?? "", ...out.actions.map((a) => a.action)];
  return [...new Set([...texts.flatMap(citedIn), ...out.evidence.map((e) => e.id)])];
}

/** The references: numbered links in order of first citation, labelled as the answer listed them, else by what ran. */
function references(c: Citations, refs: ReadonlyMap<string, EvidenceRef>, labels: ReadonlyMap<string, string>, L: Labels) {
  const items = c.order.slice(0, SHOWN_EVIDENCE).map((id, i) => {
    const ref = refs.get(id)!;
    const label = `[${i + 1}] ${esc(cut(labels.get(id) ?? ref.fallbackLabel, SHOWN_CHARS.label))}`;
    return ref.url && ref.url.length + label.length + 3 <= CONTEXT_CHARS ? `<${ref.url}|${label}>` : label;
  });
  return items.length ? context(`*${L.references}*`, ...items) : undefined;
}

/**
 * The triage reply. The full triage: a status line, the verdict badge with urgency, confidence and state, the
 * summary; one line each for problem, cause, impact and (when it is at fault) the rule; up to 3 next steps; the
 * references as numbered links to O2; the footer and the rating buttons. The first look shows the badge, summary,
 * problem and references. Evidence appears only as links: the queries themselves are in O2 and in the record.
 * `ratingKey` is the run record's key the ratings are stored under; `ratingTrace`, the triage's traceparent, puts each
 * rating in the triage's trace. `groups`, the labels of each firing group of a burst, are named under the verdict.
 */
export function renderTriage(o: {
  out: TriageOutput;
  refs: ReadonlyMap<string, EvidenceRef>;
  lang: Lang;
  phase: Phase;
  ratingKey?: string;
  ratingTrace?: string;
  footer?: TriageFooter;
  groups?: Record<string, string>[];
}): Rendered {
  const { out, phase } = o;
  const L = LABELS[o.lang];
  const c = new Citations(o.refs);
  const full = phase.kind === "full";

  const status =
    phase.kind === "first_look" ? L.firstLook : phase.kind === "first_look_failed" ? L.noFirstLook : L.updated(`${pad(phase.at.getUTCHours())}:${pad(phase.at.getUTCMinutes())}`, out.revision);
  // Slack closes *bold* only before a space or ASCII punctuation, so a full-width colon goes inside the bold.
  const label = (l: string) => (o.lang === "zh" ? `*${l}：* ` : `*${l}:* `);
  // The verdict stands out; urgency, confidence and state follow in small grey text.
  const details = [L.urgency[out.urgency], L.confidence(out.confidence), esc(cut(out.state, SHOWN_CHARS.state))].join(" · ");
  const summary = (inline: boolean) => {
    const h = [`${label(L.summary)}${c.text(out.summary, SHOWN_CHARS.summary, inline)}`];
    if (out.duplicate_of) h.push(`${label(L.duplicateOf)}${esc(cut(out.duplicate_of, SHOWN_CHARS.duplicate_of))}`);
    return h.join("\n");
  };
  const blocks: unknown[] = [context(status), section(L.verdict[out.verdict]), context(details)];
  if (o.groups && o.groups.length > 1) {
    const head = L.groups(o.groups.length);
    blocks.push(context(`${head} ${groupsLine(o.groups, CONTEXT_CHARS - head.length - 1)}`));
  }
  blocks.push(linked(summary));

  const lines = (inline: boolean) => {
    const line = (l: string, s: string, n: number) => `${label(l)}${c.text(s, n, inline)}`;
    const ls = [line(L.problem, out.problem, SHOWN_CHARS.problem)];
    if (full) {
      ls.push(line(L.cause, out.cause, SHOWN_CHARS.cause), line(L.impact, out.impact, SHOWN_CHARS.impact));
      if (out.rule) ls.push(line(L.rule, out.rule, SHOWN_CHARS.rule));
    }
    return ls.join("\n");
  };
  blocks.push(linked(lines));

  const actions = full ? out.actions.slice(0, SHOWN_ACTIONS) : [];
  if (actions.length) {
    const who = (w: string) => (o.lang === "zh" ? `（${esc(cut(w, SHOWN_CHARS.who))}）` : ` (${esc(cut(w, SHOWN_CHARS.who))})`);
    blocks.push(linked((inline) => `*${L.actions}*\n${actions.map((a) => `• ${c.text(a.action, SHOWN_CHARS.action, inline)}${who(a.who)}`).join("\n")}`));
  }

  c.include(out.evidence.map((e) => e.id));
  const refBlock = references(c, o.refs, new Map(out.evidence.map((e) => [e.id, e.label])), L);
  if (refBlock) blocks.push(refBlock);

  if (o.footer) blocks.push(context(footerText(L, o.footer)));
  if (o.ratingKey && full) {
    const value = (r: "up" | "down") => `${o.ratingKey}|${r}${o.ratingTrace ? `|${o.ratingTrace}` : ""}`;
    blocks.push({
      type: "actions",
      elements: [
        { type: "button", action_id: `${RATE_ACTION}.up`, text: { type: "plain_text", text: L.helpful }, value: value("up") },
        { type: "button", action_id: `${RATE_ACTION}.down`, text: { type: "plain_text", text: L.notHelpful }, value: value("down") },
      ],
    });
  }
  const verdict = L.verdict[out.verdict].replace(/^:[a-z_]+: /, "").replace(/\*/g, "");
  return { text: `${verdict} · ${L.urgency[out.urgency]}: ${cut(plain(out.summary), 200)}`, blocks };
}

function footerText(L: Labels, f: TriageFooter): string {
  const at = utc(f.onsetUs);
  const onset = f.identity === "o2" ? L.onset(at) : f.identity === "text" ? L.firstPosted(at) : L.requested(at);
  return f.unfinished ? `${L.unfinished(esc(cut(f.unfinished, 200)))} · ${onset}` : `${L.queries(f.queries, f.seconds)} · ${onset}`;
}

/**
 * A burst's groups in one line of mrkdwn (escaped): the labels all of them share, once, then each group by the labels
 * that tell it apart (`cluster=c1 · pod=p1, pod=p2`), as many as fit `budget` characters (at most SHOWN_GROUPS),
 * then a count of the rest. Label values run to 256 characters, so the count is what keeps the line honest.
 */
export function groupsLine(groups: Record<string, string>[], budget = CONTEXT_CHARS): string {
  const keys = [...new Set(groups.flatMap((g) => Object.keys(g)))];
  const shared = keys.filter((k) => groups.every((g) => g[k] !== undefined && g[k] === groups[0]![k]));
  const varying = keys.filter((k) => !shared.includes(k));
  const pairs = (g: Record<string, string>, ks: string[]) =>
    ks
      .filter((k) => g[k] !== undefined)
      .map((k) => `${k}=${g[k]}`)
      .join(" ");
  // The shared labels get at most half the line, cut after escaping (it can grow 5×) but never inside an entity.
  const sharedText = esc(pairs(groups[0] ?? {}, shared));
  const half = Math.floor(budget / 2);
  const head = sharedText.length > half ? `${sharedText.slice(0, half - 1).replace(/&[a-z]*$/, "")}…` : sharedText;
  // Room for the count of the rest, unless the group is the last one.
  const reserve = (i: number) => (i < groups.length - 1 ? `, +${groups.length}`.length : 0);
  let used = head ? head.length + 3 : 0;
  const shown: string[] = [];
  for (const [i, g] of groups.slice(0, SHOWN_GROUPS).entries()) {
    const piece = esc(pairs(g, varying) || "–");
    const add = (shown.length ? 2 : 0) + piece.length;
    if (used + add + reserve(i) > budget) break;
    used += add;
    shown.push(piece);
  }
  const more = groups.length - shown.length;
  const each = [...shown, ...(more > 0 ? [`+${more}`] : [])].join(", ");
  return [head, each].filter(Boolean).join(" · ");
}

/**
 * A burst member's reply: its group was triaged with the burst's first firing, at `link`. `others`, the other group
 * keys in the burst: 0 for a re-fire of a group already in it, undefined before the count is known.
 */
export function renderGrouped(others: number | undefined, link: string | undefined, lang: Lang): Rendered {
  const t = LABELS[lang].grouped(others, link);
  return { text: t.replace(/^:link: /, "").replace(/<([^|>]+)\|([^>]+)>/, "$2").replace(/\*/g, ""), blocks: [context(t)] };
}

/** The reply before any answer: posted at once, so the thread shows the alert is being looked at. */
export function renderPending(lang: Lang): Rendered {
  const t = LABELS[lang].pending;
  return { text: t.replace(/^:mag: /, "").replace(/\*/g, ""), blocks: [context(t)] };
}

/** The first look didn't come back: the reply says the triage goes on. */
export function renderNoFirstLook(lang: Lang): Rendered {
  const t = LABELS[lang].noFirstLook;
  return { text: t.replace(/^:mag: /, "").replace(/\*/g, ""), blocks: [context(t)] };
}

/** Neither run answered: what is left is to say so. */
export function renderFailed(reason: string, lang: Lang): Rendered {
  const t = LABELS[lang].failed(esc(cut(reason, 200)));
  return { text: t.replace(/^:warning: /, "").replace(/\*/g, ""), blocks: [context(t)] };
}

/** Longest follow-up answer shown: one section, with room under Slack's limit for its inline links. */
const ANSWER_CHARS = 2800;

/** Model Markdown to Slack mrkdwn, on text already escaped: headings and `**bold**` as *bold*, list marks as bullets. */
const mrkdwn = (s: string) =>
  s
    .replace(/\*\*(.+?)\*\*/g, "*$1*")
    // A heading is one bold line, whatever bold it had inside (`## **Why** it matters`, `## Why *now*`).
    .replace(/^#{1,6}\s+(.+)$/gm, (_m, h: string) => `*${h.replace(/\*/g, "")}*`)
    .replace(/^(\s*)[-*]\s+/gm, "$1• ");

/**
 * A follow-up's answer in the thread: the model's text, its citations as numbered links to O2 (the triage's evidence
 * and the follow-up's own queries alike), the references, and how many queries it ran.
 */
export function renderFollowUp(o: {
  answer: string;
  refs: ReadonlyMap<string, EvidenceRef>;
  /** The triage's labels of its evidence; the follow-up's own get the fallback label. */
  labels: ReadonlyMap<string, string>;
  lang: Lang;
  footer: { queries: number; seconds: number };
}): Rendered {
  const L = LABELS[o.lang];
  const c = new Citations(o.refs);
  const blocks: unknown[] = [linked((inline) => mrkdwn(c.text(o.answer.trim(), ANSWER_CHARS, inline)))];
  const refBlock = references(c, o.refs, o.labels, L);
  if (refBlock) blocks.push(refBlock);
  blocks.push(context(L.queries(o.footer.queries, o.footer.seconds)));
  return { text: esc(cut(plain(o.answer).replace(/\*\*/g, ""), 200)), blocks };
}

/** A follow-up's reply while its run goes on. */
export function renderFollowUpPending(lang: Lang): Rendered {
  const t = LABELS[lang].followUpPending;
  return { text: t.replace(/^:mag: /, ""), blocks: [context(t)] };
}

/** A follow-up's run gave no answer. */
export function renderFollowUpFailed(reason: string, lang: Lang): Rendered {
  const t = LABELS[lang].followUpFailed(esc(cut(reason, 200)));
  return { text: t.replace(/^:warning: /, ""), blocks: [context(t)] };
}

/** What a rating's clicker is told. */
export function ratingThanks(rating: "up" | "down", lang: Lang): string {
  if (lang === "zh") return rating === "up" ? "已记录 👍，谢谢" : "已记录 👎，谢谢。在线程里回复哪里不对最有帮助。";
  return rating === "up" ? "Thanks, recorded 👍" : "Thanks, recorded 👎. A reply in the thread saying what was wrong helps most.";
}
