import { mkdtemp, rm } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import { configSchema } from "../../src/config.js";
import { UserError } from "../../src/util/errors.js";
import type { TestPlan } from "../../src/workspace/detect.js";

const mocks = vi.hoisted(() => ({
  commandExists: vi.fn(async (_command: string, _args?: string[]) => true),
  dockerDaemonRunning: vi.fn(async () => false),
}));

vi.mock("../../src/util/shell.js", async (importOriginal) => {
  const actual = await importOriginal<typeof import("../../src/util/shell.js")>();
  return { ...actual, commandExists: mocks.commandExists };
});

vi.mock("../../src/util/docker.js", () => ({
  dockerDaemonRunning: mocks.dockerDaemonRunning,
}));

const { verifyFix } = await import("../../src/workspace/testRunner.js");

const dockerConfig = { ...configSchema.parse({}).test, sandbox: "docker" as const };
const dirs: string[] = [];

async function root(): Promise<string> {
  const dir = await mkdtemp(path.join(os.tmpdir(), "ossfix-docker-"));
  dirs.push(dir);
  return dir;
}

function plan(): TestPlan {
  return {
    ecosystem: "python",
    command: "python -m pytest -q",
    installRequired: false,
    evidence: ["pytest"],
    testFiles: ["tests"],
    confidence: "high",
  };
}

afterEach(async () => {
  mocks.commandExists.mockClear();
  mocks.dockerDaemonRunning.mockClear();
  mocks.commandExists.mockResolvedValue(true);
  mocks.dockerDaemonRunning.mockResolvedValue(false);
  await Promise.all(dirs.splice(0).map((dir) => rm(dir, { recursive: true, force: true })));
});

describe("verifyFix with the Docker sandbox", () => {
  it("names a missing CLI as a missing CLI", async () => {
    mocks.commandExists.mockResolvedValueOnce(false);

    const run = verifyFix({ root: await root(), plan: plan(), testConfig: dockerConfig });

    await expect(run).rejects.toBeInstanceOf(UserError);
    await expect(run).rejects.toThrow(/Docker is not available/);
    expect(mocks.dockerDaemonRunning).not.toHaveBeenCalled();
  });

  it("separates a stopped daemon from failing tests", async () => {
    const run = verifyFix({ root: await root(), plan: plan(), testConfig: dockerConfig });

    await expect(run).rejects.toBeInstanceOf(UserError);
    await expect(run).rejects.toThrow(/daemon is not running/);
  });

  it("does not probe Docker when the host sandbox is selected", async () => {
    const result = await verifyFix({
      root: await root(),
      plan: { ...plan(), ecosystem: "node", command: 'node -e "process.exit(0)"' },
      testConfig: { ...dockerConfig, sandbox: "host" },
      skipInstall: true,
    });

    expect(result.status).toBe("passed");
    expect(mocks.dockerDaemonRunning).not.toHaveBeenCalled();
  });
});
