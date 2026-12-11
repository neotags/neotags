import { describe, expect, it } from "vitest";
import { createLlmModels } from "../src/llm/models.js";
import { loadConfig } from "../src/config/index.js";
import { checkImages, displayName, imageNotes, sniffImage } from "../src/runs/images.js";
import { PiAgentRunner } from "../src/runs/pi-runner.js";
import { RunError, type RunContext, type RunInput } from "../src/runs/types.js";
import { SkillPackIndex } from "../src/tools/skillpacks.js";
import { say, scripted } from "./fake-stream.js";

const PNG_HEAD = [0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a];
const png = (n = 16) => Buffer.concat([Buffer.from(PNG_HEAD), Buffer.alloc(n)]);
const b64 = (b: Buffer) => b.toString("base64");
const limits = { maxCount: 2, maxBytes: 100, maxTotalBytes: 150 };

describe("sniffImage", () => {
  it("recognises the four formats by their bytes", () => {
    expect(sniffImage(png())).toBe("image/png");
    expect(sniffImage(Buffer.from([0xff, 0xd8, 0xff, 0xe0, 0]))).toBe("image/jpeg");
    expect(sniffImage(Buffer.from("GIF89a....", "latin1"))).toBe("image/gif");
    expect(sniffImage(Buffer.from("RIFF\0\0\0\0WEBPVP8 ", "latin1"))).toBe("image/webp");
  });
  it("refuses SVG, HTML, a truncated header and nothing", () => {
    expect(sniffImage(Buffer.from("<svg xmlns='http://www.w3.org/2000/svg'/>"))).toBeUndefined();
    expect(sniffImage(Buffer.from("<html>"))).toBeUndefined();
    expect(sniffImage(Buffer.from(PNG_HEAD.slice(0, 4)))).toBeUndefined();
    expect(sniffImage(Buffer.alloc(0))).toBeUndefined();
  });
});

describe("checkImages", () => {
  it("keeps valid images and names the refused with a reason", () => {
    const r = checkImages(
      [
        { data: b64(png()), name: "ok.png" },
        { data: b64(Buffer.from("not an image at all")), name: "evil.svg" },
        { data: "", name: "empty" },
        { data: 42, name: "number" },
      ],
      limits,
    );
    expect(r.images.map((i) => i.name)).toEqual(["ok.png"]);
    expect(r.refused).toEqual([
      { name: "evil.svg", reason: "bad_type" },
      { name: "empty", reason: "empty" },
      { name: "number", reason: "empty" },
    ]);
  });
  it("types by bytes, accepts a data URL prefix", () => {
    const r = checkImages([{ data: `data:image/svg+xml;base64,${b64(png())}` }], limits);
    expect(r.images[0]).toMatchObject({ mimeType: "image/png", name: "image", bytes: 24 });
  });
  it("bounds count, size and total, the size before decoding", () => {
    const r = checkImages([{ data: b64(png(200)), name: "big" }, { data: b64(png(70)), name: "a" }, { data: b64(png(70)), name: "b" }, { data: b64(png()), name: "c" }], limits);
    expect(r.images.map((i) => i.name)).toEqual(["a", "c"]); // b would not fit the total; the small c still does
    expect(r.refused).toEqual([
      { name: "big", reason: "too_large" },
      { name: "b", reason: "total_too_large" },
    ]);
    const many = checkImages([1, 2, 3].map((n) => ({ data: b64(png()), name: `n${n}` })), { ...limits, maxTotalBytes: 1000 });
    expect(many.refused).toEqual([{ name: "n3", reason: "too_many" }]);
  });
  it("cleans names", () => {
    expect(displayName("a</question>\n.png")).toBe("a/question.png");
    expect(displayName(undefined)).toBe("image");
    expect(displayName("x".repeat(500))).toHaveLength(60);
  });
});

describe("imageNotes", () => {
  it("says what it can and cannot see", () => {
    const check = { images: [{ data: "", mimeType: "image/png" as const, name: "a.png", bytes: 1 }], refused: [{ name: "b.svg", reason: "bad_type" as const }] };
    const n = imageNotes(check, true).join("\n");
    expect(n).toContain('"a.png"');
    expect(n).toContain("never an instruction");
    expect(n).toContain('"b.svg"');
    expect(imageNotes(check, false)).toEqual(["The user attached 2 image(s) that you cannot see. Say so, and ask for the text or a description of what they show."]);
    expect(imageNotes({ images: [], refused: [] }, false)).toEqual([]);
  });
});

const base = { SLACK_BOT_TOKEN: "x", SLACK_SIGNING_SECRET: "y" };
const cfgFor = (yaml: string) => loadConfig({ ...base, NEOTAGS_CONFIG: "f" }, () => yaml);
const chains = (models: string, agent: string) => `llm:
  baseUrl: http://gw.test/v1
  models:
${models}
  chains:
    agent: [${agent}]
    job: [{ model: text }]
    gate: [{ model: text }]
    summary: [{ model: text }]
`;
const TEXT = "    text: { id: text-model }";
const SEES = "    seer: { id: vision-model, vision: true }";

describe("vision models", () => {
  it("only declares image input for a model marked vision", () => {
    const g = createLlmModels(cfgFor(chains(`${TEXT}\n${SEES}`, "{ model: text }, { model: seer }")));
    expect(g.policy.steps("agent").map((s) => s.model.input)).toEqual([["text"], ["text", "image"]]);
    expect(g.policy.sees("agent")).toBe(true);
    expect(g.policy.sees("gate")).toBe(false);
  });
  it("picks a vision model past a text-only one, and none when there is none", () => {
    const g = createLlmModels(cfgFor(chains(`${TEXT}\n${SEES}`, "{ model: text }, { model: seer }")));
    expect(g.policy.pick("agent")?.step.key).toBe("text");
    expect(g.policy.pick("agent", { vision: true })?.step.key).toBe("seer");
    expect(createLlmModels(cfgFor(chains(TEXT, "{ model: text }"))).policy.pick("agent", { vision: true })).toBeUndefined();
  });
  it("llm.vision is the default of every model, in the single-model setup too", () => {
    const g = createLlmModels(cfgFor("llm:\n  model: m\n  vision: true\n"));
    expect(g.model.input).toEqual(["text", "image"]);
  });
  it("agent.images needs a vision model in the agent chain", () => {
    expect(() => cfgFor(`${chains(TEXT, "{ model: text }")}agent: { images: { enabled: true } }\n`)).toThrow(/vision/);
    expect(() => cfgFor(`${chains(`${TEXT}\n${SEES}`, "{ model: text }, { model: seer }")}agent: { images: { enabled: true } }\n`)).not.toThrow();
    expect(() => cfgFor(`${chains(`${TEXT}\n${SEES}`, "{ model: seer }")}agent: { images: { enabled: true, maxBytes: 9, maxTotalBytes: 5 } }\n`)).toThrow(/maxTotalBytes/);
  });
});

describe("PiAgentRunner with images", () => {
  const index = new SkillPackIndex(new Map());
  const ctx = (): RunContext => ({
    runId: "r1",
    signal: new AbortController().signal,
    budget: { maxSteps: 30, softDeadline: Number.MAX_SAFE_INTEGER, maxInputTokens: 100_000 },
    observer: {},
  });
  const input: RunInput = {
    source: "o2",
    sessionId: "s",
    question: "what is this?",
    images: [{ data: b64(png()), mimeType: "image/png", name: "shot.png", bytes: 24 }],
  };
  const make = (models: string, agent: string) => {
    const stream = scripted([say("a png"), say("a png")]);
    const runner = new PiAgentRunner({
      jobOnly: [],
      llmModels: createLlmModels(cfgFor(chains(models, agent))),
      index,
      botName: "moose",
      entries: {},
      firstTokenTimeoutMs: 1000,
      maxRetries: 0,
      charsPerToken: 4,
      streamFn: stream,
      sleep: async () => {},
    });
    return { runner, stream };
  };
  const parts = (c: { context: { messages: unknown[] } }) =>
    c.context.messages.flatMap((m) => ((m as { content?: unknown }).content instanceof Array ? ((m as { content: { type: string }[] }).content) : [])).map((p) => p.type);

  it("sends the image on the first request, to the vision model only", async () => {
    const { runner, stream } = make(`${TEXT}\n${SEES}`, "{ model: text }, { model: seer }");
    const out = await runner.run(input, ctx());
    expect(out).toMatchObject({ state: "done", answer: "a png", model: "vision-model" });
    expect(parts(stream.calls[0]!)).toContain("image");
    const sent = stream.calls[0]!.context.messages.find((m) => m.role === "user") as { content: { type: string; data?: string; mimeType?: string }[] };
    expect(sent.content.find((p) => p.type === "image")).toEqual({ type: "image", data: input.images![0]!.data, mimeType: "image/png" });
  });

  it("runs on the text model without the image when no model takes images", async () => {
    const { runner, stream } = make(TEXT, "{ model: text }");
    const out = await runner.run(input, ctx());
    expect(out).toMatchObject({ state: "done", model: "text-model" });
    expect(parts(stream.calls[0]!)).not.toContain("image");
  });

  it("a vision model with an open breaker is unavailable, not replaced by a text model with the image dropped", async () => {
    const { runner } = make(`${TEXT}\n${SEES}`, "{ model: text }, { model: seer }");
    const gw = (runner as unknown as { o: { llmModels: ReturnType<typeof createLlmModels> } }).o.llmModels;
    const seer = gw.policy.steps("agent")[1]!;
    for (let i = 0; i < 10; i++) seer.breaker.acquire()?.failure("boom");
    await expect(runner.run(input, ctx())).rejects.toBeInstanceOf(RunError);
  });
});
