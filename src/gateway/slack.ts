import { App, ExpressReceiver, SocketModeReceiver } from "@slack/bolt";
import type { Logger } from "pino";
import type { Config } from "../config/index.js";
import { authorize } from "../guardrails/policy.js";
import type { Router } from "../router/index.js";
import { createSlackReader, type SlackReader, type SlackWebApi } from "../tools/slack.js";
import { ALERT_EVENT_TYPE, alertEventIssue, parseAlertEvent, type AlertEvent } from "../triage/event.js";
import type { FollowUp } from "../triage/followup.js";
import { TRIAGE_COMMAND, type EventVia, type TriageCommand } from "../triage/service.js";
import { parseAlertMessage, type AlertMessage } from "../triage/text.js";
import type { Notifier, ReplyTarget, Task } from "../task.js";
import { Dedupe, type EventDedupe } from "./dedupe.js";
import { isDmMessage, type MaybeDm } from "./dm.js";
import { Inflight } from "./inflight.js";
import { stripMention } from "./mention.js";
import { boltLogger, superviseSocket } from "./socket.js";

/** Bolt's event types omit `files`, but a mention or DM posted with an upload carries them. */
const fileCount = (e: object) => (e as { files?: unknown[] }).files?.length ?? 0;

export interface SlackDeps {
  notifier: Notifier;
  slack: SlackReader;
}

/** Alert triage's entry points (src/triage/service.ts); read on each event, since triage starts after the gateway. */
export interface TriageHooks {
  onAlert(e: AlertEvent, via?: EventVia): Promise<void>;
  onMessage(m: AlertMessage, via?: EventVia): Promise<void>;
  onCommand(c: TriageCommand): Promise<void>;
  /** True when the thread has a triage and the follow-up is the service's; false leaves the mention a task. */
  onFollowUp(f: FollowUp): Promise<boolean>;
  onRate(value: string, user: string, where: { channel: string; messageTs?: string }): Promise<string | undefined>;
}

export function createSlack(
  cfg: Config,
  log: Logger,
  makeRouter: (d: SlackDeps) => Router,
  dedupe: EventDedupe = new Dedupe(),
  triage: () => TriageHooks | undefined = () => undefined,
) {
  const health = (_req: unknown, res: { writeHead(c: number): unknown; end(b: string): unknown }) => {
    res.writeHead(200);
    res.end("ok");
  };
  const logger = boltLogger(log);
  let app: App;
  let socket: ReturnType<typeof superviseSocket> | undefined;
  let onFatal: (err: unknown) => void = () => {};
  if (cfg.slack.mode === "socket") {
    // Outbound WebSocket: Slack delivers events and interactivity over it, so nothing is exposed for them. The
    // receiver's HTTP server (installerOptions.port, started with the first connect) serves only /healthz.
    const receiver = new SocketModeReceiver({
      appToken: cfg.secrets.slackAppToken!,
      logger,
      // superviseSocket reconnects instead (see there); one try per attempt so its backoff is the only one, and a
      // timeout because apps.connections.open has none and a black-holed request would stall reconnecting.
      autoReconnectEnabled: false,
      installerOptions: { port: cfg.slack.port, clientOptions: { retryConfig: { retries: 0 }, timeout: 10_000 } },
      customRoutes: [{ path: "/healthz", method: ["GET"], handler: health }],
    });
    app = new App({ token: cfg.secrets.slackBotToken, receiver, logger });
    socket = superviseSocket({
      client: receiver.client,
      log,
      first: () => app.start(),
      onFatal: (err) => onFatal(err),
    });
  } else {
    const receiver = new ExpressReceiver({
      signingSecret: cfg.secrets.slackSigningSecret!,
      endpoints: "/slack/events",
      logger,
    });
    receiver.router.get("/healthz", (_req, res) => void res.status(200).send("ok"));
    app = new App({ token: cfg.secrets.slackBotToken, receiver, logger });
  }
  let started = false;
  let stopped = false;

  const notifier: Notifier = {
    async reply(t: ReplyTarget, text: string, blocks?: unknown[]) {
      await app.client.chat.postMessage({
        channel: t.channel,
        thread_ts: t.threadTs,
        text,
        ...(blocks && { blocks: blocks as never }),
      });
    },
    async react(t: ReplyTarget, ts: string, emoji: string) {
      await app.client.reactions.add({ channel: t.channel, timestamp: ts, name: emoji });
    },
  };
  const slack = createSlackReader(app.client as unknown as SlackWebApi, { token: cfg.secrets.slackBotToken });
  const router = makeRouter({ notifier, slack });
  const inflight = new Inflight();

  /** Best-effort Slack call: log and swallow so one failed post never becomes an unhandled rejection. */
  const safely = async (what: string, fn: () => Promise<void>, ctx: object) => {
    try {
      await fn();
    } catch (err) {
      log.warn({ err, what, ...ctx }, "slack call failed");
    }
  };

  /** A message event ready to be authorized and routed: channel mention or 1:1 DM. */
  interface Incoming {
    eventId: string;
    user: string;
    channel: string;
    ts: string;
    threadTs?: string;
    text: string;
    files?: number;
    dm?: boolean;
  }

  /**
   * Shared pipeline for `app_mention` and DM `message` events. DMs skip the channel allowlist: each
   * user's DM has its own D-channel id, so `slack.allowedChannels` (channel ids) could never match.
   * The user allowlist applies to both.
   */
  const runTask = async (input: Incoming) => {
    const { eventId, user, channel, ts } = input;
    await inflight.track(
      (async () => {
        const reply: ReplyTarget = {
          kind: "slack",
          channel,
          threadTs: input.threadTs ?? ts,
        };
        const decision = authorize(
          { allowedChannels: input.dm ? [] : cfg.slack.allowedChannels, allowedUsers: cfg.slack.allowedUsers },
          channel,
          user,
        );
        if (!decision.ok) {
          // Quiet 🚫 reaction instead of a public message: no channel noise, no hint to outsiders.
          log.info({ eventId, user, channel, reason: decision.reason, ...(input.dm && { dm: true }) }, "denied");
          await safely("react", () => notifier.react(reply, ts, "no_entry_sign"), { eventId });
          return;
        }

        const task: Task = {
          id: eventId,
          source: "slack",
          actor: { id: user },
          text: input.text,
          reply,
          triggerTs: ts,
          ...(input.threadTs && { thread: { ts: input.threadTs } }),
          ...(input.files && { files: input.files }),
          ...(input.dm && { dm: true }),
        };
        log.info({ taskId: task.id, user, channel, ...(input.dm && { dm: true }) }, "task received");
        try {
          await router.handle(task);
        } catch (err) {
          log.error({ err, taskId: task.id }, "task failed");
          // Let a retry of this event run again instead of dropping it as a duplicate.
          await dedupe.forget(eventId);
          await safely(
            "reply",
            () => notifier.reply(reply, "Something went wrong handling that. It has been logged."),
            { eventId },
          );
        }
      })(),
    );
  };

  app.event("app_mention", async ({ event, body, context }) => {
    // Bolt acks the request (HTTP response or socket envelope) itself; the work below runs after the 3s window is safe.
    const eventId = (body as { event_id?: string }).event_id ?? `${event.channel}:${event.ts}`;
    const user = event.user;
    if (!user || !context.botUserId) return;
    const text = stripMention(event.text, context.botUserId);
    // In a thread of a triage channel the triage service answers first: `@bot triage` triages the thread's alert, and
    // anything else in a thread it triaged is a follow-up to that triage. Every other mention is a task.
    const command = TRIAGE_COMMAND.exec(text);
    const hooks = triage();
    const threadTs = event.thread_ts && event.thread_ts !== event.ts ? event.thread_ts : undefined;
    const inTriage = !!(hooks && threadTs && cfg.triage.channels.includes(event.channel));
    if (await dedupe.isDuplicate(eventId)) {
      if (inTriage) log.info({ type: "app_mention", eventId, retry: context.retryNum, channel: event.channel, ts: threadTs, user }, "triage: slack event delivered again");
      return;
    }

    if (inTriage && hooks && threadTs) {
      const decision = authorize({ allowedChannels: cfg.slack.allowedChannels, allowedUsers: cfg.slack.allowedUsers }, event.channel, user);
      if (!decision.ok) {
        log.info({ eventId, user, channel: event.channel, reason: decision.reason }, "denied");
        await safely("react", () => notifier.react({ kind: "slack", channel: event.channel, threadTs }, event.ts, "no_entry_sign"), { eventId });
        return;
      }
      log.info({ type: "app_mention", eventId, retry: context.retryNum, channel: event.channel, ts: threadTs, user, ...(!command && { followUp: true }) }, "triage: slack event");
      if (command) {
        const c: TriageCommand = { channel: event.channel, threadTs, ts: event.ts, user, again: !!command[1] };
        await safely("triage", () => hooks.onCommand(c), { eventId });
        return;
      }
      const f: FollowUp = { channel: event.channel, threadTs, ts: event.ts, user, text, botUserId: context.botUserId };
      const taken = await hooks.onFollowUp(f).catch((err: unknown) => {
        log.warn({ err, what: "triage follow-up", eventId }, "slack call failed");
        return false;
      });
      if (taken) return;
    }

    await runTask({
      eventId,
      user,
      channel: event.channel,
      ts: event.ts,
      ...(event.thread_ts && { threadTs: event.thread_ts }),
      text,
      files: fileCount(event),
    });
  });

  // 1:1 messages to the app's Messages tab arrive as `message.im` (no @mention) and become tasks. Channel and group
  // messages (message.channels / .groups) never do: alert triage reads other bots' top-level posts (triage.textAlerts);
  // Bolt drops this app's own.
  app.event("message", async ({ event, body, context }) => {
    const e = event as unknown as MaybeDm;
    if (!isDmMessage(e)) {
      const hooks = triage();
      const alert = hooks ? parseAlertMessage(event) : undefined;
      if (!hooks || !alert) return;
      const eventId = (body as { event_id?: string }).event_id ?? `message:${alert.channel}:${alert.ts}`;
      const via: EventVia = { type: "message", eventId, ...(context.retryNum !== undefined && { retry: context.retryNum }) };
      // Layer 1 of a triage's trail: Slack delivered the post. Only in triage channels: other bots' posts elsewhere
      // are no concern of triage.
      const inTriage = cfg.triage.channels.includes(alert.channel);
      if (inTriage) log.info({ ...via, channel: alert.channel, ts: alert.ts, botId: alert.botId }, "triage: slack event");
      if (await dedupe.isDuplicate(eventId)) {
        if (inTriage) log.info({ ...via, channel: alert.channel, ts: alert.ts }, "triage: slack event delivered again");
        return;
      }
      await safely("triage", () => hooks.onMessage(alert, via), { eventId });
      return;
    }
    const eventId = (body as { event_id?: string }).event_id ?? `${e.channel}:${e.ts}`;
    if (await dedupe.isDuplicate(eventId)) return;

    await runTask({
      eventId,
      user: e.user,
      channel: e.channel,
      ts: e.ts,
      ...(e.thread_ts && { threadTs: e.thread_ts }),
      text: context.botUserId ? stripMention(e.text, context.botUserId) : e.text,
      files: fileCount(e),
      dm: true,
    });
  });

  // O2's alert posts and their edits carry `o2_alert` message metadata (docs/design/006-alert-triage.md §2); the app
  // subscribes to that event type only. Not a task: triage posts its own reply (src/triage/), after its own checks.
  for (const type of ["message_metadata_posted", "message_metadata_updated"] as const) {
    app.event(type, async ({ event, body, context }) => {
      const hooks = triage();
      if (!hooks) return;
      const raw = event as { channel_id?: string; message_ts?: string; metadata?: { event_type?: string } };
      // Only o2_alert events are ours; another app's metadata is no concern of the bot's.
      if (raw.metadata?.event_type !== ALERT_EVENT_TYPE) return;
      const eventId = (body as { event_id?: string }).event_id ?? `${type}:${raw.channel_id}:${raw.message_ts}`;
      const via: EventVia = { type, eventId, ...(context.retryNum !== undefined && { retry: context.retryNum }) };
      // Layer 1 of a triage's trail: Slack delivered the post's metadata event.
      log.info({ ...via, channel: raw.channel_id, ts: raw.message_ts }, "triage: slack event");
      const alert = parseAlertEvent(event);
      if (!alert) {
        log.warn({ ...via, channel: raw.channel_id, ts: raw.message_ts, issue: alertEventIssue(event) }, "triage: o2_alert event not read");
        return;
      }
      if (await dedupe.isDuplicate(eventId)) {
        log.info({ ...via, channel: alert.channel, ts: alert.ts }, "triage: slack event delivered again");
        return;
      }
      await safely("triage", () => hooks.onAlert(alert, via), { eventId });
    });
  }

  // Triage rating buttons. Not `<skill>:<action>`: no skill behind them. Only in triage channels.
  app.action(/^triage\.rate\.(up|down)$/, async ({ ack, action, body, respond }) => {
    await ack();
    const hooks = triage();
    const channel = (body as { channel?: { id?: string } }).channel?.id;
    if (!hooks || !channel || !cfg.triage.channels.includes(channel)) return;
    const messageTs = (body as { message?: { ts?: string } }).message?.ts;
    const value = (action as { value?: string }).value ?? "";
    try {
      const text = await hooks.onRate(value, body.user.id, { channel, ...(messageTs && { messageTs }) });
      if (text) await safely("respond", () => respond({ response_type: "ephemeral", replace_original: false, text }).then(() => {}), { action: "triage.rate" });
    } catch (err) {
      log.error({ err }, "triage rating failed");
    }
  });

  // Button clicks (e.g. Undo). Action ids are `<skill>:<action>`; the same allowlists apply.
  app.action(/^[a-z][a-z0-9-]*:[a-z0-9_-]+$/i, async ({ ack, action, body, respond }) => {
    await ack();
    const value = (action as { value?: string }).value ?? "";
    const actionId = (action as { action_id: string }).action_id;
    const channel = (body as { channel?: { id?: string } }).channel?.id;
    const user = body.user.id;
    if (!channel) return;
    const decision = authorize(
      { allowedChannels: cfg.slack.allowedChannels, allowedUsers: cfg.slack.allowedUsers },
      channel,
      user,
    );
    if (!decision.ok) {
      await safely("respond", () => respond({ response_type: "ephemeral", replace_original: false, text: `Sorry, ${decision.reason}.` }).then(() => {}), { actionId });
      return;
    }
    await inflight.track(
      (async () => {
        try {
          const text = await router.handleAction(actionId, value, { id: user }, channel);
          if (text) await safely("respond", () => respond({ replace_original: true, text }).then(() => {}), { actionId });
        } catch (err) {
          log.error({ err, actionId }, "action failed");
          await safely("respond", () => respond({ response_type: "ephemeral", replace_original: false, text: "That didn't work. It has been logged." }).then(() => {}), { actionId });
        }
      })(),
    );
  });

  return {
    app,
    /**
     * Starts receiving. Socket mode does not wait for Slack: the connection is retried in the background (a Slack
     * outage must not hold up the process or the O2 entry), and `fatal` is called if Slack refuses the app token.
     */
    async start(fatal: (err: unknown) => void) {
      if (stopped) return;
      started = true;
      onFatal = fatal;
      if (socket) socket.start();
      else await app.start(cfg.slack.port);
    },
    /** Stops receiving new events; safe before start (a signal during startup). */
    async stop() {
      stopped = true;
      socket?.stop();
      if (started) await app.stop();
    },
    drain: (timeoutMs: number) => inflight.drain(timeoutMs),
  };
}
