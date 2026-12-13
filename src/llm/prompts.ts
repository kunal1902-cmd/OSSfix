import type { GithubComment, GithubIssue, GithubRepository } from "../github/types.js";
import type { RepoMap } from "../workspace/repoMap.js";
import type { TestPlan } from "../workspace/detect.js";
import type { CommitStyle } from "../workspace/git.js";
import type { PatchOutput, PlannerOutput } from "./schemas.js";
import { truncate } from "../util/text.js";

export interface IssueBriefInput {
  repo: GithubRepository;
  issue: GithubIssue;
  comments: GithubComment[];
  testPlan?: TestPlan;
  commitStyle?: CommitStyle;
  /** Extra repository facts such as licenses or maintainer notes. */
  extra?: string;
}

function labelNames(issue: GithubIssue): string {
  return issue.labels
    .map((label) => (typeof label === "string" ? label : label.name))
    .filter(Boolean)
    .join(", ");
}

function isoDate(value: string | null | undefined): string {
  if (!value) return "unknown";
  return value.slice(0, 10);
}

function author(login: string | undefined | null): string {
  return login ? `@${login}` : "unknown";
}

/** Compact, factual issue + repo brief used by every fixer prompt. */
export function buildIssueBrief(input: IssueBriefInput): string {
  const { repo, issue, comments, testPlan, commitStyle } = input;
  const lines: string[] = [];
  lines.push("## Repository");
  lines.push(
    `${repo.full_name} — ⭐ ${repo.stargazers_count.toLocaleString("en-US")}, language: ${repo.language ?? "unknown"}, ` +
      `default branch: \`${repo.default_branch}\`, license: ${repo.license?.spdx_id ?? repo.license?.name ?? "unknown"}`,
  );
  lines.push(`URL: ${repo.html_url}`);
  if (repo.description) lines.push(`Description: ${repo.description}`);
  if (testPlan) {
    lines.push(
      `Verification: ${testPlan.command ?? "none detected"}${testPlan.evidence.length ? ` (${testPlan.evidence.join(", ")})` : ""}`,
    );
  }
  if (commitStyle && commitStyle.examples.length > 0) {
    lines.push(`Commit style: ${commitStyle.conventional ? "conventional commits" : "free-form"}`);
    lines.push(`Recent subjects: ${commitStyle.examples.slice(0, 5).map((s) => `\`${s}\``).join(" · ")}`);
  }
  if (input.extra) lines.push(input.extra);

  lines.push("");
  lines.push(`## Issue #${issue.number} — ${issue.title}`);
  lines.push(
    `Author: ${author(issue.user?.login)} | Labels: ${labelNames(issue) || "none"} | ` +
      `Created: ${isoDate(issue.created_at)} | Comments: ${issue.comments} | State: ${issue.state}`,
  );
  lines.push(`URL: ${issue.html_url}`);
  lines.push("");
  lines.push("### Description");
  lines.push(truncate(issue.body?.trim() || "(no description)", 9_000, "\n… [issue body truncated]"));

  if (comments.length > 0) {
    lines.push("");
    lines.push("### Recent discussion (oldest to newest)");
    for (const comment of comments) {
      const body = truncate(comment.body?.trim() || "(empty)", 2_200, "\n… [comment truncated]");
      lines.push(`--- ${author(comment.user?.login)} (${isoDate(comment.created_at)}):`);
      lines.push(body);
    }
  }
  return lines.join("\n");
}

/** Repository shape for the planner: tree, languages, guidelines. */
export function buildRepoContext(map: RepoMap, options: { includeTree?: boolean; includeGuidelines?: boolean } = {}): string {
  const parts: string[] = [];
  parts.push("## Repository structure");
  parts.push(
    `${map.totalFiles} tracked text files, ${(map.totalBytes / 1024 / 1024).toFixed(1)} MB. ` +
      `Languages: ${map.languages.map((l) => `${l.language} (${l.files})`).join(", ") || "none detected"}.`,
  );
  if (map.files.some((file) => file.includes("/"))) {
    const topDirs = [...new Set(map.files.map((file) => file.split("/")[0]).filter(Boolean))].slice(0, 20);
    parts.push(`Top-level entries: ${topDirs.join(", ")}`);
  }
  if (options.includeTree !== false) {
    parts.push("```");
    parts.push(map.tree);
    parts.push("```");
  }
  if (options.includeGuidelines !== false) {
    if (map.contributing) {
      parts.push("## CONTRIBUTING excerpt");
      parts.push(truncate(map.contributing, 5_000, "\n… [truncated]"));
    }
    if (map.prTemplate) {
      parts.push("## Pull request template");
      parts.push(truncate(map.prTemplate, 4_000, "\n… [truncated]"));
    }
  }
  return parts.join("\n");
}

export const PLANNER_SYSTEM = `You are a senior open-source maintainer acting as a triage engineer for an automated fixing bot.

Your job: decide whether an issue can be fixed safely and autonomously, and produce a concrete investigation plan. You will NOT write code in this step.

Quality bar:
- Be skeptical. Automated pull requests must be clearly correct and narrowly scoped, or they waste maintainers' time.
- Mark "out-of-scope" for feature requests, design decisions, broad refactors, API changes, or anything requiring maintainer judgement.
- Mark "needs-info" when the report lacks reproduction steps, expected behavior, version, or a stack trace needed to locate the bug.
- Mark "already-fixed" when the issue describes behavior that recent commits likely fixed, or it was reported against an old version with no recent activity.
- Mark "not-a-bug" for user error, misconfiguration, unsupported environments, or questions.
- Mark "fixable" only when the expected behavior is clear from the issue, the code is available, and a focused patch plus verification is realistic.
- Security vulnerabilities: mark "out-of-scope" (do not develop public exploit code).
- Never propose disabling, skipping, or deleting tests. Prefer a minimal change in the smallest number of files.

Investigate using the repository map and search results. Request only files that are genuinely needed (max 10). Search queries must be literal strings likely to appear in the code (function names, error messages, config keys), not prose.

Return one JSON object with exactly this shape:
{
  "feasibility": "fixable" | "needs-info" | "out-of-scope" | "already-fixed" | "not-a-bug",
  "reason": "one or two sentences explaining the decision",
  "summary": "what the issue is about",
  "rootCause": "most likely root cause, or empty if unknown",
  "approach": ["step-by-step change plan"],
  "filesToRead": ["repo/relative/path"],
  "searchQueries": ["literal text to grep"],
  "testPlan": "how to verify the fix with the repository's test command",
  "confidence": 0.0,
  "risks": ["what could go wrong"]
}`;

export function buildPlannerUser(input: {
  issueBrief: string;
  repoContext: string;
  searchResults: string;
  recentCommits: string;
  guidance?: string;
}): string {
  const parts = [
    input.issueBrief,
    "",
    input.repoContext,
  ];
  if (input.recentCommits) {
    parts.push("", "## Recent commit subjects", input.recentCommits);
  }
  if (input.searchResults.trim()) {
    parts.push("", "## Search results (literal matches from the repository)", input.searchResults);
  }
  if (input.guidance?.trim()) {
    parts.push("", "## Operator guidance (follow unless it conflicts with repository rules)", input.guidance.trim());
  }
  parts.push(
    "",
    "Decide feasibility and return the JSON plan. `filesToRead` must be paths that exist in the tree shown above.",
  );
  return parts.join("\n");
}

export const PATCH_SYSTEM = `You are a meticulous open-source contributor writing a production-quality patch.

Hard rules:
1. Fix the reported issue with the smallest correct change. Do not refactor unrelated code, reformat files, rename things, or "improve" neighbouring logic.
2. Match the repository's existing style, naming, error handling, imports, and test conventions.
3. Do not add dependencies. Do not modify lockfiles, CI workflows, secrets, generated files, or vendor directories.
4. Never delete, skip, weaken, or comment out tests or assertions. Add a focused test only when the repository has an obvious pattern for it and the change needs regression coverage.
5. Preserve public behavior unless the issue explicitly requires changing it. Handle errors the way the codebase already does.
6. Every "find" string must be an EXACT, contiguous excerpt of the provided file content — including indentation and blank lines — and must appear exactly once in the file. Include 2–5 lines of context so the match is unambiguous. "replace" is the full replacement for that excerpt (same surrounding structure).
7. If the file content was truncated, only edit the visible portion. If you cannot produce a reliable patch, return empty "edits" and explain in "notes"; do not guess.
8. Do not invent APIs, file paths, symbols, or line numbers. Use only what is shown.
9. Never include real credentials, tokens, private keys, or personal data in code or examples.
10. The patch will be applied verbatim and then tested. Prefer a change that is likely to compile and pass existing tests on the first try.

PR text:
- "prTitle": imperative, <= 72 chars, no issue number. If recent commits use conventional commits, follow that format (e.g. "fix(parser): handle empty input").
- "prBody": factual Markdown with a short summary, root cause, and what changed. Include a line "Fixes #<issue number>" exactly. Follow the repository PR template headings if one is provided. Do NOT claim tests were run — the tool appends an authoritative verification section.
- "commitMessage": one subject line (<= 72 chars) plus an optional short body explaining the root cause.

Return one JSON object:
{
  "edits": [{"path": "repo/relative/file", "find": "exact text", "replace": "replacement text", "replaceAll": false, "reason": "why"}],
  "newFiles": [{"path": "repo/relative/new-file", "content": "full file content", "reason": "why"}],
  "commitMessage": "fix(scope): subject",
  "prTitle": "subject",
  "prBody": "markdown",
  "testsAdded": false,
  "confidence": 0.0,
  "notes": "assumptions or limitations"
}`;

export function buildPatchUser(input: {
  issueBrief: string;
  plan: PlannerOutput;
  repoContext: string;
  files: string;
  searchResults: string;
  guidance?: string;
  attempt: number;
  previousFeedback?: string;
}): string {
  const parts: string[] = [
    input.issueBrief,
    "",
    "## Investigation plan",
    `Feasibility: ${input.plan.feasibility}`,
    `Summary: ${input.plan.summary}`,
    `Root cause hypothesis: ${input.plan.rootCause || "unknown"}`,
    "Approach:",
    ...input.plan.approach.map((step, index) => `${index + 1}. ${step}`),
    `Test plan: ${input.plan.testPlan || "use the repository test command"}`,
    "",
    input.repoContext,
  ];
  if (input.searchResults.trim()) {
    parts.push("", "## Search results", input.searchResults);
  }
  parts.push("", "## Full contents of files selected for editing", input.files);
  if (input.previousFeedback?.trim()) {
    parts.push("", "## Feedback from the previous attempt (fix these problems)", input.previousFeedback.trim());
  }
  if (input.guidance?.trim()) {
    parts.push("", "## Operator guidance", input.guidance.trim());
  }
  if (input.attempt > 1) {
    parts.push(
      "",
      `This is patch attempt ${input.attempt}. The previous patch did not verify. Re-read the provided files carefully and correct the root cause rather than weakening tests.`,
    );
  }
  parts.push("", "Return the JSON patch object. Remember: every find block must match exactly once.");
  return parts.join("\n");
}

export const REPAIR_SYSTEM = `You are debugging a failed patch in an open-source repository.

You receive: the issue, the original plan, the current diff, the relevant file contents, and the verification output.
Diagnose why verification failed and return a corrected patch.

Rules:
- Fix the actual failure. Common causes: syntax error, wrong import, incorrect API usage, missing edge case, test expectation mismatch, type error.
- Do NOT delete, skip, weaken, or rewrite tests to make them pass. If the test encodes the intended behavior, fix the implementation instead.
- Keep the patch minimal; do not rewrite unrelated code.
- Preserve the original fix's intent. If the original approach is fundamentally wrong, propose a corrected approach in "diagnosis" and adjust the patch.
- If the failure is environmental (missing system dependency, no network, unsupported platform, test suite requires Docker/DB), do NOT invent code changes: return empty edits/newFiles, set "environmental": true, and explain in "diagnosis"/"notes".
- Every find block must match the CURRENT file contents exactly once. File contents provided here reflect the current state after your previous patch.
- Never weaken security or add credentials.

Return one JSON object:
{
  "diagnosis": "why it failed",
  "environmental": false,
  "edits": [{"path": "...", "find": "...", "replace": "...", "replaceAll": false, "reason": "..."}],
  "newFiles": [],
  "commitMessage": "same or updated commit message",
  "prTitle": "same or updated title",
  "prBody": "same or updated body",
  "testsAdded": false,
  "confidence": 0.0,
  "notes": "anything the reviewer should know"
}`;

export function buildRepairUser(input: {
  issueBrief: string;
  plan: PlannerOutput;
  diff: string;
  files: string;
  verificationOutput: string;
  verificationCommand: string;
  attempt: number;
  maxAttempts: number;
}): string {
  return [
    input.issueBrief,
    "",
    "## Original plan",
    `Root cause: ${input.plan.rootCause || "unknown"}`,
    ...input.plan.approach.map((step, index) => `${index + 1}. ${step}`),
    "",
    "## Current diff",
    "```diff",
    truncate(input.diff, 30_000, "\n… [diff truncated]"),
    "```",
    "",
    "## Current file contents",
    input.files,
    "",
    "## Verification failure",
    `Command: ${input.verificationCommand}`,
    "```",
    truncate(input.verificationOutput, 14_000, "\n… [output truncated]"),
    "```",
    "",
    `This was attempt ${input.attempt} of ${input.maxAttempts}. Return a corrected JSON patch, or set environmental=true if the failure is not caused by the patch.`,
  ].join("\n");
}

export const TRIAGE_SYSTEM = `You are triaging open-source issues for maintainers.

Classify the issue and judge whether it is suitable for automated fixing. Be accurate and brief. Do not invent facts. Do not propose labels that the repository does not use unless they are standard.

Guidelines:
- category: bug, feature, docs, question, performance, security, refactor, test, or other.
- fixable: true only for a narrow, well-specified change with clear expected behavior.
- missingInfo: concrete questions whose answers would unblock the issue (reproduction, version, logs). Empty when the report is complete.
- duplicateOf: omit; duplicates are detected separately.
- suggestedComment: a short, polite comment for the issue thread. Write it as a maintainer would: specific, helpful, no filler, never mention AI or automation. If nothing useful should be posted, return an empty string.
- difficulty: small (one file, obvious), medium (few files or tests), large (cross-cutting/design).

Return one JSON object:
{
  "category": "bug",
  "difficulty": "small" | "medium" | "large",
  "fixable": true,
  "confidence": 0.0,
  "summary": "one sentence",
  "missingInfo": ["specific question"],
  "suggestedLabels": ["bug"],
  "suggestedComment": "markdown or empty",
  "reasoning": "why this classification"
}`;

export function buildTriageUser(input: {
  issueBrief: string;
  repoContext: string;
  searchResults?: string;
}): string {
  return [
    input.issueBrief,
    "",
    input.repoContext,
    ...(input.searchResults?.trim() ? ["", "## Possibly related code", input.searchResults] : []),
    "",
    "Return the triage JSON object.",
  ].join("\n");
}

export const REVIEW_SYSTEM = `You are reviewing a pull request in an open-source repository.

Focus on things that matter:
- correctness and edge cases
- security issues (injection, path traversal, secrets, unsafe deserialization)
- regressions and backward compatibility
- missing or inadequate tests
- performance problems with real impact
- error handling and resource leaks

Avoid: style nitpicks already covered by linters, speculation without evidence, and comments that only restate the diff. Cite path and line when possible. If the change looks correct, say so. Never approve a PR you cannot see enough of; use "comment" in that case.

Return one JSON object:
{
  "verdict": "approve" | "comment" | "request-changes",
  "summary": "2-4 sentences",
  "findings": [{"path": "file", "line": 42, "severity": "critical" | "major" | "minor" | "nit", "title": "short", "detail": "why it matters", "suggestion": "concrete fix"}],
  "testGaps": ["missing test scenario"],
  "positives": ["what is good"]
}`;

export function buildReviewUser(input: {
  repo: string;
  prTitle: string;
  prBody: string;
  changedFiles: string;
  issueBrief?: string;
}): string {
  const parts = [`## Pull request in ${input.repo}`, `Title: ${input.prTitle}`, "", "### Description", truncate(input.prBody || "(none)", 6_000)];
  if (input.issueBrief) parts.push("", "### Linked issue context", truncate(input.issueBrief, 6_000));
  parts.push("", "## Diff", input.changedFiles, "", "Return the review JSON object.");
  return parts.join("\n");
}

export const COMMIT_SYSTEM = `You write git commit messages for open-source repositories.
Given the issue and diff, write one commit message. Match the repository's observed style.
Return plain text: a subject line <= 72 characters, then a blank line, then 1-3 sentences explaining the root cause and fix. No markdown fences, no "Generated with" footers.`;

export function buildCommitUser(input: { issueTitle: string; diff: string; style?: CommitStyle }): string {
  return [
    `Issue: ${input.issueTitle}`,
    input.style?.conventional ? "Repository uses conventional commits." : "Repository uses free-form commit subjects.",
    input.style?.examples.length ? `Recent subjects: ${input.style.examples.slice(0, 5).join(" | ")}` : "",
    "",
    "Diff:",
    truncate(input.diff, 12_000, "\n… [truncated]"),
  ]
    .filter(Boolean)
    .join("\n");
}

/** Text used when asking the model to double-check a generated PR body. */
export function buildPrBodyPolishUser(input: { issueTitle: string; prTitle: string; prBody: string; template?: string }): string {
  return [
    "Rewrite the pull request description to be clear, factual and concise.",
    "Keep the issue reference line (Fixes #N). Do not claim tests were run. Do not add marketing language.",
    input.template ? `Follow this template's headings:\n${truncate(input.template, 4_000)}` : "",
    `Issue: ${input.issueTitle}`,
    `Title: ${input.prTitle}`,
    "Current body:",
    truncate(input.prBody, 6_000),
    "Return only the rewritten Markdown body.",
  ]
    .filter(Boolean)
    .join("\n");
}

/** Validate that a model-produced patch has enough signal to be worth applying. */
export function isSubstantivePatch(patch: PatchOutput): boolean {
  const edits = patch.edits.filter((edit) => edit.find !== edit.replace);
  return edits.length > 0 || patch.newFiles.length > 0;
}
