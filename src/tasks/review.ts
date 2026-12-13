import { REVIEW_SYSTEM, buildReviewUser, buildIssueBrief } from "../llm/prompts.js";
import { reviewSchema, type ReviewOutput } from "../llm/schemas.js";
import type { GithubPullRequestFile } from "../github/types.js";
import type { Runtime } from "../runtime.js";
import { RunRecorder } from "../state/runs.js";
import { parsePrRef, truncate } from "../util/text.js";

export interface ReviewOptions {
  runtime: Runtime;
  prRef: string;
  /** Post the review summary as a PR comment. */
  post?: boolean;
  signal?: AbortSignal;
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

/** Review an existing pull request: fetch its diff, reason about it, optionally comment. */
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
    const repository = await runtime.client.getRepository(owner, repo, options.signal);
    const files = await runtime.client.listPullRequestFiles(owner, repo, number, {
      maxPages: 3,
      signal: options.signal,
    });
    logger.step("collecting the diff", 3);
    const diffText = formatFiles(files, runtime.config.llm.maxContextChars);
    logger.detail(`${files.length} file(s), ${pr.additions ?? "?"} additions, ${pr.deletions ?? "?"} deletions`);

    let issueBrief: string | undefined;
    const issueNumber = linkedIssueNumber(pr.body);
    if (issueNumber) {
      try {
        const issue = await runtime.client.getIssue(owner, repo, issueNumber, options.signal);
        issueBrief = buildIssueBrief({
          repo: repository,
          issue,
          comments: [],
        });
      } catch (error) {
        logger.debug(`could not load linked issue #${issueNumber}: ${(error as Error).message}`);
      }
    }

    logger.step("reviewing the change", 3);
    const llm = runtime.createLlm({ signal: options.signal });
    const response = await llm.completeJson(
      {
        system: REVIEW_SYSTEM,
        messages: [
          {
            role: "user",
            content: buildReviewUser({
              repo: repoFullName,
              prTitle: pr.title,
              prBody: pr.body ?? "",
              changedFiles: diffText,
              issueBrief,
            }),
          },
        ],
        maxTokens: runtime.config.llm.maxTokens,
        temperature: 0.1,
        signal: options.signal,
        task: "review",
      },
      reviewSchema,
      { attempts: 2 },
    );
    const review = response.value;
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
    await recorder.save("diff.patch", diffText);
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
  lines.push("", "_Automated review by ossfix. Verify before acting on it._");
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
        truncate(finding.title || finding.detail, 60),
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
