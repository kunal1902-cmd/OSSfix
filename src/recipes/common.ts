import path from "node:path";
import picomatch from "picomatch";
import type { Logger } from "../logger.js";
import { readTextIfExists, writeFileAtomic } from "../util/fs.js";
import { runTool } from "../util/shell.js";

/** True when a repository-relative path matches one of the deny globs. */
export function isDenied(relative: string, denyPaths: string[]): boolean {
  if (relative.startsWith(".git/") || relative === ".git") return true;
  return denyPaths.some((pattern) => picomatch.isMatch(relative, pattern, { dot: true }));
}

export async function readRepoText(root: string, relative: string): Promise<string | null> {
  return readTextIfExists(path.join(root, relative));
}

export async function writeRepoText(root: string, relative: string, content: string): Promise<void> {
  await writeFileAtomic(path.join(root, relative), content);
}

/** Changed paths according to git, relative to the workspace HEAD. */
export async function changedRepoPaths(root: string, signal?: AbortSignal): Promise<string[]> {
  const result = await runTool("git", ["diff", "--name-only", "HEAD"], {
    cwd: root,
    timeoutMs: 60_000,
    maxOutput: 200_000,
    signal,
  });
  if (result.code !== 0) return [];
  return result.stdout
    .split("\n")
    .map((line) => line.trim())
    .filter(Boolean);
}

/** Restore the given paths to HEAD. Used when a recipe overshoots its budget. */
export async function restoreRepoPaths(root: string, paths: string[], signal?: AbortSignal): Promise<void> {
  if (paths.length === 0) return;
  await runTool("git", ["checkout", "--", ...paths], {
    cwd: root,
    timeoutMs: 120_000,
    maxOutput: 20_000,
    signal,
  });
}

export function escapeRegExp(value: string): string {
  return value.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
}

/** Read package.json as text plus parsed JSON, tolerating a missing file. */
export async function readPackageJson(
  root: string,
  logger: Logger,
): Promise<{ text: string; json: Record<string, unknown> } | null> {
  const text = await readRepoText(root, "package.json");
  if (!text) return null;
  try {
    const json = JSON.parse(text) as Record<string, unknown>;
    return { text, json };
  } catch (error) {
    logger.debug(`ignoring malformed package.json: ${(error as Error).message}`);
    return null;
  }
}

/** Replace the first match of `pattern` and report whether anything changed. */
export function replaceOnce(text: string, pattern: RegExp, replacement: string): string | null {
  if (!pattern.test(text)) return null;
  return text.replace(pattern, replacement);
}

export function describeChanges(label: string, before: string, after: string): string {
  return `${label}: ${before} → ${after}`;
}
