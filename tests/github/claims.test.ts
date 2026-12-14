import { mkdtemp, rm } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { claimIssue, pruneClaims, releaseClaim, CLAIM_MARKER, RELEASE_MARKER } from "../../src/github/claims.js";
import type { GithubClient } from "../../src/github/client.js";
import { listClaims, recordPullRequest, setClaim } from "../../src/state/store.js";

const dirs: string[] = [];

async function stateDir(): Promise<string> {
  const dir = await mkdtemp(path.join(os.tmpdir(), "ossfix-claim-"));
  dirs.push(dir);
  return dir;
}

afterEach(async () => {
  await Promise.all(dirs.splice(0).map((dir) => rm(dir, { recursive: true, force: true })));
});

interface FakeCalls {
  comments: string[];
  assigned: string[][];
  unassigned: string[][];
}

function fakeClient(calls: FakeCalls): GithubClient {
  let id = 1;
  return {
    createIssueComment: async (_owner: string, _repo: string, _number: number, body: string) => {
      calls.comments.push(body);
      return { id: id++, body, user: null, created_at: new Date().toISOString(), html_url: `https://example.test/comment/${id}` };
    },
    addAssignees: async (_owner: string, _repo: string, _number: number, assignees: string[]) => {
      calls.assigned.push(assignees);
      return {};
    },
    removeAssignees: async (_owner: string, _repo: string, _number: number, assignees: string[]) => {
      calls.unassigned.push(assignees);
      return {};
    },
  } as unknown as GithubClient;
}

function calls(): FakeCalls {
  return { comments: [], assigned: [], unassigned: [] };
}

describe("claimIssue", () => {
  it("posts a marked comment and records the claim", async () => {
    const dir = await stateDir();
    const client = calls();
    const record = await claimIssue({
      client: fakeClient(client),
      stateDir: dir,
      repo: "acme/app",
      number: 12,
      login: "bot-user",
      hours: 6,
    });
    expect(client.comments[0]).toContain(CLAIM_MARKER);
    expect(client.comments[0]).toContain("**6 hours**");
    expect(record.expiresAt > record.claimedAt).toBe(true);
    expect(await listClaims(dir)).toHaveLength(1);
  });

  it("assigns the issue only when asked", async () => {
    const dir = await stateDir();
    const client = calls();
    const record = await claimIssue({
      client: fakeClient(client),
      stateDir: dir,
      repo: "acme/app",
      number: 13,
      login: "bot-user",
      hours: 1,
      assign: true,
    });
    expect(client.assigned).toEqual([["bot-user"]]);
    expect(record.assigned).toBe(true);
  });

  it("reuses an unexpired claim instead of posting twice", async () => {
    const dir = await stateDir();
    const client = calls();
    const fake = fakeClient(client);
    await claimIssue({ client: fake, stateDir: dir, repo: "acme/app", number: 14, login: "bot", hours: 2 });
    await claimIssue({ client: fake, stateDir: dir, repo: "acme/app", number: 14, login: "bot", hours: 2 });
    expect(client.comments).toHaveLength(1);
  });
});

describe("releaseClaim", () => {
  it("unassigns and posts a release note", async () => {
    const dir = await stateDir();
    const client = calls();
    const fake = fakeClient(client);
    const record = await claimIssue({
      client: fake,
      stateDir: dir,
      repo: "acme/app",
      number: 15,
      login: "bot",
      hours: 1,
      assign: true,
    });
    await releaseClaim({ client: fake, stateDir: dir, claim: record, reason: "tests failed" });
    expect(client.unassigned).toEqual([["bot"]]);
    expect(client.comments.some((body) => body.includes(RELEASE_MARKER))).toBe(true);
    expect(await listClaims(dir)).toHaveLength(0);
  });
});

describe("pruneClaims", () => {
  it("releases only expired claims without a pull request", async () => {
    const dir = await stateDir();
    const client = calls();
    const fake = fakeClient(client);
    const past = new Date(Date.now() - 3_600_000).toISOString();
    const future = new Date(Date.now() + 3_600_000).toISOString();

    await setClaim(dir, {
      repo: "acme/app",
      number: 1,
      login: "bot",
      commentId: 9,
      commentUrl: "",
      claimedAt: past,
      expiresAt: past,
      assigned: false,
    });
    await setClaim(dir, {
      repo: "acme/app",
      number: 2,
      login: "bot",
      commentId: 10,
      commentUrl: "",
      claimedAt: past,
      expiresAt: past,
      assigned: false,
    });
    await setClaim(dir, {
      repo: "acme/app",
      number: 3,
      login: "bot",
      commentId: 11,
      commentUrl: "",
      claimedAt: new Date().toISOString(),
      expiresAt: future,
      assigned: false,
    });
    // #2 already has a PR, so its claim is fulfilled and must not be released.
    await recordPullRequest(dir, {
      repo: "acme/app",
      number: 77,
      url: "https://github.com/acme/app/pull/77",
      issueNumber: 2,
      issueUrl: "https://github.com/acme/app/issues/2",
      runId: "run",
      draft: true,
      title: "fix",
    });

    const report = await pruneClaims({ client: fake, stateDir: dir, apply: false });
    expect(report.released).toBe(0);
    expect(report.fulfilled).toBe(1);
    expect(report.kept).toBe(2);

    const applied = await pruneClaims({ client: fake, stateDir: dir, apply: true });
    expect(applied.released).toBe(1);
    expect(client.comments.filter((body) => body.includes(RELEASE_MARKER))).toHaveLength(1);
    const remaining = await listClaims(dir);
    expect(remaining.map((claim) => claim.number)).toEqual([3]);
  });

  it("keeps a claim when the release note cannot be posted", async () => {
    const dir = await stateDir();
    const past = new Date(Date.now() - 3_600_000).toISOString();
    await setClaim(dir, {
      repo: "acme/app",
      number: 4,
      login: "bot",
      commentId: 12,
      commentUrl: "",
      claimedAt: past,
      expiresAt: past,
      assigned: false,
    });
    const failing = {
      createIssueComment: async () => {
        throw new Error("403 Resource not accessible by integration");
      },
    } as unknown as GithubClient;

    const report = await pruneClaims({ client: failing, stateDir: dir, apply: true });
    expect(report.released).toBe(0);
    expect(report.entries[0]?.action).toBe("kept");
    expect(report.entries[0]?.error).toMatch(/release note/);
    expect(await listClaims(dir)).toHaveLength(1);
  });
});
