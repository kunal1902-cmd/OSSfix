import type { GithubClient } from "../github/client.js";
import { describeGithubError } from "../github/client.js";
import { logger as defaultLogger, type Logger } from "../logger.js";
import { errorMessage } from "../util/errors.js";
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
