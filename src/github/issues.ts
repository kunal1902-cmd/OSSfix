import type { Config } from "../config.js";
import type { GithubClient } from "../github/client.js";
import type { GithubComment, GithubIssue, GithubRepository, GithubTimelineEvent } from "./types.js";
import { logger as defaultLogger, type Logger } from "../logger.js";

export interface IssueBundle {
  repo: GithubRepository;
  issue: GithubIssue;
  comments: GithubComment[];
  linkedPullRequests: GithubIssue[];
}

export interface FetchIssueOptions {
  client: GithubClient;
  owner: string;
  repo: string;
  number: number;
  commentLimit?: number;
  signal?: AbortSignal;
  logger?: Logger;
}

function labelName(label: GithubIssue["labels"][number]): string {
  return typeof label === "string" ? label : label.name;
}

export function issueLabelNames(issue: GithubIssue): string[] {
  return issue.labels.map(labelName).filter(Boolean);
}

function isBot(login: string | undefined | null): boolean {
  if (!login) return false;
  return login.endsWith("[bot]") || login === "github-actions" || login === "dependabot" || login === "codecov";
}

/** Load the issue, repository and useful discussion context in one go. */
export async function fetchIssueBundle(options: FetchIssueOptions): Promise<IssueBundle> {
  const logger = options.logger ?? defaultLogger;
  const { client, owner, repo, number } = options;
  const [repoData, issue] = await Promise.all([
    client.getRepository(owner, repo, options.signal),
    client.getIssue(owner, repo, number, options.signal),
  ]);

  let comments: GithubComment[] = [];
  try {
    comments = await client.listIssueComments(owner, repo, number, {
      maxPages: 2,
      perPage: 100,
      signal: options.signal,
    });
  } catch (error) {
    logger.debug(`could not load comments: ${(error as Error).message}`);
  }

  let linkedPullRequests: GithubIssue[] = [];
  try {
    const timeline = await client.listIssueTimeline(owner, repo, number, { maxPages: 3, signal: options.signal });
    linkedPullRequests = linkedPullRequestsFromTimeline(timeline);
  } catch (error) {
    logger.debug(`could not load timeline: ${(error as Error).message}`);
  }

  return {
    repo: repoData,
    issue,
    comments: selectComments(comments, options.commentLimit ?? 8),
    linkedPullRequests,
  };
}

/** Extract cross-referenced pull requests from an issue timeline. */
export function linkedPullRequestsFromTimeline(events: GithubTimelineEvent[]): GithubIssue[] {
  const found = new Map<number, GithubIssue>();
  for (const event of events) {
    if (event.event !== "cross-referenced" && event.event !== "connected") continue;
    const source = event.source?.issue;
    if (!source?.pull_request) continue;
    found.set(source.number, source);
  }
  return [...found.values()];
}

/** Keep recent comments plus any maintainer comments that add context. */
function selectComments(comments: GithubComment[], limit: number): GithubComment[] {
  const relevant = comments.filter((comment) => {
    if (!comment.body || !comment.body.trim()) return false;
    // Bot comments (CI results, stale-bot notices) are rarely useful context.
    return !isNoiseComment(comment);
  });
  const maintainer = relevant.filter((comment) =>
    ["OWNER", "MEMBER", "COLLABORATOR"].includes(comment.author_association ?? ""),
  );
  const chosen = new Map<number, GithubComment>();
  for (const comment of relevant.slice(-limit)) chosen.set(comment.id, comment);
  for (const comment of maintainer.slice(-3)) {
    if (chosen.size >= limit + 2) break;
    chosen.set(comment.id, comment);
  }
  return [...chosen.values()].sort(
    (a, b) => new Date(a.created_at).getTime() - new Date(b.created_at).getTime(),
  );
}

/** Comments that add no useful information. */
export function isNoiseComment(comment: GithubComment): boolean {
  return isBot(comment.user?.login);
}

export interface PreflightInput {
  config: Config;
  repo: GithubRepository;
  issue: GithubIssue;
  linkedPullRequests: GithubIssue[];
  force?: boolean;
  allowAssigned?: boolean;
}

export interface PreflightResult {
  ok: boolean;
  reason?: string;
  /** A maintainer-friendly explanation, suitable for logs. */
  detail?: string;
}

const HARD_BLOCKED_LABELS = new Set([
  "wontfix",
  "duplicate",
  "invalid",
  "spam",
  "security",
  "needs discussion",
  "needs-design",
  "blocked",
]);

/**
 * Decide whether an issue is safe to work on. Hard blocks (closed, linked PR,
 * archived repo) cannot be overridden; soft blocks can with --force.
 */
export function preflightIssue(input: PreflightInput): PreflightResult {
  const { repo, issue, linkedPullRequests } = input;
  if (repo.archived || repo.disabled) {
    return { ok: false, reason: "repository is archived or disabled" };
  }
  if (issue.pull_request) {
    return { ok: false, reason: "this is a pull request, not an issue" };
  }
  if (issue.state !== "open") {
    return { ok: false, reason: `issue is ${issue.state}` };
  }
  const openLinked = linkedPullRequests.filter((pr) => pr.state === "open");
  if (openLinked.length > 0) {
    return {
      ok: false,
      reason: `issue already has an open linked pull request (#${openLinked.map((pr) => pr.number).join(", #")})`,
    };
  }
  if ((!issue.body || issue.body.trim().length < 15) && !input.force) {
    return {
      ok: false,
      reason: "issue has almost no description",
      detail: "Wait for reproduction details, or use --force to attempt it anyway.",
    };
  }

  const labels = issueLabelNames(issue).map((label) => label.toLowerCase());
  const hardLabel = labels.find((label) => HARD_BLOCKED_LABELS.has(label));
  if (hardLabel && !input.force) {
    return {
      ok: false,
      reason: `issue is labelled "${hardLabel}", which signals it should not be auto-fixed`,
      detail: "Use --force only if you have maintainer approval.",
    };
  }
  const configBlocked = labels.find((label) =>
    input.config.discovery.excludeLabels.map((value) => value.toLowerCase()).includes(label),
  );
  if (configBlocked && !input.force) {
    return {
      ok: false,
      reason: `issue label "${configBlocked}" is excluded by configuration`,
      detail: "Change discovery.excludeLabels or pass --force.",
    };
  }

  const assignees = issue.assignees?.map((assignee) => assignee.login) ?? [];
  if (input.config.fix.skipAssigned && assignees.length > 0 && !input.allowAssigned && !input.force) {
    return {
      ok: false,
      reason: `issue is assigned to @${assignees.join(", @")}`,
      detail: "Someone may already be working on it. Pass --allow-assigned to override.",
    };
  }

  return { ok: true };
}

/** Render linked PRs for logs. */
export function describeLinkedPullRequests(prs: GithubIssue[]): string {
  if (prs.length === 0) return "none";
  return prs.map((pr) => `#${pr.number} (${pr.state})`).join(", ");
}
