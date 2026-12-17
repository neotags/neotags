import { createServer, type IncomingMessage, type Server } from "node:http";
import type { AddressInfo } from "node:net";
import { InMemorySpanExporter } from "@opentelemetry/sdk-trace";
import { afterEach, describe, expect, it } from "vitest";
import { loadConfig } from "../src/config/index.js";
import { createMetrics } from "../src/entries/metrics.js";
import { createLlm } from "../src/llm/client.js";
import { RunManager } from "../src/runs/manager.js";
import type { AgentRunner, RunInput, RunOutcome } from "../src/runs/types.js";
import { startTelemetry } from "../src/telemetry/index.js";

// The global tracer provider can be set once per process; vitest runs each test file in its own.
const exporter = new InMemorySpanExporter();
const telemetry = startTelemetry({ exporter })!;

const base = { SLACK_BOT_TOKEN: "x", SLACK_SIGNING_SECRET: "y", LLM_API_KEY: "sk-test" };

/** Exactly the usage LiteLLM/Claude reports (prompt_tokens includes cache reads and writes). */
const CALL_1_USAGE = {
  completion_tokens: 219,
  prompt_tokens: 6818,
  prompt_tokens_details: { cached_tokens: 0, text_tokens: 3, cache_write_tokens: 6815, cache_creation_tokens: 6815 },
  cache_creation_input_tokens: 6815,
  cache_read_input_tokens: 0,
};
const CALL_2_USAGE = {
  completion_tokens: 194,
  prompt_tokens: 6818,
  prompt_tokens_details: { cached_tokens: 6815, text_tokens: 3, cache_write_tokens: 0, cache_creation_tokens: 0 },
  cache_creation_input_tokens: 0,
  cache_read_input_tokens: 6815,
};

const metricValue = (page: string, series: string): number | undefined => {
  const line = page.split("\n").find((l) => l.startsWith(`${series} `));
  return line === undefined ? undefined : Number(line.slice(series.length + 1));
};
const metricsPage = () => createMetrics({ runs: { stats: () => ({ running: 0, queued: 0 }) }, capacity: 0, draining: () => false })();

describe("LiteLLM/Claude cache usage", () => {
  let server: Server | undefined;
  afterEach(() => void server?.close());

  async function fakeGateway(usages: unknown[]) {
    server = createServer((req: IncomingMessage, res) => {
      req.resume();
      req.on("end", () => {
        const usage = usages.shift() ?? {};
        const sse =
          [
            { id: "c1", object: "chat.completion.chunk", model: "claude-sonnet", choices: [{ index: 0, delta: { role: "assistant", content: "ok" }, finish_reason: null }] },
            { id: "c1", object: "chat.completion.chunk", model: "claude-sonnet", choices: [{ index: 0, delta: {}, finish_reason: "stop" }], usage },
          ]
            .map((c) => `data: ${JSON.stringify(c)}\n\n`)
            .join("") + "data: [DONE]\n\n";
        res.writeHead(200, { "content-type": "text/event-stream" }).end(sse);
      });
    });
    await new Promise<void>((resolve) => server!.listen(0, "127.0.0.1", () => resolve()));
    return `http://127.0.0.1:${(server.address() as AddressInfo).port}/v1`;
  }

  it("splits prompt tokens into uncached, cache-read and cache-write and prices each at its own rate", async () => {
    const baseUrl = await fakeGateway([CALL_1_USAGE, CALL_2_USAGE]);
    const cfg = loadConfig({ ...base, NEOTAGS_CONFIG: "f" }, () => `llm:
  baseUrl: ${baseUrl}
  models:
    sonnet:
      id: claude-sonnet
      cost: { input: 1, output: 5, cacheRead: 0.1, cacheWrite: 1.25 }
  chains:
    agent: [{ model: sonnet }]
    job: [{ model: sonnet }]
    gate: [{ model: sonnet }]
    summary: [{ model: sonnet }]
`);
    const llm = createLlm(cfg);

    const first = await llm.chat([{ role: "user", content: "first" }]);
    const second = await llm.chat([{ role: "user", content: "second" }]);
    expect(first.usage).toEqual({ promptTokens: 3, completionTokens: 219 });
    expect(second.usage).toEqual({ promptTokens: 3, completionTokens: 194 });

    await telemetry.flush();
    const spans = exporter.getFinishedSpans().filter((s) => s.name === "chat claude-sonnet");
    expect(spans).toHaveLength(2);
    // Call 1: (3*1 + 219*5 + 6815*1.25) / 1e6. Call 2: (3*1 + 194*5 + 6815*0.1) / 1e6.
    expect(spans[0]!.attributes["neotags.llm.cost_usd"]).toBeCloseTo(0.00961675, 12);
    expect(spans[1]!.attributes["neotags.llm.cost_usd"]).toBeCloseTo(0.0016545, 12);

    const page = metricsPage();
    const labels = 'model="claude-sonnet",gateway="default"';
    expect(metricValue(page, `neotags_llm_tokens_total{${labels},kind="input"}`)).toBe(6);
    expect(metricValue(page, `neotags_llm_tokens_total{${labels},kind="output"}`)).toBe(413);
    expect(metricValue(page, `neotags_llm_tokens_total{${labels},kind="cache_read"}`)).toBe(6815);
    expect(metricValue(page, `neotags_llm_tokens_total{${labels},kind="cache_write"}`)).toBe(6815);
    expect(metricValue(page, `neotags_llm_cost_usd_total{${labels}}`)).toBeCloseTo(0.01127125, 12);
  });

  it("logs cache read and write totals next to the uncached inputTokens of a run", async () => {
    const runner: AgentRunner = {
      run: async (): Promise<RunOutcome> => ({
        state: "done",
        answer: "ok",
        steps: 2,
        toolCalls: 1,
        usage: { inputTokens: 6, outputTokens: 413, cacheReadTokens: 6815, cacheWriteTokens: 6815 },
      }),
    };
    const info: { obj: Record<string, unknown>; msg: string }[] = [];
    const manager = new RunManager({
      runner,
      concurrency: 1,
      perUserPerHour: 100,
      maxSteps: 30,
      maxInputTokens: 100_000,
      wallClockSec: { o2: 600, slack: 360, job: 600, triage: 600 },
      finalReserveSec: 90,
      log: {
        info: (obj: Record<string, unknown>, msg?: string) => {
          info.push({ obj, msg: msg ?? "" });
        },
        warn: () => {},
        error: () => {},
      } as never,
    });
    const input: RunInput = { source: "o2", sessionId: "s1", question: "why?" };
    const submitted = manager.submit(input);
    if (!submitted.ok) throw new Error("submit failed");
    await submitted.run.result;

    const line = info.find((l) => l.msg === "agent run finished")!.obj;
    expect(line).toMatchObject({ inputTokens: 6, outputTokens: 413, cacheReadTokens: 6815, cacheWriteTokens: 6815 });
  });
});
