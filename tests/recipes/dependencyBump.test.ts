import { readFile } from "node:fs/promises";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { dependencyBumpRecipe, parseDependencyBump } from "../../src/recipes/dependencyBump.js";
import { cleanupRepos, makeRepo, recipeContext } from "./helpers.js";

afterEach(cleanupRepos);

describe("parseDependencyBump", () => {
  it("reads the name and both versions", () => {
    expect(parseDependencyBump("Please bump lodash from 4.17.20 to 4.17.21")).toEqual({
      name: "lodash",
      from: "4.17.20",
      to: "4.17.21",
    });
  });

  it("accepts arrows, v prefixes and scoped packages", () => {
    expect(parseDependencyBump("update @types/node v20.1.0 -> v20.2.0")).toEqual({
      name: "@types/node",
      from: "20.1.0",
      to: "20.2.0",
    });
  });

  it("ignores prose without a concrete transition", () => {
    expect(parseDependencyBump("upgrade dependencies")).toBeNull();
    expect(parseDependencyBump("bump the version of lodash")).toBeNull();
  });

  it("reads through a determiner and one descriptor word", () => {
    expect(parseDependencyBump("Bump the codeanalyzer-go pin from 0.3.0 to 0.4.0")).toEqual({
      name: "codeanalyzer-go",
      from: "0.3.0",
      to: "0.4.0",
    });
    expect(parseDependencyBump("update the axios dependency from 1.6.0 to 1.7.0")).toEqual({
      name: "axios",
      from: "1.6.0",
      to: "1.7.0",
    });
    expect(parseDependencyBump("bump react package from 18.2.0 to 18.3.0")).toEqual({
      name: "react",
      from: "18.2.0",
      to: "18.3.0",
    });
  });

  it("still leaves a project version move to the version-bump recipe", () => {
    expect(parseDependencyBump("bump the version from 1.0.0 to 1.1.0")).toBeNull();
    expect(parseDependencyBump("release version 1.2.3 → 1.2.4")).toBeNull();
  });
});

describe("dependency-bump recipe", () => {
  it("rewrites package.json and preserves the range prefix", async () => {
    const root = await makeRepo({
      "package.json": JSON.stringify(
        { name: "app", version: "1.0.0", dependencies: { lodash: "^4.17.20" }, devDependencies: { vitest: "1.0.0" } },
        null,
        2,
      ),
    });
    const ctx = recipeContext(root, {
      issue: { title: "Bump lodash from 4.17.20 to 4.17.21", body: "", labels: [] },
      files: ["package.json"],
    });
    expect(await dependencyBumpRecipe.match(ctx)).not.toBeNull();
    const result = await dependencyBumpRecipe.apply(ctx);
    expect(result.changedPaths).toEqual(["package.json"]);
    const pkg = JSON.parse(await readFile(path.join(root, "package.json"), "utf8"));
    expect(pkg.dependencies.lodash).toBe("^4.17.21");
    expect(pkg.devDependencies.vitest).toBe("1.0.0");
  });

  it("refuses when the pinned version does not match the issue", async () => {
    const root = await makeRepo({
      "package.json": JSON.stringify({ name: "app", dependencies: { lodash: "4.17.19" } }, null, 2),
    });
    const ctx = recipeContext(root, {
      issue: { title: "Bump lodash from 4.17.20 to 4.17.21", body: "", labels: [] },
    });
    const result = await dependencyBumpRecipe.apply(ctx);
    expect(result.changedPaths).toEqual([]);
    expect(result.details[0]).toMatch(/not pinned at 4\.17\.20/);
  });

  it("updates requirements.txt pins", async () => {
    const root = await makeRepo({
      "requirements.txt": "requests==2.31.0\nflask==3.0.0\n",
    });
    const ctx = recipeContext(root, {
      issue: { title: "Bump requests from 2.31.0 to 2.32.0", body: "", labels: [] },
    });
    const result = await dependencyBumpRecipe.apply(ctx);
    expect(result.changedPaths).toEqual(["requirements.txt"]);
    const text = await readFile(path.join(root, "requirements.txt"), "utf8");
    expect(text).toBe("requests==2.32.0\nflask==3.0.0\n");
  });

  it("updates go.mod requires", async () => {
    const root = await makeRepo({
      "go.mod": "module example.com/app\n\ngo 1.22\n\nrequire github.com/stretchr/testify v1.8.0\n",
    });
    const ctx = recipeContext(root, {
      issue: { title: "Upgrade github.com/stretchr/testify from 1.8.0 to 1.9.0", body: "", labels: [] },
    });
    const result = await dependencyBumpRecipe.apply(ctx);
    expect(result.changedPaths).toEqual(["go.mod"]);
    const text = await readFile(path.join(root, "go.mod"), "utf8");
    expect(text).toContain("github.com/stretchr/testify v1.9.0");
  });

  it("updates nested workspace manifests", async () => {
    const root = await makeRepo({
      "Cargo.toml": '[workspace]\nmembers = ["crates/*"]\n\n[dependencies]\nproptest = "1.11.0"\n',
      "crates/parse/Cargo.toml": '[package]\nname = "parse"\nversion = "0.1.0"\n\n[dev-dependencies]\nproptest = "1.11.0"\n',
    });
    const ctx = recipeContext(root, {
      issue: { title: "deps: bump proptest from 1.11.0 to 1.12.0", body: "", labels: [] },
      files: ["Cargo.toml", "crates/parse/Cargo.toml"],
    });
    const result = await dependencyBumpRecipe.apply(ctx);
    expect(result.changedPaths.sort()).toEqual(["Cargo.toml", "crates/parse/Cargo.toml"]);
    expect(await readFile(path.join(root, "crates/parse/Cargo.toml"), "utf8")).toContain('proptest = "1.12.0"');
  });

  it("updates Cargo.toml dependency versions", async () => {
    const root = await makeRepo({
      "Cargo.toml": "[package]\nname = \"app\"\nversion = \"0.1.0\"\n\n[dependencies]\nserde = \"1.0.190\"\n",
    });
    const ctx = recipeContext(root, {
      issue: { title: "bump serde from 1.0.190 to 1.0.200", body: "", labels: [] },
    });
    const result = await dependencyBumpRecipe.apply(ctx);
    const text = await readFile(path.join(root, "Cargo.toml"), "utf8");
    expect(result.changedPaths).toEqual(["Cargo.toml"]);
    expect(text).toContain('serde = "1.0.200"');
    expect(text).toContain('version = "0.1.0"');
  });
});
