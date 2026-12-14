import type { Recipe, RecipeContext } from "./types.js";
import { dependencyBumpRecipe } from "./dependencyBump.js";
import { licenseHeaderRecipe } from "./licenseHeader.js";
import { lintAutofixRecipe } from "./lintAutofix.js";
import { versionBumpRecipe } from "./versionBump.js";

/** Ordered from most specific to most general. */
export const RECIPES: Recipe[] = [dependencyBumpRecipe, versionBumpRecipe, licenseHeaderRecipe, lintAutofixRecipe];

export interface RecipeOutcome {
  id: string;
  title: string;
  reason: string;
  plan: string[];
  changedPaths: string[];
  details: string[];
  commitMessage: string;
  prTitle: string;
  prBody: string;
}

export interface RunRecipesOptions {
  only?: string[];
  skip?: string[];
}

/**
 * Try each applicable recipe until one produces a change. Recipes never call
 * the model and never touch the network, so a hit costs nothing.
 */
export async function runRecipes(
  ctx: RecipeContext,
  options: RunRecipesOptions = {},
): Promise<RecipeOutcome | null> {
  const only = options.only ?? [];
  const skip = options.skip ?? [];
  for (const recipe of RECIPES) {
    if (only.length > 0 && !only.includes(recipe.id)) continue;
    if (skip.includes(recipe.id)) continue;

    let match;
    try {
      match = await recipe.match(ctx);
    } catch (error) {
      ctx.logger.debug(`recipe ${recipe.id} match failed: ${(error as Error).message}`);
      continue;
    }
    if (!match || match.score < 0.4) continue;
    ctx.logger.detail(`recipe ${recipe.id}: ${match.reason}`);

    let applied;
    try {
      applied = await recipe.apply(ctx);
    } catch (error) {
      ctx.logger.warn(`recipe ${recipe.id} failed: ${(error as Error).message}`);
      continue;
    }
    if (applied.changedPaths.length === 0) {
      const why = applied.details[0] ? ` (${applied.details[0]})` : "";
      ctx.logger.detail(`recipe ${recipe.id}: no change${why}`);
      continue;
    }

    const commitMessage = applied.commitMessage ?? `chore: ${recipe.title.toLowerCase()}`;
    const prTitle = applied.prTitle ?? commitMessage;
    const prBody = [
      "## Summary",
      `${recipe.title}: ${match.reason}.`,
      "",
      "## Changes",
      ...applied.details.map((detail) => `- ${detail}`),
      "",
      "_Produced by a deterministic recipe; no model was used for this change._",
    ].join("\n");

    return {
      id: recipe.id,
      title: recipe.title,
      reason: match.reason,
      plan: match.plan,
      changedPaths: applied.changedPaths,
      details: applied.details,
      commitMessage,
      prTitle,
      prBody,
    };
  }
  return null;
}
