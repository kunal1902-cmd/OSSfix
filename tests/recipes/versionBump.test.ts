import { readFile } from "node:fs/promises";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { parseVersionMove, versionBumpRecipe } from "../../src/recipes/versionBump.js";
import { cleanupRepos, makeRepo, recipeContext } from "./helpers.js";

afterEach(cleanupRepos);

describe("parseVersionMove", () => {
  it("requires version-related language", () => {
    expect(parseVersionMove("1.2.3 to 1.2.4")).toBeNull();
    expect(parseVersionMove("release 1.2.3 to 1.2.4")).toEqual({ from: "1.2.3", to: "1.2.4" });
  });

  it("accepts arrows and a from prefix", () => {
    expect(parseVersionMove("bump version from v2.0.0 -> v2.1.0")).toEqual({ from: "2.0.0", to: "2.1.0" });
  });

  it("ignores identical versions", () => {
    expect(parseVersionMove("bump version from 1.0.0 to 1.0.0")).toBeNull();
  });
});

describe("version-bump recipe", () => {
  it("updates package.json", async () => {
    const root = await makeRepo({
      "package.json": JSON.stringify({ name: "app", version: "1.2.3" }, null, 2),
    });
    const ctx = recipeContext(root, {
      issue: { title: "Release 1.2.4", body: "Bump the version from 1.2.3 to 1.2.4", labels: [] },
      files: ["package.json"],
    });
    expect(await versionBumpRecipe.match(ctx)).not.toBeNull();
    const result = await versionBumpRecipe.apply(ctx);
    expect(result.changedPaths).toEqual(["package.json"]);
    const pkg = JSON.parse(await readFile(path.join(root, "package.json"), "utf8"));
    expect(pkg.version).toBe("1.2.4");
    expect(result.prTitle).toContain("1.2.4");
  });

  it("updates pyproject.toml", async () => {
    const root = await makeRepo({
      "pyproject.toml": '[project]\nname = "app"\nversion = "0.9.0"\n',
    });
    const ctx = recipeContext(root, {
      issue: { title: "version bump", body: "move 0.9.0 to 0.10.0", labels: [] },
    });
    const result = await versionBumpRecipe.apply(ctx);
    expect(result.changedPaths).toEqual(["pyproject.toml"]);
    const text = await readFile(path.join(root, "pyproject.toml"), "utf8");
    expect(text).toContain('version = "0.10.0"');
  });

  it("ignores dependency bumps even when the versions look like a release", async () => {
    const root = await makeRepo({
      "package.json": JSON.stringify({ name: "app", version: "1.2.3", dependencies: { lodash: "1.2.3" } }, null, 2),
    });
    const ctx = recipeContext(root, {
      issue: { title: "Bump lodash from 1.2.3 to 1.2.4", body: "", labels: [] },
      files: ["package.json"],
    });
    expect(await versionBumpRecipe.match(ctx)).toBeNull();
  });

  it("does not touch a dependency version in Cargo.toml", async () => {
    const root = await makeRepo({
      "Cargo.toml": '[package]\nname = "app"\nversion = "1.0.0"\n\n[dependencies]\nserde = "1.0.0"\n',
    });
    const ctx = recipeContext(root, {
      issue: { title: "bump version from 1.0.0 to 1.1.0", body: "", labels: [] },
    });
    const result = await versionBumpRecipe.apply(ctx);
    const text = await readFile(path.join(root, "Cargo.toml"), "utf8");
    expect(result.changedPaths).toEqual(["Cargo.toml"]);
    expect(text).toContain('[package]\nname = "app"\nversion = "1.1.0"');
    expect(text).toContain('serde = "1.0.0"');
  });

  it("reports no change when no manifest declares the version", async () => {
    const root = await makeRepo({ "README.md": "# app\n" });
    const ctx = recipeContext(root, {
      issue: { title: "bump version from 1.0.0 to 1.1.0", body: "", labels: [] },
    });
    const result = await versionBumpRecipe.apply(ctx);
    expect(result.changedPaths).toEqual([]);
    expect(result.details[0]).toMatch(/no manifest declares/);
  });
});
