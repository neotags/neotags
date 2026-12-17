import {
  context,
  createContextKey,
  diag,
  defaultTextMapGetter,
  INVALID_SPAN_CONTEXT,
  isSpanContextValid,
  ROOT_CONTEXT,
  SpanKind,
  SpanStatusCode,
  trace,
  TraceFlags,
  type Attributes,
  type Context,
  type Span,
  type SpanContext,
} from "@opentelemetry/api";
import { W3CTraceContextPropagator } from "@opentelemetry/core";
import type { AssistantMessage } from "@earendil-works/pi-ai";
import { messageText, thinkingChars } from "../agent/message.js";
import { recordLlmUsage } from "../entries/metrics.js";
import { redact } from "../integrations/redact.js";
import { PACKAGE_VERSION } from "../version.js";

// A proxy until startTelemetry registers a provider; a no-op when tracing is off.
const tracer = trace.getTracer("neotags");
const NOOP_SPAN = trace.wrapSpanContext(INVALID_SPAN_CONTEXT);

/** What every span of a task or run repeats from its root: the conversation and the agent (entry). */
export interface TraceScope {
  conversation?: string;
  /** The entry (o2, slack, job). */
  agent?: string;
}

/**
 * The scope of the task or run in progress. OpenObserve reads each span on its own: its session list sums tokens over
 * the spans that carry `gen_ai.conversation.id`, and its agent registry and agent graph take the agent from the span
 * itself (a tool or model span without one is an orphan). So every chat and tool span repeats both, not only the root.
 */
const SCOPE = createContextKey("neotags.scope");
const scopeAttrs = (ctx: Context = context.active()): Attributes => {
  const s = ctx.getValue(SCOPE) as TraceScope | undefined;
  return {
    ...(s?.conversation && { "gen_ai.conversation.id": s.conversation }),
    ...(s?.agent && agentAttrs(s.agent)),
  };
};
/** Fields `scope` leaves out (or undefined) are inherited from the enclosing scope. */
const withScope = (ctx: Context, scope: TraceScope | undefined): Context => {
  if (!scope) return ctx;
  const outer = ctx.getValue(SCOPE) as TraceScope | undefined;
  return ctx.setValue(SCOPE, { conversation: scope.conversation ?? outer?.conversation, agent: scope.agent ?? outer?.agent });
};

const agentVersions = new Map<string, string>();

/**
 * The version of each entry's agent (its skill packs, `packsVersion`), set once at startup. An entry not listed is
 * neotags' own version. Without one OpenObserve takes the image tag (`service.version`), and every deploy would show
 * up as a new agent version even when nothing the agent does changed.
 */
export function setAgentVersions(versions: Partial<Record<string, string>>): void {
  agentVersions.clear();
  for (const [entry, v] of Object.entries(versions)) if (v) agentVersions.set(entry, v);
}

/**
 * Agent identity. The id is the entry, like the name, never the bot name: that is a display name (configuration),
 * and renaming the bot would split one agent's history in two.
 */
export const agentAttrs = (entry: string): Attributes => ({
  "gen_ai.agent.name": entry,
  "gen_ai.agent.id": entry,
  "gen_ai.agent.version": agentVersions.get(entry) ?? PACKAGE_VERSION,
});

let reported = false;
/**
 * Tracing runs inline with the traced work and must never fail it: a bug here (e.g. a reply shaped unlike pi-ai's
 * types) costs the span, not the LLM call or, in a promise callback, the process. Reported once, as an SDK warning.
 */
export function guarded<T>(fn: () => T, fallback: T): T {
  try {
    return fn();
  } catch (err) {
    if (!reported) {
      reported = true;
      diag.warn("neotags tracing failed; spans may be missing or incomplete", err);
    }
    return fallback;
  }
}

/**
 * Run `fn` in an active span (so LLM calls inside it become children); errors mark the span failed and rethrow.
 * `scope` (the root's conversation and agent) is passed on to the spans inside.
 */
export async function inSpan<T>(
  name: string,
  attributes: Attributes,
  fn: (span: Span) => Promise<T>,
  scope?: TraceScope,
): Promise<T> {
  return tracer.startActiveSpan(name, { attributes }, withScope(context.active(), scope), async (span) => {
    try {
      return await fn(span);
    } catch (err) {
      // A thrown non-Error is not an LLM error, which is what fail() assumes of a bare string.
      guarded(() => (err instanceof Error ? fail(span, err) : fail(span, String(err), "error")), undefined);
      throw err;
    } finally {
      // Never in place of fn's result or error.
      guarded(() => span.end(), undefined);
    }
  });
}

/** Error text is redacted like content: gateway and tool errors can echo a token or a credentialed URL. */
function fail(span: Span, err: Error | string, type?: string) {
  const message = recorded(typeof err === "string" ? err : err.message);
  if (typeof err !== "string") span.recordException({ name: err.name, message, ...(err.stack && { stack: recorded(err.stack) }) });
  span.setAttribute("error.type", type ?? (typeof err === "string" ? "llm_error" : err.name));
  span.setStatus({ code: SpanStatusCode.ERROR, message });
}

/** Longest recorded content value; an agent turn's prompt repeats every tool output so far. */
export const MAX_CONTENT_CHARS = 32_000;

/**
 * Every recorded prompt, reply, tool argument and tool result goes through here. Slack content is redacted
 * upstream, but an O2 question, its page context and tool output are not, and traces are read by more people.
 */
export function recorded(text: string): string {
  const { text: clean } = redact(text);
  return clean.length > MAX_CONTENT_CHARS ? `${clean.slice(0, MAX_CONTENT_CHARS)}… [truncated ${clean.length - MAX_CONTENT_CHARS} chars]` : clean;
}

/**
 * Most characters of recorded message content on one span. Every agent turn re-records the transcript so far, so a
 * long run's prompt grows without bound; the largest seen so far was about 145k.
 */
export const MAX_PROMPT_CHARS = 256_000;

type Message = { role: string; content: string };

/**
 * The prompt as recorded: each message redacted and capped, and, over MAX_PROMPT_CHARS, the oldest messages after the
 * head (any system prompt, then the first other message: the question) replaced by one note, so the newest turns are
 * what is kept. An agent turn's transcript has no system message; a one-shot call's starts with one.
 */
export function recordedPrompt(messages: Message[]): Message[] {
  const all = messages.map((m) => ({ role: m.role, content: recorded(m.content) }));
  const size = (ms: Message[]) => ms.reduce((n, m) => n + m.content.length, 0);
  if (size(all) <= MAX_PROMPT_CHARS) return all;
  const systems = all.findIndex((m) => m.role !== "system");
  // A system prompt and a question, each capped, are far below the limit, so the head always fits.
  const head = all.slice(0, systems < 0 ? all.length : systems + 1);
  let budget = MAX_PROMPT_CHARS - size(head);
  const tail: Message[] = [];
  for (let i = all.length - 1; i >= head.length; i--) {
    const m = all[i]!;
    if (m.content.length > budget) break;
    budget -= m.content.length;
    tail.unshift(m);
  }
  const omitted = all.length - head.length - tail.length;
  return [...head, { role: "system", content: `[${omitted} earlier messages omitted from the trace]` }, ...tail];
}

/**
 * One JSON attribute per direction, in the OTel GenAI shape (`gen_ai.input.messages`, `gen_ai.output.messages`), not
 * the indexed `gen_ai.prompt.N.*`: two attributes per message ran a long run's chat spans past the SDK's 128 attributes
 * per span, and the attributes set last (the reply, the token usage) were dropped. Both directions use this form:
 * OpenObserve reads the indexed one first and would then ignore `gen_ai.input.messages`.
 */
const messagesAttr = (ms: (Message & { finish_reason?: string })[]) => JSON.stringify(ms);

/** A prompt's `gen_ai.input.messages`, redacted on first use and then reused. */
export type RecordedInput = () => string;

export function recordedInput(req: Pick<ChatRequest, "system" | "messages">): RecordedInput {
  let value: string | undefined;
  return () => {
    if (value === undefined) {
      const messages = typeof req.messages === "function" ? req.messages() : req.messages;
      value = messagesAttr(recordedPrompt([...(req.system ? [{ role: "system", content: req.system }] : []), ...messages]));
    }
    return value;
  };
}

export interface ChatRequest {
  model: string;
  /** Gateway serving the model (an llm.gateways name, or "default"); absent means "default". */
  gateway?: string;
  /** The model has configured prices (llm.models.<key>.cost); unpriced models record no cost. */
  priced?: boolean;
  /** llm.chains entry the model was picked from, and its reasoning effort. */
  chain?: string;
  effort?: string;
  purpose?: string;
  /** Retry number within one LlmClient call; absent for agent turns. */
  attempt?: number;
  /** The repeat of an attempt with a larger output budget (same attempt number). */
  widened?: boolean;
  /** Agent run turn: "investigate" (with tools) or "final" (the answer, without tools). */
  phase?: string;
  maxTokens?: number;
  temperature?: number;
  json?: boolean;
  /** Images in the request (never their data). */
  images?: number;
  system?: string;
  /** A function is only called when content is recorded, inside the tracing guard (an agent transcript is walked). */
  messages: Message[] | (() => Message[]);
  /** `system` and `messages` as recorded, shared by the attempts of one call so each is redacted once. */
  input?: RecordedInput;
  /** Record prompts and replies. Off by default: they carry (redacted) Slack content. */
  captureContent: boolean;
}

// pi-ai stop reasons in the OpenAI vocabulary the GenAI conventions use.
const FINISH: Partial<Record<AssistantMessage["stopReason"], string>> = { toolUse: "tool_calls" };

/**
 * One span per gateway request (retries and budget widening each get their own, so every billed call is counted).
 * Attributes follow the OTel GenAI conventions; OpenObserve turns such spans into LLM generations with tokens and
 * latency.
 */
export function startChatSpan(req: ChatRequest): Span {
  const gateway = req.gateway ?? "default";
  const meta = { model: req.model, gateway, ...(req.priced !== undefined && { priced: req.priced }) };
  // On a tracing bug the span is lost, but closing it still needs the request's labels for /metrics.
  const span = guarded((): Span | undefined => chatSpan(req), undefined) ?? trace.wrapSpanContext(INVALID_SPAN_CONTEXT);
  chatMeta.set(span, meta);
  return span;
}

const chatMeta = new WeakMap<Span, { model: string; gateway: string; priced?: boolean }>();

function chatSpan(req: ChatRequest): Span {
  const gateway = req.gateway ?? "default";
  const attributes: Attributes = {
    "gen_ai.operation.name": "chat",
    // The wire API, not the vendor: the gateway is OpenAI-compatible whatever model sits behind it.
    "gen_ai.system": "openai",
    "gen_ai.request.model": req.model,
    "neotags.llm.gateway": gateway,
    ...(req.attempt !== undefined && { "neotags.llm.attempt": req.attempt }),
    ...(req.widened && { "neotags.llm.widened": true }),
    ...(req.phase && { "neotags.llm.phase": req.phase }),
    ...(req.purpose && { "neotags.llm.purpose": req.purpose }),
    ...(req.chain && { "neotags.llm.chain": req.chain }),
    ...(req.effort && { "neotags.llm.effort": req.effort }),
    ...(req.maxTokens !== undefined && { "gen_ai.request.max_tokens": req.maxTokens }),
    ...(req.temperature !== undefined && { "gen_ai.request.temperature": req.temperature }),
    ...(req.json && { "gen_ai.output.type": "json" }),
    ...(req.images && { "neotags.input.images": req.images }),
    ...scopeAttrs(),
  };
  if (req.captureContent) attributes["gen_ai.input.messages"] = (req.input ?? recordedInput(req))();
  return tracer.startSpan(`chat ${req.model}`, { kind: SpanKind.CLIENT, attributes });
}

/** Close a chat span with the gateway's reply, or with the error when the request itself failed. */
export function endChatSpan(span: Span, outcome: ChatOutcome) {
  guarded(() => {
    try {
      closeChatSpan(span, outcome);
    } finally {
      span.end();
    }
  }, undefined);
}

/** `text` replaces the reply's own text and tool calls in `content` (messageText). */
type ChatOutcome = { msg: AssistantMessage; text?: string; captureContent: boolean } | { error: string };

/**
 * The reply as GenAI `parts`: reasoning (pi-ai `thinking`), text and tool calls, in order and redacted, so an eval
 * sees each thinking round, not only what was said. `content` stays the plain text the trace views show.
 */
function replyParts(msg: AssistantMessage): Record<string, unknown>[] {
  const parts: Record<string, unknown>[] = [];
  for (const c of msg.content as { type: string; text?: string; thinking?: string | null; id?: string; name?: string; arguments?: unknown }[]) {
    if (c.type === "thinking" && c.thinking) parts.push({ type: "reasoning", content: recorded(c.thinking) });
    else if (c.type === "text" && c.text) parts.push({ type: "text", content: recorded(c.text) });
    else if (c.type === "toolCall") parts.push({ type: "tool_call", id: c.id, name: c.name, arguments: recorded(JSON.stringify(c.arguments ?? null)) });
  }
  return parts;
}

function closeChatSpan(span: Span, outcome: ChatOutcome) {
  if ("error" in outcome) return fail(span, outcome.error);
  const { msg } = outcome;
  const finish = msg.rawStopReason ?? FINISH[msg.stopReason] ?? msg.stopReason;
  const thinking = thinkingChars(msg);
  const meta = chatMeta.get(span);
  // Unpriced models have no cost attribute or series; a provider-reported cost (OpenRouter) is real even if unpriced.
  const costUsd = meta?.priced === true || msg.usage.cost?.totalFromProvider === true ? msg.usage.cost?.total : undefined;
  span.setAttributes({
    "gen_ai.response.model": msg.responseModel ?? msg.model,
    ...(msg.responseId && { "gen_ai.response.id": msg.responseId }),
    "gen_ai.response.finish_reasons": [finish],
    "gen_ai.usage.input_tokens": msg.usage.input,
    "gen_ai.usage.output_tokens": msg.usage.output,
    "llm.usage.total_tokens": msg.usage.totalTokens || msg.usage.input + msg.usage.output,
    ...(msg.usage.cacheRead > 0 && { "gen_ai.usage.cache_read.input_tokens": msg.usage.cacheRead }),
    ...(typeof costUsd === "number" && { "neotags.llm.cost_usd": costUsd }),
    ...(thinking > 0 && { "neotags.llm.thinking_chars": thinking }),
  });
  recordLlmUsage({
    model: meta?.model ?? msg.model,
    gateway: meta?.gateway ?? "default",
    input: msg.usage.input,
    output: msg.usage.output,
    cacheRead: msg.usage.cacheRead,
    cacheWrite: msg.usage.cacheWrite,
    costUsd,
  });
  if (outcome.captureContent) {
    span.setAttribute(
      "gen_ai.output.messages",
      JSON.stringify([{ role: "assistant", content: recorded(outcome.text ?? messageText(msg)), parts: replyParts(msg), finish_reason: finish }]),
    );
  }
  if (msg.stopReason === "error" || msg.stopReason === "aborted") fail(span, msg.errorMessage ?? `LLM stopped: ${msg.stopReason}`);
}

/**
 * Run `fn` with `span` as the active span, so the spans started inside it are its children (and share its scope).
 * `scope` replaces the active one rather than adding to it: a queued run starts in the context of the work that
 * finished before it, and must not pick up that work's conversation or agent.
 */
export function withSpan<T>(span: Span, fn: () => T, scope?: TraceScope): T {
  const ctx = trace.setSpan(context.active(), span);
  return context.with(scope ? ctx.setValue(SCOPE, scope) : ctx, fn);
}

export interface AgentRunSpan {
  /** Entry the run came from (o2, slack, job): `gen_ai.agent.name` and `.id`, so entries can be told apart. */
  agent: string;
  botName?: string;
  runId: string;
  /** The conversation (O2 assistant session, Slack channel:thread). */
  sessionId: string;
  /** Who the trace shows (`user.id`): a display name when the entry has one, else the asker's id. Not unique. */
  user?: string;
  /** The asker's stable id (`neotags.user.id`), when `user` is a label: group and join by this one. */
  userId?: string;
  queuedMs?: number;
  /** W3C `traceparent` of the caller (O2). */
  traceparent?: string;
  /** O2 entry: whose identity the run queries O2 with (`neotags.o2.auth`). Never the credential itself. */
  o2Auth?: "user" | "service";
  /** Which pass of a multi-run task this is (triage: first_look, full): `neotags.run.phase`. */
  phase?: string;
  /** Job runs: the routine and period (`neotags.routine.*`). */
  routine?: { name: string; period: string };
}

const propagator = new W3CTraceContextPropagator();

/**
 * The caller's trace context, when it is valid and sampled. An unsampled parent would make the default
 * (parent-based) sampler drop the run's spans, and every run must reach the LLM traces; it becomes a link instead.
 */
function callerContext(traceparent: string | undefined): { parent?: Context; link?: SpanContext } {
  if (!traceparent) return {};
  const sc = trace.getSpanContext(propagator.extract(ROOT_CONTEXT, { traceparent }, defaultTextMapGetter));
  if (!sc || !isSpanContextValid(sc)) return {};
  return (sc.traceFlags & TraceFlags.SAMPLED) === TraceFlags.SAMPLED ? { parent: trace.setSpanContext(ROOT_CONTEXT, sc) } : { link: sc };
}

/** Trace id of a span that is exported; undefined when tracing is off or the sampler dropped it. */
export function spanTraceId(span: Span): string | undefined {
  const sc = span.spanContext();
  return span.isRecording() && isSpanContextValid(sc) ? sc.traceId : undefined;
}

/**
 * One `invoke_agent` span per agent run, the root of its `chat` and `execute_tool` spans. Totals use
 * `neotags.run.*`, not `gen_ai.usage.*`: backends sum tokens over a trace's spans, so the chat spans already count them.
 */
export function startRunSpan(run: AgentRunSpan): Span {
  return guarded(() => {
    const caller = callerContext(run.traceparent);
    return tracer.startSpan(
      `invoke_agent ${run.agent}`,
      {
        ...(caller.link && { links: [{ context: caller.link }] }),
        attributes: {
          "gen_ai.operation.name": "invoke_agent",
          ...agentAttrs(run.agent),
          ...(run.botName && { "neotags.bot.name": run.botName }),
          "neotags.run.id": run.runId,
          "gen_ai.conversation.id": run.sessionId,
          // Langfuse groups sessions by session.id; OpenObserve reads either.
          "session.id": run.sessionId,
          ...(run.user && { "user.id": run.user }),
          ...(run.userId && { "neotags.user.id": run.userId }),
          ...(run.queuedMs !== undefined && { "neotags.run.queued_ms": run.queuedMs }),
          ...(run.o2Auth && { "neotags.o2.auth": run.o2Auth }),
          ...(run.phase && { "neotags.run.phase": run.phase }),
          ...(run.routine && { "neotags.routine.name": run.routine.name, "neotags.routine.period": run.routine.period }),
        },
      },
      // The caller's trace or a root, never the active context: a queued run is started from whatever finished
      // before it, in that work's context.
      caller.parent ?? ROOT_CONTEXT,
    );
  }, NOOP_SPAN);
}

export interface RunSpanOutcome {
  state: string;
  answer: string;
  question: string;
  degraded?: boolean;
  reason?: string;
  /** Why the run failed or stopped (model_unavailable, model_error, deadline, error, cancelled, interrupted). */
  errorType?: string;
  steps: number;
  toolCalls: number;
  usage: { inputTokens: number; outputTokens: number };
  model?: string;
  effort?: string;
  captureContent: boolean;
}

/** Close a run span. Only a failed run is an error; cancelled ones carry `error.type` for filtering but stay OK. */
export function endRunSpan(span: Span, o: RunSpanOutcome) {
  guarded(() => {
    try {
      span.setAttributes({
        "neotags.run.state": o.state,
        "neotags.run.degraded": o.degraded ?? false,
        ...(o.reason && { "neotags.run.reason": recorded(o.reason) }),
        "neotags.run.steps": o.steps,
        "neotags.run.tool_calls": o.toolCalls,
        "neotags.run.input_tokens": o.usage.inputTokens,
        "neotags.run.output_tokens": o.usage.outputTokens,
        ...(o.model && { "neotags.llm.model": o.model }),
        ...(o.effort && { "neotags.llm.effort": o.effort }),
      });
      if (o.captureContent) {
        span.setAttributes({
          "gen_ai.input.messages": messagesAttr([{ role: "user", content: recorded(o.question) }]),
          "gen_ai.output.messages": messagesAttr([{ role: "assistant", content: recorded(o.answer) }]),
        });
      }
      if (o.state === "failed") fail(span, o.reason ?? "run failed", o.errorType ?? "error");
      else if (o.errorType) span.setAttribute("error.type", o.errorType);
    } finally {
      span.end();
    }
  }, undefined);
}

/**
 * `execute_tool` spans of one agent: started when the loop announces a call, failed when the tool guard denies it
 * or the tool errors. Parented to `parent` (the run) when given, else to the active span at the call.
 */
export class ToolSpans {
  private open = new Map<string, { span: Span; denied?: string }>();

  constructor(private o: { captureContent: boolean; parent?: Context }) {}

  start(call: { id: string; name: string; args: unknown }): void {
    guarded(() => {
      const attributes: Attributes = {
        "gen_ai.operation.name": "execute_tool",
        "gen_ai.tool.name": call.name,
        "gen_ai.tool.call.id": call.id,
        "gen_ai.tool.type": "function",
        ...scopeAttrs(this.o.parent),
      };
      if (this.o.captureContent) attributes["gen_ai.tool.call.arguments"] = recorded(JSON.stringify(call.args ?? null));
      const span = tracer.startSpan(`execute_tool ${call.name}`, { kind: SpanKind.INTERNAL, attributes }, this.o.parent ?? context.active());
      this.open.set(call.id, { span });
    }, undefined);
  }

  /** The tool guard refused the call; its end event follows. */
  denied(id: string, reason: string): void {
    const t = this.open.get(id);
    if (t) t.denied = reason;
  }

  /**
   * `args`: the arguments that ran, when the tool changed the model's (the MCP tool guard's defaults).
   * `attributes`: metadata the tool reported (no content), e.g. `neotags.sandbox.queue_ms`.
   */
  end(call: { id: string; isError: boolean; output: string; args?: unknown; attributes?: Attributes }): void {
    const t = this.open.get(call.id);
    if (!t) return;
    this.open.delete(call.id);
    guarded(() => {
      try {
        if (call.attributes) t.span.setAttributes(call.attributes);
        if (this.o.captureContent) {
          if (call.args !== undefined) t.span.setAttribute("gen_ai.tool.call.arguments", recorded(JSON.stringify(call.args)));
          t.span.setAttribute("gen_ai.tool.call.result", recorded(call.output));
        }
        if (t.denied !== undefined) fail(t.span, t.denied, "tool_denied");
        // The error text is tool output: content, recorded only when content is.
        // Redacted before it is cut: a cut through a secret (a PEM block) would no longer match its pattern.
        else if (call.isError) fail(t.span, (this.o.captureContent && recorded(call.output).slice(0, 500)) || "tool failed", "tool_error");
      } finally {
        t.span.end();
      }
    }, undefined);
  }

  /** Close calls that never ended (the run was aborted mid-call), so they are exported rather than leaked. */
  closeAll(reason: string): void {
    for (const [id, t] of this.open) {
      this.open.delete(id);
      guarded(() => {
        fail(t.span, reason, "aborted");
        t.span.end();
      }, undefined);
    }
  }
}

/**
 * The root span of one period of a routine, `routine <name>`: its own trace (never the `fire` request's), the parent
 * of its sandbox steps (`routine.step <step>`) and of its runs' `invoke_agent job`. A takeover starts a new one.
 */
export function startRoutineSpan(r: { name: string; period: string; kind: string; dryRun: boolean; holder: string }): Span {
  return guarded(
    () =>
      tracer.startSpan(
        `routine ${r.name}`,
        {
          attributes: {
            ...agentAttrs("job"),
            "neotags.routine.name": r.name,
            "neotags.routine.period": r.period,
            "neotags.routine.kind": r.kind,
            "neotags.routine.dry_run": r.dryRun,
            "neotags.routine.holder": r.holder,
          },
        },
        ROOT_CONTEXT,
      ),
    NOOP_SPAN,
  );
}

/** W3C traceparent of a span, for runJob: its run hangs under it when sampled, links to it when not. */
export function traceparentOf(span: Span): string | undefined {
  const sc = span.spanContext();
  if (!isSpanContextValid(sc)) return undefined;
  return `00-${sc.traceId}-${sc.spanId}-${(sc.traceFlags & TraceFlags.SAMPLED) === TraceFlags.SAMPLED ? "01" : "00"}`;
}

/** `state`: delivered, failed, interrupted (shutdown; another Pod goes on), superseded (the lease was lost). */
export function endRoutineSpan(span: Span, o: { state: string; degraded: boolean; reason?: string }): void {
  guarded(() => {
    try {
      span.setAttributes({ "neotags.routine.state": o.state, "neotags.routine.degraded": o.degraded, ...(o.reason && { "neotags.routine.reason": recorded(o.reason) }) });
      if (o.state === "failed") fail(span, o.reason ?? "period failed", "error");
    } finally {
      span.end();
    }
  }, undefined);
}

export interface RoutineStepOutcome {
  ok: boolean;
  attempts: number;
  durationMs: number;
  exitCode?: number;
  stdoutBytes?: number;
  truncated?: boolean;
  reason?: string;
}

/** One sandbox step of a period, `routine.step <step>`, a child of the period's root span. */
export function startRoutineStepSpan(parent: Span, r: { name: string; period: string; step: string; pack: string }): Span {
  return guarded(
    () =>
      tracer.startSpan(
        `routine.step ${r.step}`,
        { attributes: { ...agentAttrs("job"), "neotags.routine.name": r.name, "neotags.routine.period": r.period, "neotags.routine.step": r.step, "neotags.routine.step.pack": r.pack } },
        trace.setSpan(ROOT_CONTEXT, parent),
      ),
    NOOP_SPAN,
  );
}

export function endRoutineStepSpan(span: Span, o: RoutineStepOutcome): void {
  guarded(() => {
    try {
      span.setAttributes({
        "neotags.routine.step.attempts": o.attempts,
        "neotags.routine.step.duration_ms": o.durationMs,
        ...(o.exitCode !== undefined && { "neotags.sandbox.exit_code": o.exitCode }),
        ...(o.stdoutBytes !== undefined && { "neotags.sandbox.stdout_bytes": o.stdoutBytes }),
        ...(o.truncated !== undefined && { "neotags.sandbox.truncated": o.truncated }),
      });
      if (!o.ok) fail(span, o.reason ?? "step failed", "step_failed");
    } finally {
      span.end();
    }
  }, undefined);
}

/** One delivery target of a period, `deliver <sink>` (slack, confluence), a child of the period's root span. */
export function startDeliverySpan(parent: Span, r: { name: string; period: string; sink: string; target: string; dryRun: boolean }): Span {
  return guarded(
    () =>
      tracer.startSpan(
        `deliver ${r.sink}`,
        {
          attributes: {
            ...agentAttrs("job"),
            "neotags.routine.name": r.name,
            "neotags.routine.period": r.period,
            "neotags.delivery.sink": r.sink,
            "neotags.delivery.target": r.target,
            "neotags.routine.dry_run": r.dryRun,
          },
        },
        trace.setSpan(ROOT_CONTEXT, parent),
      ),
    NOOP_SPAN,
  );
}

/** `steps`: the steps this attempt did (message, file:<name>, folder, page, attachment:<name>); `step`: where it failed. */
export function endDeliverySpan(span: Span, o: { ok: boolean; steps: string[]; durationMs: number; step?: string; link?: string; reason?: string }): void {
  guarded(() => {
    try {
      span.setAttributes({
        "neotags.delivery.outcome": o.ok ? "ok" : "failed",
        "neotags.delivery.steps": o.steps,
        "neotags.delivery.duration_ms": o.durationMs,
        ...(o.step && { "neotags.delivery.failed_step": o.step }),
        ...(o.link && { "neotags.delivery.link": o.link }),
      });
      if (!o.ok) fail(span, o.reason ?? "delivery failed", "delivery_failed");
    } finally {
      span.end();
    }
  }, undefined);
}

export interface AdmissionSpan {
  traceparent?: string;
  org: string;
  alertId: string;
  alertName: string;
  priority: number | null;
  groups: number;
  mode: string;
  deadlineMs: number;
  /** The time left for the decision: min(deadline, maxDeadlineMs) - marginMs. */
  budgetMs: number;
}

/** The root span of one admission request, `invoke_agent admission`, on the caller's trace when it sent a `traceparent`. */
export function startAdmissionSpan(a: AdmissionSpan): Span {
  return guarded(() => {
    const caller = callerContext(a.traceparent);
    return tracer.startSpan(
      "invoke_agent admission",
      {
        ...(caller.link && { links: [{ context: caller.link }] }),
        attributes: {
          "gen_ai.operation.name": "invoke_agent",
          ...agentAttrs("admission"),
          "neotags.admission.org": a.org,
          "neotags.admission.alert_id": a.alertId,
          "neotags.admission.alert_name": a.alertName,
          ...(a.priority !== null && { "neotags.admission.priority": a.priority }),
          "neotags.admission.groups": a.groups,
          "neotags.admission.mode": a.mode,
          "neotags.admission.deadline_ms": a.deadlineMs,
          "neotags.admission.budget_ms": a.budgetMs,
        },
      },
      caller.parent ?? ROOT_CONTEXT,
    );
  }, NOOP_SPAN);
}

/** One group's decision, as the span event `admission.result`. */
export function admissionResultEvent(span: Span, attributes: Attributes): void {
  guarded(() => span.addEvent("admission.result", attributes), undefined);
}

/** What a group's decision rested on, as the span event `admission.evidence` on the active span: counts and reason codes only. */
export function admissionEvidenceEvent(attributes: Attributes): void {
  guarded(() => trace.getActiveSpan()?.addEvent("admission.evidence", attributes), undefined);
}

export function endAdmissionSpan(span: Span, o: { verdicts: string; source: string; shed?: string }): void {
  guarded(() => {
    try {
      span.setAttributes({ "neotags.admission.verdicts": o.verdicts, "neotags.admission.source": o.source, ...(o.shed && { "neotags.admission.shed": o.shed }) });
    } finally {
      span.end();
    }
  }, undefined);
}

export interface TriageSpan {
  /** The run record's key (`triage/<day>/<id>-<hash>`) and the firing it is the triage of. */
  record: string;
  firing: string;
  sessionId: string;
  alert: { name: string; id: string; org: string; status: string; priority: number | null; identity: string; baseUrl: string };
  /** A person asked for it (`@bot triage`). */
  requested: boolean;
  channel: string;
}

const triageAttrs = (t: Pick<TriageSpan, "record" | "sessionId">): Attributes => ({
  ...agentAttrs("triage"),
  "gen_ai.conversation.id": t.sessionId,
  "session.id": t.sessionId,
  "neotags.triage.record": t.record,
});

/**
 * The root span of one alert triage, `triage`: its own trace, the parent of its runs' `invoke_agent triage` (first
 * look, then full, told apart by `neotags.run.phase`) and of its ratings' `triage.rate`, so one trace holds all an
 * eval needs of a triage: the alert, both runs' thinking and tool calls, the verdict and how people rated it.
 */
export function startTriageSpan(t: TriageSpan): Span {
  return guarded(
    () =>
      tracer.startSpan(
        "triage",
        {
          attributes: {
            ...triageAttrs(t),
            "neotags.triage.firing": t.firing,
            "neotags.triage.identity": t.alert.identity,
            "neotags.triage.requested": t.requested,
            "neotags.alert.name": t.alert.name,
            ...(t.alert.id && { "neotags.alert.id": t.alert.id }),
            "neotags.alert.org": t.alert.org,
            "neotags.alert.status": t.alert.status,
            ...(t.alert.priority !== null && { "neotags.alert.priority": t.alert.priority }),
            "neotags.o2.base_url": t.alert.baseUrl,
            "neotags.slack.channel": t.channel,
          },
        },
        ROOT_CONTEXT,
      ),
    NOOP_SPAN,
  );
}

/** A step of the triage the reply shows (`reply.pending`, `reply.first_look`, `reply.final`), as a span event. */
export function triageEvent(span: Span, name: string, attributes: Attributes = {}): void {
  guarded(() => span.addEvent(name, attributes), undefined);
}

export interface TriageSpanOutcome {
  /** triaged (the full run's answer), first_look_only, failed (neither run answered). */
  outcome: "triaged" | "first_look_only" | "failed";
  /** Each run's state, by phase (first_look, full); a phase that never started is absent. */
  phases: Record<string, string>;
  threads: number;
  /** The O2 group keys the triage covers: its own firing's, then a burst's other firings' (triage.burst). */
  groupKeys?: string[];
  result?: { verdict: string; confidence: string; urgency: string; revision?: string };
  reason?: string;
  /** The triage itself threw (Slack, the triage state): an error span whatever the runs answered. */
  error?: string;
  /** The context both runs got and the answer shown, as JSON; recorded only with captureContent. */
  input: string;
  answer?: string;
  captureContent: boolean;
}

export function endTriageSpan(span: Span, o: TriageSpanOutcome): void {
  guarded(() => {
    try {
      span.setAttributes({
        "neotags.triage.outcome": o.outcome,
        "neotags.triage.threads": o.threads,
        // The count is the whole burst; the keys, the first 100 of it, so a storm can't grow one attribute unbounded.
        ...(o.groupKeys && { "neotags.triage.groups": o.groupKeys.length, "neotags.triage.group_keys": o.groupKeys.slice(0, 100) }),
        ...Object.fromEntries(Object.entries(o.phases).map(([phase, state]) => [`neotags.triage.${phase}.state`, state])),
        ...(o.result && {
          "neotags.triage.verdict": o.result.verdict,
          "neotags.triage.confidence": o.result.confidence,
          "neotags.triage.urgency": o.result.urgency,
          ...(o.result.revision && { "neotags.triage.revision": o.result.revision }),
        }),
      });
      if (o.captureContent) {
        span.setAttribute("gen_ai.input.messages", messagesAttr([{ role: "user", content: recorded(o.input) }]));
        if (o.answer) span.setAttribute("gen_ai.output.messages", messagesAttr([{ role: "assistant", content: recorded(o.answer) }]));
      }
      if (o.error) fail(span, o.error, "error");
      else if (o.outcome === "failed") fail(span, o.reason ?? "triage failed", "triage_failed");
    } finally {
      span.end();
    }
  }, undefined);
}

/**
 * A rating click, `triage.rate`: a child of the triage's root span when the button carries its `traceparent` (an
 * unsampled one becomes a link), else a root of its own; the record key ties it to the triage either way.
 */
export function recordTriageRating(r: { record: string; sessionId: string; rating: string; user: string; channel: string; traceparent?: string }): void {
  guarded(() => {
    const caller = callerContext(r.traceparent);
    tracer
      .startSpan(
        "triage.rate",
        {
          ...(caller.link && { links: [{ context: caller.link }] }),
          attributes: { ...triageAttrs(r), "neotags.triage.rating": r.rating, "user.id": r.user, "neotags.slack.channel": r.channel },
        },
        caller.parent ?? ROOT_CONTEXT,
      )
      .end();
  }, undefined);
}
