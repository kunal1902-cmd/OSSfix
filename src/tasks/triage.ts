import path from "node:path";
import { fetchIssueBundle } from "../github/issues.js";
import { buildIssueBrief, buildRepoContext, buildTriageUser, TRIAGE_SYSTEM } from "../llm/prompts.js";
import { triageSchema, type TriageOutput } from "../llm/schemas.js";
import { RunRecorder } from "../state/runs.js";
import { recordIssueAttempt } from "../state/store.js";
import type { Runtime } from "../runtime.js";
import { ensureDir, pathExists, removeDir } from "../util/fs.js";
import { extractKeywords, parseIssueRef, truncate } from "../util/text.js";
import { cloneRepository } from "../workspace/git.js";
import { buildRepoMap } from "../workspace/repoMap.js";
import { formatSearchResults, searchRepository } from "../workspace/search.js";

export interface TriageOptions {
  runtime: Runtime;
  ref: string;
  /** Clone the repository for deeper code understanding. */
  deep?: boolean;
  /** Post the suggested comment on the issue. */
  comment?: boolean;
  /** Apply the model's suggested labels. */
  applyLabels?: boolean;
  signal?: AbortSignal;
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

const TRIAGE_CATEGORIES = new Set(["bug", "docs", "performance", "test"]);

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
  let workspace: string | null = null;

  try {
    logger.info(`Triaging ${repoFullName}#${number}`);
    const bundle = await fetchIssueBundle({
      client: runtime.client,
      owner,
      repo,
      number,
      signal: options.signal,
      logger,
    });
    const { issue } = bundle;

    const readme = await runtime.client
      .getReadme(owner, repo, options.signal)
      .catch(() => null);
    const lightContext = [
      "## Repository",
      `${bundle.repo.full_name} — language: ${bundle.repo.language ?? "unknown"}, stars: ${bundle.repo.stargazers_count}, ` +
        `default branch: \`${bundle.repo.default_branch}\`, license: ${bundle.repo.license?.spdx_id ?? "unknown"}`,
      bundle.repo.description ? `Description: ${bundle.repo.description}` : "",
      readme ? `\n## README excerpt\n${truncate(readme, 6_000, "\n… [truncated]")}` : "",
    ]
      .filter(Boolean)
      .join("\n");

    let repoContext = lightContext;
    let searchResults: string | undefined;

    if (options.deep) {
      logger.step("cloning the repository for a deep review", 3);
      const dir = path.join(runtime.stateDir, "triage", recorder.id);
      await ensureDir(path.dirname(dir));
      if (await pathExists(dir)) await removeDir(dir);
      await cloneRepository({
        url: bundle.repo.clone_url || `https://github.com/${repoFullName}.git`,
        target: dir,
        depth: 1,
        branch: bundle.repo.default_branch,
        token: runtime.token,
        signal: options.signal,
        timeoutMs: 300_000,
      });
      workspace = dir;
      const map = await buildRepoMap(dir, { signal: options.signal });
      repoContext = buildRepoContext(map, { includeTree: true });
      const queries = extractKeywords(`${issue.title}\n${issue.body ?? ""}`, 6);
      if (queries.length > 0) {
        const groups = await searchRepository(dir, queries, { maxPerQuery: 5, signal: options.signal });
        searchResults = formatSearchResults(groups, 8_000);
      }
    }

    const issueBrief = buildIssueBrief({
      repo: bundle.repo,
      issue,
      comments: bundle.comments.slice(-5),
    });
    const llm = runtime.createLlm({ signal: options.signal });
    const response = await llm.completeJson(
      {
        system: TRIAGE_SYSTEM,
        messages: [{ role: "user", content: buildTriageUser({ issueBrief, repoContext, searchResults }) }],
        maxTokens: Math.min(2_048, runtime.config.llm.maxTokens),
        temperature: 0.1,
        signal: options.signal,
        task: "triage",
      },
      triageSchema,
      { attempts: 2 },
    );
    const triage = response.value;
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
  } finally {
    if (workspace) await removeDir(workspace).catch(() => undefined);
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

/** True when a triage verdict suggests code work is warranted. */
export function triageIsActionable(triage: TriageOutput): boolean {
  return triage.fixable && triage.confidence >= 0.4 && TRIAGE_CATEGORIES.has(triage.category);
}
