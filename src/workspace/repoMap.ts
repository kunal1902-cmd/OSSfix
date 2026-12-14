import path from "node:path";
import { logger } from "../logger.js";
import { readTextCapped, walkRepoFiles } from "../util/fs.js";

export interface RepoMap {
  root: string;
  files: string[];
  totalFiles: number;
  totalBytes: number;
  languages: Array<{ language: string; files: number }>;
  contributing?: string;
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

/** Build an index of the checked-out repository: files, sizes and languages. */
export async function buildRepoMap(
  root: string,
  options: { maxFiles?: number; signal?: AbortSignal } = {},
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
    const language = LANGUAGE_BY_EXTENSION[path.extname(file).toLowerCase()];
    if (!language) continue;
    languageCounts.set(language, (languageCounts.get(language) ?? 0) + 1);
  }
  const languages = [...languageCounts.entries()]
    .map(([language, count]) => ({ language, files: count }))
    .sort((a, b) => b.files - a.files)
    .slice(0, 8);

  const contributingFile =
    files.find((file) => /(^|\/)(contributing|contributing\.md|code_of_conduct\.md)$/i.test(file)) ??
    files.find((file) => /contribut/i.test(file));
  let contributing: string | undefined;
  if (contributingFile) {
    try {
      const raw = await readTextCapped(path.join(root, contributingFile), 8_000);
      contributing = raw.text.slice(0, 8_000);
    } catch {
      // unreadable contribution guide is not fatal
    }
  }

  const map: RepoMap = {
    root,
    files,
    totalFiles: files.length,
    totalBytes,
    languages,
    contributing,
  };
  logger.debug(
    `repo map: ${map.totalFiles} files, ${languages.map((l) => `${l.language}(${l.files})`).join(", ") || "no source"}`,
  );
  return map;
}
