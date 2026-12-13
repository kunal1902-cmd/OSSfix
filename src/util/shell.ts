import { spawn } from "node:child_process";
import { accessSync, constants, statSync } from "node:fs";
import path from "node:path";
import { UserError } from "./errors.js";
import { redact } from "./secrets.js";
import { truncateTail } from "./text.js";

export interface RunOptions {
  cwd?: string;
  env?: NodeJS.ProcessEnv;
  timeoutMs?: number;
  signal?: AbortSignal;
  input?: string;
  /** Keep this many characters of output (head + tail). */
  maxOutput?: number;
  /** Pass through secrets such as GITHUB_TOKEN. Off by default for untrusted code. */
  allowSecrets?: boolean;
}

export interface RunResult {
  command: string;
  code: number | null;
  signal: string | null;
  stdout: string;
  stderr: string;
  timedOut: boolean;
  aborted: boolean;
  durationMs: number;
}

const SECRET_KEY = /(TOKEN|SECRET|PASSWORD|PASSWD|API[_-]?KEY|PRIVATE[_-]?KEY|CREDENTIAL|AUTH)/i;

const BASE_ENV_KEYS = new Set([
  "PATH",
  "PATHEXT",
  "HOME",
  "USERPROFILE",
  "HOMEDRIVE",
  "HOMEPATH",
  "APPDATA",
  "LOCALAPPDATA",
  "PROGRAMDATA",
  "PROGRAMFILES",
  "PROGRAMFILES(X86)",
  "SYSTEMDRIVE",
  "SYSTEMROOT",
  "WINDIR",
  "COMSPEC",
  "TEMP",
  "TMP",
  "TMPDIR",
  "SHELL",
  "TERM",
  "LANG",
  "LC_ALL",
  "CI",
  "GIT_TERMINAL_PROMPT",
  "GIT_ASKPASS",
  "SSH_AUTH_SOCK",
  "NODE_ENV",
  "GOPATH",
  "GOCACHE",
  "GOMODCACHE",
  "GOROOT",
  "CARGO_HOME",
  "RUSTUP_HOME",
  "JAVA_HOME",
  "DOTNET_ROOT",
  "VIRTUAL_ENV",
]);

/**
 * Build an environment for running untrusted repository code. Secrets from
 * the parent process are stripped unless explicitly allowed.
 */
export function sanitizedEnv(extra: NodeJS.ProcessEnv = {}, allowSecrets = false): NodeJS.ProcessEnv {
  const env: NodeJS.ProcessEnv = {};
  for (const [key, value] of Object.entries(process.env)) {
    if (value === undefined) continue;
    const allowed = BASE_ENV_KEYS.has(key.toUpperCase()) || key.startsWith("LC_") || key.startsWith("XDG_");
    if (!allowed) continue;
    if (!allowSecrets && SECRET_KEY.test(key)) continue;
    env[key] = value;
  }
  for (const [key, value] of Object.entries(extra)) {
    if (value === undefined) continue;
    // Caller-supplied variables are filtered too, so a repository cannot be
    // handed credentials by accident.
    if (!allowSecrets && SECRET_KEY.test(key)) continue;
    env[key] = value;
  }
  env.CI = "1";
  env.GIT_TERMINAL_PROMPT = "0";
  env.npm_config_update_notifier = "false";
  env.npm_config_fund = "false";
  env.npm_config_audit = "false";
  return env;
}

function resolveExecutable(file: string): string {
  if (process.platform !== "win32") return file;
  if (/[\\/]/.test(file)) return file;
  const extensions = [".exe", ".cmd", ".bat", ""];
  const pathDirs = (process.env.PATH ?? "").split(path.delimiter);
  for (const dir of pathDirs) {
    for (const ext of extensions) {
      const candidate = path.join(dir, `${file}${ext}`);
      try {
        accessSync(candidate, constants.F_OK);
        if (statSync(candidate).isFile()) return candidate;
      } catch {
        // keep looking
      }
    }
  }
  return file;
}

function killTree(child: ReturnType<typeof spawn>): void {
  const pid = child.pid;
  if (!pid) return;
  try {
    if (process.platform === "win32") {
      const taskkill = resolveExecutable("taskkill");
      const killer = spawn(taskkill, ["/pid", String(pid), "/T", "/F"], {
        stdio: "ignore",
        windowsHide: true,
      });
      killer.on("error", () => child.kill("SIGKILL"));
    } else {
      try {
        process.kill(-pid, "SIGKILL");
      } catch {
        child.kill("SIGKILL");
      }
    }
  } catch {
    try {
      child.kill("SIGKILL");
    } catch {
      // already gone
    }
  }
}

function mergeOutput(head: string, tail: string, max: number, marker: string): string {
  if (head.length + tail.length <= max) return head + tail;
  const headSize = Math.floor(max * 0.25);
  const tailSize = max - headSize - marker.length;
  return head.slice(0, headSize) + marker + tail.slice(Math.max(0, tail.length - Math.max(0, tailSize)));
}

interface StreamBuffer {
  head: string;
  tail: string;
  total: number;
}

function newBuffer(): StreamBuffer {
  return { head: "", tail: "", total: 0 };
}

function appendTo(buffer: StreamBuffer, chunk: Buffer, maxOutput: number): void {
  const text = chunk.toString("utf8");
  buffer.total += text.length;
  const headLimit = Math.floor(maxOutput / 4);
  if (buffer.head.length < headLimit) {
    buffer.head += text.slice(0, Math.max(0, headLimit - buffer.head.length));
  }
  buffer.tail += text;
  if (buffer.tail.length > maxOutput) buffer.tail = buffer.tail.slice(buffer.tail.length - maxOutput);
}

function renderBuffer(buffer: StreamBuffer, maxOutput: number): string {
  // `tail` holds the last `maxOutput` characters, so for short output it is
  // the complete text. `head` only exists to preserve the beginning of output
  // longer than the budget.
  if (buffer.total <= maxOutput) return buffer.tail;
  const marker = "\n… [output truncated] …\n";
  const headSize = Math.floor(maxOutput * 0.3);
  const tailSize = Math.max(0, maxOutput - headSize - marker.length);
  const head = buffer.head.slice(0, headSize);
  const tail = buffer.tail.slice(-tailSize);
  return head + marker + tail;
}

async function spawnAsync(
  file: string,
  args: string[],
  commandLabel: string,
  options: RunOptions & { shell: boolean },
): Promise<RunResult> {
  const start = Date.now();
  const maxOutput = options.maxOutput ?? 40_000;
  const timeoutMs = options.timeoutMs ?? 120_000;

  return await new Promise<RunResult>((resolve, reject) => {
    let child;
    try {
      child = spawn(file, args, {
        cwd: options.cwd,
        env: sanitizedEnv(options.env, options.allowSecrets ?? false),
        shell: options.shell,
        windowsHide: true,
        detached: process.platform !== "win32",
        stdio: ["pipe", "pipe", "pipe"],
      });
    } catch (error) {
      reject(
        new UserError(`Failed to start ${commandLabel}: ${(error as Error).message}`, {
          hint: "Check that the command exists and is on PATH.",
        }),
      );
      return;
    }

    const out = newBuffer();
    const err = newBuffer();
    let timedOut = false;
    let aborted = false;
    let settled = false;

    child.stdout?.on("data", (chunk: Buffer) => appendTo(out, chunk, maxOutput));
    child.stderr?.on("data", (chunk: Buffer) => appendTo(err, chunk, maxOutput));

    const onAbort = () => {
      aborted = true;
      killTree(child);
    };
    options.signal?.addEventListener("abort", onAbort, { once: true });

    const timer =
      timeoutMs > 0
        ? setTimeout(() => {
            timedOut = true;
            killTree(child);
          }, timeoutMs)
        : undefined;

    if (options.input !== undefined) {
      child.stdin?.on("error", () => undefined);
      child.stdin.end(options.input);
    } else {
      child.stdin?.end();
    }

    child.on("error", (error) => {
      if (settled) return;
      settled = true;
      if (timer) clearTimeout(timer);
      options.signal?.removeEventListener("abort", onAbort);
      reject(
        new UserError(`Failed to run ${commandLabel}: ${error.message}`, {
          hint: "Check that the command exists and is on PATH.",
        }),
      );
    });

    child.on("close", (code, signal) => {
      if (settled) return;
      settled = true;
      if (timer) clearTimeout(timer);
      options.signal?.removeEventListener("abort", onAbort);
      resolve({
        command: commandLabel,
        code,
        signal,
        stdout: redact(renderBuffer(out, maxOutput)),
        stderr: redact(renderBuffer(err, maxOutput)),
        timedOut,
        aborted,
        durationMs: Date.now() - start,
      });
    });
  });
}

/** Run a command string through the platform shell (for test commands). */
export function runShell(command: string, options: RunOptions = {}): Promise<RunResult> {
  return spawnAsync(command, [], command, { ...options, shell: true });
}

/** Run an executable with an args array (safer for git and other tools). */
export function runTool(file: string, args: string[], options: RunOptions = {}): Promise<RunResult> {
  const executable = resolveExecutable(file);
  const label = [file, ...args.map((arg) => (/\s/.test(arg) ? JSON.stringify(arg) : arg))].join(" ");
  return spawnAsync(executable, args, label, { ...options, shell: false });
}

/** Run a command and throw a UserError when it exits non-zero. */
export async function runChecked(file: string, args: string[], options: RunOptions = {}): Promise<RunResult> {
  const result = await runTool(file, args, options);
  if (result.code !== 0) {
    const detail = truncateTail(result.stdout.trim(), 1200);
    throw new UserError(`Command failed: ${result.command}`, {
      hint: detail || "The command exited with a non-zero status.",
    });
  }
  return result;
}

export async function commandExists(command: string, args: string[] = ["--version"]): Promise<boolean> {
  try {
    const result = await runTool(command, args, { timeoutMs: 8_000, maxOutput: 2_000 });
    return result.code === 0;
  } catch {
    return false;
  }
}
