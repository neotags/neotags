/** What a triage run delivers through submit_output; code renders it, the model never writes the Slack message. */
export interface TriageOutput {
  verdict: "real" | "false_positive" | "duplicate" | "unconfirmed";
  confidence: "high" | "medium" | "low";
  urgency: "act_now" | "watch" | "no_action";
  state: string;
  reason: string;
  cause: string;
  impact: string;
  rule: string;
  evidence: { id: string; finding: string }[];
  next_actions: { action: string; who: string }[];
  not_checked?: string;
  duplicate_of?: string;
  /** The full run's answer against the first look. */
  revision?: "kept" | "revised" | "overturned";
}

// Caps keep the reply readable without rejecting a sound answer: models count characters badly, and a first look
// whose submit_output is rejected twice for a few characters too many is lost (the reply's Slack blocks fit them all).
const text = (maxLength: number, description: string) => ({ type: "string", minLength: 1, maxLength, description });

/** JSON Schema of {@link TriageOutput}; `revision` is required of the full run only. */
export function triageOutputSchema(full: boolean): Record<string, unknown> {
  const required = ["verdict", "confidence", "urgency", "state", "reason", "cause", "impact", "rule", "evidence", "next_actions"];
  return {
    type: "object",
    additionalProperties: false,
    required: full ? [...required, "revision"] : required,
    properties: {
      verdict: { enum: ["real", "false_positive", "duplicate", "unconfirmed"], description: "The skill's verdict rules." },
      confidence: { enum: ["high", "medium", "low"] },
      urgency: { enum: ["act_now", "watch", "no_action"], description: "From the evidence, not from the alert's priority." },
      state: text(240, "The state now, from its own query, apart from the onset: 'last evaluation firing' or 'normal since <time UTC>'."),
      reason: text(600, "One or two sentences: why this verdict."),
      cause: text(800, "Symptom ← finding ← cause, each link confirmed or inferred; or 'Undetermined' and the check that decides it."),
      impact: text(500, "Who or what is affected, or 'none found'."),
      rule: text(500, "Whether the rule's priority fits, and any noise or defect (or 'none found')."),
      evidence: {
        type: "array",
        minItems: 1,
        maxItems: 5,
        description: "The decisive results, first the most decisive. `id` is the Evidence id printed before a tool result; never invent one.",
        items: {
          type: "object",
          additionalProperties: false,
          required: ["id", "finding"],
          properties: { id: { type: "string", pattern: "^E[0-9]{1,3}$" }, finding: text(400, "What that result shows, with its numbers.") },
        },
      },
      next_actions: {
        type: "array",
        maxItems: 4,
        items: {
          type: "object",
          additionalProperties: false,
          required: ["action", "who"],
          properties: { action: text(400, "The action; for a command only a person can run, the command and what to look for."), who: text(80, "A person on call, the service's owners, or the rule's owner.") },
        },
      },
      not_checked: text(500, "Only what O2 can't reach or the budget didn't cover."),
      duplicate_of: text(200, "With verdict duplicate: the alert that covers the same cause."),
      revision: { enum: ["kept", "revised", "overturned"], description: "Against the first look: kept, revised (details changed), or overturned (another verdict)." },
    },
  };
}

/** Built once: the run's validator is cached per schema object. */
export const FIRST_LOOK_SCHEMA = triageOutputSchema(false);
export const FULL_SCHEMA = triageOutputSchema(true);
