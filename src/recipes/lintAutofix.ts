import path from "node:path";
import type { Recipe, RecipeApply, RecipeContext, RecipeMatch } from "./types.js";
import { changedRepoPaths, readPackageJson, readRepoText, restoreRepoPaths } from "./common.js";
import { pathExists } from "../util/fs.js";
import { commandExists, runTool } from "../util/shell.js";

const LINT_REQUEST =
  /\b(lint|linter|eslint|prettier|ruff|flake8|gofmt|gofmt|rustfmt|cargo fmt|clippy|biome|formatting|code style|style violations?)\b/i;

interface Tool {
  name: string;
  command: string;
  args: string[];
}

const SCRIPT_NAMES = ["lint:fix", "eslint:fix", "lint", "format:fix", "format", "fmt", "prettier", "fix"];

/** A package.json script that actually rewrites files (never a check-only lint). */
export function findFixScript(scripts: Record<string, unknown> | undefined): string | null {
  if (!scripts) return null;
  for (const name of SCRIPT_NAMES) {
    const command = scripts[name];
    if (typeof command !== "string") continue;
    if (name === "lint" || name === "format") {
      if (!/--fix|--write|gofmt|rustfmt|biome .*--apply/i.test(command)) continue;
    }
    return name;
  }
  return null;
}

async function detectTool(ctx: RecipeContext): Promise<Tool | null> {
  const pkg = await readPackageJson(ctx.root, ctx.logger);
  const script = findFixScript(pkg?.json.scripts as Record<string, unknown> | undefined);
  if (script && (await pathExists(path.join(ctx.root, "node_modules")))) {
    return { name: `npm run ${script}`, command: "npm", args: ["run", script, "--silent"] };
  }

  if (await pathExists(path.join(ctx.root, "pyproject.toml"))) {
    const pyproject = (await readRepoText(ctx.root, "pyproject.toml")) ?? "";
    const hasRuffConfig =
      /\[tool\.ruff/.test(pyproject) ||
      (await pathExists(path.join(ctx.root, "ruff.toml"))) ||
      (await pathExists(path.join(ctx.root, ".ruff.toml")));
    if (hasRuffConfig && (await commandExists("ruff"))) {
      return { name: "ruff", command: "ruff", args: ["check", "--fix", "."] };
    }
  }

  if ((await pathExists(path.join(ctx.root, "go.mod"))) && (await commandExists("gofmt"))) {
    return { name: "gofmt", command: "gofmt", args: ["-w", "."] };
  }

  if ((await pathExists(path.join(ctx.root, "Cargo.toml"))) && (await commandExists("cargo"))) {
    return { name: "cargo fmt", command: "cargo", args: ["fmt"] };
  }

  return null;
}

export const lintAutofixRecipe: Recipe = {
  id: "lint-autofix",
  title: "Apply the repository's own formatter/linter",

  async match(ctx: RecipeContext): Promise<RecipeMatch | null> {
    const text = `${ctx.issue.title}\n${ctx.issue.body}`;
    if (!LINT_REQUEST.test(text)) return null;
    const tool = await detectTool(ctx);
    if (!tool) return null;
    return {
      score: 0.65,
      reason: `issue mentions lint/formatting and the repository can run ${tool.name}`,
      plan: [`Run ${tool.name} and keep the change only when it stays within the file budget`],
    };
  },

  async apply(ctx: RecipeContext): Promise<RecipeApply> {
    const tool = await detectTool(ctx);
    if (!tool) return { changedPaths: [], details: ["no formatter or lint fixer could be detected"] };

    const result = await runTool(tool.command, tool.args, {
      cwd: ctx.root,
      timeoutMs: 180_000,
      maxOutput: 20_000,
      signal: ctx.signal,
    });
    const output = `${result.stdout}\n${result.stderr}`.trim();
    ctx.logger.debug(`${tool.name} exited ${result.code}: ${output.slice(0, 500)}`);

    const changedPaths = await changedRepoPaths(ctx.root, ctx.signal);
    if (changedPaths.length === 0) {
      return {
        changedPaths: [],
        details: [`${tool.name} reported nothing to change${output ? `: ${output.split("\n")[0]}` : ""}`],
      };
    }
    if (changedPaths.length > ctx.maxFiles) {
      await restoreRepoPaths(ctx.root, changedPaths, ctx.signal);
      return {
        changedPaths: [],
        details: [
          `reverted ${tool.name}: it would change ${changedPaths.length} files (limit ${ctx.maxFiles}); ` +
            "run it yourself or raise recipes.maxFiles",
        ],
      };
    }

    return {
      changedPaths,
      details: [`${tool.name} updated ${changedPaths.length} file(s)`, ...changedPaths.slice(0, 10)],
      commitMessage: `style: apply ${tool.name} fixes`,
      prTitle: `style: apply ${tool.name} fixes`,
    };
  },
};
