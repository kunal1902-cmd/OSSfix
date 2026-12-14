import type { DiscoveredIssue } from "../discovery/index.js";
import { issueKey } from "../state/store.js";
import { loadState } from "../state/store.js";
import type { Runtime } from "../runtime.js";
import { sleep } from "../util/async.js";
import { UserError, errorMessage } from "../util/errors.js";
import { formatDuration, parseIssueRef } from "../util/text.js";
import { fixIssue, type FixResult } from "./fixIssue.js";
import { runDiscover } from "./discover.js";

export interface BatchOptions {
  runtime: Runtime;
  /** Explicit `owner/repo#number` references. When omitted, discovery runs. */
  issueRefs?: string[];
  query?: string;
  languages?: string[];
  labels?: string[];
  minStars?: number;
  /** Maximum number of issues to attempt. */
  count?: number;
  publish?: boolean;
  draft?: boolean;
  force?: boolean;
  allowUnverified?: boolean;
  allowAssigned?: boolean;
  skipTests?: boolean;
  testCommand?: string;
  maxAttempts?: number;
  keepWorkspace?: boolean;
  claim?: boolean;
  claimHours?: number;
  labelSize?: boolean;
  labelTrack?: boolean;
  recipes?: boolean;
  signal?: AbortSignal;
}

export interface BatchSummary {
  results: FixResult[];
  discovered: DiscoveredIssue[];
  counts: Record<FixResult["status"], number>;
  durationMs: number;
  stoppedEarly?: string;
}

/**
 * Work through several issues in sequence. Publishing is capped by
 * limits.maxPrsPerRun and the daily budget; a failure on one issue never
 * aborts the batch.
 */
export async function runBatch(options: BatchOptions): Promise<BatchSummary> {
  const { runtime } = options;
  const logger = runtime.logger.child("batch");
  const started = Date.now();
  const counts: BatchSummary["counts"] = { published: 0, "dry-run": 0, skipped: 0, failed: 0 };

  let refs: string[] = [];
  let discovered: DiscoveredIssue[] = [];

  if (options.issueRefs && options.issueRefs.length > 0) {
    refs = options.issueRefs.map((ref) => {
      const parsed = parseIssueRef(ref);
      return `${parsed.owner}/${parsed.repo}#${parsed.number}`;
    });
  } else {
    logger.step("discovering issues", 2);
    discovered = await runDiscover({
      runtime,
      query: options.query,
      languages: options.languages,
      labels: options.labels,
      minStars: options.minStars,
      limit: options.count ?? Math.max(5, runtime.config.limits.maxPrsPerRun),
      signal: options.signal,
    });
    refs = discovered.map((entry) => `${entry.repo.full_name}#${entry.issue.number}`);
  }

  // Skip anything already attempted, unless the operator forced it.
  if (!options.force) {
    const state = await loadState(runtime.stateDir);
    refs = refs.filter((ref) => {
      const parsed = parseIssueRef(ref);
      const record = state.issues[issueKey(`${parsed.owner}/${parsed.repo}`, parsed.number)];
      if (record?.status === "pr-opened" && record.prUrl) {
        logger.info(`Skipping ${ref}: already has ${record.prUrl}`);
        return false;
      }
      return true;
    });
  }

  const publishCap = runtime.config.limits.maxPrsPerRun > 0 ? runtime.config.limits.maxPrsPerRun : Number.POSITIVE_INFINITY;
  const target = options.count ?? (options.publish ? Math.min(refs.length, publishCap) : refs.length);
  const selected = refs.slice(0, target);

  if (selected.length === 0) {
    logger.info("Nothing to do.");
    return { results: [], discovered, counts, durationMs: Date.now() - started };
  }

  logger.banner(
    options.publish ? "Fixing issues and opening PRs" : "Fixing issues (dry run)",
    `${selected.length} issue${selected.length === 1 ? "" : "s"}`,
  );
  logger.resetSteps();

  const results: FixResult[] = [];
  let published = 0;
  let stoppedEarly: string | undefined;

  for (const [index, ref] of selected.entries()) {
    options.signal?.throwIfAborted();
    if (options.publish && published >= publishCap) {
      stoppedEarly = `reached limits.maxPrsPerRun (${publishCap})`;
      logger.info(`Stopping: ${stoppedEarly}`);
      break;
    }
    logger.step(`${index + 1}/${selected.length} ${ref}`, selected.length);
    try {
      const result = await fixIssue(
        {
          client: runtime.client,
          llm: runtime.createLlm({ signal: options.signal }),
          config: runtime.config,
          cwd: runtime.cwd,
          stateDir: runtime.stateDir,
          login: runtime.login,
          token: runtime.token,
          logger,
        },
        {
          issueRef: ref,
          publish: options.publish,
          draft: options.draft,
          force: options.force,
          allowUnverified: options.allowUnverified,
          allowAssigned: options.allowAssigned,
          skipTests: options.skipTests,
          testCommand: options.testCommand,
          maxAttempts: options.maxAttempts,
          keepWorkspace: options.keepWorkspace,
          claim: options.claim,
          claimHours: options.claimHours,
          labelSize: options.labelSize,
          labelTrack: options.labelTrack,
          recipes: options.recipes,
          signal: options.signal,
        },
      );
      results.push(result);
      counts[result.status] += 1;
      if (result.status === "published") {
        published += 1;
        if (runtime.config.limits.delayBetweenPrsMs > 0 && index < selected.length - 1) {
          logger.debug(`waiting ${runtime.config.limits.delayBetweenPrsMs}ms before the next PR`);
          await sleep(runtime.config.limits.delayBetweenPrsMs, options.signal);
        }
      }
    } catch (error) {
      if (error instanceof UserError && /daily PR limit|open PRs/i.test(error.message)) {
        stoppedEarly = error.message;
        logger.warn(`Stopping: ${error.message}`);
        break;
      }
      const message = errorMessage(error);
      logger.error(`${ref} failed: ${message}`);
      counts.failed += 1;
      results.push({ status: "failed", runId: "", runDir: "", reason: message });
    }
  }

  const durationMs = Date.now() - started;
  logger.banner(
    "Batch complete",
    `${counts.published} published · ${counts["dry-run"]} dry-run · ${counts.skipped} skipped · ${counts.failed} failed · ${formatDuration(durationMs)}`,
  );
  if (stoppedEarly) logger.detail(`stopped early: ${stoppedEarly}`);
  return { results, discovered, counts, durationMs, stoppedEarly };
}
