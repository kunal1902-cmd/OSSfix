import { readFile } from "node:fs/promises";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { RECIPES, runRecipes } from "../../src/recipes/index.js";
import { cleanupRepos, makeRepo, recipeContext } from "./helpers.js";

afterEach(cleanupRepos);

describe("runRecipes", () => {
  it("lists the built-in recipes", () => {
    expect(RECIPES.map((recipe) => recipe.id)).toEqual([
      "dependency-bump",
      "version-bump",
      "license-header",
      "lint-autofix",
    ]);
  });

  it("returns the winning recipe and a PR body", async () => {
    const root = await makeRepo({
      "package.json": JSON.stringify({ name: "app", license: "MIT", dependencies: { lodash: "^4.17.20" } }, null, 2),
    });
    const ctx = recipeContext(root, {
      issue: { title: "Bump lodash from 4.17.20 to 4.17.21", body: "", labels: [] },
      files: ["package.json"],
    });
    const outcome = await runRecipes(ctx);
    expect(outcome?.id).toBe("dependency-bump");
    expect(outcome?.changedPaths).toEqual(["package.json"]);
    expect(outcome?.commitMessage).toContain("bump lodash");
    expect(outcome?.prBody).toContain("no model was used");
    const pkg = JSON.parse(await readFile(path.join(root, "package.json"), "utf8"));
    expect(pkg.dependencies.lodash).toBe("^4.17.21");
  });

  it("honours the only and skip lists", async () => {
    const root = await makeRepo({
      "package.json": JSON.stringify({ name: "app", dependencies: { lodash: "^4.17.20" } }, null, 2),
    });
    const ctx = recipeContext(root, {
      issue: { title: "Bump lodash from 4.17.20 to 4.17.21", body: "", labels: [] },
      files: ["package.json"],
    });
    expect(await runRecipes(ctx, { only: ["license-header"] })).toBeNull();
    expect(await runRecipes(ctx, { skip: ["dependency-bump"] })).toBeNull();
    expect((await runRecipes(ctx, { only: ["dependency-bump"] }))?.id).toBe("dependency-bump");
  });

  it("returns null when nothing applies", async () => {
    const root = await makeRepo({ "README.md": "# app\n" });
    const ctx = recipeContext(root, {
      issue: { title: "App crashes on startup", body: "Stack trace attached", labels: [] },
      files: ["README.md"],
    });
    expect(await runRecipes(ctx)).toBeNull();
  });
});
