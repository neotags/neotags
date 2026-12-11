import { hostname } from "node:os";
import { webApi } from "@slack/bolt";
import { pino } from "pino";
import { S3ArtifactStore } from "./artifacts/index.js";
import { createLlm, type LlmClient } from "./llm/client.js";
import { createLlmModels, type LlmModels } from "./llm/models.js";
import { CHAINS, inputBudgetTokens, llmConfigured, loadConfig } from "./config/index.js";
import { routinePackIssues } from "./config/routines.js";
import { createPortServer, type PortServer, type Route } from "./entries/http.js";
import { createInternalApi } from "./entries/internal.js";
import { createMetrics } from "./entries/metrics.js";
import { createO2Entry } from "./entries/o2.js";
import { ConfluenceApi, createOutbox, type SlackApi } from "./outbox/index.js";
import { createRoutines, type Routines } from "./routines/period.js";
import { routineTypes, stepPackIssues } from "./routines/types.js";
import { createSlack } from "./entries/slack.js";
import { boltLogger } from "./entries/socket.js";
import { startMcp, type McpHub } from "./mcp/index.js";
import { Router } from "./router/index.js";
import { buildRoutes, hasAgentRoutes } from "./router/registry.js";
import { createJobRunner, createRunManager, entryVersions, loadConfiguredSkillPacks, type RunManager } from "./runs/index.js";
import { createSkillExecutor } from "./sandbox/index.js";
import type { Slots } from "./sandbox/slots.js";
import { allSkills, selectSkills } from "./skills/registry.js";
import { startTelemetry } from "./telemetry/index.js";
import { setAgentVersions } from "./telemetry/spans.js";
import { createRedis, RedisDedupe, RedisSessionLock } from "./state/redis.js";
import { TriageService } from "./triage/service.js";
import { o2Shortener } from "./triage/links.js";
import { MemoryTriageRegistry, RedisTriageRegistry } from "./triage/registry.js";
import { triageSlack, type TriageWebApi } from "./triage/slack.js";
import { HttpOnyxClient, type OnyxClient } from "./tools/onyx.js";

// Kubernetes sends SIGTERM then waits terminationGracePeriodSeconds (default 30s) before SIGKILL.
const DRAIN_TIMEOUT_MS = 20_000;
// What is left of the grace period after the drain, for exporting the last traces.
const TRACE_FLUSH_TIMEOUT_MS = 5_000;

const cfg = loadConfig();
const log = pino({ level: cfg.logLevel });
const telemetry = startTelemetry({ log });
if (telemetry) log.info({ captureContent: cfg.telemetry.captureContent }, "tracing to OTLP");

// Optional integrations: the bot still starts without them and tells users what is missing.
let llm: LlmClient | undefined;
let routerLlm: LlmClient | undefined;
let llmModels: LlmModels | undefined;
if (llmConfigured(cfg.llm)) {
  const g = createLlmModels(cfg, {
    onBreakerChange: (model, state) =>
      state === "closed" ? log.info({ model, breaker: state }, "llm model available again") : log.warn({ model, breaker: state }, "llm model circuit breaker"),
  });
  llmModels = g;
  llm = createLlm(cfg, { llmModels: g });
  routerLlm = createLlm(cfg, { role: "router", llmModels: g });
  const chains = Object.fromEntries(
    CHAINS.map((c) => [c, g.policy.steps(c).map((s) => (s.effort ? `${s.model.id}@${s.effort}` : s.model.id))]),
  );
  log.info({ chains }, "llm configured");
  if (cfg.llm.chains && (cfg.llm.model || cfg.llm.routerModel)) {
    log.warn("llm.model / llm.routerModel (or LLM_MODEL / LLM_ROUTER_MODEL) are ignored because llm.chains is set");
  }
  if (!cfg.llm.chains && Object.keys(cfg.llm.models).length > 0) log.warn("llm.models is ignored without llm.chains");
} else log.warn("no LLM configured (llm.model or llm.chains); requests cannot be routed until it is");

let onyx: OnyxClient | undefined;
if (cfg.onyx.baseUrl) {
  onyx = new HttpOnyxClient({
    baseUrl: cfg.onyx.baseUrl,
    ingestionPath: cfg.onyx.ingestionPath,
    searchPath: cfg.onyx.searchPath,
    ccPairId: cfg.onyx.ccPairId,
    apiKey: cfg.secrets.onyxApiKey,
  });
} else log.warn("onyx.baseUrl is not set; knowledge collection is disabled");

// Shared across replicas when configured; otherwise dedupe and session locks stay in this Pod.
const pod = process.env.POD_NAME || hostname();
const redis = cfg.secrets.redisUrl ? createRedis(cfg.secrets.redisUrl, cfg.bot.name, log) : undefined;
const sessionLock = redis && new RedisSessionLock(redis, log);

const skills = selectSkills(allSkills(), cfg.skills.disabled);
log.info({ skills: skills.map((s) => s.name), disabled: cfg.skills.disabled }, "skills registered");

// Alert triage (docs/design/006-alert-triage.md): started with the agent runs below, when triage.enabled. Read by the
// Slack entry on each alert event.
let triage: TriageService | undefined;
// Agent runs (the O2 entry, routines' internal API and agent routes): started below; routes read it on each request.
let runs: RunManager | undefined;
const slackEntry = createSlack(cfg, log, ({ notifier, slack }) =>
  new Router({
    botName: cfg.bot.name,
    notifier,
    llm: routerLlm,
    slack,
    triageChannels: cfg.triage.enabled ? cfg.triage.channels : [],
    log,
    routes: buildRoutes({
      cfg,
      skills,
      notifier,
      triage: () => triage,
      runs: () => runs,
      log,
      context: () =>
        llm && {
          notifier,
          slack,
          llm,
          onyx,
          log,
          botName: cfg.bot.name,
          allowPrivateChannels: cfg.slack.allowPrivateChannels,
          attachments: {
            enabled: cfg.attachments.enabled,
            maxFileBytes: Math.floor(cfg.attachments.maxFileMb * 1024 * 1024),
            maxFiles: cfg.attachments.maxFiles,
            maxTextChars: cfg.attachments.maxTextChars,
            summarize: cfg.attachments.summarize,
          },
          maxSearchResults: cfg.onyx.maxResults,
          maxInputTokens: inputBudgetTokens(cfg.llm),
          charsPerToken: cfg.llm.charsPerToken,
        },
    }),
  }),
  redis && new RedisDedupe(redis, pod, log),
  () => triage,
);
// Agent runs: MCP tools, the sandbox and the skill packs behind the run manager. The O2 entry and routines' internal
// API share the in-cluster port (o2Gateway.port), routed by path.
let mcp: McpHub | undefined;
let port: PortServer | undefined;
let routines: Routines | undefined;

let shuttingDown = false;
async function shutdown(sig: string, exitCode = 0, cause?: unknown) {
  if (shuttingDown) return;
  shuttingDown = true;
  log.info({ sig, ...(cause !== undefined && { err: cause }) }, "shutting down");
  let code = exitCode;
  port?.drain();
  try {
    await slackEntry.stop(); // stop accepting new events
  } catch (err) {
    log.error({ err }, "failed to stop cleanly");
    code = 1;
  }
  // Slack tasks are short, except an agent route's, which waits for its run and posts the answer: with agent routes they
  // get agent.drainSec too, which the pod's grace period must cover.
  // Routine periods are interrupted at once, not failed: their lease is released and the fire command submits the
  // period again, to a Pod that is not going away.
  const [tasksDone, runsDone, periodsDone, triagesDone] = await Promise.all([
    slackEntry.drain(hasAgentRoutes(cfg) ? cfg.agent.drainSec * 1000 : DRAIN_TIMEOUT_MS),
    runs?.drain(cfg.agent.drainSec * 1000) ?? true,
    routines?.drain(DRAIN_TIMEOUT_MS) ?? true,
    triage?.drain(cfg.agent.drainSec * 1000) ?? true,
  ]);
  if (!tasksDone) {
    log.warn("timed out waiting for in-flight tasks");
    code = 1;
  }
  if (!periodsDone) {
    log.warn("routine periods still going after the drain timeout");
    code = 1;
  }
  if (!runsDone) {
    log.warn("agent runs still going after agent.drainSec were aborted");
    code = 1;
  }
  if (!triagesDone) {
    log.warn("alert triages still going after agent.drainSec");
    code = 1;
  }
  await sessionLock?.releaseAll();
  redis?.disconnect();
  await port?.close();
  await mcp?.close().catch((err: unknown) => log.warn({ err }, "failed to close MCP clients"));
  if (telemetry) {
    const timeout = new Promise<"timeout">((r) => setTimeout(r, TRACE_FLUSH_TIMEOUT_MS, "timeout").unref());
    const flushed = await Promise.race([telemetry.shutdown().then(() => "ok" as const), timeout]).catch((err: unknown) => {
      log.warn({ err }, "failed to flush traces");
      return "failed" as const;
    });
    if (flushed === "timeout") log.warn("timed out flushing traces");
  }
  process.exit(code);
}
// Registered before anything listens: a SIGTERM during startup (the agent API is already taking runs while Slack
// connects) still drains instead of killing runs mid-flight.
for (const sig of ["SIGTERM", "SIGINT"] as const) process.on(sig, () => void shutdown(sig));

if (cfg.o2Gateway.enabled || cfg.jobsApi.enabled || hasAgentRoutes(cfg)) {
  if (!llmModels) log.error("o2Gateway, jobsApi or an agent route is configured but no LLM is; agent runs are not started");
  else {
    const index = await loadConfiguredSkillPacks(cfg, log);
    const packIssues = [...routinePackIssues(cfg.routines, (p) => index.get(p)?.sandbox !== undefined), ...stepPackIssues(cfg, index)];
    if (packIssues.length) throw new Error(`invalid routines: ${packIssues.join("; ")}`);
    const versions = entryVersions(cfg, index);
    setAgentVersions(versions);
    log.info({ versions }, "agent versions");
    mcp = await startMcp(cfg, log);
    const executor = createSkillExecutor(cfg, index, log);
    runs = createRunManager(cfg, { llmModels, index, log, mcp, executor, ...(sessionLock && { sessionLock }) });
    const routes: Record<string, Route> = {};
    let jobSlots: Slots | undefined;
    if (cfg.o2Gateway.enabled) routes["/o2_agent/"] = createO2Entry({
      cfg: cfg.o2Gateway,
      key: cfg.secrets.o2AgentKey!,
      runs,
      log,
      ...(cfg.agent.images.enabled && { images: { limits: cfg.agent.images, sees: () => llmModels.policy.sees("agent") } }),
    }).route;
    if (cfg.jobsApi.enabled) {
      const g = llmModels;
      const r = runs;
      const jobs = createJobRunner({ cfg, runs, log, modelAvailable: () => g.policy.steps("job").some((s) => s.breaker.state !== "open") });
      jobSlots = jobs.slots;
      // The period records' store; config validation has made sure there is one when there are routines.
      const bucket = cfg.artifacts.s3?.bucket;
      if (bucket && Object.keys(cfg.routines).length > 0) {
        const toConfluence = Object.entries(cfg.routines).filter(([, r]) => r.delivery.confluence).map(([n]) => n);
        if (toConfluence.length && !cfg.secrets.confluence) log.warn({ routines: toConfluence }, "CONFLUENCE_EMAIL or CONFLUENCE_WRITE_TOKEN is not set: these routines' Confluence targets will fail");
        const outbox = createOutbox({
          cfg,
          // Its own client: a bounded retry, since a post retried after Slack got it shows up twice.
          slack: new webApi.WebClient(cfg.secrets.slackBotToken, { retryConfig: { retries: 2 }, timeout: 30_000, logger: boltLogger(log) }) as unknown as SlackApi,
          ...(cfg.outbox.confluence && cfg.secrets.confluence && { confluence: new ConfluenceApi({ baseUrl: cfg.outbox.confluence.baseUrl, ...cfg.secrets.confluence }) }),
          log,
        });
        routines = createRoutines({
          outbox,
          cfg,
          store: new S3ArtifactStore({ bucket }),
          // The engine's steps take the same jobsApi.concurrency slots as runJob, one step or run at a time.
          jobs,
          executor,
          types: routineTypes(index),
          holder: pod,
          log,
          isDraining: () => r.isDraining,
        });
      }
      routes["/internal/"] = createInternalApi({ keys: cfg.secrets.jobKeys ?? {}, jobs, log, ...(routines && { routines }) }).route;
    }
    if (cfg.triage.enabled) {
      const bucket = cfg.artifacts.s3?.bucket;
      if (!bucket) log.warn("triage: artifacts.s3 is not set; run records and ratings are only logged");
      triage = new TriageService({
        cfg,
        runs,
        slack: triageSlack(slackEntry.app.client as unknown as TriageWebApi),
        registry: redis ? new RedisTriageRegistry(redis, log) : new MemoryTriageRegistry(),
        ...(bucket && { store: new S3ArtifactStore({ bucket }) }),
        ...(versions.triage && { version: versions.triage }),
        captureContent: cfg.telemetry.captureContent,
        shorten: o2Shortener(cfg.mcp.servers, process.env),
        log,
      });
      log.info({ channels: cfg.triage.channels, platforms: cfg.triage.platforms }, "triage enabled");
    }
    const metrics = createMetrics({ runs, capacity: cfg.agent.concurrency.total, ...(jobSlots && { jobSlots }), draining: () => shuttingDown });
    port = createPortServer({ routes, log, name: "agent api", metrics });
    await port.listen(cfg.o2Gateway.port);
    log.info({ port: cfg.o2Gateway.port, o2: cfg.o2Gateway.enabled, jobsApi: cfg.jobsApi.enabled, orgs: cfg.o2Gateway.orgs, routines: Object.keys(cfg.routines) }, "agent api listening");
  }
}

await slackEntry.start((err) => void shutdown("slack-token-refused", 1, err));
log.info({ port: cfg.slack.port, bot: cfg.bot.name, mode: cfg.slack.mode }, "neotags started");
