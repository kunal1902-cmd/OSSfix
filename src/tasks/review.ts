import type { GithubPullRequestFile } from "../github/types.js";
import type { Runtime } from "../runtime.js";
import { RunRecorder } from "../state/runs.js";
import { scanForSecrets } from "../util/secrets.js";
import { parsePrRef, truncate } from "../util/text.js";

export interface ReviewOptions {
  runtime: Runtime;
  prRef: string;
  /** Post the review summary as a PR comment. */
  post?: boolean;
  signal?: AbortSignal;
}

export type ReviewSeverity = "critical" | "major" | "minor" | "nit";
export type ReviewVerdict = "approve" | "comment" | "request-changes";

export interface ReviewFinding {
  severity: ReviewSeverity;
  title: string;
  detail?: string;
  suggestion?: string;
  path?: string;
  line?: number;
}

export interface ReviewOutput {
  verdict: ReviewVerdict;
  summary: string;
  findings: ReviewFinding[];
  testGaps: string[];
  positives: string[];
}

export interface ReviewResult {
  repo: string;
  number: number;
  title: string;
  url: string;
  review: ReviewOutput;
  postedCommentUrl?: string;
  runId: string;
  runDir: string;
}

export interface ReviewInput {
  title: string;
  body: string;
  files: Array<Pick<GithubPullRequestFile, "filename" | "status" | "additions" | "deletions" | "patch">>;
}

const TEST_FILE = /(^|\/)(tests?|__tests__|spec|specs)\/|\.(test|spec)\.[a-z]+$|_test\.[a-z]+$|test_[^/]+\.py$/i;
const DOC_FILE = /\.(md|mdx|rst|txt|adoc)$|(^|\/)(docs?|documentation)\//i;
const SOURCE_FILE =
  /\.(ts|tsx|js|jsx|mjs|cjs|py|rb|go|rs|java|kt|cs|c|h|cc|cpp|hpp|php|swift|scala|sh|sql|vue|svelte|astro)$/i;

function addedLines(patch: string | undefined): string[] {
  if (!patch) return [];
  return patch
    .split("\n")
    .filter((line) => line.startsWith("+") && !line.startsWith("+++"))
    .map((line) => line.slice(1));
}

/** Review a PR from its diff and description alone, with fixed, explainable rules. */
export function reviewDiff(input: ReviewInput): ReviewOutput {
  const findings: ReviewFinding[] = [];
  const testGaps: string[] = [];
  const positives: string[] = [];

  const sourceFiles = input.files.filter((file) => SOURCE_FILE.test(file.filename) && !TEST_FILE.test(file.filename));
  const testFiles = input.files.filter((file) => TEST_FILE.test(file.filename));
  const totalChanges = input.files.reduce((sum, file) => sum + file.additions + file.deletions, 0);

  const added: Array<{ path: string; line: string }> = [];
  for (const file of input.files) {
    for (const line of addedLines(file.patch)) added.push({ path: file.filename, line });
  }
  const addedText = added.map((entry) => entry.line).join("\n");

  const secrets = scanForSecrets(addedText);
  if (secrets.length > 0) {
    findings.push({
      severity: "critical",
      title: `possible secret(s) added: ${secrets.map((finding) => finding.rule).join(", ")}`,
      detail: "The added lines match credential patterns. Nobody should merge this until the values are removed and rotated.",
      suggestion: "Drop the literal, load it from the environment, and rotate the exposed credential.",
    });
  }

  if (/^(<{7}|>{7})/m.test(addedText)) {
    findings.push({
      severity: "critical",
      title: "merge conflict markers in the diff",
      suggestion: "Resolve the conflict before review.",
    });
  }

  const focused = added.filter((entry) => /\.(only|skip)\(|@pytest\.mark\.(only|skip)\b|(?:describe|it|test)\.only\(/.test(entry.line));
  if (focused.length > 0) {
    findings.push({
      severity: "major",
      title: `focused or skipped test(s) added in ${focused.length} place(s)`,
      detail: focused.slice(0, 3).map((entry) => `${entry.path}: ${truncate(entry.line.trim(), 80)}`).join("\n"),
      suggestion: "Remove `.only`/`.skip` so the whole suite runs.",
    });
  }

  const debugLines = added.filter((entry) =>
    /\bconsole\.(log|debug|trace)\(|\bdebugger\b|\bbinding\.pry\b|\bdbg!\(|\bdd\(|\bvar_dump\(/.test(entry.line),
  );
  if (debugLines.length > 0) {
    findings.push({
      severity: "minor",
      title: `debug statement(s) left in ${debugLines.length} line(s)`,
      detail: debugLines.slice(0, 3).map((entry) => `${entry.path}: ${truncate(entry.line.trim(), 80)}`).join("\n"),
      suggestion: "Remove the debugging output or route it through the project logger.",
    });
  }

  const todos = added.filter((entry) => /\b(TODO|FIXME|XXX)\b/.test(entry.line));
  if (todos.length > 0) {
    findings.push({
      severity: "nit",
      title: `${todos.length} new TODO/FIXME comment(s)`,
      detail: todos.slice(0, 3).map((entry) => `${entry.path}: ${truncate(entry.line.trim(), 80)}`).join("\n"),
    });
  }

  if (!linkedIssueNumber(input.body)) {
    findings.push({
      severity: "minor",
      title: "the PR does not link an issue",
      suggestion: "Add `Fixes #<number>` so the issue closes on merge.",
    });
  }

  if (input.body.replace(/\s+/g, " ").trim().length < 30) {
    findings.push({
      severity: "minor",
      title: "the PR description is empty or very short",
      suggestion: "Describe what changed and how it was verified.",
    });
  }

  if (totalChanges > 800 || input.files.length > 30) {
    findings.push({
      severity: "major",
      title: `large change: ${input.files.length} file(s), ${totalChanges} added/removed lines`,
      suggestion: "Split the work into smaller PRs so it can be reviewed safely.",
    });
  }

  if (sourceFiles.length > 0 && testFiles.length === 0) {
    testGaps.push("source files changed but no test file was added or updated");
  }
  if (testFiles.length > 0) positives.push("tests were added or updated");
  if (totalChanges > 0 && totalChanges <= 300) positives.push(`diff stays reviewable (${totalChanges} line(s))`);
  if (linkedIssueNumber(input.body)) positives.push("the PR links its issue");
  if (secrets.length === 0 && debugLines.length === 0) positives.push("no credentials or debug statements in the added lines");
  if (input.files.every((file) => DOC_FILE.test(file.filename)) && input.files.length > 0) {
    positives.push("documentation-only change");
  }

  const critical = findings.filter((finding) => finding.severity === "critical");
  const verdict: ReviewVerdict = critical.length > 0 ? "request-changes" : "comment";
  const counts = `${findings.length} finding(s)${critical.length > 0 ? `, ${critical.length} critical` : ""}`;
  const summary =
    findings.length === 0
      ? "No rule-based problems found. This is not an approval — a maintainer still needs to read the change."
      : `${counts}. ${findings[0]!.title}.`;

  return {
    verdict,
    summary,
    findings: findings.sort((a, b) => severityRank(b.severity) - severityRank(a.severity)),
    testGaps,
    positives,
  };
}

function severityRank(severity: ReviewSeverity): number {
  return { critical: 3, major: 2, minor: 1, nit: 0 }[severity];
}

/**
 * Review an existing pull request: fetch its diff, apply the rule set, and
 * optionally post the result. No model is called.
 */
export async function reviewPullRequest(options: ReviewOptions): Promise<ReviewResult> {
  const { runtime } = options;
  const logger = runtime.logger.child("review");
  const { owner, repo, number } = parsePrRef(options.prRef);
  const repoFullName = `${owner}/${repo}`;
  const recorder = await RunRecorder.create(runtime.stateDir, {
    mode: "review",
    repo: repoFullName,
  });

  try {
    logger.info(`Reviewing ${repoFullName}#${number}`);
    const pr = await runtime.client.getPullRequest(owner, repo, number, options.signal);
    const files = await runtime.client.listPullRequestFiles(owner, repo, number, {
      maxPages: 3,
      signal: options.signal,
    });
    logger.step("collecting the diff", 3);
    logger.detail(`${files.length} file(s), ${pr.additions ?? "?"} additions, ${pr.deletions ?? "?"} deletions`);

    logger.step("checking the change", 3);
    const review = reviewDiff({
      title: pr.title,
      body: pr.body ?? "",
      files: files.map((file) => ({
        filename: file.filename,
        status: file.status,
        additions: file.additions,
        deletions: file.deletions,
        patch: file.patch,
      })),
    });
    await recorder.save("pr.json", {
      repo: repoFullName,
      number,
      title: pr.title,
      body: pr.body,
      url: pr.html_url,
      additions: pr.additions,
      deletions: pr.deletions,
      files: files.map((file) => ({ filename: file.filename, status: file.status, additions: file.additions, deletions: file.deletions })),
    });
    await recorder.save("diff.patch", formatFiles(files, 60_000));
    await recorder.save("review.json", review);

    let postedCommentUrl: string | undefined;
    if (options.post) {
      const body = renderReviewMarkdown(review, pr.title);
      const comment = await runtime.client.createPullRequestReviewComment(owner, repo, number, body, options.signal);
      postedCommentUrl = comment.html_url;
      await recorder.save("review-comment.md", body);
      logger.success(`Posted review comment ${postedCommentUrl}`);
    }

    await recorder.finish("passed", { notes: [review.summary] });
    printReview(logger, review, postedCommentUrl);
    return {
      repo: repoFullName,
      number,
      title: pr.title,
      url: pr.html_url,
      review,
      postedCommentUrl,
      runId: recorder.id,
      runDir: recorder.artifactDir,
    };
  } catch (error) {
    await recorder.fail((error as Error).message);
    throw error;
  }
}

function formatFiles(files: GithubPullRequestFile[], maxChars: number): string {
  const parts: string[] = [];
  let budget = maxChars;
  for (const file of files) {
    const header = `### ${file.filename} (${file.status}, +${file.additions}/-${file.deletions})`;
    const patch = file.patch ? truncate(file.patch, Math.min(12_000, Math.max(2_000, budget))) : "(no patch available)";
    const chunk = `${header}\n\`\`\`diff\n${patch}\n\`\`\``;
    if (budget - chunk.length < 2_000) break;
    parts.push(chunk);
    budget -= chunk.length;
  }
  if (parts.length < files.length) {
    parts.push(`(${files.length - parts.length} file(s) omitted for length)`);
  }
  return parts.join("\n\n");
}

/** Extract `Fixes #123` / `Closes #123` from a PR body. */
export function linkedIssueNumber(body: string | null | undefined): number | null {
  if (!body) return null;
  const match = /(?:fix(?:e[sd])?|close[sd]?|resolve[sd]?)\s*:?\s*#(\d+)/i.exec(body);
  if (!match?.[1]) return null;
  const number = Number(match[1]);
  return Number.isInteger(number) && number > 0 ? number : null;
}

const SEVERITY_LABEL: Record<string, string> = {
  critical: "Critical",
  major: "Major",
  minor: "Minor",
  nit: "Nit",
};

export function renderReviewMarkdown(review: ReviewOutput, prTitle: string): string {
  const verdict =
    review.verdict === "approve" ? "Approved" : review.verdict === "request-changes" ? "Changes requested" : "Comments";
  const lines: string[] = [`## Review: ${prTitle}`, "", `**Verdict:** ${verdict}`, "", review.summary.trim() || "No summary."];
  if (review.findings.length > 0) {
    lines.push("", "### Findings", "");
    for (const finding of review.findings) {
      const location = finding.path ? `\`${finding.path}${finding.line ? `:${finding.line}` : ""}\`` : "General";
      lines.push(`- **${SEVERITY_LABEL[finding.severity] ?? finding.severity}** ${location} — ${finding.title}`);
      if (finding.detail) lines.push(`  ${finding.detail}`);
      if (finding.suggestion) lines.push(`  _Suggestion:_ ${finding.suggestion}`);
    }
  }
  if (review.testGaps.length > 0) {
    lines.push("", "### Test gaps", "");
    for (const gap of review.testGaps) lines.push(`- ${gap}`);
  }
  if (review.positives.length > 0) {
    lines.push("", "### What looks good", "");
    for (const positive of review.positives) lines.push(`- ${positive}`);
  }
  lines.push("", "_Automated review by ossfix's rule set. Verify before acting on it._");
  return lines.join("\n");
}

function printReview(logger: Runtime["logger"], review: ReviewOutput, postedCommentUrl?: string): void {
  logger.banner("Pull request review", review.verdict);
  if (review.summary) logger.info(review.summary);
  if (review.findings.length > 0) {
    logger.table(
      ["severity", "location", "finding"],
      review.findings.map((finding) => [
        finding.severity,
        finding.path ? `${finding.path}${finding.line ? `:${finding.line}` : ""}` : "-",
        truncate(finding.title || finding.detail || "", 60),
      ]),
    );
  }
  if (review.testGaps.length > 0) {
    logger.info("Test gaps:");
    for (const gap of review.testGaps) logger.detail(`- ${gap}`);
  }
  if (postedCommentUrl) logger.field("comment", postedCommentUrl);
  else logger.detail("Use --post to publish this review as a PR comment.");
}
