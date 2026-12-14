import pc from "picocolors";
import { redact } from "./util/secrets.js";

export type LogLevel = "debug" | "info" | "warn" | "error" | "silent";

const LEVEL_ORDER: Record<LogLevel, number> = {
  debug: 10,
  info: 20,
  warn: 30,
  error: 40,
  silent: 100,
};

export interface LoggerOptions {
  level?: LogLevel;
  json?: boolean;
  color?: boolean;
  quiet?: boolean;
  stream?: NodeJS.WriteStream;
}

export interface LogFields {
  [key: string]: unknown;
}

/** Structured logger with redaction, level filtering, colour and JSON modes. */
export class Logger {
  private level: LogLevel;
  private readonly json: boolean;
  private readonly colorEnabled: boolean;
  private readonly quiet: boolean;
  private readonly stream: NodeJS.WriteStream;
  private readonly prefix: string;
  private stepCounter = 0;

  constructor(options: LoggerOptions = {}, prefix = "") {
    this.level = options.level ?? "info";
    this.json = options.json ?? false;
    this.colorEnabled =
      options.color ??
      (Boolean(process.stdout.isTTY) && !process.env.NO_COLOR && process.env.TERM !== "dumb");
    this.quiet = options.quiet ?? false;
    this.stream = options.stream ?? process.stdout;
    this.prefix = prefix;
  }

  configure(options: LoggerOptions): void {
    if (options.level) this.level = options.level;
  }

  child(prefix: string): Logger {
    const child = new Logger(
      {
        level: this.level,
        json: this.json,
        color: this.colorEnabled,
        quiet: this.quiet,
        stream: this.stream,
      },
      this.prefix ? `${this.prefix} ${prefix}` : prefix,
    );
    return child;
  }

  isDebug(): boolean {
    return LEVEL_ORDER[this.level] <= LEVEL_ORDER.debug;
  }

  private enabled(level: LogLevel): boolean {
    if (this.quiet && level === "debug") return false;
    return LEVEL_ORDER[level] >= LEVEL_ORDER[this.level];
  }

  private emit(level: LogLevel, message: string, fields?: LogFields): void {
    if (!this.enabled(level)) return;
    const safeMessage = redact(message);
    if (this.json) {
      const record: Record<string, unknown> = {
        time: new Date().toISOString(),
        level,
        message: safeMessage,
        ...(this.prefix ? { scope: this.prefix } : {}),
      };
      if (fields) {
        record.fields = JSON.parse(redact(JSON.stringify(fields))) as unknown;
      }
      this.stream.write(`${JSON.stringify(record)}\n`);
      return;
    }
    const prefix = this.prefix ? this.c("dim", `[${this.prefix}] `) : "";
    this.stream.write(`${prefix}${this.decorate(level, safeMessage)}\n`);
  }

  private c(fn: keyof typeof pc, text: string): string {
    if (!this.colorEnabled) return text;
    const colour = pc[fn] as ((value: string) => string) | undefined;
    return typeof colour === "function" ? colour(text) : text;
  }

  private decorate(level: LogLevel, message: string): string {
    switch (level) {
      case "debug":
        return this.c("gray", message);
      case "warn":
        return `${this.c("yellow", "!")} ${message}`;
      case "error":
        return `${this.c("red", "✖")} ${message}`;
      default:
        return message;
    }
  }

  debug(message: string, fields?: LogFields): void {
    this.emit("debug", message, fields);
  }

  info(message: string, fields?: LogFields): void {
    this.emit("info", message, fields);
  }

  warn(message: string, fields?: LogFields): void {
    this.emit("warn", message, fields);
  }

  error(message: string, fields?: LogFields): void {
    this.emit("error", message, fields);
  }

  success(message: string): void {
    this.emit("info", `${this.c("green", "✔")} ${message}`);
  }

  /** Highlighted pipeline step, e.g. "2/7 planning the fix". */
  step(message: string, total?: number): void {
    this.stepCounter++;
    const label = total ? `${this.stepCounter}/${total}` : String(this.stepCounter);
    this.emit("info", `${this.c("cyan", `[${label}]`)} ${message}`);
  }

  resetSteps(): void {
    this.stepCounter = 0;
  }

  /**
   * Emit a step at an explicit position. Used when a run takes a shortcut and
   * skips later steps, so the counter still reads "4/7" rather than "1/7".
   */
  stepAt(index: number, message: string, total?: number): void {
    this.stepCounter = Math.max(0, index - 1);
    this.step(message, total);
  }

  /** Indented secondary detail. */
  detail(message: string): void {
    this.emit("info", this.c("dim", `    ${message}`));
  }

  /** A dim label followed by a value. */
  field(label: string, value: string | number | boolean): void {
    const key = this.c("dim", `${label}:`);
    this.emit("info", `${key} ${String(value)}`);
  }

  banner(title: string, subtitle?: string): void {
    if (!this.enabled("info")) return;
    if (this.json) {
      this.emit("info", title);
      return;
    }
    const line = "─".repeat(Math.min(60, Math.max(24, title.length + 4)));
    this.stream.write(`\n${this.c("cyan", line)}\n${this.c("bold", `  ${title}`)}\n`);
    if (subtitle) this.stream.write(this.c("dim", `  ${subtitle}\n`));
    this.stream.write(`${this.c("cyan", line)}\n\n`);
  }

  table(headers: string[], rows: string[][]): void {
    if (!this.enabled("info")) return;
    if (this.json) {
      this.emit("info", "table", { headers, rows });
      return;
    }
    const widths = headers.map((header, index) =>
      Math.max(header.length, ...rows.map((row) => (row[index] ?? "").length)),
    );
    const format = (cells: string[], bold = false) =>
      cells
        .map((cell, index) => {
          const padded = cell.padEnd(widths[index] ?? 0);
          return bold ? this.c("bold", padded) : padded;
        })
        .join("  ")
        .trimEnd();
    this.stream.write(`${format(headers, true)}\n`);
    this.stream.write(`${this.c("dim", widths.map((width) => "─".repeat(width)).join("  "))}\n`);
    for (const row of rows) this.stream.write(`${format(row)}\n`);
  }

  /** Run a function and log its duration (debug level). */
  async timed<T>(label: string, fn: () => Promise<T>): Promise<T> {
    const start = Date.now();
    try {
      return await fn();
    } finally {
      this.debug(`${label} took ${Date.now() - start}ms`);
    }
  }
}

export const logger = new Logger();

export function configureLogger(options: LoggerOptions): void {
  logger.configure(options);
}
