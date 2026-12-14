import { describe, expect, it } from "vitest";
import type { ReviewInput } from "../../src/tasks/review.js";
import { linkedIssueNumber, renderReviewMarkdown, reviewDiff } from "../../src/tasks/review.js";

const description = "Fixes #12\n\nHandles an empty config without crashing; covered by a new test.";

function input(files: ReviewInput["files"], body = description): ReviewInput {
  return { title: "Fix the parser", body, files };
}

const source = {
  filename: "src/parser.ts",
  status: "modified" as const,
  additions: 2,
  deletions: 1,
  patch: "@@ -1,3 +1,4 @@\n function parse(input) {\n+  if (!input) return {};\n   return JSON.parse(input);\n }",
};

const test = {
  filename: "tests/parser.test.ts",
  status: "modified" as const,
  additions: 3,
  deletions: 0,
  patch: "@@ -0,0 +1,3 @@\n+it(\"handles empty input\", () => {\n+  expect(parse(\"\")).toEqual({});\n+});",
};

describe("reviewDiff", () => {
  it("accepts a focused change that includes a test", () => {
    const review = reviewDiff(input([source, test]));
    expect(review.verdict).toBe("comment");
    expect(review.findings).toEqual([]);
    expect(review.testGaps).toEqual([]);
    expect(review.positives).toContain("tests were added or updated");
  });

  it("requests changes when credentials are added", () => {
    const review = reviewDiff(
      input([
        test,
        {
          filename: "src/config.ts",
          status: "modified",
          additions: 1,
          deletions: 0,
          patch: "@@ -0,0 +1 @@\n+const key = \"sk-proj-0123456789abcdefghijklmnop\";",
        },
      ]),
    );
    expect(review.verdict).toBe("request-changes");
    expect(review.findings[0]?.severity).toBe("critical");
    expect(review.summary).toMatch(/critical/);
    expect(review.findings).toHaveLength(1);
  });

  it("reports missing tests, debug output and skipped tests", () => {
    const review = reviewDiff(
      input([
        {
          filename: "src/parser.ts",
          status: "modified",
          additions: 3,
          deletions: 0,
          patch: "@@ -0,0 +1,3 @@\n+console.log(input);\n+it.only(\"focus\", () => {});\n+// TODO: handle null",
        },
      ]),
    );
    expect(review.testGaps).toContain("source files changed but no test file was added or updated");
    expect(review.findings.map((finding) => finding.severity)).toContain("major");
    expect(review.findings.some((finding) => finding.title.includes("debug statement"))).toBe(true);
    expect(review.findings.some((finding) => finding.title.includes("focused or skipped"))).toBe(true);
    expect(review.findings.some((finding) => finding.title.includes("TODO"))).toBe(true);
  });

  it("flags a PR without a linked issue or description", () => {
    const review = reviewDiff(input([source, test], ""));
    expect(review.findings.some((finding) => finding.title.includes("does not link an issue"))).toBe(true);
    expect(review.findings.some((finding) => finding.title.includes("description"))).toBe(true);
  });

  it("flags very large changes", () => {
    const files = Array.from({ length: 31 }, (_, index) => ({
      filename: `src/file-${index}.ts`,
      status: "modified" as const,
      additions: 1,
      deletions: 0,
      patch: "@@ -0,0 +1 @@\n+export const value = 1;",
    }));
    const review = reviewDiff(input(files));
    expect(review.findings.some((finding) => finding.title.includes("large change"))).toBe(true);
  });
});

describe("linkedIssueNumber", () => {
  it("reads common closing keywords", () => {
    expect(linkedIssueNumber("Fixes #123")).toBe(123);
    expect(linkedIssueNumber("closes: #7")).toBe(7);
    expect(linkedIssueNumber("Resolved #9")).toBe(9);
    expect(linkedIssueNumber("no link here")).toBeNull();
    expect(linkedIssueNumber(undefined)).toBeNull();
  });
});

describe("renderReviewMarkdown", () => {
  it("includes the verdict, findings and disclaimer", () => {
    const review = reviewDiff(input([source]));
    const markdown = renderReviewMarkdown(review, "Fix the parser");
    expect(markdown).toContain("## Review: Fix the parser");
    expect(markdown).toContain("**Verdict:** Comments");
    expect(markdown).toContain("### Test gaps");
    expect(markdown).toContain("_Automated review by ossfix's rule set.");
  });
});
