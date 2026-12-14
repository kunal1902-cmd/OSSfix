import type { Recipe, RecipeApply, RecipeContext, RecipeMatch } from "./types.js";
import { VENDORED_PATH } from "./types.js";
import { changedRepoPaths, isDenied, readRepoText, writeRepoText } from "./common.js";

const HEADER_REQUEST =
  /(?:spdx|license|licence|copyright)[\s-]+(?:header|notice|comment)|missing\s+(?:license|licence|copyright)|add\s+(?:an?\s+)?(?:spdx|license|licence)\s+headers?/i;

const LINE_COMMENT = new Set([
  "js", "jsx", "mjs", "cjs", "ts", "tsx", "mts", "cts", "go", "java", "kt", "kts", "cc",
  "cpp", "cxx", "hpp", "cs", "swift", "rs", "dart", "scala", "php", "groovy", "proto", "gradle",
]);

const HASH_COMMENT = new Set([
  "py", "pyi", "rb", "sh", "bash", "zsh", "fish", "pl", "pm", "r", "jl", "nix", "yml", "yaml",
  "toml", "tf", "mk", "ex", "exs", "cr", "coffee",
]);

// C keeps the block-comment convention most of these codebases already use.
const BLOCK_COMMENT = new Set(["css", "scss", "sass", "less", "styl", "c", "h"]);
const HTML_COMMENT = new Set(["html", "htm", "xml", "svg", "vue", "svelte", "xhtml"]);
const DASH_COMMENT = new Set(["sql", "lua", "hs", "elm"]);

const SKIP_FILE = /(\.min\.(js|css)$|\.d\.ts$|\.snap$|(^|\/)(__snapshots__|fixtures?|testdata|samples?)\/)/i;
/** Configuration files are only touched when the issue asks for them by name. */
const CONFIG_FILE = /\.(ya?ml|toml|ini|cfg|conf|json)$/i;

type CommentStyle = "line" | "hash" | "block" | "html" | "dash";

function extensionOf(relative: string): string {
  const base = relative.split("/").pop() ?? relative;
  const dot = base.lastIndexOf(".");
  return dot === -1 ? "" : base.slice(dot + 1).toLowerCase();
}

export function commentStyleFor(relative: string): CommentStyle | null {
  const base = relative.split("/").pop() ?? relative;
  if (/^(Dockerfile|Makefile|CMakeLists\.txt)$/i.test(base)) return "hash";
  const extension = extensionOf(relative);
  if (LINE_COMMENT.has(extension)) return "line";
  if (HASH_COMMENT.has(extension)) return "hash";
  if (BLOCK_COMMENT.has(extension)) return "block";
  if (HTML_COMMENT.has(extension)) return "html";
  if (DASH_COMMENT.has(extension)) return "dash";
  return null;
}

export function spdxHeader(style: CommentStyle, spdx: string): string {
  const identifier = `SPDX-License-Identifier: ${spdx}`;
  switch (style) {
    case "line":
      return `// ${identifier}`;
    case "hash":
      return `# ${identifier}`;
    case "block":
      return `/* ${identifier} */`;
    case "html":
      return `<!-- ${identifier} -->`;
    case "dash":
      return `-- ${identifier}`;
  }
}

/** An SPDX identifier the issue names explicitly, e.g. "// SPDX-License-Identifier: MIT". */
export function spdxFromIssueText(text: string): string | null {
  const match = /SPDX-License-Identifier:\s*([A-Za-z0-9.+-]+)/i.exec(text);
  return match?.[1] ?? null;
}

/** The identifier the repository already uses in its own headers, when one dominates. */
export function spdxFromHeaders(contents: string[]): string | null {
  const counts = new Map<string, number>();
  for (const content of contents) {
    for (const match of content.matchAll(/SPDX-License-Identifier:\s*([A-Za-z0-9.+-]+)/g)) {
      const id = match[1]!;
      counts.set(id, (counts.get(id) ?? 0) + 1);
    }
  }
  let best: string | null = null;
  let bestCount = 0;
  for (const [id, count] of counts) {
    if (count > bestCount) {
      best = id;
      bestCount = count;
    }
  }
  return best;
}

const EXCLUSION = /(leave|leaving|don't|do not|except|excluding|exclude|ignore|skip|apart from|other than|avoid)/i;

/**
 * Repository paths the issue names, leaving out the ones it explicitly
 * excludes ("leave src/vendor alone") so a recipe does not touch them.
 */
export function filesMentionedInIssue(text: string, files: string[]): string[] {
  const lines = text.split("\n");
  return files.filter(
    (file) =>
      file.length >= 4 &&
      lines.some((line) => line.includes(file) && !EXCLUSION.test(line)),
  );
}

/** Detect an SPDX identifier from package metadata or the LICENSE text. */
export function detectLicense(input: {
  packageLicense?: string;
  licenseText?: string | null;
}): string | null {
  const declared = input.packageLicense?.trim();
  if (declared && /^[A-Za-z0-9.+-]+$/.test(declared)) return declared;
  const text = input.licenseText ?? "";
  if (!text) return null;
  if (/Apache License,?\s+Version\s+2\.0/i.test(text) || /Apache License\s*$/m.test(text)) return "Apache-2.0";
  if (/GNU AFFERO GENERAL PUBLIC LICENSE\s+Version\s+3/i.test(text)) return "AGPL-3.0-only";
  if (/GNU LESSER GENERAL PUBLIC LICENSE\s+Version\s+3/i.test(text)) return "LGPL-3.0-only";
  if (/GNU LESSER GENERAL PUBLIC LICENSE\s+Version\s+2\.1/i.test(text)) return "LGPL-2.1-only";
  if (/GNU LESSER GENERAL PUBLIC LICENSE\s+Version\s+2/i.test(text)) return "LGPL-2.0-only";
  if (/GNU LIBRARY GENERAL PUBLIC LICENSE\s+Version\s+2/i.test(text)) return "LGPL-2.0-only";
  if (/GNU GENERAL PUBLIC LICENSE\s+Version\s+3/i.test(text)) return "GPL-3.0-only";
  if (/GNU GENERAL PUBLIC LICENSE\s+Version\s+2/i.test(text)) return "GPL-2.0-only";
  if (/Mozilla Public License Version 2\.0/i.test(text)) return "MPL-2.0";
  if (/BSD 3-Clause/i.test(text) || /Redistribution and use in source and binary forms/i.test(text) && /Neither the name/i.test(text)) {
    return "BSD-3-Clause";
  }
  if (/BSD 2-Clause/i.test(text)) return "BSD-2-Clause";
  if (/\bMIT License\b/i.test(text) || /Permission is hereby granted, free of charge/i.test(text)) return "MIT";
  if (/The Unlicense/i.test(text)) return "Unlicense";
  if (/ISC License/i.test(text)) return "ISC";
  return null;
}

function hasHeader(content: string): boolean {
  const head = content.slice(0, 400);
  return /SPDX-License-Identifier|^Copyright\s|^\s*Copyright\s+\(c\)/im.test(head);
}

function insertHeader(content: string, header: string): string {
  const bom = content.startsWith("\uFEFF") ? "\uFEFF" : "";
  const body = bom ? content.slice(1) : content;
  const lines = body.split("\n");
  let index = 0;
  if (lines[0]?.startsWith("#!")) index = 1;
  else if (lines[0]?.startsWith("<?xml")) index = 1;
  lines.splice(index, 0, header, "");
  return bom + lines.join("\n");
}

export const licenseHeaderRecipe: Recipe = {
  id: "license-header",
  title: "Add SPDX license headers",

  match(ctx: RecipeContext): RecipeMatch | null {
    const text = `${ctx.issue.title}\n${ctx.issue.body}`;
    if (!HEADER_REQUEST.test(text)) return null;
    return {
      score: 0.7,
      reason: "issue asks for license headers",
      plan: ["Add an SPDX-License-Identifier comment to source files that lack one"],
    };
  },

  async apply(ctx: RecipeContext): Promise<RecipeApply> {
    const pkgText = await readRepoText(ctx.root, "package.json");
    let packageLicense: string | undefined;
    if (pkgText) {
      try {
        const parsed = JSON.parse(pkgText) as { license?: string | { type?: string } };
        packageLicense =
          typeof parsed.license === "string" ? parsed.license : (parsed.license?.type ?? undefined);
      } catch {
        packageLicense = undefined;
      }
    }
    const licenseText =
      (await readRepoText(ctx.root, "LICENSE")) ??
      (await readRepoText(ctx.root, "LICENCE")) ??
      (await readRepoText(ctx.root, "COPYING"));

    // Prefer an explicit identifier over inference: config, then the header the
    // issue quotes, then the identifiers the repository already uses. The LICENSE
    // text cannot express "-or-later" and is the last resort.
    const issueText = `${ctx.issue.title}\n${ctx.issue.body}`;
    const eligible = ctx.files
      .filter((file) => !VENDORED_PATH.test(file) && !SKIP_FILE.test(file))
      .filter((file) => !isDenied(file, ctx.denyPaths))
      .filter((file) => commentStyleFor(file) !== null)
      .sort((a, b) => a.length - b.length || a.localeCompare(b));
    // An issue that lists the files to change narrows the edit scope, but the
    // repository-wide headers still tell us which identifier it uses.
    const mentioned = filesMentionedInIssue(issueText, eligible);
    const candidates = mentioned.length > 0 ? mentioned : eligible.filter((file) => !CONFIG_FILE.test(file));

    const headerSamples: string[] = [];
    for (const file of eligible.slice(0, 20)) {
      const content = await readRepoText(ctx.root, file);
      if (content) headerSamples.push(content.slice(0, 4_000));
    }

    const spdx =
      ctx.license ??
      spdxFromIssueText(issueText) ??
      spdxFromHeaders(headerSamples) ??
      detectLicense({ packageLicense, licenseText });
    if (!spdx) {
      return {
        changedPaths: [],
        details: ["could not determine the project license (set recipes.license or add a LICENSE file)"],
      };
    }

    const limited = candidates.slice(0, ctx.maxFiles);

    const details: string[] = [];
    let added = 0;
    for (const file of limited) {
      const style = commentStyleFor(file);
      if (!style) continue;
      const content = await readRepoText(ctx.root, file);
      if (content === null || content.length > 1_000_000) continue;
      if (hasHeader(content)) continue;
      const header = spdxHeader(style, spdx);
      await writeRepoText(ctx.root, file, insertHeader(content, header));
      details.push(`${file}: added ${header}`);
      added++;
    }

    if (added === 0) {
      return {
        changedPaths: [],
        details:
          candidates.length === 0
            ? ["no source files with a known comment style are in scope"]
            : ["every source file already has an SPDX or copyright header"],
      };
    }

    const remaining = candidates.length - limited.length;
    const changedPaths = (await changedRepoPaths(ctx.root, ctx.signal)).filter((file) =>
      details.some((line) => line.startsWith(`${file}:`)),
    );
    return {
      changedPaths,
      details: [
        `added headers to ${added} file(s) using ${spdx}`,
        ...(remaining > 0 ? [`${remaining} more file(s) still need a header (raise recipes.maxFiles and fix.maxFilesChanged)`] : []),
        ...details.slice(0, 12),
      ],
      commitMessage: "chore: add SPDX license headers",
      prTitle: "chore: add SPDX license headers",
    };
  },
};
