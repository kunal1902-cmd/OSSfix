import { mkdtemp, rm, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import { loadConfig, resolveGithubToken, resolveLlm, workspaceRoot } from "../src/config.js";
import { ConfigError } from "../src/util/errors.js";

const dirs: string[] = [];

async function tempDir(files: Record<string, string> = {}): Promise<string> {
  const dir = await mkdtemp(path.join(os.tmpdir(), "ossfix-config-"));
  dirs.push(dir);
  for (const [name, content] of Object.entries(files)) {
    await writeFile(path.join(dir, name), content, "utf8");
  }
  return dir;
}

function clearEnv(...names: string[]): void {
  for (const name of names) delete process.env[name];
}

afterEach(async () => {
  vi.unstubAllEnvs();
  clearEnv("OSSFIX_LLM_MODEL", "OSSFIX_LLM_PROVIDER", "OPENAI_API_KEY", "GH_TOKEN", "GITHUB_TOKEN");
  await Promise.all(dirs.splice(0).map((dir) => rm(dir, { recursive: true, force: true })));
});

describe("loadConfig", () => {
  it("uses defaults without a config file", async () => {
    const dir = await tempDir();
    const { config, path: configPath } = await loadConfig({ cwd: dir });
    expect(configPath).toBeNull();
    expect(config.llm.provider).toBe("openai");
    expect(config.fix.branchPrefix).toBe("ossfix/");
    expect(config.discovery.labels).toContain("good first issue");
    expect(config.recipes.enabled).toBe(true);
    expect(config.recipes.maxFiles).toBe(40);
    expect(config.claim.enabled).toBe(false);
    expect(config.claim.hours).toBe(24);
    expect(config.pr.labelSize).toBe(false);
    expect(config.pr.labelTracks).toEqual([]);
  });

  it("merges a YAML file over defaults", async () => {
    const dir = await tempDir({
      "ossfix.config.yaml": [
        "llm:",
        "  provider: anthropic",
        "  model: claude-test",
        "discovery:",
        "  minStars: 50",
        "  labels: []",
        "fix:",
        "  branchPrefix: bot/",
        "test:",
        "  sandbox: docker",
      ].join("\n"),
    });
    const { config, path: configPath } = await loadConfig({ cwd: dir });
    expect(configPath).toContain("ossfix.config.yaml");
    expect(config.llm.provider).toBe("anthropic");
    expect(config.llm.model).toBe("claude-test");
    expect(config.discovery.minStars).toBe(50);
    expect(config.discovery.labels).toEqual([]);
    expect(config.fix.branchPrefix).toBe("bot/");
    expect(config.test.sandbox).toBe("docker");
  });

  it("rejects invalid configuration with a path to the offending field", async () => {
    const dir = await tempDir({
      "ossfix.config.yaml": "discovery:\n  minStars: -4\n  sort: sideways\n",
    });
    await expect(loadConfig({ cwd: dir })).rejects.toBeInstanceOf(ConfigError);
  });

  it("rejects malformed YAML", async () => {
    const dir = await tempDir({ "ossfix.config.yaml": "fix: [unclosed\n" });
    await expect(loadConfig({ cwd: dir })).rejects.toThrow(/YAML/i);
  });

  it("applies environment overrides", async () => {
    vi.stubEnv("OSSFIX_LLM_MODEL", "env-model");
    const dir = await tempDir({ "ossfix.config.yaml": "llm:\n  model: file-model\n" });
    const { config } = await loadConfig({ cwd: dir });
    expect(config.llm.model).toBe("env-model");
  });

  it("honours an explicit config path", async () => {
    const dir = await tempDir();
    await writeFile(path.join(dir, "custom.yaml"), "log:\n  level: debug\n", "utf8");
    const { config, path: configPath } = await loadConfig({ cwd: dir, configPath: "custom.yaml" });
    expect(config.log.level).toBe("debug");
    expect(configPath).toContain("custom.yaml");
  });
});

describe("resolveLlm", () => {
  it("resolves the OpenAI preset and key", async () => {
    vi.stubEnv("OPENAI_API_KEY", "sk-test-0123456789abcdef0123456789abcdef");
    const dir = await tempDir();
    const { config } = await loadConfig({ cwd: dir });
    const llm = resolveLlm(config);
    expect(llm.provider).toBe("openai");
    expect(llm.model).toBe("gpt-4.1");
    expect(llm.style).toBe("openai");
    expect(llm.apiKey).toMatch(/^sk-test/);
  });

  it("fails clearly when the key is missing", async () => {
    vi.stubEnv("OPENAI_API_KEY", "");
    const dir = await tempDir();
    const { config } = await loadConfig({ cwd: dir });
    expect(() => resolveLlm(config)).toThrow(/Missing LLM credential/);
  });

  it("does not require a key for ollama", async () => {
    const dir = await tempDir({ "ossfix.config.yaml": "llm:\n  provider: ollama\n" });
    const { config } = await loadConfig({ cwd: dir });
    const llm = resolveLlm(config);
    expect(llm.apiKey).toBeUndefined();
    expect(llm.baseUrl).toContain("11434");
  });
});

describe("resolveGithubToken", () => {
  it("prefers the configured environment variable", async () => {
    vi.stubEnv("GITHUB_TOKEN", "ghp_config_token_0123456789");
    const dir = await tempDir();
    const { config } = await loadConfig({ cwd: dir });
    const { token, source } = await resolveGithubToken(config);
    expect(token).toBe("ghp_config_token_0123456789");
    expect(source).toBe("GITHUB_TOKEN");
  });

  it("falls back to GH_TOKEN", async () => {
    vi.stubEnv("GITHUB_TOKEN", "");
    vi.stubEnv("GH_TOKEN", "ghp_gh_token_0123456789");
    const dir = await tempDir();
    const { config } = await loadConfig({ cwd: dir });
    const { token, source } = await resolveGithubToken(config);
    expect(token).toBe("ghp_gh_token_0123456789");
    expect(source).toBe("GH_TOKEN");
  });
});

describe("workspaceRoot", () => {
  it("resolves the workspace relative to the project", async () => {
    const dir = await tempDir();
    const { config } = await loadConfig({ cwd: dir });
    expect(workspaceRoot(config, dir)).toBe(path.join(dir, ".ossfix"));
  });

  it("expands ~ in workspace roots", async () => {
    const dir = await tempDir({ "ossfix.config.yaml": "workspace:\n  root: ~/.ossfix-custom\n" });
    const { config } = await loadConfig({ cwd: dir });
    expect(workspaceRoot(config, dir)).not.toContain("~");
    expect(workspaceRoot(config, dir)).toMatch(/\.ossfix-custom$/);
  });
});
