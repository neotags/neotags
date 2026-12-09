import { z } from "zod";
import { O2_ORG_ID } from "../config/index.js";

/** The message metadata event type O2 attaches to every alert post and edit of a `slack_app` destination. */
export const ALERT_EVENT_TYPE = "o2_alert";

const STATUSES = ["firing", "resolved", "deleted", "disabled"] as const;
export type AlertStatus = (typeof STATUSES)[number];

/** `event_payload` of `o2_alert` metadata, version 1 (docs/design/006-alert-triage.md §2). */
const payloadSchema = z.object({
  v: z.literal(1),
  org: z.string().regex(O2_ORG_ID),
  alert_id: z.string().min(1).max(64),
  alert_name: z.string().min(1).max(512),
  group_key: z.string().max(2048),
  group_labels: z.record(z.string().max(256), z.string().max(256)).prefault({}),
  firing_started_at: z.number().int().positive(),
  status: z.enum(STATUSES),
  priority: z.number().int().nullable().default(null),
  refire_count: z.number().int().nonnegative().default(0),
  base_url: z.url(),
});

/**
 * One alert post or edit, as the bot received it: where the message is and which firing it shows. `identity` says
 * where that comes from: `o2`, O2's `o2_alert` metadata (exact); `text`, the message text of a post without it
 * (src/triage/text.ts): then `alertId` is empty, `groupKey` is the normalized title and `firingStartedAt` the time
 * of the first post of the title in its window; `request`, a thread someone asked to triage that doesn't start
 * with an alert: `alertId` is empty, `groupKey` names the thread and `firingStartedAt` is its first message's time.
 */
export interface AlertEvent {
  identity: "o2" | "text" | "request";
  channel: string;
  /** The alert message's ts: its thread is where the triage goes. */
  ts: string;
  org: string;
  alertId: string;
  alertName: string;
  groupKey: string;
  groupLabels: Record<string, string>;
  /** Microseconds since the epoch, as O2 stores it. */
  firingStartedAt: number;
  status: AlertStatus;
  priority: number | null;
  refireCount: number;
  /** O2 web address, without a trailing slash. */
  baseUrl: string;
  /** `message_metadata_posted` (a new message) or `message_metadata_updated` (an edit). */
  edited: boolean;
}

/** The firing the event belongs to: O2's own identity of a firing, one triage per firing. */
export const firingKey = (e: Pick<AlertEvent, "org" | "alertId" | "groupKey" | "firingStartedAt">) =>
  `${e.org}/${e.alertId}/${e.groupKey}/${e.firingStartedAt}`;

/**
 * The alert event in a Slack `message_metadata_posted` / `message_metadata_updated` event, or undefined when it is
 * not one (another event type, another app's payload shape, a field out of range). Never throws: the payload comes
 * from whoever posted the message.
 */
export function parseAlertEvent(event: unknown): AlertEvent | undefined {
  if (typeof event !== "object" || event === null) return undefined;
  const e = event as Record<string, unknown>;
  const kind = e.type;
  if (kind !== "message_metadata_posted" && kind !== "message_metadata_updated") return undefined;
  const channel = e.channel_id;
  const ts = e.message_ts;
  const meta = e.metadata as { event_type?: unknown; event_payload?: unknown } | undefined;
  if (typeof channel !== "string" || typeof ts !== "string" || meta?.event_type !== ALERT_EVENT_TYPE) return undefined;
  const p = payloadSchema.safeParse(meta.event_payload);
  if (!p.success) return undefined;
  const d = p.data;
  return {
    identity: "o2",
    channel,
    ts,
    org: d.org,
    alertId: d.alert_id,
    alertName: d.alert_name,
    groupKey: d.group_key,
    groupLabels: d.group_labels,
    firingStartedAt: d.firing_started_at,
    status: d.status,
    priority: d.priority,
    refireCount: d.refire_count,
    baseUrl: d.base_url.replace(/\/+$/, ""),
    edited: kind === "message_metadata_updated",
  };
}

/**
 * Why an event that carries `o2_alert` metadata isn't an alert event (`parseAlertEvent` returns undefined): the
 * payload fields that fail, or a missing channel or ts. Undefined for events without `o2_alert` metadata (other
 * apps' messages, which are not ours to report) and for ones that parse.
 */
export function alertEventIssue(event: unknown): string | undefined {
  if (typeof event !== "object" || event === null) return undefined;
  const e = event as Record<string, unknown>;
  const meta = e.metadata as { event_type?: unknown; event_payload?: unknown } | undefined;
  if (meta?.event_type !== ALERT_EVENT_TYPE) return undefined;
  if (typeof e.channel_id !== "string" || typeof e.message_ts !== "string") return "no channel_id or message_ts";
  const p = payloadSchema.safeParse(meta.event_payload);
  return p.success ? undefined : p.error.issues.map((i) => `${i.path.join(".") || "payload"}: ${i.message}`).join("; ");
}
