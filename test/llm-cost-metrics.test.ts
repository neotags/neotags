import { createServer, type IncomingMessage, type Server } from "node:http";
import type { AddressInfo } from "node:net";
import { InMemorySpanExporter } from "@opentelemetry/sdk-trace";
import { calculateCost, type AssistantMessage, type Usage } from "@earendil-works/pi-ai";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { loadConfig } from "../src/config/index.js";
import { createMetrics } from "../src/entries/metrics.js";
import { PiLlmClient } from "../src/llm/client.js";
import { createLlmModels } from "../src/llm/models.js";
import { PiAgentRunner } from "../src/runs/pi-runner.js";
import type { RunContext } from "../src/runs/types.js";
import { SkillPackIndex } from "../src/skillpacks/index.js";
import { startTelemetry } from "../src/telemetry/index.js";

// The global tracer provider can be set once per process; vitest runs each test file in its own.
const exporter = new InMemorySpanExporter();
const telemetry = startTelemetry({ exporter })!;

const base = { SLACK_BOT_TOKEN: "x", SLACK_SIGNING_SECRET: "y", NEOTAGS_CONFIG: "f", LLM_CLAUDE_API_KEY: "sk-test" };
const yaml = `llm:
  baseUrl: https://llm.example.com/v1
  gateways:
    claude:
      baseUrl: https://claude-gw.example.com/v1
      apiKeyEnv: LLM_CLAUDE_API_KEY
  models:
    flash: { id: flash-model }
    sonnet:
      id: claude-sonnet
      gateway: claude
      cost: { input: 2, output: 10, cacheRead: 0.1, cacheWrite: 0 }
  chains:
    agent: [{ model: flash }]
    job: [{ model: flash }]
    gate: [{ model: flash }]
    summary: [{ model: sonnet }]
`;
const cfg = loadConfig(base, () => yaml);
const llmModels = createLlmModels(cfg);

const usage = (over: Partial<Usage>): Usage => ({
  input: 0,
  output: 0,
  cacheRead: 0,
  cacheWrite: 0,
  totalTokens: 0,
  cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
  ...over,
});

/** Complete replies through pi-ai's own cost calculation, like a real gateway call. */
function replyCostingStep(usageFor: Usage) {
  return vi.fn(async (_context: unknown, _opts: unknown, step?: { model: Parameters<typeof calculateCost>[0] }) => {
    const cost = calculateCost(step!.model, usageFor);
    return {
      role: "assistant",
      content: [{ type: "text", text: "ok" }],
      stopReason: "stop",
      usage: { ...usageFor, cost },
    } as AssistantMessage;
  });
}

const metricValue = (page: string, series: string): number | undefined => {
  const line = page.split("\n").find((l) => l.startsWith(`${series} `));
  return line === undefined ? undefined : Number(line.slice(series.length + 1));
};

const metricsPage = () => createMetrics({ runs: { stats: () => ({ running: 0, queued: 0 }) }, capacity: 0, draining: () => false })();

describe("LLM gateway and cost telemetry", () => {
  let server: Server | undefined;
  beforeEach(async () => {
    await telemetry.flush();
    exporter.reset();
  });
  afterEach(() => {
    exporter.reset();
    server?.close();
    server = undefined;
  });

  it("records the gateway and computed cost on the chat span and in /metrics", async () => {
    const u = usage({ input: 1000, output: 500, cacheRead: 100, cacheWrite: 50, totalTokens: 1650 });
    const complete = replyCostingStep(u);
    const llm = new PiLlmClient({ complete: complete as never, timeoutMs: 1000, maxRetries: 0, policy: llmModels.policy });

    await llm.chat([{ role: "user", content: "hi" }]);

    await telemetry.flush();
    const [span] = exporter.getFinishedSpans().filter((s) => s.name === "chat claude-sonnet");
    expect(span!.attributes["neotags.llm.gateway"]).toBe("claude");
    expect(span!.attributes["neotags.llm.cost_usd"]).toBeCloseTo(0.00701);

    const page = metricsPage();
    const labels = 'model="claude-sonnet",gateway="claude"';
    expect(metricValue(page, `neotags_llm_tokens_total{${labels},kind="input"}`)).toBe(1000);
    expect(metricValue(page, `neotags_llm_tokens_total{${labels},kind="output"}`)).toBe(500);
    expect(metricValue(page, `neotags_llm_tokens_total{${labels},kind="cache_read"}`)).toBe(100);
    expect(metricValue(page, `neotags_llm_tokens_total{${labels},kind="cache_write"}`)).toBe(50);
    expect(metricValue(page, `neotags_llm_cost_usd_total{${labels}}`)).toBeCloseTo(0.00701);
  });

  it("counts tokens for an unpriced model without recording a cost attribute or series", async () => {
    const u = usage({ input: 40, output: 4, totalTokens: 44 });
    const complete = replyCostingStep(u);
    const llm = new PiLlmClient({ complete: complete as never, timeoutMs: 1000, maxRetries: 0, policy: llmModels.policy, chain: "gate" });

    await llm.chat([{ role: "user", content: "hi" }]);

    await telemetry.flush();
    const [span] = exporter.getFinishedSpans().filter((s) => s.name === "chat flash-model");
    expect(span!.attributes["neotags.llm.gateway"]).toBe("default");
    expect(span!.attributes["neotags.llm.cost_usd"]).toBeUndefined();

    const page = metricsPage();
    const labels = 'model="flash-model",gateway="default"';
    expect(metricValue(page, `neotags_llm_tokens_total{${labels},kind="input"}`)).toBe(40);
    expect(metricValue(page, `neotags_llm_tokens_total{${labels},kind="output"}`)).toBe(4);
    expect(metricValue(page, `neotags_llm_tokens_total{${labels},kind="cache_read"}`)).toBe(0);
    expect(metricValue(page, `neotags_llm_tokens_total{${labels},kind="cache_write"}`)).toBe(0);
    expect(metricValue(page, `neotags_llm_cost_usd_total{${labels}}`)).toBeUndefined();
  });

  it("records a runner agent turn's model, gateway, tokens and cost on spans and /metrics", async () => {
    server = createServer((req: IncomingMessage, res) => {
      req.resume();
      req.on("end", () => {
        const chunks = [
          { id: "c1", object: "chat.completion.chunk", model: "agent-gw-model", choices: [{ index: 0, delta: { role: "assistant", content: "ok" }, finish_reason: null }] },
          { id: "c1", object: "chat.completion.chunk", model: "agent-gw-model", choices: [{ index: 0, delta: {}, finish_reason: "stop" }], usage: { prompt_tokens: 100, completion_tokens: 20 } },
        ];
        res.writeHead(200, { "content-type": "text/event-stream" }).end(chunks.map((c) => `data: ${JSON.stringify(c)}\n\n`).join("") + "data: [DONE]\n\n");
      });
    });
    await new Promise<void>((r) => server!.listen(0, "127.0.0.1", r));
    const gatewayUrl = `http://127.0.0.1:${(server.address() as AddressInfo).port}/v1`;
    const agentCfg = loadConfig(base, () => `llm:
  baseUrl: https://llm.example.com/v1
  gateways:
    claude:
      baseUrl: ${gatewayUrl}
      apiKeyEnv: LLM_CLAUDE_API_KEY
  models:
    agent-gw: { id: agent-gw-model, gateway: claude, cost: { input: 2, output: 10 } }
  chains:
    agent: [{ model: agent-gw }]
    job: [{ model: agent-gw }]
    gate: [{ model: agent-gw }]
    summary: [{ model: agent-gw }]
`);
    const runner = new PiAgentRunner({
      llmModels: createLlmModels(agentCfg),
      index: new SkillPackIndex(),
      botName: "moose",
      entries: {},
      jobOnly: [],
      firstTokenTimeoutMs: 1000,
      maxRetries: 0,
      charsPerToken: 4,
      sleep: async () => {},
    });
    const ctx: RunContext = {
      runId: "r1",
      signal: new AbortController().signal,
      budget: { maxSteps: 3, softDeadline: Number.MAX_SAFE_INTEGER, maxInputTokens: 100_000 },
      observer: {},
    };
    const out = await runner.run({ source: "o2", sessionId: "s1", question: "hi" }, ctx);
    expect(out.state).toBe("done");

    await telemetry.flush();
    const [span] = exporter.getFinishedSpans().filter((s) => s.name === "chat agent-gw-model");
    expect(span!.attributes["gen_ai.request.model"]).toBe("agent-gw-model");
    expect(span!.attributes["neotags.llm.gateway"]).toBe("claude");
    expect(span!.attributes["neotags.llm.cost_usd"]).toBeCloseTo((100 * 2 + 20 * 10) / 1e6);

    const page = metricsPage();
    const labels = 'model="agent-gw-model",gateway="claude"';
    expect(metricValue(page, `neotags_llm_tokens_total{${labels},kind="input"}`)).toBe(100);
    expect(metricValue(page, `neotags_llm_tokens_total{${labels},kind="output"}`)).toBe(20);
    expect(metricValue(page, `neotags_llm_cost_usd_total{${labels}}`)).toBeCloseTo((100 * 2 + 20 * 10) / 1e6);
  });
});
