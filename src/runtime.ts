import path from "node:path";
import {
  loadConfig,
  resolveGithubToken,
  resolveLlm,
  workspaceRoot,
  type Config,
  type LoadedConfig,
} from "./config.js";
import { GithubClient } from "./github/client.js";
import type { GithubUser } from "./github/types.js";
import { LlmClient } from "./llm/client.js";
import { Logger, configureLogger, logger as defaultLogger } from "./logger.js";import { ensureDir } from "./util/fs.js";

export interface Runtime {
  config: Config;
  configPath: string | null;
  cwd: string;
  stateDir: string;
  logger: Logger;
  token: string;
  tokenSource: string;
  login: string;
  user: GithubUser;
  client: GithubClient;
  /** Create an LLM client bound to the runtime's token budget and logger. */
  createLlm(options?: { signal?: AbortSignal }): LlmClient;
}

export interface CreateRuntimeOptions {
  cwd?: string;
  configPath?: string;
  logger?: Logger;
  signal?: AbortSignal;
  /** Skip loading config credentials and only resolve the project layout. */
  local?: boolean;
}

/**
 * Shared setup for commands: config, logging, credentials, GitHub identity and
 * the state directory. Credentials are only resolved when needed.
 */
export async function createRuntime(options: CreateRuntimeOptions = {}): Promise<Runtime> {
  const cwd = path.resolve(options.cwd ?? process.cwd());
  const loaded: LoadedConfig = await loadConfig({ configPath: options.configPath, cwd });
  const logger = options.logger ?? defaultLogger;
  if (logger === defaultLogger) {
    configureLogger({ level: loaded.config.log.level, color: loaded.config.log.color });
  }
  logger.debug(`config: ${loaded.path ?? "(defaults)"}`);

  if (options.local) {
    return {
      config: loaded.config,
      configPath: loaded.path,
      cwd,
      stateDir: workspaceRoot(loaded.config, cwd),
      logger,
      token: "",
      tokenSource: "unresolved",
      login: loaded.config.github.login ?? "",
      user: { login: loaded.config.github.login ?? "", id: 0 },
      client: undefined as unknown as GithubClient,
      createLlm: () => {
        throw new Error("runtime is local-only");
      },
    };
  }

  const { token, source } = await resolveGithubToken(loaded.config);
  const client = new GithubClient({
    token,
    baseUrl: loaded.config.github.baseUrl,
    timeoutMs: loaded.config.github.requestTimeoutMs,
    maxRetries: loaded.config.github.maxRetries,
    minRemaining: loaded.config.github.minRemaining,
    logger,
    signal: options.signal,
  });

  const user = await client.getAuthenticatedUser(options.signal);
  const login = user.login;
  const stateDir = workspaceRoot(loaded.config, cwd);
  await ensureDir(stateDir);

  const runtime: Runtime = {
    config: loaded.config,
    configPath: loaded.path,
    cwd,
    stateDir,
    logger,
    token,
    tokenSource: source,
    login,
    user,
    client,
    createLlm: (llmOptions = {}) => {
      const effective = resolveLlm(loaded.config);
      return new LlmClient(effective, {
        logger,
        signal: llmOptions.signal ?? options.signal,
        tokenBudget: loaded.config.llm.maxTokensPerRun,
      });
    },
  };

  logger.debug(`authenticated as @${login} (token from ${source})`);
  return runtime;
}

/** Project-relative workspace directory for a config/cwd pair. */
export function projectStateDir(config: Config, cwd: string): string {
  return workspaceRoot(config, cwd);
}
