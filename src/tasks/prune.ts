import { pruneClaims, scanAssignedClaims, type AssignedClaimScan, type PruneEntry } from "../github/claims.js";
import type { Runtime } from "../runtime.js";
import { formatDuration } from "../util/text.js";

export interface PruneOptions {
  runtime: Runtime;
  /** Actually release claims; without it this is a report. */
  apply?: boolean;
  /** Also reconcile claims from GitHub for this repository (owner/name). */
  repo?: string;
  /** Hours after which an assigned issue without a linked PR is released. */
  hours?: number;
  signal?: AbortSignal;
}

export interface PruneResult {
  entries: PruneEntry[];
  released: number;
  kept: number;
  fulfilled: number;
  applied: boolean;
  /** Present when `repo` was given and GitHub was scanned. */
  scan?: AssignedClaimScan;
}

/** Release expired issue claims that never produced a pull request. */
export async function runPrune(options: PruneOptions): Promise<PruneResult> {
  const { runtime } = options;
  const logger = runtime.logger.child("prune");
  const apply = Boolean(options.apply);
  const result = await pruneClaims({
    client: runtime.client,
    stateDir: runtime.stateDir,
    apply,
    signal: options.signal,
    logger,
  });

  if (result.entries.length === 0) {
    logger.info("No claims recorded locally.");
  } else {
    const rows = result.entries.map((entry) => {
      const remaining = new Date(entry.expiresAt).getTime() - Date.now();
      const state = entry.error
        ? `expired (release failed: ${entry.error})`
        : entry.fulfilled
          ? "pull request opened"
          : entry.expired
            ? entry.action === "released"
              ? "released"
              : "expired (use --apply)"
            : `held for ${formatDuration(Math.max(0, remaining))}`;
      return [`${entry.repo}#${entry.number}`, state];
    });
    logger.table(["issue", "state"], rows);

    const failed = result.entries.filter((entry) => entry.error).length;
    if (failed > 0) logger.warn(`${failed} claim(s) could not be released; run prune again later`);
    logger.info(
      `${result.fulfilled} fulfilled, ${result.released} released, ${result.kept} kept` +
        (apply ? "" : " — nothing changed; pass --apply to release expired claims"),
    );
  }

  let scan: AssignedClaimScan | undefined;
  if (options.repo) {
    const hours = options.hours ?? runtime.config.claim.hours;
    logger.info(`Scanning ${options.repo} for issues assigned to @${runtime.login} (window ${hours}h)`);
    scan = await scanAssignedClaims({
      client: runtime.client,
      repo: options.repo,
      login: runtime.login,
      hours,
      apply,
      stateDir: runtime.stateDir,
      signal: options.signal,
      logger,
    });

    if (scan.entries.length === 0) {
      logger.info(`No open issues in ${options.repo} are assigned to @${runtime.login}.`);
    } else {
      const rows = scan.entries.map((entry) => {
        const state = entry.error
          ? `release failed: ${entry.error}`
          : entry.action === "fulfilled"
            ? `pull request linked (${entry.linkedPullRequests.map((n) => `#${n}`).join(", ")})`
            : entry.action === "released"
              ? "released"
              : entry.action === "skipped"
                ? `skipped (${entry.note ?? "unknown"})`
                : entry.expired
                  ? entry.note ?? "expired (use --apply)"
                  : `held for ${formatDuration(Math.max(0, (hours - entry.ageHours) * 3_600_000))}`;
        return [`${entry.repo}#${entry.number}`, state];
      });
      logger.table(["assigned issue", "state"], rows);
      logger.info(
        `${scan.fulfilled} fulfilled, ${scan.released} released, ${scan.kept} kept` +
          (apply ? "" : " — nothing changed; pass --apply to release expired claims"),
      );
    }
  }

  return { ...result, applied: apply, scan };
}
