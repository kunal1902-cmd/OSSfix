import { afterEach, describe, expect, it } from "vitest";
import { findFixScript, lintAutofixRecipe } from "../../src/recipes/lintAutofix.js";
import { cleanupRepos, makeRepo, recipeContext } from "./helpers.js";

afterEach(cleanupRepos);

describe("findFixScript", () => {
  it("prefers an explicit fix script", () => {
    expect(findFixScript({ "lint:fix": "eslint . --fix", format: "prettier --write ." })).toBe("lint:fix");
  });

  it("accepts a script whose command rewrites files", () => {
    expect(findFixScript({ format: "prettier --write ." })).toBe("format");
    expect(findFixScript({ lint: "eslint . --fix" })).toBe("lint");
  });

  it("rejects check-only scripts", () => {
    expect(findFixScript({ lint: "eslint .", test: "vitest run" })).toBeNull();
    expect(findFixScript(undefined)).toBeNull();
  });
});

describe("lint-autofix recipe", () => {
  it("does not match without an available formatter", async () => {
    const root = await makeRepo({
      "package.json": JSON.stringify({ scripts: { "lint:fix": "eslint . --fix" } }),
      "src/app.ts": "export const x = 1\n",
    });
    const ctx = recipeContext(root, {
      issue: { title: "Fix lint errors", body: "eslint fails on the source files", labels: [] },
      files: ["src/app.ts", "package.json"],
    });
    // node_modules is absent, so the npm script cannot run.
    expect(await lintAutofixRecipe.match(ctx)).toBeNull();
  });

  it("matches when the fix script and dependencies are present", async () => {
    const root = await makeRepo({
      "package.json": JSON.stringify({ scripts: { "lint:fix": "eslint . --fix" } }),
      "node_modules/.keep": "",
      "src/app.ts": "export const x = 1\n",
    });
    const ctx = recipeContext(root, {
      issue: { title: "Fix lint errors", body: "eslint fails on the source files", labels: [] },
      files: ["src/app.ts", "package.json"],
    });
    const match = await lintAutofixRecipe.match(ctx);
    expect(match?.reason).toMatch(/npm run lint:fix/);
  });

  it("ignores issues that are not about linting", async () => {
    const root = await makeRepo({
      "package.json": JSON.stringify({ scripts: { "lint:fix": "eslint . --fix" } }),
      "node_modules/.keep": "",
    });
    const ctx = recipeContext(root, {
      issue: { title: "Crash when saving", body: "The save button throws", labels: [] },
    });
    expect(await lintAutofixRecipe.match(ctx)).toBeNull();
  });
});
