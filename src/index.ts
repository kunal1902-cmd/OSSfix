import { runCli } from "./cli.js";
import { errorMessage, isUserError } from "./util/errors.js";

/**
 * CLI entry point. User-facing failures print without a stack; unexpected
 * failures keep the stack so bugs are actionable.
 */
void runCli().catch((error: unknown) => {
  if (isUserError(error)) {
    process.stderr.write(`✖ ${error.message}\n`);
    if (error.hint) process.stderr.write(`  ${error.hint}\n`);
    process.exitCode = error.exitCode || 1;
    return;
  }
  process.stderr.write(`✖ Unexpected error: ${errorMessage(error)}\n`);
  if (error instanceof Error && error.stack) process.stderr.write(`${error.stack}\n`);
  process.exitCode = 1;
});
