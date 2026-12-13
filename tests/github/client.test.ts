import { describe, expect, it } from "vitest";
import { GithubClient } from "../../src/github/client.js";

interface Recorded {
  url: string;
  init?: RequestInit;
}

function jsonResponse(body: unknown, options: { status?: number; headers?: Record<string, string> } = {}): Response {
  return new Response(JSON.stringify(body), {
    status: options.status ?? 200,
    headers: { "content-type": "application/json", ...(options.headers ?? {}) },
  });
}

function clientWith(
  handler: (url: string, init?: RequestInit) => Response | Promise<Response>,
  overrides: { maxRetries?: number } = {},
): { client: GithubClient; calls: Recorded[] } {
  const calls: Recorded[] = [];
  const client = new GithubClient({
    token: "ghp_abcdefghijklmnopqrstuvwxyz0123456789",
    maxRetries: overrides.maxRetries ?? 1,
    timeoutMs: 5_000,
    sleepImpl: async () => undefined,
    fetchImpl: (async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = String(input);
      calls.push({ url, init });
      return handler(url, init);
    }) as typeof fetch,
  });
  return { client, calls };
}

describe("GithubClient", () => {
  it("sends auth, version and user-agent headers", async () => {
    const { client, calls } = clientWith(() => jsonResponse({ login: "octocat", id: 1 }));
    const user = await client.getAuthenticatedUser();
    expect(user.login).toBe("octocat");
    expect(calls).toHaveLength(1);
    const headers = calls[0]!.init?.headers as Record<string, string>;
    expect(headers.Authorization).toMatch(/^Bearer ghp_/);
    expect(headers["X-GitHub-Api-Version"]).toBe("2022-11-28");
    expect(headers["User-Agent"]).toMatch(/^ossfix\//);
  });

  it("builds encoded repository paths", async () => {
    const { client, calls } = clientWith(() => jsonResponse({ full_name: "acme/proj", name: "proj" }));
    await client.getRepository("acme", "proj");
    expect(calls[0]!.url).toBe("https://api.github.com/repos/acme/proj");
  });

  it("retries transient server errors", async () => {
    let attempt = 0;
    const { client, calls } = clientWith(
      () => {
        attempt++;
        if (attempt < 3) return jsonResponse({ message: "boom" }, { status: 500 });
        return jsonResponse({ login: "octocat", id: 1 });
      },
      { maxRetries: 3 },
    );
    const user = await client.getAuthenticatedUser();
    expect(user.login).toBe("octocat");
    expect(calls).toHaveLength(3);
  });

  it("follows pagination until a short page", async () => {
    const pages: Record<string, unknown[]> = {
      "1": [{ id: 1 }, { id: 2 }],
      "2": [{ id: 3 }, { id: 4 }],
      "3": [{ id: 5 }],
    };
    const { client } = clientWith((url) => {
      const page = new URL(url).searchParams.get("page") ?? "1";
      return jsonResponse(pages[page] ?? []);
    });
    const comments = await client.listIssueComments("acme", "proj", 1, { perPage: 2, maxPages: 5 });
    expect(comments.map((comment) => comment.id)).toEqual([1, 2, 3, 4, 5]);
  });

  it("returns null for a 404 when allowed", async () => {
    const { client } = clientWith(() => jsonResponse({ message: "Not Found" }, { status: 404 }));
    await expect(client.getRepositoryIfExists("acme", "missing")).resolves.toBeNull();
  });

  it("raises a helpful error for 404 on normal calls", async () => {
    const { client } = clientWith(() => jsonResponse({ message: "Not Found" }, { status: 404 }));
    await expect(client.getRepository("acme", "missing")).rejects.toThrow(/Not Found|404/);
  });

  it("records rate-limit headers", async () => {
    const reset = Math.floor(Date.now() / 1000) + 3_600;
    const { client } = clientWith(() =>
      jsonResponse(
        { login: "octocat", id: 1 },
        {
          headers: {
            "x-ratelimit-limit": "5000",
            "x-ratelimit-remaining": "4999",
            "x-ratelimit-reset": String(reset),
          },
        },
      ),
    );
    await client.getAuthenticatedUser();
    const [snapshot] = client.getRateLimits();
    expect(snapshot?.limit).toBe(5000);
    expect(snapshot?.remaining).toBe(4999);
  });
});
