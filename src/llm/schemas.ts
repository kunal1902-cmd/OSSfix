import { z } from "zod";

/** Lower-case + trim a model-produced string before validating an enum. */
function normalizedEnum<const T extends readonly [string, ...string[]]>(values: T, fallback: T[number]) {
  return z
    .string()
    .transform((value) => value.trim().toLowerCase())
    .pipe(z.enum(values))
    .catch(fallback);
}

const confidenceSchema = z
  .union([z.number(), z.string()])
  .transform((value) => {
    const number = typeof value === "string" ? Number(value) : value;
    if (!Number.isFinite(number)) return 0.5;
    return Math.max(0, Math.min(1, number));
  })
  .catch(0.5);

function pathSchema() {
  return z
    .string()
    .min(1)
    .transform((value) => value.replace(/\\/g, "/").replace(/^\.\//, "").trim());
}

export const feasibilitySchema = normalizedEnum(
  ["fixable", "needs-info", "out-of-scope", "already-fixed", "not-a-bug"],
  "needs-info",
);

export const plannerSchema = z.object({
  feasibility: feasibilitySchema,
  reason: z.string().default(""),
  summary: z.string().default(""),
  rootCause: z.string().default(""),
  approach: z.array(z.string()).default([]).transform((items) => items.slice(0, 10)),
  filesToRead: z
    .array(z.string())
    .default([])
    .transform((items) => items.slice(0, 12).map((item) => item.replace(/\\/g, "/").replace(/^\.\//, "").trim()).filter(Boolean)),
  searchQueries: z
    .array(z.string())
    .default([])
    .transform((items) =>
      items
        .slice(0, 8)
        .map((query) => query.trim())
        .filter((query) => query.length >= 2),
    ),
  testPlan: z.string().default(""),
  confidence: confidenceSchema,
  risks: z.array(z.string()).default([]).transform((items) => items.slice(0, 6)),
});
export type PlannerOutput = z.infer<typeof plannerSchema>;

export const editSchema = z.object({
  path: pathSchema(),
  find: z.string().min(1),
  replace: z.string(),
  replaceAll: z.boolean().default(false),
  reason: z.string().default(""),
});

export const newFileSchema = z.object({
  path: pathSchema(),
  content: z.string().min(1),
  reason: z.string().default(""),
});

export const patchSchema = z.object({
  edits: z.array(editSchema).default([]).transform((items) => items.slice(0, 20)),
  newFiles: z.array(newFileSchema).default([]).transform((items) => items.slice(0, 6)),
  commitMessage: z.string().default(""),
  prTitle: z.string().default(""),
  prBody: z.string().default(""),
  testsAdded: z.boolean().default(false),
  confidence: confidenceSchema,
  notes: z.string().default(""),
});
export type PatchOutput = z.infer<typeof patchSchema>;

export const repairSchema = patchSchema.extend({
  diagnosis: z.string().default(""),
  environmental: z.boolean().default(false),
});
export type RepairOutput = z.infer<typeof repairSchema>;

export const triageSchema = z.object({
  category: normalizedEnum(
    ["bug", "feature", "docs", "question", "performance", "security", "refactor", "test", "other"],
    "other",
  ),
  difficulty: normalizedEnum(["small", "medium", "large"], "medium"),
  fixable: z.boolean().default(false),
  confidence: confidenceSchema,
  summary: z.string().default(""),
  missingInfo: z.array(z.string()).default([]).transform((items) => items.slice(0, 8)),
  suggestedLabels: z.array(z.string()).default([]).transform((items) => items.slice(0, 6)),
  suggestedComment: z.string().default(""),
  reasoning: z.string().default(""),
});
export type TriageOutput = z.infer<typeof triageSchema>;

export const reviewFindingSchema = z.object({
  path: z.string().default(""),
  line: z.union([z.number(), z.string()]).transform((value) => {
    const number = typeof value === "string" ? Number(value) : value;
    return Number.isFinite(number) ? Math.max(0, Math.round(number)) : 0;
  }).catch(0),
  severity: normalizedEnum(["critical", "major", "minor", "nit"], "minor"),
  title: z.string().default(""),
  detail: z.string().default(""),
  suggestion: z.string().default(""),
});

export const reviewSchema = z.object({
  verdict: normalizedEnum(["approve", "comment", "request-changes"], "comment"),
  summary: z.string().default(""),
  findings: z.array(reviewFindingSchema).default([]).transform((items) => items.slice(0, 25)),
  testGaps: z.array(z.string()).default([]).transform((items) => items.slice(0, 8)),
  positives: z.array(z.string()).default([]).transform((items) => items.slice(0, 6)),
});
export type ReviewOutput = z.infer<typeof reviewSchema>;
