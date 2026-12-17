import { createServer, type Server } from "node:http";
import type { AddressInfo } from "node:net";
import { afterEach, describe, expect, it } from "vitest";
import { loadConfig } from "../src/config/index.js";
import { createLlmModels } from "../src/llm/models.js";
import { PiAgentRunner } from "../src/runs/pi-runner.js";
import type { RunContext, RunInput } from "../src/runs/types.js";
import { SkillPackIndex } from "../src/skillpacks/index.js";

const base = { SLACK_BOT_TOKEN: "x", SLACK_SIGNING_SECRET: "y" };

const index = new SkillPackIndex(
  new Map([
    [
      "o2-query-assistant",
      { name: "o2-query-assistant", description: "Write and run O2 SQL", body: "Always check StreamSchema first.", refs: new Map([["o2-sql.md", "SELECT ..."]]) },
    ],
  ]),
);

const input: RunInput = { source: "o2", sessionId: "s1", question: "why more errors?", context: { stream: "k8s_logs", sql: "SELECT * FROM k8s_logs" } };

type Chunk = Record<string, unknown>;
type AssistantMsg = { role?: string; content?: unknown; tool_calls?: { id?: string }[]; thinking_blocks?: unknown; [key: string]: unknown };

const chunk = (delta: Record<string, unknown>, finish?: string, usage?: { prompt_tokens: number; completion_tokens: number }): Chunk => ({
  id: "c",
  object: "chat.completion.chunk",
  model: "flash-model",
  choices: [{ index: 0, delta, finish_reason: finish ?? null }],
  ...(usage && { usage }),
});

/** First assistant turn: reasoning, a signed thinking block, and a read_skill tool call. */
const thinkingToolTurn = (o: { thinkingBlocks: boolean }) => {
  const reasoning = (text: string, blocks?: unknown[]) =>
    chunk({
      reasoning_content: text,
      ...(blocks ? { thinking_blocks: blocks } : {}),
    });
  return [
    chunk({ role: "assistant" }),
    reasoning("Let me ", o.thinkingBlocks ? [{ type: "thinking", thinking: "Let me ", index: 0 }] : undefined),
    reasoning("check.", o.thinkingBlocks ? [{ type: "thinking", thinking: "check.", index: 0 }] : undefined),
    ...(o.thinkingBlocks ? [chunk({ thinking_blocks: [{ type: "thinking", thinking: "", signature: "sig-1", index: 0 }] })] : []),
    chunk({ tool_calls: [{ index: 0, id: "call_1", type: "function", function: { name: "read_skill", arguments: '{"name":"o2-query-assistant"}' } }] }),
    chunk({}, "tool_calls", { prompt_tokens: 1, completion_tokens: 1 }),
  ];
};

const finalTurn = () => [chunk({ role: "assistant", content: "final answer" }), chunk({}, "stop", { prompt_tokens: 1, completion_tokens: 1 })];

describe("thinking_blocks round trip in agent runs", () => {
  let server: Server | undefined;
  afterEach(async () => {
    if (server) await new Promise<void>((r) => server!.close(() => r()));
    server = undefined;
  });

  async function gateway(turns: Chunk[][], opts: { maxRetries?: number; agentChain?: string } = {}) {
    const seen: Record<string, unknown>[] = [];
    server = createServer((req, res) => {
      let body = "";
      req.on("data", (d) => (body += d));
      req.on("end", () => {
        const b = JSON.parse(body) as Record<string, unknown>;
        seen.push(b);
        const chunks = turns[seen.length - 1] ?? turns[turns.length - 1] ?? [];
        res.writeHead(200, { "content-type": "text/event-stream" }).end(chunks.map((c) => `data: ${JSON.stringify(c)}\n\n`).join("") + "data: [DONE]\n\n");
      });
    });
    await new Promise<void>((r) => server!.listen(0, "127.0.0.1", r));
    const url = `http://127.0.0.1:${(server.address() as AddressInfo).port}/v1`;
    const cfg = loadConfig({ ...base, NEOTAGS_CONFIG: "f" }, () =>
      `llm:
  baseUrl: ${url}
  maxRetries: 0
  models:
    flash: { id: flash-model, reasoning: true }
  chains:
    agent: [${opts.agentChain ?? "{ model: flash }"}]
    job: [{ model: flash }]
    gate: [{ model: flash }]
    summary: [{ model: flash }]
`,
    );
    const runner = new PiAgentRunner({
      jobOnly: [],
      llmModels: createLlmModels(cfg),
      index,
      botName: "moose",
      entries: { o2: ["o2-query-assistant"] },
      firstTokenTimeoutMs: 2000,
      maxRetries: opts.maxRetries ?? 0,
      charsPerToken: 4,
      sleep: async () => {},
    });
    const ctx: RunContext = {
      runId: "r1",
      signal: new AbortController().signal,
      budget: { maxSteps: 30, softDeadline: Number.MAX_SAFE_INTEGER, maxInputTokens: 100_000 },
      observer: {},
    };
    return { runner, ctx, seen };
  }

  const assistantOf = (request: Record<string, unknown>) =>
    (request.messages as AssistantMsg[]).find((m) => m.role === "assistant" && m.tool_calls?.length);

  it("replays the streamed thinking blocks with the assistant message that made the tool call", async () => {
    const gw = await gateway([thinkingToolTurn({ thinkingBlocks: true }), finalTurn()]);
    const out = await gw.runner.run(input, gw.ctx);
    expect(out).toMatchObject({ state: "done", answer: "final answer" });

    expect(gw.seen).toHaveLength(2);
    const assistant = assistantOf(gw.seen[1]!);
    expect(assistant?.tool_calls?.map((c) => c.id)).toEqual(["call_1"]);
    expect(assistant?.thinking_blocks).toEqual([{ type: "thinking", thinking: "Let me check.", signature: "sig-1" }]);
  });

  it("sends no thinking_blocks when the response carried none", async () => {
    const gw = await gateway([thinkingToolTurn({ thinkingBlocks: false }), finalTurn()]);
    const out = await gw.runner.run(input, gw.ctx);
    expect(out).toMatchObject({ state: "done", answer: "final answer" });

    const assistant = assistantOf(gw.seen[1]!);
    expect(assistant?.tool_calls?.map((c) => c.id)).toEqual(["call_1"]);
    expect(assistant).toBeDefined();
    expect("thinking_blocks" in assistant!).toBe(false);
  });

  it("captures redacted blocks and mirrored provider_specific_fields blocks in order", async () => {
    const turn = [
      chunk({ role: "assistant", reasoning_content: "part " }),
      chunk({ provider_specific_fields: { thinking_blocks: [{ type: "thinking", thinking: "part ", index: 0 }] } }),
      chunk({ thinking_blocks: [{ type: "thinking", thinking: "two", index: 0 }] }),
      chunk({ thinking_blocks: [{ type: "thinking", thinking: "", signature: "sig-2", index: 0 }] }),
      chunk({ provider_specific_fields: { thinking_blocks: [{ type: "redacted_thinking", data: "opaque-1", index: 1 }] } }),
      chunk({ tool_calls: [{ index: 0, id: "call_1", type: "function", function: { name: "read_skill", arguments: '{"name":"o2-query-assistant"}' } }] }),
      chunk({}, "tool_calls", { prompt_tokens: 1, completion_tokens: 1 }),
    ];
    const gw = await gateway([turn, finalTurn()]);
    const out = await gw.runner.run(input, gw.ctx);
    expect(out).toMatchObject({ state: "done", answer: "final answer" });

    expect(assistantOf(gw.seen[1]!)?.thinking_blocks).toEqual([
      { type: "thinking", thinking: "part two", signature: "sig-2" },
      { type: "redacted_thinking", data: "opaque-1" },
    ]);
  });

  it("starts a new block for unindexed entries after a signature or on a type change", async () => {
    const turn = [
      chunk({ role: "assistant" }),
      chunk({ thinking_blocks: [{ type: "thinking", thinking: "first " }] }),
      chunk({ thinking_blocks: [{ type: "thinking", thinking: "half" }] }),
      chunk({ thinking_blocks: [{ type: "thinking", thinking: "", signature: "sig-a" }] }),
      chunk({ thinking_blocks: [{ type: "thinking", thinking: "second" }] }),
      chunk({ thinking_blocks: [{ type: "thinking", thinking: "", signature: "sig-b" }] }),
      chunk({ thinking_blocks: [{ type: "redacted_thinking", data: "opaque-1" }] }),
      chunk({ tool_calls: [{ index: 0, id: "call_1", type: "function", function: { name: "read_skill", arguments: '{"name":"o2-query-assistant"}' } }] }),
      chunk({}, "tool_calls", { prompt_tokens: 1, completion_tokens: 1 }),
    ];
    const gw = await gateway([turn, finalTurn()]);
    const out = await gw.runner.run(input, gw.ctx);
    expect(out).toMatchObject({ state: "done", answer: "final answer" });

    expect(assistantOf(gw.seen[1]!)?.thinking_blocks).toEqual([
      { type: "thinking", thinking: "first half", signature: "sig-a" },
      { type: "thinking", thinking: "second", signature: "sig-b" },
      { type: "redacted_thinking", data: "opaque-1" },
    ]);
  });

  it("discards thinking blocks captured from a failed attempt that was retried", async () => {
    const failed = [
      chunk({ role: "assistant" }),
      chunk({ thinking_blocks: [{ type: "thinking", thinking: "bad thought", signature: "bad-sig", index: 0 }] }, "502"),
    ];
    const gw = await gateway([failed, thinkingToolTurn({ thinkingBlocks: true }), finalTurn()], { maxRetries: 1 });
    const out = await gw.runner.run(input, gw.ctx);
    expect(out).toMatchObject({ state: "done", answer: "final answer" });

    expect(gw.seen).toHaveLength(3);
    expect((gw.seen[1]!.messages as AssistantMsg[]).filter((m) => m.role === "assistant")).toEqual([]);
    expect(JSON.stringify(gw.seen[1])).not.toContain("bad-sig");
    expect(assistantOf(gw.seen[2]!)?.thinking_blocks).toEqual([{ type: "thinking", thinking: "Let me check.", signature: "sig-1" }]);
  });

  it("replays the thinking blocks of a tool-less assistant turn with its text", async () => {
    const draft = [
      chunk({ role: "assistant", content: "draft answer" }),
      chunk({ thinking_blocks: [{ type: "thinking", thinking: "draft thought", signature: "sig-draft", index: 0 }] }),
      chunk({}, "stop", { prompt_tokens: 1, completion_tokens: 1 }),
    ];
    const gw = await gateway([thinkingToolTurn({ thinkingBlocks: true }), draft, finalTurn()], {
      agentChain: "{ model: flash, effort: high, finalEffort: low }",
    });
    const out = await gw.runner.run(input, gw.ctx);
    expect(out).toMatchObject({ state: "done", answer: "final answer" });

    expect(gw.seen).toHaveLength(3);
    const assistants = (gw.seen[2]!.messages as AssistantMsg[]).filter((m) => m.role === "assistant");
    expect(assistants.find((m) => m.tool_calls?.length)?.thinking_blocks).toEqual([{ type: "thinking", thinking: "Let me check.", signature: "sig-1" }]);
    expect(assistants.find((m) => m.content === "draft answer")?.thinking_blocks).toEqual([
      { type: "thinking", thinking: "draft thought", signature: "sig-draft" },
    ]);
  });
});
