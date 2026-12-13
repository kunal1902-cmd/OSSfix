import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { detectTestPlan, dockerImageFor, type TestPlan } from "../../src/workspace/detect.js";

const roots: string[] = [];

async function repo(files: Record<string, string>): Promise<string> {
  const root = await mkdtemp(path.join(os.tmpdir(), "ossfix-detect-"));
  roots.push(root);
  for (const [file, content] of Object.entries(files)) {
    const target = path.join(root, file);
    await mkdir(path.dirname(target), { recursive: true });
    await writeFile(target, content, "utf8");
  }
  return root;
}

afterEach(async () => {
  await Promise.all(roots.splice(0).map((root) => rm(root, { recursive: true, force: true })));
});

describe("detectTestPlan", () => {
  it("finds the npm test script", async () => {
    const root = await repo({
      "package.json": JSON.stringify({ scripts: { test: "vitest run", lint: "eslint ." } }),
      "package-lock.json": "{}",
      "src/a.test.ts": "test('x', () => {})",
    });
    const plan = await detectTestPlan({ root, files: ["package.json", "package-lock.json", "src/a.test.ts"] });
    expect(plan.ecosystem).toBe("node");
    expect(plan.command).toBe("npm run test");
    expect(plan.installCommand).toContain("npm ci");
    expect(plan.confidence).toBe("high");
    expect(plan.testFiles).toContain("src/a.test.ts");
  });

  it("ignores the placeholder npm test script and uses a fallback", async () => {
    const root = await repo({
      "package.json": JSON.stringify({ scripts: { test: 'echo "Error: no test specified" && exit 1', typecheck: "tsc" } }),
    });
    const plan = await detectTestPlan({ root, files: ["package.json"] });
    expect(plan.command).toBeNull();
    expect(plan.fallbackCommand).toBe("npm run typecheck");
    expect(plan.confidence).toBe("low");
  });

  it("detects pytest configuration", async () => {
    const root = await repo({
      "pyproject.toml": "[tool.pytest.ini_options]\ntestpaths = ['tests']\n",
      "tests/test_app.py": "def test_ok():\n    assert True\n",
      "requirements.txt": "pytest\n",
    });
    const plan = await detectTestPlan({
      root,
      files: ["pyproject.toml", "tests/test_app.py", "requirements.txt"],
    });
    expect(plan.ecosystem).toBe("python");
    expect(plan.command).toMatch(/pytest/);
  });

  it("detects go and cargo projects", async () => {
    const goRoot = await repo({ "go.mod": "module example.com/x\n" });
    expect((await detectTestPlan({ root: goRoot, files: ["go.mod"] })).command).toBe("go test ./...");
    const rustRoot = await repo({ "Cargo.toml": "[package]\nname = 'x'\n" });
    expect((await detectTestPlan({ root: rustRoot, files: ["Cargo.toml"] })).command).toBe("cargo test --quiet");
  });

  it("honours an explicit command override", async () => {
    const root = await repo({ "package.json": "{}" });
    const plan = await detectTestPlan({ root, files: ["package.json"], commandOverride: "make check" });
    expect(plan.command).toBe("make check");
    expect(plan.evidence.join(" ")).toMatch(/override/);
  });

  it("returns no command for an unknown project", async () => {
    const root = await repo({ "README.md": "# hello\n" });
    const plan = await detectTestPlan({ root, files: ["README.md"] });
    expect(plan.command).toBeNull();
    expect(plan.confidence).toBe("none");
  });
});

describe("dockerImageFor", () => {
  it("maps ecosystems to images and respects overrides", () => {
    const base: TestPlan = {
      ecosystem: "node",
      command: "npm test",
      installRequired: true,
      evidence: [],
      testFiles: [],
      confidence: "high",
    };
    expect(dockerImageFor(base)).toContain("node");
    expect(dockerImageFor(base, "custom/image:1")).toBe("custom/image:1");
    expect(dockerImageFor({ ...base, ecosystem: "unknown" })).toBeUndefined();
  });
});
