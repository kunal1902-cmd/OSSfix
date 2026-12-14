import path from "node:path";
import type { Config } from "../config.js";
import { describeGithubError, type GithubClient } from "../github/client.js";
import { fetchIssueBundle, issueLabelNames, preflightIssue, type IssueBundle } from "../github/issues.js";
import { claimIssue, releaseClaim } from "../github/claims.js";
import { applyPrLabels, desiredPrLabels } from "../github/labels.js";
import type { GithubPullRequest } from "../github/types.js";
import type { LlmClient } from "../llm/client.js";
import {
  PATCH_SYSTEM,
  PLANNER_SYSTEM,
  REPAIR_SYSTEM,
  buildIssueBrief,
  buildPatchUser,
  buildPlannerUser,
  buildRepairUser,
  buildRepoContext,
  isSubstantivePatch,
} from "../llm/prompts.js";
import { patchSchema, plannerSchema, repairSchema, type PatchOutput, type PlannerOutput } from "../llm/schemas.js";
import { logger as defaultLogger, type Logger } from "../logger.js";
import { RunRecorder } from "../state/runs.js";
import { countPrsToday, deleteClaim, getIssueRecord, recordIssueAttempt, recordPullRequest, type ClaimRecord } from "../state/store.js";
import { UserError, errorMessage } from "../util/errors.js";
import { scanForSecrets } from "../util/secrets.js";
import { commitSubject, extractKeywords, formatDuration, parseIssueRef, truncate, truncateTail } from "../util/text.js";
import { buildRepoMap, formatFileBundle, importantFiles, isTextSourcePath, readFilesForPrompt } from "../workspace/repoMap.js";
import { detectTestPlan, type TestPlan } from "../workspace/detect.js";
import { applyPatchPlan, type ApplyResult } from "../workspace/patch.js";
import { searchRepository, formatSearchResults, type SearchGroup } from "../workspace/search.js";
import { runRecipes, type RecipeOutcome } from "../recipes/index.js";
import {
  commitAll,
  diffCheck,
  diffStat,
  diffText,
  inspectCommitStyle,
  pushBranch,
  type CommitStyle,
  type DiffStat,
} from "../workspace/git.js";
import { cleanupWorkspace, prepareWorkspace, resolvePushTarget, type Workspace } from "../workspace/manager.js";
import { verifyFix, type VerificationResult } from "../workspace/testRunner.js";
import type { IssueRef } from "../util/text.js";

export interface FixDependencies {
  client: GithubClient;
  llm: LlmClient;
  config: Config;
  cwd: string;
  stateDir: string;
  login: string;
  token: string;
  logger?: Logger;
}

export interface FixOptions {
  issueRef: string | IssueRef;
  publish?: boolean;
  draft?: boolean;
  force?: boolean;
  allowUnverified?: boolean;
  allowAssigned?: boolean;
  testCommand?: string;
  maxAttempts?: number;
  skipTests?: boolean;
  keepWorkspace?: boolean;
  /** Post a claim comment (and optionally assign) before starting. */
  claim?: boolean;
  claimHours?: number;
  /** Add a size label to the pull request. */
  labelSize?: boolean;
  /** Add labels from pr.labelTracks based on changed paths. */
  labelTrack?: boolean;
  /** Set to false to skip deterministic recipes. */
  recipes?: boolean;
  signal?: AbortSignal;
}

export interface FixResult {
  status: "published" | "dry-run" | "skipped" | "failed";
  runId: string;
  runDir: string;
  issue?: { repo: string; number: number; title: string; url: string };
  reason?: string;
  prUrl?: string;
  prNumber?: number;
  branch?: string;
  commit?: string;
  verification?: VerificationResult;
  diff?: DiffStat;
  /** Id of the deterministic recipe that produced the change, when one did. */
  recipe?: string;
  /** Comment posted when --claim was used. */
  claimUrl?: string;
}

interface Outcome {
  status: FixResult["status"];
  reason?: string;
  prUrl?: string;
  prNumber?: number;
}

/**
 * End-to-end fix for one issue: clone → plan → patch → verify → repair →
 * commit → publish (or dry-run). All state and artifacts are recorded.
 */
export async function fixIssue(deps: FixDependencies, options: FixOptions): Promise<FixResult> {
  const rootLogger = (deps.logger ?? defaultLogger).child("fix");
  const { client, llm, config, stateDir } = deps;
  const ref = typeof options.issueRef === "string" ? parseIssueRef(options.issueRef) : options.issueRef;
  const repoFullName = `${ref.owner}/${ref.repo}`;
  const maxAttempts = Math.max(1, options.maxAttempts ?? config.fix.maxAttempts);
  // Fixed steps + up to (maxAttempts - 1) repair rounds. A deterministic
  // recipe shortens the pipeline, so this is reassigned below.
  let totalSteps = 10 + Math.max(0, maxAttempts - 1);

  const recorder = await RunRecorder.create(stateDir, {
    mode: "fix",
    repo: repoFullName,
    issueNumber: ref.number,
    usageProvider: () => llm.getUsage(),
  });
  const runId = recorder.id;
  const runDir = recorder.artifactDir;
  rootLogger.info(`Run ${runId} — ${repoFullName}#${ref.number}`);
  rootLogger.detail(`artifacts: ${runDir}`);

  let workspace: Workspace | null = null;
  let bundle: IssueBundle | null = null;
  let verification: VerificationResult | undefined;
  let diff: DiffStat | undefined;
  let outcome: Outcome = { status: "failed" };
  let stateRecorded = false;
  let claim: ClaimRecord | null = null;

  const log = rootLogger.child("fix");
  const recordState = async (status: "attempted" | "fixed" | "pr-opened" | "failed" | "skipped", extra: {
    reason?: string;
    branch?: string;
    prUrl?: string;
    prNumber?: number;
  } = {}) => {
    if (stateRecorded || !bundle) return;
    stateRecorded = true;
    await recordIssueAttempt(stateDir, {
      repo: bundle.repo.full_name,
      number: bundle.issue.number,
      title: bundle.issue.title,
      url: bundle.issue.html_url,
      status,
      runId,
      ...extra,
    }).catch((error) => log.warn(`could not record state: ${errorMessage(error)}`));
  };

  try {
    // ── 1. context & gates ────────────────────────────────────────────────
    log.step("loading issue and repository context", totalSteps);
    bundle = await fetchIssueBundle({
      client,
      owner: ref.owner,
      repo: ref.repo,
      number: ref.number,
      commentLimit: 8,
      signal: options.signal,
      logger: log,
    });
    const { repo, issue } = bundle;
    const issueInfo = { repo: repo.full_name, number: issue.number, title: issue.title, url: issue.html_url };
    recorder.update({
      repo: repo.full_name,
      issue: issueInfo,
      model: llm.config.model,
      provider: llm.config.provider,
    });
    await recorder.save("issue.json", {
      repo: {
        fullName: repo.full_name,
        stars: repo.stargazers_count,
        language: repo.language,
        defaultBranch: repo.default_branch,
        license: repo.license?.spdx_id,
        archived: repo.archived,
        sizeKb: repo.size,
      },
      issue: {
        number: issue.number,
        title: issue.title,
        body: issue.body,
        url: issue.html_url,
        labels: issue.labels,
        assignees: issue.assignees,
        state: issue.state,
        createdAt: issue.created_at,
        updatedAt: issue.updated_at,
      },
      comments: bundle.comments,
      linkedPullRequests: bundle.linkedPullRequests.map((pr) => ({ number: pr.number, state: pr.state, url: pr.html_url })),
    });

    const preflight = preflightIssue({
      config,
      repo,
      issue,
      linkedPullRequests: bundle.linkedPullRequests,
      force: options.force,
      allowAssigned: options.allowAssigned,
    });
    if (!preflight.ok) {
      log.warn(`Skipping: ${preflight.reason}`);
      if (preflight.detail) log.detail(preflight.detail);
      outcome = { status: "skipped", reason: preflight.reason };
      await recordState("skipped", { reason: preflight.reason });
      await recorder.finish("skipped", { notes: [preflight.reason ?? "skipped"] });
      return { status: "skipped", runId, runDir, issue: issueInfo, reason: preflight.reason };
    }

    const prior = await getIssueRecord(stateDir, repo.full_name, issue.number);
    if (prior?.status === "pr-opened" && prior.prUrl && !options.force) {
      const reason = `already fixed by ossfix: ${prior.prUrl}`;
      log.info(reason);
      outcome = { status: "skipped", reason };
      await recorder.finish("skipped", { notes: [reason] });
      return { status: "skipped", runId, runDir, issue: issueInfo, reason };
    }
    if (prior?.status === "failed" && prior.attempts >= config.limits.maxAttemptsPerIssue && !options.force) {
      const reason = `issue has failed ${prior.attempts} time(s); skipping (use --force to retry)`;
      log.warn(reason);
      outcome = { status: "skipped", reason };
      await recorder.finish("skipped", { notes: [reason] });
      return { status: "skipped", runId, runDir, issue: issueInfo, reason };
    }
    if (repo.size / 1024 > config.fix.maxRepoSizeMb) {
      const reason = `repository is too large (${Math.round(repo.size / 1024)} MB > ${config.fix.maxRepoSizeMb} MB)`;
      log.warn(reason);
      outcome = { status: "skipped", reason };
      await recordState("skipped", { reason });
      await recorder.finish("skipped", { notes: [reason] });
      return { status: "skipped", runId, runDir, issue: issueInfo, reason };
    }

    if (options.claim ?? config.claim.enabled) {
      try {
        claim = await claimIssue({
          client,
          stateDir,
          repo: repo.full_name,
          number: issue.number,
          login: deps.login,
          hours: options.claimHours ?? config.claim.hours,
          assign: config.claim.assign,
          signal: options.signal,
          logger: log,
        });
        recorder.update({ notes: [`claimed until ${claim.expiresAt}`] });
      } catch (error) {
        log.warn(`could not claim the issue: ${describeGithubError(error)}`);
      }
    }

    if (options.publish) {
      await assertPublishBudget({ client, config, login: deps.login, stateDir, logger: log });
    }

    // ── 2. workspace ──────────────────────────────────────────────────────
    log.step("preparing an isolated workspace", totalSteps);
    workspace = await prepareWorkspace({
      cwd: deps.cwd,
      config,
      repo,
      login: deps.login,
      issueNumber: issue.number,
      issueTitle: issue.title,
      runId,
      token: deps.token,
      signal: options.signal,
      logger: log,
    });
    recorder.update({ branch: workspace.branch });

    const map = await buildRepoMap(workspace.root, { signal: options.signal });
    const testPlan = await detectTestPlan({
      root: workspace.root,
      files: map.files,
      commandOverride: options.testCommand ?? config.test.command,
      signal: options.signal,
    });
    const commitStyle = await inspectCommitStyle(workspace.root, options.signal);
    log.detail(`${map.totalFiles} files · ${testPlan.command ?? "no test command"} · branch ${workspace.branch}`);
    await recorder.save("repository.json", {
      files: map.totalFiles,
      languages: map.languages,
      testPlan,
      branch: workspace.branch,
      baseBranch: workspace.baseBranch,
      baseSha: workspace.baseSha,
    });

    if (options.skipTests) {
      log.warn("verification disabled by flag");
    }

    // ── 3. deterministic recipes, then investigation ──────────────────────
    let plan: PlannerOutput;
    let finalPatch: PatchOutput;
    let applied: ApplyResult;
    let issueBrief = "";
    let compactRepoContext = "";
    let searchText = "";
    let promptFiles: Awaited<ReturnType<typeof readFilesForPrompt>> | null = null;
    const fileBudget = Math.max(20_000, Math.floor(config.llm.maxContextChars * 0.5));
    const issueText = `${issue.title}\n${issue.body ?? ""}`;

    // Recipes are free, deterministic edits. They run before the model and
    // only when the issue describes a lookup-style change.
    let recipeOutcome: RecipeOutcome | null = null;
    if (options.recipes !== false && config.recipes.enabled) {
      recipeOutcome = await runRecipes(
        {
          root: workspace.root,
          issue: { title: issue.title, body: issue.body ?? "", labels: issueLabelNames(issue) },
          files: map.files,
          maxFiles: Math.min(config.recipes.maxFiles, config.fix.maxFilesChanged),
          denyPaths: config.fix.denyPaths,
          license: config.recipes.license,
          signal: options.signal,
          logger: log,
        },
        { only: config.recipes.only, skip: config.recipes.skip },
      );
    }

    // Numbering stays honest when the recipe path skips four stages.
    const stepAt = (index: number, message: string) =>
      recipeOutcome ? log.stepAt(index, message, totalSteps) : log.step(message, totalSteps);

    if (recipeOutcome) {
      totalSteps = 7;
      log.stepAt(3, "applying a deterministic recipe", totalSteps);
      log.detail(`${recipeOutcome.id}: ${recipeOutcome.details[0] ?? recipeOutcome.title}`);
      await recorder.save("recipe.json", recipeOutcome);
      plan = {
        feasibility: "fixable",
        reason: recipeOutcome.reason,
        summary: `${recipeOutcome.title}: ${recipeOutcome.reason}`,
        rootCause: "",
        approach: recipeOutcome.plan,
        filesToRead: [],
        searchQueries: [],
        testPlan: testPlan.command ?? "",
        confidence: 1,
        risks: [],
      };
      finalPatch = {
        edits: [],
        newFiles: [],
        commitMessage: recipeOutcome.commitMessage,
        prTitle: recipeOutcome.prTitle,
        prBody: recipeOutcome.prBody,
        testsAdded: false,
        confidence: 1,
        notes: `deterministic recipe ${recipeOutcome.id}`,
      };
      applied = {
        files: [],
        changedPaths: recipeOutcome.changedPaths,
        totalReplacements: 0,
        warnings: [],
      };
      await recorder.save("applied.json", applied);
      log.detail(`${applied.changedPaths.length} file(s) changed without a model call`);
    } else {
      log.step("searching the codebase", totalSteps);
      const initialQueries = [
        ...quotedIdentifiers(issueText),
        ...extractKeywords(issueText, 10),
      ].slice(0, 10);
      const initialSearch = await searchRepository(workspace.root, initialQueries, {
        maxPerQuery: 8,
        signal: options.signal,
      });
      const searchGroups = new Map<string, SearchGroup>(initialSearch.map((group) => [group.query, group]));
      log.detail(`searched ${initialQueries.length} term(s); ${countHits(initialSearch)} match(es)`);

      log.step("planning the fix", totalSteps);
      issueBrief = buildIssueBrief({
        repo,
        issue,
        comments: bundle.comments,
        testPlan,
        commitStyle,
      });
      const repoContext = buildRepoContext(map);
      compactRepoContext = buildRepoContext(map, { includeTree: false });
      const plannerPrompt = buildPlannerUser({
        issueBrief,
        repoContext,
        searchResults: formatSearchResults([...searchGroups.values()], 12_000),
        recentCommits: commitStyle.examples.map((subject) => `- ${subject}`).join("\n"),
        guidance: config.guidance,
      });
      await recorder.save("plan-prompt.txt", plannerPrompt);
      const planResponse = await llm.completeJson(
        {
          system: PLANNER_SYSTEM,
          messages: [{ role: "user", content: plannerPrompt }],
          maxTokens: Math.min(4_096, config.llm.maxTokens),
          temperature: Math.min(0.2, config.llm.temperature),
          signal: options.signal,
          task: "plan",
        },
        plannerSchema,
        { attempts: 2 },
      );
      plan = planResponse.value;
      await recorder.save("plan.json", plan);
      log.detail(`plan: ${plan.feasibility} (confidence ${plan.confidence.toFixed(2)})`);

      if (plan.feasibility !== "fixable") {
        const reason = `planner marked the issue ${plan.feasibility}: ${plan.reason || plan.summary}`;
        log.warn(reason);
        outcome = { status: "skipped", reason };
        await recordState("skipped", { reason });
        await recorder.finish("skipped", { notes: [reason] });
        return { status: "skipped", runId, runDir, issue: issueInfo, reason };
      }
      if (plan.confidence < config.fix.minConfidence && !options.force) {
        const reason = `planner confidence ${plan.confidence.toFixed(2)} is below the threshold ${config.fix.minConfidence}`;
        log.warn(reason);
        outcome = { status: "skipped", reason };
        await recordState("skipped", { reason });
        await recorder.finish("skipped", { notes: [reason] });
        return { status: "skipped", runId, runDir, issue: issueInfo, reason };
      }

      // Follow-up searches suggested by the planner.
      const newQueries = plan.searchQueries.filter((query) => !searchGroups.has(query)).slice(0, 6);
      if (newQueries.length > 0) {
        const extra = await searchRepository(workspace.root, newQueries, {
          maxPerQuery: 8,
          signal: options.signal,
        });
        for (const group of extra) searchGroups.set(group.query, group);
      }

      // ── 4. select files and generate the patch ─────────────────────────────
      log.step("reading relevant files", totalSteps);
      const selectedFiles = selectFiles({
        map,
        plan,
        searchGroups: [...searchGroups.values()],
        maxFiles: config.llm.maxFilesToRead,
      });
      const fileBundle = await readFilesForPrompt(workspace.root, selectedFiles, {
        maxFileChars: config.llm.maxFileChars,
        maxTotalChars: fileBudget,
        signal: options.signal,
      });
      promptFiles = fileBundle;
      if (fileBundle.files.length === 0) {
        throw new UserError("Could not read any relevant repository files for this issue", {
          hint: "The planner may have chosen invalid paths. Try a different model or issue.",
        });
      }
      log.detail(`read ${fileBundle.files.length} file(s), ${fileBundle.skipped.length} skipped by budget`);
      await recorder.save("selected-files.json", {
        requested: selectedFiles,
        read: fileBundle.files.map((file) => file.path),
        skipped: fileBundle.skipped,
        planFiles: plan.filesToRead,
      });

      searchText = formatSearchResults([...searchGroups.values()], 12_000);
      const patchPrompt = buildPatchUser({
        issueBrief,
        plan,
        repoContext: compactRepoContext,
        files: formatFileBundle(fileBundle.files, Math.floor(config.llm.maxContextChars * 0.55)),
        searchResults: searchText,
        guidance: config.guidance,
        attempt: 1,
      });
      await recorder.save("patch-prompt.txt", patchPrompt);

      const patch = await generatePatch(llm, {
        system: PATCH_SYSTEM,
        prompt: patchPrompt,
        signal: options.signal,
        task: "patch",
        maxTokens: config.llm.maxTokens,
      });
      await recorder.save("patch.json", patch);
      if (patch.confidence < 0.15 && !options.force) {
        throw new UserError(`Model patch confidence is very low (${patch.confidence.toFixed(2)}); refusing to apply`);
      }

      log.step("applying the patch", totalSteps);
      finalPatch = patch;
      for (let applyAttempt = 1; ; applyAttempt++) {
        try {
          applied = await applyPatchPlan(
            { edits: finalPatch.edits, newFiles: finalPatch.newFiles },
            {
              root: workspace.root,
              denyPaths: config.fix.denyPaths,
              allowPaths: config.fix.allowPaths,
              maxFilesChanged: config.fix.maxFilesChanged,
              maxNewFiles: config.fix.maxNewFiles,
              signal: options.signal,
            },
          );
          break;
        } catch (error) {
          const recoverable =
            applyAttempt < 2 && error instanceof UserError && /^Patch rejected:/m.test(error.message);
          if (!recoverable) throw error;
          await recorder.save(`patch-apply-error-${applyAttempt}.txt`, errorMessage(error));
          log.warn(`patch could not be applied; asking the model for a corrected patch`);
          const correctedPrompt = buildPatchUser({
            issueBrief,
            plan,
            repoContext: compactRepoContext,
            files: formatFileBundle(fileBundle.files, Math.floor(config.llm.maxContextChars * 0.55)),
            searchResults: searchText,
            guidance: config.guidance,
            attempt: 2,
            previousFeedback:
              `${errorMessage(error)}\n\nRe-read the file contents above. Every "find" block must be an exact, contiguous excerpt that occurs exactly once.`,
          });
          await recorder.save("patch-prompt-corrected.txt", correctedPrompt);
          finalPatch = await generatePatch(llm, {
            system: PATCH_SYSTEM,
            prompt: correctedPrompt,
            signal: options.signal,
            task: "patch-correction",
            maxTokens: config.llm.maxTokens,
          });
          await recorder.save("patch-corrected.json", finalPatch);
        }
      }
      log.detail(`${applied.changedPaths.length} file(s), ${applied.totalReplacements} replacement(s)`);
      await recorder.save("applied.json", applied);
      for (const warning of applied.warnings) log.warn(warning);
    }

    // ── 5. verify, repair, verify ─────────────────────────────────────────
    stepAt(4, "verifying the change");
    verification = await runVerification({
      deps,
      workspace,
      testPlan,
      skip: options.skipTests,
      signal: options.signal,
      logger: log,
    });
    logVerification(log, verification);
    await saveVerification(recorder, verification);

    let attempt = 1;
    while (verification.status === "failed" && attempt < maxAttempts && !recipeOutcome) {
      attempt++;
      log.step(`repairing after failed verification (attempt ${attempt}/${maxAttempts})`, totalSteps);
      const currentDiff = await diffText(workspace.root, workspace.baseSha, options.signal);
      const stat = await diffStat(workspace.root, workspace.baseSha, options.signal);
      const repairFiles = uniquePaths([...stat.files, ...(promptFiles?.files ?? []).map((file) => file.path)]).slice(
        0,
        config.llm.maxFilesToRead,
      );
      const current = await readFilesForPrompt(workspace.root, repairFiles, {
        maxFileChars: config.llm.maxFileChars,
        maxTotalChars: fileBudget,
        signal: options.signal,
      });
      const repairPrompt = buildRepairUser({
        issueBrief,
        plan,
        diff: currentDiff,
        files: formatFileBundle(current.files, Math.floor(config.llm.maxContextChars * 0.5)),
        verificationOutput: [verification.output, verification.installOutput].filter(Boolean).join("\n"),
        verificationCommand: verification.command ?? testPlan.command ?? "(unknown)",
        attempt,
        maxAttempts,
      });
      await recorder.save(`repair-${attempt}-prompt.txt`, repairPrompt);
      const repair = await llm.completeJson(
        {
          system: REPAIR_SYSTEM,
          messages: [{ role: "user", content: repairPrompt }],
          maxTokens: config.llm.maxTokens,
          signal: options.signal,
          task: `repair-${attempt}`,
        },
        repairSchema,
        {
          attempts: 2,
          validate: (value) =>
            value.environmental || isSubstantivePatch(value) ? null : "no edits were proposed and environmental is false",
        },
      );
      await recorder.save(`repair-${attempt}.json`, repair.value);
      if (repair.value.environmental) {
        log.warn(`Model reports an environmental failure: ${repair.value.diagnosis || "unknown"}`);
        await recorder.save("environmental.txt", repair.value.diagnosis);
        break;
      }
      if (!isSubstantivePatch(repair.value)) {
        log.warn("Repair produced no further changes");
        break;
      }
      log.detail(`repair diagnosis: ${truncate(repair.value.diagnosis || "not provided", 300)}`);
      await applyPatchPlan(
        { edits: repair.value.edits, newFiles: repair.value.newFiles },
        {
          root: workspace.root,
          denyPaths: config.fix.denyPaths,
          allowPaths: config.fix.allowPaths,
          maxFilesChanged: config.fix.maxFilesChanged,
          maxNewFiles: config.fix.maxNewFiles,
          signal: options.signal,
        },
      );
      verification = await runVerification({
        deps,
        workspace,
        testPlan,
        skip: options.skipTests,
        signal: options.signal,
        logger: log,
      });
      logVerification(log, verification);
      await saveVerification(recorder, verification);
    }

    // ── 6. diff sanity ────────────────────────────────────────────────────
    stepAt(5, "checking the final diff");
    diff = await diffStat(workspace.root, workspace.baseSha, options.signal);
    if (diff.filesChanged === 0) {
      throw new UserError("The patch produced no file changes");
    }
    if (diff.filesChanged > config.fix.maxFilesChanged) {
      throw new UserError(`Patch changes ${diff.filesChanged} files (limit ${config.fix.maxFilesChanged})`);
    }
    if (diff.diffLines > config.fix.maxDiffLines * 3) {
      throw new UserError(
        `Patch is too large (${diff.diffLines} diff lines; limit about ${config.fix.maxDiffLines})`,
        { hint: "Pick a smaller issue or raise fix.maxDiffLines." },
      );
    }
    const finalDiff = await diffText(workspace.root, workspace.baseSha, options.signal);
    const added = addedLines(finalDiff);
    const secretFindings = scanForSecrets(added);
    if (secretFindings.length > 0) {
      throw new UserError(
        `Patch appears to add credentials: ${secretFindings.map((finding) => finding.rule).join(", ")}`,
        { hint: "The patch was not applied to a PR. Review the run artifacts." },
      );
    }
    const check = await diffCheck(workspace.root, options.signal);
    if (!check.ok && /conflict marker/i.test(check.output)) {
      throw new UserError("Patch left conflict markers in the working tree");
    }
    if (!check.ok) log.warn(`git diff --check: ${truncate(check.output, 400)}`);
    await recorder.save("diff.patch", finalDiff);
    log.detail(`${diff.filesChanged} file(s), +${diff.additions}/-${diff.deletions}`);

    const verificationOk = verification.status === "passed";
    if (options.publish && !verificationOk && !options.allowUnverified && !config.test.allowUnverifiedPublish) {
      const why =
        verification.status === "failed"
          ? `verification failed (${verification.reason ?? verification.command})`
          : `verification was not run (${verification.reason ?? "no test command"})`;
      await recordState("failed", { reason: why, branch: workspace.branch });
      outcome = { status: "failed", reason: why };
      await recorder.finish("failed", {
        verification: verificationSummary(verification),
        notes: ["refusing to publish unverified changes"],
      });
      throw new UserError(`Refusing to open a PR: ${why}`, {
        hint: "Fix the tests, pass --allow-unverified (risky), or use --no-push for a dry run.",
      });
    }

    // ── 7. commit ─────────────────────────────────────────────────────────
    stepAt(6, "committing the change");
    const identity = resolveIdentity(deps);
    const signoff = shouldSignoff(config, map.contributing);
    const message = normaliseCommitMessage(finalPatch.commitMessage, issue.title, commitStyle);
    const commit = await commitAll(
      workspace.root,
      message,
      { name: identity.name, email: identity.email, signoff },
      options.signal,
    );
    if (!commit.committed) {
      throw new UserError("Nothing to commit after applying the patch");
    }
    recorder.update({ commit: commit.shortSha });
    log.detail(`${commit.shortSha} ${commit.subject}`);

    // ── 8. publish or dry-run ─────────────────────────────────────────────
    const prTitle = normalisePrTitle(finalPatch.prTitle, issue.title);
    const prBody = buildPrBody({
      modelBody: finalPatch.prBody,
      issueTitle: issue.title,
      issueNumber: issue.number,
      plan,
      verification,
      config,
      login: deps.login,
      repoFullName: repo.full_name,
    });

    if (!options.publish) {
      stepAt(7, "dry run complete");
      outcome = { status: "dry-run" };
      await recordState("fixed", { branch: workspace.branch });
      await recorder.finish("dry-run", {
        verification: verificationSummary(verification),
        notes: ["no push requested"],
      });
      log.success(
        `Fix ready: ${diff.filesChanged} file(s), +${diff.additions}/-${diff.deletions}. Nothing was pushed.`,
      );
      log.detail(`verification: ${verification.status}`);
      log.detail(`review: ${path.join(runDir, "diff.patch")}`);
      log.detail("publish with --push (and --no-draft if you do not want a draft PR)");
      return {
        status: "dry-run",
        runId,
        runDir,
        issue: issueInfo,
        branch: workspace.branch,
        commit: commit.shortSha,
        verification,
        diff,
        recipe: recipeOutcome?.id,
        claimUrl: claim?.commentUrl,
      };
    }

    stepAt(7, "publishing the pull request");
    await assertPublishBudget({ client, config, login: deps.login, stateDir, logger: log });
    const target = await resolvePushTarget({
      client,
      config,
      repo,
      login: deps.login,
      signal: options.signal,
      logger: log,
    });

    const headFilter = `${target.owner}:${workspace.branch}`;
    const existing = await findExistingPullRequest(client, repo.full_name, headFilter, options.signal);
    if (existing && !config.pr.updateExisting) {
      const reason = `a pull request already exists for ${headFilter}: ${existing.html_url}`;
      log.warn(reason);
      await recordState("pr-opened", { prUrl: existing.html_url, prNumber: existing.number, branch: workspace.branch });
      outcome = { status: "skipped", reason, prUrl: existing.html_url, prNumber: existing.number };
      await recorder.finish("skipped", { prUrl: existing.html_url, notes: [reason] });
      return {
        status: "skipped",
        runId,
        runDir,
        issue: issueInfo,
        reason,
        prUrl: existing.html_url,
        prNumber: existing.number,
        branch: workspace.branch,
        commit: commit.shortSha,
        verification,
        diff,
      };
    }

    await pushWithFallback(workspace, target.url, deps.token, config.fix.branchPrefix, Boolean(existing), options.signal, log);
    recorder.update({ prUrl: existing?.html_url });

    let pr: GithubPullRequest;
    if (existing) {
      log.info(`Updating existing pull request ${existing.html_url}`);
      try {
        pr = await client.updatePullRequest(
          repo.full_name.split("/")[0]!,
          repo.name,
          existing.number,
          { title: prTitle, body: prBody },
          options.signal,
        );
      } catch (error) {
        log.warn(`could not update PR description: ${errorMessage(error)}`);
        pr = existing;
      }
    } else {
      pr = await client.createPullRequest(
        repo.full_name.split("/")[0]!,
        repo.name,
        {
          title: prTitle,
          head: target.isFork ? `${target.owner}:${workspace.branch}` : workspace.branch,
          base: workspace.baseBranch,
          body: prBody,
          draft: options.draft ?? config.pr.draft,
          maintainer_can_modify: true,
        },
        options.signal,
      );
      log.success(`Opened pull request ${pr.html_url}`);
    }
    await recorder.save("pr.json", {
      number: pr.number,
      url: pr.html_url,
      title: prTitle,
      body: prBody,
      draft: pr.draft,
      head: target.isFork ? `${target.owner}:${workspace.branch}` : workspace.branch,
      base: workspace.baseBranch,
    });

    if (!existing) {
      const labels = desiredPrLabels({
        config,
        changedPaths: diff.files,
        additions: diff.additions,
        deletions: diff.deletions,
        size: Boolean(options.labelSize || config.pr.labelSize),
        tracks: Boolean(options.labelTrack || config.pr.labelTracks.length > 0),
      });
      if (labels.length > 0) {
        const labelled = await applyPrLabels({
          client,
          owner: repo.full_name.split("/")[0]!,
          repo: repo.name,
          number: pr.number,
          labels,
          signal: options.signal,
          logger: log,
        });
        if (labelled.applied.length > 0) log.detail(`labels: ${labelled.applied.join(", ")}`);
      }
    }

    await recordPullRequest(stateDir, {
      repo: repo.full_name,
      number: pr.number,
      url: pr.html_url,
      issueNumber: issue.number,
      issueUrl: issue.html_url,
      runId,
      draft: Boolean(pr.draft),
      title: prTitle,
    });
    stateRecorded = true; // suppress the generic recordState below
    await recordIssueAttempt(stateDir, {
      repo: repo.full_name,
      number: issue.number,
      title: issue.title,
      url: issue.html_url,
      status: "pr-opened",
      runId,
      branch: workspace.branch,
      prUrl: pr.html_url,
      prNumber: pr.number,
    });
    stateRecorded = true;
    outcome = { status: "published", prUrl: pr.html_url, prNumber: pr.number };
    await recorder.finish("published", {
      prUrl: pr.html_url,
      prNumber: pr.number,
      draft: Boolean(pr.draft),
      verification: verificationSummary(verification),
      usage: llm.getUsage(),
    });
    return {
      status: "published",
      runId,
      runDir,
      issue: issueInfo,
      prUrl: pr.html_url,
      prNumber: pr.number,
      branch: workspace.branch,
      commit: commit.shortSha,
      verification,
      diff,
      recipe: recipeOutcome?.id,
      claimUrl: claim?.commentUrl,
    };
  } catch (error) {
    outcome = { status: "failed", reason: errorMessage(error) };
    await recorder.save("error.txt", error instanceof Error ? (error.stack ?? error.message) : String(error));
    if (bundle) {
      await recordState("failed", {
        reason: errorMessage(error),
        branch: workspace?.branch,
      });
    }
    await recorder.fail(errorMessage(error));
    throw error;
  } finally {
    if (claim) {
      if (outcome.status === "published" || outcome.prUrl) {
        // A pull request fulfils the claim: drop the bookkeeping entry.
        await deleteClaim(stateDir, claim.repo, claim.number).catch(() => undefined);
      } else {
        await releaseClaim({
          client,
          stateDir,
          claim,
          reason: outcome.reason ? truncate(outcome.reason, 200) : `the run ended as ${outcome.status}`,
          logger: log,
        }).catch((error) => log.warn(`could not release the claim: ${errorMessage(error)}`));
      }
    }
    if (workspace) {
      const keep =
        options.keepWorkspace ||
        config.workspace.keep ||
        (outcome.status === "failed" && config.test.keepWorkspaceOnFailure);
      await cleanupWorkspace(workspace.root, keep, log);
    }
  }
}

function countHits(groups: SearchGroup[]): number {
  return groups.reduce((sum, group) => sum + group.hits.length, 0);
}

function quotedIdentifiers(text: string): string[] {
  const values: string[] = [];
  for (const match of text.matchAll(/`([^`\n]{3,80})`/g)) {
    const value = match[1]?.trim();
    if (value && !value.includes(" ")) values.push(value);
  }
  for (const match of text.matchAll(/(?:Error|Exception|TypeError|ValueError|ReferenceError)[:\s]+([A-Za-z0-9_.]+)/g)) {
    if (match[1]) values.push(match[1]);
  }
  return [...new Set(values)].slice(0, 5);
}

function selectFiles(input: {
  map: Awaited<ReturnType<typeof buildRepoMap>>;
  plan: PlannerOutput;
  searchGroups: SearchGroup[];
  maxFiles: number;
}): string[] {
  const existing = new Set(input.map.files);
  const lower = new Map(input.map.files.map((file) => [file.toLowerCase(), file]));
  const chosen: string[] = [];
  const add = (file: string | undefined) => {
    if (!file || chosen.length >= input.maxFiles) return;
    if (!isTextSourcePath(file)) return;
    if (!existing.has(file) && !lower.has(file.toLowerCase())) return;
    const canonical = existing.has(file) ? file : lower.get(file.toLowerCase())!;
    if (!chosen.includes(canonical)) chosen.push(canonical);
  };
  for (const file of input.plan.filesToRead) add(file);
  for (const group of input.searchGroups) {
    for (const hit of group.hits.slice(0, 3)) add(hit.path);
  }
  for (const file of importantFiles(input.map, input.maxFiles)) add(file);
  return chosen.slice(0, input.maxFiles);
}

async function generatePatch(
  llm: LlmClient,
  input: {
    system: string;
    prompt: string;
    signal?: AbortSignal;
    task: string;
    maxTokens: number;
  },
): Promise<PatchOutput> {
  const response = await llm.completeJson(
    {
      system: input.system,
      messages: [{ role: "user", content: input.prompt }],
      maxTokens: input.maxTokens,
      signal: input.signal,
      task: input.task,
    },
    patchSchema,
    {
      attempts: 2,
      validate: (value) => (isSubstantivePatch(value) ? null : "the response contains no edits or new files"),
    },
  );
  return response.value;
}

async function runVerification(input: {
  deps: FixDependencies;
  workspace: Workspace;
  testPlan: TestPlan;
  skip?: boolean;
  signal?: AbortSignal;
  logger: Logger;
}): Promise<VerificationResult> {
  const { deps, workspace, testPlan, skip, signal, logger } = input;
  if (skip) {
    return {
      status: "skipped",
      durationMs: 0,
      output: "",
      reason: "verification disabled with --skip-tests",
      sandbox: deps.config.test.sandbox,
    };
  }
  return verifyFix({
    root: workspace.root,
    plan: testPlan,
    testConfig: deps.config.test,
    signal,
    logger,
  });
}

function logVerification(log: Logger, verification: VerificationResult): void {
  const duration = formatDuration(verification.durationMs);
  if (verification.status === "passed") {
    log.success(`Verification passed in ${duration}${verification.command ? ` (${verification.command})` : ""}`);
  } else if (verification.status === "failed") {
    log.warn(`Verification failed in ${duration}: ${verification.reason ?? "unknown"}`);
    if (verification.output) log.detail(truncateTail(verification.output, 800));
  } else {
    log.warn(`Verification ${verification.status}: ${verification.reason ?? "no tests run"}`);
  }
}

async function saveVerification(recorder: RunRecorder, verification: VerificationResult): Promise<void> {
  await recorder.save("verification.json", verification);
  if (verification.output) await recorder.save("test.log", verification.output);
  if (verification.installOutput) await recorder.save("install.log", verification.installOutput);
}

function verificationSummary(verification: VerificationResult): {
  status: string;
  command?: string;
  durationMs?: number;
  reason?: string;
} {
  return {
    status: verification.status,
    command: verification.command,
    durationMs: verification.durationMs,
    reason: verification.reason,
  };
}

function resolveIdentity(deps: FixDependencies): { name: string; email: string } {
  const { config } = deps;
  return {
    name: config.commit.name ?? config.github.authorName ?? process.env.GIT_AUTHOR_NAME ?? deps.login,
    email:
      config.commit.email ??
      config.github.authorEmail ??
      process.env.GIT_AUTHOR_EMAIL ??
      `${deps.login}@users.noreply.github.com`,
  };
}

function shouldSignoff(config: Config, contributing: string | undefined): boolean {
  if (config.commit.signoff === "always") return true;
  if (config.commit.signoff === "never") return false;
  if (!contributing) return false;
  return /\b(sign[- ]?off|DCO|developer certificate of origin|signed-off-by)\b/i.test(contributing);
}

function normaliseCommitMessage(raw: string, issueTitle: string, style: CommitStyle): string {
  let message = (raw ?? "").trim();
  message = message.replace(/^```[a-z]*\n?/i, "").replace(/```$/g, "").trim();
  if (!message) {
    const subject = commitSubject(issueTitle, 72);
    message = style.conventional ? `fix: ${subject.charAt(0).toLowerCase()}${subject.slice(1)}` : subject;
  }
  const lines = message.replace(/\r\n/g, "\n").split("\n");
  const subject = truncate((lines[0] ?? "").trim(), 72, "");
  const rest = lines.slice(1).join("\n").trim();
  return rest ? `${subject}\n\n${rest}` : subject;
}

function normalisePrTitle(raw: string, issueTitle: string): string {
  let title = (raw ?? "").trim().replace(/\s+/g, " ");
  title = title.replace(/^["'`]|["'`]$/g, "");
  if (!title) title = issueTitle.trim();
  if (title.length > 120) title = `${title.slice(0, 117)}…`;
  return title;
}

function buildPrBody(input: {
  modelBody: string;
  issueTitle: string;
  issueNumber: number;
  plan: PlannerOutput;
  verification: VerificationResult;
  config: Config;
  login: string;
  repoFullName: string;
}): string {
  const { modelBody, issueNumber, plan, verification, config, login } = input;
  let body = (modelBody ?? "").trim();
  if (!body) {
    body = [
      "## Summary",
      plan.summary || input.issueTitle,
      "",
      "## Changes",
      ...plan.approach.map((step) => `- ${step}`),
      plan.rootCause ? `\nRoot cause: ${plan.rootCause}` : "",
    ]
      .filter(Boolean)
      .join("\n");
  }

  body = body.replace(/\r\n/g, "\n");
  const fixesPattern = new RegExp(`(fixes|closes|resolves)\\s+#${issueNumber}\\b`, "i");
  if (!fixesPattern.test(body)) {
    body = `${body}\n\nFixes #${issueNumber}`;
  }

  const duration = formatDuration(verification.durationMs);
  let verificationBlock: string;
  if (verification.status === "passed") {
    verificationBlock = `## Verification\n\n- \`${verification.command ?? "tests"}\` — passed in ${duration} (${verification.sandbox}).`;
  } else if (verification.status === "failed") {
    verificationBlock =
      `## Verification\n\n- \`${verification.command ?? "tests"}\` — failed: ${verification.reason ?? "see run artifacts"}.` +
      "\n\nThis change is not verified; review carefully before merging.";
  } else {
    verificationBlock =
      `## Verification\n\n- Not run: ${verification.reason ?? "no test command detected"}.` +
      "\n\nReview carefully before merging.";
  }
  body = `${body}\n\n${verificationBlock}`;

  if (config.pr.footer.trim()) {
    const footer = config.pr.footer.replace(/\{login\}/g, login).replace(/\{repo\}/g, input.repoFullName);
    body = `${body}\n\n---\n${footer}`;
  }
  return truncate(body.trim(), 60_000);
}

async function findExistingPullRequest(
  client: GithubClient,
  fullName: string,
  head: string,
  signal?: AbortSignal,
): Promise<GithubPullRequest | null> {
  const [owner, repo] = fullName.split("/");
  if (!owner || !repo) return null;
  const first = await client.listPullRequests(owner, repo, { state: "open", head, per_page: 10 }, signal);
  if (first.length > 0) return first[0] ?? null;
  // Some GitHub versions expect just the branch for same-repo PRs.
  const branch = head.includes(":") ? head.split(":")[1] : head;
  if (branch && branch !== head) {
    const second = await client.listPullRequests(owner, repo, { state: "open", head: branch, per_page: 10 }, signal);
    return second[0] ?? null;
  }
  return null;
}

async function pushWithFallback(
  workspace: Workspace,
  url: string,
  token: string,
  branchPrefix: string,
  updating: boolean,
  signal: AbortSignal | undefined,
  log: Logger,
): Promise<void> {
  try {
    await pushBranch(workspace.root, {
      url,
      branch: workspace.branch,
      token,
      force: updating,
      signal,
    });
  } catch (error) {
    if (!workspace.branch.startsWith(branchPrefix)) throw error;
    const detail = `${errorMessage(error)} ${(error as UserError).hint ?? ""}`;
    if (!/non-fast-forward|fetch first|rejected|already exists|stale info/i.test(detail)) throw error;
    log.warn("Push was rejected because the branch already exists; replacing the ossfix branch");
    await pushBranch(workspace.root, {
      url,
      branch: workspace.branch,
      token,
      force: true,
      signal,
    });
  }
}

/** Enforce daily + concurrent PR budgets before spending credits. */
export async function assertPublishBudget(input: {
  client: GithubClient;
  config: Config;
  login: string;
  stateDir: string;
  logger?: Logger;
}): Promise<void> {
  const logger = input.logger ?? defaultLogger;
  const today = await countPrsToday(input.stateDir);
  if (input.config.limits.maxPrsPerDay > 0 && today >= input.config.limits.maxPrsPerDay) {
    throw new UserError(
      `Daily PR limit reached (${today}/${input.config.limits.maxPrsPerDay}).`,
      { hint: "Raise limits.maxPrsPerDay or wait until tomorrow." },
    );
  }
  if (input.config.limits.maxOpenPrs > 0) {
    try {
      const result = await input.client.searchIssues(
        { q: `is:pr is:open author:${input.login}`, per_page: 1 },
        undefined,
      );
      if (result.total_count >= input.config.limits.maxOpenPrs) {
        throw new UserError(
          `You already have ${result.total_count} open PRs (limit ${input.config.limits.maxOpenPrs}).`,
          { hint: "Close or merge some PRs, or raise limits.maxOpenPrs (0 disables this check)." },
        );
      }
      logger.debug(`open PRs for @${input.login}: ${result.total_count}`);
    } catch (error) {
      if (error instanceof UserError) throw error;
      logger.warn(`could not check open PR count: ${errorMessage(error)}`);
    }
  }
}

/** Extract added lines from a unified diff, excluding file headers. */
export function addedLines(diff: string): string {
  return diff
    .split("\n")
    .filter((line) => line.startsWith("+") && !line.startsWith("+++"))
    .map((line) => line.slice(1))
    .join("\n");
}

function uniquePaths(paths: string[]): string[] {
  return [...new Set(paths)];
}
