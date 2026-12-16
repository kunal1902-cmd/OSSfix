import type { Config } from "../config.js";
import { logger as defaultLogger, type Logger } from "../logger.js";
import type { GithubClient } from "../github/client.js";
import type { GithubIssue, GithubRepository } from "../github/types.js";
import { mapLimit } from "../util/async.js";
import { issueKey } from "../state/store.js";
import { parseRepoRef } from "../util/text.js";

export interface DiscoveredIssue {
  issue: GithubIssue;
  repo: GithubRepository;
  score: number;
  reasons: string[];
}

export interface DiscoverOptions {
  client: GithubClient;
  config: Config;
  logger?: Logger;
  signal?: AbortSignal;
  /** Overrides from the CLI. */
  languages?: string[];
  labels?: string[];
  minStars?: number;
  limit?: number;
  sort?: "best-match" | "newest" | "updated" | "comments";
  searchQuery?: string;
  includeProcessed?: boolean;
  skipKeys?: Set<string>;
  stateDir?: string;
}

const MAX_SEARCHES = 8;

/** Build a GitHub issue-search query from filters. */
export function buildIssueQuery(input: {
  label?: string;
  language?: string;
  extra?: string;
  requireNoAssignee?: boolean;
  maxAgeDays?: number;
  now?: Date;
}): string {
  const parts = ["is:issue", "is:open", "is:public"];
  if (input.requireNoAssignee !== false) parts.push("no:assignee");
  // Exclude issues that already have a linked PR — the strongest signal that
  // someone is already working on it.
  parts.push("-linked:pr");
  if (input.label) parts.push(`label:"${input.label.replace(/"/g, "")}"`);
  if (input.language) parts.push(`language:${input.language}`);
  if (input.maxAgeDays && input.maxAgeDays > 0) {
    const since = new Date((input.now ?? new Date()).getTime() - input.maxAgeDays * 86_400_000);
    parts.push(`created:>=${since.toISOString().slice(0, 10)}`);
  }
  if (input.extra?.trim()) parts.push(input.extra.trim());
  return parts.join(" ");
}

/**
 * A raw `--query` still has to satisfy GitHub's search syntax: the API rejects
 * any query without `is:issue` or `is:pull-request`, and without `is:open` the
 * results include closed issues. Add what is missing rather than failing.
 */
export function normaliseSearchQuery(raw: string): string {
  const query = raw.trim();
  if (!query) return query;
  const lower = query.toLowerCase();
  const needIssue = !/\bis:(?:issue|pr|pull-request)\b/.test(lower);
  const needState = !/\bis:(?:open|closed)\b/.test(lower);
  const prefix: string[] = [];
  if (needIssue) prefix.push("is:issue");
  if (needState) prefix.push("is:open");
  return prefix.length > 0 ? `${prefix.join(" ")} ${query}` : query;
}

/**
 * Search across languages and labels, enrich with repository metadata, then
 * score and rank. Search hits are cheap; repository calls are deduplicated.
 */
export async function discoverIssues(options: DiscoverOptions): Promise<DiscoveredIssue[]> {
  const { client, config } = options;
  const logger = options.logger ?? defaultLogger;
  const discovery = config.discovery;
  const limit = options.limit ?? discovery.limit;
  const minStars = options.minStars ?? discovery.minStars;
  const languages = options.languages ?? discovery.languages;
  const labels = options.labels === undefined ? discovery.labels : options.labels;
  const sort = options.sort ?? discovery.sort;
  const includeProcessed = options.includeProcessed ?? discovery.includeProcessed;

  const queries: string[] = [];
  if (options.searchQuery) {
    queries.push(normaliseSearchQuery(options.searchQuery));
  } else {
    const labelOptions: Array<string | undefined> = labels.length > 0 ? labels : [undefined];
    const languageOptions: Array<string | undefined> = languages.length > 0 ? languages : [undefined];
    for (const label of labelOptions) {
      for (const language of languageOptions) {
        queries.push(
          buildIssueQuery({
            label,
            language,
            extra: discovery.extraQuery,
            requireNoAssignee: discovery.requireNoAssignee,
            maxAgeDays: discovery.maxIssueAgeDays,
          }),
        );
      }
    }
  }

  const selectedQueries = queries.slice(0, MAX_SEARCHES);
  logger.info(`Searching GitHub (${selectedQueries.length} ${selectedQueries.length === 1 ? "query" : "queries"})`);
  for (const query of selectedQueries) logger.debug(`query: ${query}`);

  const sortParam:
    | { sort?: "created" | "updated" | "comments"; order?: "asc" | "desc" } =
    sort === "newest"
      ? { sort: "created", order: "desc" }
      : sort === "updated"
        ? { sort: "updated", order: "desc" }
        : sort === "comments"
          ? { sort: "comments", order: "desc" }
          : {};

  const issuesByKey = new Map<string, GithubIssue>();
  for (const query of selectedQueries) {
    if (options.signal?.aborted) break;
    const result = await client.searchIssues(
      { q: query, per_page: 100, ...sortParam },
      options.signal,
    );
    logger.debug(`search "${query.slice(0, 120)}" → ${result.total_count} total, ${result.items.length} returned`);
    for (const issue of result.items) {
      if (issue.pull_request) continue;
      const repoName = repoFromUrl(issue.repository_url);
      if (!repoName) continue;
      issuesByKey.set(issueKey(repoName, issue.number), issue);
    }
  }

  const excludedLabels = new Set(discovery.excludeLabels.map((label) => label.toLowerCase()));
  const excludedRepos = new Set(discovery.excludeRepos.map((repo) => repo.toLowerCase()));
  const cutoff = Date.now() - discovery.maxIssueAgeDays * 86_400_000;
  const skipKeys = options.skipKeys ?? new Set<string>();

  const candidates: GithubIssue[] = [];
  let filtered = 0;
  for (const [key, issue] of issuesByKey) {
    const repoName = repoFromUrl(issue.repository_url);
    if (!repoName) {
      filtered++;
      continue;
    }
    if (excludedRepos.has(repoName.toLowerCase())) {
      filtered++;
      continue;
    }
    if (issue.state !== "open") {
      filtered++;
      continue;
    }
    if (discovery.requireNoAssignee && (issue.assignees?.length ?? 0) > 0) {
      filtered++;
      continue;
    }
    if ((issue.body?.length ?? 0) < discovery.minBodyChars) {
      filtered++;
      continue;
    }
    if (new Date(issue.created_at).getTime() < cutoff) {
      filtered++;
      continue;
    }
    const labelNames = issue.labels.map((label) => (typeof label === "string" ? label : label.name).toLowerCase());
    if (labelNames.some((label) => excludedLabels.has(label))) {
      filtered++;
      continue;
    }
    if (skipKeys.has(key) && !includeProcessed) {
      filtered++;
      continue;
    }
    candidates.push(issue);
  }

  // Fetch unique repositories once, with bounded concurrency.
  const repoRefs = new Map<string, { owner: string; repo: string }>();
  for (const issue of candidates) {
    const name = repoFromUrl(issue.repository_url);
    if (!name) continue;
    const [owner, repo] = name.split("/");
    if (!owner || !repo) continue;
    repoRefs.set(name.toLowerCase(), { owner, repo });
  }
  logger.debug(`enriching ${repoRefs.size} repositories`);
  const repoEntries = await mapLimit([...repoRefs.entries()], 4, async ([name, ref]) => {
    try {
      const repo = await client.getRepository(ref.owner, ref.repo, options.signal);
      return [name, repo] as const;
    } catch (error) {
      logger.debug(`skipping ${name}: ${(error as Error).message}`);
      return [name, null] as const;
    }
  });
  const repos = new Map<string, GithubRepository | null>(repoEntries);

  const discovered: DiscoveredIssue[] = [];
  for (const issue of candidates) {
    const name = repoFromUrl(issue.repository_url)?.toLowerCase();
    if (!name) continue;
    const repo = repos.get(name);
    if (!repo) {
      filtered++;
      continue;
    }
    if (discovery.excludeArchived && (repo.archived || repo.disabled)) {
      filtered++;
      continue;
    }
    if (discovery.excludeForks && repo.fork) {
      filtered++;
      continue;
    }
    if (repo.stargazers_count < minStars) {
      filtered++;
      continue;
    }
    if (discovery.maxStars !== undefined && repo.stargazers_count > discovery.maxStars) {
      filtered++;
      continue;
    }
    if (!repo.pushed_at) {
      filtered++;
      continue;
    }
    const pushedAgeDays = (Date.now() - new Date(repo.pushed_at).getTime()) / 86_400_000;
    if (pushedAgeDays > discovery.pushedWithinDays) {
      filtered++;
      continue;
    }
    if (repo.size / 1024 > config.fix.maxRepoSizeMb) {
      filtered++;
      continue;
    }
    const { score, reasons } = scoreIssue(issue, repo, config);
    discovered.push({ issue, repo, score, reasons });
  }

  discovered.sort((a, b) => b.score - a.score || b.repo.stargazers_count - a.repo.stargazers_count);
  const limited = discovered.slice(0, limit);
  logger.info(
    `Discovered ${discovered.length} suitable issue(s) from ${issuesByKey.size} hit(s); ${filtered} filtered out. Showing ${limited.length}.`,
  );
  return limited;
}

function repoFromUrl(repositoryUrl: string): string | null {
  const match = /repos\/([^/]+)\/([^/]+)$/.exec(repositoryUrl);
  if (!match) return null;
  return `${match[1]}/${match[2]}`;
}

const POSITIVE_TITLE = /\b(crash|error|exception|bug|broken|incorrect|wrong|fails?|failing|undefined|traceback|panic|regression|typo|leak|hang|deadlock|race)\b/i;
const NEGATIVE_TITLE = /\b(feature request|feature:|proposal|rfc|discussion|question|support for|how (do|can) i|add support|design|roadmap|idea)\b/i;
const REPRO_HINT = /(steps to reproduce|reproduction|repro\b|expected behavior|actual behavior|stack trace|traceback|error:|environment|version)/i;

/**
 * Rank an issue for autonomy. The score is intentionally explainable: it
 * favours small, fresh, well-described bugs in active, popular repositories.
 */
export function scoreIssue(
  issue: GithubIssue,
  repo: GithubRepository,
  config: Config,
): { score: number; reasons: string[] } {
  const reasons: string[] = [];
  let score = 0;
  const title = issue.title.toLowerCase();
  const body = issue.body ?? "";
  const labelNames = issue.labels.map((label) => (typeof label === "string" ? label : label.name).toLowerCase());

  if (labelNames.includes("good first issue")) {
    score += 35;
    reasons.push("good first issue");
  }
  if (labelNames.includes("help wanted")) {
    score += 18;
    reasons.push("help wanted");
  }
  if (labelNames.includes("bug")) {
    score += 20;
    reasons.push("bug label");
  }
  if (labelNames.includes("documentation") || labelNames.includes("docs")) {
    score += 10;
  }
  if (labelNames.includes("feature") || labelNames.includes("enhancement")) {
    score -= 18;
  }
  if (labelNames.includes("priority") || labelNames.includes("p1") || labelNames.includes("high priority")) {
    score += 5;
  }

  const stars = repo.stargazers_count;
  score += Math.min(18, Math.log10(Math.max(1, stars)) * 4.5);
  if (stars >= 1_000) reasons.push(`${stars.toLocaleString("en-US")} stars`);

  if (repo.pushed_at) {
    const pushedDays = (Date.now() - new Date(repo.pushed_at).getTime()) / 86_400_000;
    if (pushedDays <= 14) {
      score += 8;
      reasons.push("active repo");
    } else if (pushedDays <= 45) score += 4;
    else if (pushedDays > 80) score -= 6;
  }

  const ageDays = (Date.now() - new Date(issue.created_at).getTime()) / 86_400_000;
  if (ageDays <= 30) {
    score += 8;
    reasons.push("recent issue");
  } else if (ageDays <= 90) score += 4;
  else if (ageDays > 240) score -= 8;

  const updatedDays = (Date.now() - new Date(issue.updated_at).getTime()) / 86_400_000;
  if (updatedDays <= 14) score += 4;

  if (issue.comments >= 1 && issue.comments <= 8) {
    score += 6;
    reasons.push("has discussion");
  } else if (issue.comments > 20) {
    score -= 10;
  }

  if (body.length >= 800) score += 6;
  else if (body.length >= 200) score += 4;
  if (REPRO_HINT.test(body) || /```[\s\S]{20,}```/.test(body)) {
    score += 9;
    reasons.push("has repro detail");
  }
  if (POSITIVE_TITLE.test(title)) score += 5;
  if (NEGATIVE_TITLE.test(title)) {
    score -= 22;
    reasons.push("looks like a feature/question");
  }
  if (!body.trim()) score -= 12;

  if (config.discovery.languages.includes(repo.language?.toLowerCase() ?? "")) score += 3;

  const bounded = Math.max(0, Math.min(100, Math.round(score)));
  if (reasons.length === 0) reasons.push("general match");
  return { score: bounded, reasons };
}

/** Parse `owner/repo` while tolerating GitHub URLs. */
export function normaliseRepoName(input: string): string {
  const { owner, repo } = parseRepoRef(input);
  return `${owner}/${repo}`;
}
