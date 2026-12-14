import { fetchIssueBundle, issueLabelNames } from "../github/issues.js";
import { RunRecorder } from "../state/runs.js";
import { recordIssueAttempt } from "../state/store.js";
import type { Runtime } from "../runtime.js";
import { parseIssueRef, truncate } from "../util/text.js";

export interface TriageOptions {
  runtime: Runtime;
  ref: string;
  /** Post the suggested comment on the issue. */
  comment?: boolean;
  /** Apply the suggested labels. */
  applyLabels?: boolean;
  signal?: AbortSignal;
}

export interface TriageOutput {
  category: "bug" | "docs" | "performance" | "test" | "question" | "feature" | "maintenance";
  difficulty: "easy" | "medium" | "hard";
  fixable: boolean;
  confidence: number;
  summary: string;
  missingInfo: string[];
  suggestedLabels: string[];
  suggestedComment: string;
  reasoning: string;
}

export interface TriageResult {
  repo: string;
  number: number;
  title: string;
  url: string;
  triage: TriageOutput;
  postedCommentUrl?: string;
  appliedLabels: string[];
  runId: string;
  runDir: string;
}

export interface TriageInput {
  title: string;
  body: string;
  labels: string[];
  comments?: number;
}

const DOCS_WORDS =
  /\b(docs?|documentation|readme|typos?|spelling|grammar|changelog|docstring|jsdoc|comment(?:s)?)\b/i;
const TEST_WORDS = /\b(tests?|testing|coverage|spec|e2e|flaky|regression test)\b/i;
const PERF_WORDS =
  /\b(slow|slower|performance|latency|timeout|memory|leak|optimis\w*|optimiz\w*|quadratic|n\+1|profil\w*)\b/i;
const FEATURE_WORDS =
  /^(?:\[(?:feature|enhancement|proposal|rfc)\]|(?:add|support|allow|introduce|implement)\s+(?:a\s+|an\s+)?(?:new\s+)?support|would be (?:nice|great|useful)|feature request|proposal:)/i;
const QUESTION_WORDS = /^(?:how|why|what|where|when|which|can i|is it possible|does |do i|should i)\b/i;
const BUG_WORDS =
  /\b(error|exception|crash(?:es|ed)?|fails?|failing|broken|incorrect|wrong|regression|traceback|stack trace|panic|segfault|undefined|null pointer)\b/i;
const HARD_WORDS = /\b(refactor|architect\w*|migration|migrate|breaking|redesign|race condition|deadlock|concurrency|rewrite)\b/i;
const EASY_WORDS = /\b(typo|spelling|readme|docs?|comment|version|dependenc\w*|bump|upgrade|license|spdx)\b/i;
const MAINTENANCE_WORDS =
  /\b(spdx|licen[cs]e (?:headers?|notices?)|copyright headers?|bump (?:the )?[\w@/.-]+ (?:from|to)|(?:update|upgrade|bump) (?:the )?(?:dependency|dependencies|version)|version bump|release (?:version )?v?\d|run (?:the )?(?:linter|formatter|prettier|eslint|ruff)|lint(?:ing)? (?:fix|errors?)|formatting errors?)\b/i;

const SETUP_LABELS = new Set([
  "security",
  "needs discussion",
  "needs-design",
  "discussion",
  "question",
  "wontfix",
  "duplicate",
  "invalid",
  "blocked",
]);

const FILE_PATH = /(?:^|\s|`)([\w.-]+(?:\/[\w.-]+)+\.\w{1,8})(?:`|\s|$)/;

/** First meaningful sentence of the body, falling back to the title. */
function summarise(title: string, body: string): string {
  const text = body.replace(/```[\s\S]*?```/g, " ").replace(/\s+/g, " ").trim();
  const sentence = /^.{20,240}?[.!?](\s|$)/.exec(text)?.[0]?.trim();
  return truncate(sentence || text.slice(0, 240) || title, 240);
}

function classify(input: TriageInput): TriageOutput["category"] {
  const title = input.title;
  const text = `${title}\n${input.body}`;
  if (MAINTENANCE_WORDS.test(text)) return "maintenance";
  if (input.labels.some((label) => /^docs?$/i.test(label)) || DOCS_WORDS.test(title)) {
    if (!BUG_WORDS.test(text) || DOCS_WORDS.test(title)) return "docs";
  }
  if (TEST_WORDS.test(text)) return "test";
  if (PERF_WORDS.test(text)) return "performance";
  if (FEATURE_WORDS.test(title)) return "feature";
  if (QUESTION_WORDS.test(title) || title.trim().endsWith("?")) return "question";
  return "bug";
}

function missingInformation(input: TriageInput, category: TriageOutput["category"]): string[] {
  if (category !== "bug") return [];
  const text = input.body;
  const missing: string[] = [];
  if (!/\b(reproduc|steps to reproduce|minimal example|how to reproduce)\b/i.test(text)) {
    missing.push("steps to reproduce");
  }
  if (!/\b(expected|should (?:be|return|show|work)|instead)\b/i.test(text)) {
    missing.push("the expected behaviour");
  }
  if (!/\b(version|commit|release|v?\d+\.\d+\.\d+)\b/i.test(text)) {
    missing.push("the version or commit where this happens");
  }
  if (!/(```|traceback|stack trace|error:|exception|\bat .+:\d+)/i.test(text)) {
    missing.push("the full error output");
  }
  return missing;
}

/**
 * Classify an issue from its text and labels only. No model is involved, so
 * every verdict can be traced back to the signals listed in `reasoning`.
 */
export function analyseIssue(input: TriageInput): TriageOutput {
  const category = classify(input);
  const missingInfo = missingInformation(input, category);
  const text = `${input.title}\n${input.body}`;
  const signals: string[] = [`category: ${category}`];

  const setup = input.labels.filter((label) => SETUP_LABELS.has(label.toLowerCase()));
  if (setup.length > 0) signals.push(`labels: ${setup.join(", ")}`);

  const file = FILE_PATH.exec(text)?.[1];
  if (file) signals.push(`file: ${file}`);

  const bugSignals = [
    BUG_WORDS.test(input.title) ? "bug wording in the title" : "",
    /(?:traceback|stack trace|error:|exception)/i.test(input.body) ? "error output included" : "",
    /\b(regression|worked before|used to work)\b/i.test(text) ? "regression wording" : "",
  ].filter(Boolean);
  for (const signal of bugSignals) signals.push(signal);
  if (missingInfo.length > 0) signals.push(`missing: ${missingInfo.join(", ")}`);

  let difficulty: TriageOutput["difficulty"] = "medium";
  if (HARD_WORDS.test(text)) difficulty = "hard";
  else if (EASY_WORDS.test(text) || input.labels.some((label) => /good first issue|easy/i.test(label)) || file) {
    difficulty = "easy";
  }
  signals.push(`difficulty: ${difficulty}`);

  const blocked = setup.length > 0 || category === "question" || category === "feature";
  const fixable = !blocked && (category === "maintenance" || missingInfo.length <= 2);
  const confidence = Math.min(
    0.95,
    Math.max(
      0.25,
      0.5 + (category === "maintenance" ? 0.2 : 0) + 0.1 * (bugSignals.length + (file ? 1 : 0)) - 0.1 * missingInfo.length,
    ),
  );

  const suggestedLabels = new Set<string>();
  if (category === "feature") suggestedLabels.add("enhancement");
  else if (category !== "question") suggestedLabels.add(category === "docs" ? "documentation" : category);
  if (difficulty === "easy" && category !== "question") suggestedLabels.add("good first issue");
  if (category === "bug" && missingInfo.some((item) => item.includes("reproduce"))) suggestedLabels.add("needs-repro");

  const suggestedComment = !fixable
    ? missingInfo.length > 0
      ? "Thanks for the report. To reproduce this, could you add the missing details listed below?"
      : ""
    : category === "maintenance"
      ? "This is a maintenance change ossfix can make with a deterministic edit. A minimal, verified pull request would be welcome."
      : difficulty === "easy"
        ? "This looks self-contained. A pull request that keeps the change minimal and covers it with a test would be welcome."
        : "Thanks for the detailed report. A pull request with a minimal fix and a regression test would be welcome.";

  return {
    category,
    difficulty,
    fixable,
    confidence: Number(confidence.toFixed(2)),
    summary: summarise(input.title, input.body),
    missingInfo,
    suggestedLabels: [...suggestedLabels],
    suggestedComment,
    reasoning: signals.join("; "),
  };
}

/** Classify a single issue and optionally post a maintainer-style reply. */
export async function triageIssue(options: TriageOptions): Promise<TriageResult> {
  const { runtime } = options;
  const logger = runtime.logger.child("triage");
  const { owner, repo, number } = parseIssueRef(options.ref);
  const repoFullName = `${owner}/${repo}`;
  const recorder = await RunRecorder.create(runtime.stateDir, {
    mode: "triage",
    repo: repoFullName,
    issueNumber: number,
  });

  try {
    logger.info(`Triaging ${repoFullName}#${number}`);
    logger.step("loading the issue", 3);
    const bundle = await fetchIssueBundle({
      client: runtime.client,
      owner,
      repo,
      number,
      signal: options.signal,
      logger,
    });
    const { issue } = bundle;

    logger.step("classifying the issue", 3);
    const triage = analyseIssue({
      title: issue.title,
      body: issue.body ?? "",
      labels: issueLabelNames(issue),
      comments: bundle.comments.length,
    });
    await recorder.save("issue.json", {
      repo: repoFullName,
      number,
      title: issue.title,
      url: issue.html_url,
      labels: issue.labels,
      comments: bundle.comments.length,
    });
    await recorder.save("triage.json", triage);

    const appliedLabels: string[] = [];
    if (options.applyLabels && triage.suggestedLabels.length > 0) {
      const safe = triage.suggestedLabels
        .map((label) => label.trim())
        .filter((label) => label.length > 0 && label.length <= 50)
        .slice(0, 4);
      if (safe.length > 0) {
        try {
          await runtime.client.addLabels(owner, repo, number, safe, options.signal);
          appliedLabels.push(...safe);
          logger.info(`Applied label(s): ${safe.join(", ")}`);
        } catch (error) {
          logger.warn(`could not apply labels: ${(error as Error).message}`);
        }
      }
    }

    let postedCommentUrl: string | undefined;
    if (options.comment && triage.suggestedComment.trim()) {
      const body = composeComment(triage, issue.user?.login);
      const comment = await runtime.client.createIssueComment(owner, repo, number, body, options.signal);
      postedCommentUrl = comment.html_url;
      logger.success(`Posted comment ${postedCommentUrl ?? ""}`.trim());
      await recorder.save("comment.md", body);
    }

    if (!triage.fixable && (triage.missingInfo.length > 0 || triage.category === "question")) {
      await recordIssueAttempt(runtime.stateDir, {
        repo: bundle.repo.full_name,
        number: issue.number,
        title: issue.title,
        url: issue.html_url,
        status: "needs-info",
        reason: triage.missingInfo.join("; ") || triage.summary,
        runId: recorder.id,
      }).catch((error) => logger.debug(`state not recorded: ${(error as Error).message}`));
    }

    await recorder.finish("passed", { notes: [triage.summary] });
    printTriage(logger, triage, appliedLabels, postedCommentUrl);

    return {
      repo: repoFullName,
      number,
      title: issue.title,
      url: issue.html_url,
      triage,
      postedCommentUrl,
      appliedLabels,
      runId: recorder.id,
      runDir: recorder.artifactDir,
    };
  } catch (error) {
    await recorder.fail((error as Error).message);
    throw error;
  }
}

function composeComment(triage: TriageOutput, issueAuthor: string | undefined): string {
  const parts: string[] = [];
  if (issueAuthor) parts.push(`Thanks for the report, @${issueAuthor}.`);
  parts.push(triage.suggestedComment.trim());
  if (triage.missingInfo.length > 0) {
    parts.push("A few details would help:\n" + triage.missingInfo.map((item) => `- ${item}`).join("\n"));
  }
  return parts.filter(Boolean).join("\n\n");
}

function printTriage(
  logger: Runtime["logger"],
  triage: TriageOutput,
  appliedLabels: string[],
  postedCommentUrl: string | undefined,
): void {
  logger.banner("Triage result", `${triage.category} · ${triage.difficulty}`);
  logger.field("fixable", triage.fixable ? "yes" : "no");
  logger.field("confidence", triage.confidence.toFixed(2));
  if (triage.summary) logger.field("summary", triage.summary);
  if (triage.missingInfo.length > 0) {
    logger.info("Missing information:");
    for (const item of triage.missingInfo) logger.detail(`- ${item}`);
  }
  if (triage.suggestedLabels.length > 0) {
    logger.field("suggested labels", triage.suggestedLabels.join(", "));
  }
  if (appliedLabels.length > 0) logger.field("applied labels", appliedLabels.join(", "));
  if (postedCommentUrl) logger.field("comment", postedCommentUrl);
  else if (triage.suggestedComment.trim()) {
    logger.info("Suggested comment (not posted):");
    logger.detail(truncate(triage.suggestedComment.trim(), 1_200));
  }
  if (triage.reasoning) logger.detail(triage.reasoning);
}

const TRIAGE_CATEGORIES = new Set(["bug", "docs", "performance", "test", "maintenance"]);

/** True when a triage verdict suggests code work is warranted. */
export function triageIsActionable(triage: TriageOutput): boolean {
  return triage.fixable && triage.confidence >= 0.4 && TRIAGE_CATEGORIES.has(triage.category);
}
