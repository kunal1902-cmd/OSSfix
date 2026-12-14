import path from "node:path";
import { logger } from "../logger.js";
import { UserError } from "../util/errors.js";
import { ensureDir, pathExists, readJson, removeDir, writeJson } from "../util/fs.js";
import { sleep } from "../util/async.js";

export const STATE_VERSION = 1;

export type IssueStatus =
  | "attempted"
  | "fixed"
  | "pr-opened"
  | "failed"
  | "skipped"
  | "needs-info"
  | "unsupported";

export interface IssueRecord {
  key: string;
  repo: string;
  number: number;
  title: string;
  url: string;
  status: IssueStatus;
  attempts: number;
  firstAttemptAt: string;
  lastAttemptAt: string;
  prUrl?: string;
  prNumber?: number;
  branch?: string;
  runId?: string;
  reason?: string;
}

export interface PullRequestRecord {
  repo: string;
  number: number;
  url: string;
  issueNumber: number;
  issueUrl: string;
  openedAt: string;
  runId: string;
  draft: boolean;
  title: string;
}

export interface DailyUsage {
  issues: number;
  prs: number;
}

/** An issue claim posted by ossfix, so it can be released if nothing lands. */
export interface ClaimRecord {
  repo: string;
  number: number;
  login: string;
  commentId: number;
  commentUrl: string;
  claimedAt: string;
  expiresAt: string;
  /** Whether the issue was assigned to `login` as part of the claim. */
  assigned: boolean;
}

export interface OssfixState {
  version: number;
  createdAt: string;
  updatedAt: string;
  issues: Record<string, IssueRecord>;
  pullRequests: PullRequestRecord[];
  usage: Record<string, DailyUsage>;
  claims: Record<string, ClaimRecord>;
  /** Optional user login used for budget bookkeeping. */
  login?: string;
}

export function emptyState(): OssfixState {
  const now = new Date().toISOString();
  return {
    version: STATE_VERSION,
    createdAt: now,
    updatedAt: now,
    issues: {},
    pullRequests: [],
    usage: {},
    claims: {},
  };
}

export function issueKey(repo: string, number: number): string {
  return `${repo.toLowerCase()}#${number}`;
}

export function todayKey(date = new Date()): string {
  const year = date.getFullYear();
  const month = String(date.getMonth() + 1).padStart(2, "0");
  const day = String(date.getDate()).padStart(2, "0");
  return `${year}-${month}-${day}`;
}

export function statePath(baseDir: string): string {
  return path.join(baseDir, "state.json");
}

export function runsDir(baseDir: string): string {
  return path.join(baseDir, "runs");
}

/** Load state, returning an empty state when the file does not exist. */
export async function loadState(baseDir: string): Promise<OssfixState> {
  const loaded = await readJson<Partial<OssfixState>>(statePath(baseDir)).catch((error) => {
    throw new UserError(`Could not read state file ${statePath(baseDir)}`, {
      hint: (error as Error).message,
    });
  });
  if (!loaded) return emptyState();
  const state = emptyState();
  if (typeof loaded !== "object") return state;
  state.createdAt = typeof loaded.createdAt === "string" ? loaded.createdAt : state.createdAt;
  state.updatedAt = typeof loaded.updatedAt === "string" ? loaded.updatedAt : state.updatedAt;
  state.issues = (loaded.issues && typeof loaded.issues === "object" ? loaded.issues : {}) as Record<string, IssueRecord>;
  state.pullRequests = Array.isArray(loaded.pullRequests) ? (loaded.pullRequests as PullRequestRecord[]) : [];
  state.usage = (loaded.usage && typeof loaded.usage === "object" ? loaded.usage : {}) as Record<string, DailyUsage>;
  state.claims = (loaded.claims && typeof loaded.claims === "object" ? loaded.claims : {}) as Record<string, ClaimRecord>;
  state.login = typeof loaded.login === "string" ? loaded.login : undefined;
  return state;
}

export async function saveState(baseDir: string, state: OssfixState): Promise<void> {
  state.updatedAt = new Date().toISOString();
  await ensureDir(baseDir);
  await writeJson(statePath(baseDir), state);
}

/** Serialise state mutations with a stale-aware lock file. */
export async function withStateLock<T>(baseDir: string, fn: () => Promise<T>): Promise<T> {
  await ensureDir(baseDir);
  const lockPath = path.join(baseDir, "state.lock");
  const deadline = Date.now() + 15_000;
  let acquired = false;
  while (Date.now() < deadline) {
    try {
      const fs = await import("node:fs/promises");
      await fs.writeFile(lockPath, JSON.stringify({ pid: process.pid, at: Date.now() }), { flag: "wx" });
      acquired = true;
      break;
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== "EEXIST") throw error;
      // Break a stale lock older than two minutes.
      try {
        const fs = await import("node:fs/promises");
        const stat = await fs.stat(lockPath);
        if (Date.now() - stat.mtimeMs > 120_000) {
          await fs.rm(lockPath, { force: true });
          continue;
        }
      } catch {
        // lock disappeared; retry
      }
      await sleep(150);
    }
  }
  if (!acquired) {
    throw new UserError(`Could not acquire state lock: ${lockPath}`, {
      hint: "Another ossfix process may be running. Delete the lock file if it is stale.",
    });
  }
  try {
    return await fn();
  } finally {
    const fs = await import("node:fs/promises");
    await fs.rm(lockPath, { force: true }).catch(() => undefined);
  }
}

/** Load → mutate → save under a lock. */
export async function updateState<T>(
  baseDir: string,
  mutator: (state: OssfixState) => T | Promise<T>,
): Promise<T> {
  return withStateLock(baseDir, async () => {
    const state = await loadState(baseDir);
    const result = await mutator(state);
    await saveState(baseDir, state);
    return result;
  });
}

export interface IssueAttemptInput {
  repo: string;
  number: number;
  title: string;
  url: string;
  status: IssueStatus;
  reason?: string;
  branch?: string;
  runId?: string;
  prUrl?: string;
  prNumber?: number;
}

/** Record an attempt/result for an issue. */
export async function recordIssueAttempt(baseDir: string, input: IssueAttemptInput): Promise<IssueRecord> {
  return updateState(baseDir, (state) => {
    const key = issueKey(input.repo, input.number);
    const now = new Date().toISOString();
    const existing = state.issues[key];
    const record: IssueRecord = {
      key,
      repo: input.repo,
      number: input.number,
      title: input.title,
      url: input.url,
      status: input.status,
      attempts: (existing?.attempts ?? 0) + 1,
      firstAttemptAt: existing?.firstAttemptAt ?? now,
      lastAttemptAt: now,
      prUrl: input.prUrl ?? existing?.prUrl,
      prNumber: input.prNumber ?? existing?.prNumber,
      branch: input.branch ?? existing?.branch,
      runId: input.runId ?? existing?.runId,
      reason: input.reason ?? existing?.reason,
    };
    state.issues[key] = record;
    const day = todayKey();
    state.usage[day] ??= { issues: 0, prs: 0 };
    state.usage[day].issues += 1;
    return record;
  });
}

export async function recordPullRequest(
  baseDir: string,
  record: Omit<PullRequestRecord, "openedAt"> & { openedAt?: string },
): Promise<void> {
  await updateState(baseDir, (state) => {
    const full: PullRequestRecord = { ...record, openedAt: record.openedAt ?? new Date().toISOString() };
    state.pullRequests.unshift(full);
    state.pullRequests = state.pullRequests.slice(0, 1_000);
    const day = todayKey();
    state.usage[day] ??= { issues: 0, prs: 0 };
    state.usage[day].prs += 1;
  });
}

export async function getIssueRecord(baseDir: string, repo: string, number: number): Promise<IssueRecord | null> {
  const state = await loadState(baseDir);
  return state.issues[issueKey(repo, number)] ?? null;
}

export async function countPrsToday(baseDir: string, date = new Date()): Promise<number> {
  const state = await loadState(baseDir);
  return state.usage[todayKey(date)]?.prs ?? 0;
}

export async function countIssuesToday(baseDir: string, date = new Date()): Promise<number> {
  const state = await loadState(baseDir);
  return state.usage[todayKey(date)]?.issues ?? 0;
}

export async function getClaim(baseDir: string, repo: string, number: number): Promise<ClaimRecord | null> {
  const state = await loadState(baseDir);
  return state.claims[issueKey(repo, number)] ?? null;
}

export async function setClaim(baseDir: string, claim: ClaimRecord): Promise<ClaimRecord> {
  return updateState(baseDir, (state) => {
    state.claims[issueKey(claim.repo, claim.number)] = claim;
    return claim;
  });
}

export async function deleteClaim(baseDir: string, repo: string, number: number): Promise<void> {
  await updateState(baseDir, (state) => {
    delete state.claims[issueKey(repo, number)];
  });
}

export async function listClaims(baseDir: string): Promise<ClaimRecord[]> {
  const state = await loadState(baseDir);
  return Object.values(state.claims).sort((a, b) => a.expiresAt.localeCompare(b.expiresAt));
}

/** Remove old run directories, keeping the newest `keep`. */
export async function pruneRuns(baseDir: string, keep = 50): Promise<number> {
  const fs = await import("node:fs/promises");
  const dir = runsDir(baseDir);
  if (!(await pathExists(dir))) return 0;
  const entries = (await fs.readdir(dir, { withFileTypes: true }))
    .filter((entry) => entry.isDirectory())
    .map((entry) => entry.name)
    .sort();
  const remove = entries.slice(0, Math.max(0, entries.length - keep));
  for (const name of remove) {
    await removeDir(path.join(dir, name));
  }
  if (remove.length > 0) logger.debug(`pruned ${remove.length} old run(s)`);
  return remove.length;
}

export async function stateSummary(baseDir: string): Promise<{
  issues: number;
  prs: number;
  byStatus: Record<string, number>;
  today: DailyUsage;
}> {
  const state = await loadState(baseDir);
  const byStatus: Record<string, number> = {};
  for (const record of Object.values(state.issues)) {
    byStatus[record.status] = (byStatus[record.status] ?? 0) + 1;
  }
  return {
    issues: Object.keys(state.issues).length,
    prs: state.pullRequests.length,
    byStatus,
    today: state.usage[todayKey()] ?? { issues: 0, prs: 0 },
  };
}
