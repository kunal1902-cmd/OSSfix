import { mkdtemp, rm } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { configSchema } from "../../src/config.js";
import { verifyFix } from "../../src/workspace/testRunner.js";
import type { TestPlan } from "../../src/workspace/detect.js";

const baseConfig = configSchema.parse({});
const dirs: string[] = [];

async function root(): Promise<string> {
  const dir = await mkdtemp(path.join(os.tmpdir(), "ossfix-verify-"));
  dirs.push(dir);
  return dir;
}

afterEach(async () => {
  await Promise.all(dirs.splice(0).map((dir) => rm(dir, { recursive: true, force: true })));
});

function plan(overrides: Partial<TestPlan> = {}): TestPlan {
  return {
    ecosystem: "node",
    command: null,
    installRequired: false,
    evidence: ["unit test"],
    testFiles: [],
    confidence: "high",
    ...overrides,
  };
}

describe("verifyFix", () => {
  it("skips when verification is disabled in config", async () => {
    const result = await verifyFix({
      root: await root(),
      plan: plan({ command: "node -e \"process.exit(1)\"" }),
      testConfig: { ...baseConfig.test, enabled: false },
    });
    expect(result.status).toBe("skipped");
    expect(result.reason).toMatch(/disabled/);
  });

  it("reports not-run when no command was detected", async () => {
    const result = await verifyFix({
      root: await root(),
      plan: plan({ evidence: ["no recognised test configuration"] }),
      testConfig: baseConfig.test,
    });
    expect(result.status).toBe("not-run");
    expect(result.reason).toMatch(/no test command/);
  });

  it("passes when the command exits zero", async () => {
    const result = await verifyFix({
      root: await root(),
      plan: plan({ command: "node -e \"console.log('ok')\"" }),
      testConfig: baseConfig.test,
      skipInstall: true,
    });
    expect(result.status).toBe("passed");
    expect(result.exitCode).toBe(0);
    expect(result.output).toContain("ok");
    expect(result.sandbox).toBe("host");
  });

  it("fails with output when the command exits non-zero", async () => {
    const result = await verifyFix({
      root: await root(),
      plan: plan({ command: "node -e \"console.error('boom'); process.exit(2)\"" }),
      testConfig: baseConfig.test,
      skipInstall: true,
    });
    expect(result.status).toBe("failed");
    expect(result.exitCode).toBe(2);
    expect(result.output).toContain("boom");
    expect(result.reason).toMatch(/exit code 2/);
  });

  it("treats an empty test discovery as not-run rather than a failed patch", async () => {
    const result = await verifyFix({
      root: await root(),
      plan: plan({
        command: "node -e \"console.log('Ran 0 tests in 0.000s'); console.log('NO TESTS RAN'); process.exit(5)\"",
      }),
      testConfig: baseConfig.test,
      skipInstall: true,
    });
    expect(result.status).toBe("not-run");
    expect(result.reason).toMatch(/found no tests/);
  });

  it("marks the fallback command when the primary command is missing", async () => {
    const result = await verifyFix({
      root: await root(),
      plan: plan({ command: null, fallbackCommand: "node -e \"process.exit(0)\"" }),
      testConfig: baseConfig.test,
      skipInstall: true,
    });
    expect(result.status).toBe("passed");
    expect(result.usedFallback).toBe(true);
  });

  it("fails early when dependency installation fails", async () => {
    const result = await verifyFix({
      root: await root(),
      plan: plan({
        command: "node -e \"process.exit(0)\"",
        installRequired: true,
        installCommand: "node -e \"process.exit(3)\"",
      }),
      testConfig: { ...baseConfig.test, installDeps: "always" },
    });
    expect(result.status).toBe("failed");
    expect(result.reason).toMatch(/dependency installation failed/);
    expect(result.installCommand).toContain("process.exit(3)");
  });
});
