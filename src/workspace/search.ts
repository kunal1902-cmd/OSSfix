import path from "node:path";
import { logger } from "../logger.js";
import { readTextCapped, walkRepoFiles } from "../util/fs.js";
import { truncate } from "../util/text.js";
import { commandExists, runTool } from "../util/shell.js";

export interface SearchHit {
  path: string;
  line: number;
  text: string;
}

export interface SearchGroup {
  query: string;
  hits: SearchHit[];
}

export interface SearchOptions {
  maxPerQuery?: number;
  caseSensitive?: boolean;
  signal?: AbortSignal;
  /** Restrict to files matching these extensions (with dot, e.g. ".ts"). */
  extensions?: string[];
}

let rgAvailable: boolean | null = null;

async function hasRipgrep(): Promise<boolean> {
  if (rgAvailable === null) rgAvailable = await commandExists("rg", ["--version"]);
  return rgAvailable;
}

/**
 * Search a repository for literal strings, preferring ripgrep and falling
 * back to a bounded in-process scan. Results are de-duplicated and capped.
 */
export async function searchRepository(
  root: string,
  queries: string[],
  options: SearchOptions = {},
): Promise<SearchGroup[]> {
  const unique = [...new Set(queries.map((q) => q.trim()).filter((q) => q.length >= 2))].slice(0, 12);
  if (unique.length === 0) return [];
  const maxPerQuery = options.maxPerQuery ?? 20;
  const useRg = await hasRipgrep();
  const groups: SearchGroup[] = [];

  if (useRg) {
    for (const query of unique) {
      const hits = await ripgrepSearch(root, query, maxPerQuery, options);
      groups.push({ query, hits: dedupe(hits).slice(0, maxPerQuery) });
    }
    return groups;
  }

  logger.debug("ripgrep not found; using slow in-process search");
  const files = await walkRepoFiles(root, { maxFiles: 8_000, maxFileSize: 256 * 1024, signal: options.signal });
  for (const query of unique) {
    groups.push({ query, hits: await fallbackSearch(root, files, query, maxPerQuery, options) });
  }
  return groups;
}

async function ripgrepSearch(
  root: string,
  query: string,
  max: number,
  options: SearchOptions,
): Promise<SearchHit[]> {
  const args = [
    "--json",
    "--line-number",
    "--no-heading",
    "--color",
    "never",
    "--max-count",
    String(max),
    "--max-filesize",
    "512K",
    "--glob",
    "!**/node_modules/**",
    "--glob",
    "!**/.git/**",
    "--glob",
    "!**/dist/**",
    "--glob",
    "!**/build/**",
  ];
  if (!options.caseSensitive) args.push("--ignore-case");
  args.push("--fixed-strings", "--", query, ".");
  const result = await runTool("rg", args, {
    cwd: root,
    timeoutMs: 30_000,
    maxOutput: 200_000,
    signal: options.signal,
  });
  // rg exits 1 when there are no matches.
  if (result.code !== 0 && result.code !== 1) {
    logger.debug(`ripgrep failed for ${query}: ${truncate(result.stderr, 200)}`);
    return [];
  }

  const hits: SearchHit[] = [];
  for (const line of result.stdout.split("\n")) {
    if (hits.length >= max) break;
    if (!line.startsWith("{")) continue;
    let event: {
      type?: string;
      data?: {
        path?: { text?: string };
        line_number?: number;
        lines?: { text?: string };
      };
    };
    try {
      event = JSON.parse(line) as typeof event;
    } catch {
      continue;
    }
    if (event.type !== "match") continue;
    const file = event.data?.path?.text;
    const lineNumber = event.data?.line_number;
    const text = event.data?.lines?.text ?? "";
    if (!file || !lineNumber) continue;
    if (options.extensions && !options.extensions.includes(path.extname(file))) continue;
    hits.push({ path: file.replace(/\\/g, "/"), line: lineNumber, text: text.trim().slice(0, 300) });
  }
  return hits;
}

async function fallbackSearch(
  root: string,
  files: Array<{ path: string; size: number }>,
  query: string,
  max: number,
  options: SearchOptions,
): Promise<SearchHit[]> {
  const hits: SearchHit[] = [];
  const needle = options.caseSensitive ? query : query.toLowerCase();
  for (const file of files) {
    if (hits.length >= max) break;
    if (options.signal?.aborted) break;
    if (options.extensions && !options.extensions.includes(path.extname(file.path))) continue;
    let text: string;
    try {
      const raw = await readTextCapped(path.join(root, file.path), 256 * 1024);
      text = raw.text;
    } catch {
      continue;
    }
    if (text.includes("\0")) continue;
    const lines = text.split("\n");
    for (let index = 0; index < lines.length; index++) {
      const line = lines[index] ?? "";
      const haystack = options.caseSensitive ? line : line.toLowerCase();
      if (!haystack.includes(needle)) continue;
      hits.push({ path: file.path, line: index + 1, text: line.trim().slice(0, 300) });
      if (hits.length >= max) break;
    }
  }
  return hits;
}

function dedupe(hits: SearchHit[]): SearchHit[] {
  const seen = new Set<string>();
  return hits.filter((hit) => {
    const key = `${hit.path}:${hit.line}`;
    if (seen.has(key)) return false;
    seen.add(key);
    return true;
  });
}

/** Render search results compactly for prompts. */
export function formatSearchResults(groups: SearchGroup[], maxChars = 12_000): string {
  const parts: string[] = [];
  let used = 0;
  for (const group of groups) {
    if (group.hits.length === 0) continue;
    const header = `### matches for "${group.query}"`;
    const totalHeader = header.length + 1;
    if (used + totalHeader > maxChars) break;
    parts.push(header);
    used += totalHeader;
    for (const hit of group.hits) {
      const line = `${hit.path}:${hit.line}: ${hit.text}`;
      if (used + line.length + 1 > maxChars) {
        parts.push("… [search results truncated]");
        return parts.join("\n");
      }
      parts.push(line);
      used += line.length + 1;
    }
  }
  return parts.join("\n");
}
