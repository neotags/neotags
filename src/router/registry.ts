import type { Logger } from "pino";
import { BUILTIN_ROUTES, type Config } from "../config/index.js";
import type { RunManager } from "../runs/index.js";
import type { ScriptedSkill, SkillContext } from "../skills/types.js";
import type { Notifier } from "../task.js";
import { agentRoute } from "./agent.js";
import { DEFAULT_TRIGGERS, scriptedRoute, trigger, triageRoutes, type Route, type TriageRouteHooks } from "./routes.js";

export interface RegistryDeps {
  cfg: Pick<Config, "routes">;
  /** The scripted skills left after skills.disabled, in the order the router lists them. */
  skills: ScriptedSkill[];
  /** Builds the per-request skill context (Slack reader, Onyx, ...); undefined without an LLM. */
  context: () => SkillContext | undefined;
  notifier: Notifier;
  /** Alert triage's hooks, once it runs; its routes are offered only then. */
  triage?: () => TriageRouteHooks | undefined;
  /** The run manager, once agent runs are started; agent routes need it. */
  runs?: () => RunManager | undefined;
  log: Logger;
}

/**
 * The route registry, in the order triggers are checked and the LLM reads it: the scripted skills, triage's two routes,
 * then the configured agent routes. A new route is configuration only (`routes.<name>` with its packs).
 */
export function buildRoutes(d: RegistryDeps): Route[] {
  const triggersOf = (name: string) => [...(DEFAULT_TRIGGERS[name] ?? []), ...(d.cfg.routes[name]?.triggers ?? [])].map(trigger);
  const routes: Route[] = d.skills.map((s) => scriptedRoute(s, d.context, triggersOf(s.name), d.notifier));
  for (const r of triageRoutes(d.triage ?? (() => undefined), d.notifier, d.log)) {
    routes.push({ ...r, triggers: [...r.triggers, ...triggersOf(r.name)] });
  }
  for (const [name, r] of Object.entries(d.cfg.routes)) {
    if ((BUILTIN_ROUTES as readonly string[]).includes(name)) continue;
    routes.push(
      agentRoute(
        name,
        // Config validation has made sure an agent route has both.
        { description: r.description!, packs: r.packs!, mcp: r.mcp, triggers: r.triggers.map(trigger) },
        { runs: d.runs ?? (() => undefined), notifier: d.notifier, log: d.log },
      ),
    );
  }
  return routes;
}

/** Whether any configured route is an agent route: agent runs then start even without the O2 entry or routines. */
export const hasAgentRoutes = (cfg: Pick<Config, "routes">): boolean =>
  Object.keys(cfg.routes).some((n) => !(BUILTIN_ROUTES as readonly string[]).includes(n));
