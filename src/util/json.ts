import type { z } from "zod";

/**
 * Extract the first balanced JSON object/array from an LLM response.
 * Models like to wrap JSON in prose or fenced code blocks; this is tolerant.
 */
export function extractJson(text: string): string | null {
  if (!text) return null;
  const cleaned = text.replace(/^\uFEFF/, "");

  // Prefer fenced blocks labelled json (or unlabelled).
  const fence = /```(?:json|JSON)?\s*([\s\S]*?)```/g;
  for (const match of cleaned.matchAll(fence)) {
    const candidate = match[1]?.trim();
    if (!candidate) continue;
    if (candidate.startsWith("{") || candidate.startsWith("[")) {
      const balanced = sliceBalanced(candidate);
      if (balanced) return balanced;
    }
  }

  const balanced = sliceBalanced(cleaned);
  if (balanced) return balanced;

  // Last resort: trim prose around the first { ... last }.
  const firstBrace = cleaned.indexOf("{");
  const lastBrace = cleaned.lastIndexOf("}");
  if (firstBrace !== -1 && lastBrace > firstBrace) {
    const candidate = cleaned.slice(firstBrace, lastBrace + 1);
    if (isParseable(candidate)) return candidate;
  }
  return null;
}

function sliceBalanced(text: string): string | null {
  const start = firstJsonStart(text);
  if (start === -1) return null;
  const open = text[start];
  const close = open === "{" ? "}" : "]";
  let depth = 0;
  let inString = false;
  let escaped = false;
  for (let i = start; i < text.length; i++) {
    const ch = text[i]!;
    if (inString) {
      if (escaped) escaped = false;
      else if (ch === "\\") escaped = true;
      else if (ch === '"') inString = false;
      continue;
    }
    if (ch === '"') {
      inString = true;
      continue;
    }
    if (ch === open) depth++;
    else if (ch === close) {
      depth--;
      if (depth === 0) return text.slice(start, i + 1);
    }
  }
  return null;
}

function firstJsonStart(text: string): number {
  for (let i = 0; i < text.length; i++) {
    const ch = text[i];
    if (ch === "{" || ch === "[") {
      // Ignore brackets that appear inside a sentence like "use [x]".
      const rest = text.slice(i);
      if (ch === "{" || /\n\s*[{"]/.test(rest.slice(0, 200))) return i;
    }
  }
  return -1;
}

/** Apply safe repairs for common LLM JSON slips. */
function repair(candidate: string): string {
  let out = candidate
    .replace(/[\u201C\u201D]/g, '"')
    .replace(/[\u2018\u2019]/g, "'")
    .replace(/,\s*([}\]])/g, "$1");
  // Remove single-line JS comments that are not inside strings (best effort).
  out = out.replace(/^\s*\/\/.*$/gm, "");
  return out;
}

function isParseable(text: string): boolean {
  try {
    JSON.parse(text);
    return true;
  } catch {
    try {
      JSON.parse(repair(text));
      return true;
    } catch {
      return false;
    }
  }
}

/** Parse JSON from a model response, throwing a descriptive error. */
export function parseJsonLoose(text: string): unknown {
  const candidate = extractJson(text);
  if (!candidate) {
    throw new Error("Response did not contain JSON");
  }
  try {
    return JSON.parse(candidate);
  } catch {
    return JSON.parse(repair(candidate));
  }
}

export interface ParseResult<T> {
  ok: boolean;
  value?: T;
  error?: string;
}

/** Parse and validate JSON with a zod schema, without throwing. */
export function parseWithSchema<T>(text: string, schema: z.ZodType<T>): ParseResult<T> {
  let data: unknown;
  try {
    data = parseJsonLoose(text);
  } catch (error) {
    return { ok: false, error: (error as Error).message };
  }
  const result = schema.safeParse(data);
  if (!result.success) {
    const issues = result.error.issues
      .slice(0, 12)
      .map((issue) => `${issue.path.join(".") || "(root)"}: ${issue.message}`)
      .join("; ");
    return { ok: false, error: `JSON schema mismatch: ${issues}` };
  }
  return { ok: true, value: result.data };
}

/** Pretty-print for prompts and logs, capped for safety. */
export function jsonPreview(value: unknown, maxChars = 4000): string {
  let text: string;
  try {
    text = JSON.stringify(value, null, 2);
  } catch {
    text = String(value);
  }
  return text.length > maxChars ? `${text.slice(0, maxChars)}\n… [truncated]` : text;
}
