import { Command, InvalidArgumentError } from "commander";
import { Logger } from "./logger.js";
import { createRuntime } from "./runtime.js";
import { runBatch } from "./tasks/batch.js";
import { runDiscover } from "./tasks/discover.js";
import { runDoctor } from "./tasks/doctor.js";
import { fixIssue } from "./tasks/fixIssue.js";
import { runInit } from "./tasks/init.js";
import { runPrune } from "./tasks/prune.js";
import { reviewPullRequest } from "./tasks/review.js";
import { runStats } from "./tasks/stats.js";
import { triageIssue } from "./tasks/triage.js";
import { VERSION } from "./version.js";
import { errorMessage, isUserError } from "./util/errors.js";

export interface GlobalOptions {
  config?: string;
  cwd?: string;
  verbose?: boolean;
  json?: boolean;
  color?: boolean;
}

export interface CliContext {
  program: Command;
  logger: Logger;
  signal?: AbortSignal;
}

/** Create a logger that respects `--verbose`, `--json` and `--no-color`. */
function createLogger(globals: GlobalOptions): Logger {
  return new Logger({
    level: globals.json ? "silent" : globals.verbose ? "debug" : "info",
    color: globals.color,
    stream: process.stdout,
  });
}

/** Run the CLI. Exposed separately so tests can invoke commands without exiting. */
export async function runCli(argv: string[] = process.argv): Promise<void> {
  const program = new Command();
  program
    .name("ossfix")
    .description(
      "Find open-source issues, fix them with an LLM, verify with the repository's tests, and open pull requests.",
    )
    .version(VERSION, "-V, --version", "print the version")
    .helpOption("-h, --help", "show help")
    .option("-c, --config <path>", "path to ossfix.config.yaml")
    .option("-C, --cwd <dir>", "working directory", process.cwd())
    .option("-v, --verbose", "enable debug logging")
    .option("--json", "print machine-readable JSON instead of tables")
    .option("--no-color", "disable coloured output")
    .showHelpAfterError("(run `ossfix --help` for usage)")
    .configureOutput({
      outputError: (text, write) => write(text),
    });

  const globals = () => program.opts<GlobalOptions>();
  const logger = () => createLogger(globals());
  const cwd = () => globals().cwd ?? process.cwd();
  const configPath = () => globals().config;

  const controller = new AbortController();
  let interrupted = false;
  const onSigint = () => {
    if (interrupted) {
      process.exit(130);
    }
    interrupted = true;
    logger().warn("Cancelling… press Ctrl+C again to force quit.");
    controller.abort();
  };
  process.on("SIGINT", onSigint);

  try {
    const discoverOptionSet = (command: Command): Command =>
      command
        .option("-q, --query <query>", "raw GitHub issue search query")
        .option("-l, --language <languages...>", "language filters (e.g. typescript python)")
        .option("--label <labels...>", "issue label filters (quote labels with spaces)")
        .option("--min-stars <count>", "minimum repository stars", nonNegativeInt)
        .option("--limit <count>", "maximum number of issues", positiveInt)
        .option("--sort <sort>", "best-match | newest | updated | comments")
        .option("--include-processed", "include issues already attempted");

    const fixOptionSet = (command: Command): Command =>
      command
        .option("--push", "push the branch and open a pull request")
        .option("--no-draft", "open the PR ready for review instead of a draft")
        .option("--force", "ignore suitability gates and repeat attempts")
        .option("--allow-unverified", "publish even when tests fail or cannot run")
        .option("--allow-assigned", "work on issues that already have an assignee")
        .option("--skip-tests", "skip verification entirely (dry runs only)")
        .option("--test-command <command>", "override the detected test command")
        .option("--max-attempts <count>", "maximum patch/repair attempts", positiveInt)
        .option("--keep-workspace", "keep the cloned workspace for inspection")
        .option("--claim", "post a claim comment before starting")
        .option("--claim-hours <hours>", "how long to hold the claim", positiveInt)
        .option("--label-size", "add a size: S/M/L/XL label to the pull request")
        .option("--label-track", "add labels from pr.labelTracks to the pull request")
        .option("--no-recipes", "skip deterministic recipes and always use the model");

    // ── init ────────────────────────────────────────────────────────────────
    program
      .command("init")
      .description("create ossfix.config.yaml, .env.example and ignore entries")
      .option("--force", "overwrite an existing config")
      .action(async (options: { force?: boolean }) => {
        const result = await runInit({ cwd: cwd(), force: options.force, logger: logger() });
        if (globals().json) printJson({ ...result, created: result.created });
      });

    // ── doctor ──────────────────────────────────────────────────────────────
    program
      .command("doctor")
      .description("check Node, git, credentials, GitHub access and the LLM connection")
      .option("--no-llm", "skip the LLM connectivity ping")
      .action(async (options: { llm?: boolean }) => {
        const result = await runDoctor({
          cwd: cwd(),
          configPath: configPath(),
          logger: logger(),
          signal: controller.signal,
          checkLlm: options.llm !== false,
        });
        if (globals().json) {
          printJson({ ok: result.ok, login: result.login, checks: result.checks });
        }
        if (!result.ok) process.exitCode = 1;
      });

    // ── discover ────────────────────────────────────────────────────────────
    discoverOptionSet(program.command("discover").description("find issues worth fixing"))
      .action(async (options: DiscoverCliOptions) => {
        const runtime = await createRuntime({ cwd: cwd(), configPath: configPath(), logger: logger(), signal: controller.signal });
        applyConfigLogLevel(runtime.config.log.level, globals(), logger());
        const issues = await runDiscover({
          runtime,
          query: options.query,
          languages: options.language,
          labels: options.label,
          minStars: options.minStars,
          limit: options.limit,
          sort: parseSort(options.sort),
          includeProcessed: options.includeProcessed,
          print: !globals().json,
          signal: controller.signal,
        });
        if (globals().json) {
          printJson(
            issues.map((entry) => ({
              repo: entry.repo.full_name,
              number: entry.issue.number,
              title: entry.issue.title,
              url: entry.issue.html_url,
              score: entry.score,
              reasons: entry.reasons,
              stars: entry.repo.stargazers_count,
              language: entry.repo.language,
            })),
          );
        }
      });

    // ── fix ─────────────────────────────────────────────────────────────────
    fixOptionSet(program.command("fix").description("fix one issue (dry run unless --push)").argument("<issue>", "owner/repo#number"))
      .action(async (issue: string, options: FixCliOptions) => {
        const runtime = await createRuntime({ cwd: cwd(), configPath: configPath(), logger: logger(), signal: controller.signal });
        applyConfigLogLevel(runtime.config.log.level, globals(), logger());
        const result = await fixIssue(
          {
            client: runtime.client,
            llm: runtime.createLlm({ signal: controller.signal }),
            config: runtime.config,
            cwd: runtime.cwd,
            stateDir: runtime.stateDir,
            login: runtime.login,
            token: runtime.token,
            logger: runtime.logger,
          },
          {
            issueRef: issue,
            publish: Boolean(options.push),
            draft: options.draft === false ? false : undefined,
            force: options.force,
            allowUnverified: options.allowUnverified,
            allowAssigned: options.allowAssigned,
            skipTests: options.skipTests,
            testCommand: options.testCommand,
            maxAttempts: options.maxAttempts,
            keepWorkspace: options.keepWorkspace,
            claim: options.claim,
            claimHours: options.claimHours,
            labelSize: options.labelSize,
            labelTrack: options.labelTrack,
            recipes: options.recipes,
            signal: controller.signal,
          },
        );
        if (globals().json) printJson(result);
      });

    // ── batch ───────────────────────────────────────────────────────────────
    discoverOptionSet(
      fixOptionSet(
        program
          .command("batch")
          .description("fix several issues; discovers candidates when none are given")
          .argument("[issues...]", "owner/repo#number references"),
      ).option("--count <count>", "maximum number of issues to attempt", positiveInt),
    ).action(async (issues: string[], options: BatchCliOptions) => {
      const runtime = await createRuntime({ cwd: cwd(), configPath: configPath(), logger: logger(), signal: controller.signal });
      applyConfigLogLevel(runtime.config.log.level, globals(), logger());
      const summary = await runBatch({
        runtime,
        issueRefs: issues,
        query: options.query,
        languages: options.language,
        labels: options.label,
        minStars: options.minStars,
        count: options.count ?? options.limit,
        publish: Boolean(options.push),
        draft: options.draft === false ? false : undefined,
        force: options.force,
        allowUnverified: options.allowUnverified,
        allowAssigned: options.allowAssigned,
        skipTests: options.skipTests,
        testCommand: options.testCommand,
        maxAttempts: options.maxAttempts,
        keepWorkspace: options.keepWorkspace,
        claim: options.claim,
        claimHours: options.claimHours,
        labelSize: options.labelSize,
        labelTrack: options.labelTrack,
        recipes: options.recipes,
        signal: controller.signal,
      });
      if (globals().json) printJson(summary);
    });

    // ── triage ──────────────────────────────────────────────────────────────
    program
      .command("triage")
      .description("classify issues and suggest labels or a reply")
      .argument("<issues...>", "owner/repo#number references")
      .option("--deep", "clone the repository for code-aware triage")
      .option("--comment", "post the suggested comment on the issue")
      .option("--apply-labels", "apply the suggested labels")
      .action(async (issues: string[], options: { deep?: boolean; comment?: boolean; applyLabels?: boolean }) => {
        const runtime = await createRuntime({ cwd: cwd(), configPath: configPath(), logger: logger(), signal: controller.signal });
        applyConfigLogLevel(runtime.config.log.level, globals(), logger());
        const results = [];
        let failures = 0;
        for (const issue of issues) {
          try {
            results.push(
              await triageIssue({
                runtime,
                ref: issue,
                deep: options.deep,
                comment: options.comment,
                applyLabels: options.applyLabels,
                signal: controller.signal,
              }),
            );
          } catch (error) {
            failures++;
            logger().error(`${issue}: ${errorMessage(error)}`);
            if (!isUserError(error)) logger().debug(error instanceof Error ? (error.stack ?? "") : String(error));
          }
        }
        if (globals().json) printJson(results);
        if (failures > 0) process.exitCode = 1;
      });

    // ── review ──────────────────────────────────────────────────────────────
    program
      .command("review")
      .description("review an existing pull request")
      .argument("<pr>", "owner/repo#number")
      .option("--post", "post the review as a PR comment")
      .action(async (pr: string, options: { post?: boolean }) => {
        const runtime = await createRuntime({ cwd: cwd(), configPath: configPath(), logger: logger(), signal: controller.signal });
        applyConfigLogLevel(runtime.config.log.level, globals(), logger());
        const result = await reviewPullRequest({
          runtime,
          prRef: pr,
          post: options.post,
          signal: controller.signal,
        });
        if (globals().json) printJson(result);
      });

    // ── stats ───────────────────────────────────────────────────────────────
    program
      .command("stats")
      .description("show recorded attempts, pull requests and recent runs")
      .option("--runs <count>", "number of recent runs to show", nonNegativeInt, 5)
      .action(async (options: { runs?: number }) => {
        const result = await runStats({
          cwd: cwd(),
          configPath: configPath(),
          logger: logger(),
          runs: options.runs,
        });
        if (globals().json) printJson(result);
      });

    // ── prune ───────────────────────────────────────────────────────────────
    program
      .command("prune")
      .description("release expired issue claims that never produced a pull request")
      .option("--apply", "actually release expired claims (default is a report)")
      .action(async (options: { apply?: boolean }) => {
        const runtime = await createRuntime({ cwd: cwd(), configPath: configPath(), logger: logger(), signal: controller.signal });
        applyConfigLogLevel(runtime.config.log.level, globals(), logger());
        const result = await runPrune({ runtime, apply: options.apply, signal: controller.signal });
        if (globals().json) printJson(result);
      });

    program.configureHelp({ sortSubcommands: true });
    await program.parseAsync(argv);
  } finally {
    process.removeListener("SIGINT", onSigint);
  }
}

interface DiscoverCliOptions {
  query?: string;
  language?: string[];
  label?: string[];
  minStars?: number;
  limit?: number;
  sort?: string;
  includeProcessed?: boolean;
}

interface FixCliOptions {
  push?: boolean;
  draft?: boolean;
  force?: boolean;
  allowUnverified?: boolean;
  allowAssigned?: boolean;
  skipTests?: boolean;
  testCommand?: string;
  maxAttempts?: number;
  keepWorkspace?: boolean;
  claim?: boolean;
  claimHours?: number;
  labelSize?: boolean;
  labelTrack?: boolean;
  recipes?: boolean;
}

interface BatchCliOptions extends DiscoverCliOptions, FixCliOptions {
  count?: number;
}

function parseSort(value: string | undefined): "best-match" | "newest" | "updated" | "comments" | undefined {
  if (value === undefined) return undefined;
  const allowed = ["best-match", "newest", "updated", "comments"] as const;
  if ((allowed as readonly string[]).includes(value)) return value as (typeof allowed)[number];
  throw new InvalidArgumentError(`Invalid --sort value "${value}". Use one of: ${allowed.join(", ")}.`);
}

function positiveInt(value: string): number {
  const parsed = Number(value);
  if (!Number.isInteger(parsed) || parsed <= 0) {
    throw new InvalidArgumentError("Expected a positive integer.");
  }
  return parsed;
}

function nonNegativeInt(value: string): number {
  const parsed = Number(value);
  if (!Number.isInteger(parsed) || parsed < 0) {
    throw new InvalidArgumentError("Expected a non-negative integer.");
  }
  return parsed;
}

function applyConfigLogLevel(level: "debug" | "info" | "warn" | "error" | "silent", globals: GlobalOptions, logger: Logger): void {
  if (globals.json || globals.verbose) return;
  logger.configure({ level });
}

function printJson(value: unknown): void {
  process.stdout.write(`${JSON.stringify(value, null, 2)}\n`);
}
