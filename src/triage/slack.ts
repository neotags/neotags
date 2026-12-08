import type { Rendered } from "./render.js";
import type { TriageSlack } from "./service.js";

/** The Web API methods triage uses (a Bolt `app.client` has them). */
export interface TriageWebApi {
  chat: {
    postMessage(a: { channel: string; thread_ts: string; text: string; blocks: unknown[]; metadata: unknown; unfurl_links: false }): Promise<{ ts?: string }>;
    update(a: { channel: string; ts: string; text: string; blocks: unknown[] }): Promise<unknown>;
    postEphemeral(a: { channel: string; user: string; thread_ts: string; text: string }): Promise<unknown>;
  };
  conversations: {
    history(a: { channel: string; latest: string; oldest: string; inclusive: true; limit: 1; include_all_metadata: true }): Promise<{ messages?: SlackMessageLike[] }>;
  };
}

interface TextObj {
  text?: string;
}
/** A message as the Web API returns it: what triage reads of it. */
export interface SlackMessageLike {
  ts?: string;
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

export function triageSlack(api: TriageWebApi): TriageSlack {
  return {
    async reply(channel: string, threadTs: string, m: Rendered, metadata) {
      const r = await api.chat.postMessage({ channel, thread_ts: threadTs, text: m.text, blocks: m.blocks, metadata, unfurl_links: false });
      if (!r.ts) throw new Error("chat.postMessage returned no ts");
      return r.ts;
    },
    async update(channel: string, ts: string, m: Rendered) {
      await api.chat.update({ channel, ts, text: m.text, blocks: m.blocks });
    },
    async message(channel: string, ts: string) {
      const r = await api.conversations.history({ channel, latest: ts, oldest: ts, inclusive: true, limit: 1, include_all_metadata: true });
      return r.messages?.[0];
    },
    async notice(channel: string, threadTs: string, user: string, text: string) {
      await api.chat.postEphemeral({ channel, user, thread_ts: threadTs, text });
    },
  };
}
