import { mkdtemp, mkdir, readFile, rm, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { applyEditText, applyPatchPlan, describePatchPlan, type PatchOptions } from "../../src/workspace/patch.js";

const roots: string[] = [];

async function repo(files: Record<string, string> = {}): Promise<string> {
  const root = await mkdtemp(path.join(os.tmpdir(), "ossfix-patch-"));
  roots.push(root);
  for (const [file, content] of Object.entries(files)) {
    const target = path.join(root, file);
    await mkdir(path.dirname(target), { recursive: true });
    await writeFile(target, content, "utf8");
  }
  return root;
}

function options(root: string, overrides: Partial<PatchOptions> = {}): PatchOptions {
  return { root, denyPaths: [".github/workflows/**", "docs/**"], allowPaths: [], ...overrides };
}

afterEach(async () => {
  await Promise.all(roots.splice(0).map((root) => rm(root, { recursive: true, force: true })));
});

describe("applyEditText", () => {
  it("replaces a unique block", () => {
    const result = applyEditText("const a = 1;\nconst b = 2;\n", {
      path: "a.ts",
      find: "const b = 2;",
      replace: "const b = 3;",
    });
    expect(result.error).toBeUndefined();
    expect(result.content).toContain("const b = 3;");
  });

  it("rejects an ambiguous block unless replaceAll is set", () => {
    const content = "x();\nx();\n";
    expect(applyEditText(content, { path: "a.ts", find: "x();", replace: "y();" }).error).toMatch(/2 times/);
    const all = applyEditText(content, { path: "a.ts", find: "x();", replace: "y();", replaceAll: true });
    expect(all.replacements).toBe(2);
    expect(all.content).toBe("y();\ny();\n");
  });

  it("matches with trailing-whitespace tolerance", () => {
    const result = applyEditText("if (x) {   \n  return 1;\n}\n", {
      path: "a.ts",
      find: "if (x) {\n  return 1;\n}",
      replace: "if (x) {\n  return 2;\n}",
    });
    expect(result.error).toBeUndefined();
    expect(result.content).toContain("return 2;");
  });

  it("handles CRLF files", () => {
    const result = applyEditText("a\r\nb\r\n", { path: "a.txt", find: "a\nb", replace: "a\nc" });
    expect(result.error).toBeUndefined();
    expect(result.content).toBe("a\r\nc\r\n");
  });

  it("reports a missing block", () => {
    expect(applyEditText("abc", { path: "a", find: "zzz", replace: "y" }).error).toMatch(/not found/);
  });
});

describe("applyPatchPlan", () => {
  it("edits and creates files", async () => {
    const root = await repo({ "src/a.ts": "export const value = 1;\n" });
    const result = await applyPatchPlan(
      {
        edits: [{ path: "src/a.ts", find: "value = 1", replace: "value = 2" }],
        newFiles: [{ path: "src/b.ts", content: "export const extra = true;\n" }],
      },
      options(root),
    );
    expect(result.changedPaths.sort()).toEqual(["src/a.ts", "src/b.ts"]);
    expect(await readFile(path.join(root, "src/a.ts"), "utf8")).toContain("value = 2");
    expect(await readFile(path.join(root, "src/b.ts"), "utf8")).toContain("extra = true");
  });

  it("refuses denied paths", async () => {
    const root = await repo({ ".github/workflows/ci.yml": "on: push\n" });
    await expect(
      applyPatchPlan(
        { edits: [{ path: ".github/workflows/ci.yml", find: "on: push", replace: "on: pull_request" }], newFiles: [] },
        options(root),
      ),
    ).rejects.toThrow(/denied/);
  });

  it("never allows edits inside .git", async () => {
    const root = await repo({ ".git/config": "[core]\n" });
    await expect(
      applyPatchPlan(
        { edits: [{ path: ".git/config", find: "[core]", replace: "[core]\n\tbare = false" }], newFiles: [] },
        options(root, { allowPaths: [".git/**"] }),
      ),
    ).rejects.toThrow(/denied/);
  });

  it("lets allowPaths override configured denies", async () => {
    const root = await repo({ "docs/guide.md": "# Guide\n" });
    const result = await applyPatchPlan(
      { edits: [{ path: "docs/guide.md", find: "# Guide", replace: "# Better guide" }], newFiles: [] },
      options(root, { allowPaths: ["docs/guide.md"] }),
    );
    expect(result.changedPaths).toEqual(["docs/guide.md"]);
  });

  it("rejects path traversal", async () => {
    const root = await repo({ "a.txt": "x" });
    await expect(
      applyPatchPlan(
        { edits: [{ path: "../escape.txt", find: "x", replace: "y" }], newFiles: [] },
        options(root),
      ),
    ).rejects.toThrow(/traversal|outside/i);
  });

  it("rejects patches that add credentials and leaves files untouched", async () => {
    const root = await repo({ "src/config.ts": "export const config = {};\n" });
    await expect(
      applyPatchPlan(
        {
          edits: [
            {
              path: "src/config.ts",
              find: "export const config = {};",
              replace: 'export const config = { token: "ghp_abcdefghijklmnopqrstuvwxyz0123456789" };',
            },
          ],
          newFiles: [],
        },
        options(root),
      ),
    ).rejects.toThrow(/credential/i);
    expect(await readFile(path.join(root, "src/config.ts"), "utf8")).toBe("export const config = {};\n");
  });

  it("rejects conflict markers", async () => {
    const root = await repo({ "a.txt": "line\n" });
    await expect(
      applyPatchPlan(
        {
          edits: [{ path: "a.txt", find: "line", replace: "<<<<<<< HEAD\nline\n=======\nother\n>>>>>>> branch" }],
          newFiles: [],
        },
        options(root),
      ),
    ).rejects.toThrow(/conflict markers/i);
  });

  it("enforces the changed-file cap before writing", async () => {
    const root = await repo({ "a.txt": "a\n", "b.txt": "b\n" });
    await expect(
      applyPatchPlan(
        {
          edits: [
            { path: "a.txt", find: "a", replace: "A" },
            { path: "b.txt", find: "b", replace: "B" },
          ],
          newFiles: [],
        },
        options(root, { maxFilesChanged: 1 }),
      ),
    ).rejects.toThrow(/limit 1/);
    expect(await readFile(path.join(root, "a.txt"), "utf8")).toBe("a\n");
  });

  it("rejects creating a file that already exists", async () => {
    const root = await repo({ "a.txt": "a\n" });
    await expect(
      applyPatchPlan({ edits: [], newFiles: [{ path: "a.txt", content: "b\n" }] }, options(root)),
    ).rejects.toThrow(/already exists/);
  });

  it("rejects an empty plan", async () => {
    const root = await repo();
    await expect(applyPatchPlan({ edits: [], newFiles: [] }, options(root))).rejects.toThrow(/no changes/i);
  });
});

describe("describePatchPlan", () => {
  it("summarises edits and new files", () => {
    const summary = describePatchPlan({
      edits: [{ path: "a.ts", find: "const x = 1;", replace: "const x = 2;" }],
      newFiles: [{ path: "b.ts", content: "x" }],
    });
    expect(summary).toContain("edit a.ts");
    expect(summary).toContain("create b.ts");
  });
});
