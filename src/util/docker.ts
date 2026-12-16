import { runTool } from "./shell.js";

/**
 * Whether the Docker daemon answers.
 *
 * `docker --version` only proves the CLI is installed. `docker run` needs the
 * daemon behind it, and on Docker Desktop that is a separate thing to start —
 * so a run that skipped this check would report a broken test suite instead of
 * an unavailable sandbox.
 */
export async function dockerDaemonRunning(): Promise<boolean> {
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
