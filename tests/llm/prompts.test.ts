import { describe, expect, it } from "vitest";
import {
  buildIssueBrief,
  buildPatchUser,
  buildPlannerUser,
  buildRepoContext,
  isSubstantivePatch,
  PLANNER_SYSTEM,
  PATCH_SYSTEM,
  REPAIR_SYSTEM,
} from "../../src/llm/prompts.js";
import type { GithubComment, GithubIssue, GithubRepository } from "../../src/github/types.js";
import type { RepoMap } from "../../src/workspace/repoMap.js";
import type { PatchOutput, PlannerOutput } from "../../src/llm/schemas.js";

function repo(overrides: Partial<GithubRepository> = {}): GithubRepository {
  return {
    id: 1,
    name: "project",
    full_name: "acme/project",
    private: false,
    fork: false,
    archived: false,
    default_branch: "main",
    stargazers_count: 1_234,
    open_issues_count: 9,
    pushed_at: new Date().toISOString(),
    size: 2_000,
    language: "TypeScript",
    description: "A useful library",
    html_url: "https://github.com/acme/project",
    clone_url: "https://github.com/acme/project.git",
    license: { key: "mit", name: "MIT License", spdx_id: "MIT" },
    ...overrides,
  };
}

function issue(overrides: Partial<GithubIssue> = {}): GithubIssue {
  return {
    id: 5,
    number: 42,
    title: "Crash on empty config",
    body: "Running the CLI with an empty config throws.",
    state: "open",
    html_url: "https://github.com/acme/project/issues/42",
    url: "https://api.github.com/repos/acme/project/issues/42",
    repository_url: "https://api.github.com/repos/acme/project",
    labels: [{ name: "bug" }, { name: "good first issue" }],
    user: { login: "reporter", id: 1 },
    assignee: null,
    assignees: [],
    comments: 1,
    created_at: "2026-01-02T03:04:05Z",
    updated_at: "2026-01-03T03:04:05Z",
    closed_at: null,
    ...overrides,
  };
}

function comment(body = "I can reproduce this."): GithubComment {
  return {
    id: 1,
    body,
    user: { login: "maintainer", id: 2 },
    created_at: "2026-01-04T00:00:00Z",
    html_url: "https://github.com/acme/project/issues/42#issuecomment-1",
  };
}

function map(overrides: Partial<RepoMap> = {}): RepoMap {
  return {
    totalFiles: 40,
    totalBytes: 512 * 1024,
    files: ["src/index.ts", "src/config.ts", "tests/config.test.ts", "README.md"],
    tree: "src/\n  index.ts\n  config.ts\ntests/",
    languages: [{ language: "TypeScript", files: 30 }],
    contributing: "Please add tests.",
    prTemplate: "## Summary",
    ...overrides,
  } as RepoMap;
}

describe("buildIssueBrief", () => {
  it("includes repository, issue and discussion facts", () => {
    const brief = buildIssueBrief({ repo: repo(), issue: issue(), comments: [comment()] });
    expect(brief).toContain("acme/project");
    expect(brief).toContain("Issue #42 — Crash on empty config");
    expect(brief).toContain("Labels: bug, good first issue");
    expect(brief).toContain("@maintainer");
    expect(brief).toContain("MIT");
  });

  it("truncates an oversized issue body", () => {
    const brief = buildIssueBrief({
      repo: repo(),
      issue: issue({ body: "x".repeat(20_000) }),
      comments: [],
    });
    expect(brief).toContain("[issue body truncated]");
    expect(brief.length).toBeLessThan(20_000);
  });

  it("describes the verification command and commit style", () => {
    const brief = buildIssueBrief({
      repo: repo(),
      issue: issue(),
      comments: [],
      testPlan: {
        ecosystem: "node",
        command: "npm test",
        installRequired: true,
        evidence: ["package.json test script"],
        testFiles: [],
        confidence: "high",
      },
      commitStyle: { conventional: true, examples: ["fix(parser): handle empty input"] },
    });
    expect(brief).toContain("Verification: npm test");
    expect(brief).toContain("conventional commits");
  });
});

describe("buildRepoContext", () => {
  it("includes the tree, languages and guidelines by default", () => {
    const context = buildRepoContext(map());
    expect(context).toContain("40 tracked text files");
    expect(context).toContain("TypeScript (30)");
    expect(context).toContain("src/");
    expect(context).toContain("Please add tests.");
    expect(context).toContain("## Summary");
  });

  it("can omit the tree and guidelines", () => {
    const context = buildRepoContext(map(), { includeTree: false, includeGuidelines: false });
    expect(context).not.toContain("```");
    expect(context).not.toContain("Please add tests.");
    expect(context).not.toContain("## Pull request template");
  });

  it("lists top-level directories", () => {
    expect(buildRepoContext(map())).toContain("Top-level entries:");
  });
});

describe("user prompts", () => {
  const planner: PlannerOutput = {
    feasibility: "fixable",
    reason: "clear bug",
    summary: "empty config crashes",
    rootCause: "undefined dereference",
    approach: ["guard the config object"],
    filesToRead: ["src/config.ts"],
    searchQueries: ["config.root"],
    testPlan: "npm test",
    confidence: 0.8,
    risks: [],
  };

  it("planner prompt includes search results and guidance", () => {
    const prompt = buildPlannerUser({
      issueBrief: "BRIEF",
      repoContext: "CONTEXT",
      searchResults: "src/config.ts:12: config.root",
      recentCommits: "fix: initial",
      guidance: "prefer minimal changes",
    });
    expect(prompt).toContain("BRIEF");
    expect(prompt).toContain("## Search results");
    expect(prompt).toContain("## Recent commit subjects");
    expect(prompt).toContain("Operator guidance");
    expect(prompt).toContain("return the JSON plan");
  });

  it("patch prompt carries the plan, files and repair feedback", () => {
    const prompt = buildPatchUser({
      issueBrief: "BRIEF",
      plan: planner,
      repoContext: "CONTEXT",
      files: "FILE CONTENT",
      searchResults: "",
      attempt: 2,
      previousFeedback: "compile error",
    });
    expect(prompt).toContain("Feasibility: fixable");
    expect(prompt).toContain("1. guard the config object");
    expect(prompt).toContain("FILE CONTENT");
    expect(prompt).toContain("compile error");
    expect(prompt).toContain("patch attempt 2");
  });
});

describe("system prompts", () => {
  it("forbid weakening tests and adding credentials", () => {
    for (const prompt of [PLANNER_SYSTEM, PATCH_SYSTEM, REPAIR_SYSTEM]) {
      expect(prompt.toLowerCase()).toMatch(/test/);
    }
    expect(PATCH_SYSTEM).toMatch(/Never delete, skip, weaken/i);
    expect(PATCH_SYSTEM).toMatch(/credentials/i);
    expect(REPAIR_SYSTEM).toMatch(/environmental/i);
  });
});

describe("isSubstantivePatch", () => {
  const base: PatchOutput = {
    edits: [],
    newFiles: [],
    commitMessage: "",
    prTitle: "",
    prBody: "",
    testsAdded: false,
    confidence: 0.5,
    notes: "",
  };

  it("accepts real edits and new files", () => {
    expect(isSubstantivePatch({ ...base, edits: [{ path: "a.ts", find: "a", replace: "b", replaceAll: false, reason: "" }] })).toBe(true);
    expect(isSubstantivePatch({ ...base, newFiles: [{ path: "a.ts", content: "x", reason: "" }] })).toBe(true);
  });

  it("rejects no-op edits and empty patches", () => {
    expect(isSubstantivePatch(base)).toBe(false);
    expect(isSubstantivePatch({ ...base, edits: [{ path: "a.ts", find: "a", replace: "a", replaceAll: false, reason: "" }] })).toBe(false);
  });
});
