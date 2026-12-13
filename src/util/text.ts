/** Split text into lines, normalise line endings. */
export function toLines(text: string): string[] {
  return text.replace(/\r\n?/g, "\n").split("\n");
}

/** Remove ANSI escape sequences (colour codes from test output, etc.). */
export function stripAnsi(text: string): string {
  // eslint-disable-next-line no-control-regex
  return text.replace(/\u001B(?:[@-Z\\-_]|\[[0-?]*[ -/]*[@-~])/g, "");
}

export function truncate(text: string, max: number, note = "\n… [truncated]"): string {
  if (max <= 0) return "";
  if (text.length <= max) return text;
  return text.slice(0, Math.max(0, max - note.length)) + note;
}

/** Keep the tail of a long process log — the interesting part is usually the end. */
export function truncateTail(text: string, max: number, note = "[truncated] …\n"): string {
  if (max <= 0) return "";
  if (text.length <= max) return text;
  return note + text.slice(text.length - Math.max(0, max - note.length));
}

export function slugify(input: string, max = 60): string {
  const slug = input
    .toLowerCase()
    .replace(/['"`]/g, "")
    .replace(/[^a-z0-9]+/g, "-")
    .replace(/^-+|-+$/g, "")
    .replace(/-{2,}/g, "-");
  return slug.slice(0, max).replace(/-+$/g, "") || "issue";
}

export function indent(text: string, spaces = 2): string {
  const pad = " ".repeat(spaces);
  return text
    .split("\n")
    .map((line) => (line.length ? pad + line : line))
    .join("\n");
}

export function humanBytes(bytes: number): string {
  if (bytes < 1024) return `${bytes} B`;
  const units = ["KB", "MB", "GB", "TB"];
  let value = bytes / 1024;
  let unit = 0;
  while (value >= 1024 && unit < units.length - 1) {
    value /= 1024;
    unit++;
  }
  return `${value.toFixed(value >= 10 ? 0 : 1)} ${units[unit]}`;
}

export function formatDuration(ms: number): string {
  if (ms < 1000) return `${Math.round(ms)}ms`;
  const seconds = ms / 1000;
  if (seconds < 60) return `${seconds.toFixed(1)}s`;
  const minutes = Math.floor(seconds / 60);
  const rest = Math.round(seconds % 60);
  return `${minutes}m ${rest}s`;
}

export function plural(count: number, singular: string, pluralForm = `${singular}s`): string {
  return `${count} ${count === 1 ? singular : pluralForm}`;
}

/** "owner/repo" formatted handle, tolerant of URLs and trailing paths. */
export function parseRepoRef(input: string): { owner: string; repo: string } {
  const cleaned = input
    .trim()
    .replace(/^https?:\/\/github\.com\//i, "")
    .replace(/\.git$/i, "")
    .replace(/^\/+/, "");
  const parts = cleaned.split(/[/#\s]/).filter(Boolean);
  if (parts.length < 2) {
    throw new Error(`Invalid repository reference: "${input}" (expected owner/repo)`);
  }
  const owner = parts[0]!;
  const repo = parts[1]!;
  if (!/^[\w.-]+$/.test(owner) || !/^[\w.-]+$/.test(repo)) {
    throw new Error(`Invalid repository reference: "${input}"`);
  }
  return { owner, repo };
}

export interface IssueRef {
  owner: string;
  repo: string;
  number: number;
}

/** Accepts a URL, `owner/repo#123`, or `owner/repo 123`. */
export function parseIssueRef(input: string): IssueRef {
  const trimmed = input.trim();
  const url = /^https?:\/\/github\.com\/([^/\s]+)\/([^/\s]+)\/issues\/(\d+)/i.exec(trimmed);
  if (url) {
    return { owner: url[1]!, repo: url[2]!, number: Number(url[3]) };
  }
  const pathRef = /^([\w.-]+)\/([\w.-]+)\/(?:issues|pull)\/(\d+)\/?$/i.exec(trimmed);
  if (pathRef) {
    return { owner: pathRef[1]!, repo: pathRef[2]!, number: Number(pathRef[3]) };
  }
  const hash = /^([\w.-]+)\/([\w.-]+)[#/\s]+(\d+)$/.exec(trimmed);
  if (hash) {
    return { owner: hash[1]!, repo: hash[2]!, number: Number(hash[3]) };
  }
  throw new Error(
    `Invalid issue reference: "${input}" (expected https://github.com/owner/repo/issues/123 or owner/repo#123)`,
  );
}

export function parsePrRef(input: string): { owner: string; repo: string; number: number } {
  const trimmed = input.trim();
  const url = /^https?:\/\/github\.com\/([^/\s]+)\/([^/\s]+)\/pull\/(\d+)/i.exec(trimmed);
  if (url) return { owner: url[1]!, repo: url[2]!, number: Number(url[3]) };
  const pathRef = /^([\w.-]+)\/([\w.-]+)\/pull\/(\d+)\/?$/i.exec(trimmed);
  if (pathRef) return { owner: pathRef[1]!, repo: pathRef[2]!, number: Number(pathRef[3]) };
  const hash = /^([\w.-]+)\/([\w.-]+)[#/\s]+(\d+)$/.exec(trimmed);
  if (hash) return { owner: hash[1]!, repo: hash[2]!, number: Number(hash[3]) };
  throw new Error(
    `Invalid pull request reference: "${input}" (expected https://github.com/owner/repo/pull/123 or owner/repo#123)`,
  );
}

const STOPWORDS = new Set(
  `a about above after again against all also am an and any are aren't as at be because been before being below between both but by can't cannot could couldn't did didn't do does doesn't doing don't down during each few for from further had hadn't has hasn't have haven't having he her here hers herself him himself his how i if in into is isn't it its itself just let's me more most mustn't my myself no nor not of off on once only or other ought our ours ourselves out over own same shan't she should shouldn't so some such than that that's the their theirs them themselves then there these they this those through to too under until up very was wasn't we were weren't what when where which while who whom why with won't would wouldn't you your yours yourself yourselves issue bug error problem feature request help wanted expected actual behavior steps reproduce version using works currently seems like also would could please thanks thank`.split(
    /\s+/,
  ),
);

/** Extract likely-searchable identifiers from an issue description. */
export function extractKeywords(text: string, limit = 12): string[] {
  const seen = new Set<string>();
  const words: Array<{ word: string; weight: number }> = [];
  const raw = text.replace(/```[\s\S]*?```/g, " ");
  for (const token of raw.split(/[^A-Za-z0-9_.@/:-]+/)) {
    const word = token.replace(/^[.@/:-]+|[.@/:-]+$/g, "");
    if (word.length < 3 || word.length > 60) continue;
    if (/^\d+$/.test(word)) continue;
    const lower = word.toLowerCase();
    if (STOPWORDS.has(lower)) continue;
    if (seen.has(lower)) continue;
    seen.add(lower);
    let weight = 1;
    if (/[a-z][A-Z]/.test(word)) weight += 2; // camelCase identifier
    if (/[_.]/.test(word)) weight += 1; // snake_case / dotted
    if (/\(\)$/.test(word) || /^[A-Z][a-z]+$/.test(word)) weight += 1;
    if (word.length >= 8) weight += 1;
    words.push({ word, weight });
  }
  return words
    .sort((a, b) => b.weight - a.weight)
    .slice(0, limit)
    .map((w) => w.word);
}

/** Jaccard similarity over lowercase word sets — used for duplicate detection. */
export function textSimilarity(a: string, b: string): number {
  const setOf = (text: string): Set<string> => {
    const set = new Set<string>();
    for (const raw of text.toLowerCase().split(/[^a-z0-9]+/)) {
      if (raw.length < 3) continue;
      if (STOPWORDS.has(raw)) continue;
      set.add(raw);
    }
    return set;
  };
  const sa = setOf(a);
  const sb = setOf(b);
  if (sa.size === 0 || sb.size === 0) return 0;
  let intersection = 0;
  for (const word of sa) if (sb.has(word)) intersection++;
  return intersection / (sa.size + sb.size - intersection);
}

/** Convert a title into a conventional-commit subject (best effort). */
export function commitSubject(title: string, max = 72): string {
  let subject = title.trim().replace(/\s+/g, " ").replace(/^[a-z]/, (c) => c.toUpperCase());
  subject = subject.replace(/[.]+$/g, "");
  if (subject.length > max) subject = subject.slice(0, max - 1).replace(/\s+\S*$/, "") + "…";
  return subject;
}

/** Exact replacement helper used by the patch engine. */
export function countOccurrences(haystack: string, needle: string): number {
  if (!needle) return 0;
  let count = 0;
  let index = haystack.indexOf(needle);
  while (index !== -1) {
    count++;
    index = haystack.indexOf(needle, index + needle.length);
  }
  return count;
}

/**
 * Match `find` with tolerance for CRLF/LF drift. Returns the exact substring
 * of `content` that matched, or null. Trailing-whitespace tolerance is handled
 * by the patch engine, which works line-by-line.
 */
export function findTolerant(content: string, find: string): string | null {
  if (!find) return null;
  if (content.includes(find)) return find;

  const normalizedContent = content.replace(/\r\n/g, "\n");
  const normalizedFind = find.replace(/\r\n/g, "\n");
  const index = normalizedContent.indexOf(normalizedFind);
  if (index === -1) return null;

  // Map a normalised offset back to the original string. Only CR characters
  // are dropped, so lengths differ at most by the number of CRLFs before it.
  const mapOffset = (target: number): number => {
    if (!content.includes("\r\n")) return target;
    let original = 0;
    let normalised = 0;
    while (normalised < target && original < content.length) {
      if (content[original] === "\r" && content[original + 1] === "\n") {
        original++;
        continue;
      }
      original++;
      normalised++;
    }
    return original;
  };

  const start = mapOffset(index);
  const end = mapOffset(index + normalizedFind.length);
  return content.slice(start, end);
}
