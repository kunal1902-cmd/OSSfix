import path from "node:path";
import { UserError } from "../util/errors.js";
import { redact } from "../util/secrets.js";
import { runTool, type RunOptions } from "../util/shell.js";
import { truncate, truncateTail } from "../util/text.js";

export interface GitOptions {
  cwd: string;
  signal?: AbortSignal;
  timeoutMs?: number;
  maxOutput?: number;
}

/** Environment that authenticates git over HTTPS without putting the token in argv. */
export function gitAuthEnv(token: string | undefined): NodeJS.ProcessEnv {
  if (!token) return {};
  const basic = Buffer.from(`x-access-token:${token}`, "utf8").toString("base64");
  return {
    GIT_CONFIG_COUNT: "1",
    GIT_CONFIG_KEY_0: "http.extraHeader",
    GIT_CONFIG_VALUE_0: `AUTHORIZATION: basic ${basic}`,
  };
}

async function git(
  options: GitOptions,
  args: string[],
  extra?: { env?: NodeJS.ProcessEnv; allowFailure?: boolean; timeoutMs?: number; maxOutput?: number },
) {
  const runOptions: RunOptions = {
    cwd: options.cwd,
    timeoutMs: extra?.timeoutMs ?? options.timeoutMs ?? 180_000,
    maxOutput: extra?.maxOutput ?? options.maxOutput ?? 30_000,
    signal: options.signal,
    env: extra?.env,
  };
  const result = await runTool("git", ["-c", "core.autocrlf=false", "-c", "advice.detachedHead=false", ...args], runOptions);
  if (result.code !== 0 && !extra?.allowFailure) {
    const detail = truncateTail(`${result.stdout}\n${result.stderr}`.trim(), 1_500);
    throw new UserError(`git ${args[0]} failed in ${options.cwd}`, {
      hint: redact(detail) || `Exit code ${result.code}`,
    });
  }
  return result;
}

/** Clone a repository shallowly into `target`. Existing directories are refused. */
export async function cloneRepository(options: {
  url: string;
  target: string;
  depth?: number;
  branch?: string;
  token?: string;
  signal?: AbortSignal;
  timeoutMs?: number;
}): Promise<void> {
  const args = [
    "clone",
    "--depth",
    String(options.depth ?? 20),
    "--single-branch",
    "--no-tags",
    "--config",
    "core.autocrlf=false",
  ];
  if (options.branch) args.push("--branch", options.branch);
  args.push(options.url, options.target);

  // Clone into a temporary parent so a failed clone leaves no half-repo.
  const parent = path.dirname(options.target);
  const result = await runTool("git", args, {
    cwd: parent,
    timeoutMs: options.timeoutMs ?? 600_000,
    maxOutput: 30_000,
    signal: options.signal,
    env: gitAuthEnv(options.token),
  });
  if (result.code !== 0) {
    const detail = truncateTail(`${result.stdout}\n${result.stderr}`.trim(), 1_800);
    throw new UserError(`Failed to clone ${options.url}`, {
      hint: redact(detail) || `git exited with ${result.code}`,
    });
  }
}

export async function isGitRepository(cwd: string): Promise<boolean> {
  try {
    const result = await runTool("git", ["rev-parse", "--is-inside-work-tree"], {
      cwd,
      timeoutMs: 15_000,
      maxOutput: 500,
    });
    return result.code === 0 && result.stdout.trim() === "true";
  } catch {
    return false;
  }
}

export async function currentBranch(cwd: string, signal?: AbortSignal): Promise<string> {
  const result = await git({ cwd, signal }, ["symbolic-ref", "--quiet", "--short", "HEAD"]);
  return result.stdout.trim();
}

export async function defaultBranch(cwd: string, signal?: AbortSignal): Promise<string> {
  const remoteHead = await git({ cwd, signal }, ["symbolic-ref", "--quiet", "--short", "refs/remotes/origin/HEAD"], {
    allowFailure: true,
  });
  const value = remoteHead.stdout.trim();
  if (value) return value.replace(/^origin\//, "");
  const branch = await git({ cwd, signal }, ["rev-parse", "--abbrev-ref", "HEAD"]);
  return branch.stdout.trim() || "main";
}

export async function createBranch(cwd: string, branch: string, signal?: AbortSignal): Promise<void> {
  const check = await git({ cwd, signal }, ["check-ref-format", "--branch", branch], { allowFailure: true });
  if (check.code !== 0) {
    throw new UserError(`Invalid branch name: ${branch}`);
  }
  const created = await git({ cwd, signal }, ["switch", "-c", branch], { allowFailure: true });
  if (created.code !== 0) {
    // Branch already exists (e.g. resuming an attempt): switch to it.
    await git({ cwd, signal }, ["switch", branch]);
  }
  const status = await git({ cwd, signal }, ["status", "--porcelain"]);
  if (status.stdout.trim()) {
    throw new UserError("Workspace has uncommitted changes before the fix started.", {
      hint: "Delete .ossfix/workspaces and retry, or report this as a bug.",
    });
  }
}

export async function repositorySizeMb(cwd: string): Promise<number> {
  const result = await git({ cwd }, ["count-objects", "-v"]);
  let kb = 0;
  for (const line of result.stdout.split("\n")) {
    const match = /^size-pack:\s*(\d+)/.exec(line.trim());
    if (match) kb = Number(match[1]);
  }
  if (!kb) {
    const du = await runTool("git", ["ls-files", "-z"], { cwd, timeoutMs: 60_000, maxOutput: 4_000_000 });
    kb = Math.round(Buffer.byteLength(du.stdout) / 1024);
  }
  return kb / 1024;
}

export async function listTrackedFiles(cwd: string, signal?: AbortSignal): Promise<string[]> {
  const result = await git({ cwd, signal }, ["ls-files", "-z"], { timeoutMs: 60_000, maxOutput: 8_000_000 });
  return result.stdout.split("\0").filter(Boolean);
}

export interface StatusSummary {
  dirty: boolean;
  entries: string[];
}

export async function status(cwd: string, signal?: AbortSignal): Promise<StatusSummary> {
  const result = await git({ cwd, signal }, ["status", "--porcelain"]);
  const entries = result.stdout.split("\n").map((line) => line.trimEnd()).filter(Boolean);
  return { dirty: entries.length > 0, entries };
}

export async function stageAll(cwd: string, signal?: AbortSignal): Promise<void> {
  await git({ cwd, signal }, ["add", "--all"]);
}

export interface CommitIdentity {
  name: string;
  email: string;
  signoff?: boolean;
}

export async function configureIdentity(cwd: string, identity: CommitIdentity, signal?: AbortSignal): Promise<void> {
  await git({ cwd, signal }, ["config", "user.name", identity.name]);
  await git({ cwd, signal }, ["config", "user.email", identity.email]);
  await git({ cwd, signal }, ["config", "commit.gpgsign", "false"]);
  if (identity.signoff) {
    await git({ cwd, signal }, ["config", "format.signoff", "true"]);
  }
}

export interface CommitResult {
  sha: string;
  shortSha: string;
  committed: boolean;
  subject: string;
}

/** Stage everything and commit. Returns committed=false when there is no diff. */
export async function commitAll(
  cwd: string,
  message: string,
  identity: CommitIdentity,
  signal?: AbortSignal,
): Promise<CommitResult> {
  await configureIdentity(cwd, identity, signal);
  const before = await status(cwd, signal);
  if (!before.dirty) {
    return { sha: "", shortSha: "", committed: false, subject: message.split("\n")[0] ?? "" };
  }
  await stageAll(cwd, signal);
  const args = ["commit", "-m", message];
  if (identity.signoff) args.push("--signoff");
  await git({ cwd, signal }, args);
  const rev = await git({ cwd, signal }, ["rev-parse", "HEAD"]);
  const short = await git({ cwd, signal }, ["rev-parse", "--short", "HEAD"]);
  return {
    sha: rev.stdout.trim(),
    shortSha: short.stdout.trim(),
    committed: true,
    subject: message.split("\n")[0] ?? "",
  };
}

export interface DiffStat {
  files: string[];
  filesChanged: number;
  additions: number;
  deletions: number;
  diffLines: number;
}

export async function diffStat(cwd: string, base = "HEAD", signal?: AbortSignal): Promise<DiffStat> {
  const numstat = await git({ cwd, signal }, ["diff", "--numstat", base]);
  let additions = 0;
  let deletions = 0;
  const files: string[] = [];
  for (const line of numstat.stdout.split("\n")) {
    if (!line.trim()) continue;
    const [add, del, ...rest] = line.split("\t");
    if (add === "-" || del === "-") continue; // binary
    additions += Number(add ?? 0);
    deletions += Number(del ?? 0);
    const file = rest.join("\t");
    if (file) files.push(file);
  }
  const fullDiff = await git({ cwd, signal }, ["diff", base, "--no-color", "--unified=3"], {
    timeoutMs: 60_000,
    maxOutput: 200_000,
  });
  return {
    files,
    filesChanged: files.length,
    additions,
    deletions,
    diffLines: fullDiff.stdout.split("\n").length,
  };
}

export async function diffText(cwd: string, base = "HEAD", signal?: AbortSignal): Promise<string> {
  const result = await git({ cwd, signal }, ["diff", base, "--no-color", "--unified=3"], {
    timeoutMs: 60_000,
    maxOutput: 300_000,
  });
  return result.stdout;
}

export async function diffCheck(cwd: string, signal?: AbortSignal): Promise<{ ok: boolean; output: string }> {
  // --check reports conflict markers and trailing whitespace problems.
  const result = await git({ cwd, signal }, ["diff", "--check", "HEAD"], { allowFailure: true });
  return { ok: result.code === 0, output: result.stdout.trim() };
}

export interface PushTarget {
  /** HTTPS repository URL to push to (usually the fork). */
  url: string;
  branch: string;
  token?: string;
  force?: boolean;
  signal?: AbortSignal;
}

/** Push HEAD to a branch on a remote URL using an extra-header credential. */
export async function pushBranch(cwd: string, target: PushTarget): Promise<void> {
  const args = ["push", "--porcelain", "--no-verify"];
  if (target.force) args.push("--force");
  args.push(target.url, `HEAD:refs/heads/${target.branch}`);
  const result = await runTool("git", args, {
    cwd,
    timeoutMs: 300_000,
    maxOutput: 20_000,
    signal: target.signal,
    env: gitAuthEnv(target.token),
  });
  if (result.code !== 0) {
    const detail = truncateTail(`${result.stdout}\n${result.stderr}`.trim(), 1_800);
    throw new UserError(`Failed to push branch ${target.branch}`, {
      hint: redact(detail) || "Check that the token has contents:write permission on the fork.",
    });
  }
}

export interface RemoteInfo {
  url: string;
  name: string;
}

export async function getRemote(cwd: string, name = "origin", signal?: AbortSignal): Promise<RemoteInfo | null> {
  const result = await git({ cwd, signal }, ["remote", "get-url", name], { allowFailure: true });
  if (result.code !== 0) return null;
  return { name, url: result.stdout.trim() };
}

export async function setRemote(cwd: string, name: string, url: string, signal?: AbortSignal): Promise<void> {
  const existing = await getRemote(cwd, name, signal);
  if (existing) {
    await git({ cwd, signal }, ["remote", "set-url", name, url]);
  } else {
    await git({ cwd, signal }, ["remote", "add", name, url]);
  }
}

export interface CommitStyle {
  conventional: boolean;
  examples: string[];
}

/** Inspect recent subjects so generated commits match repository conventions. */
export async function inspectCommitStyle(cwd: string, signal?: AbortSignal): Promise<CommitStyle> {
  const result = await git({ cwd, signal }, ["log", "-20", "--format=%s"], { allowFailure: true });
  const examples = result.stdout
    .split("\n")
    .map((line) => line.trim())
    .filter(Boolean);
  const conventional = examples.filter((subject) =>
    /^(feat|fix|docs|style|refactor|perf|test|build|ci|chore|revert)(\([\w ./-]+\))?!?: /.test(subject),
  ).length;
  return {
    conventional: examples.length > 0 ? conventional / examples.length >= 0.4 : false,
    examples: examples.slice(0, 8),
  };
}

/** Best-effort list of files changed by HEAD relative to its parent. */
export async function filesChangedInHead(cwd: string, signal?: AbortSignal): Promise<string[]> {
  const result = await git({ cwd, signal }, ["show", "--pretty=format:", "--name-only", "HEAD"], {
    allowFailure: true,
  });
  return result.stdout
    .split("\n")
    .map((line) => line.trim())
    .filter(Boolean);
}

export function shortOutput(result: { stdout: string; stderr: string }, max = 400): string {
  return truncate(redact(`${result.stdout}\n${result.stderr}`.trim()), max);
}
