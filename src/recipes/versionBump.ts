import type { Recipe, RecipeApply, RecipeContext, RecipeMatch } from "./types.js";
import { changedRepoPaths, isDenied, readPackageJson, readRepoText, restoreRepoPaths, writeRepoText } from "./common.js";
import { parseDependencyBump } from "./dependencyBump.js";

const TRIPLE = String.raw`(\d+\.\d+\.\d+(?:[-+][0-9A-Za-z.-]+)?)`;
const VERSION_MOVE = new RegExp(String.raw`\b(?:from\s+)?v?${TRIPLE}\s*(?:to|→|->)\s*v?${TRIPLE}\b`, "i");

export interface VersionMove {
  from: string;
  to: string;
}

/** Only treat the issue as a version move when it also talks about versions. */
export function parseVersionMove(text: string): VersionMove | null {
  if (!/\b(?:version|release|changelog|tag|bump)\b/i.test(text)) return null;
  const match = VERSION_MOVE.exec(text);
  if (!match) return null;
  const [, from, to] = match;
  if (!from || !to || from === to) return null;
  return { from, to };
}

/** Replace `version = "x"` only inside `[package]` in Cargo.toml. */
function cargoVersionMove(text: string, move: VersionMove): { text: string; before: string } | null {
  const lines = text.split("\n");
  let section = "";
  let before: string | null = null;
  for (const [index, line] of lines.entries()) {
    const header = /^\s*\[([^\]]+)\]\s*$/.exec(line);
    if (header) {
      section = header[1]!.trim();
      continue;
    }
    if (section !== "package" || before !== null) continue;
    const match = /^(\s*version\s*=\s*")([^"]+)(")/.exec(line);
    if (!match || match[2] !== move.from) continue;
    before = match[2]!;
    lines[index] = line.replace(`"${move.from}"`, `"${move.to}"`);
  }
  if (before === null) return null;
  return { text: lines.join("\n"), before };
}

export const versionBumpRecipe: Recipe = {
  id: "version-bump",
  title: "Bump the project version",

  match(ctx: RecipeContext): RecipeMatch | null {
    const text = `${ctx.issue.title}\n${ctx.issue.body}`;
    // "bump lodash from 1.2.3 to 1.2.4" is a dependency, even when the project
    // version happens to be the same string.
    if (parseDependencyBump(text)) return null;
    const parsed = parseVersionMove(text);
    if (!parsed) return null;
    return {
      score: 0.75,
      reason: `issue asks for a version move from ${parsed.from} to ${parsed.to}`,
      plan: [`Update project manifest versions pinned at ${parsed.from} to ${parsed.to}`],
    };
  },

  async apply(ctx: RecipeContext): Promise<RecipeApply> {
    const move = parseVersionMove(`${ctx.issue.title}\n${ctx.issue.body}`);
    if (!move) return { changedPaths: [], details: ["no version move could be parsed"] };

    const details: string[] = [];
    const changed: string[] = [];

    const pkg = await readPackageJson(ctx.root, ctx.logger);
    if (pkg && !isDenied("package.json", ctx.denyPaths) && pkg.json.version === move.from) {
      const text = pkg.text.replace(/("version"\s*:\s*")([^"]+)(")/, `$1${move.to}$3`);
      await writeRepoText(ctx.root, "package.json", text);
      details.push(`package.json: version ${move.from} → ${move.to}`);
      changed.push("package.json");
    }

    const pyproject = await readRepoText(ctx.root, "pyproject.toml");
    if (pyproject && !isDenied("pyproject.toml", ctx.denyPaths)) {
      const text = pyproject.replace(
        new RegExp(String.raw`^(\s*version\s*=\s*")${move.from.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")}(")`, "m"),
        `$1${move.to}$2`,
      );
      if (text !== pyproject) {
        await writeRepoText(ctx.root, "pyproject.toml", text);
        details.push(`pyproject.toml: version ${move.from} → ${move.to}`);
        changed.push("pyproject.toml");
      }
    }

    const cargo = await readRepoText(ctx.root, "Cargo.toml");
    if (cargo && !isDenied("Cargo.toml", ctx.denyPaths)) {
      const result = cargoVersionMove(cargo, move);
      if (result) {
        await writeRepoText(ctx.root, "Cargo.toml", result.text);
        details.push(`Cargo.toml: version ${result.before} → ${move.to}`);
        changed.push("Cargo.toml");
      }
    }

    const setup = await readRepoText(ctx.root, "setup.py");
    if (setup && !isDenied("setup.py", ctx.denyPaths)) {
      const text = setup.replace(/(\bversion\s*=\s*["'])${move.from}(["'])/, `$1${move.to}$2`);
      if (text !== setup) {
        await writeRepoText(ctx.root, "setup.py", text);
        details.push(`setup.py: version ${move.from} → ${move.to}`);
        changed.push("setup.py");
      }
    }

    if (changed.length === 0) {
      return { changedPaths: [], details: [`no manifest declares version ${move.from}`] };
    }
    if (changed.length > ctx.maxFiles) {
      await restoreRepoPaths(ctx.root, changed, ctx.signal);
      return { changedPaths: [], details: [`refusing to edit ${changed.length} manifests (limit ${ctx.maxFiles})`] };
    }

    const changedPaths = await changedRepoPaths(ctx.root, ctx.signal);
    return {
      changedPaths: changedPaths.filter((file) => changed.includes(file)),
      details,
      commitMessage: `chore: bump version to ${move.to}`,
      prTitle: `chore: bump version to ${move.to}`,
    };
  },
};
