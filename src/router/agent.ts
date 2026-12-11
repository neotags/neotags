import type { Logger } from "pino";
import type { HistoryTurn, RunManager } from "../runs/index.js";
import { toMrkdwn } from "../skills/kb-ask/index.js";
import type { Notifier, Task } from "../task.js";
import { redact } from "../integrations/redact.js";
import type { Route, RouteContext } from "./routes.js";

/** A configured agent route (config `routes.<name>`): what the router reads, and what the run may use. */
export interface AgentRouteSpec {
  description: string;
  /** Skill packs in the run's system prompt, and the only ones it may run commands through. */
  packs: string[];
  /** The only MCP servers the run gets; none when empty. */
  mcp: string[];
  triggers: RegExp[];
}

/** Earlier thread messages a run gets as history: the latest, oldest first, within both caps. */
const HISTORY_TURNS = 20;
const HISTORY_CHARS = 8000;

/** The thread before the request, as turns: the bot's own messages are the assistant's, everyone else's the user's. */
export function threadHistory(c: RouteContext, task: Task): HistoryTurn[] {
  const turns: HistoryTurn[] = [];
  let left = HISTORY_CHARS;
  const before = c.messages.filter((m) => m.ts !== task.triggerTs).slice(-HISTORY_TURNS);
  for (const m of before.reverse()) {
    if (left <= 0) break;
    const mine = !!task.botUserId && m.userId === task.botUserId;
    const text = redact(mine ? m.text : `${m.userName}: ${m.text}`).text.slice(0, left);
    if (!text.trim()) continue;
    turns.push({ role: mine ? "assistant" : "user", content: text });
    left -= text.length;
  }
  return turns.reverse();
}

/**
 * A Slack request answered by an agent run with the route's skill packs: the model picks tools in a loop, behind the
 * tool and sandbox guards. The run gets only the route's MCP servers, as the service account, so a route reaches
 * nothing its configuration does not name.
 */
export function agentRoute(
  name: string,
  spec: AgentRouteSpec,
  deps: { runs: () => RunManager | undefined; notifier: Notifier; log: Logger },
): Route {
  return {
    name,
    kind: "agent",
    description: spec.description,
    triggers: spec.triggers,
    available: () => true,
    async run(task, c) {
      const say = (text: string) => deps.notifier.reply(task.reply, text);
      const runs = deps.runs();
      if (!runs) return say("That needs agent runs, and they are not started here (no LLM is configured).");
      const anchor = task.thread?.ts ?? task.triggerTs ?? task.id;
      const submitted = runs.submit({
        source: "slack",
        sessionId: `${task.reply.channel}:${anchor}`,
        user: task.actor.id,
        question: redact(task.text).text,
        history: threadHistory(c, task),
        packs: spec.packs,
        mcp: { only: spec.mcp },
      });
      if (!submitted.ok) {
        deps.log.info({ taskId: task.id, route: name, code: submitted.code }, "agent route not run");
        return say(
          submitted.code === "rate_limited"
            ? `You've reached the limit of questions per hour; try again in about ${Math.ceil(submitted.retryAfterSec / 60)} min.`
            : "I'm restarting; ask again in a minute.",
        );
      }
      if (task.triggerTs) {
        await deps.notifier.react(task.reply, task.triggerTs, "hourglass_flowing_sand").catch((err: unknown) => deps.log.warn({ err, taskId: task.id }, "reaction failed"));
      }
      const r = await submitted.run.result;
      deps.log.info({ taskId: task.id, route: name, run: r.id, state: r.state, steps: r.steps, toolCalls: r.toolCalls }, "agent route answered");
      await say(toMrkdwn(r.answer) || "I couldn't put an answer together.");
    },
  };
}
