import { setTimeout as delay } from "node:timers/promises";
import type { Rendered } from "./render.js";
import type { TriageSlack } from "./service.js";

/** The Web API methods triage uses (a Bolt `app.client` has them). */
export interface TriageWebApi {
  chat: {
    postMessage(a: { channel: string; thread_ts: string; text: string; blocks: unknown[]; metadata: unknown; unfurl_links: false }): Promise<{ ts?: string }>;
    update(a: { channel: string; ts: string; text: string; blocks: unknown[]; metadata?: unknown }): Promise<unknown>;
    postEphemeral(a: { channel: string; user: string; thread_ts: string; text: string }): Promise<unknown>;
    getPermalink(a: { channel: string; message_ts: string }): Promise<{ permalink?: string }>;
  };
  conversations: {
    history(a: { channel: string; latest: string; oldest: string; inclusive: true; limit: 1; include_all_metadata: true }): Promise<{ messages?: SlackMessageLike[] }>;
    replies(a: { channel: string; ts: string; limit: number; cursor?: string; include_all_metadata?: true }): Promise<{ messages?: SlackMessageLike[]; response_metadata?: { next_cursor?: string } }>;
  };
}

interface TextObj {
  text?: string;
}
/** A message as the Web API returns it: what triage reads of it. */
export interface SlackMessageLike {
  ts?: string;
  /** Who posted it: a person, or for an app's post with its bot token, the bot's user (with `bot_id`). */
  user?: string;
  bot_id?: string;
  subtype?: string;
  thread_ts?: string;
  text?: string;
  blocks?: { type?: string; text?: TextObj; fields?: TextObj[]; elements?: TextObj[] }[];
  attachments?: { title?: string; text?: string; fallback?: string; fields?: { title?: string; value?: string }[]; blocks?: SlackMessageLike["blocks"] }[];
  /** With include_all_metadata, the whole `metadata` (event type and payload). */
  metadata?: { event_type?: string; event_payload?: unknown };
}

/** Text of a message as people read it: its blocks (O2's Block Kit posts), or else its text and attachments. */
export function messageText(m: SlackMessageLike): string {
  const fromBlocks = (blocks: SlackMessageLike["blocks"]) =>
    (blocks ?? []).flatMap((b) => [b.text?.text, ...(b.fields ?? []).map((f) => f.text), ...(b.type === "context" ? (b.elements ?? []).map((e) => e.text) : [])]).filter((s): s is string => !!s);
  const parts = fromBlocks(m.blocks);
  for (const a of m.attachments ?? []) {
    const inner = fromBlocks(a.blocks);
    parts.push(...(inner.length ? inner : [a.title, a.text ?? a.fallback, ...(a.fields ?? []).map((f) => `${f.title ?? ""} ${f.value ?? ""}`.trim())].filter((s): s is string => !!s)));
  }
  if (!parts.length && m.text) parts.push(m.text);
  return parts.join("\n");
}

/**
 * A thread is read whole, but only the latest LATEST_MESSAGES are kept, with the first message and every message that
 * carries metadata (the alert post, the bot's triage replies): a follow-up needs its triage and the turns right before
 * it, however long the thread. Slack doesn't document the order of the pages, and repeats the first message on each,
 * so the messages are deduplicated and sorted by ts before the latest are picked. MAX_PAGES bounds a runaway thread.
 */
const LATEST_MESSAGES = 200;
const MAX_PAGES = 50;

/** Slack takes about one message per second per channel (chat.postMessage; short bursts aside). */
export const CHANNEL_GAP_MS = 1000;

/**
 * Triage's Slack, with its posts spaced `gapMs` apart per channel: a burst's replies (one per firing group, dozens at
 * once) queue here instead of being refused for the rate limit and retried by the client. Edits aren't paced:
 * chat.update has a per-workspace limit, not the per-channel one, and a triage edits only its own reply. The pacing
 * is per Pod; two Pods leading bursts into one channel at once post up to twice the rate, which Slack's short-burst
 * allowance usually absorbs.
 */
export function triageSlack(api: TriageWebApi, gapMs = CHANNEL_GAP_MS): TriageSlack {
  // Each channel's next free slot; only triage channels ever get one, so the map stays small.
  const next = new Map<string, number>();
  const turn = async (channel: string) => {
    const now = Date.now();
    const at = Math.max(now, next.get(channel) ?? 0);
    next.set(channel, at + gapMs);
    if (at > now) await delay(at - now, undefined, { ref: false });
  };
  return {
    async reply(channel: string, threadTs: string, m: Rendered, metadata) {
      await turn(channel);
      const r = await api.chat.postMessage({ channel, thread_ts: threadTs, text: m.text, blocks: m.blocks, metadata, unfurl_links: false });
      if (!r.ts) throw new Error("chat.postMessage returned no ts");
      return r.ts;
    },
    async update(channel: string, ts: string, m: Rendered, metadata?: { event_type: string; event_payload: Record<string, unknown> }) {
      await api.chat.update({ channel, ts, text: m.text, blocks: m.blocks, ...(metadata && { metadata }) });
    },
    async permalink(channel: string, ts: string) {
      return (await api.chat.getPermalink({ channel, message_ts: ts })).permalink;
    },
    async message(channel: string, ts: string) {
      const r = await api.conversations.history({ channel, latest: ts, oldest: ts, inclusive: true, limit: 1, include_all_metadata: true });
      return r.messages?.[0];
    },
    async replies(channel: string, threadTs: string) {
      // The first page: the oldest replies, which is where the report and its context are.
      const r = await api.conversations.replies({ channel, ts: threadTs, limit: 50 });
      return (r.messages ?? []).filter((m) => m.ts !== threadTs);
    },
    async thread(channel: string, ts: string) {
      const byTs = new Map<string, SlackMessageLike>();
      let cursor: string | undefined;
      for (let page = 0; page < MAX_PAGES; page++) {
        const r = await api.conversations.replies({ channel, ts, limit: 200, include_all_metadata: true, ...(cursor && { cursor }) });
        for (const m of r.messages ?? []) if (m.ts) byTs.set(m.ts, m);
        cursor = r.response_metadata?.next_cursor || undefined;
        if (!cursor) break;
      }
      const all = [...byTs.values()].sort((a, b) => Number(a.ts) - Number(b.ts));
      const rest = all.filter((m) => m.ts !== ts && !m.metadata?.event_type);
      const latest = new Set(rest.slice(-LATEST_MESSAGES));
      return all.filter((m) => m.ts === ts || m.metadata?.event_type || latest.has(m));
    },
    async notice(channel: string, threadTs: string, user: string, text: string) {
      await api.chat.postEphemeral({ channel, user, thread_ts: threadTs, text });
    },
  };
}
