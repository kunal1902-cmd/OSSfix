import { describe, expect, it } from "vitest";
import { configSchema } from "../../src/config.js";
import {
  describeLinkedPullRequests,
  issueLabelNames,
  linkedPullRequestsFromTimeline,
  preflightIssue,
  type PreflightInput,
} from "../../src/github/issues.js";
import type { GithubIssue, GithubRepository, GithubTimelineEvent } from "../../src/github/types.js";

const config = configSchema.parse({});

function repo(overrides: Partial<GithubRepository> = {}): GithubRepository {
  return {
    id: 1,
    name: "project",
    full_name: "acme/project",
    private: false,
    fork: false,
    archived: false,
    default_branch: "main",
    stargazers_count: 500,
    open_issues_count: 10,
    pushed_at: new Date().toISOString(),
    size: 4_000,
    language: "TypeScript",
    description: null,
    html_url: "https://github.com/acme/project",
    clone_url: "https://github.com/acme/project.git",
    license: { key: "mit", name: "MIT License", spdx_id: "MIT" },
    ...overrides,
  };
}

function issue(overrides: Partial<GithubIssue> = {}): GithubIssue {
  return {
    id: 1,
    number: 7,
    title: "Crash on empty config",
    body: "Run the CLI with an empty config file and it crashes with a TypeError.",
    state: "open",
    html_url: "https://github.com/acme/project/issues/7",
    url: "https://api.github.com/repos/acme/project/issues/7",
    repository_url: "https://api.github.com/repos/acme/project",
    labels: [{ name: "bug" }],
    user: { login: "reporter", id: 1 },
    assignee: null,
    assignees: [],
    comments: 0,
    created_at: new Date().toISOString(),
    updated_at: new Date().toISOString(),
    closed_at: null,
    ...overrides,
  };
}

function input(overrides: Partial<PreflightInput> = {}): PreflightInput {
  return { config, repo: repo(), issue: issue(), linkedPullRequests: [], ...overrides };
}

describe("preflightIssue", () => {
  it("accepts a well-described open bug", () => {
    expect(preflightIssue(input())).toEqual({ ok: true });
  });

  it("blocks archived repositories even with --force", () => {
    expect(preflightIssue(input({ repo: repo({ archived: true }), force: true })).reason).toMatch(/archived/);
  });

  it("blocks pull requests and closed issues", () => {
    expect(
      preflightIssue(input({ issue: issue({ pull_request: { url: "x", html_url: "x", merged_at: null } }) })).reason,
    ).toMatch(/pull request/i);
    expect(preflightIssue(input({ issue: issue({ state: "closed" }), force: true })).reason).toMatch(/closed/);
  });

  it("blocks issues with an open linked PR", () => {
    const linked = issue({ number: 12, state: "open", pull_request: { url: "x", html_url: "x", merged_at: null } });
    const result = preflightIssue(input({ linkedPullRequests: [linked], force: true }));
    expect(result.ok).toBe(false);
    expect(result.reason).toContain("#12");
  });

  it("allows a closed linked PR to be ignored", () => {
    const linked = issue({ number: 12, state: "closed", pull_request: { url: "x", html_url: "x", merged_at: null } });
    expect(preflightIssue(input({ linkedPullRequests: [linked] })).ok).toBe(true);
  });

  it("requires a description unless forced", () => {
    expect(preflightIssue(input({ issue: issue({ body: "broken" }) })).reason).toMatch(/no description/);
    expect(preflightIssue(input({ issue: issue({ body: null }), force: true })).ok).toBe(true);
  });

  it("blocks hard labels unless forced", () => {
    const security = issue({ labels: [{ name: "Security" }] });
    expect(preflightIssue(input({ issue: security })).reason).toMatch(/security/);
    expect(preflightIssue(input({ issue: security, force: true })).ok).toBe(true);
  });

  it("blocks labels excluded by configuration", () => {
    const excluded = issue({ labels: [{ name: "stale" }] });
    expect(preflightIssue(input({ issue: excluded })).reason).toMatch(/excluded/);
    expect(preflightIssue(input({ issue: excluded, force: true })).ok).toBe(true);
  });

  it("blocks assigned issues unless allowed", () => {
    const assigned = issue({ assignees: [{ login: "someone", id: 2 }] });
    expect(preflightIssue(input({ issue: assigned })).reason).toMatch(/assigned/);
    expect(preflightIssue(input({ issue: assigned, allowAssigned: true })).ok).toBe(true);
    expect(preflightIssue(input({ issue: assigned, force: true })).ok).toBe(true);
  });

  it("ignores assignment when skipAssigned is disabled", () => {
    const off = configSchema.parse({ fix: { skipAssigned: false } });
    const assigned = issue({ assignees: [{ login: "someone", id: 2 }] });
    expect(preflightIssue({ config: off, repo: repo(), issue: assigned, linkedPullRequests: [] }).ok).toBe(true);
  });
});

describe("linkedPullRequestsFromTimeline", () => {
  it("collects cross-referenced pull requests once", () => {
    const pr = issue({
      number: 21,
      pull_request: { url: "x", html_url: "x", merged_at: null },
    });
    const events = [
      { event: "cross-referenced", source: { issue: pr } },
      { event: "cross-referenced", source: { issue: pr } },
      { event: "labeled" },
      { event: "connected", source: { issue: issue({ number: 22 }) } },
    ] as GithubTimelineEvent[];
    const found = linkedPullRequestsFromTimeline(events);
    expect(found.map((item) => item.number)).toEqual([21]);
  });

  it("handles an empty timeline", () => {
    expect(linkedPullRequestsFromTimeline([])).toEqual([]);
  });
});

describe("helpers", () => {
  it("reads label names from strings and objects", () => {
    expect(issueLabelNames(issue({ labels: ["bug", { name: "help wanted" }] }))).toEqual(["bug", "help wanted"]);
  });

  it("describes linked pull requests", () => {
    expect(describeLinkedPullRequests([])).toBe("none");
    expect(
      describeLinkedPullRequests([issue({ number: 3, state: "open" }), issue({ number: 4, state: "closed" })]),
    ).toBe("#3 (open), #4 (closed)");
  });
});
