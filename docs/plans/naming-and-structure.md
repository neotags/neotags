# Plan: naming and structure

Status: done. Phases 1 and 2 shipped with the work that touched their areas. Phases 3-5 shipped together as one
rename-only PR: with no other work open on those files, moving everything once and reviewing it once was cheaper than
spreading it over later MRs.

## Why

The code has grown four ways in (Slack mentions, alert posts, the OpenObserve panel, routine schedules), and a few
words now mean two or three things. That costs readers more than any single bad name:

- **skill**: a code procedure in `src/skills/` (kb-collect, kb-files, kb-ask; the model gets no tools), and an Agent
  Skills pack (`src/tools/skillpacks.ts`), loaded for agent runs (`read_skill`, `run_skill_command`) or run as a
  routine's step pack by the pipeline engine. SRE-114 puts both in
  one registry, so the word has to be settled first.
- **gateway**: the entry points (`src/gateway/`), the O2 entry ("O2 gateway"), and the local model set
  (`Gateway` / `createGateway` in `src/agent/models.ts`).
- **tools**: `src/tools/` holds code-called clients and helpers (Slack reader, Onyx client, extract, redact, the skill
  pack loader). The agent's tools come from `src/mcp/` and `src/sandbox/`.
- **registry**: the skill list (`src/skills/registry.ts`) and alert firing state in Redis (`src/triage/registry.ts`).
- **outbox**: `src/outbox/` (delivery) and `src/routines/outbox.ts` (a routine's delivery targets).

The structure has drifted the same way. AGENTS.md says everything flows through `Task` -> router -> skill ->
`Notifier`, which is true for one entry of four:

| Entry | Decides | Does the work | Delivers |
|---|---|---|---|
| Slack mention | router (fixed triggers, then one LLM call) | code skill | Notifier |
| OpenObserve panel | fixed | agent run | SSE stream to the panel |
| Alert post in Slack | triage's own rules | agent run | triage posts itself |
| Schedule | fixed | pipeline + agent run | Outbox |

## Target vocabulary

One pipeline, four stages, used the same way in code, docs, config comments and `docs/architecture.html`:

| Term | Means | Not |
|---|---|---|
| **entry** | A way in: Slack, O2 panel, internal API (routines), later GitHub/GitLab webhooks | "gateway" |
| **route** | The choice of what handles a request: fixed triggers and code rules first, then one LLM call | |
| **code skill** | Code drives; one-shot LLM calls through `LlmClient`, no tools; code does the writes | "skill" alone |
| **skill pack** | An Agent Skills bundle: one an agent run may read and run commands from, or a step pack the routine pipeline engine runs | "skill" alone |
| **agent run** | The model drives: it picks tools in a loop (`RunManager`, `PiAgentRunner`), behind the tool and sandbox guards | "agent runtime" |
| **delivery** | Posting the result: Notifier (replies), Outbox (routine reports), triage replies | |
| **LLM gateway** | The remote OpenAI-compatible endpoint only | the local model set |

Kept as they are: `LlmClient`, `RunManager`, `PiAgentRunner`, and Task / Run / Job / Period. They are consistent
enough; renaming them is churn.

Config keys are public API and stay (`o2Gateway`, `llm.routerModel`, `llm.chains.gate`, `agent.entries`). Only code
names and prose change. A config key is renamed only with an alias and a deprecation note, in its own change.

## Phase 1: glossary

Pick up when: any time; it moves no code.

- [x] Add a "Vocabulary" section to AGENTS.md with the table above.
- [x] Update the AGENTS.md conventions line on `Task` -> router -> skill -> `Notifier` to describe entry -> route ->
      code skill or agent run -> delivery, and say which entries don't route yet.
- [x] Use the same words in `docs/architecture.json` labels the next time the diagram is regenerated for another change
      ("Code skills: code drives, one-shot LLM calls"; "Agent runs: model drives, picks tools in a loop").

## Phase 2: routes registry (with SRE-114)

Pick up when: the generic router work (SRE-114) starts. It rewrites `src/router/` and `src/skills/registry.ts` anyway.

- [x] Config: a `routes` registry. Built-in routes (code skills, `triage`, `triage-followup`) take only extra
      `triggers`; a new name is an agent route with `description`, `packs` and `mcp` (none by default). The kind
      (`code`, `triage`, `agent`) is the code's, not a config field.
- [x] Code: `Skill` -> `CodeSkill` (`src/skills/types.ts`); the router returns a route, not a skill. It was
      `ScriptedSkill` at first; in the Agent Skills format a skill pack can bundle `scripts/`, so "scripted skill"
      read as a pack with scripts, the opposite of what it names.
- [x] Code rules before the LLM step: an empty mention gets help, and fixed triggers claim a message. A thread bound
      to a triage is not a code rule after all: the LLM sees the binding and `triage-followup` is its default for
      questions there, so "save this to the KB" still reaches kb-collect. Triage's mention gate
      (`TriageHooks.onCommand` / `onFollowUp`) moved into the registry as the `triage` and `triage-followup` routes.
- [x] Remove the "every mention in a triaged thread is a follow-up" gap from README and docs/design/006 §11.
- [x] Router prompt and intent span use "route" and the route's kind.

## Phase 3: entries

Pick up when: the next MR that changes `src/gateway/` beyond a small fix, once open work on the Slack mention handler
has merged.

- [x] `src/gateway/` -> `src/entries/` (slack, o2, internal, http server, metrics).
- [x] Prose: "O2 gateway" -> "O2 entry" in docs and comments; design doc 002's filename, the `o2Gateway` config key, the
      historical design docs 001 and 012, and log messages stay.

## Phase 4: LLM layer

Pick up when: the next change to model selection, chains or breakers.

- [x] Move `src/agent/llm.ts` (and `json.ts`, `breaker.ts` if only it uses them) to `src/llm/`, so the one-shot client
      no longer sits next to `createAgent`.
- [x] `Gateway` / `createGateway` / `GatewayOptions` -> `LlmModels` / `createLlmModels` / `LlmModelsOptions`, and
      `GatewayModel` -> `LlmModel` (about 75 references in 19 files). The object is the configured model set, chains and
      breakers (config key `llm`), not the remote gateway. `GATEWAY_PROVIDER` stays: it names the remote endpoint to
      pi-ai.
- [x] In code only, the `gate` chain reads as the router's chain (`ROUTER_CHAIN = "gate"`); the config key stays.

## Phase 5: integrations and small collisions

Pick up when: touching the files involved for another reason.

- [x] `src/tools/` -> `src/integrations/` (slack, onyx, extract, redact); `skillpacks.ts` moves to its own `src/skillpacks/`,
      not under `src/runs/`: routines (step packs) and the sandbox guard use it too.
- [x] `TriageRegistry` -> `TriageState` (`src/triage/registry.ts` -> `state.ts`), with `MemoryTriageState` and
      `RedisTriageState`. Not `FiringStore`: besides per-firing state it holds claims between Pods, burst windows and
      de-duplication marks keyed by message or title, and it matches `src/state/` and design 004 "shared state".
- [x] `src/routines/outbox.ts` -> `src/routines/delivery.ts`, not `targets.ts`: the file holds the whole Outbox contract
      (targets, contexts, `DeliveryError`).

## Done when

- AGENTS.md's layout and vocabulary match the tree, and every phase's MR updated both.
- "skill" never appears without "code" or "pack" in new code and docs.
- `npm run typecheck`, `npm test`, `npm run build` pass after each phase; no config key changed without an alias.
