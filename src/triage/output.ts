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

/**
 * How much of each field the Slack reply shows (render.ts cuts the rest with "…"); the record and the trace keep it
 * whole. Never validated: models count characters badly, and a sound answer rejected for a few characters too many
 * was lost twice in a row. Only what code relies on (required fields, enums, evidence ids) can reject a submit.
 */
export const SHOWN_CHARS = { state: 240, reason: 600, cause: 800, impact: 500, rule: 500, finding: 400, action: 400, who: 80, not_checked: 500, duplicate_of: 200 } as const;
/** Evidence lines and next actions the reply shows, first ones first. */
export const SHOWN_EVIDENCE = 5;
export const SHOWN_ACTIONS = 4;

const text = (description: string) => ({ type: "string", minLength: 1, description });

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
      state: text("Short: the state now, from its own query, apart from the onset: 'last evaluation firing' or 'normal since <time UTC>'."),
      reason: text("One or two sentences: why this verdict."),
      cause: text("Symptom ← finding ← cause, each link confirmed or inferred; or 'Undetermined' and the check that decides it. A few sentences at most."),
      impact: text("One or two sentences: who or what is affected, or 'none found'."),
      rule: text("One or two sentences: whether the rule's priority fits, and any noise or defect (or 'none found')."),
      evidence: {
        type: "array",
        minItems: 1,
        description: `The decisive results, first the most decisive, ${SHOWN_EVIDENCE} at most. \`id\` is the Evidence id printed before a tool result; never invent one.`,
        items: {
          type: "object",
          additionalProperties: false,
          required: ["id", "finding"],
          properties: { id: { type: "string", pattern: "^E[0-9]{1,3}$" }, finding: text("One sentence: what that result shows, with its numbers.") },
        },
      },
      next_actions: {
        type: "array",
        description: `The next steps, ${SHOWN_ACTIONS} at most, the most urgent first.`,
        items: {
          type: "object",
          additionalProperties: false,
          required: ["action", "who"],
          properties: { action: text("The action, in a sentence; for a command only a person can run, the command and what to look for."), who: text("A person on call, the service's owners, or the rule's owner.") },
        },
      },
      not_checked: text("One or two sentences: only what O2 can't reach or the budget didn't cover."),
      duplicate_of: text("With verdict duplicate: the alert that covers the same cause."),
      revision: { enum: ["kept", "revised", "overturned"], description: "Against the first look: kept, revised (details changed), or overturned (another verdict)." },
    },
  };
}

/** Built once: the run's validator is cached per schema object. */
export const FIRST_LOOK_SCHEMA = triageOutputSchema(false);
export const FULL_SCHEMA = triageOutputSchema(true);
