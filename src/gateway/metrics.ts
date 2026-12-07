import type { RunManager } from "../runs/manager.js";
import type { Slots } from "../sandbox/slots.js";

// GET /metrics on the in-cluster port, in the Prometheus text format. Only counts under fixed labels: no session,
// user or question ever becomes a label.

export type SharedStateOp = "dedupe" | "session_lock" | "triage";

/** Shared-state (Redis) errors this process fell back on, by operation; the shared-state client counts them. */
export const sharedStateErrors: Record<SharedStateOp, number> = { dedupe: 0, session_lock: 0, triage: 0 };

export interface MetricsOptions {
  /** The `agent` pool: runs holding one of agent.concurrency.total. */
  runs: Pick<RunManager, "stats">;
  capacity: number;
  /** The `job` pool, jobsApi.concurrency; absent when jobsApi is off. Routine engine steps hold these slots too. */
  jobSlots?: Pick<Slots, "held" | "waiting" | "size">;
  draining: () => boolean;
}

/** Renders the metrics page on each call. */
export function createMetrics(o: MetricsOptions): () => string {
  return () => {
    const agent = o.runs.stats();
    const job = o.jobSlots ? { running: o.jobSlots.held, queued: o.jobSlots.waiting } : { running: 0, queued: 0 };
    const pools = [
      ["agent", agent, o.capacity],
      ["job", job, o.jobSlots?.size ?? 0],
    ] as const;
    return [
      "# HELP neotags_runs Runs on this Pod, by pool and state.",
      "# TYPE neotags_runs gauge",
      ...pools.flatMap(([pool, n]) => [`neotags_runs{pool="${pool}",state="running"} ${n.running}`, `neotags_runs{pool="${pool}",state="queued"} ${n.queued}`]),
      "# HELP neotags_run_capacity Run slots on this Pod, by pool.",
      "# TYPE neotags_run_capacity gauge",
      ...pools.map(([pool, , capacity]) => `neotags_run_capacity{pool="${pool}"} ${capacity}`),
      "# HELP neotags_draining 1 while this Pod is shutting down.",
      "# TYPE neotags_draining gauge",
      `neotags_draining ${o.draining() ? 1 : 0}`,
      "# HELP neotags_shared_state_errors_total Shared-state errors this Pod fell back on, by operation.",
      "# TYPE neotags_shared_state_errors_total counter",
      ...Object.entries(sharedStateErrors).map(([op, n]) => `neotags_shared_state_errors_total{op="${op}"} ${n}`),
      "",
    ].join("\n");
  };
}
