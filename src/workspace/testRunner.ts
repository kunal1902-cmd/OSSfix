import path from "node:path";
import type { Config } from "../config.js";
import { logger as defaultLogger, type Logger } from "../logger.js";
import { dockerDaemonRunning } from "../util/docker.js";
import { UserError } from "../util/errors.js";
import { formatDuration, truncateTail } from "../util/text.js";
import { commandExists, runShell, runTool } from "../util/shell.js";
import { dockerImageFor, type TestPlan } from "./detect.js";

export interface VerificationResult {
  status: "passed" | "failed" | "skipped" | "not-run";
  command?: string;
  usedFallback?: boolean;
  installCommand?: string;
  exitCode?: number | null;
  durationMs: number;
  output: string;
  installOutput?: string;
  reason?: string;
  timedOut?: boolean;
  sandbox: "host" | "docker";
}

export interface VerifyOptions {
  root: string;
  plan: TestPlan;
  testConfig: Config["test"];
  signal?: AbortSignal;
  logger?: Logger;
  /** Skip installation even if the plan asks for it. */
  skipInstall?: boolean;
}

/**
 * Install dependencies (when appropriate) and run the repository's test
 * command, either on the host or inside Docker. Secrets are stripped from the
 * environment before any repository code runs.
 */
export async function verifyFix(options: VerifyOptions): Promise<VerificationResult> {
  const { root, plan, testConfig } = options;
  const logger = options.logger ?? defaultLogger;
  const sandbox = testConfig.sandbox;

  if (!testConfig.enabled) {
    return { status: "skipped", durationMs: 0, output: "", reason: "verification disabled", sandbox };
  }

  const command = plan.command ?? plan.fallbackCommand ?? null;
  if (!command) {
    return {
      status: "not-run",
      durationMs: 0,
      output: "",
      reason:
        plan.evidence.length > 0
          ? `no test command detected (${plan.evidence.join(", ")})`
          : "no test command detected",
      sandbox,
    };
  }
  const usedFallback = !plan.command && Boolean(plan.fallbackCommand);

  if (sandbox === "docker") {
    return runInDocker({ ...options, command, usedFallback, logger });
  }

  const started = Date.now();
  let installOutput = "";
  let installCommand: string | undefined;

  const shouldInstall =
    !options.skipInstall &&
    Boolean(plan.installCommand) &&
    (testConfig.installDeps === "always" ||
      (testConfig.installDeps === "auto" && (await needsInstall(root, plan))));

  if (shouldInstall && plan.installCommand) {
    installCommand = plan.installCommand;
    logger.info(`Installing dependencies: ${installCommand}`);
    const install = await runShell(installCommand, {
      cwd: root,
      timeoutMs: testConfig.timeoutMs,
      signal: options.signal,
      maxOutput: 20_000,
    });
    installOutput = [install.stdout, install.stderr].filter(Boolean).join("\n").trim();
    if (install.aborted) {
      throw new UserError("Verification cancelled during dependency installation");
    }
    if (install.code !== 0) {
      return {
        status: "failed",
        command,
        installCommand,
        exitCode: install.code,
        durationMs: Date.now() - started,
        output: "",
        installOutput: truncateTail(installOutput, 8_000),
        reason: `dependency installation failed (exit ${install.code})`,
        sandbox,
      };
    }
  }

  logger.info(`Running: ${command}`);
  const result = await runShell(command, {
    cwd: root,
    timeoutMs: testConfig.timeoutMs,
    signal: options.signal,
    maxOutput: 60_000,
  });
  const output = [result.stdout, result.stderr].filter(Boolean).join("\n").trim();
  const durationMs = Date.now() - started;

  if (result.aborted) throw new UserError("Verification cancelled");
  if (result.timedOut) {
    return {
      status: "failed",
      command,
      usedFallback,
      installCommand,
      exitCode: result.code,
      durationMs,
      output: truncateTail(output, 20_000),
      installOutput: installOutput ? truncateTail(installOutput, 6_000) : undefined,
      reason: `timed out after ${formatDuration(testConfig.timeoutMs)}`,
      timedOut: true,
      sandbox,
    };
  }

  // pytest and unittest exit with 5 when they collect no tests. That is a
  // detection problem, not a failed patch, so do not trigger repairs.
  if (result.code === 5 && /no tests ran|no tests collected|collected 0 items/i.test(output)) {
    return {
      status: "not-run",
      command,
      usedFallback,
      installCommand,
      exitCode: result.code,
      durationMs,
      output: truncateTail(output, 20_000),
      reason: "the test command found no tests; set test.command in the config",
      sandbox,
    };
  }

  return {
    status: result.code === 0 ? "passed" : "failed",
    command,
    usedFallback,
    installCommand,
    exitCode: result.code,
    durationMs,
    output: truncateTail(output, 20_000),
    installOutput: installOutput ? truncateTail(installOutput, 6_000) : undefined,
    reason: result.code === 0 ? undefined : `exit code ${result.code}`,
    sandbox,
  };
}

async function needsInstall(root: string, plan: TestPlan): Promise<boolean> {
  if (!plan.installRequired) return false;
  if (plan.ecosystem !== "node") return true;
  try {
    const fs = await import("node:fs/promises");
    await fs.access(path.join(root, "node_modules"));
    return false;
  } catch {
    return true;
  }
}

async function runInDocker(options: VerifyOptions & { command: string; usedFallback: boolean; logger: Logger }): Promise<VerificationResult> {
  const { root, plan, testConfig, command, logger } = options;
  const started = Date.now();
  if (!(await commandExists("docker", ["--version"]))) {
    throw new UserError("Docker sandbox requested but Docker is not available.", {
      hint: "Install Docker, or set test.sandbox: host (less isolated).",
    });
  }
  // The CLI existing is not enough: without the daemon every command exits
  // non-zero, which would look like failing tests instead of a missing sandbox.
  if (!(await dockerDaemonRunning())) {
    throw new UserError("Docker sandbox requested but the Docker daemon is not running.", {
      hint: "Start Docker Desktop, or set test.sandbox: host (less isolated).",
    });
  }
  const image = dockerImageFor(plan, testConfig.dockerImage);
  if (!image) {
    throw new UserError(`No Docker image known for ecosystem "${plan.ecosystem}".`, {
      hint: "Set test.dockerImage explicitly, or use test.sandbox: host.",
    });
  }

  const shouldInstall =
    !options.skipInstall &&
    Boolean(plan.installCommand) &&
    testConfig.installDeps !== "never";
  const script = shouldInstall && plan.installCommand ? `${plan.installCommand} && ${command}` : command;

  const mount = path.resolve(root).replace(/\\/g, "/");
  const args = [
    "run",
    "--rm",
    "--init",
    "--network",
    "bridge",
    "--memory",
    "4g",
    "--cpus",
    "2",
    "--pids-limit",
    "2048",
    "-v",
    `${mount}:/workspace`,
    "-w",
    "/workspace",
    "-e",
    "CI=1",
    "-e",
    "HOME=/tmp",
    "-e",
    "npm_config_cache=/tmp/.npm",
    "-e",
    "XDG_CACHE_HOME=/tmp/.cache",
  ];
  if (process.platform !== "win32" && typeof process.getuid === "function") {
    args.push("--user", `${process.getuid()}:${process.getgid?.() ?? 0}`);
  }
  args.push(image, "sh", "-lc", script);

  logger.info(`Running in Docker (${image}): ${script}`);
  const result = await runTool("docker", args, {
    cwd: root,
    timeoutMs: testConfig.timeoutMs + 180_000,
    signal: options.signal,
    maxOutput: 60_000,
  });
  const output = [result.stdout, result.stderr].filter(Boolean).join("\n").trim();
  const durationMs = Date.now() - started;

  if (result.aborted) throw new UserError("Verification cancelled");
  return {
    status: result.timedOut ? "failed" : result.code === 0 ? "passed" : "failed",
    command: script,
    usedFallback: options.usedFallback,
    installCommand: shouldInstall ? plan.installCommand ?? undefined : undefined,
    exitCode: result.code,
    durationMs,
    output: truncateTail(output, 20_000),
    reason: result.timedOut ? `timed out (docker run, ${formatDuration(durationMs)})` : result.code === 0 ? undefined : `exit code ${result.code}`,
    timedOut: result.timedOut,
    sandbox: "docker",
  };
}
