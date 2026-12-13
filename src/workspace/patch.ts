import fs from "node:fs/promises";
import path from "node:path";
import picomatch from "picomatch";
import { UserError } from "../util/errors.js";
import { safeRepoPath, fileLooksBinary, writeFileAtomic } from "../util/fs.js";
import { scanForSecrets } from "../util/secrets.js";
import { countOccurrences, findTolerant, truncate } from "../util/text.js";

export interface EditOperation {
  path: string;
  /** Exact text to locate. Must be unique unless replaceAll is set. */
  find: string;
  replace: string;
  replaceAll?: boolean;
  reason?: string;
}

export interface NewFileOperation {
  path: string;
  content: string;
  reason?: string;
}

export interface PatchPlan {
  edits: EditOperation[];
  newFiles: NewFileOperation[];
}

export interface PatchOptions {
  root: string;
  denyPaths: string[];
  allowPaths: string[];
  maxFilesChanged?: number;
  maxNewFiles?: number;
  /** Reject single files larger than this. */
  maxFileBytes?: number;
  signal?: AbortSignal;
}

export interface AppliedFile {
  path: string;
  action: "modified" | "created";
  replacements: number;
  notes: string[];
}

export interface ApplyResult {
  files: AppliedFile[];
  changedPaths: string[];
  totalReplacements: number;
  warnings: string[];
}

interface PreparedWrite {
  relative: string;
  absolute: string;
  before: string | null;
  after: string;
  action: "modified" | "created";
  replacements: number;
  notes: string[];
}

const ALWAYS_DENIED = [".git/**", ".ossfix/**"];

/**
 * Validate and apply a model-generated patch plan to a repository.
 *
 * Everything is validated before anything is written. Path traversal, denied
 * paths, binary files, oversized changes, conflict markers and credentials
 * are rejected so a bad model response cannot silently corrupt a repo.
 */
export async function applyPatchPlan(
  plan: PatchPlan,
  options: PatchOptions,
): Promise<ApplyResult> {
  const maxFilesChanged = options.maxFilesChanged ?? 8;
  const maxNewFiles = options.maxNewFiles ?? 3;
  const maxFileBytes = options.maxFileBytes ?? 400 * 1024;
  const errors: string[] = [];
  const warnings: string[] = [];
  const prepared = new Map<string, PreparedWrite>();

  const edits = Array.isArray(plan.edits) ? plan.edits : [];
  const newFiles = Array.isArray(plan.newFiles) ? plan.newFiles : [];
  if (edits.length === 0 && newFiles.length === 0) {
    throw new UserError("The model produced no changes", {
      hint: "The issue may need information or a different approach. Check the run artifacts.",
    });
  }
  if (newFiles.length > maxNewFiles) {
    throw new UserError(`Model proposed ${newFiles.length} new files (limit ${maxNewFiles}).`, {
      hint: "Increase fix.maxNewFiles or simplify the issue.",
    });
  }

  const allPaths = new Set([...edits.map((edit) => edit.path), ...newFiles.map((file) => file.path)]);
  if (allPaths.size > maxFilesChanged) {
    throw new UserError(`Model proposed changes to ${allPaths.size} files (limit ${maxFilesChanged}).`, {
      hint: "Increase fix.maxFilesChanged or pick a smaller issue.",
    });
  }

  // ── new files ─────────────────────────────────────────────────────────────
  for (const newFile of newFiles) {
    const before = errors.length;
    const relative = normaliseRelative(newFile.path);
    if (prepared.has(relative)) {
      errors.push(`duplicate path in patch: ${relative}`);
      continue;
    }
    const denial = denialFor(relative, options);
    if (denial) {
      errors.push(`path is denied (${denial}): ${relative}`);
      continue;
    }
    if (!newFile.content || !newFile.content.trim()) {
      errors.push(`new file is empty: ${relative}`);
      continue;
    }
    if (Buffer.byteLength(newFile.content, "utf8") > maxFileBytes) {
      errors.push(`new file is too large: ${relative}`);
      continue;
    }
    const marker = conflictMarker(newFile.content);
    if (marker) errors.push(`new file contains conflict markers (${marker}): ${relative}`);
    const secrets = scanForSecrets(newFile.content);
    if (secrets.length > 0) {
      errors.push(`new file contains what looks like a credential (${secrets.map((s) => s.rule).join(", ")}): ${relative}`);
    }
    if (errors.length > before) continue;

    let absolute: string;
    try {
      absolute = safeRepoPath(options.root, relative);
    } catch (error) {
      errors.push((error as Error).message);
      continue;
    }
    if (await exists(absolute)) {
      errors.push(`new file already exists (use an edit instead): ${relative}`);
      continue;
    }
    prepared.set(relative, {
      relative,
      absolute,
      before: null,
      after: newFile.content,
      action: "created",
      replacements: 0,
      notes: [],
    });
  }

  // ── edits ─────────────────────────────────────────────────────────────────
  for (const edit of edits) {
    if (options.signal?.aborted) break;
    const before = errors.length;
    const relative = normaliseRelative(edit.path);
    const denial = denialFor(relative, options);
    if (denial) {
      errors.push(`path is denied (${denial}): ${relative}`);
      continue;
    }
    if (!edit.find) {
      errors.push(`edit has an empty "find" block: ${relative}`);
      continue;
    }
    if (edit.find === edit.replace) {
      warnings.push(`no-op edit skipped: ${relative}`);
      continue;
    }
    if (Buffer.byteLength(edit.replace ?? "", "utf8") > maxFileBytes) {
      errors.push(`replacement is too large: ${relative}`);
      continue;
    }

    let absolute: string;
    try {
      absolute = safeRepoPath(options.root, relative);
    } catch (error) {
      errors.push((error as Error).message);
      continue;
    }
    let record = prepared.get(relative);
    if (!record) {
      let stat;
      try {
        stat = await fs.lstat(absolute);
      } catch {
        errors.push(`file not found: ${relative}`);
        continue;
      }
      if (!stat.isFile() || stat.isSymbolicLink()) {
        errors.push(`not a regular file (symlinks are refused): ${relative}`);
        continue;
      }
      if (stat.size > maxFileBytes) {
        errors.push(`file is too large to edit: ${relative}`);
        continue;
      }
      if (await fileLooksBinary(absolute)) {
        errors.push(`refusing to edit a binary file: ${relative}`);
        continue;
      }
      let original: string;
      try {
        original = await fs.readFile(absolute, "utf8");
      } catch (error) {
        errors.push(`cannot read ${relative}: ${(error as Error).message}`);
        continue;
      }
      record = {
        relative,
        absolute,
        before: original,
        after: original,
        action: "modified",
        replacements: 0,
        notes: [],
      };
      prepared.set(relative, record);
    }

    const applied = applyEditText(record.after, edit, relative);
    if (applied.error) {
      errors.push(applied.error);
      continue;
    }
    record.after = applied.content;
    record.replacements += applied.replacements;
    if (applied.note) record.notes.push(applied.note);

    const marker = conflictMarker(edit.replace ?? "");
    if (marker) {
      errors.push(`replacement contains conflict markers (${marker}): ${relative}`);
    }
    const secrets = scanForSecrets(edit.replace ?? "");
    if (secrets.length > 0) {
      errors.push(`replacement contains what looks like a credential (${secrets.map((s) => s.rule).join(", ")}): ${relative}`);
    }
    if (errors.length > before) {
      // Roll back this edit so a rejected operation cannot leak into output.
      record.after = record.before ?? "";
      record.replacements = Math.max(0, record.replacements - applied.replacements);
    }
  }

  if (errors.length > 0) {
    throw new UserError(`Patch rejected:\n  • ${errors.slice(0, 12).join("\n  • ")}`, {
      hint: "The fix was not applied. Artifacts are saved for inspection.",
    });
  }

  // ── write everything ──────────────────────────────────────────────────────
  const written: AppliedFile[] = [];
  for (const record of prepared.values()) {
    if (record.before !== null && record.before === record.after) {
      warnings.push(`no net change: ${record.relative}`);
      continue;
    }
    await fs.mkdir(path.dirname(record.absolute), { recursive: true });
    await writeFileAtomic(record.absolute, record.after);
    written.push({
      path: record.relative,
      action: record.action,
      replacements: record.replacements,
      notes: record.notes,
    });
  }

  if (written.length === 0) {
    throw new UserError("Patch made no changes after validation");
  }

  return {
    files: written,
    changedPaths: written.map((file) => file.path),
    totalReplacements: written.reduce((sum, file) => sum + file.replacements, 0),
    warnings,
  };
}

export interface EditApplication {
  content: string;
  replacements: number;
  note?: string;
  error?: string;
}

/** Apply one find/replace operation with uniqueness and whitespace tolerance. */
export function applyEditText(content: string, edit: EditOperation, label = edit.path): EditApplication {
  const count = countOccurrences(content, edit.find);

  if (count === 1) {
    const next = replaceFirst(content, edit.find, alignEol(edit.replace, content));
    return { content: next, replacements: 1 };
  }

  if (count > 1) {
    if (!edit.replaceAll) {
      return {
        content,
        replacements: 0,
        error: `"find" occurs ${count} times in ${label}; include more surrounding context or set replaceAll=true`,
      };
    }
    const next = content.split(edit.find).join(alignEol(edit.replace, content));
    return { content: next, replacements: count };
  }

  // CRLF-tolerant exact match.
  const tolerant = findTolerant(content, edit.find);  if (tolerant) {
    const next = replaceFirst(content, tolerant, alignEol(edit.replace, content));
    return { content: next, replacements: 1, note: "matched with line-ending normalisation" };
  }

  // Trailing-whitespace-tolerant, line-based match.
  const fuzzy = applyLineTolerant(content, edit.find, edit.replace);
  if (fuzzy.ambiguous) {
    return {
      content,
      replacements: 0,
      error: `"find" matches multiple locations in ${label} (after whitespace normalisation); add more context`,
    };
  }
  if (fuzzy.matched) {
    return { content: fuzzy.content, replacements: 1, note: "matched ignoring trailing whitespace" };
  }

  return {
    content,
    replacements: 0,
    error: `"find" block not found in ${label} — the file may have changed or the snippet is inaccurate`,
  };
}

function applyLineTolerant(
  content: string,
  find: string,
  replace: string,
): { matched: boolean; ambiguous?: boolean; content: string } {
  const eol = content.includes("\r\n") ? "\r\n" : "\n";
  const contentLines = splitLinesWithOffsets(content);
  const findLines = find
    .replace(/\r\n/g, "\n")
    .split("\n")
    .map((line: string) => line.replace(/[ \t]+$/, ""));
  if (findLines.length === 0) return { matched: false, content };
  if (findLines.length === 1 && findLines[0] === "") return { matched: false, content };

  const matches: number[] = [];
  for (let start = 0; start + findLines.length <= contentLines.length; start++) {
    let ok = true;
    for (let offset = 0; offset < findLines.length; offset++) {
      const line = contentLines[start + offset]!;
      if (line.text.replace(/[ \t]+$/, "") !== findLines[offset]) {
        ok = false;
        break;
      }
    }
    if (ok) matches.push(start);
  }
  if (matches.length === 0) return { matched: false, content };
  if (matches.length > 1) return { matched: false, ambiguous: true, content };

  const start = matches[0]!;
  const first = contentLines[start]!;
  const last = contentLines[start + findLines.length - 1]!;
  let replacement = alignEol(replace, content);
  if (last.end <= content.length && content[last.end - 1] === "\n" && !replacement.endsWith("\n")) {
    replacement += eol;
  }
  const next = content.slice(0, first.start) + replacement + content.slice(last.end);
  return { matched: true, content: next };
}

interface LineWithOffset {
  text: string;
  start: number;
  /** Offset just past the newline (or end of content). */
  end: number;
}

function splitLinesWithOffsets(content: string): LineWithOffset[] {
  const lines: LineWithOffset[] = [];
  let start = 0;
  for (let index = 0; index < content.length; index++) {
    if (content[index] === "\n") {
      lines.push({ text: content.slice(start, index), start, end: index + 1 });
      start = index + 1;
    }
  }
  if (start < content.length) {
    lines.push({ text: content.slice(start), start, end: content.length });
  } else if (content.length === 0) {
    lines.push({ text: "", start: 0, end: 0 });
  }
  return lines;
}

function replaceFirst(content: string, find: string, replace: string): string {
  const index = content.indexOf(find);
  if (index === -1) return content;
  return content.slice(0, index) + replace + content.slice(index + find.length);
}

function alignEol(text: string, template: string): string {
  if (template.includes("\r\n")) return text.replace(/\r\n/g, "\n").replace(/\n/g, "\r\n");
  return text.replace(/\r\n/g, "\n");
}

function normaliseRelative(input: string): string {
  return input.replace(/\\/g, "/").replace(/^\.\//, "").trim();
}

function denialFor(relative: string, options: PatchOptions): string | null {
  if (relative.startsWith("/") || relative.split("/").includes("..")) {
    return "path traversal";
  }
  for (const pattern of ALWAYS_DENIED) {
    if (picomatch.isMatch(relative, pattern, { dot: true })) return pattern;
  }
  // An explicit allow pattern can override a configured deny, never the
  // hard-coded .git/.ossfix protections above.
  if (options.allowPaths.some((pattern) => picomatch.isMatch(relative, pattern, { dot: true }))) {
    return null;
  }
  for (const pattern of options.denyPaths) {
    if (picomatch.isMatch(relative, pattern, { dot: true })) return pattern;
  }
  return null;
}

function conflictMarker(text: string): string | null {
  if (!text) return null;
  const hasStart = /^<<<<<<< /m.test(text);
  const hasEnd = /^>>>>>>> /m.test(text);
  if (hasStart && hasEnd) return "<<<<<<<";
  return null;
}

async function exists(target: string): Promise<boolean> {
  try {
    await fs.access(target);
    return true;
  } catch {
    return false;
  }
}

/** Summarise a patch plan without applying it. */
export function describePatchPlan(plan: PatchPlan): string {
  const parts: string[] = [];
  for (const edit of plan.edits ?? []) {
    parts.push(`edit ${edit.path} (${truncate(edit.find.replace(/\s+/g, " ").trim(), 50)})`);
  }
  for (const file of plan.newFiles ?? []) {
    parts.push(`create ${file.path}`);
  }
  return parts.join("\n");
}
