/**
 * Error types used across the CLI.
 *
 * `UserError` is for problems the operator can fix (missing token, bad config,
 * failed gate). The CLI prints these without a stack trace. Everything else is
 * treated as a bug and printed with a stack.
 */
export class UserError extends Error {
  readonly hint?: string;
  readonly exitCode: number;

  constructor(message: string, options: { hint?: string; exitCode?: number; cause?: unknown } = {}) {
    super(message, options.cause ? { cause: options.cause } : undefined);
    this.name = "UserError";
    this.hint = options.hint;
    this.exitCode = options.exitCode ?? 1;
  }
}

export class ConfigError extends UserError {
  constructor(message: string, hint?: string) {
    super(message, { hint, exitCode: 2 });
    this.name = "ConfigError";
  }
}

export class GithubError extends UserError {
  readonly status: number;
  readonly documentationUrl?: string;
  readonly errors?: unknown;

  constructor(
    message: string,
    options: {
      status?: number;
      hint?: string;
      documentationUrl?: string;
      errors?: unknown;
      cause?: unknown;
    } = {},
  ) {
    super(message, { hint: options.hint, cause: options.cause, exitCode: 1 });
    this.name = "GithubError";
    this.status = options.status ?? 0;
    this.documentationUrl = options.documentationUrl;
    this.errors = options.errors;
  }
}

export class LlmError extends UserError {
  readonly retryable: boolean;

  constructor(message: string, options: { hint?: string; cause?: unknown; retryable?: boolean } = {}) {
    super(message, { hint: options.hint, cause: options.cause });
    this.name = "LlmError";
    this.retryable = options.retryable ?? false;
  }
}

export class AbortedError extends UserError {
  constructor(message = "Operation cancelled") {
    super(message, { exitCode: 130 });
    this.name = "AbortedError";
  }
}

/** True for errors the operator can act on. */
export function isUserError(error: unknown): error is UserError {
  return error instanceof UserError;
}

export function errorMessage(error: unknown): string {
  if (error instanceof Error) return error.message;
  if (typeof error === "string") return error;
  try {
    return JSON.stringify(error);
  } catch {
    return String(error);
  }
}
