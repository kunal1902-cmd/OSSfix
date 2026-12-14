import type { Logger } from "../logger.js";

export interface RecipeIssue {
  title: string;
  body: string;
  labels: string[];
}

/**
 * Everything a deterministic recipe is allowed to look at. Recipes never
 * talk to the network or the model: they read the workspace, edit the
 * workspace, and return the paths they changed.
 */
export interface RecipeContext {
  root: string;
  issue: RecipeIssue;
  /** Repository-relative paths, from the repo map. */
  files: string[];
  /** Upper bound on files a single recipe may change. */
  maxFiles: number;
  /** Glob patterns the recipe must not write to. */
  denyPaths: string[];
  /** SPDX identifier for license headers, when configured. */
  license?: string;
  signal?: AbortSignal;
  logger: Logger;
}

export interface RecipeMatch {
  /** 0..1; higher matches are tried first. */
  score: number;
  /** Why the issue looks like this recipe's job. */
  reason: string;
  /** What the recipe intends to do, for logs and the PR body. */
  plan: string[];
}

export interface RecipeApply {
  changedPaths: string[];
  details: string[];
  commitMessage?: string;
  prTitle?: string;
}

export interface Recipe {
  id: string;
  title: string;
  /** Cheap, deterministic gate. Return null when the issue is not this kind. */
  match(ctx: RecipeContext): RecipeMatch | null | Promise<RecipeMatch | null>;
  apply(ctx: RecipeContext): Promise<RecipeApply>;
}

/** Paths a recipe may never touch: vendored code, build output, dotfiles. */
export const VENDORED_PATH =
  /(^|\/)(node_modules|vendor|third_party|dist|build|target|\.git|\.next|\.nuxt|coverage|__pycache__|site-packages)\//i;
