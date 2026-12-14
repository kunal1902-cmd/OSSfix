import picomatch from "picomatch";
import type { Config } from "../config.js";
import type { GithubClient } from "../github/client.js";
import { describeGithubError } from "../github/client.js";
import { logger as defaultLogger, type Logger } from "../logger.js";

export interface LabelTrack {
  label: string;
  paths: string[];
}

/** Same thresholds as the maintainer bots most projects use. */
export function sizeLabelFor(additions: number, deletions: number): string {
  const total = Math.max(0, additions) + Math.max(0, deletions);
  if (total < 50) return "size: S";
  if (total < 300) return "size: M";
  if (total < 800) return "size: L";
  return "size: XL (please split)";
}

/** Labels whose globs match at least one changed path. */
export function trackLabelsFor(changedPaths: string[], tracks: LabelTrack[]): string[] {
  const matches: string[] = [];
  for (const track of tracks) {
    const hit = changedPaths.some((file) =>
      track.paths.some((pattern) => picomatch.isMatch(file, pattern, { dot: true })),
    );
    if (hit && !matches.includes(track.label)) matches.push(track.label);
  }
  return matches;
}

export function sizeLabelColor(label: string): string {
  if (label === "size: S") return "0e8a16";
  if (label === "size: M") return "fbca04";
  if (label === "size: L") return "d93f0b";
  return "b60205";
}

/** Colours for labels ossfix creates: size labels are graded, the rest neutral. */
export function labelColor(label: string): string {
  return /^size:\s/i.test(label) ? sizeLabelColor(label) : "ededed";
}

export interface ApplyPrLabelsOptions {
  client: GithubClient;
  owner: string;
  repo: string;
  number: number;
  labels: string[];
  signal?: AbortSignal;
  logger?: Logger;
}

/**
 * Add labels to a PR. Labels are cosmetic, so every failure is a warning:
 * outside contributors usually cannot label issues in the upstream repo.
 */
export async function applyPrLabels(options: ApplyPrLabelsOptions): Promise<{ applied: string[]; failed: string[] }> {
  const logger = options.logger ?? defaultLogger;
  const labels = [...new Set(options.labels.filter(Boolean))];
  if (labels.length === 0) return { applied: [], failed: [] };

  try {
    await options.client.addLabels(options.owner, options.repo, options.number, labels, options.signal);
    return { applied: labels, failed: [] };
  } catch (firstError) {
    // Most likely a label does not exist yet (or the token cannot label).
    // Create the missing ones, then retry once.
    for (const label of labels) {
      try {
        await options.client.createLabel(
          options.owner,
          options.repo,
          { name: label, color: labelColor(label) },
          options.signal,
        );
      } catch {
        // Already exists, or no permission; the retry decides.
      }
    }
    try {
      await options.client.addLabels(options.owner, options.repo, options.number, labels, options.signal);
      return { applied: labels, failed: [] };
    } catch (error) {
      logger.warn(`could not add labels (${describeGithubError(error)}; first attempt: ${describeGithubError(firstError)})`);
      return { applied: [], failed: labels };
    }
  }
}

/** Labels requested for a PR by configuration and CLI flags. */
export function desiredPrLabels(input: {
  config: Config;
  changedPaths: string[];
  additions: number;
  deletions: number;
  size: boolean;
  tracks: boolean;
}): string[] {
  const labels = new Set(input.config.pr.labels);
  if (input.size) labels.add(sizeLabelFor(input.additions, input.deletions));
  if (input.tracks) {
    for (const label of trackLabelsFor(input.changedPaths, input.config.pr.labelTracks)) labels.add(label);
  }
  return [...labels];
}
