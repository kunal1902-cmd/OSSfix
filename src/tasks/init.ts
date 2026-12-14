import path from "node:path";
import type { Logger } from "../logger.js";
import { logger as defaultLogger } from "../logger.js";
import { UserError } from "../util/errors.js";
import { pathExists, readTextIfExists, writeFileAtomic } from "../util/fs.js";

export interface InitOptions {
  cwd?: string;
  force?: boolean;
  logger?: Logger;
}

export interface InitResult {
  configPath: string;
  envPath: string;
  gitignoreUpdated: boolean;
  created: string[];
}

const CONFIG_TEMPLATE = `# ossfix configuration
#
# Every value below is optional; this file mirrors the built-in defaults.
# Credentials belong in .env (or your shell), never in this file.

github:
  baseUrl: https://api.github.com
  tokenEnv: GITHUB_TOKEN
  # Fork repositories you do not own before pushing a branch.
  fork: true
  forkWaitMs: 120000
  maxRetries: 4
  minRemaining: 25
  # Optional identity override for commits (defaults to the authenticated user).
  # login: your-github-login
  # authorName: Your Name
  # authorEmail: you@example.com

discovery:
  languages:
    - typescript
    - javascript
    - python
  labels:
    - good first issue
    - help wanted
  excludeLabels:
    - wontfix
    - duplicate
    - invalid
    - stale
    - spam
    - needs discussion
    - security
  minStars: 100
  pushedWithinDays: 90
  maxIssueAgeDays: 365
  minBodyChars: 60
  limit: 20
  sort: best-match
  requireNoAssignee: true
  excludeRepos: []
  excludeForks: true
  excludeArchived: true
  extraQuery: ""

fix:
  branchPrefix: ossfix/
  maxFilesChanged: 8
  maxDiffLines: 600
  maxRepoSizeMb: 600
  skipAssigned: true

test:
  enabled: true
  # auto | always | never
  installDeps: auto
  timeoutMs: 300000
  # command: npm test
  # host | docker
  sandbox: host
  allowUnverifiedPublish: false
  keepWorkspaceOnFailure: true

commit:
  # auto | always | never (auto follows CONTRIBUTING/DCO requirements)
  signoff: auto
  # name: Your Name
  # email: you@users.noreply.github.com

pr:
  draft: true
  labels: []
  # Add size: S/M/L/XL based on the diff.
  labelSize: false
  # Map changed paths to labels, e.g.:
  # labelTracks:
  #   - label: "track: backend"
  #     paths: ["src/server/**"]
  labelTracks: []
  # {login} and {repo} are substituted.
  # footer: "_Prepared with ossfix by @{login}. Please review carefully._"
  updateExisting: false

# Deterministic fixers. There is no model: an issue is only fixed when a recipe matches.
recipes:
  enabled: true
  maxFiles: 40
  # license: MIT          # SPDX id for license-header (auto-detected otherwise)
  only: []                # dependency-bump, version-bump, license-header, lint-autofix
  skip: []

# Claim an issue before working on it, and release the claim when no PR lands.
claim:
  enabled: false
  hours: 24
  # Also assign the issue to the authenticated user.
  assign: false

limits:
  maxPrsPerDay: 5
  maxPrsPerRun: 3
  maxAttemptsPerIssue: 2
  maxOpenPrs: 20
  delayBetweenPrsMs: 5000

workspace:
  root: .ossfix
  keep: false
  cloneDepth: 20

log:
  level: info
`;

const ENV_TEMPLATE = `# Copy to .env and fill in the values you use.

# Required: a GitHub token with public repo read, issue read, and
# pull-request/contents write access. Classic tokens need the "repo" scope.
GITHUB_TOKEN=

# Optional overrides
# OSSFIX_LOG_LEVEL=info
# OSSFIX_CONFIG=./ossfix.config.yaml
`;

/** Write a documented config, .env example and ignore entries without overwriting. */
export async function runInit(options: InitOptions = {}): Promise<InitResult> {
  const cwd = path.resolve(options.cwd ?? process.cwd());
  const logger = options.logger ?? defaultLogger;
  const configPath = path.join(cwd, "ossfix.config.yaml");
  const envPath = path.join(cwd, ".env.example");
  const gitignorePath = path.join(cwd, ".gitignore");
  const created: string[] = [];

  if (await pathExists(configPath)) {
    if (!options.force) {
      throw new UserError(`Config already exists: ${configPath}`, {
        hint: "Pass --force to overwrite it (a backup is not kept).",
      });
    }
    logger.warn(`overwriting ${configPath}`);
  }
  await writeFileAtomic(configPath, CONFIG_TEMPLATE);
  created.push(configPath);

  if (!(await pathExists(envPath)) || options.force) {
    await writeFileAtomic(envPath, ENV_TEMPLATE);
    created.push(envPath);
  } else {
    logger.info(`${path.basename(envPath)} already exists; left untouched`);
  }

  let gitignoreUpdated = false;
  const current = (await readTextIfExists(gitignorePath)) ?? "";
  if (!/^\.ossfix\/?$/m.test(current)) {
    const addition = `${current && !current.endsWith("\n") ? "\n" : ""}\n# ossfix workspaces and run artifacts\n.ossfix/\n`;
    await writeFileAtomic(gitignorePath, `${current}${addition}`);
    gitignoreUpdated = true;
  }

  logger.success(`Created ${path.relative(cwd, configPath)}`);
  logger.detail("Next: put GITHUB_TOKEN in .env, then run `ossfix doctor`.");
  logger.detail("Preview a fix with: ossfix discover && ossfix fix <owner/repo#number>");
  return { configPath, envPath, gitignoreUpdated, created };
}
