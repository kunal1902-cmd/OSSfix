import fs from "node:fs/promises";
import path from "node:path";
import { loadConfig, resolveGithubToken, resolveLlm, workspaceRoot, type Config } from "../config.js";
import { GithubClient } from "../github/client.js";
import { LlmClient } from "../llm/client.js";
import { VERSION } from "../version.js";
import { logger as defaultLogger, type Logger } from "../logger.js";
import { errorMessage } from "../util/errors.js";
import { ensureDir } from "../util/fs.js";
import { commandExists, runTool } from "../util/shell.js";
import { formatDuration } from "../util/text.js";

export type CheckStatus = "pass" | "warn" | "fail";

export interface DoctorCheck {
  name: string;
  status: CheckStatus;
  detail: string;
  hint?: string;
}

export interface DoctorOptions {
  cwd?: string;
  configPath?: string;
  logger?: Logger;
  signal?: AbortSignal;
  /** Ping the LLM provider (costs a few tokens). */
  checkLlm?: boolean;
}

export interface DoctorResult {
  checks: DoctorCheck[];
  ok: boolean;
  config: Config | null;
  login?: string;
}

const MIN_NODE = [20, 10] as const;

/** Inspect the environment, credentials and config without changing anything. */
export async function runDoctor(options: DoctorOptions = {}): Promise<DoctorResult> {
  const logger = options.logger ?? defaultLogger;
  const cwd = path.resolve(options.cwd ?? process.cwd());
  const checks: DoctorCheck[] = [];
  const add = (check: DoctorCheck) => {
    checks.push(check);
    return check;
  };

  logger.banner("ossfix doctor", `v${VERSION} · ${process.platform} ${process.arch}`);

  // Node
  const nodeVersion = process.versions.node;
  const [major = 0, minor = 0] = nodeVersion.split(".").map(Number);
  const nodeOk = major > MIN_NODE[0] || (major === MIN_NODE[0] && minor >= MIN_NODE[1]);
  add({
    name: "Node.js",
    status: nodeOk ? "pass" : "fail",
    detail: `v${nodeVersion}`,
    hint: nodeOk ? undefined : `ossfix requires Node >= ${MIN_NODE.join(".")}`,
  });

  // Core tooling
  const git = await toolVersion("git", ["--version"]);
  add({
    name: "git",
    status: git ? "pass" : "fail",
    detail: git ?? "not found",
    hint: git ? undefined : "Install git: https://git-scm.com/downloads",
  });

  const rg = await toolVersion("rg", ["--version"]);
  add({
    name: "ripgrep",
    status: rg ? "pass" : "warn",
    detail: rg ?? "not found (falling back to a slower JavaScript search)",
    hint: rg ? undefined : "Install ripgrep for faster code search: https://github.com/BurntSushi/ripgrep",
  });

  const gh = await toolVersion("gh", ["--version"]);
  add({
    name: "GitHub CLI",
    status: gh ? "pass" : "warn",
    detail: gh ?? "not found (optional; can provide a token and create forks)",
  });

  // Config
  let config: Config | null = null;
  let configPath: string | null = null;
  try {
    const loaded = await loadConfig({ configPath: options.configPath, cwd });
    config = loaded.config;
    configPath = loaded.path;
    add({
      name: "configuration",
      status: "pass",
      detail: configPath ? path.relative(cwd, configPath) || configPath : "no config file (defaults in use)",
      hint: configPath ? undefined : "Run `ossfix init` to create ossfix.config.yaml with commented defaults.",
    });
  } catch (error) {
    add({
      name: "configuration",
      status: "fail",
      detail: errorMessage(error),
      hint: (error as { hint?: string }).hint,
    });
  }

  // Workspace writability
  if (config) {
    const stateDir = workspaceRoot(config, cwd);
    try {
      await ensureDir(stateDir);
      const probe = path.join(stateDir, `.doctor-${process.pid}.tmp`);
      await fs.writeFile(probe, "ok", "utf8");
      await fs.rm(probe, { force: true });
      add({ name: "workspace", status: "pass", detail: stateDir });
    } catch (error) {
      add({
        name: "workspace",
        status: "fail",
        detail: `not writable: ${errorMessage(error)}`,
        hint: "Choose a writable workspace.root (e.g. ~/.ossfix) or fix directory permissions.",
      });
    }

    const dockerReady = config.test.sandbox !== "docker" ? await toolVersion("docker", ["--version"]) : null;
    if (config.test.sandbox === "docker") {
      const docker = await toolVersion("docker", ["--version"]);
      const daemon = docker ? await dockerDaemon() : false;
      add({
        name: "Docker sandbox",
        status: docker && daemon ? "pass" : "fail",
        detail: docker ? (daemon ? docker : `${docker} (daemon not running)`) : "not found",
        hint: docker && daemon ? undefined : "Start Docker Desktop, or set test.sandbox: host in the config.",
      });
    } else if (dockerReady) {
      add({ name: "Docker", status: "pass", detail: `${dockerReady} (available, not required)` });
    }
  }

  let login: string | undefined;
  let client: GithubClient | null = null;

  if (config) {
    try {
      const { token, source } = await resolveGithubToken(config);
      client = new GithubClient({
        token,
        baseUrl: config.github.baseUrl,
        timeoutMs: config.github.requestTimeoutMs,
        maxRetries: config.github.maxRetries,
        minRemaining: 0,
        logger,
        signal: options.signal,
      });
      const user = await client.getAuthenticatedUser(options.signal);
      login = user.login;
      add({
        name: "GitHub authentication",
        status: "pass",
        detail: `@${user.login} (token from ${source})`,
      });

      try {
        const limits = await client.getRateLimit(options.signal);
        const core = limits.core;
        const search = limits.search;
        add({
          name: "GitHub rate limit",
          status: core && core.remaining > 0 ? "pass" : "warn",
          detail: [
            core ? `core ${core.remaining}/${core.limit} until ${new Date(core.reset * 1000).toISOString()}` : "core unknown",
            search ? `search ${search.remaining}/${search.limit}` : "search unknown",
          ].join(", "),
        });
      } catch (error) {
        add({ name: "GitHub rate limit", status: "warn", detail: errorMessage(error) });
      }

      try {
        const repos = await client.searchIssues(
          { q: "is:issue is:open label:\"good first issue\"", per_page: 1 },
          options.signal,
        );
        add({
          name: "GitHub issue search",
          status: "pass",
          detail: `${repos.total_count.toLocaleString("en-US")} good-first-issues visible`,
        });
      } catch (error) {
        add({ name: "GitHub issue search", status: "warn", detail: errorMessage(error) });
      }
    } catch (error) {
      add({
        name: "GitHub authentication",
        status: "fail",
        detail: errorMessage(error),
        hint: (error as { hint?: string }).hint,
      });
    }
  }

  // LLM
  if (config) {
    try {
      const effective = resolveLlm(config);
      add({
        name: "LLM configuration",
        status: "pass",
        detail: `${effective.provider}/${effective.model} at ${effective.baseUrl}${effective.apiKeyEnv ? ` (key: ${effective.apiKeyEnv})` : ""}`,
      });
      if (options.checkLlm !== false) {
        const llm = new LlmClient(effective, {
          logger,
          signal: options.signal,
          tokenBudget: config.llm.maxTokensPerRun,
        });
        const started = Date.now();
        const ping = await llm.ping(options.signal);
        add({
          name: "LLM connectivity",
          status: "pass",
          detail: `replied "${ping.text.slice(0, 40)}" in ${formatDuration(Date.now() - started)}`,
        });
      }
    } catch (error) {
      add({
        name: "LLM configuration",
        status: "fail",
        detail: errorMessage(error),
        hint: (error as { hint?: string }).hint ?? "Set llm.provider/model and the matching API key in .env.",
      });
    }
  }

  const widths = { name: Math.max(...checks.map((check) => check.name.length), 4) };
  for (const check of checks) {
    const label = check.name.padEnd(widths.name);
    if (check.status === "fail") logger.error(`${label}  ${check.detail}`);
    else if (check.status === "warn") logger.warn(`${label}  ${check.detail}`);
    else logger.info(`✔ ${label}  ${check.detail}`);
    if (check.hint && check.status !== "pass") logger.detail(check.hint);
  }

  const failures = checks.filter((check) => check.status === "fail").length;
  const warnings = checks.filter((check) => check.status === "warn").length;
  logger.banner(failures === 0 ? "Ready to go" : "Setup needs attention", `${failures} failure(s), ${warnings} warning(s)`);

  return { checks, ok: failures === 0, config, login };
}

async function toolVersion(command: string, args: string[]): Promise<string | null> {
  if (!(await commandExists(command, args))) return null;
  try {
    const result = await runTool(command, args, { timeoutMs: 8_000, maxOutput: 2_000 });
    return firstLine(result.stdout || result.stderr) || command;
  } catch {
    return null;
  }
}

async function dockerDaemon(): Promise<boolean> {
  try {
    const result = await runTool("docker", ["info", "--format", "{{.ServerVersion}}"], {
      timeoutMs: 15_000,
      maxOutput: 1_000,
    });
    return result.code === 0 && result.stdout.trim().length > 0;
  } catch {
    return false;
  }
}

function firstLine(text: string): string {
  return text.split("\n")[0]?.trim() ?? "";
}
