import { ALERT_EVENT_TYPE } from "./event.js";
import { messageText } from "./slack.js";

// O2 alerts posted without `o2_alert` metadata (an O2 http destination's posts through an incoming webhook): the bot
// reads what identity it can from the message text (docs/design/006-alert-triage.md §11, "Text alerts").

/** A top-level bot post in a channel: maybe an alert. */
export interface AlertMessage {
  channel: string;
  ts: string;
  botId: string;
  /** The alert's title: the first attachment's title or the first line, with markup and status tags removed. */
  title: string;
  /** The post says the alert recovered. */
  resolved: boolean;
  /** The message as people read it. */
  text: string;
  /** Its http(s) links, in order, without duplicates. */
  links: string[];
  /** It carries `o2_alert` metadata: its metadata event triages it, exactly. */
  hasO2Metadata: boolean;
}

const TITLE_CHARS = 200;
const RESOLVED = /\bresolved\b|已恢复|已解决|\[OK\]/i;
const STATUS_RESOLVED = /(?:status|状态)\W{0,4}resolved\b/i;
const LINK = /https?:\/\/[^\s"'<>|\\)\]]+/g;

/** A title as people read it: link labels for links, no emoji codes, status tags or bold/strike/code markup. */
export function cleanTitle(s: string): string {
  return s
    .replace(/<([^|>]+)\|([^>]+)>/g, "$2")
    .replace(/<([^>]+)>/g, "$1")
    .replace(/:[a-z0-9_+'-]+:/gi, " ")
    .replace(/\[(?:FIRING|RESOLVED|ALERTING|OK|PENDING)(?::\s*\d+)?\]/gi, " ")
    .replace(/[*~`]/g, "")
    .replace(/\s+/g, " ")
    .trim()
    .slice(0, TITLE_CHARS);
}

interface RawMessage {
  type?: unknown;
  subtype?: unknown;
  channel?: unknown;
  channel_type?: unknown;
  ts?: unknown;
  thread_ts?: unknown;
  bot_id?: unknown;
  text?: string;
  blocks?: Parameters<typeof messageText>[0]["blocks"];
  attachments?: (NonNullable<Parameters<typeof messageText>[0]["attachments"]>[number] & { pretext?: string; title_link?: string })[];
  metadata?: { event_type?: unknown };
}

/**
 * The bot post in a Slack `message` event, or undefined when it is not one: a person's message, a thread reply, an
 * edit or deletion, a DM, or a post with no title to go by. Never throws.
 */
export function parseAlertMessage(event: unknown): AlertMessage | undefined {
  if (typeof event !== "object" || event === null) return undefined;
  const e = event as RawMessage;
  if (e.type !== "message" || (e.subtype !== undefined && e.subtype !== "bot_message")) return undefined;
  if (typeof e.channel !== "string" || typeof e.ts !== "string" || typeof e.bot_id !== "string") return undefined;
  if (e.channel_type === "im" || (e.thread_ts !== undefined && e.thread_ts !== e.ts)) return undefined;
  const text = messageText({ text: e.text, blocks: e.blocks, attachments: e.attachments });
  const first = e.attachments?.[0];
  const rawTitle = first?.title || first?.pretext || text.split("\n").find((l) => l.trim()) || "";
  const title = cleanTitle(rawTitle);
  if (!title) return undefined;
  const links = linksOf(e);
  return {
    channel: e.channel,
    ts: e.ts,
    botId: e.bot_id,
    title,
    resolved: RESOLVED.test(rawTitle) || STATUS_RESOLVED.test(text.replace(/[*_]/g, "")),
    text,
    links,
    hasO2Metadata: e.metadata?.event_type === ALERT_EVENT_TYPE,
  };
}

/** A message's http(s) links (text, blocks, attachments), in order, without duplicates. */
export const linksOf = (m: Pick<RawMessage, "text" | "blocks" | "attachments">): string[] => [...new Set(JSON.stringify([m.text, m.blocks, m.attachments]).match(LINK) ?? [])];
