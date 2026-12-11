import type { Logger } from "pino";
import type { ScriptedSkill, SkillAction, SkillContext } from "../skills/types.js";
import type { Notifier, Task } from "../task.js";
import type { SlackMessage } from "../integrations/slack.js";
import type { FollowUp } from "../triage/followup.js";
import { TRIAGE_COMMAND, type TriageCommand } from "../triage/service.js";

/**
 * What handles a route: a scripted skill (code drives, one-shot LLM calls), alert triage (code that starts agent
 * runs), or a configured agent run with its skill packs (the model drives).
 */
export type RouteKind = "scripted" | "triage" | "agent";

/** What the router knows about where a request was posted; read once, before any route is chosen. */
export interface RouteContext {
  channel: string;
  dm: boolean;
  /** The thread's messages, oldest first; empty outside a thread or when Slack refused the read. Untrusted. */
  messages: SlackMessage[];
  /** Files uploaded with the request, or else shared anywhere in its thread. */
  files: number;
  /** A thread of a channel in `triage.channels`. */
  triageChannel: boolean;
  /** The thread has a triage reply of this bot. */
  boundTriage: boolean;
  /** The thread's first message is an O2 alert post (`o2_alert` metadata). */
  alertRoot: boolean;
}

export interface Route {
  /** Stable id; also the Slack action-id prefix (`<name>:<action>`). */
  name: string;
  kind: RouteKind;
  /** One line the router LLM uses to decide when this route applies. */
  description: string;
  /** Checked against the whole request before the LLM, in registry order; a match skips the LLM. */
  triggers: RegExp[];
  /** Whether the route can be chosen here at all; one that can't is neither offered nor matched. */
  available(c: RouteContext): boolean;
  /** Whether the LLM may choose it here, when available; default yes. False keeps it to its triggers. */
  offered?(c: RouteContext): boolean;
  /** Receives questions no other route claims, instead of "none" (the first available one that says so). */
  defaultFor?(c: RouteContext): boolean;
  /** `match` is the trigger's match when a trigger chose the route. */
  run(task: Task, c: RouteContext, match?: RegExpExecArray): Promise<void>;
  /** Handle a button click; the returned text replaces the original message. */
  onAction?(action: SkillAction): Promise<string | undefined>;
}

/** A configured trigger: the whole request (after the mention), case-insensitive, trailing punctuation allowed. */
export function trigger(source: string): RegExp {
  return new RegExp(`^\\s*(?:${source})[\\s.!?]*$`, "i");
}

/** Built-in triggers, before the configured ones (routes.<name>.triggers). */
export const DEFAULT_TRIGGERS: Partial<Record<string, string[]>> = {
  "kb-collect": ["record(?: this| it| this thread| the thread)?", "save (?:this|it|this thread) to (?:the )?kb"],
};

/** A scripted skill as a route. Its context is built per request; without one (no LLM) the skill can't run. */
export function scriptedRoute(skill: ScriptedSkill, context: () => SkillContext | undefined, triggers: RegExp[], notifier: Notifier): Route {
  return {
    name: skill.name,
    kind: "scripted",
    description: skill.description,
    triggers,
    available: () => true,
    ...(skill.defaultForQuestions && { defaultFor: (c: RouteContext) => !c.boundTriage }),
    async run(task) {
      const ctx = context();
      if (!ctx) return notifier.reply(task.reply, "That skill is not available right now: its dependencies are not configured.");
      await skill.run(task, ctx);
    },
    ...(skill.onAction && {
      async onAction(action: SkillAction) {
        const ctx = context();
        return ctx ? skill.onAction!(action, ctx) : undefined;
      },
    }),
  };
}

/** Alert triage's mention handlers (src/triage/service.ts); read on each request, since triage starts after the router. */
export interface TriageRouteHooks {
  onCommand(c: TriageCommand): Promise<void>;
  /** True when the thread has a triage and the follow-up was taken. */
  onFollowUp(f: FollowUp): Promise<boolean>;
}

/**
 * `triage` (triage this thread now) and `triage-followup` (a question about the thread's triage). Both only in a thread
 * of a triage channel, with triage running; the follow-up only once the thread is bound to a triage, where it takes
 * the questions no other route claims.
 */
export function triageRoutes(hooks: () => TriageRouteHooks | undefined, notifier: Notifier, log: Logger): Route[] {
  const where = (task: Task) => ({ eventId: task.id, channel: task.reply.channel, ts: task.thread?.ts, user: task.actor.id });
  return [
    {
      name: "triage",
      kind: "triage",
      description:
        "Start an investigation of the alert or issue this thread reports, with OpenObserve logs, metrics and alert history, and post a verdict (e.g. 'triage this', 'look into this alert').",
      triggers: [TRIAGE_COMMAND],
      available: (c) => c.triageChannel && !!hooks(),
      // In a triaged thread a question is a follow-up; a new triage there takes the `triage again` command.
      offered: (c) => !c.boundTriage,
      async run(task) {
        const h = hooks();
        if (!h || !task.thread || !task.triggerTs) return;
        log.info({ type: "app_mention", ...where(task) }, "triage: slack event");
        await h.onCommand({ channel: task.reply.channel, threadTs: task.thread.ts, ts: task.triggerTs, user: task.actor.id, again: !!TRIAGE_COMMAND.exec(task.text)?.[1] });
      },
    },
    {
      name: "triage-followup",
      kind: "triage",
      description: "A question or remark about this thread's triage or its alert (cause, impact, evidence, what to check next).",
      triggers: [],
      available: (c) => c.triageChannel && c.boundTriage && !!hooks(),
      defaultFor: (c) => c.boundTriage,
      async run(task) {
        const h = hooks();
        if (!h || !task.thread || !task.triggerTs || !task.botUserId) return;
        log.info({ type: "app_mention", ...where(task), followUp: true }, "triage: slack event");
        const taken = await h.onFollowUp({
          channel: task.reply.channel,
          threadTs: task.thread.ts,
          ts: task.triggerTs,
          user: task.actor.id,
          text: task.text,
          botUserId: task.botUserId,
        });
        if (!taken) await notifier.reply(task.reply, "I couldn't find this thread's triage to follow up on. `triage again` runs a new one.");
      },
    },
  ];
}
