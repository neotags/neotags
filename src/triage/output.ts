/**
 * What a triage run delivers through submit_output; code renders it, the model never writes the Slack message. The
 * reply reads top down: the verdict and a short summary, then one line each for the problem, its cause and its
 * impact (and the rule, when it is at fault), the actions, and the evidence as numbered links to O2.
 */
export interface TriageOutput {
  verdict: "real" | "false_positive" | "duplicate" | "unconfirmed";
  confidence: "high" | "medium" | "low";
  urgency: "act_now" | "watch" | "no_action";
  state: string;
  summary: string;
  problem: string;
  cause: string;
  impact: string;
  /** Only when the rule's priority or expression is wrong, or it is noisy. */
  rule?: string;
  actions: { action: string; who: string }[];
  /** The results the text cites, each with a short label for the reply's references. */
  evidence: { id: string; label: string }[];
  /** The reasoning in full, for the record and evals; not shown. */
  detail?: string;
  duplicate_of?: string;
  /** The full run's answer against the first look. */
  revision?: "kept" | "revised" | "overturned";
}

/**
 * How much of each field the Slack reply shows (render.ts cuts the rest with "…"); the record and the trace keep it
 * whole. Never validated: models count characters badly, and a sound answer rejected for a few characters too many
 * was lost twice in a row. Only what code relies on (required fields, enums, evidence ids) can reject a submit.
 */
export const SHOWN_CHARS = { state: 160, summary: 500, problem: 400, cause: 500, impact: 300, rule: 300, action: 250, who: 80, label: 60, duplicate_of: 200 } as const;
/** Actions and references the reply shows, first ones first. */
export const SHOWN_ACTIONS = 3;
export const SHOWN_EVIDENCE = 8;

const text = (description: string) => ({ type: "string", minLength: 1, description });
const CITE = "Cite the results it rests on inline as [E<n>], e.g. [E3] or [E3][E5].";

/** JSON Schema of {@link TriageOutput}; `revision` is required of the full run only. */
export function triageOutputSchema(full: boolean): Record<string, unknown> {
  const required = ["verdict", "confidence", "urgency", "state", "summary", "problem", "cause", "impact", "actions", "evidence"];
  return {
    type: "object",
    additionalProperties: false,
    required: full ? [...required, "revision"] : required,
    properties: {
      verdict: { enum: ["real", "false_positive", "duplicate", "unconfirmed"], description: "The skill's verdict rules." },
      confidence: { enum: ["high", "medium", "low"] },
      urgency: { enum: ["act_now", "watch", "no_action"], description: "From the evidence, not from the alert's priority." },
      state: text("A few words, from its own query: 'still firing' or 'normal since <time UTC>'."),
      summary: text(`One or two plain sentences a person on call reads first: the conclusion and why. ${CITE}`),
      problem: text(`One sentence: what is wrong, on which object, since when, with the key number. ${CITE}`),
      cause: text(
        `One or two sentences: the cause, confirmed or inferred. If undetermined, say so, what was ruled out, and the one check that decides it. ${CITE}`,
      ),
      impact: text(`One sentence: who or what is affected, or that none was found. ${CITE}`),
      rule: text("Only when the rule is at fault: one sentence on its wrong priority, defect or noise. Leave it out when the rule fits."),
      actions: {
        type: "array",
        description: "Up to 3 next steps, the most urgent first; none when nothing needs doing.",
        items: {
          type: "object",
          additionalProperties: false,
          required: ["action", "who"],
          properties: {
            action: text("One short sentence; for a command only a person can run, the command."),
            who: text("A person on call, the service's owners, or the rule's owner."),
          },
        },
      },
      evidence: {
        type: "array",
        minItems: 1,
        description: "Every result the text cites, the most decisive first. `id` is the Evidence id printed before a tool result; never invent one.",
        items: {
          type: "object",
          additionalProperties: false,
          required: ["id", "label"],
          properties: {
            id: { type: "string", pattern: "^E[0-9]{1,3}$" },
            label: text("2 to 6 words naming what the result shows, e.g. 'etcd02 disk IO wait'."),
          },
        },
      },
      detail: text("Optional: the reasoning in full (findings with numbers, what was ruled out, what wasn't checked). Not shown in the reply; kept for review."),
      duplicate_of: text("With verdict duplicate: the alert that covers the same cause."),
      revision: { enum: ["kept", "revised", "overturned"], description: "Against the first look: kept, revised (details changed), or overturned (another verdict)." },
    },
  };
}

/** Built once: the run's validator is cached per schema object. */
export const FIRST_LOOK_SCHEMA = triageOutputSchema(false);
export const FULL_SCHEMA = triageOutputSchema(true);
