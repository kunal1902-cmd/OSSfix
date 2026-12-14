import { logger as defaultLogger, type Logger } from "../logger.js";
import { sleep } from "../util/async.js";
import { GithubError, UserError } from "../util/errors.js";
import { registerSecret, redact } from "../util/secrets.js";
import { truncate } from "../util/text.js";
import { USER_AGENT } from "../version.js";
import type {
  CreatePullRequestInput,
  GithubComment,
  GithubIssue,
  GithubPullRequest,
  GithubPullRequestFile,
  GithubRateLimit,
  GithubRepository,
  GithubResponse,
  GithubTimelineEvent,
  GithubUser,
  IssueQuery,
  PullRequestQuery,
  SearchResult,
} from "./types.js";

export interface GithubClientOptions {
  token: string;
  baseUrl?: string;
  userAgent?: string;
  timeoutMs?: number;
  maxRetries?: number;
  /** Refuse calls when the rate-limit remaining count drops below this. */
  minRemaining?: number;
  logger?: Logger;
  fetchImpl?: typeof fetch;
  sleepImpl?: (ms: number, signal?: AbortSignal) => Promise<void>;
  signal?: AbortSignal;
}

interface RequestOptions {
  method?: "GET" | "POST" | "PATCH" | "PUT" | "DELETE";
  query?: Record<string, string | number | boolean | undefined | null>;
  body?: unknown;
  accept?: string;
  allow404?: boolean;
  signal?: AbortSignal;
  /** Extra attempts beyond maxRetries for this request. */
  retries?: number;
}

export interface RateLimitSnapshot {
  resource: string;
  limit: number;
  remaining: number;
  resetAt: Date;
}

const RETRYABLE_STATUS = new Set([500, 502, 503, 504]);

/**
 * Small GitHub REST client built on fetch. Handles auth, versioning,
 * pagination, primary/secondary rate limits, and transient retries.
 */
export class GithubClient {
  readonly token: string;
  readonly baseUrl: string;
  readonly userAgent: string;
  private readonly timeoutMs: number;
  private readonly maxRetries: number;
  private readonly minRemaining: number;
  private readonly logger: Logger;
  private readonly fetchImpl: typeof fetch;
  private readonly sleepImpl: (ms: number, signal?: AbortSignal) => Promise<void>;
  private readonly parentSignal?: AbortSignal;
  /** Last rate-limit snapshot per resource (core, search, graphql). */
  private rateLimits = new Map<string, RateLimitSnapshot>();

  constructor(options: GithubClientOptions) {
    if (!options.token) throw new UserError("A GitHub token is required");
    this.token = options.token;
    this.baseUrl = (options.baseUrl ?? "https://api.github.com").replace(/\/+$/, "");
    this.userAgent = options.userAgent ?? USER_AGENT;
    this.timeoutMs = options.timeoutMs ?? 30_000;
    this.maxRetries = options.maxRetries ?? 4;
    this.minRemaining = options.minRemaining ?? 25;
    this.logger = options.logger ?? defaultLogger;
    this.fetchImpl = options.fetchImpl ?? fetch;
    this.sleepImpl = options.sleepImpl ?? sleep;
    this.parentSignal = options.signal;
    registerSecret(options.token);
  }

  /** Last observed rate limits, for diagnostics. */
  getRateLimits(): RateLimitSnapshot[] {
    return [...this.rateLimits.values()];
  }

  private buildUrl(path: string, query?: RequestOptions["query"]): string {
    const url = new URL(`${this.baseUrl}${path.startsWith("/") ? path : `/${path}`}`);
    if (query) {
      for (const [key, value] of Object.entries(query)) {
        if (value === undefined || value === null) continue;
        url.searchParams.set(key, String(value));
      }
    }
    return url.toString();
  }

  private headers(accept?: string, hasBody = false): Record<string, string> {
    const headers: Record<string, string> = {
      Accept: accept ?? "application/vnd.github+json",
      Authorization: `Bearer ${this.token}`,
      "X-GitHub-Api-Version": "2022-11-28",
      "User-Agent": this.userAgent,
    };
    if (hasBody) headers["Content-Type"] = "application/json";
    return headers;
  }

  private updateRateLimit(headers: Headers, forcedResource?: string): RateLimitSnapshot | null {
    const remainingRaw = headers.get("x-ratelimit-remaining");
    if (remainingRaw === null) return null;
    const limit = Number(headers.get("x-ratelimit-limit") ?? 0);
    const remaining = Number(remainingRaw);
    const reset = Number(headers.get("x-ratelimit-reset") ?? 0);
    const resource = forcedResource ?? headers.get("x-ratelimit-resource") ?? "core";
    const snapshot: RateLimitSnapshot = {
      resource,
      limit,
      remaining,
      resetAt: new Date(reset * 1000),
    };
    this.rateLimits.set(resource, snapshot);
    if (remaining <= this.minRemaining) {
      this.logger.warn(
        `GitHub ${resource} rate limit is low: ${remaining}/${limit} remaining (resets ${snapshot.resetAt.toISOString()})`,
      );
    }
    return snapshot;
  }

  private async parseError(response: Response): Promise<{ message: string; documentationUrl?: string; errors?: unknown }> {
    let payload: { message?: string; documentation_url?: string; errors?: unknown } | null = null;
    try {
      const text = await response.text();
      payload = text ? (JSON.parse(text) as { message?: string; documentation_url?: string; errors?: unknown }) : null;
    } catch {
      payload = null;
    }
    return {
      message: payload?.message ?? `GitHub returned HTTP ${response.status} ${response.statusText}`,
      documentationUrl: payload?.documentation_url,
      errors: payload?.errors,
    };
  }

  /**
   * Execute a request, retrying transient failures and waiting out short
   * rate-limit windows. Throws GithubError for real API errors.
   */
  async request<T>(path: string, options: RequestOptions = {}): Promise<GithubResponse<T>> {
    const method = options.method ?? "GET";
    const url = this.buildUrl(path, options.query);
    const attempts = 1 + (options.retries ?? this.maxRetries);
    let lastError: unknown;

    for (let attempt = 1; attempt <= attempts; attempt++) {
      if (options.signal?.aborted) throw options.signal.reason ?? new Error("Aborted");
      this.parentSignal?.throwIfAborted();
      const controller = new AbortController();
      const onAbort = () => controller.abort();
      options.signal?.addEventListener("abort", onAbort, { once: true });
      const timer = setTimeout(() => controller.abort(), this.timeoutMs);

      try {
        const response = await this.fetchImpl(url, {
          method,
          headers: this.headers(options.accept, options.body !== undefined),
          body: options.body !== undefined ? JSON.stringify(options.body) : undefined,
          signal: controller.signal,
        });
        const snapshot = this.updateRateLimit(response.headers);
        const isSearch = path.startsWith("/search/");
        if (isSearch) this.updateRateLimit(response.headers, "search");

        if (response.ok) {
          const text = await response.text();
          let data: unknown = null;
          if (text) {
            try {
              data = JSON.parse(text);
            } catch {
              data = text;
            }
          }
          return { data: data as T, headers: response.headers, status: response.status };
        }

        const errorBody = await this.parseError(response);

        if (response.status === 404 && options.allow404) {
          return { data: null as T, headers: response.headers, status: 404 };
        }

        // Rate limited (primary or secondary).
        if (response.status === 403 || response.status === 429) {
          const remaining = Number(response.headers.get("x-ratelimit-remaining") ?? "1");
          const resetAt = snapshot?.resetAt;
          const retryAfter = Number(response.headers.get("retry-after") ?? 0);
          const isPrimary = remaining === 0 && resetAt !== undefined;
          const isSecondary = /secondary rate limit|abuse detection/i.test(errorBody.message);
          if ((isPrimary || isSecondary || response.status === 429) && attempt < attempts) {
            const waitMs = isPrimary || isSecondary
              ? Math.max(0, (resetAt?.getTime() ?? Date.now()) - Date.now()) + 2_000
              : (retryAfter || 30) * 1000;
            if (waitMs <= 65_000) {
              this.logger.warn(
                `GitHub rate limit hit (${snapshot?.resource ?? "core"}); waiting ${Math.ceil(waitMs / 1000)}s before retrying`,
              );
              await this.sleepImpl(waitMs, options.signal);
              continue;
            }
            throw new GithubError(
              `GitHub rate limit exhausted for ${snapshot?.resource ?? "this endpoint"} (resets at ${resetAt?.toISOString() ?? "unknown"}).`,
              {
                status: 403,
                hint: "Wait for the reset, use a token with a higher limit, or reduce concurrency. The bot stops rather than burning the window.",
              },
            );
          }
          if (response.status === 429 && attempt < attempts) {
            const waitMs = Math.min(60_000, (retryAfter || 10) * 1000);
            this.logger.warn(`GitHub asked to retry after ${Math.ceil(waitMs / 1000)}s`);
            await this.sleepImpl(waitMs, options.signal);
            continue;
          }
        }

        if (RETRYABLE_STATUS.has(response.status) && attempt < attempts) {
          const wait = backoff(attempt);
          this.logger.warn(`GitHub ${response.status}; retrying in ${wait}ms`);
          await this.sleepImpl(wait, options.signal);
          continue;
        }

        throw new GithubError(`GitHub API error (${response.status}): ${errorBody.message}`, {
          status: response.status,
          documentationUrl: errorBody.documentationUrl,
          errors: errorBody.errors,
          hint: hintForStatus(response.status),
        });
      } catch (error) {
        if (error instanceof GithubError) throw error;
        if (options.signal?.aborted) throw options.signal.reason ?? new Error("Aborted");
        lastError = error;
        if (attempt < attempts) {
          const wait = backoff(attempt);
          this.logger.warn(`GitHub request failed (${(error as Error).message}); retrying in ${wait}ms`);
          await this.sleepImpl(wait, options.signal);
          continue;
        }
        throw new GithubError(`GitHub request failed: ${(error as Error).message}`, {
          hint: "Check network access and the API base URL.",
          cause: error,
        });
      } finally {
        clearTimeout(timer);
        options.signal?.removeEventListener("abort", onAbort);
      }
    }

    throw new GithubError(`GitHub request failed after ${attempts} attempts`, {
      cause: lastError,
    });
  }

  /** Follow Link headers and collect every page. */
  async paginate<T>(
    path: string,
    options: { query?: RequestOptions["query"]; maxPages?: number; perPage?: number; signal?: AbortSignal } = {},
  ): Promise<T[]> {
    const maxPages = options.maxPages ?? 10;
    const perPage = options.perPage ?? 100;
    const collected: T[] = [];
    let page = 1;
    while (page <= maxPages) {
      const response = await this.request<T[]>(path, {
        query: { ...options.query, per_page: perPage, page },
        signal: options.signal,
      });
      if (!Array.isArray(response.data)) break;
      collected.push(...response.data);
      if (response.data.length < perPage) break;
      page++;
    }
    return collected;
  }

  // ── identity & rate limits ────────────────────────────────────────────────

  async getAuthenticatedUser(signal?: AbortSignal): Promise<GithubUser> {
    const response = await this.request<GithubUser>("/user", { signal });
    return response.data;
  }

  async getRateLimit(signal?: AbortSignal): Promise<Record<string, GithubRateLimit>> {
    const response = await this.request<{ resources: Record<string, GithubRateLimit> }>("/rate_limit", {
      signal,
      retries: 0,
    });
    return response.data.resources;
  }

  // ── repositories ──────────────────────────────────────────────────────────

  async getRepository(owner: string, repo: string, signal?: AbortSignal): Promise<GithubRepository> {
    const response = await this.request<GithubRepository>(`/repos/${enc(owner)}/${enc(repo)}`, { signal });
    return response.data;
  }

  async getRepositoryIfExists(owner: string, repo: string, signal?: AbortSignal): Promise<GithubRepository | null> {
    const response = await this.request<GithubRepository>(`/repos/${enc(owner)}/${enc(repo)}`, {
      signal,
      allow404: true,
    });
    return response.status === 404 ? null : response.data;
  }

  async forkRepository(owner: string, repo: string, signal?: AbortSignal): Promise<GithubRepository> {
    const response = await this.request<GithubRepository>(`/repos/${enc(owner)}/${enc(repo)}/forks`, {
      method: "POST",
      body: { default_branch_only: true },
      signal,
      allow404: false,
    });
    return response.data;
  }

  /**
   * Ensure a fork exists under the authenticated user and is ready to push.
   * Returns the fork's canonical owner/name (which GitHub may adjust).
   */
  async ensureFork(
    owner: string,
    repo: string,
    login: string,
    options: { waitMs?: number; signal?: AbortSignal } = {},
  ): Promise<{ owner: string; repo: string; created: boolean }> {
    if (owner.toLowerCase() === login.toLowerCase()) {
      return { owner, repo, created: false };
    }

    const existing = await this.getRepositoryIfExists(login, repo, options.signal);
    if (existing) return { owner: login, repo: existing.name, created: false };

    this.logger.info(`Forking ${owner}/${repo} to ${login}/${repo}`);
    let forked: GithubRepository;
    try {
      forked = await this.forkRepository(owner, repo, options.signal);
    } catch (error) {
      // 422 usually means the fork already exists; re-check instead of failing.
      if (error instanceof GithubError && (error.status === 422 || error.status === 403)) {
        const again = await this.getRepositoryIfExists(login, repo, options.signal);
        if (again) return { owner: login, repo: again.name, created: false };
      }
      throw error;
    }

    const forkOwner = forked.full_name.split("/")[0] ?? login;
    const forkName = forked.full_name.split("/")[1] ?? repo;

    const waitMs = options.waitMs ?? 120_000;
    const deadline = Date.now() + waitMs;
    let delay = 1_500;
    while (Date.now() < deadline) {
      const ready = await this.getRepositoryIfExists(forkOwner, forkName, options.signal);
      if (ready && ready.default_branch) {
        return { owner: forkOwner, repo: forkName, created: true };
      }
      await this.sleepImpl(delay, options.signal);
      delay = Math.min(delay * 1.5, 8_000);
    }
    throw new GithubError(`Fork ${forkOwner}/${forkName} was created but is not ready yet.`, {
      hint: "GitHub can take a minute to prepare a new fork. Re-run the command shortly.",
    });
  }

  async getReadme(owner: string, repo: string, signal?: AbortSignal): Promise<string | null> {
    const response = await this.request<{ content?: string; encoding?: string }>(
      `/repos/${enc(owner)}/${enc(repo)}/readme`,
      { accept: "application/vnd.github.raw+json", signal, allow404: true },
    );
    if (response.status === 404) return null;
    const data = response.data as unknown;
    if (typeof data === "string") return data;
    if (data && typeof data === "object" && "content" in data && typeof (data as { content?: unknown }).content === "string") {
      const encoded = (data as { content: string; encoding?: string }).content;
      return (data as { encoding?: string }).encoding === "base64"
        ? Buffer.from(encoded, "base64").toString("utf8")
        : encoded;
    }
    return null;
  }

  // ── issues ────────────────────────────────────────────────────────────────

  async getIssue(owner: string, repo: string, number: number, signal?: AbortSignal): Promise<GithubIssue> {
    const response = await this.request<GithubIssue>(`/repos/${enc(owner)}/${enc(repo)}/issues/${number}`, {
      signal,
    });
    return response.data;
  }

  async listIssueComments(
    owner: string,
    repo: string,
    number: number,
    options: { maxPages?: number; perPage?: number; signal?: AbortSignal } = {},
  ): Promise<GithubComment[]> {
    return this.paginate<GithubComment>(`/repos/${enc(owner)}/${enc(repo)}/issues/${number}/comments`, options);
  }

  async listIssueTimeline(
    owner: string,
    repo: string,
    number: number,
    options: { maxPages?: number; signal?: AbortSignal } = {},
  ): Promise<GithubTimelineEvent[]> {
    return this.paginate<GithubTimelineEvent>(`/repos/${enc(owner)}/${enc(repo)}/issues/${number}/timeline`, {
      ...options,
      perPage: 100,
    });
  }

  async createIssueComment(
    owner: string,
    repo: string,
    number: number,
    body: string,
    signal?: AbortSignal,
  ): Promise<GithubComment> {
    const response = await this.request<GithubComment>(`/repos/${enc(owner)}/${enc(repo)}/issues/${number}/comments`, {
      method: "POST",
      body: { body },
      signal,
    });
    return response.data;
  }

  async addLabels(
    owner: string,
    repo: string,
    number: number,
    labels: string[],
    signal?: AbortSignal,
  ): Promise<unknown> {
    const response = await this.request<unknown>(`/repos/${enc(owner)}/${enc(repo)}/issues/${number}/labels`, {
      method: "POST",
      body: { labels },
      signal,
    });
    return response.data;
  }

  async addAssignees(
    owner: string,
    repo: string,
    number: number,
    assignees: string[],
    signal?: AbortSignal,
  ): Promise<unknown> {
    const response = await this.request<unknown>(`/repos/${enc(owner)}/${enc(repo)}/issues/${number}/assignees`, {
      method: "POST",
      body: { assignees },
      signal,
    });
    return response.data;
  }

  async removeAssignees(
    owner: string,
    repo: string,
    number: number,
    assignees: string[],
    signal?: AbortSignal,
  ): Promise<unknown> {
    const response = await this.request<unknown>(`/repos/${enc(owner)}/${enc(repo)}/issues/${number}/assignees`, {
      method: "DELETE",
      body: { assignees },
      signal,
    });
    return response.data;
  }

  async createLabel(
    owner: string,
    repo: string,
    label: { name: string; color?: string; description?: string },
    signal?: AbortSignal,
  ): Promise<unknown> {
    const response = await this.request<unknown>(`/repos/${enc(owner)}/${enc(repo)}/labels`, {
      method: "POST",
      body: {
        name: label.name,
        color: (label.color ?? "ededed").replace(/^#/, "").slice(0, 6),
        description: label.description,
      },
      signal,
    });
    return response.data;
  }

  async searchIssues(query: IssueQuery, signal?: AbortSignal): Promise<SearchResult<GithubIssue>> {
    const response = await this.request<SearchResult<GithubIssue>>("/search/issues", {
      query: {
        q: query.q,
        sort: query.sort,
        order: query.order,
        per_page: query.per_page,
        page: query.page,
      },
      accept: "application/vnd.github+json",
      signal,
      retries: 2,
    });
    return response.data;
  }

  // ── pull requests ─────────────────────────────────────────────────────────

  async createPullRequest(
    owner: string,
    repo: string,
    input: CreatePullRequestInput,
    signal?: AbortSignal,
  ): Promise<GithubPullRequest> {
    const response = await this.request<GithubPullRequest>(`/repos/${enc(owner)}/${enc(repo)}/pulls`, {
      method: "POST",
      body: {
        title: input.title,
        head: input.head,
        base: input.base,
        body: input.body ?? "",
        draft: input.draft ?? false,
        maintainer_can_modify: input.maintainer_can_modify ?? true,
      },
      signal,
    });
    return response.data;
  }

  async listPullRequests(
    owner: string,
    repo: string,
    query: PullRequestQuery = {},
    signal?: AbortSignal,
  ): Promise<GithubPullRequest[]> {
    const response = await this.request<GithubPullRequest[]>(`/repos/${enc(owner)}/${enc(repo)}/pulls`, {
      query: {
        state: query.state ?? "open",
        head: query.head,
        base: query.base,
        sort: query.sort,
        direction: query.direction,
        per_page: query.per_page ?? 100,
      },
      signal,
    });
    return response.data;
  }

  async getPullRequest(owner: string, repo: string, number: number, signal?: AbortSignal): Promise<GithubPullRequest> {
    const response = await this.request<GithubPullRequest>(`/repos/${enc(owner)}/${enc(repo)}/pulls/${number}`, {
      signal,
    });
    return response.data;
  }

  async updatePullRequest(
    owner: string,
    repo: string,
    number: number,
    input: { title?: string; body?: string; state?: "open" | "closed"; base?: string },
    signal?: AbortSignal,
  ): Promise<GithubPullRequest> {
    const response = await this.request<GithubPullRequest>(`/repos/${enc(owner)}/${enc(repo)}/pulls/${number}`, {
      method: "PATCH",
      body: input,
      signal,
    });
    return response.data;
  }

  async listPullRequestFiles(
    owner: string,
    repo: string,
    number: number,
    options: { maxPages?: number; signal?: AbortSignal } = {},
  ): Promise<GithubPullRequestFile[]> {
    return this.paginate<GithubPullRequestFile>(`/repos/${enc(owner)}/${enc(repo)}/pulls/${number}/files`, options);
  }

  async createPullRequestReviewComment(
    owner: string,
    repo: string,
    number: number,
    body: string,
    signal?: AbortSignal,
  ): Promise<GithubComment> {
    const response = await this.request<GithubComment>(`/repos/${enc(owner)}/${enc(repo)}/issues/${number}/comments`, {
      method: "POST",
      body: { body },
      signal,
    });
    return response.data;
  }

  /** True when the authenticated user can push to this repository. */
  canPush(repo: GithubRepository): boolean {
    return repo.permissions?.push === true || repo.permissions?.admin === true || repo.permissions?.maintain === true;
  }

  /** Render a rate-limit diagnostic string. */
  describeRateLimits(): string {
    if (this.rateLimits.size === 0) return "rate limit: unknown";
    return [...this.rateLimits.values()]
      .map((rl) => `${rl.resource} ${rl.remaining}/${rl.limit} (reset ${rl.resetAt.toISOString()})`)
      .join("; ");
  }
}

function enc(value: string): string {
  return encodeURIComponent(value);
}

function backoff(attempt: number): number {
  const base = Math.min(15_000, 500 * 2 ** (attempt - 1));
  return Math.round(base * (0.8 + Math.random() * 0.4));
}

function hintForStatus(status: number): string | undefined {
  switch (status) {
    case 401:
      return "The token is invalid or expired. Generate a new one and update .env.";
    case 403:
      return "The token lacks the required permission, or the resource is restricted. Check token scopes.";
    case 404:
      return "Repository, issue or branch not found — or the token cannot see it.";
    case 422:
      return redact("GitHub rejected the request payload (often an existing PR/branch or invalid base).");
    default:
      return undefined;
  }
}

/** Human-readable API error detail used by the CLI. */
export function describeGithubError(error: unknown): string {
  if (error instanceof GithubError) {
    const parts = [error.message];
    if (error.hint) parts.push(error.hint);
    if (error.documentationUrl) parts.push(`Docs: ${error.documentationUrl}`);
    return truncate(parts.join("\n"), 1_200);
  }
  return error instanceof Error ? error.message : String(error);
}
