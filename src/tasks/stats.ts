import path from "node:path";
import { loadConfig, workspaceRoot } from "../config.js";
import { listRuns, type RunMeta } from "../state/runs.js";
import { countIssuesToday, countPrsToday, loadState, stateSummary } from "../state/store.js";
import { logger as defaultLogger, type Logger } from "../logger.js";
import { formatDuration, truncate } from "../util/text.js";

export interface StatsOptions {
  cwd?: string;
  configPath?: string;
  logger?: Logger;
  /** Number of recent runs to show. */
  runs?: number;
}

export interface StatsResult {
  stateDir: string;
  issues: number;
  pullRequests: number;
  byStatus: Record<string, number>;
  today: { issues: number; prs: number };
  recentPullRequests: Array<{
    repo: string;
    number: number;
    url: string;
    issueNumber: number;
    title: string;
    draft: boolean;
    openedAt: string;
  }>;
  runs: RunMeta[];
}

/** Summarise recorded attempts, PRs and recent runs. */
export async function runStats(options: StatsOptions = {}): Promise<StatsResult> {
  const logger = options.logger ?? defaultLogger;
  const cwd = path.resolve(options.cwd ?? process.cwd());
  const loaded = await loadConfig({ configPath: options.configPath, cwd });
  const stateDir = workspaceRoot(loaded.config, cwd);
  const summary = await stateSummary(stateDir);
  const state = await loadState(stateDir);
  const runs = options.runs && options.runs > 0 ? await listRuns(stateDir, options.runs) : [];
  const todayIssues = await countIssuesToday(stateDir);
  const todayPrs = await countPrsToday(stateDir);

  const recentPullRequests = state.pullRequests.slice(0, 10).map((pr) => ({
    repo: pr.repo,
    number: pr.number,
    url: pr.url,
    issueNumber: pr.issueNumber,
    title: pr.title,
    draft: pr.draft,
    openedAt: pr.openedAt,
  }));

  logger.banner("ossfix stats", stateDir);
  logger.field("issues tracked", summary.issues);
  logger.field("pull requests", summary.prs);
  logger.field("today", `${todayIssues} issue attempt(s), ${todayPrs} PR(s)`);

  if (Object.keys(summary.byStatus).length > 0) {
    logger.info("");
    logger.table(
      ["status", "count"],
      Object.entries(summary.byStatus)
        .sort((a, b) => b[1] - a[1])
        .map(([status, count]) => [status, String(count)]),
    );
  }

  if (recentPullRequests.length > 0) {
    logger.info("");
    logger.info("Recent pull requests");
    logger.table(
      ["repo", "pr", "issue", "state", "title"],
      recentPullRequests.map((pr) => [
        pr.repo,
        `#${pr.number}`,
        `#${pr.issueNumber}`,
        pr.draft ? "draft" : "open",
        truncate(pr.title, 50),
      ]),
    );
  }

  if (runs.length > 0) {
    logger.info("");
    logger.info("Recent runs");
    logger.table(
      ["started", "mode", "status", "repo", "duration", "detail"],
      runs.map((run) => [
        run.startedAt.slice(0, 16).replace("T", " "),
        run.mode,
        run.status,
        run.repo ?? "-",
        run.finishedAt ? formatDuration(new Date(run.finishedAt).getTime() - new Date(run.startedAt).getTime()) : "-",
        run.prUrl ? "PR opened" : run.error ? truncate(run.error, 40) : run.issue ? `#${run.issue.number}` : "-",
      ]),
    );
  } else if (options.runs && options.runs > 0) {
    logger.info("No runs recorded yet.");
  }

  return {
    stateDir,
    issues: summary.issues,
    pullRequests: summary.prs,
    byStatus: summary.byStatus,
    today: { issues: todayIssues, prs: todayPrs },
    recentPullRequests,
    runs,
  };
}
