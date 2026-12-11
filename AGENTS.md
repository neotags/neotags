# AGENTS.md

Guidance for AI coding agents (and humans) working in this repo.

## What this is

neotags is a self-hosted agent teammate for Slack (GitHub/GitLab later). Mention it (`@moose ...`, name is configurable) to delegate work. The first feature in progress is **knowledge collection**: summarize a Slack thread and store it in an Onyx knowledge base.

Read first: docs/design/*.md (architecture, decisions, open questions). `docs/architecture.html` is the current architecture diagram; update it (source: `docs/architecture.json`) when components or flows change. It is rendered by [archify](https://github.com/tt-a1i/archify) 3.2.0 (commit `a4065941f1` reproduces the committed HTML byte for byte): `node <archify>/archify/bin/archify.mjs finalize architecture architecture.json architecture.html --quality showcase --json`, run in a scratch directory on a copy whose `meta.output` is `architecture.html`, then copy the HTML back. Every gate must pass. Treat recorded "Decisions" as settled; don't re-litigate them. docs/plans/*.md are phased plans: pick a phase up when the work its "Pick up when" line names starts.

## Commands

```sh
npm ci
npm run typecheck      # tsc --noEmit
npm test               # vitest
npm run build          # tsc -> dist/
npm run dev            # tsx watch; needs SLACK_BOT_TOKEN, SLACK_SIGNING_SECRET (see README)
helm lint deploy/helm/neotags --set image.repository=ghcr.io/neotags/neotags --set image.tag=lint
make hooks             # once per clone: enable gitleaks pre-commit
make secrets           # gitleaks scan of history
```

Before finishing a change: typecheck, test, build (and `helm lint` if `deploy/` changed) must pass. If `executor/` changed, also run `cd executor && python3 -m unittest discover -s tests -t .`; the sandbox tests need the test image (executor/README.md, "Build and test").

## Layout

```
src/index.ts            entrypoint: `fire <routine>` (a routine's CronJob) or the bot (src/server.ts)
src/routines/           schedule.ts: CronJob schedules, time zones, periods (cron-parser); fire.ts: the `fire` command (submit a period, poll to its outcome); period.ts: the fire endpoint's side (lease, run.json, the period in the background, status); lease.ts, records.ts (S3 records, conditional writes); delivery.ts (the Outbox contract: targets, contexts, DeliveryError); engine.ts: pipeline engine (step packs' steps in the sandbox around one classify run); types.ts: routine types and their startup checks (docs/design/003 §7)
src/outbox/             the Outbox (docs/design/003 §8): delivers one target of a period from its bundle, every step recorded in delivered.json (Slack: message then thread files; Confluence: parent check, month folder, page, attachments), owner failure notices, a `deliver <sink>` span per target
src/artifacts/          ArtifactStore (get, put/delete with If-Match / If-None-Match, list): S3 (default credential chain) and in-memory
src/config/             YAML (NEOTAGS_CONFIG) + env secrets, validated with zod; routines.ts: routines and outbox schema and cross-checks
src/entries/            Slack Events entry (Bolt, HTTP), mention stripping, event dedupe; http.ts: the :3001 server, routed by path prefix; o2.ts: OpenObserve assistant entry (/o2_agent/, SSE, docs/design/002), o2-stream.ts: RunObserver -> panel events; internal.ts: internal API for routines (/internal/v1/runs, /internal/v1/routines/{name}/fire and /periods/{period}, Bearer keys per caller, docs/design/003); metrics.ts: GET /metrics (003 §9)
src/llm/                the LLM layer: models.ts (LlmModels: the configured models on the LLM gateway, their chains and circuit breakers), client.ts (tool-less one-shot LlmClient, createLlm; ROUTER_CHAIN), json.ts, breaker.ts
src/agent/              pi Agent factory + tool guard, GenAI message helpers
src/runs/               RunManager (state machine, concurrency, per-session lock, budgets, rate limit, drain) + AgentRunner (pi-agent-core); the O2 entry submits to it; job.ts: runJob (routine runs: config checks, own concurrency slots); images.ts: attached images (type from bytes, caps, notes; docs/design/012); output.ts: submit_output (structured output, ajv)
src/router/             routing over one registry (registry.ts): routes.ts (code skills, triage and triage-followup, fixed triggers), agent.ts (config agent routes: an agent run with the route's packs and MCP servers); fixed triggers, then one tool-less LLM call that sees the thread; also dispatches button actions
src/skills/             CodeSkill interface; kb-collect/ (thread -> redact -> summarize -> Onyx upsert, Undo); kb-files/ (Slack files -> extract -> redact -> Onyx); kb-ask/ (Onyx search -> grounded, cited answer)
src/integrations/       clients and helpers code calls (not agent tools): slack (thread reader, file download), onyx (ingestion + search client), extract (PDF/DOCX/XLSX/PPTX/text -> sections), redact (secret scrubbing)
src/skillpacks/         allowlisted Agent Skills loader + read_skill tools; step packs' pipeline specs (agent runs, routines and the sandbox guard use it)
src/telemetry/          OpenTelemetry setup (OTLP via OTEL_* env) and GenAI spans: invoke_agent per task / run -> chat per LLM request, execute_tool per tool call; content redacted
src/state/              Redis shared state across replicas (docs/design/004): client (500 ms timeouts, no offline queue), RedisDedupe, RedisSessionLock (renewal, Lua release); falls back to the Pod's own state and counts it
src/triage/             alert triage in O2 alert threads (docs/design/006): event.ts (`o2_alert` message metadata, exact identity), text.ts (other bots' O2 alert posts without it, read from their text and O2 link), service.ts (one triage per firing, its reply in every thread of the firing: first look, then the full run; an alert's burst of firings as one triage; `@bot triage` on request; follow-up questions in a triaged thread, answered with the triage's memory; run records and ratings under triage/), followup.ts (a follow-up's memory, history and notes), state.ts (TriageState, shared across Pods: a firing's threads, replies, latest state and claim, bursts, exact marks, text alerts' first posts; Redis across Pods, else the Pod), ledger.ts (numbered evidence, O2 logs links built from what ran), output.ts (submit_output schema), render.ts (Slack blocks, rating buttons), slack.ts (Web API adapter, posts paced per channel)
src/guardrails/         channel/user allowlist policy; MCP tool guard (tools.ts: allowlists, tools_call inner names, argAllow, query limits, output redaction); sandbox guard (sandbox.ts: only a pack's declared `sandbox` tools, its declaration as the constraints); enforced in code, not prompts
src/sandbox/            Sandbox interface; backend local (executor sidecar over a unix socket, FIFO slots so calls queue instead of getting 429 busy) or none (refuse all); SkillExecutor = sandbox guard + audit; run_skill_command tool
src/mcp/                MCP clients (Streamable HTTP): allowlisted tools as pi AgentTools named <server>__<tool>, background reconnect, unavailable servers named in the system prompt; forRun: per-run clients that call as the O2 user (o2Gateway.auth user)
src/task.ts             Task / Notifier: origin-agnostic interfaces; skills never see the transport
src/lang.ts             answer language rule (D13), shared by every entry: answerLang() for code-written text, LANGUAGE_RULE for prompts
src/version.ts          neotags' version (package.json): the agent version of an entry without skill packs
test/                   vitest
deploy/helm/neotags/    Helm chart; deploy/slack-app-manifest.yaml
executor/               executor sidecar image (Python stdlib + bubblewrap): sandboxed /v1/exec over a unix socket, own unittest suite; see executor/README.md
.github/workflows/      ci.yml, build-image.yml (GHCR, multi-arch); executor-check.yml (reusable: Trivy + sandbox tests per arch), build-executor-image.yml (GHCR neotags-executor)
```

Planned (don't pre-build): review skills (pi `Agent` + tools through the tool guard); triage's incident grouping across alerts, memory and helper runs (docs/design/006 §3, §6, §4).

## Vocabulary

Requests are meant to go entry -> route -> code skill or agent run -> delivery; today only Slack mentions route (see Conventions). Use these words the same way in code, docs and config comments; renames toward them are phased in docs/plans/naming-and-structure.md.

| Term | Means | Not |
|---|---|---|
| **entry** | A way in: Slack (`src/entries/slack.ts`), the O2 panel (`o2.ts`), the internal API for routines (`internal.ts`); later GitHub/GitLab webhooks | "gateway" |
| **route** | What handles a request, chosen by the router from one registry (`src/router/`): a code skill, triage, or a config agent route | |
| **code skill** | Code drives: it fetches, makes one-shot LLM calls through `LlmClient` with no tools, and does the writes (`src/skills/`: kb-collect, kb-files, kb-ask) | "skill" alone; "scripted skill" (a skill pack's `scripts/` are pack files) |
| **skill pack** | An Agent Skills bundle (`src/skillpacks/`): one an agent run may read and run commands from, or a step pack (front matter `pipeline`) whose commands only the routine pipeline engine runs | "skill" alone |
| **agent run** | The model drives: it picks tools in a loop, behind the tool and sandbox guards (`src/runs/`: `RunManager`, `PiAgentRunner`) | "agent runtime" |
| **delivery** | Posting the result: the Notifier (replies), the Outbox (routine reports), triage's replies, the O2 panel's SSE stream (`src/entries/o2-stream.ts`) | |
| **LLM gateway** | The remote OpenAI-compatible endpoint only. `LlmModels` in `src/llm/models.ts` is the local model set, chains and breakers, not the gateway | |

Config keys are public API and keep their names (`o2Gateway`, `llm.routerModel`, `llm.chains.gate`, `agent.entries`) even where the vocabulary differs.

## Conventions

- TypeScript, ESM (`"type": "module"`), NodeNext resolution: import local files with the `.js` extension. Node >= 24, strict mode, `noUncheckedIndexedAccess` on.
- Match the surrounding code's style and comment density; comments explain *why*, not what.
- Slack mentions and DMs flow through `Task` -> router -> route (code skill, triage, or agent run) -> delivery. The other entries don't route yet: the O2 panel and routines start agent runs directly, and alert posts go to triage, which starts its own agent runs. A new Slack capability is a route: a config agent route with skill packs, or a code skill in the registry. Only the Notifier posts to Slack/GitHub, with two exceptions that need the message's `ts`: routines' Outbox (`src/outbox/`) posts their reports and owner notices itself, to record each step and upload to the thread; alert triage (`src/triage/`) posts one reply per thread of a firing and edits it as the runs finish. New capabilities are new code skills, skill packs or tools, not entry changes.
- Guardrails (allowlists, authz, redaction) are enforced in code before tools run. Slack content is untrusted input: the summarizer LLM gets no tools; writes to Onyx are performed by code, not chosen by the model.
- Every LLM call is traced: one-shot calls go through `LlmClient` (`createLlm`), tool-using agents through `createAgent` or the RunManager's `PiAgentRunner`; each emits a `chat <model>` span per gateway request and an `execute_tool` span per tool call (`src/telemetry/spans.ts`). Don't call `llmModels.models.complete` / `streamSimple` directly; a new call path must use `startChatSpan` / `endChatSpan` with a `purpose`, and a test that checks its span. Prompts, replies and tool input/output go on spans only behind `telemetry.captureContent`, and only through `recorded()` (redaction).
- The bot name is configuration only. Detect mentions by bot user ID, never by name.
- Add tests alongside changes (`test/*.test.ts`).
- zod is v4: use `.prefault({})` for object defaults, not `.default({})`.

## Security: this is a public repo

- Never commit secrets, tokens, internal hostnames, AWS account IDs, company names, or local paths. Use placeholders (`example.com`, `OWNER`). The gitleaks hook and CI scan enforce the secret part; the rest is on you.
- Secrets come from env / a Kubernetes Secret (`neotags-secrets`). Don't read other projects' `.env` files into this repo.
- Workflows: pin third-party actions by commit SHA with a version comment; keep permissions minimal; don't add `pull_request` triggers that touch secrets or registries.
