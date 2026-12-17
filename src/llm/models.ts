import {
  createModels,
  createProvider,
  type Model,
  type Models,
} from "@earendil-works/pi-ai";
import { openAICompletionsApi } from "@earendil-works/pi-ai/api/openai-completions.lazy";
import { CHAINS, type ChainName, type Config, type Effort } from "../config/index.js";
import { CircuitBreaker, type BreakerState, type Lease } from "./breaker.js";

export const GATEWAY_PROVIDER = "gateway";
const KEYLESS_PLACEHOLDER = "not-needed";

export type LlmModel = Model<"openai-completions">;

/** True when the model has configured prices (any rate > 0); an unpriced model records no cost at all. */
export function isPriced(model: Pick<LlmModel, "cost">): boolean {
  return [model.cost, ...(model.cost.tiers ?? [])].some((r) => r.input > 0 || r.output > 0 || r.cacheRead > 0 || r.cacheWrite > 0);
}

/** One chain entry, resolved: the model to call, its reasoning effort, and its breaker (one per model, shared by chains). */
export interface ChainStep {
  /** Key in llm.models ("default" / "router" in the single-model setup). */
  key: string;
  model: LlmModel;
  /** Gateway name from llm.gateways, or "default" for llm.baseUrl / LLM_API_KEY. */
  gateway: string;
  effort?: Effort;
  finalEffort?: Effort;
  /** Extra request fields per effort (llm.models.<key>.effortBody). */
  effortBody?: Partial<Record<Effort, Record<string, unknown>>>;
  /** Resolved sampling temperature: number sends it, null sends none. */
  temperature?: number | null;
  breaker: CircuitBreaker;
}

/** Picks the model for a use: the first entry of its chain whose breaker lets a call through. */
export class ModelPolicy {
  constructor(private chains: Record<ChainName, ChainStep[]>) {}

  /**
   * Undefined when every model of the chain is unavailable; the caller degrades. With `vision`, only models that
   * take images are considered. The lease is the call's slot
   * on the model's breaker: report the call's outcome on it once, with `success()`, `failure()` or `release()`.
   */
  pick(chain: ChainName, o: { vision?: boolean } = {}): { step: ChainStep; lease: Lease } | undefined {
    for (const step of this.chains[chain]) {
      if (o.vision && !step.model.input.includes("image")) continue;
      const lease = step.breaker.acquire();
      if (lease) return { step, lease };
    }
    return undefined;
  }

  /** Does any model of the chain take images? Configuration only: a model whose breaker is open still counts. */
  sees(chain: ChainName): boolean {
    return this.chains[chain].some((s) => s.model.input.includes("image"));
  }

  /** The chain as configured, without touching breakers. */
  steps(chain: ChainName): readonly ChainStep[] {
    return this.chains[chain];
  }
}

export interface LlmModels {
  models: Models;
  policy: ModelPolicy;
  /** First model of the agent chain (tool-using agents) and, in the single-model setup, of every chain but gate. */
  model: LlmModel;
  /** First model of the gate chain (intent routing); the same object as `model` unless a separate model is set. */
  routerModel: LlmModel;
}

export interface LlmModelsOptions {
  /** Called when a model's breaker opens, half-opens or closes. */
  onBreakerChange?: (model: string, state: BreakerState) => void;
  now?: () => number;
}

interface ModelSpec {
  id: string;
  reasoning: boolean;
  vision: boolean;
  compat: Record<string, unknown>;
  gateway: string;
  cost: { input: number; output: number; cacheRead: number; cacheWrite: number };
  maxTokens: number;
  contextWindow: number;
  temperature?: number | null;
  thinkingLevelMap?: LlmModel["thinkingLevelMap"];
  effortBody?: ChainStep["effortBody"];
}
type ChainEntry = { model: string; effort?: Effort; finalEffort?: Effort };

const defined = (o: object): Record<string, unknown> => Object.fromEntries(Object.entries(o).filter(([, v]) => v !== undefined));

/** Models and chains from config. The single-model setup (`llm.model` / `llm.routerModel`) becomes chains without effort. */
function resolve(llm: Config["llm"]): { specs: Map<string, ModelSpec>; chains: Record<ChainName, ChainEntry[]> } {
  const compat = defined(llm.compat);
  if (llm.chains) {
    const specs = new Map<string, ModelSpec>();
    for (const [key, m] of Object.entries(llm.models)) {
      specs.set(key, {
        id: m.id,
        reasoning: m.reasoning ?? llm.reasoning,
        vision: m.vision ?? llm.vision,
        compat: { ...compat, ...defined(m.compat ?? {}) },
        gateway: m.gateway ?? "default",
        cost: m.cost,
        maxTokens: m.maxTokens ?? llm.maxTokens,
        contextWindow: m.contextWindow ?? llm.contextWindow,
        temperature: m.temperature !== undefined ? m.temperature : llm.temperature,
        ...(m.thinkingLevelMap && { thinkingLevelMap: m.thinkingLevelMap }),
        ...(m.effortBody && { effortBody: m.effortBody }),
      });
    }
    return { specs, chains: llm.chains };
  }
  if (!llm.model) {
    throw new Error("llm.model is not set (config file `llm.model` or env LLM_MODEL), and neither is llm.chains");
  }
  const zeroCost = { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 };
  const defaults = { reasoning: llm.reasoning, vision: llm.vision, compat, gateway: "default", cost: zeroCost, maxTokens: llm.maxTokens, contextWindow: llm.contextWindow, temperature: llm.temperature };
  const specs = new Map<string, ModelSpec>([["default", { id: llm.model, ...defaults }]]);
  const gate = llm.routerModel && llm.routerModel !== llm.model ? "router" : "default";
  if (llm.routerModel && gate === "router") {
    specs.set("router", { id: llm.routerModel, ...defaults });
  }
  const only = (model: string): ChainEntry[] => [{ model }];
  return { specs, chains: { agent: only("default"), job: only("default"), gate: only(gate), summary: only("default") } };
}

/** Build the pi-ai model registry and the model policy for the configured OpenAI-compatible gateway. */
export function createLlmModels(cfg: Config, opts: LlmModelsOptions = {}): LlmModels {
  const { llm, secrets } = cfg;
  const { specs, chains } = resolve(llm);
  const b = llm.failover.breaker;
  const byKey = new Map<string, { model: LlmModel; spec: ModelSpec; breaker: CircuitBreaker }>();
  for (const [key, spec] of specs) {
    // loadConfig rejects a model naming a gateway absent from llm.gateways, so a non-default gateway always exists.
    const gw = spec.gateway === "default" ? undefined : llm.gateways[spec.gateway]!;
    const providerId = spec.gateway === "default" ? GATEWAY_PROVIDER : `${GATEWAY_PROVIDER}:${spec.gateway}`;
    const baseUrl = gw?.baseUrl ?? llm.baseUrl;
    const model: LlmModel = {
      id: spec.id,
      name: spec.id,
      api: "openai-completions",
      provider: providerId,
      baseUrl,
      reasoning: spec.reasoning,
      input: spec.vision ? ["text", "image"] : ["text"],
      cost: spec.cost,
      contextWindow: spec.contextWindow,
      maxTokens: spec.maxTokens,
      ...(Object.keys(spec.compat).length > 0 && { compat: spec.compat }),
      ...(spec.thinkingLevelMap && { thinkingLevelMap: spec.thinkingLevelMap }),
    };
    const onChange = opts.onBreakerChange;
    const breaker = new CircuitBreaker({
      failures: b.failures,
      windowMs: b.windowSec * 1000,
      cooldownMs: b.cooldownSec * 1000,
      ...(opts.now && { now: opts.now }),
      ...(onChange && { onChange: (s: BreakerState) => onChange(spec.id, s) }),
    });
    byKey.set(key, { model, spec, breaker });
  }

  const steps = {} as Record<ChainName, ChainStep[]>;
  for (const name of CHAINS) {
    steps[name] = chains[name].map((e) => {
      const m = byKey.get(e.model);
      if (!m) throw new Error(`llm.chains.${name}: unknown model "${e.model}"`);
      return {
        key: e.model,
        model: m.model,
        gateway: m.spec.gateway,
        ...(m.spec.temperature !== undefined && { temperature: m.spec.temperature }),
        breaker: m.breaker,
        ...(e.effort && { effort: e.effort }),
        ...(e.finalEffort && { finalEffort: e.finalEffort }),
        ...(m.spec.effortBody && { effortBody: m.spec.effortBody }),
      };
    });
  }

  // One provider per gateway some model uses; unused gateways get none. Bearer keys come from env
  // (LLM_API_KEY for the default, gatewayKeys for the rest). pi-ai refuses to call a provider without
  // any key, so a keyless default gateway gets a placeholder, which such gateways ignore. A named gateway
  // requires its key: loadConfig requires it for every used gateway, and a hand-built config fails clearly here.
  const models = createModels();
  const byGateway = new Map<string, LlmModel[]>();
  for (const { model, spec } of byKey.values()) {
    const list = byGateway.get(spec.gateway);
    if (list) list.push(model);
    else byGateway.set(spec.gateway, [model]);
  }
  for (const [name, gatewayModels] of byGateway) {
    const baseUrl = name === "default" ? llm.baseUrl : llm.gateways[name]!.baseUrl;
    const gatewayKey = name === "default" ? undefined : secrets.gatewayKeys[name];
    if (name !== "default" && !gatewayKey) throw new Error(`llm.gateways.${name}.apiKeyEnv: missing key for gateway "${name}"`);
    const apiKey = name === "default" ? secrets.llmApiKey || KEYLESS_PLACEHOLDER : gatewayKey!;
    const provider = createProvider({
      id: name === "default" ? GATEWAY_PROVIDER : `${GATEWAY_PROVIDER}:${name}`,
      name: name === "default" ? "LLM gateway" : `LLM gateway ${name}`,
      baseUrl,
      auth: {
        apiKey: {
          name: name === "default" ? "LLM gateway" : `LLM gateway ${name}`,
          resolve: async () => ({ auth: { apiKey } }),
        },
      },
      models: gatewayModels,
      api: openAICompletionsApi(),
    });
    models.setProvider(provider);
  }
  return { models, policy: new ModelPolicy(steps), model: steps.agent[0]!.model, routerModel: steps.gate[0]!.model };
}
