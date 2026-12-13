import { describe, expect, it } from "vitest";
import {
  editSchema,
  feasibilitySchema,
  patchSchema,
  plannerSchema,
  repairSchema,
  reviewSchema,
  triageSchema,
} from "../../src/llm/schemas.js";

describe("feasibilitySchema", () => {
  it("normalises case and whitespace", () => {
    expect(feasibilitySchema.parse("  FIXABLE ")).toBe("fixable");
    expect(feasibilitySchema.parse("Out-Of-Scope")).toBe("out-of-scope");
  });

  it("falls back to needs-info for unknown values", () => {
    expect(feasibilitySchema.parse("maybe later")).toBe("needs-info");
  });
});

describe("plannerSchema", () => {
  it("fills defaults for missing fields", () => {
    const plan = plannerSchema.parse({ feasibility: "fixable" });
    expect(plan.approach).toEqual([]);
    expect(plan.filesToRead).toEqual([]);
    expect(plan.confidence).toBe(0.5);
    expect(plan.summary).toBe("");
  });

  it("clamps confidence and normalises paths", () => {
    const plan = plannerSchema.parse({
      feasibility: "fixable",
      confidence: 4.2,
      filesToRead: ["src\\parser.ts", "./src/config.ts"],
    });
    expect(plan.confidence).toBe(1);
    expect(plan.filesToRead).toEqual(["src/parser.ts", "src/config.ts"]);

    expect(plannerSchema.parse({ feasibility: "fixable", confidence: "-3" }).confidence).toBe(0);
    expect(plannerSchema.parse({ feasibility: "fixable", confidence: "not-a-number" }).confidence).toBe(0.5);
  });

  it("caps list lengths and drops trivial search queries", () => {
    const plan = plannerSchema.parse({
      feasibility: "fixable",
      approach: Array.from({ length: 20 }, (_, index) => `step ${index}`),
      searchQueries: ["", "x", "parse config file", "  spaced query  "],
    });
    expect(plan.approach).toHaveLength(10);
    expect(plan.searchQueries).toEqual(["parse config file", "spaced query"]);
  });
});

describe("patchSchema", () => {
  it("normalises edit paths and defaults replaceAll", () => {
    const patch = patchSchema.parse({
      edits: [{ path: ".\\src\\a.ts", find: "a", replace: "b" }],
    });
    expect(patch.edits[0]).toMatchObject({ path: "src/a.ts", replaceAll: false });
    expect(patch.newFiles).toEqual([]);
    expect(patch.testsAdded).toBe(false);
  });

  it("rejects empty find strings", () => {
    const result = patchSchema.safeParse({ edits: [{ path: "a.ts", find: "", replace: "b" }] });
    expect(result.success).toBe(false);
  });

  it("rejects an empty new file body", () => {
    expect(editSchema.safeParse({ path: "a", find: "x", replace: "" }).success).toBe(true);
    expect(patchSchema.safeParse({ newFiles: [{ path: "a.ts", content: "" }] }).success).toBe(false);
  });

  it("caps edits and new files", () => {
    const patch = patchSchema.parse({
      edits: Array.from({ length: 40 }, (_, index) => ({ path: `f${index}.ts`, find: "a", replace: "b" })),
      newFiles: Array.from({ length: 10 }, (_, index) => ({ path: `n${index}.ts`, content: "x" })),
    });
    expect(patch.edits).toHaveLength(20);
    expect(patch.newFiles).toHaveLength(6);
  });
});

describe("repairSchema", () => {
  it("extends the patch contract with diagnostics", () => {
    const repair = repairSchema.parse({
      diagnosis: "missing import",
      environmental: true,
      edits: [{ path: "src/a.ts", find: "a", replace: "b" }],
    });
    expect(repair.environmental).toBe(true);
    expect(repair.diagnosis).toBe("missing import");
    expect(repair.edits).toHaveLength(1);
  });
});

describe("triageSchema", () => {
  it("normalises category and difficulty", () => {
    const triage = triageSchema.parse({ category: "BUG", difficulty: "SMALL", fixable: true });
    expect(triage.category).toBe("bug");
    expect(triage.difficulty).toBe("small");
    expect(triage.suggestedLabels).toEqual([]);
  });

  it("falls back on unknown enums", () => {
    const triage = triageSchema.parse({ category: "chore", difficulty: "huge" });
    expect(triage.category).toBe("other");
    expect(triage.difficulty).toBe("medium");
  });

  it("caps suggested labels and missing-info questions", () => {
    const triage = triageSchema.parse({
      category: "bug",
      missingInfo: Array.from({ length: 12 }, (_, index) => `q${index}`),
      suggestedLabels: Array.from({ length: 10 }, (_, index) => `l${index}`),
    });
    expect(triage.missingInfo).toHaveLength(8);
    expect(triage.suggestedLabels).toHaveLength(6);
  });
});

describe("reviewSchema", () => {
  it("normalises the verdict and finding severities", () => {
    const review = reviewSchema.parse({
      verdict: "Request-Changes",
      findings: [{ severity: "CRITICAL", title: "boom", line: "12.6" }],
    });
    expect(review.verdict).toBe("request-changes");
    expect(review.findings[0]).toMatchObject({ severity: "critical", line: 13 });
  });

  it("coerces unusable line numbers to zero", () => {
    const review = reviewSchema.parse({
      verdict: "comment",
      findings: [{ severity: "minor", line: "somewhere" }],
    });
    expect(review.findings[0]?.line).toBe(0);
  });
});
