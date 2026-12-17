# Plan: a second LLM gateway for Claude models

Pick up when: a model chain needs a model that only another OpenAI-compatible gateway serves, with its own key (today: Claude on the company gateway, under its own monthly budget).

## Why

The models Moose uses today (DeepSeek, GLM, Qwen) come from one gateway with one key (`llm.baseUrl`, `LLM_API_KEY`). Claude models come from a different gateway, with a different key and a monthly budget. Both speak the OpenAI chat-completions API, so the change is which URL and key a model is called with, not a new API.

## Decisions

1. **Gateway per model, in config.** `llm.gateways.<name>` names a gateway (`baseUrl`, `apiKeyEnv`); a model opts in with `llm.models.<key>.gateway: <name>`. A model without `gateway` uses `llm.baseUrl` and `LLM_API_KEY`, exactly as today. No matching on model names.
2. **Keys only from env.** `apiKeyEnv` names the env var holding the gateway's key; the config file never holds a key. Startup fails when a model names an unknown gateway or the gateway's key env var is empty.
3. **One pi-ai provider per gateway**, each with its own base URL and key. Chains, breakers and failover are unchanged: they already work per model, so a failing or out-of-budget Claude model fails over to the next model in the chain.
4. **Cost per model** (`llm.models.<key>.cost`, USD per million tokens), so spans and `/metrics` show spend per model and gateway against the budget.
5. **Thinking across tool turns.** Claude with thinking needs the previous turn's thinking blocks sent back with tool results. Moose must keep them on the assistant message it replays, or the second step of an agent run fails.

## Phases

1. Config, LLM layer, per-gateway providers, tests. **Done:** `llm.gateways.<name>` (`baseUrl`, `apiKeyEnv`), `llm.models.<key>.gateway`, one provider per gateway, key validation at startup.
2. Cost on spans and `/metrics`. **Done:** `llm.models.<key>.cost` prices usage; chat spans carry `neotags.llm.gateway` and `neotags.llm.cost_usd`, `/metrics` serves `neotags_llm_tokens_total` and `neotags_llm_cost_usd_total` by `model` and `gateway`; the `agent run finished` log line carries `cacheReadTokens` and `cacheWriteTokens`.
3. Thinking-block round trip in agent runs. **Done:** assistant `thinking_blocks` replay across tool turns (`src/runs/stream.ts`); cache tokens counted per run; per-model `maxTokens`, `contextWindow` and `temperature` (with `null` to omit).
4. Docs and chart. **Done:** README, example config, how-it-works, architecture diagram; extra gateway keys come from the existing `neotags-secrets` Secret via `envFrom` (no extra chart value; `apiKeyEnv` must match `^LLM_[A-Z0-9_]+$`). No separate Helm value or template change was needed.
5. Staging: the key in `apps/moose/create-secrets.sh` (sre-gitops), a chain using Claude for `agent` with DeepSeek as fallback; replay the 10 metadata alerts and compare with alert-bot before prod. **Pending.**
