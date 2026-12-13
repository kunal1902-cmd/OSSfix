import path from "node:path";
import { logger } from "../logger.js";
import { readTextCapped, readTextIfExists, walkRepoFiles, type WalkedFile } from "../util/fs.js";
import { truncate } from "../util/text.js";

export interface RepoMap {
  root: string;
  files: string[];
  walked: WalkedFile[];
  totalFiles: number;
  totalBytes: number;
  tree: string;
  languages: Array<{ language: string; files: number }>;
  manifests: Record<string, string>;
  readme?: string;
  contributing?: string;
  prTemplate?: string;
  editorConfig?: string;
  codeowners?: string;
}

const LANGUAGE_BY_EXTENSION: Record<string, string> = {
  ".ts": "TypeScript",
  ".tsx": "TypeScript",
  ".js": "JavaScript",
  ".jsx": "JavaScript",
  ".mjs": "JavaScript",
  ".cjs": "JavaScript",
  ".py": "Python",
  ".go": "Go",
  ".rs": "Rust",
  ".java": "Java",
  ".kt": "Kotlin",
  ".rb": "Ruby",
  ".php": "PHP",
  ".cs": "C#",
  ".fs": "F#",
  ".c": "C",
  ".h": "C/C++",
  ".cc": "C++",
  ".cpp": "C++",
  ".hpp": "C++",
  ".swift": "Swift",
  ".dart": "Dart",
  ".scala": "Scala",
  ".ex": "Elixir",
  ".exs": "Elixir",
  ".lua": "Lua",
  ".sh": "Shell",
  ".vue": "Vue",
  ".svelte": "Svelte",
  ".html": "HTML",
  ".css": "CSS",
  ".scss": "SCSS",
  ".sql": "SQL",
};

const MANIFEST_FILES = new Set([
  "package.json",
  "pyproject.toml",
  "setup.py",
  "setup.cfg",
  "requirements.txt",
  "requirements-dev.txt",
  "go.mod",
  "Cargo.toml",
  "Makefile",
  "pom.xml",
  "build.gradle",
  "build.gradle.kts",
  "Gemfile",
  "composer.json",
  "package-lock.json",
  "pnpm-lock.yaml",
  "yarn.lock",
  "tsconfig.json",
  "ruff.toml",
  ".eslintrc",
  ".eslintrc.js",
  ".eslintrc.cjs",
  ".prettierrc",
  ".editorconfig",
]);

const MAX_TREE_CHARS = 28_000;

/** Build a compact, prompt-friendly model of a checked-out repository. */
export async function buildRepoMap(
  root: string,
  options: { maxTreeChars?: number; maxFiles?: number; signal?: AbortSignal } = {},
): Promise<RepoMap> {
  const walked = await walkRepoFiles(root, {
    maxFiles: options.maxFiles ?? 20_000,
    maxFileSize: 400 * 1024,
    signal: options.signal,
  });
  const files = walked.map((file) => file.path);
  const totalBytes = walked.reduce((sum, file) => sum + file.size, 0);

  const languageCounts = new Map<string, number>();
  for (const file of files) {
    const ext = path.extname(file).toLowerCase();
    const language = LANGUAGE_BY_EXTENSION[ext];
    if (!language) continue;
    languageCounts.set(language, (languageCounts.get(language) ?? 0) + 1);
  }
  const languages = [...languageCounts.entries()]
    .map(([language, count]) => ({ language, files: count }))
    .sort((a, b) => b.files - a.files)
    .slice(0, 8);

  const maxTreeChars = options.maxTreeChars ?? MAX_TREE_CHARS;
  const tree = renderTree(files, maxTreeChars);

  const manifests: Record<string, string> = {};
  for (const name of MANIFEST_FILES) {
    if (!files.includes(name)) continue;
    try {
      const raw = await readTextCapped(path.join(root, name), 20_000);
      manifests[name] = raw.text;
    } catch {
      // skip unreadable manifest
    }
  }

  const readmeFile = files.find((file) => /^readme(\.md|\.rst|\.txt)?$/i.test(file));
  const contributingFile = files.find((file) =>
    /(^|\/)(contributing|contributing\.md|code_of_conduct\.md)$/i.test(file),
  ) ?? files.find((file) => /contribut/i.test(file));
  const prTemplateFile = files.find((file) =>
    /(^|\/)\.github\/(pull_request_template|PULL_REQUEST_TEMPLATE)(\.[a-z]+)?$/i.test(file),
  ) ?? files.find((file) => /pull_request_template/i.test(file));
  const codeownersFile = files.find((file) => file === ".github/CODEOWNERS" || file === "CODEOWNERS");

  const read = async (file: string | undefined, limit: number) => {
    if (!file) return undefined;
    try {
      const raw = await readTextCapped(path.join(root, file), limit);
      return raw.text.slice(0, limit);
    } catch {
      return undefined;
    }
  };

  const map: RepoMap = {
    root,
    files,
    walked,
    totalFiles: files.length,
    totalBytes,
    tree,
    languages,
    manifests,
    readme: await read(readmeFile, 4_000),
    contributing: await read(contributingFile, 8_000),
    prTemplate: await read(prTemplateFile, 8_000),
    editorConfig: await read(manifests[".editorconfig"] ? ".editorconfig" : undefined, 2_000),
    codeowners: await read(codeownersFile, 2_000),
  };
  logger.debug(
    `repo map: ${map.totalFiles} files, ${languages.map((l) => `${l.language}(${l.files})`).join(", ") || "no source"}`,
  );
  return map;
}

/** Directory-grouped listing, truncated by characters. */
export function renderTree(files: string[], maxChars = MAX_TREE_CHARS): string {
  const sorted = [...files].sort();
  const lines: string[] = [];
  let chars = 0;
  let lastDir = "";
  for (const file of sorted) {
    const dir = path.posix.dirname(file);
    let prefix = "";
    if (dir !== lastDir) {
      lastDir = dir;
      if (dir !== ".") {
        prefix = `${dir}/\n`;
        chars += prefix.length;
        if (chars > maxChars) break;
        lines.push(prefix.trimEnd());
        prefix = "";
      }
    }
    const line = `  ${path.posix.basename(file)}`;
    chars += line.length + 1;
    if (chars > maxChars) {
      lines.push(`… [tree truncated, ${sorted.length} files total]`);
      break;
    }
    lines.push(line);
  }
  return lines.join("\n");
}

/** Read a set of repo-relative files, respecting per-file and total caps. */
export async function readFilesForPrompt(
  root: string,
  paths: string[],
  options: { maxFileChars: number; maxTotalChars: number; signal?: AbortSignal },
): Promise<{ files: Array<{ path: string; content: string; truncated: boolean }>; skipped: string[] }> {
  const result: Array<{ path: string; content: string; truncated: boolean }> = [];
  const skipped: string[] = [];
  let total = 0;
  for (const relative of paths) {
    if (options.signal?.aborted) break;
    const normalised = relative.replace(/\\/g, "/").replace(/^\.\//, "");
    if (normalised.startsWith("../") || path.isAbsolute(normalised)) {
      skipped.push(relative);
      continue;
    }
    const absolute = path.join(root, normalised);
    try {
      const raw = await readTextCapped(absolute, options.maxFileChars);
      if (total + raw.text.length > options.maxTotalChars) {
        skipped.push(relative);
        continue;
      }
      total += raw.text.length;
      result.push({ path: normalised, content: raw.text, truncated: raw.truncated });
    } catch {
      skipped.push(relative);
    }
  }
  return { files: result, skipped };
}

/** Format a file bundle for inclusion in a prompt. */
export function formatFileBundle(
  files: Array<{ path: string; content: string; truncated?: boolean }>,
  maxChars = 120_000,
): string {
  const parts: string[] = [];
  let used = 0;
  for (const file of files) {
    const header = `===== FILE: ${file.path}${file.truncated ? " (truncated)" : ""} =====`;
    const body = file.content;
    const block = `${header}\n${body}\n===== END: ${file.path} =====\n`;
    if (used + block.length > maxChars) {
      parts.push(`… [${files.length} files requested; output truncated]`);
      break;
    }
    used += block.length;
    parts.push(block);
  }
  return parts.join("\n");
}

/** Extension → language helper used by discovery and prompts. */
export function languageForFile(file: string): string | undefined {
  return LANGUAGE_BY_EXTENSION[path.extname(file).toLowerCase()];
}

/** Is this a file we are willing to read into a prompt? */
export function isTextSourcePath(file: string): boolean {
  const ext = path.extname(file).toLowerCase();
  return Boolean(LANGUAGE_BY_EXTENSION[ext]) || MANIFEST_FILES.has(file) || /\.(md|json|yaml|yml|toml|ini|cfg|txt)$/i.test(file);
}

/** Pull a handful of representative source files for triage context. */
export function importantFiles(map: RepoMap, limit = 12): string[] {
  const preferred = [
    "README.md",
    "CONTRIBUTING.md",
    "package.json",
    "pyproject.toml",
    "go.mod",
    "Cargo.toml",
    "Makefile",
  ];
  const picked = new Set<string>();
  for (const name of preferred) {
    if (map.files.includes(name)) picked.add(name);
  }
  for (const file of map.files) {
    if (picked.size >= limit) break;
    if (/(^|\/)(src|lib|app|internal|pkg)\/.*\.(ts|js|py|go|rs|java|rb|php|cs)$/i.test(file)) {
      picked.add(file);
    }
  }
  return [...picked].slice(0, limit);
}

export function truncateForPrompt(text: string, max: number): string {
  return truncate(text, max, "\n… [truncated]");
}
