import type { GithubClient } from "../github/client.js";
import { describeGithubError } from "../github/client.js";
import { linkedPullRequestsFromTimeline } from "../github/issues.js";
import type { GithubTimelineEvent } from "../github/types.js";
import { logger as defaultLogger, type Logger } from "../logger.js";
import { UserError, errorMessage } from "../util/errors.js";
import {
  deleteClaim,
  getClaim,
  issueKey,
  listClaims,
  loadState,
  setClaim,
  type ClaimRecord,
} from "../state/store.js";

export const CLAIM_MARKER = "<!-- ossfix-claim -->";
export const RELEASE_MARKER = "<!-- ossfix-claim-release -->";

export function claimCommentBody(input: { hours: number; login: string }): string {
  return [
    CLAIM_MARKER,
    `I'm preparing a fix for this issue with ossfix and expect to open a pull request within **${input.hours} hours**.`,
    "If you are already working on it, please say so and I'll step back.",
    `If no pull request appears, the claim is released automatically (by @${input.login}).`,
  ].join("\n");
}

export interface ClaimOptions {
  client: GithubClient;
  stateDir: string;
  repo: string;
  number: number;
  login: string;
  hours: number;
  assign?: boolean;
  signal?: AbortSignal;
  logger?: Logger;
}

function expiresAt(hours: number, from = new Date()): string {
  return new Date(from.getTime() + hours * 3_600_000).toISOString();
}

/**
 * Post a visible claim and record it locally so it can be released when the
 * run does not produce a pull request.
 */
export async function claimIssue(options: ClaimOptions): Promise<ClaimRecord> {
  const logger = options.logger ?? defaultLogger;
  const existing = await getClaim(options.stateDir, options.repo, options.number);
  if (existing && new Date(existing.expiresAt).getTime() > Date.now()) {
    logger.debug(`reusing existing claim until ${existing.expiresAt}`);
    return existing;
  }

  const [owner, repoName] = options.repo.split("/");
  if (!owner || !repoName) throw new Error(`invalid repository name: ${options.repo}`);

  const comment = await options.client.createIssueComment(
    owner,
    repoName,
    options.number,
    claimCommentBody({ hours: options.hours, login: options.login }),
    options.signal,
  );

  let assigned = false;
  if (options.assign) {
    try {
      await options.client.addAssignees(owner, repoName, options.number, [options.login], options.signal);
      assigned = true;
    } catch (error) {
      logger.warn(`claim posted, but the issue could not be assigned: ${describeGithubError(error)}`);
    }
  }

  const record: ClaimRecord = {
    repo: options.repo,
    number: options.number,
    login: options.login,
    commentId: comment.id,
    commentUrl: comment.html_url ?? "",
    claimedAt: new Date().toISOString(),
    expiresAt: expiresAt(options.hours),
    assigned,
  };
  await setClaim(options.stateDir, record);
  logger.info(`Claimed ${options.repo}#${options.number} for ${options.hours}h`);
  return record;
}

/** Remove the claim: drop the assignment and post a short release note. */
export async function releaseClaim(input: {
  client: GithubClient;
  stateDir: string;
  claim: ClaimRecord;
  reason: string;
  signal?: AbortSignal;
  logger?: Logger;
}): Promise<void> {
  const logger = input.logger ?? defaultLogger;
  const [owner, repoName] = input.claim.repo.split("/");
  if (owner && repoName) {
    if (input.claim.assigned) {
      try {
        await input.client.removeAssignees(owner, repoName, input.claim.number, [input.claim.login], input.signal);
      } catch (error) {
        logger.debug(`could not remove the assignee: ${describeGithubError(error)}`);
      }
    }
    if (input.claim.commentId > 0) {
      try {
        await input.client.createIssueComment(
          owner,
          repoName,
          input.claim.number,
          [
            RELEASE_MARKER,
            `Releasing this claim: ${input.reason}.`,
            "Nothing was pushed. Anyone is welcome to pick this up.",
          ].join("\n"),
          input.signal,
        );
      } catch (error) {
        // Keep the record so `prune --apply` can retry instead of quietly
        // abandoning a public claim comment.
        throw new Error(
          `could not post the release note on ${input.claim.repo}#${input.claim.number}: ${describeGithubError(error)}`,
        );
      }
    }
  }
  await deleteClaim(input.stateDir, input.claim.repo, input.claim.number);
  logger.info(`Released claim on ${input.claim.repo}#${input.claim.number}`);
}

export interface PruneEntry {
  repo: string;
  number: number;
  expiresAt: string;
  expired: boolean;
  fulfilled: boolean;
  action: "released" | "kept" | "fulfilled";
  /** Set when releasing failed and the claim was kept for a later retry. */
  error?: string;
}

/** Release expired claims that never produced a pull request. */
export async function pruneClaims(options: {
  client: GithubClient;
  stateDir: string;
  apply: boolean;
  now?: Date;
  signal?: AbortSignal;
  logger?: Logger;
}): Promise<{ entries: PruneEntry[]; released: number; kept: number; fulfilled: number }> {
  const logger = options.logger ?? defaultLogger;
  const now = options.now ?? new Date();
  const state = await loadState(options.stateDir);

  const entries: PruneEntry[] = [];
  let released = 0;
  let kept = 0;
  let fulfilled = 0;

  for (const claim of await listClaims(options.stateDir)) {
    const pr = state.pullRequests.find(
      (record) => issueKey(record.repo, record.issueNumber) === issueKey(claim.repo, claim.number),
    );
    if (pr) {
      if (options.apply) await deleteClaim(options.stateDir, claim.repo, claim.number);
      entries.push({
        repo: claim.repo,
        number: claim.number,
        expiresAt: claim.expiresAt,
        expired: false,
        fulfilled: true,
        action: "fulfilled",
      });
      fulfilled++;
      continue;
    }

    const expired = new Date(claim.expiresAt).getTime() <= now.getTime();
    if (expired && options.apply) {
      try {
        await releaseClaim({
          client: options.client,
          stateDir: options.stateDir,
          claim,
          reason: `the ${Math.round((now.getTime() - new Date(claim.claimedAt).getTime()) / 3_600_000)}h window expired without a pull request`,
          signal: options.signal,
          logger,
        });
      } catch (error) {
        entries.push({
          repo: claim.repo,
          number: claim.number,
          expiresAt: claim.expiresAt,
          expired: true,
          fulfilled: false,
          action: "kept",
          error: errorMessage(error),
        });
        kept++;
        continue;
      }
      entries.push({
        repo: claim.repo,
        number: claim.number,
        expiresAt: claim.expiresAt,
        expired: true,
        fulfilled: false,
        action: "released",
      });
      released++;
      continue;
    }

    entries.push({
      repo: claim.repo,
      number: claim.number,
      expiresAt: claim.expiresAt,
      expired,
      fulfilled: false,
      action: "kept",
    });
    kept++;
  }

  return { entries, released, kept, fulfilled };
}

/**
 * A claim found on GitHub rather than in the local state file. Local state is
 * per-machine, so an interrupted run or a second checkout can leave a claim
 * behind that `prune` would never see.
 */
export interface AssignedClaimEntry {
  repo: string;
  number: number;
  title: string;
  url: string;
  /** When the authenticated account was assigned, from the issue timeline. */
  assignedAt: string;
  ageHours: number;
  expired: boolean;
  linkedPullRequests: number[];
  action: "released" | "kept" | "fulfilled" | "skipped";
  /** Why the entry was skipped or left alone. */
  note?: string;
  /** Set when releasing failed and the assignment was left in place. */
  error?: string;
}

export interface AssignedClaimScan {
  repo: string;
  hours: number;
  entries: AssignedClaimEntry[];
  released: number;
  kept: number;
  fulfilled: number;
}

interface AssignmentState {
  at: string;
  released: boolean;
}

const HOUR_MS = 3_600_000;

/** Latest assign/unassign event for one account. */
function lastAssignment(events: GithubTimelineEvent[], login: string): AssignmentState | null {
  let at: string | null = null;
  let released = false;
  for (const event of events) {
    if (event.event !== "assigned" && event.event !== "unassigned") continue;
    if (!event.created_at) continue;
    if (event.assignee?.login?.toLowerCase() !== login.toLowerCase()) continue;
    if (event.event === "assigned") {
      at = event.created_at;
      released = false;
    } else {
      at ??= event.created_at;
      released = true;
    }
  }
  return at === null ? null : { at, released };
}

/** True when this account posted an ossfix claim comment on the issue. */
async function hasClaimMarker(input: {
  client: GithubClient;
  owner: string;
  repo: string;
  number: number;
  login: string;
  signal?: AbortSignal;
}): Promise<boolean> {
  const comments = await input.client.listIssueComments(input.owner, input.repo, input.number, {
    maxPages: 2,
    perPage: 100,
    signal: input.signal,
  });
  return comments.some(
    (comment) =>
      comment.user?.login?.toLowerCase() === input.login.toLowerCase() &&
      Boolean(comment.body?.includes(CLAIM_MARKER)),
  );
}

/**
 * Reconcile claims from GitHub itself: list the open issues assigned to the
 * authenticated account, then release the ones older than `hours` that still
 * have no linked pull request.
 *
 * Only issues carrying an ossfix claim marker are released, so an assignment a
 * maintainer made by hand is reported but never taken away. Links are read from
 * the issue timeline (cross-references), not from free-text `#123` matches, so
 * an unrelated PR that merely mentions the number cannot keep a claim alive.
 */
export async function scanAssignedClaims(options: {
  client: GithubClient;
  repo: string;
  login: string;
  hours: number;
  apply: boolean;
  /** Clear the matching local claim when an entry is fulfilled or released. */
  stateDir?: string;
  now?: Date;
  maxIssues?: number;
  signal?: AbortSignal;
  logger?: Logger;
}): Promise<AssignedClaimScan> {
  const logger = options.logger ?? defaultLogger;
  const now = options.now ?? new Date();
  const [owner, repoName] = options.repo.split("/");
  if (!owner || !repoName) throw new Error(`invalid repository name: ${options.repo}`);

  const limit = Math.min(100, Math.max(1, options.maxIssues ?? 50));
  const repo = await options.client.getRepositoryIfExists(owner, repoName, options.signal);
  if (!repo) {
    throw new UserError(`${options.repo} was not found, or the token cannot see it.`, {
      hint: "Check the owner/name and the token's repository access.",
    });
  }
  const search = await options.client.searchIssues(
    {
      q: `repo:${options.repo} is:issue is:open assignee:${options.login}`,
      sort: "updated",
      order: "asc",
      per_page: limit,
    },
    options.signal,
  );

  const entries: AssignedClaimEntry[] = [];
  let released = 0;
  let kept = 0;
  let fulfilled = 0;

  for (const issue of search.items.slice(0, limit)) {
    if (issue.pull_request) continue;
    const base = {
      repo: options.repo,
      number: issue.number,
      title: issue.title,
      url: issue.html_url,
      linkedPullRequests: [] as number[],
    };

    let timeline: GithubTimelineEvent[];
    try {
      timeline = await options.client.listIssueTimeline(owner, repoName, issue.number, {
        maxPages: 2,
        signal: options.signal,
      });
    } catch (error) {
      entries.push({
        ...base,
        assignedAt: "",
        ageHours: 0,
        expired: false,
        action: "skipped",
        note: `timeline unavailable: ${describeGithubError(error)}`,
      });
      continue;
    }

    const assignment = lastAssignment(timeline, options.login);
    if (!assignment) {
      entries.push({
        ...base,
        assignedAt: "",
        ageHours: 0,
        expired: false,
        action: "skipped",
        note: "no assignment event for this account in the timeline",
      });
      continue;
    }

    const linked = linkedPullRequestsFromTimeline(timeline).map((pr) => pr.number);
    const ageHours = Math.max(0, (now.getTime() - new Date(assignment.at).getTime()) / HOUR_MS);

    if (assignment.released) {
      entries.push({
        ...base,
        linkedPullRequests: linked,
        assignedAt: assignment.at,
        ageHours,
        expired: false,
        action: "skipped",
        note: "already unassigned",
      });
      continue;
    }

    if (linked.length > 0) {
      if (options.stateDir) await deleteClaim(options.stateDir, options.repo, issue.number);
      entries.push({
        ...base,
        linkedPullRequests: linked,
        assignedAt: assignment.at,
        ageHours,
        expired: false,
        action: "fulfilled",
      });
      fulfilled++;
      continue;
    }

    const expired = ageHours >= options.hours;
    if (!expired) {
      entries.push({
        ...base,
        assignedAt: assignment.at,
        ageHours,
        expired: false,
        action: "kept",
      });
      kept++;
      continue;
    }

    // Expired: only touch issues the bot itself claimed.
    let marker = false;
    try {
      marker = await hasClaimMarker({
        client: options.client,
        owner,
        repo: repoName,
        number: issue.number,
        login: options.login,
        signal: options.signal,
      });
    } catch (error) {
      logger.debug(`could not read comments on ${options.repo}#${issue.number}: ${describeGithubError(error)}`);
    }
    if (!marker) {
      entries.push({
        ...base,
        assignedAt: assignment.at,
        ageHours,
        expired: true,
        action: "kept",
        note: "no ossfix claim comment from this account; assignment left alone",
      });
      kept++;
      continue;
    }

    if (!options.apply) {
      entries.push({
        ...base,
        assignedAt: assignment.at,
        ageHours,
        expired: true,
        action: "kept",
        note: "expired; pass --apply to release",
      });
      kept++;
      continue;
    }

    try {
      await options.client.removeAssignees(owner, repoName, issue.number, [options.login], options.signal);
      await options.client.createIssueComment(
        owner,
        repoName,
        issue.number,
        [
          RELEASE_MARKER,
          `Releasing this claim: it was assigned for ${Math.round(ageHours)}h without a linked pull request.`,
          "Nothing was pushed. Anyone is welcome to pick this up.",
        ].join("\n"),
        options.signal,
      );
    } catch (error) {
      entries.push({
        ...base,
        assignedAt: assignment.at,
        ageHours,
        expired: true,
        action: "kept",
        error: describeGithubError(error),
      });
      kept++;
      continue;
    }

    if (options.stateDir) await deleteClaim(options.stateDir, options.repo, issue.number);
    entries.push({
      ...base,
      assignedAt: assignment.at,
      ageHours,
      expired: true,
      action: "released",
    });
    released++;
  }

  return { repo: options.repo, hours: options.hours, entries, released, kept, fulfilled };
}
