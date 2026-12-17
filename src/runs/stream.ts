import type { StreamFn } from "@earendil-works/pi-agent-core";
import {
  createAssistantMessageEventStream,
  type AssistantMessage,
  type AssistantMessageEvent,
  type SimpleStreamOptions,
} from "@earendil-works/pi-ai";
import { isTransientError, mergeBody } from "../llm/client.js";
import type { ChainStep } from "../llm/models.js";
import type { Effort } from "../config/index.js";
import { abortableSleep } from "../sleep.js";

export interface ResilientStreamOptions {
  /** Abort and retry a request that sent nothing (no text, thinking or tool call) by then. */
  firstTokenMs: number;
  /** Abort a request whose output stalls this long between two events (llm.timeoutMs). */
  idleMs?: number;
  /** Retries of a transient failure (429, 5xx, timeout, first-token timeout) before any output. */
  maxRetries: number;
  /** llm.extraBody, then the effort's llm.models.<key>.effortBody, merged into every request body. */
  extraBody?: Record<string, unknown>;
  effortBody?: ChainStep["effortBody"];
  /** Effort of the current request, for effortBody; undefined adds none. Default: derived from the thinking level. */
  effort?: () => Effort | undefined;
  temperature?: number;
  sleep?: (ms: number, signal?: AbortSignal) => Promise<void>;
  /** A failed attempt, retried or not. */
  onAttemptError?: (error: string, attempt: number, retrying: boolean) => void;
  /**
   * Called as each gateway request (attempt) starts; the returned function gets how it ended, timeouts included.
   * For tracing: one chat span per billed request. Must not throw.
   */
  onAttempt?: (attempt: number, context: Parameters<StreamFn>[1], options: SimpleStreamOptions | undefined) => ((final: AssistantMessage) => void) | undefined;
}

/** pi's thinking level back to the configured effort ("off" is "none"). */
export function effortOf(level: SimpleStreamOptions["reasoning"]): Effort {
  if (!level) return "none";
  return level === "minimal" ? "low" : level === "xhigh" ? "max" : level;
}

const defaultSleep = async (ms: number, signal?: AbortSignal): Promise<void> => {
  await abortableSleep(ms, signal);
};

/**
 * Wraps the agent's stream function: retries a request that failed transiently or sent no first token in time
 * (only while nothing has reached the agent yet, so a retry never duplicates output), and adds the request-body
 * fields the one-shot client adds (extraBody, effortBody, temperature).
 */
export function resilientStream(inner: StreamFn, o: ResilientStreamOptions): StreamFn {
  const sleep = o.sleep ?? defaultSleep;
  // Thinking blocks of responses this run streamed, replayed with the same assistant message. Kept per run
  // (one resilientStream per agent run), so blocks never leak between runs.
  const replay: CapturedTurn[] = [];
  return (model, context, options) => {
    const out = createAssistantMessageEventStream();
    const userSignal = options?.signal;
    const effort = o.effort ? o.effort() : effortOf(options?.reasoning);
    const body = mergeBody(o.extraBody, effort === undefined ? undefined : o.effortBody?.[effort]);
    const hasBody = Object.keys(body).length > 0;
    const userPayload = options?.onPayload;
    const onPayload =
      hasBody || userPayload || replay.length > 0
        ? async (p: unknown, m: typeof model) => {
            const changed = (await userPayload?.(p, m)) ?? p;
            const merged = hasBody ? mergeBody(changed as Record<string, unknown>, body) : changed;
            if (replay.length > 0) replayThinkingBlocks(merged, replay, m);
            return merged;
          }
        : undefined;
    const userStreamEvent = options?.onProviderStreamEvent;

    void (async () => {
      for (let attempt = 0; ; attempt++) {
        const ac = new AbortController();
        const forward = () => ac.abort(userSignal?.reason);
        if (userSignal?.aborted) forward();
        else userSignal?.addEventListener("abort", forward, { once: true });
        let timedOut: "first" | "idle" | undefined;
        let timer = setTimeout(() => {
          timedOut = "first";
          ac.abort(new Error("first token timeout"));
        }, o.firstTokenMs);
        // After the first token, a stall between events aborts the request (no retry: output has gone out).
        const resetIdle = () => {
          if (!o.idleMs) return;
          clearTimeout(timer);
          timer = setTimeout(() => {
            timedOut = "idle";
            ac.abort(new Error("stream stalled"));
          }, o.idleMs);
        };
        let start: Extract<AssistantMessageEvent, { type: "start" }> | undefined;
        let forwarded = false;
        let final: AssistantMessage | undefined;
        // Per attempt: a failed or retried attempt's thinking blocks are discarded with it.
        let captured: CapturedThinking | undefined;
        const ended = o.onAttempt?.(attempt, context, options);
        try {
          const s = await inner(model, context, {
            ...options,
            signal: ac.signal,
            ...(o.temperature !== undefined && options?.temperature === undefined && { temperature: o.temperature }),
            ...(onPayload && { onPayload }),
            onProviderStreamEvent: async (data: unknown, m: typeof model) => {
              try {
                captured = captureThinkingChunk(captured, data);
              } catch {
                // Replay is best-effort: a malformed chunk must not break the response.
              }
              await userStreamEvent?.(data, m);
            },
          });
          for await (const ev of s) {
            if (ev.type === "start") {
              start = ev;
              continue;
            }
            if (ev.type === "done") final = ev.message;
            else if (ev.type === "error") final = ev.error;
            else {
              // Hold "start" back until real output: a retried attempt must look like one response to the agent.
              if (!forwarded) {
                forwarded = true;
                clearTimeout(timer);
                if (start) out.push(start);
              }
              resetIdle();
              out.push(ev);
              continue;
            }
            break;
          }
          final ??= await s.result();
        } catch (err) {
          // The stream contract forbids throwing; guard anyway so the agent always gets a final message.
          final = { ...(start?.partial ?? emptyMessage(model)), stopReason: "error", errorMessage: (err as Error).message };
        } finally {
          clearTimeout(timer);
          userSignal?.removeEventListener("abort", forward);
        }
        if (!final) final = { ...emptyMessage(model), errorMessage: "the stream ended without a message" };

        if (final.stopReason === "error" || final.stopReason === "aborted") {
          if (timedOut && !userSignal?.aborted) {
            const errorMessage =
              timedOut === "first" ? `no first token within ${o.firstTokenMs / 1000}s (timed out)` : `stream stalled for ${(o.idleMs ?? 0) / 1000}s (timed out)`;
            final = { ...final, stopReason: "error", errorMessage };
          }
          ended?.(final);
          const error = final.errorMessage ?? `LLM stopped: ${final.stopReason}`;
          const retry =
            !forwarded && !userSignal?.aborted && final.stopReason === "error" && attempt < o.maxRetries && (timedOut === "first" || isTransientError(error));
          o.onAttemptError?.(error, attempt, retry);
          if (retry) {
            await sleep(Math.min(500 * 2 ** attempt, 8000), userSignal);
            if (!userSignal?.aborted) continue;
            final = { ...final, stopReason: "aborted", errorMessage: "aborted" };
          }
          out.push({ type: "error", reason: final.stopReason === "aborted" ? "aborted" : "error", error: final });
          return;
        }
        const blocks = finalizeThinkingBlocks(captured);
        if (blocks.length > 0) {
          const toolCallIds: string[] = [];
          let text = "";
          for (const block of final.content ?? []) {
            if (block.type === "toolCall" && block.id) toolCallIds.push(block.id);
            else if (block.type === "text" && block.text.trim().length > 0) text += block.text;
          }
          replay.push({ model: { provider: model.provider, id: model.id }, toolCallIds, text, blocks });
        }
        ended?.(final);
        if (!forwarded && start) out.push(start);
        out.push({ type: "done", reason: final.stopReason as Extract<AssistantMessageEvent, { type: "done" }>["reason"], message: final });
        return;
      }
    })();
    return out;
  };
}

/** A thinking block to replay, in the gateway's `thinking_blocks` shape without stream-only fields. */
type ReplayThinkingBlock =
  | { type: "thinking"; thinking: string; signature?: string }
  | { type: "redacted_thinking"; data: string };

/** One successful response's thinking blocks, matched to the assistant message pi-ai later replays. */
interface CapturedTurn {
  /** The model that produced the blocks: replay only to requests for the same provider and model id. */
  model: { provider: string; id: string };
  /** Tool call ids of the response, when it called tools: unique to that assistant message. */
  toolCallIds: string[];
  /** Assistant text of the response, for a tool-less turn replayed in a later request. */
  text: string;
  blocks: ReplayThinkingBlock[];
}

type CapturedBlock =
  | { kind: "thinking"; thinking: string; signature?: string }
  | { kind: "redacted"; data: string };

interface CapturedThinking {
  blocks: Map<number, CapturedBlock>;
  /** Block key each unindexed chunk position currently accumulates into. */
  auto: Map<number, number>;
  nextKey: number;
}

/**
 * Accumulates streamed `thinking_blocks` fragments into complete blocks, per block index. Each chunk may carry
 * incremental thinking text, a signature for an earlier block, or a redacted block (mirrored under
 * `provider_specific_fields.thinking_blocks`; the top-level array wins so the mirror is not counted twice).
 * An entry without `index` continues the block at its chunk position until that block is signed or its type
 * changes, then starts a new block. Returns `captured` unchanged when the chunk has no thinking blocks.
 */
function captureThinkingChunk(captured: CapturedThinking | undefined, chunk: unknown): CapturedThinking | undefined {
  if (typeof chunk !== "object" || chunk === null || !("choices" in chunk) || !Array.isArray(chunk.choices)) return captured;
  let out = captured;
  for (const choice of chunk.choices) {
    const delta = typeof choice === "object" && choice !== null && "delta" in choice ? choice.delta : undefined;
    const message = typeof choice === "object" && choice !== null && "message" in choice ? choice.message : undefined;
    const blocks = thinkingBlocksOf(delta) ?? thinkingBlocksOf(message);
    if (!blocks) continue;
    out ??= { blocks: new Map(), auto: new Map(), nextKey: 0 };
    blocks.forEach((block, i) => applyThinkingBlock(out!, block, i));
  }
  return out;
}

function thinkingBlocksOf(part: unknown): unknown[] | undefined {
  if (typeof part !== "object" || part === null) return undefined;
  if ("thinking_blocks" in part && Array.isArray(part.thinking_blocks) && part.thinking_blocks.length > 0) return part.thinking_blocks;
  if (!("provider_specific_fields" in part) || typeof part.provider_specific_fields !== "object" || part.provider_specific_fields === null) return undefined;
  const fields = part.provider_specific_fields;
  if ("thinking_blocks" in fields && Array.isArray(fields.thinking_blocks) && fields.thinking_blocks.length > 0) return fields.thinking_blocks;
  return undefined;
}

function applyThinkingBlock(captured: CapturedThinking, raw: unknown, position: number): void {
  if (typeof raw !== "object" || raw === null) return;
  const type = "type" in raw ? raw.type : undefined;
  if (type === "redacted_thinking") {
    if (!("data" in raw) || typeof raw.data !== "string" || raw.data.length === 0) return;
    captured.blocks.set(targetKey(captured, raw, position, "redacted"), { kind: "redacted", data: raw.data });
    return;
  }
  if (type !== undefined && type !== "thinking") return;
  const thinking = "thinking" in raw && typeof raw.thinking === "string" ? raw.thinking : undefined;
  const signature = "signature" in raw && typeof raw.signature === "string" && raw.signature.length > 0 ? raw.signature : undefined;
  if (thinking === undefined && signature === undefined) return;
  const key = targetKey(captured, raw, position, "thinking");
  const prev = captured.blocks.get(key);
  if (prev?.kind === "redacted") return;
  let next: Extract<CapturedBlock, { kind: "thinking" }> = prev ?? { kind: "thinking", thinking: "" };
  if (thinking) next = { ...next, thinking: next.thinking + thinking };
  if (signature) next = { ...next, signature };
  captured.blocks.set(key, next);
}

/** The block an entry accumulates into: its explicit index, or the current unindexed block at `position`. */
function targetKey(captured: CapturedThinking, raw: object, position: number, kind: CapturedBlock["kind"]): number {
  if ("index" in raw && typeof raw.index === "number" && Number.isFinite(raw.index)) {
    const index = raw.index;
    if (index >= captured.nextKey) captured.nextKey = index + 1;
    captured.auto.set(position, index);
    return index;
  }
  const current = captured.auto.get(position);
  if (current !== undefined && kind === "thinking") {
    const prev = captured.blocks.get(current);
    // A redacted block is complete in one entry, and a signed thinking block is finished: only an open thinking block continues.
    if (prev?.kind === "thinking" && !prev.signature) return current;
  }
  const key = captured.nextKey++;
  captured.auto.set(position, key);
  return key;
}

function finalizeThinkingBlocks(captured: CapturedThinking | undefined): ReplayThinkingBlock[] {
  if (!captured) return [];
  const out: ReplayThinkingBlock[] = [];
  for (const [, block] of [...captured.blocks.entries()].sort(([a], [b]) => a - b)) {
    if (block.kind === "redacted") {
      out.push({ type: "redacted_thinking", data: block.data });
    } else if (block.thinking.length > 0 || block.signature) {
      out.push({ type: "thinking", thinking: block.thinking, ...(block.signature ? { signature: block.signature } : {}) });
    }
  }
  return out;
}

/** Adds each captured response's `thinking_blocks` to the assistant message of `payload.messages` that replays it. */
function replayThinkingBlocks(payload: unknown, replay: readonly CapturedTurn[], model: { provider: string; id: string }): void {
  if (typeof payload !== "object" || payload === null || !("messages" in payload) || !Array.isArray(payload.messages)) return;
  const used = new Set<CapturedTurn>();
  for (const message of payload.messages) {
    if (typeof message !== "object" || message === null || !("role" in message) || message.role !== "assistant") continue;
    if ("thinking_blocks" in message && message.thinking_blocks !== undefined) continue;
    const ids = new Set<string>();
    if ("tool_calls" in message && Array.isArray(message.tool_calls)) {
      for (const call of message.tool_calls) {
        if (typeof call === "object" && call !== null && "id" in call && typeof call.id === "string" && call.id.length > 0) ids.add(call.id);
      }
    }
    const content = "content" in message && typeof message.content === "string" ? message.content : "";
    const match = replay.find((turn) => {
      if (used.has(turn)) return false;
      if (turn.model.provider !== model.provider || turn.model.id !== model.id) return false;
      if (ids.size > 0) return turn.toolCallIds.some((id) => ids.has(id));
      return turn.toolCallIds.length === 0 && turn.text.length > 0 && turn.text === content;
    });
    if (!match) continue;
    used.add(match);
    message.thinking_blocks = match.blocks;
  }
}

function emptyMessage(model: { api: string; provider: string; id: string }): AssistantMessage {
  return {
    role: "assistant",
    content: [],
    api: model.api,
    provider: model.provider,
    model: model.id,
    usage: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, totalTokens: 0, cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 } },
    stopReason: "error",
    timestamp: Date.now(),
  };
}
