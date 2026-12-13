import path from "node:path";
import { pruneRuns, runsDir } from "./store.js";
import { ensureDir, pathExists, readJson, writeJson, writeFileAtomic } from "../util/fs.js";
import { slugify } from "../util/text.js";

export type RunMode = "fix" | "batch" | "triage" | "review" | "discover";
export type RunStatus = "running" | "passed" | "failed" | "skipped" | "published" | "dry-run";

export interface RunMeta {
  id: string;
  mode: RunMode;
  startedAt: string;
  finishedAt?: string;
  repo?: string;
  issue?: { number: number; title: string; url: string };
  branch?: string;
  commit?: string;
  prUrl?: string;
  prNumber?: number;
  draft?: boolean;
  status: RunStatus;
  model?: string;
  provider?: string;
  verification?: {
    status: string;
    command?: string;
    durationMs?: number;
    reason?: string;
  };
  usage?: { inputTokens: number; outputTokens: number; calls: number };
  artifacts?: string[];
  notes?: string[];
  error?: string;
}

/**
 * Write a self-contained artifact directory per attempt. This is the audit
 * trail: every prompt-visible input, patch, test result and PR decision.
 */
export class RunRecorder {
  readonly id: string;
  readonly dir: string;
  private meta: RunMeta;
  private readonly artifacts = new Set<string>();
  private readonly usageProvider?: () => RunMeta["usage"];

  private constructor(id: string, dir: string, meta: RunMeta, usageProvider?: () => RunMeta["usage"]) {
    this.id = id;
    this.dir = dir;
    this.meta = meta;
    this.usageProvider = usageProvider;
  }

  static async create(
    baseDir: string,
    options: { mode: RunMode; repo?: string; issueNumber?: number; title?: string; usageProvider?: () => RunMeta["usage"] },
  ): Promise<RunRecorder> {
    const now = new Date();
    const stamp = [
      now.getFullYear(),
      String(now.getMonth() + 1).padStart(2, "0"),
      String(now.getDate()).padStart(2, "0"),
      "-",
      String(now.getHours()).padStart(2, "0"),
      String(now.getMinutes()).padStart(2, "0"),
      String(now.getSeconds()).padStart(2, "0"),
    ].join("");
    const repoSlug = options.repo ? options.repo.replace(/[^\w.-]+/g, "-") : "run";
    const suffix = options.issueNumber ? `-${options.issueNumber}` : "";
    const id = `${stamp}-${slugify(repoSlug, 40)}${suffix}`;
    const dir = path.join(runsDir(baseDir), id);
    await ensureDir(dir);
    const rec = new RunRecorder(
      id,
      dir,
      {
        id,
        mode: options.mode,
        startedAt: now.toISOString(),
        status: "running",
        ...(options.repo ? { repo: options.repo } : {}),
      },
      options.usageProvider,
    );
    await rec.persist();
    return rec;
  }

  get artifactDir(): string {
    return this.dir;
  }

  get currentMeta(): RunMeta {
    return { ...this.meta };
  }

  update(patch: Partial<RunMeta>): void {
    this.meta = { ...this.meta, ...patch };
  }

  async save(name: string, data: string | object): Promise<string> {
    const safe = name.replace(/[^\w.-]+/g, "_");
    const target = path.join(this.dir, safe);
    const content = typeof data === "string" ? data : `${JSON.stringify(data, null, 2)}\n`;
    await writeFileAtomic(target, content);
    this.artifacts.add(safe);
    this.meta.artifacts = [...this.artifacts].sort();
    return target;
  }

  async finish(status: RunStatus, patch: Partial<RunMeta> = {}): Promise<void> {
    this.meta = {
      ...this.meta,
      ...patch,
      status,
      finishedAt: new Date().toISOString(),
    };
    await this.persist();
    await pruneRuns(path.dirname(this.dir), 50);
  }

  async fail(error: string): Promise<void> {
    this.meta.error = error;
    await this.finish("failed");
  }

  private async persist(): Promise<void> {
    this.meta.artifacts = [...this.artifacts].sort();
    if (this.usageProvider) {
      const usage = this.usageProvider();
      if (usage) this.meta.usage = usage;
    }
    await writeJson(path.join(this.dir, "meta.json"), this.meta);
  }
}

/** List recent runs (newest first). */
export async function listRuns(baseDir: string, limit = 20): Promise<RunMeta[]> {
  const dir = runsDir(baseDir);
  if (!(await pathExists(dir))) return [];
  const fs = await import("node:fs/promises");
  const entries = (await fs.readdir(dir, { withFileTypes: true }))
    .filter((entry) => entry.isDirectory())
    .map((entry) => entry.name)
    .sort()
    .reverse()
    .slice(0, limit);
  const runs: RunMeta[] = [];
  for (const name of entries) {
    const meta = await readJson<RunMeta>(path.join(dir, name, "meta.json"));
    if (meta) runs.push(meta);
  }
  return runs;
}

export async function latestRun(baseDir: string): Promise<RunMeta | null> {
  const runs = await listRuns(baseDir, 1);
  return runs[0] ?? null;
}
