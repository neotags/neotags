import { Agent, type AgentMessage, type AgentTool, type StreamFn } from "@earendil-works/pi-agent-core";
import type { AssistantMessage } from "@earendil-works/pi-ai";
import { context as otelContext } from "@opentelemetry/api";
import type { Logger } from "pino";
import { agentChatRequest, executedArgs, resultData, thinkingLevel, toBeforeToolCall, toolOutput, traceToolCalls, type ToolGuard } from "../agent/index.js";
import { ModelUnavailableError, isRequestError } from "../llm/client.js";
import { isPriced, type LlmModels } from "../llm/models.js";
import type { Effort } from "../config/index.js";
import { answerLang } from "../lang.js";
import { endChatSpan, startChatSpan, ToolSpans } from "../telemetry/spans.js";
import { SkillPackIndex, skillPackTools, type SkillPack } from "../skillpacks/index.js";
import { compactToBudget } from "./budget.js";
import { MAX_INVALID_SUBMITS, SUBMIT_TOOL, submitOutputTool } from "./output.js";
import { finalPrompt, systemPrompt, userPrompt } from "./prompt.js";
import { resilientStream } from "./stream.js";
import { RunAbort, RunError, type AgentRunner, type RunContext, type RunInput, type RunOutcome, type RunSource } from "./types.js";

export interface PiRunnerOptions {
  llmModels: Pick<LlmModels, "models" | "policy">;
  index: SkillPackIndex;
  botName: string;
  /** Skill packs in the system prompt per entry (agent.entries). */
  entries: Partial<Record<RunSource, string[]>>;
  /**
   * Packs only routines use (`jobOnlyPacks`): hidden from every other entry's runs. Required, so that a runner built
   * without it cannot hand routine-only instructions to a question's run.
   */
  jobOnly: readonly string[];
  /**
   * More tools (MCP) next to read_skill / read_skill_ref; a function is read at the start of every run, with its
   * input and skill packs. What it registers with `onEnd` runs when the run ends, however it ends (run-scoped clients).
   */
  tools?:
    | AgentTool<any>[]
    | ((run: { packs: readonly string[]; input: RunInput; signal: AbortSignal; onEnd: (f: () => unknown) => void }) => AgentTool<any>[] | Promise<AgentTool<any>[]>);
  /** Data sources (MCP servers) that are down at the start of a run; the system prompt names them. */
  unavailable?: (input: RunInput) => string[];
  /** Checked after the built-in rule that only registered tools run. */
  guard?: ToolGuard;
  firstTokenTimeoutMs: number;
  /** A streamed request whose output stalls this long is aborted (llm.timeoutMs). */
  idleTimeoutMs?: number;
  maxRetries: number;
  extraBody?: Record<string, unknown>;
  temperature?: number;
  charsPerToken: number;
  /** Put prompts, replies and tool input/output on trace spans (telemetry.captureContent), redacted. */
  captureContent?: boolean;
  log?: Pick<Logger, "warn">;
  now?: () => number;
  /** Replaces llmModels.models.streamSimple (tests). */
  streamFn?: StreamFn;
  sleep?: (ms: number, signal?: AbortSignal) => Promise<void>;
}

const OBSERVED_OUTPUT_CHARS = 4000;

const cutNote = (question: string) => (answerLang(question) === "zh" ? "\n\n_（回答被中断，请重新提问）_" : "\n\n_(The answer was cut off; please ask again.)_");

const textOf = (m: AssistantMessage | undefined): string =>
  (m?.content ?? []).filter((c): c is Extract<typeof c, { type: "text" }> => c.type === "text").map((c) => c.text).join("").trim();

/** A structured run's result: the output, and as the answer (logs, spans) the same as JSON. */
const submitted = (value: unknown) => ({ answer: JSON.stringify(value), output: value });

/**
 * The packs of `index` a run may list and read. Step packs never: only the pipeline engine uses them, whatever a
 * run's `packs` say (startup checks that no routine names one; this does not rely on it).
 */
const packView = (index: SkillPackIndex, keep: (p: SkillPack) => boolean) =>
  new SkillPackIndex(new Map(index.list().filter((p) => !p.pipeline && keep(p)).map((p) => [p.name, p])));

const lastAssistant =(messages: AgentMessage[]): AssistantMessage | undefined =>
  [...messages].reverse().find((m): m is AssistantMessage => (m as { role?: string }).role === "assistant");

/**
 * AgentRunner on pi-agent-core. One run = one model from the agent chain (one breaker lease): investigation
 * turns at the chain's `effort` with tools, then, when tools were used and `finalEffort` differs, one more turn
 * without tools at `finalEffort` that writes the answer. A budget running out (steps, time, context) ends the
 * investigation the same way, and the run is reported as budget_exhausted.
 *
 * A run with an `outputSchema` answers through `submit_output` instead of text: the run ends at the first call that
 * validates. If the investigation ends without one, or a budget runs out, the last turn has `submit_output` as its
 * only tool. One invalid call gets its errors back to fix; a second, or no call at all, fails the run.
 * Job runs (routines) take their model from the `job` chain, every other run from `agent`.
 */
export class PiAgentRunner implements AgentRunner {
  /** What every non-job run sees; it depends only on startup config, so it is built once. */
  private readonly interactive: SkillPackIndex;

  constructor(private o: PiRunnerOptions) {
    const jobOnly = new Set(o.jobOnly);
    this.interactive = packView(o.index, (p) => !jobOnly.has(p.name));
  }

  async run(input: RunInput, ctx: RunContext): Promise<RunOutcome> {
    const { o } = this;
    const now = () => o.now?.() ?? Date.now();
    const chain = input.source === "job" ? "job" : "agent";
    // Images go only to a model that takes them; the entry has checked that one exists and said so when not.
    const images = input.images?.length && o.llmModels.policy.sees(chain) ? input.images : undefined;
    const picked = o.llmModels.policy.pick(chain, { vision: !!images });
    if (!picked) {
      const last = o.llmModels.policy.steps(chain).map((s) => s.breaker.lastError).find(Boolean);
      throw new RunError(new ModelUnavailableError(chain, last).message, "model_unavailable");
    }
    const { step, lease } = picked;
    const usage = {
      inputTokens: 0,
      outputTokens: 0,
      cacheReadTokens: 0,
      cacheWriteTokens: 0,
      stopReasons: {} as Record<string, number>,
      maxResponseOutputTokens: 0,
      maxOutputTokens: step.model.maxTokens,
    };
    // The picked model's resolved temperature (number sends it, null sends none); fall back to the runner's
    // global option only when a step carries no resolved value.
    const resolvedTemperature = step.temperature !== undefined ? step.temperature : o.temperature;
    const stats = { steps: 0, toolCalls: 0, usage, model: step.model.id, ...(step.effort && { effort: step.effort }) };

    const packs = input.packs ?? o.entries[input.source] ?? [];
    // A routine's packs bound what its run may read, not only what it may execute: its read_skill tools and system
    // prompt see those packs, plus reference-only packs (skillPacks.refs: reference files other packs cite, never
    // instructions or execution). Other entries see every loaded pack but step packs (the pipeline engine's, never a
    // model's) and the packs only routines use (a classify run's instructions would mislead a question's run).
    const index = input.source === "job" ? packView(o.index, (p) => packs.includes(p.name) || p.body === undefined) : this.interactive;
    // Registered here, run in the finally below. A tools function may connect (a run client listing its tools): if it
    // throws, what it registered is closed and the model lease released here.
    const onEnd: (() => unknown)[] = [];
    const cleanup = () => {
      for (const f of onEnd) {
        void Promise.resolve()
          .then(f)
          .catch((err: unknown) => o.log?.warn({ runId: ctx.runId, err }, "run cleanup failed"));
      }
    };
    let extra: AgentTool<any>[];
    try {
      extra = typeof o.tools === "function" ? await o.tools({ packs, input, signal: ctx.signal, onEnd: (f) => onEnd.push(f) }) : (o.tools ?? []);
    } catch (err) {
      cleanup();
      lease.release();
      throw err;
    }
    // Structured output: the first submit_output call that validates is the result.
    // Read through a function: it is set inside the agent loop, which control-flow narrowing does not see.
    let output: { value: unknown } | undefined;
    const accepted = (): { value: unknown } | undefined => output;
    let invalidSubmits = 0;
    const submit = input.outputSchema ? submitOutputTool(input.outputSchema, (value) => (output ??= { value })) : undefined;
    const shared = [...(submit ? [submit] : []), ...skillPackTools(index), ...extra];
    const taken = new Set(shared.map((t) => t.name));
    // A run's own tool never shadows a shared one: two tools with one name would leave the guard unable to tell them apart.
    const own = (input.tools ?? []).filter((t) => {
      if (!taken.has(t.name)) {
        taken.add(t.name);
        return true;
      }
      o.log?.warn({ runId: ctx.runId, tool: t.name }, "run tool dropped: the name is taken");
      return false;
    });
    const tools = [...shared, ...own];
    const names = new Set(tools.map((t) => t.name));
    const guard: ToolGuard = async (call) => {
      if (!names.has(call.name)) return { ok: false, reason: `unknown tool ${call.name}` };
      return o.guard ? o.guard({ ...call, packs }) : { ok: true };
    };
    const budget = ctx.budget;
    const fits = (messages: AgentMessage[]) => compactToBudget(messages, { maxTokens: budget.maxInputTokens, charsPerToken: o.charsPerToken }).fits;

    let phase: "investigate" | "final" = "investigate";
    let wrap: "steps" | "time" | "tokens" | undefined;
    let answered = false;
    let streamed = "";
    // Effort of the request being made; the stream wrapper adds that effort's effortBody.
    let effortNow: Effort | undefined = step.effort;

    const captureContent = o.captureContent ?? false;
    // The run's span (the RunManager's invoke_agent) is active here; tool spans hang off it, next to the chat spans.
    const toolSpans = new ToolSpans({ captureContent, parent: otelContext.active() });

    const initialLevel = thinkingLevel(step.effort);
    const agent = new Agent({
      initialState: {
        systemPrompt: systemPrompt({
          botName: o.botName,
          index,
          entryPacks: packs,
          unavailable: o.unavailable?.(input) ?? [],
          structured: !!submit,
        }),
        model: step.model,
        tools,
        ...(initialLevel && { thinkingLevel: initialLevel }),
      },
      streamFn: resilientStream(o.streamFn ?? o.llmModels.models.streamSimple.bind(o.llmModels.models), {
        firstTokenMs: o.firstTokenTimeoutMs,
        ...(o.idleTimeoutMs && { idleMs: o.idleTimeoutMs }),
        maxRetries: o.maxRetries,
        ...(o.extraBody && { extraBody: o.extraBody }),
        ...(step.effortBody && { effortBody: step.effortBody }),
        effort: () => effortNow,
        ...(typeof resolvedTemperature === "number" && { temperature: resolvedTemperature }),
        ...(o.sleep && { sleep: o.sleep }),
        onAttemptError: (error, attempt, retrying) => o.log?.warn({ runId: ctx.runId, model: step.model.id, attempt, retrying, error }, "agent llm request failed"),
        // One chat span per gateway request: retries and the tool-less final turn each get their own.
        onAttempt: (attempt, request, options) => {
          const span = startChatSpan({
            ...agentChatRequest(step.model, request, options, { captureContent, gateway: step.gateway, ...(effortNow && { effort: effortNow }), phase, attempt, ...(images && { images: images.length }) }),
            priced: isPriced(step.model),
          });
          return (msg) => endChatSpan(span, { msg, captureContent });
        },
      }),
      sessionId: input.sessionId,
      beforeToolCall: toBeforeToolCall(guard, (id, reason) => toolSpans.denied(id, reason)),
      ...(input.annotateTool && {
        afterToolCall: async ({ toolCall, args, result, isError }) => {
          const note = input.annotateTool!({ id: toolCall.id, name: toolCall.name, args: executedArgs(result) ?? args, isError });
          return note ? { content: [{ type: "text" as const, text: note }, ...result.content] } : undefined;
        },
      }),
      transformContext: async (messages) =>
        compactToBudget(messages, { maxTokens: budget.maxInputTokens, charsPerToken: o.charsPerToken }).messages,
      finishTurn: (turn) => {
        if (output || invalidSubmits >= MAX_INVALID_SUBMITS) return { action: "end" };
        // In the last turn a rejected submit_output still gets its retry; anything else ends the run.
        if (phase === "final") return submit && turn.toolResults.some((r) => r.toolName === SUBMIT_TOOL) ? undefined : { action: "end" };
        if (turn.toolResults.length === 0) return undefined;
        stats.steps++;
        if (stats.steps >= budget.maxSteps) wrap = "steps";
        else if (now() >= budget.softDeadline) wrap = "time";
        else if (!fits(turn.context.messages)) wrap = "tokens";
        return wrap ? { action: "end" } : undefined;
      },
    });

    traceToolCalls(agent, toolSpans);
    agent.subscribe((ev) => {
      switch (ev.type) {
        case "tool_execution_start":
          stats.toolCalls++;
          ctx.observer.toolStart?.({ id: ev.toolCallId, name: ev.toolName, args: ev.args });
          break;
        case "tool_execution_end": {
          // Rejected by pi's argument check or by the schema validator: either way an attempt.
          if (ev.toolName === SUBMIT_TOOL && ev.isError) invalidSubmits++;
          const output = toolOutput(ev.result);
          const args = executedArgs(ev.result);
          const data = resultData(ev.result);
          ctx.observer.toolEnd?.({
            ...(args !== undefined && { args }),
            ...(data !== undefined && { data }),
            id: ev.toolCallId,
            name: ev.toolName,
            isError: ev.isError,
            output: output.length > OBSERVED_OUTPUT_CHARS ? `${output.slice(0, OBSERVED_OUTPUT_CHARS)}…` : output,
            ...(ev.durationMs !== undefined && { durationMs: ev.durationMs }),
          });
          break;
        }
        case "message_update":
          // Only the final turn streams: an investigation turn's text is either commentary before tool calls or a
          // draft the final turn rewrites, and which one is only known once the turn ends.
          if (phase === "final" && !submit && ev.assistantMessageEvent.type === "text_delta") {
            streamed += ev.assistantMessageEvent.delta;
            ctx.observer.delta?.(ev.assistantMessageEvent.delta);
          }
          break;
        case "message_end": {
          const m = ev.message as AssistantMessage;
          if (m.role !== "assistant") break;
          const out = m.usage?.output ?? 0;
          usage.inputTokens += m.usage?.input ?? 0;
          usage.outputTokens += out;
          usage.cacheReadTokens += m.usage?.cacheRead ?? 0;
          usage.cacheWriteTokens += m.usage?.cacheWrite ?? 0;
          usage.maxResponseOutputTokens = Math.max(usage.maxResponseOutputTokens, out);
          usage.stopReasons[m.stopReason] = (usage.stopReasons[m.stopReason] ?? 0) + 1;
          if (m.stopReason !== "error" && m.stopReason !== "aborted") answered = true;
          break;
        }
      }
    });

    const onAbort = () => agent.abort();
    if (ctx.signal.aborted) onAbort();
    ctx.signal.addEventListener("abort", onAbort, { once: true });
    let outcome: "success" | "failure" | "neutral" = "neutral";
    let failure: string | undefined;
    try {
      if (ctx.signal.aborted) return this.stopped(ctx, stats, undefined);
      await agent.prompt(
        userPrompt(input, new Date(now())),
        images?.map((i) => ({ type: "image" as const, data: i.data, mimeType: i.mimeType })),
      );
      // An accepted submit_output is the result even when the run was aborted just after it.
      const early = accepted();
      if (early) {
        outcome = "success";
        return { state: "done", ...submitted(early.value), ...stats };
      }
      let last = lastAssistant(agent.state.messages);
      const ended = this.check(last, ctx);
      if (ended.kind === "aborted") return this.stopped(ctx, stats, undefined);
      if (ended.kind === "error") {
        ({ outcome, failure } = ended);
        throw new RunError(ended.message, "model_error", stats);
      }
      if (invalidSubmits >= MAX_INVALID_SUBMITS) {
        outcome = "success";
        throw new RunError(`${SUBMIT_TOOL} was rejected ${invalidSubmits} times`, "model_error", stats);
      }

      // A wrap-up interrupts a turn that was calling tools: its text is commentary, not a draft answer. A structured
      // run's text is never the answer.
      const draft = wrap || submit ? "" : textOf(last);
      const final = wrap ?? (submit ? "submit" : stats.toolCalls > 0 && step.finalEffort && step.finalEffort !== step.effort ? "final" : undefined);
      if (!final) {
        outcome = "success";
        if (!draft) throw new RunError("the model returned no answer", "model_error", stats);
        ctx.observer.delta?.(draft);
        return { state: "done", answer: draft, ...stats };
      }

      phase = "final";
      agent.state.tools = submit ? [submit] : [];
      effortNow = final === "final" ? step.finalEffort : (step.finalEffort ?? step.effort);
      const finalLevel = thinkingLevel(effortNow);
      if (finalLevel) agent.state.thinkingLevel = finalLevel;
      await agent.prompt(finalPrompt(final, !!submit));
      last = lastAssistant(agent.state.messages);
      const ended2 = this.check(last, ctx);
      if (submit) {
        const late = accepted();
        if (late) {
          outcome = "success";
          return { state: wrap ? "budget_exhausted" : "done", ...submitted(late.value), ...(wrap && { reason: `budget: ${wrap}` }), ...stats };
        }
        if (ended2.kind === "aborted") return this.stopped(ctx, stats, undefined);
        if (ended2.kind === "error") {
          ({ outcome, failure } = ended2);
          throw new RunError(ended2.message, "model_error", stats);
        }
        outcome = "success";
        const why = invalidSubmits >= MAX_INVALID_SUBMITS ? `${SUBMIT_TOOL} was rejected ${invalidSubmits} times` : `the model did not call ${SUBMIT_TOOL}`;
        throw new RunError(why, "model_error", stats);
      }
      if (ended2.kind !== "ok" && streamed) {
        // Part of the answer already reached the asker: finish it with a note rather than replace it, so the
        // deltas still add up to the answer.
        if (ended2.kind === "error") ({ outcome, failure } = ended2);
        const note = cutNote(input.question);
        ctx.observer.delta?.(note);
        throw new RunError(ended2.kind === "error" ? ended2.message : "aborted during the final answer", "model_error", { ...stats, answer: streamed + note });
      }
      if (ended2.kind === "aborted") return this.stopped(ctx, stats, draft);
      const answer = ended2.kind === "ok" ? textOf(last) : "";
      if (answer) {
        outcome = "success";
        return { state: wrap ? "budget_exhausted" : "done", answer, ...(wrap && { reason: `budget: ${wrap}` }), ...stats };
      }
      // The final turn failed or came back empty: the investigation's own answer is still an answer.
      if (draft) {
        if (ended2.kind === "error") ({ outcome, failure } = ended2);
        else outcome = "success";
        ctx.observer.delta?.(draft);
        return { state: "done", answer: draft, ...stats };
      }
      if (ended2.kind === "error") {
        ({ outcome, failure } = ended2);
        throw new RunError(ended2.message, "model_error", stats);
      }
      outcome = "success";
      throw new RunError("the model returned no answer", "model_error", stats);
    } finally {
      toolSpans.closeAll("the run stopped before the tool finished");
      ctx.signal.removeEventListener("abort", onAbort);
      cleanup();
      if (outcome === "failure") lease.failure(failure);
      else if (outcome === "success" || answered) lease.success();
      else lease.release();
    }
  }

  /** How the last request ended. Content rejections (context too long, filters) do not count against the model. */
  private check(
    last: AssistantMessage | undefined,
    ctx: RunContext,
  ): { kind: "ok" } | { kind: "aborted" } | { kind: "error"; message: string; outcome: "failure" | "neutral"; failure?: string } {
    if (ctx.signal.aborted || last?.stopReason === "aborted") return { kind: "aborted" };
    if (!last) return { kind: "error", message: "the model returned nothing", outcome: "failure", failure: "no response" };
    if (last.stopReason === "error") {
      const message = last.errorMessage ?? "LLM request failed";
      return isRequestError(message) ? { kind: "error", message, outcome: "neutral" } : { kind: "error", message, outcome: "failure", failure: message };
    }
    return { kind: "ok" };
  }

  /** Cancelled, shut down or out of time. Out of time with a draft still answers; otherwise the manager degrades. */
  private stopped(ctx: RunContext, stats: Omit<RunOutcome, "state" | "answer">, draft: string | undefined): RunOutcome {
    const why = ctx.signal.reason;
    if (why instanceof RunAbort && why.kind === "deadline") {
      if (draft) {
        ctx.observer.delta?.(draft);
        return { state: "budget_exhausted", answer: draft, reason: "budget: wall clock", ...stats };
      }
      throw new RunError(why.message, "error", stats);
    }
    return { state: "cancelled", answer: "", reason: why instanceof RunAbort ? why.message : "aborted", ...stats };
  }
}
