import { constants } from "node:fs";
import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { UserError } from "./errors.js";

export function expandHome(input: string): string {
  if (input === "~") return os.homedir();
  if (input.startsWith("~/") || input.startsWith("~\\")) {
    return path.join(os.homedir(), input.slice(2));
  }
  return input;
}

export function resolvePath(input: string, base = process.cwd()): string {
  const expanded = expandHome(input);
  return path.isAbsolute(expanded) ? path.normalize(expanded) : path.resolve(base, expanded);
}

export async function pathExists(target: string): Promise<boolean> {
  try {
    await fs.access(target, constants.F_OK);
    return true;
  } catch {
    return false;
  }
}

export async function ensureDir(target: string): Promise<string> {
  await fs.mkdir(target, { recursive: true });
  return target;
}

export async function readText(target: string): Promise<string> {
  return fs.readFile(target, "utf8");
}

export async function readTextIfExists(target: string): Promise<string | null> {
  try {
    return await fs.readFile(target, "utf8");
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return null;
    throw error;
  }
}

/** Read at most `maxBytes` from a file, returning a truncation note. */
export async function readTextCapped(
  target: string,
  maxBytes = 200_000,
): Promise<{ text: string; truncated: boolean; size: number }> {
  const stat = await fs.stat(target);
  if (!stat.isFile()) {
    throw new UserError(`Not a file: ${target}`);
  }
  if (stat.size <= maxBytes) {
    return { text: await fs.readFile(target, "utf8"), truncated: false, size: stat.size };
  }
  const handle = await fs.open(target, "r");
  try {
    const buffer = Buffer.alloc(maxBytes);
    await handle.read(buffer, 0, maxBytes, 0);
    return {
      text: `${buffer.toString("utf8")}\n… [file truncated at ${maxBytes} bytes]`,
      truncated: true,
      size: stat.size,
    };
  } finally {
    await handle.close();
  }
}

/** Write via a temp file + rename so a crash cannot leave a half-written file. */
export async function writeFileAtomic(target: string, data: string | Uint8Array): Promise<void> {
  await ensureDir(path.dirname(target));
  const temp = `${target}.${process.pid}.${Date.now()}.tmp`;
  try {
    await fs.writeFile(temp, data);
    await fs.rename(temp, target);
  } catch (error) {
    await fs.rm(temp, { force: true }).catch(() => undefined);
    throw error;
  }
}

export async function writeJson(target: string, value: unknown): Promise<void> {
  await writeFileAtomic(target, `${JSON.stringify(value, null, 2)}\n`);
}

export async function readJson<T>(target: string): Promise<T | null> {
  const text = await readTextIfExists(target);
  if (text === null) return null;
  try {
    return JSON.parse(text) as T;
  } catch (error) {
    throw new UserError(`Invalid JSON in ${target}`, { hint: (error as Error).message });
  }
}

export async function removeDir(target: string): Promise<void> {
  await fs.rm(target, { recursive: true, force: true, maxRetries: 3, retryDelay: 100 });
}

/** True when `child` is inside `parent` (or equal to it). */
export function isInside(parent: string, child: string): boolean {
  const resolvedParent = path.resolve(parent);
  const resolvedChild = path.resolve(child);
  const relative = path.relative(resolvedParent, resolvedChild);
  return relative === "" || (!relative.startsWith("..") && !path.isAbsolute(relative));
}

/**
 * Resolve a repo-relative path and guarantee it stays inside the repository.
 * Rejects absolute paths, traversal and NUL bytes.
 */
export function safeRepoPath(root: string, relative: string): string {
  if (!relative || relative.includes("\0")) {
    throw new UserError("Invalid file path in patch (empty or contains NUL)");
  }
  if (path.isAbsolute(relative)) {
    throw new UserError(`Patch may not touch absolute paths: ${relative}`);
  }
  const normalised = relative.replace(/\\/g, "/").replace(/^\.\//, "");
  const resolved = path.resolve(root, normalised);
  if (!isInside(root, resolved) || resolved === path.resolve(root)) {
    throw new UserError(`Patch path escapes the repository: ${relative}`);
  }
  return resolved;
}

export function repoRelative(root: string, absolute: string): string {
  return path.relative(root, absolute).replace(/\\/g, "/");
}

const DEFAULT_IGNORED_DIRS = new Set([
  ".git",
  ".hg",
  ".svn",
  ".ossfix",
  "node_modules",
  "bower_components",
  "vendor",
  "dist",
  "build",
  "out",
  "target",
  "coverage",
  ".next",
  ".nuxt",
  ".svelte-kit",
  ".turbo",
  ".cache",
  ".venv",
  "venv",
  "env",
  "__pycache__",
  ".pytest_cache",
  ".mypy_cache",
  ".ruff_cache",
  ".tox",
  ".gradle",
  ".idea",
  ".vscode",
  "Pods",
  "DerivedData",
  ".terraform",
]);

export interface WalkOptions {
  ignoreDirs?: Iterable<string>;
  maxFiles?: number;
  maxFileSize?: number;
  signal?: AbortSignal;
}

export interface WalkedFile {
  path: string;
  size: number;
}

/**
 * List repository files without descending into dependency/build folders.
 * Symlinks are skipped so a repo cannot escape its own directory.
 */
export async function walkRepoFiles(root: string, options: WalkOptions = {}): Promise<WalkedFile[]> {
  const ignored = new Set([...DEFAULT_IGNORED_DIRS, ...(options.ignoreDirs ?? [])]);
  const maxFiles = options.maxFiles ?? 20_000;
  const maxFileSize = options.maxFileSize ?? 512 * 1024;
  const results: WalkedFile[] = [];

  const visit = async (dir: string, depth: number): Promise<void> => {
    if (options.signal?.aborted) return;
    if (depth > 12 || results.length >= maxFiles) return;
    let entries;
    try {
      entries = await fs.readdir(dir, { withFileTypes: true });
    } catch {
      return;
    }
    entries.sort((a, b) => a.name.localeCompare(b.name));
    for (const entry of entries) {
      if (options.signal?.aborted) return;
      if (results.length >= maxFiles) return;
      if (entry.name === ".git" || ignored.has(entry.name)) continue;
      if (entry.isSymbolicLink()) continue;
      const absolute = path.join(dir, entry.name);
      if (entry.isDirectory()) {
        await visit(absolute, depth + 1);
        continue;
      }
      if (!entry.isFile()) continue;
      try {
        const stat = await fs.stat(absolute);
        if (stat.size > maxFileSize) continue;
        results.push({ path: repoRelative(root, absolute), size: stat.size });
      } catch {
        // unreadable file, skip
      }
    }
  };

  await visit(root, 0);
  return results;
}

/** Refuse binaries and other files that must never be edited by the bot. */
export function looksBinary(buffer: Buffer): boolean {
  const sample = buffer.subarray(0, 8000);
  for (const byte of sample) {
    if (byte === 0) return true;
  }
  return false;
}

export async function fileLooksBinary(target: string): Promise<boolean> {
  const handle = await fs.open(target, "r");
  try {
    const buffer = Buffer.alloc(8000);
    const { bytesRead } = await handle.read(buffer, 0, 8000, 0);
    return looksBinary(buffer.subarray(0, bytesRead));
  } finally {
    await handle.close();
  }
}

export async function countFileLines(target: string): Promise<number> {
  const text = await fs.readFile(target, "utf8");
  if (!text) return 0;
  return text.split("\n").length;
}
