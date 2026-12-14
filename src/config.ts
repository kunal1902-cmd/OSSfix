import fs from "node:fs";
import path from "node:path";
import { parse as parseDotenv } from "dotenv";
import { parse as parseYaml } from "yaml";
import { z } from "zod";
import { logger } from "./logger.js";
import { ConfigError } from "./util/errors.js";
import { expandHome, pathExists, readTextIfExists } from "./util/fs.js";
import { runTool } from "./util/shell.js";

export const PROVIDER_PRESETS = {
  openai: {
    baseUrl: "https://api.openai.com/v1",
    keyEnv: "OPENAI_API_KEY",
    model: "gpt-4.1",
    style: "openai" as const,
  },
  anthropic: {
    baseUrl: "https://api.anthropic.com",
    keyEnv: "ANTHROPIC_API_KEY",
    model: "claude-sonnet-4-5",
    style: "anthropic" as const,
  },
  openrouter: {
    baseUrl: "https://openrouter.ai/api/v1",
    keyEnv: "OPENROUTER_API_KEY",
    model: "anthropic/claude-sonnet-4.5",
    style: "openai" as const,
  },
  ollama: {
    baseUrl: "http://127.0.0.1:11434/v1",
    keyEnv: undefined,
    model: "qwen2.5-coder:14b",
    style: "openai" as const,
  },
  custom: {
    baseUrl: "",
    keyEnv: "LLM_API_KEY",
    model: "",
    style: "openai" as const,
  },
} as const;

export type ProviderName = keyof typeof PROVIDER_PRESETS;

const githubSchema = z.object({
  baseUrl: z.string().url().default("https://api.github.com"),
  webUrl: z.string().url().default("https://github.com"),
  tokenEnv: z.string().min(1).default("GITHUB_TOKEN"),
  requestTimeoutMs: z.number().int().min(1000).max(600_000).default(30_000),
  maxRetries: z.number().int().min(0).max(10).default(4),
  /** Stop using the API when fewer requests than this remain in the window. */
  minRemaining: z.number().int().min(0).default(25),
  fork: z.boolean().default(true),
  forkWaitMs: z.number().int().min(5_000).max(600_000).default(120_000),
  login: z.string().optional(),
  authorName: z.string().optional(),
  authorEmail: z.string().email().optional(),
});

const llmSchema = z.object({
  provider: z.enum(["openai", "anthropic", "openrouter", "ollama", "custom"]).default("openai"),
  /** Required. Defaults are provider-specific and applied by resolveLlm(). */
  model: z.string().min(1).optional(),
  baseUrl: z.string().url().optional(),
  apiKeyEnv: z.string().min(1).optional(),
  maxTokens: z.number().int().min(256).max(200_000).default(8192),
  temperature: z.number().min(0).max(2).default(0.2),
  timeoutMs: z.number().int().min(5_000).max(1_800_000).default(300_000),
  maxRetries: z.number().int().min(0).max(10).default(3),
  /** Characters of repository context sent to the model per call. */
  maxContextChars: z.number().int().min(4_000).default(140_000),
  /** Characters read from a single file. */
  maxFileChars: z.number().int().min(500).default(28_000),
  /** Upper bound on files read for one fix. */
  maxFilesToRead: z.number().int().min(1).max(40).default(10),
  /** Approximate token budget per run, used as a hard stop. */
  maxTokensPerRun: z.number().int().min(10_000).default(600_000),
});

const discoverySchema = z.object({
  languages: z.array(z.string()).default(["typescript", "javascript", "python"]),
  labels: z.array(z.string()).default(["good first issue", "help wanted"]),
  excludeLabels: z
    .array(z.string())
    .default([
      "wontfix",
      "duplicate",
      "invalid",
      "stale",
      "spam",
      "needs discussion",
      "needs-design",
      "blocked",
      "security",
    ]),
  minStars: z.number().int().min(0).default(100),
  maxStars: z.number().int().min(0).optional(),
  /** Only consider repositories pushed to within this many days. */
  pushedWithinDays: z.number().int().min(1).default(90),
  /** Ignore issues older than this. */
  maxIssueAgeDays: z.number().int().min(1).default(365),
  minBodyChars: z.number().int().min(0).default(60),
  limit: z.number().int().min(1).max(100).default(20),
  sort: z.enum(["best-match", "newest", "updated", "comments"]).default("best-match"),
  requireNoAssignee: z.boolean().default(true),
  excludeRepos: z.array(z.string()).default([]),
  excludeForks: z.boolean().default(true),
  excludeArchived: z.boolean().default(true),
  /** Extra raw qualifiers appended to the GitHub search query. */
  extraQuery: z.string().default(""),
  /** Include issues already attempted by ossfix. */
  includeProcessed: z.boolean().default(false),
});

const testSchema = z.object({
  enabled: z.boolean().default(true),
  /** auto: install only when a lockfile/requirements file exists. */
  installDeps: z.enum(["auto", "always", "never"]).default("auto"),
  timeoutMs: z.number().int().min(10_000).max(3_600_000).default(300_000),
  command: z.string().optional(),
  sandbox: z.enum(["host", "docker"]).default("host"),
  dockerImage: z.string().optional(),
  /** Publish even when verification could not be run or failed. */
  allowUnverifiedPublish: z.boolean().default(false),
  /** Keep the workspace when verification fails (useful for debugging). */
  keepWorkspaceOnFailure: z.boolean().default(true),
});

const commitSchema = z.object({
  name: z.string().optional(),
  email: z.string().email().optional(),
  signoff: z.enum(["auto", "always", "never"]).default("auto"),
});

const labelTrackSchema = z.object({
  label: z.string().min(1),
  paths: z.array(z.string().min(1)).min(1),
});

const prSchema = z.object({
  draft: z.boolean().default(true),
  labels: z.array(z.string()).default([]),
  /** Add a size label (size: S/M/L/XL) based on the diff. */
  labelSize: z.boolean().default(false),
  /** Map changed paths to labels, e.g. track: backend. */
  labelTracks: z.array(labelTrackSchema).default([]),
  footer: z
    .string()
    .default(
      "_Prepared by ossfix, an automated maintenance tool, and submitted by @{login}. Please review carefully before merging._",
    ),
  /** Reuse an existing ossfix PR branch instead of failing. */
  updateExisting: z.boolean().default(false),
});

const fixSchema = z.object({
  branchPrefix: z.string().min(1).default("ossfix/"),
  maxAttempts: z.number().int().min(1).max(6).default(3),
  minConfidence: z.number().min(0).max(1).default(0.3),
  maxFilesChanged: z.number().int().min(1).max(30).default(8),
  maxNewFiles: z.number().int().min(0).max(10).default(3),
  maxDiffLines: z.number().int().min(10).max(5000).default(600),
  maxRepoSizeMb: z.number().int().min(1).default(600),
  /** Refuse issues that are clearly assigned, in progress, or have a linked PR. */
  skipAssigned: z.boolean().default(true),
  denyPaths: z
    .array(z.string())
    .default([
      ".git/**",
      ".github/workflows/**",
      ".github/actions/**",
      ".ossfix/**",
      "**/.env",
      "**/.env.*",
      "**/*.pem",
      "**/*.key",
      "**/*.p12",
      "**/*.pfx",
      "**/id_rsa*",
      "**/id_ed25519*",
      "**/credentials*",
      "**/secrets.*",
      "**/node_modules/**",
      "**/package-lock.json",
      "**/pnpm-lock.yaml",
      "**/yarn.lock",
      "**/Cargo.lock",
    ])
    .describe("Glob patterns the bot may never modify. Override with --allow-path."),
  allowPaths: z.array(z.string()).default([]).describe("Extra glob patterns allowed despite denyPaths."),
});

const recipesSchema = z.object({
  enabled: z.boolean().default(true),
  /** Maximum files a single recipe may touch. */
  maxFiles: z.number().int().min(1).max(500).default(40),
  /** SPDX identifier for license headers (auto-detected from LICENSE when empty). */
  license: z.string().min(1).optional(),
  /** Only run these recipe ids (empty means all). */
  only: z.array(z.string()).default([]),
  /** Never run these recipe ids. */
  skip: z.array(z.string()).default([]),
});

const claimSchema = z.object({
  enabled: z.boolean().default(false),
  /** How long to hold a claim before it can be released. */
  hours: z.number().int().min(1).max(720).default(24),
  /** Also assign the issue to the authenticated user. */
  assign: z.boolean().default(false),
});

const limitsSchema = z.object({
  maxPrsPerDay: z.number().int().min(0).default(5),
  maxPrsPerRun: z.number().int().min(0).default(3),
  maxAttemptsPerIssue: z.number().int().min(1).default(2),
  maxOpenPrs: z.number().int().min(0).default(20),
  /** Minimum delay between opened PRs in a batch (ms). */
  delayBetweenPrsMs: z.number().int().min(0).default(5_000),
});

const workspaceSchema = z.object({
  root: z.string().default(".ossfix"),
  keep: z.boolean().default(false),
  cloneDepth: z.number().int().min(1).max(500).default(20),
  /** Abort if the checked-out repository exceeds this size. */
  maxSizeMb: z.number().int().min(1).default(800),
});

const logSchema = z.object({
  level: z.enum(["debug", "info", "warn", "error", "silent"]).default("info"),
  color: z.boolean().optional(),
});

export const configSchema = z.object({
  github: githubSchema.default({}),
  llm: llmSchema.default({}),
  discovery: discoverySchema.default({}),
  fix: fixSchema.default({}),
  test: testSchema.default({}),
  commit: commitSchema.default({}),
  pr: prSchema.default({}),
  recipes: recipesSchema.default({}),
  claim: claimSchema.default({}),
  limits: limitsSchema.default({}),
  workspace: workspaceSchema.default({}),
  log: logSchema.default({}),
  /** Extra guidance appended to the fixer system prompt (house style, etc.). */
  guidance: z.string().default(""),
});

export type Config = z.infer<typeof configSchema>;
export type LlmConfig = Config["llm"];
export type GithubConfig = Config["github"];

export interface EffectiveLlm {
  provider: ProviderName;
  style: "openai" | "anthropic";
  baseUrl: string;
  model: string;
  apiKey?: string;
  apiKeyEnv?: string;
  maxTokens: number;
  temperature: number;
  timeoutMs: number;
  maxRetries: number;
}

export interface LoadedConfig {
  config: Config;
  path: string | null;
  cwd: string;
}

const CONFIG_FILENAMES = ["ossfix.config.yaml", "ossfix.config.yml", "ossfix.config.json"];

/** Load .env files without clobbering variables already set in the environment. */
export function loadDotenv(cwd: string): void {
  const candidates = [path.join(cwd, ".env"), path.join(expandHome("~/.ossfix"), ".env")];
  for (const file of candidates) {
    let text: string | null = null;
    try {
      text = fs.readFileSync(file, "utf8");
    } catch {
      text = null;
    }
    if (!text) continue;
    const parsed = parseDotenv(text);
    for (const [key, value] of Object.entries(parsed)) {
      if (process.env[key] === undefined) process.env[key] = value;
    }
  }
}

async function findConfigFile(cwd: string): Promise<string | null> {
  const fromEnv = process.env.OSSFIX_CONFIG;
  if (fromEnv) {
    const resolved = expandHome(fromEnv);
    if (!(await pathExists(resolved))) {
      throw new ConfigError(`OSSFIX_CONFIG points to a missing file: ${resolved}`);
    }
    return resolved;
  }
  for (const name of CONFIG_FILENAMES) {
    const candidate = path.join(cwd, name);
    if (await pathExists(candidate)) return candidate;
  }
  const home = path.join(expandHome("~/.ossfix"), "config.yaml");
  if (await pathExists(home)) return home;
  return null;
}

function parseConfigText(text: string, file: string): unknown {
  if (file.endsWith(".json")) {
    try {
      return JSON.parse(text);
    } catch (error) {
      throw new ConfigError(`Invalid JSON in ${file}`, (error as Error).message);
    }
  }
  try {
    return parseYaml(text) ?? {};
  } catch (error) {
    throw new ConfigError(`Invalid YAML in ${file}`, (error as Error).message);
  }
}

/** Environment overrides for the most common settings. */
function applyEnvOverrides(raw: Record<string, unknown>): Record<string, unknown> {
  const next = structuredClone(raw) as Record<string, Record<string, unknown>>;
  const set = (section: string, key: string, value: string | undefined, transform?: (v: string) => unknown) => {
    if (value === undefined || value === "") return;
    next[section] ??= {};
    next[section]![key] = transform ? transform(value) : value;
  };
  set("github", "baseUrl", process.env.GITHUB_API_URL);
  set("github", "tokenEnv", process.env.OSSFIX_GITHUB_TOKEN_ENV);
  set("llm", "provider", process.env.OSSFIX_LLM_PROVIDER);
  set("llm", "model", process.env.OSSFIX_LLM_MODEL);
  set("llm", "baseUrl", process.env.OSSFIX_LLM_BASE_URL);
  set("llm", "apiKeyEnv", process.env.OSSFIX_LLM_API_KEY_ENV);
  set("log", "level", process.env.OSSFIX_LOG_LEVEL);
  set("workspace", "root", process.env.OSSFIX_WORKSPACE_ROOT);
  return next;
}

/**
 * Load config from an explicit path, the project directory, or ~/.ossfix.
 * Also loads .env files and applies a small set of environment overrides.
 */
export async function loadConfig(options: { configPath?: string; cwd?: string } = {}): Promise<LoadedConfig> {
  const cwd = path.resolve(options.cwd ?? process.cwd());
  loadDotenv(cwd);

  let file: string | null = null;
  if (options.configPath) {
    file = path.resolve(cwd, expandHome(options.configPath));
    if (!(await pathExists(file))) {
      throw new ConfigError(`Config file not found: ${file}`);
    }
  } else {
    file = await findConfigFile(cwd);
  }

  let raw: Record<string, unknown> = {};
  if (file) {
    const text = await readTextIfExists(file);
    if (text === null) throw new ConfigError(`Config file not found: ${file}`);
    const parsed = parseConfigText(text, file);
    if (parsed === null || typeof parsed !== "object" || Array.isArray(parsed)) {
      throw new ConfigError(`Config root must be an object: ${file}`);
    }
    raw = parsed as Record<string, unknown>;
  }

  const merged = applyEnvOverrides(raw);
  const result = configSchema.safeParse(merged);
  if (!result.success) {
    const issues = result.error.issues
      .map((issue) => `  • ${issue.path.join(".") || "(root)"}: ${issue.message}`)
      .join("\n");
    throw new ConfigError(`Invalid configuration${file ? ` in ${file}` : ""}:\n${issues}`, "Run `ossfix init` to create a valid example config.");
  }

  return { config: result.data, path: file, cwd };
}

/** Resolve provider credentials, base URL and model for the chosen LLM. */
export function resolveLlm(config: Config): EffectiveLlm {
  const preset = PROVIDER_PRESETS[config.llm.provider];
  const model = config.llm.model ?? preset.model;
  const baseUrl = (config.llm.baseUrl ?? preset.baseUrl).replace(/\/+$/, "");
  const apiKeyEnv = config.llm.apiKeyEnv ?? preset.keyEnv;
  if (!model) {
    throw new ConfigError(
      `No model configured for provider "${config.llm.provider}".`,
      "Set llm.model in ossfix.config.yaml or OSSFIX_LLM_MODEL.",
    );
  }
  if (!baseUrl) {
    throw new ConfigError(
      `No base URL configured for provider "${config.llm.provider}".`,
      "Set llm.baseUrl or use a known provider (openai, anthropic, openrouter, ollama).",
    );
  }
  const apiKey = apiKeyEnv ? process.env[apiKeyEnv] : undefined;
  if (apiKeyEnv && config.llm.provider !== "ollama" && !apiKey) {
    throw new ConfigError(
      `Missing LLM credential: environment variable ${apiKeyEnv} is not set.`,
      `Export ${apiKeyEnv} or add it to .env. Run \`ossfix doctor\` to check setup.`,
    );
  }
  return {
    provider: config.llm.provider,
    style: preset.style,
    baseUrl,
    model,
    apiKey,
    apiKeyEnv,
    maxTokens: config.llm.maxTokens,
    temperature: config.llm.temperature,
    timeoutMs: config.llm.timeoutMs,
    maxRetries: config.llm.maxRetries,
  };
}

/** Resolve the GitHub token from config, env, or the gh CLI. */
export async function resolveGithubToken(config: Config): Promise<{ token: string; source: string }> {
  const candidates: Array<{ env: string; source: string }> = [
    { env: config.github.tokenEnv, source: "config" },
    { env: "GITHUB_TOKEN", source: "GITHUB_TOKEN" },
    { env: "GH_TOKEN", source: "GH_TOKEN" },
  ];
  const seen = new Set<string>();
  for (const candidate of candidates) {
    if (seen.has(candidate.env)) continue;
    seen.add(candidate.env);
    const value = process.env[candidate.env];
    if (value && value.trim()) return { token: value.trim(), source: candidate.env };
  }

  // Fall back to the GitHub CLI when installed and authenticated.
  try {
    const result = await runTool("gh", ["auth", "token"], { timeoutMs: 8_000, maxOutput: 2_000 });
    if (result.code === 0 && result.stdout.trim()) {
      return { token: result.stdout.trim(), source: "gh auth token" };
    }
  } catch {
    // gh not installed — expected
  }

  throw new ConfigError(
    "No GitHub token found.",
    (config.github.tokenEnv === "GITHUB_TOKEN"
      ? "Set GITHUB_TOKEN"
      : `Set ${config.github.tokenEnv} (or GITHUB_TOKEN)`) +
      " in .env. A fine-grained token needs: public repo read, issue read, pull request write, and contents write (or the classic `repo` scope). " +
      "Run `ossfix doctor` for details.",
  );
}

/** Relative .ossfix directory for the project. */
export function workspaceRoot(config: Config, cwd: string): string {
  return path.resolve(cwd, expandHome(config.workspace.root));
}

export function logConfigSummary(config: Config, configPath: string | null): void {
  logger.debug(`config file: ${configPath ?? "(defaults)"}`);
}
