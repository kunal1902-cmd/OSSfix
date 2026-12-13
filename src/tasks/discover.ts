import path from "node:path";
import { discoverIssues, type DiscoveredIssue } from "../discovery/index.js";
import { writeJson } from "../util/fs.js";
import { truncate } from "../util/text.js";
import type { Runtime } from "../runtime.js";

export interface DiscoverTaskOptions {
  runtime: Runtime;
  query?: string;
  languages?: string[];
  labels?: string[];
  minStars?: number;
  limit?: number;
  sort?: "best-match" | "newest" | "updated" | "comments";
  includeProcessed?: boolean;
  signal?: AbortSignal;
  /** Print the table (false when the caller wants machine output only). */
  print?: boolean;
}

export async function runDiscover(options: DiscoverTaskOptions): Promise<DiscoveredIssue[]> {
  const { runtime } = options;
  const logger = runtime.logger;
  const issues = await discoverIssues({
    client: runtime.client,
    config: runtime.config,
    logger,
    signal: options.signal,
    languages: options.languages,
    labels: options.labels,
    minStars: options.minStars,
    limit: options.limit,
    sort: options.sort,
    searchQuery: options.query,
    includeProcessed: options.includeProcessed,
  });

  if (issues.length > 0) {
    const target = path.join(runtime.stateDir, "last-discovery.json");
    await writeJson(target, {
      discoveredAt: new Date().toISOString(),
      query: options.query ?? null,
      issues: issues.map((entry) => ({
        repo: entry.repo.full_name,
        number: entry.issue.number,
        title: entry.issue.title,
        url: entry.issue.html_url,
        score: entry.score,
        reasons: entry.reasons,
        stars: entry.repo.stargazers_count,
        language: entry.repo.language,
      })),
    }).catch((error) => logger.debug(`could not save discovery snapshot: ${(error as Error).message}`));
  }

  if (options.print !== false) {
    logger.banner("Discovered issues", `${issues.length} candidate${issues.length === 1 ? "" : "s"}`);
    if (issues.length === 0) {
      logger.info("No suitable issues found. Try widening labels/languages or lowering discovery.minStars.");
    } else {
      logger.table(
        ["score", "repository", "stars", "issue", "why"],
        issues.map((entry) => [
          String(entry.score),
          entry.repo.full_name,
          formatStars(entry.repo.stargazers_count),
          `#${entry.issue.number} ${truncate(entry.issue.title.replace(/\s+/g, " "), 52)}`,
          truncate(entry.reasons.slice(0, 2).join(", "), 30),
        ]),
      );
      logger.detail("Fix one with: ossfix fix <owner/repo#number> --push");
    }
  }
  return issues;
}

function formatStars(stars: number): string {
  if (stars >= 1_000_000) return `${(stars / 1_000_000).toFixed(1)}M`;
  if (stars >= 1_000) return `${(stars / 1_000).toFixed(1)}k`;
  return String(stars);
}
