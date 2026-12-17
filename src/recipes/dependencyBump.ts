import type { Recipe, RecipeApply, RecipeContext, RecipeMatch } from "./types.js";
import { VENDORED_PATH } from "./types.js";
import {
  changedRepoPaths,
  escapeRegExp,
  isDenied,
  readPackageJson,
  readRepoText,
  restoreRepoPaths,
  writeRepoText,
} from "./common.js";

/**
 * "bump lodash from 4.17.20 to 4.17.21", "update @types/node 20.1.0 -> 20.2.0",
 * "bump the codeanalyzer-go pin from 0.3.0 to 0.4.0".
 * The issue has to name both versions, so the edit is a lookup rather than a
 * judgement call. A determiner ("the") and one descriptor ("pin", "dependency",
 * "package") are tolerated because issues are written in prose.
 */
const BUMP_PATTERN =
  /\b(?:bump|upgrade|update)\s+(?:the\s+)?[`"']?(@?[A-Za-z0-9][\w./@:-]*)[`"']?(?:\s+(?:pin|dependency|package))?\s+(?:from\s+)?v?(\d+\.\d+\.\d+(?:[-+][0-9A-Za-z.-]+)?)\s*(?:to|→|->)\s*v?(\d+\.\d+\.\d+(?:[-+][0-9A-Za-z.-]+)?)/i;

export interface DependencyBumpMatch {
  name: string;
  from: string;
  to: string;
}

export function parseDependencyBump(text: string): DependencyBumpMatch | null {
  const match = BUMP_PATTERN.exec(text);
  if (!match) return null;
  const [, name, from, to] = match;
  if (!name || !from || !to) return null;
  if (name.toLowerCase() === "version") return null;
  if (from === to) return null;
  return { name, from, to };
}

/** Python package names treat -, _ and . as equivalent. */
export function canonicalPackageName(name: string): string {
  return name.toLowerCase().replace(/[-_.]+/g, "-");
}

interface Replacement {
  path: string;
  before: string;
  after: string;
  text: string;
}

type Versioned = { before: string; after: string; text: string };

const NODE_SECTIONS = ["dependencies", "devDependencies", "peerDependencies", "optionalDependencies"] as const;

function versionPrefix(value: string): string | null {
  const match = /^([~^<>=]*\s*)(\d+\.\d+\.\d+(?:[-+][0-9A-Za-z.-]+)?)$/.exec(value.trim());
  return match?.[1]?.trim() ?? null;
}

function packageJsonReplacement(
  pkg: { text: string; json: Record<string, unknown> },
  match: DependencyBumpMatch,
): Replacement | null {
  let declared: string | null = null;
  for (const section of NODE_SECTIONS) {
    const table = pkg.json[section];
    if (!table || typeof table !== "object") continue;
    const value = (table as Record<string, unknown>)[match.name];
    if (typeof value === "string") {
      declared = value;
      break;
    }
  }
  if (declared === null) return null;
  const prefix = versionPrefix(declared);
  if (prefix === null) return null;
  if (declared.trim().replace(/^[~^<>=]*\s*/, "") !== match.from) return null;
  const key = escapeRegExp(match.name);
  const linePattern = new RegExp(`("${key}"\\s*:\\s*")([^"]+)(")`);
  if (!linePattern.test(pkg.text)) return null;
  const text = pkg.text.replace(linePattern, (_all, open: string, _value: string, close: string) => {
    return `${open}${prefix}${match.to}${close}`;
  });
  return { path: "package.json", before: declared, after: `${prefix}${match.to}`, text };
}

/** Matches `name==1.2.3` (requirements) and `"name==1.2.3"` (pyproject). */
function pinnedRequirementReplacement(text: string, match: DependencyBumpMatch): Versioned | null {
  const wanted = canonicalPackageName(match.name);
  const pattern = /(["']?)([A-Za-z0-9][A-Za-z0-9._-]*)(?:\[[^\]]+\])?\s*==\s*(\d+\.\d+\.\d+(?:[-+][\w.]+)?)/g;
  let before: string | null = null;
  let after: string | null = null;
  const next = text.replace(
    pattern,
    (all: string, quote: string, name: string, version: string, offset: number) => {
      if (canonicalPackageName(name) !== wanted || version !== match.from) return all;
      // Do not rewrite commented-out pins.
      const lineStart = text.lastIndexOf("\n", offset - 1) + 1;
      if (text.slice(lineStart, offset).trimStart().startsWith("#")) return all;
      before = version;
      after = match.to;
      return `${all.slice(0, all.length - version.length)}${match.to}`;
    },
  );
  if (before === null || after === null) return null;
  return { before, after, text: next };
}

function goModReplacement(text: string, match: DependencyBumpMatch): Versioned | null {
  const pattern = /^(\s*(?:require\s+)?)([A-Za-z0-9_.\-/]+)\s+v(\d+\.\d+\.\d+(?:[-+][\w.]+)?)\s*$/gm;
  let before: string | null = null;
  let after: string | null = null;
  const next = text.replace(pattern, (all, prefix: string, name: string, version: string) => {
    if (name !== match.name || version !== match.from) return all;
    before = version;
    after = match.to;
    return `${prefix}${name} v${match.to}`;
  });
  if (before === null || after === null) return null;
  return { before, after, text: next };
}

function cargoReplacement(text: string, match: DependencyBumpMatch): Versioned | null {
  const key = escapeRegExp(match.name);
  // Cargo accepts both bare (`serde = "1.0.0"`) and quoted (`"serde" = "1.0.0"`) keys.
  const bare = `"?${key}"?`;
  const inline = new RegExp(`^(\\s*${bare}\\s*=\\s*\\{[^}]*?version\\s*=\\s*")(\\d+\\.\\d+\\.\\d+[^"]*)(")`, "m");
  const plain = new RegExp(`^(\\s*${bare}\\s*=\\s*")(\\d+\\.\\d+\\.\\d+[^"]*)(")`, "m");
  let before: string | null = null;
  let after: string | null = null;
  let next = text.replace(inline, (all, open: string, version: string, close: string) => {
    if (version !== match.from) return all;
    before = version;
    after = match.to;
    return `${open}${match.to}${close}`;
  });
  if (before === null) {
    next = text.replace(plain, (all, open: string, version: string, close: string) => {
      if (version !== match.from) return all;
      before = version;
      after = match.to;
      return `${open}${match.to}${close}`;
    });
  }
  if (before === null || after === null) return null;
  return { before, after, text: next };
}

function manifestPaths(ctx: RecipeContext): string[] {
  const paths = new Set(["requirements.txt", "pyproject.toml", "go.mod", "Cargo.toml"]);
  for (const file of ctx.files) {
    if (VENDORED_PATH.test(file) || isDenied(file, ctx.denyPaths)) continue;
    const base = file.split("/").pop() ?? file;
    if (base === "Cargo.toml" || base === "go.mod" || base === "pyproject.toml") {
      paths.add(file);
      continue;
    }
    if (/^requirements[^/]*\.txt$/i.test(base) || /(^|\/)requirements\/[^/]+\.txt$/i.test(file)) paths.add(file);
  }
  return [...paths];
}

/** Which parser a manifest needs. Root and nested manifests share a format. */
function manifestKind(relative: string): "go" | "cargo" | "pins" | null {
  const base = relative.split("/").pop() ?? relative;
  if (base === "go.mod") return "go";
  if (base === "Cargo.toml") return "cargo";
  if (base === "pyproject.toml" || /^requirements[^/]*\.txt$/i.test(base)) return "pins";
  if (/(^|\/)requirements\/[^/]+\.txt$/i.test(relative)) return "pins";
  return null;
}

export const dependencyBumpRecipe: Recipe = {
  id: "dependency-bump",
  title: "Bump a pinned dependency",

  match(ctx: RecipeContext): RecipeMatch | null {
    const text = `${ctx.issue.title}\n${ctx.issue.body}`;
    const parsed = parseDependencyBump(text);
    if (!parsed) return null;
    return {
      score: 0.9,
      reason: `issue asks to move ${parsed.name} from ${parsed.from} to ${parsed.to}`,
      plan: [`Update every manifest pinning ${parsed.name} at ${parsed.from} to ${parsed.to}`],
    };
  },

  async apply(ctx: RecipeContext): Promise<RecipeApply> {
    const parsed = parseDependencyBump(`${ctx.issue.title}\n${ctx.issue.body}`);
    if (!parsed) return { changedPaths: [], details: ["no dependency bump could be parsed"] };

    const replacements: Replacement[] = [];

    const pkg = await readPackageJson(ctx.root, ctx.logger);
    if (pkg) {
      const replacement = packageJsonReplacement(pkg, parsed);
      if (replacement) replacements.push(replacement);
    }

    for (const relative of manifestPaths(ctx)) {
      const text = await readRepoText(ctx.root, relative);
      if (!text) continue;
      const kind = manifestKind(relative);
      if (!kind) continue;
      const result =
        kind === "go"
          ? goModReplacement(text, parsed)
          : kind === "cargo"
            ? cargoReplacement(text, parsed)
            : pinnedRequirementReplacement(text, parsed);
      if (!result) continue;
      replacements.push({ path: relative, before: result.before, after: result.after, text: result.text });
    }

    const candidates = [...new Map(replacements.map((entry) => [entry.path, entry])).values()].filter(
      (entry) => !VENDORED_PATH.test(entry.path) && !isDenied(entry.path, ctx.denyPaths),
    );
    if (candidates.length === 0) {
      return {
        changedPaths: [],
        details: [`${parsed.name} is not pinned at ${parsed.from} in any manifest ossfix understands`],
      };
    }
    if (candidates.length > ctx.maxFiles) {
      return {
        changedPaths: [],
        details: [`refusing to edit ${candidates.length} manifests (limit ${ctx.maxFiles})`],
      };
    }

    const details: string[] = [];
    for (const replacement of candidates) {
      const original = await readRepoText(ctx.root, replacement.path);
      if (original === null || original === replacement.text) continue;
      await writeRepoText(ctx.root, replacement.path, replacement.text);
      details.push(`${replacement.path}: ${parsed.name} ${replacement.before} → ${replacement.after}`);
    }

    const changedPaths = await changedRepoPaths(ctx.root, ctx.signal);
    if (changedPaths.length > ctx.maxFiles) {
      await restoreRepoPaths(ctx.root, changedPaths, ctx.signal);
      return { changedPaths: [], details: [`reverted: would have changed ${changedPaths.length} files`] };
    }

    return {
      changedPaths,
      details,
      commitMessage: `chore(deps): bump ${parsed.name} from ${parsed.from} to ${parsed.to}`,
      prTitle: `chore(deps): bump ${parsed.name} to ${parsed.to}`,
    };
  },
};
