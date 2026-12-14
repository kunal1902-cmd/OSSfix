import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { Logger } from "../../src/logger.js";
import type { RecipeContext } from "../../src/recipes/types.js";
import { runTool } from "../../src/util/shell.js";

const dirs: string[] = [];

export async function makeRepo(files: Record<string, string>): Promise<string> {
  const dir = await mkdtemp(path.join(os.tmpdir(), "ossfix-recipe-"));
  dirs.push(dir);
  for (const [name, content] of Object.entries(files)) {
    const target = path.join(dir, name);
    await mkdir(path.dirname(target), { recursive: true });
    await writeFile(target, content);
  }
  await runTool("git", ["init", "-q"], { cwd: dir, timeoutMs: 30_000 });
  await runTool("git", ["add", "-A"], { cwd: dir, timeoutMs: 30_000 });
  await runTool(
    "git",
    ["-c", "user.name=Test", "-c", "user.email=test@example.com", "commit", "-q", "-m", "init"],
    { cwd: dir, timeoutMs: 30_000 },
  );
  return dir;
}

export function recipeContext(root: string, overrides: Partial<RecipeContext> = {}): RecipeContext {
  return {
    root,
    issue: { title: "", body: "", labels: [] },
    files: [],
    maxFiles: 10,
    denyPaths: [],
    logger: new Logger({ level: "silent" }),
    ...overrides,
  };
}

export async function cleanupRepos(): Promise<void> {
  await Promise.all(dirs.splice(0).map((dir) => rm(dir, { recursive: true, force: true })));
}
