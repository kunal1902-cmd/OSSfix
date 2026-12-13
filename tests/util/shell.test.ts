import { describe, expect, it } from "vitest";
import { runShell, runTool, sanitizedEnv } from "../../src/util/shell.js";

describe("runTool", () => {
  it("returns stdout exactly once", async () => {
    const result = await runTool(process.execPath, ["-e", "process.stdout.write('abc')"], { timeoutMs: 20_000 });
    expect(result.stdout).toBe("abc");
    expect(result.code).toBe(0);
  });

  it("returns short output without truncation markers", async () => {
    const result = await runTool(process.execPath, ["-e", "process.stdout.write('x'.repeat(100))"], {
      timeoutMs: 20_000,
    });
    expect(result.stdout).toBe("x".repeat(100));
    expect(result.stdout).not.toContain("[output truncated]");
  });

  it("keeps the head and the tail of long output", async () => {
    const script = "process.stdout.write('START' + 'm'.repeat(5000) + 'END')";
    const result = await runTool(process.execPath, ["-e", script], { timeoutMs: 20_000, maxOutput: 1_000 });
    expect(result.stdout.startsWith("START")).toBe(true);
    expect(result.stdout.endsWith("END")).toBe(true);
    expect(result.stdout).toContain("[output truncated]");
    expect(result.stdout.length).toBeLessThanOrEqual(1_010);
  });

  it("captures stderr and the exit code", async () => {
    const result = await runTool(process.execPath, ["-e", "console.error('bad'); process.exit(3)"], {
      timeoutMs: 20_000,
    });
    expect(result.stderr).toBe("bad\n");
    expect(result.code).toBe(3);
  });

  it("throws a helpful error for a missing executable", async () => {
    await expect(runTool("ossfix-definitely-not-a-command", ["--version"], { timeoutMs: 5_000 })).rejects.toThrow(
      /Failed to (start|run)/,
    );
  });
});

describe("runShell", () => {
  it("runs shell syntax", async () => {
    const result = await runShell("node -e \"process.stdout.write('shell')\"", { timeoutMs: 20_000 });
    expect(result.stdout).toBe("shell");
  });
});

describe("sanitizedEnv", () => {
  it("drops credential-shaped variables", () => {
    const env = sanitizedEnv({
      PATH: process.env.PATH,
      GITHUB_TOKEN: "ghp_secret",
      OPENAI_API_KEY: "sk-secret",
      MY_API_KEY: "abc",
      NORMAL_SETTING: "keep",
    });
    expect(env.PATH).toBe(process.env.PATH);
    expect(env.NORMAL_SETTING).toBe("keep");
    expect(env.GITHUB_TOKEN).toBeUndefined();
    expect(env.OPENAI_API_KEY).toBeUndefined();
    expect(env.MY_API_KEY).toBeUndefined();
  });

  it("passes secrets through only when explicitly allowed", () => {
    const env = sanitizedEnv({ GITHUB_TOKEN: "ghp_secret" }, true);
    expect(env.GITHUB_TOKEN).toBe("ghp_secret");
  });
});
