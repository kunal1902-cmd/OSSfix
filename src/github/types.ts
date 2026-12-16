/** Minimal shapes for the GitHub REST resources ossfix uses. */

export interface GithubUser {
  login: string;
  id: number;
  name?: string | null;
  email?: string | null;
  html_url?: string;
  type?: string;
}

export interface GithubLabel {
  name: string;
  color?: string;
  description?: string | null;
}

export interface GithubRepository {
  id: number;
  name: string;
  full_name: string;
  private: boolean;
  fork: boolean;
  archived: boolean;
  disabled?: boolean;
  default_branch: string;
  stargazers_count: number;
  forks_count?: number;
  open_issues_count: number;
  pushed_at: string | null;
  created_at?: string;
  updated_at?: string;
  size: number; // KB
  language: string | null;
  description: string | null;
  html_url: string;
  clone_url: string;
  license: { key: string; name: string; spdx_id: string | null } | null;
  topics?: string[];
  permissions?: {
    admin: boolean;
    maintain: boolean;
    push: boolean;
    triage: boolean;
    pull: boolean;
  };
  has_issues?: boolean;
  is_template?: boolean;
  visibility?: string;
}

export interface GithubIssue {
  id: number;
  number: number;
  title: string;
  body: string | null;
  state: "open" | "closed";
  state_reason?: string | null;
  html_url: string;
  url: string;
  repository_url: string;
  labels: Array<GithubLabel | string>;
  user: GithubUser | null;
  assignee: GithubUser | null;
  assignees?: GithubUser[] | null;
  milestone?: { title: string } | null;
  comments: number;
  created_at: string;
  updated_at: string;
  closed_at: string | null;
  pull_request?: { url: string; html_url: string; merged_at?: string | null };
  draft?: boolean;
  locked?: boolean;
}

export interface GithubComment {
  id: number;
  body: string | null;
  user: GithubUser | null;
  created_at: string;
  html_url: string;
  author_association?: string;
}

export interface GithubTimelineEvent {
  event: string;
  created_at?: string;
  actor?: GithubUser | null;
  /** Set on `assigned` / `unassigned` events. */
  assignee?: GithubUser | null;
  source?: {
    type: string;
    issue?: GithubIssue;
  };
}

export interface GithubPullRequest {
  number: number;
  title: string;
  body: string | null;
  state: "open" | "closed";
  html_url: string;
  draft?: boolean;
  merged_at: string | null;
  created_at: string;
  user: GithubUser | null;
  head: { ref: string; sha: string; label: string; repo: { full_name: string } | null };
  base: { ref: string; sha: string; label: string; repo: { full_name: string } | null };
  additions?: number;
  deletions?: number;
  changed_files?: number;
  commits?: number;
  mergeable?: boolean | null;
  maintainer_can_modify?: boolean;
}

export interface GithubPullRequestFile {
  filename: string;
  status: "added" | "removed" | "modified" | "renamed" | "copied" | "changed" | "unchanged";
  additions: number;
  deletions: number;
  changes: number;
  patch?: string;
  previous_filename?: string;
}

export interface SearchResult<T> {
  total_count: number;
  incomplete_results: boolean;
  items: T[];
}

export interface GithubRateLimit {
  limit: number;
  remaining: number;
  reset: number;
  used: number;
  resource?: string;
}

export interface GithubResponse<T> {
  data: T;
  headers: Headers;
  status: number;
}

export interface IssueQuery {
  q: string;
  sort?: "comments" | "reactions" | "created" | "updated" | "best-match";
  order?: "asc" | "desc";
  per_page?: number;
  page?: number;
}

export interface CreatePullRequestInput {
  title: string;
  head: string;
  base: string;
  body?: string;
  draft?: boolean;
  maintainer_can_modify?: boolean;
}

export interface PullRequestQuery {
  state?: "open" | "closed" | "all";
  head?: string;
  base?: string;
  sort?: "created" | "updated" | "popularity" | "long-running";
  direction?: "asc" | "desc";
  per_page?: number;
}
