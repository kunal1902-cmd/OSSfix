import { describe, expect, it } from "vitest";
import { analyseIssue, triageIsActionable } from "../../src/tasks/triage.js";

const bugReport = {
  title: "TypeError when parsing an empty config",
  body: [
    "Calling `loadConfig` with an empty file throws a TypeError.",
    "",
    "Steps to reproduce:",
    "1. Create an empty config.yaml",
    "2. Run the parser",
    "",
    "Expected: an empty object. Instead I get a crash.",
    "",
    "Version: 1.2.3",
    "",
    "```",
    "TypeError: Cannot read properties of undefined (reading 'root')",
    "```",
  ].join("\n"),
  labels: ["bug"],
};

describe("analyseIssue", () => {
  it("classifies a reproducible bug as fixable", () => {
    const triage = analyseIssue(bugReport);
    expect(triage.category).toBe("bug");
    expect(triage.missingInfo).toEqual([]);
    expect(triage.fixable).toBe(true);
    expect(triage.confidence).toBeGreaterThanOrEqual(0.5);
    expect(triage.reasoning).toContain("error output included");
    expect(triage.suggestedLabels).toContain("bug");
  });

  it("asks for missing reproduction details", () => {
    const triage = analyseIssue({
      title: "Something is broken",
      body: "The app does not work.",
      labels: [],
    });
    expect(triage.fixable).toBe(false);
    expect(triage.missingInfo).toContain("steps to reproduce");
    expect(triage.missingInfo).toContain("the expected behaviour");
    expect(triage.suggestedLabels).toContain("needs-repro");
    expect(triage.suggestedComment).toMatch(/missing details/);
  });

  it("routes documentation requests to the docs category", () => {
    const triage = analyseIssue({
      title: "Typo in the README",
      body: "The install section says `npm i` but should say `npm install`.",
      labels: [],
    });
    expect(triage.category).toBe("docs");
    expect(triage.difficulty).toBe("easy");
    expect(triage.suggestedLabels).toContain("documentation");
  });

  it("recognises maintenance work that a deterministic recipe can handle", () => {
    const triage = analyseIssue({
      title: "It would be nice if avahi added SPDX license headers",
      body: "It would be nice if avahi added SPDX license headers to all its source files.",
      labels: [],
    });
    expect(triage.category).toBe("maintenance");
    expect(triage.fixable).toBe(true);
    expect(triage.missingInfo).toEqual([]);
    expect(triage.suggestedLabels).toContain("maintenance");
    expect(triage.suggestedComment).toMatch(/deterministic edit/);
    expect(triageIsActionable(triage)).toBe(true);
  });

  it("does not treat questions as fixable work", () => {
    const triage = analyseIssue({
      title: "How do I configure the cache?",
      body: "Is there a way to set the cache directory?",
      labels: [],
    });
    expect(triage.category).toBe("question");
    expect(triage.fixable).toBe(false);
    expect(triageIsActionable(triage)).toBe(false);
  });

  it("marks architectural work as hard and blocks labelled issues", () => {
    const triage = analyseIssue({
      title: "Rewrite the scheduler to avoid the race condition",
      body: "The scheduler needs a full refactor.",
      labels: ["needs discussion"],
    });
    expect(triage.difficulty).toBe("hard");
    expect(triage.fixable).toBe(false);
    expect(triage.reasoning).toContain("labels: needs discussion");
  });

  it("reports a named file as a signal and lowers confidence when information is missing", () => {
    const triage = analyseIssue({
      title: "Crash in the parser",
      body: "`src/parser.ts` throws on input.",
      labels: [],
    });
    expect(triage.reasoning).toContain("file: src/parser.ts");
    expect(triage.confidence).toBeLessThan(0.8);
  });
});
