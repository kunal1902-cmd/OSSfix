import { describe, expect, it } from "vitest";
import { z } from "zod";
import type { EffectiveLlm } from "../../src/config.js";
import { LlmClient } from "../../src/llm/client.js";

function effective(overrides: Partial<EffectiveLlm> = {}): EffectiveLlm {
  return {
    provider: "openai",
    style: "openai",
    baseUrl: "https://api.openai.com/v1",
    model: "gpt-4.1",
    apiKey: "sk-test-0123456789abcdef0123456789abcdef",
    apiKeyEnv: "OPENAI_API_KEY",
    maxTokens: 1_024,
    temperature: 0.2,
    timeoutMs: 5_000,
    maxRetries: 0,
    ...overrides,
  };
}

interface Captured {
  url: string;
  body: Record<string, unknown>;
  headers: Record<string, string>;
}

function openAiClient(
  responses: Array<{ text: string; promptTokens?: number; completionTokens?: number }>,
  config: Partial<EffectiveLlm> = {},
): { client: LlmClient; calls: Captured[] } {
  const calls: Captured[] = [];
  let index = 0;
  const client = new LlmClient(effective(config), {
    sleepImpl: async () => undefined,
    fetchImpl: (async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = String(input);
      calls.push({
        url,
        body: init?.body ? (JSON.parse(String(init.body)) as Record<string, unknown>) : {},
        headers: (init?.headers ?? {}) as Record<string, string>,
      });
      const response = responses[Math.min(index, responses.length - 1)]!;
      index++;
      return new Response(
        JSON.stringify({
          choices: [{ message: { content: response.text } }],
          usage: {
            prompt_tokens: response.promptTokens ?? 10,
            completion_tokens: response.completionTokens ?? 5,
          },
        }),
        { status: 200, headers: { "content-type": "application/json" } },
      );
    }) as typeof fetch,
  });
  return { client, calls };
}

describe("LlmClient (OpenAI-compatible)", () => {
  it("sends a chat completion and records usage", async () => {
    const { client, calls } = openAiClient([{ text: "hello" }]);
    const response = await client.complete({
      system: "be brief",
      messages: [{ role: "user", content: "hi" }],
    });
    expect(response.text).toBe("hello");
    expect(client.getUsage()).toMatchObject({ inputTokens: 10, outputTokens: 5, calls: 1 });
    expect(calls[0]!.url).toBe("https://api.openai.com/v1/chat/completions");
    expect(calls[0]!.headers.Authorization ?? calls[0]!.headers.authorization).toMatch(/^Bearer sk-/);
    expect(calls[0]!.body.messages).toEqual([
      { role: "system", content: "be brief" },
      { role: "user", content: "hi" },
    ]);
  });

  it("asks for a JSON object when requested", async () => {
    const { client, calls } = openAiClient([{ text: "{}" }]);
    await client.complete({ messages: [{ role: "user", content: "json" }], json: true });
    expect(calls[0]!.body.response_format).toEqual({ type: "json_object" });
  });

  it("parses and validates JSON responses", async () => {
    const { client } = openAiClient([{ text: 'Here you go:\n```json\n{"answer":"yes","count":2}\n```' }]);
    const schema = z.object({ answer: z.string(), count: z.number() });
    const result = await client.completeJson({ messages: [{ role: "user", content: "json" }] }, schema);
    expect(result.value).toEqual({ answer: "yes", count: 2 });
    expect(result.attempts).toBe(1);
  });

  it("repairs invalid JSON with one correction request", async () => {
    const { client, calls } = openAiClient([{ text: "not json at all" }, { text: '{"answer":"fixed"}' }]);
    const schema = z.object({ answer: z.string() });
    const result = await client.completeJson({ messages: [{ role: "user", content: "json" }] }, schema, {
      attempts: 2,
    });
    expect(result.value.answer).toBe("fixed");
    expect(result.attempts).toBe(2);
    expect(calls).toHaveLength(2);
    const secondMessages = calls[1]!.body.messages as Array<{ role: string; content: string }>;
    expect(secondMessages.some((message) => message.content.includes("could not be used"))).toBe(true);
  });

  it("fails after exhausting attempts", async () => {
    const { client } = openAiClient([{ text: "still not json" }]);
    const schema = z.object({ answer: z.string() });
    await expect(
      client.completeJson({ messages: [{ role: "user", content: "json" }] }, schema, { attempts: 2 }),
    ).rejects.toThrow(/did not return valid JSON/);
  });

  it("rejects schema-valid responses that fail the custom validator", async () => {
    const { client } = openAiClient([{ text: '{"answer":""}' }, { text: '{"answer":"ok"}' }]);
    const schema = z.object({ answer: z.string() });
    const result = await client.completeJson({ messages: [{ role: "user", content: "json" }] }, schema, {
      attempts: 2,
      validate: (value) => (value.answer ? null : "answer must not be empty"),
    });
    expect(result.value.answer).toBe("ok");
  });
});

describe("LlmClient (Anthropic)", () => {
  it("uses the messages API and x-api-key auth", async () => {
    const calls: Captured[] = [];
    const client = new LlmClient(
      effective({
        provider: "anthropic",
        style: "anthropic",
        baseUrl: "https://api.anthropic.com",
        model: "claude-sonnet-4-5",
        apiKey: "sk-ant-0123456789abcdef0123456789abcdef",
      }),
      {
        fetchImpl: (async (input: RequestInfo | URL, init?: RequestInit) => {
          calls.push({
            url: String(input),
            body: JSON.parse(String(init?.body)) as Record<string, unknown>,
            headers: (init?.headers ?? {}) as Record<string, string>,
          });
          return new Response(
            JSON.stringify({
              content: [
                { type: "text", text: "hello " },
                { type: "text", text: "world" },
              ],
              usage: { input_tokens: 7, output_tokens: 3 },
            }),
            { status: 200, headers: { "content-type": "application/json" } },
          );
        }) as typeof fetch,
      },
    );
    const response = await client.complete({ system: "sys", messages: [{ role: "user", content: "hi" }] });
    expect(response.text).toBe("hello \nworld");
    expect(calls[0]!.url).toBe("https://api.anthropic.com/v1/messages");
    expect(calls[0]!.headers["x-api-key"]).toMatch(/^sk-ant-/);
    expect(calls[0]!.headers["anthropic-version"]).toBe("2023-06-01");
    expect(calls[0]!.body.system).toBe("sys");
  });
});
