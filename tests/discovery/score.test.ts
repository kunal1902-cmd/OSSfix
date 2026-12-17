import { describe, expect, it } from "vitest";
import { buildIssueQuery, normaliseRepoName, normaliseSearchQuery, scoreIssue } from "../../src/discovery/index.js";
import { configSchema } from "../../src/config.js";
import type { GithubIssue, GithubRepository } from "../../src/github/types.js";

const config = configSchema.parse({});

function makeRepo(overrides: Partial<GithubRepository> = {}): GithubRepository {
  return {
    id: 1,
    name: "project",
    full_name: "acme/project",
    private: false,
    fork: false,
    archived: false,
    default_branch: "main",
    stargazers_count: 4_000,
    open_issues_count: 20,
    pushed_at: new Date().toISOString(),
    size: 12_000,
    language: "TypeScript",
    description: "A useful library",
    html_url: "https://github.com/acme/project",
    clone_url: "https://github.com/acme/project.git",
    license: { key: "mit", name: "MIT License", spdx_id: "MIT" },
    ...overrides,
  };
}

function makeIssue(overrides: Partial<GithubIssue> = {}): GithubIssue {
  return {
    id: 10,
    number: 42,
    title: "Crash when parsing an empty config file",
    body:
      "Steps to reproduce:\n1. Run the CLI with an empty config.\n2. Observe the crash.\n\n" +
      "Expected behavior: a clear error message.\nActual behavior: TypeError: cannot read properties of undefined.\n" +
      "```\nTypeError: Cannot read properties of undefined (reading 'root')\n```\nVersion: 1.2.3",
    state: "open",
    html_url: "https://github.com/acme/project/issues/42",
    url: "https://api.github.com/repos/acme/project/issues/42",
    repository_url: "https://api.github.com/repos/acme/project",
    labels: [{ name: "bug" }, { name: "good first issue" }],
    user: { login: "reporter", id: 5 },
    assignee: null,
    assignees: [],
    comments: 3,
    created_at: new Date(Date.now() - 5 * 86_400_000).toISOString(),
    updated_at: new Date(Date.now() - 1 * 86_400_000).toISOString(),
    closed_at: null,
    ...overrides,
  };
}

describe("buildIssueQuery", () => {
  it("includes safety qualifiers", () => {
    const query = buildIssueQuery({ label: "good first issue", language: "typescript", maxAgeDays: 30 });
    expect(query).toContain("is:issue");
    expect(query).toContain("is:open");
    expect(query).toContain("no:assignee");
    expect(query).toContain("-linked:pr");
    expect(query).toContain('label:"good first issue"');
    expect(query).toContain("language:typescript");
    expect(query).toMatch(/created:>=\d{4}-\d{2}-\d{2}/);
  });

  it("omits the assignee constraint when asked", () => {
    expect(buildIssueQuery({ requireNoAssignee: false })).not.toContain("no:assignee");
  });

  it("appends extra qualifiers", () => {
    expect(buildIssueQuery({ extra: "comments:>2" })).toContain("comments:>2");
  });
});

describe("normaliseSearchQuery", () => {
  it("adds the qualifiers GitHub requires for a raw query", () => {
    const query = normaliseSearchQuery('label:"good first issue" language:go archived:false');
    expect(query).toBe('is:issue is:open label:"good first issue" language:go archived:false');
  });

  it("leaves a query that already selects issues and state alone", () => {
    const raw = "is:issue is:open label:bug";
    expect(normaliseSearchQuery(raw)).toBe(raw);
    expect(normaliseSearchQuery("is:pr is:closed label:bug")).toBe("is:pr is:closed label:bug");
  });

  it("adds only the state when the query already selects issues", () => {
    expect(normaliseSearchQuery("is:issue label:bug")).toBe("is:open is:issue label:bug");
  });

  it("ignores surrounding whitespace", () => {
    expect(normaliseSearchQuery("  label:bug  ")).toBe("is:issue is:open label:bug");
    expect(normaliseSearchQuery("   ")).toBe("");
  });
});

describe("scoreIssue", () => {
  it("scores a well-described bug highly", () => {
    const { score, reasons } = scoreIssue(makeIssue(), makeRepo(), config);
    expect(score).toBeGreaterThan(50);
    expect(score).toBeLessThanOrEqual(100);
    expect(reasons).toContain("good first issue");
    expect(reasons).toContain("bug label");
  });

  it("penalises feature requests and questions", () => {
    const bug = scoreIssue(makeIssue(), makeRepo(), config).score;
    const feature = scoreIssue(
      makeIssue({
        title: "Feature request: add support for YAML configs",
        labels: [{ name: "enhancement" }],
        body: "It would be nice if the project supported YAML configuration files. Design discussion welcome.",
      }),
      makeRepo(),
      config,
    ).score;
    expect(feature).toBeLessThan(bug);
  });

  it("rewards active repositories and recent issues", () => {
    const active = scoreIssue(makeIssue(), makeRepo(), config).score;
    const stale = scoreIssue(
      makeIssue({ created_at: new Date(Date.now() - 400 * 86_400_000).toISOString() }),
      makeRepo({ pushed_at: new Date(Date.now() - 200 * 86_400_000).toISOString() }),
      config,
    ).score;
    expect(active).toBeGreaterThan(stale);
  });

  it("never returns a score outside 0..100", () => {
    const tiny = makeRepo({ stargazers_count: 0 });
    const empty = makeIssue({ title: "question", body: "", comments: 30 });
    const { score } = scoreIssue(empty, tiny, config);
    expect(score).toBeGreaterThanOrEqual(0);
    expect(score).toBeLessThanOrEqual(100);
  });
});

describe("normaliseRepoName", () => {
  it("accepts URLs and shorthand", () => {
    expect(normaliseRepoName("https://github.com/acme/project.git")).toBe("acme/project");
    expect(normaliseRepoName("acme/project")).toBe("acme/project");
  });
});
