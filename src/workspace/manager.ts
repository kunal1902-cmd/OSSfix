import path from "node:path";
import type { Config } from "../config.js";
import type { GithubClient } from "../github/client.js";
import type { GithubRepository } from "../github/types.js";
import { logger as defaultLogger, type Logger } from "../logger.js";
import { UserError } from "../util/errors.js";
import { ensureDir, pathExists, removeDir } from "../util/fs.js";
import { slugify } from "../util/text.js";
import { runTool } from "../util/shell.js";
import { cloneRepository, createBranch, currentBranch, defaultBranch, gitAuthEnv } from "./git.js";

export interface Workspace {
  root: string;
  repoFullName: string;
  issueNumber: number;
  branch: string;
  baseBranch: string;
  baseSha: string;
  createdAt: string;
}

export interface PrepareWorkspaceOptions {
  cwd: string;
  config: Config;
  repo: GithubRepository;
  login: string;
  issueNumber: number;
  issueTitle: string;
  runId: string;
  token: string;
  signal?: AbortSignal;
  logger?: Logger;
}

export function branchNameFor(prefix: string, issueNumber: number, title: string): string {
  const slug = slugify(title, 40).slice(0, 40);
  const name = `${prefix}${issueNumber}-${slug}`.replace(/\/{2,}/g, "/").replace(/[-/]+$/, "");
  return name.slice(0, 200);
}

/** Clone the upstream default branch and create a dedicated fix branch. */
export async function prepareWorkspace(options: PrepareWorkspaceOptions): Promise<Workspace> {
  const logger = options.logger ?? defaultLogger;
  const { config, repo } = options;
  const baseDir = path.resolve(options.cwd, config.workspace.root);
  const root = path.join(baseDir, "workspaces", options.runId);
  await ensureDir(path.dirname(root));
  if (await pathExists(root)) {
    logger.debug(`removing stale workspace ${root}`);
    await removeDir(root);
  }

  const cloneUrl = repo.clone_url || `https://github.com/${repo.full_name}.git`;
  logger.info(`Cloning ${repo.full_name} (depth ${config.workspace.cloneDepth})`);
  await cloneRepository({
    url: cloneUrl,
    target: root,
    depth: config.workspace.cloneDepth,
    branch: repo.default_branch,
    token: options.token,
    signal: options.signal,
    timeoutMs: 600_000,
  });

  const baseBranch = await currentBranch(root, options.signal).catch(async () => await defaultBranch(root, options.signal));
  if (baseBranch !== repo.default_branch) {
    // Shallow clones can report the upstream default; trust the API's branch.
    logger.debug(`checked out ${baseBranch}, expected ${repo.default_branch}`);
  }
  const baseSha = (await runTool("git", ["rev-parse", "HEAD"], {
    cwd: root,
    timeoutMs: 30_000,
    maxOutput: 1_000,
    signal: options.signal,
  })).stdout.trim();

  const branch = branchNameFor(config.fix.branchPrefix, options.issueNumber, options.issueTitle);
  await createBranch(root, branch, options.signal);
  logger.debug(`workspace ready at ${root} on ${branch}`);

  return {
    root,
    repoFullName: repo.full_name,
    issueNumber: options.issueNumber,
    branch,
    baseBranch: repo.default_branch,
    baseSha,
    createdAt: new Date().toISOString(),
  };
}

export interface PushTargetInfo {
  owner: string;
  repo: string;
  fullName: string;
  url: string;
  isFork: boolean;
}

/**
 * Decide where the branch should live. The authenticated user's own repos are
 * pushed directly; everything else goes through a fork unless disabled.
 */
export async function resolvePushTarget(options: {
  client: GithubClient;
  config: Config;
  repo: GithubRepository;
  login: string;
  signal?: AbortSignal;
  logger?: Logger;
}): Promise<PushTargetInfo> {
  const logger = options.logger ?? defaultLogger;
  const [owner] = options.repo.full_name.split("/");
  if (owner?.toLowerCase() === options.login.toLowerCase()) {
    return {
      owner: owner!,
      repo: options.repo.name,
      fullName: options.repo.full_name,
      url: options.repo.clone_url || `https://github.com/${options.repo.full_name}.git`,
      isFork: false,
    };
  }

  if (!options.config.github.fork) {
    if (!options.client.canPush(options.repo)) {
      throw new UserError(
        `You do not have push access to ${options.repo.full_name} and forking is disabled.`,
        { hint: "Set github.fork: true in the config, or work on a repository you own." },
      );
    }
    return {
      owner: owner!,
      repo: options.repo.name,
      fullName: options.repo.full_name,
      url: options.repo.clone_url,
      isFork: false,
    };
  }

  const fork = await options.client.ensureFork(owner!, options.repo.name, options.login, {
    waitMs: options.config.github.forkWaitMs,
    signal: options.signal,
  });
  logger.info(`Using fork ${fork.owner}/${fork.repo}${fork.created ? " (created)" : ""}`);
  return {
    owner: fork.owner,
    repo: fork.repo,
    fullName: `${fork.owner}/${fork.repo}`,
    url: `https://github.com/${fork.owner}/${fork.repo}.git`,
    isFork: true,
  };
}

export async function cleanupWorkspace(root: string, keep: boolean, logger: Logger = defaultLogger): Promise<void> {
  if (keep) {
    logger.info(`Workspace kept at ${root}`);
    return;
  }
  await removeDir(root).catch((error) => {
    logger.warn(`Could not remove workspace ${root}: ${(error as Error).message}`);
  });
}

/** Token-bearing environment for ad-hoc git commands (kept out of argv). */
export function workspaceGitEnv(token: string): NodeJS.ProcessEnv {
  return gitAuthEnv(token);
}
