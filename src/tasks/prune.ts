import { pruneClaims, type PruneEntry } from "../github/claims.js";
import type { Runtime } from "../runtime.js";
import { formatDuration } from "../util/text.js";

export interface PruneOptions {
  runtime: Runtime;
  /** Actually release claims; without it this is a report. */
  apply?: boolean;
  signal?: AbortSignal;
}

export interface PruneResult {
  entries: PruneEntry[];
  released: number;
  kept: number;
  fulfilled: number;
  applied: boolean;
}

/** Release expired issue claims that never produced a pull request. */
export async function runPrune(options: PruneOptions): Promise<PruneResult> {
  const { runtime } = options;
  const logger = runtime.logger.child("prune");
  const result = await pruneClaims({
    client: runtime.client,
    stateDir: runtime.stateDir,
    apply: Boolean(options.apply),
    signal: options.signal,
    logger,
  });

  if (result.entries.length === 0) {
    logger.info("No claims recorded.");
    return { ...result, applied: Boolean(options.apply) };
  }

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
      (options.apply || result.entries.length === 0 ? "" : " — nothing changed; pass --apply to release expired claims"),
  );
  return { ...result, applied: Boolean(options.apply) };
}
