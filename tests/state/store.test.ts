import { mkdtemp, rm } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import {
  countIssuesToday,
  countPrsToday,
  getIssueRecord,
  issueKey,
  loadState,
  recordIssueAttempt,
  recordPullRequest,
  stateSummary,
  updateState,
  withStateLock,
} from "../../src/state/store.js";

const dirs: string[] = [];

async function stateDir(): Promise<string> {
  const dir = await mkdtemp(path.join(os.tmpdir(), "ossfix-state-"));
  dirs.push(dir);
  return dir;
}

afterEach(async () => {
  await Promise.all(dirs.splice(0).map((dir) => rm(dir, { recursive: true, force: true })));
});

const issue = {
  repo: "acme/project",
  number: 7,
  title: "Crash on empty input",
  url: "https://github.com/acme/project/issues/7",
};

describe("issue records", () => {
  it("tracks attempts and status", async () => {
    const dir = await stateDir();
    await recordIssueAttempt(dir, { ...issue, status: "attempted" });
    const second = await recordIssueAttempt(dir, { ...issue, status: "failed", reason: "tests failed" });
    expect(second.attempts).toBe(2);
    expect(second.status).toBe("failed");
    expect(second.reason).toBe("tests failed");
    expect(await countIssuesToday(dir)).toBe(2);
    expect((await getIssueRecord(dir, "acme/project", 7))?.attempts).toBe(2);
    expect(await getIssueRecord(dir, "acme/project", 8)).toBeNull();
  });

  it("preserves PR details across later attempts", async () => {
    const dir = await stateDir();
    await recordIssueAttempt(dir, {
      ...issue,
      status: "pr-opened",
      prUrl: "https://github.com/acme/project/pull/9",
      prNumber: 9,
      branch: "ossfix/7-fix",
    });
    const record = await recordIssueAttempt(dir, { ...issue, status: "failed" });
    expect(record.prUrl).toBe("https://github.com/acme/project/pull/9");
    expect(record.branch).toBe("ossfix/7-fix");
  });

  it("uses case-insensitive keys", async () => {
    const dir = await stateDir();
    await recordIssueAttempt(dir, { ...issue, status: "attempted" });
    expect(issueKey("ACME/Project", 7)).toBe(issueKey("acme/project", 7));
    expect(await getIssueRecord(dir, "ACME/PROJECT", 7)).not.toBeNull();
  });
});

describe("pull request records", () => {
  it("records PRs and counts them for today", async () => {
    const dir = await stateDir();
    await recordPullRequest(dir, {
      repo: "acme/project",
      number: 9,
      url: "https://github.com/acme/project/pull/9",
      issueNumber: 7,
      issueUrl: issue.url,
      runId: "run-1",
      draft: true,
      title: "Fix crash",
    });
    expect(await countPrsToday(dir)).toBe(1);
    const state = await loadState(dir);
    expect(state.pullRequests[0]?.number).toBe(9);
    expect(state.pullRequests[0]?.draft).toBe(true);
  });
});

describe("state helpers", () => {
  it("summarises statuses", async () => {
    const dir = await stateDir();
    await recordIssueAttempt(dir, { ...issue, status: "attempted" });
    await recordIssueAttempt(dir, { ...issue, number: 8, status: "failed" });
    await recordIssueAttempt(dir, { ...issue, number: 9, status: "failed" });
    const summary = await stateSummary(dir);
    expect(summary.issues).toBe(3);
    expect(summary.byStatus.failed).toBe(2);
    expect(summary.today.issues).toBe(3);
  });

  it("serialises concurrent updates without losing writes", async () => {
    const dir = await stateDir();
    await Promise.all(
      Array.from({ length: 5 }, (_, index) =>
        recordIssueAttempt(dir, { ...issue, number: index + 1, status: "attempted" }),
      ),
    );
    const state = await loadState(dir);
    expect(Object.keys(state.issues)).toHaveLength(5);
  });

  it("returns the mutator result and persists", async () => {
    const dir = await stateDir();
    const result = await updateState(dir, (state) => {
      state.login = "octocat";
      return 42;
    });
    expect(result).toBe(42);
    expect((await loadState(dir)).login).toBe("octocat");
  });

  it("releases the lock even when the callback throws", async () => {
    const dir = await stateDir();
    await expect(
      withStateLock(dir, async () => {
        throw new Error("boom");
      }),
    ).rejects.toThrow("boom");
    // A second lock acquisition would hang if the first one leaked.
    await expect(withStateLock(dir, async () => "ok")).resolves.toBe("ok");
  });
});
