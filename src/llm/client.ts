import type { z } from "zod";
import type { EffectiveLlm } from "../config.js";
import { logger as defaultLogger, type Logger } from "../logger.js";
import { sleep } from "../util/async.js";
import { LlmError } from "../util/errors.js";
import { parseWithSchema } from "../util/json.js";
import { registerSecret } from "../util/secrets.js";
import { truncate } from "../util/text.js";

export interface LlmMessage {
  role: "user" | "assistant";
  content: string;
}

export interface LlmRequest {
  system?: string;
  messages: LlmMessage[];
  maxTokens?: number;
  temperature?: number;
  /** Ask the provider for a JSON object when supported. */
  json?: boolean;
  signal?: AbortSignal;
  /** Short label used in logs and usage accounting. */
  task?: string;
}

export interface LlmUsage {
  inputTokens: number;
  outputTokens: number;
  calls: number;
}

export interface LlmResponse {
  text: string;
  model: string;
  provider: string;
  usage: LlmUsage;
  durationMs: number;
}

export interface LlmClientOptions {
  logger?: Logger;
  fetchImpl?: typeof fetch;
  sleepImpl?: (ms: number, signal?: AbortSignal) => Promise<void>;
  signal?: AbortSignal;
  /** Hard cap on approximate tokens per client instance. */
  tokenBudget?: number;
  onUsage?: (usage: LlmUsage) => void;
}

interface RawCompletion {
  text: string;
  inputTokens: number;
  outputTokens: number;
}

const CHARS_PER_TOKEN = 4;

/** Approximate token count for budgeting and context trimming. */
export function estimateTokens(text: string): number {
  return Math.ceil(text.length / CHARS_PER_TOKEN);
}

/**
 * Provider-agnostic chat client. Supports the OpenAI chat-completions shape
 * (OpenAI, OpenRouter, Ollama, custom gateways) and the Anthropic messages API.
 */
export class LlmClient {
  readonly config: EffectiveLlm;
  private readonly logger: Logger;
  private readonly fetchImpl: typeof fetch;
  private readonly sleepImpl: (ms: number, signal?: AbortSignal) => Promise<void>;
  private readonly parentSignal?: AbortSignal;
  private readonly tokenBudget: number;
  private readonly onUsage?: (usage: LlmUsage) => void;
  private usage: LlmUsage = { inputTokens: 0, outputTokens: 0, calls: 0 };

  constructor(config: EffectiveLlm, options: LlmClientOptions = {}) {
    this.config = config;
    this.logger = options.logger ?? defaultLogger;
    this.fetchImpl = options.fetchImpl ?? fetch;
    this.sleepImpl = options.sleepImpl ?? sleep;
    this.parentSignal = options.signal;
    this.tokenBudget = options.tokenBudget ?? Number.POSITIVE_INFINITY;
    this.onUsage = options.onUsage;
    if (config.apiKey) registerSecret(config.apiKey);
  }

  getUsage(): LlmUsage {
    return { ...this.usage };
  }

  remainingBudget(): number {
    return this.tokenBudget - this.usage.inputTokens - this.usage.outputTokens;
  }

  /** Basic connectivity/auth check used by `doctor`. */
  async ping(signal?: AbortSignal): Promise<{ ok: true; text: string; durationMs: number }> {
    const response = await this.complete({
      system: "You are a health check. Reply with exactly: ok",
      messages: [{ role: "user", content: "ping" }],
      // Reasoning models spend part of the budget on hidden reasoning, so a
      // 16-token ping can come back empty.
      maxTokens: 512,
      temperature: 0,
      signal,
      task: "ping",
    });
    return { ok: true, text: response.text.trim(), durationMs: response.durationMs };
  }

  /** Single completion with retries and usage accounting. */
  async complete(request: LlmRequest): Promise<LlmResponse> {
    const signal = mergeSignals(this.parentSignal, request.signal);
    const estimatedInput =
      estimateTokens(request.system ?? "") + request.messages.reduce((sum, m) => sum + estimateTokens(m.content), 0);
    this.assertBudget(estimatedInput);

    const started = Date.now();
    const maxTokens = request.maxTokens ?? this.config.maxTokens;
    const temperature = request.temperature ?? this.config.temperature;
    const attempts = 1 + this.config.maxRetries;
    let lastError: unknown;

    for (let attempt = 1; attempt <= attempts; attempt++) {
      signal?.throwIfAborted();
      try {
        const raw = await this.callOnce(request, { maxTokens, temperature, signal });
        this.recordUsage(raw.inputTokens || estimatedInput, raw.outputTokens);
        const response: LlmResponse = {
          text: raw.text,
          model: this.config.model,
          provider: this.config.provider,
          usage: { ...this.usage },
          durationMs: Date.now() - started,
        };
        this.logger.debug(
          `LLM ${request.task ?? "call"}: ${response.durationMs}ms, ~${raw.inputTokens || estimatedInput} in / ${raw.outputTokens} out`,
        );
        return response;
      } catch (error) {
        lastError = error;
        if (error instanceof LlmError && !error.retryable) throw error;
        if (attempt >= attempts) break;
        const wait = Math.min(20_000, 800 * 2 ** (attempt - 1));
        this.logger.warn(
          `LLM request failed (${error instanceof Error ? error.message : String(error)}); retrying in ${wait}ms`,
        );
        await this.sleepImpl(wait, signal);
      }
    }

    if (lastError instanceof LlmError) throw lastError;
    throw new LlmError(`LLM request failed: ${lastError instanceof Error ? lastError.message : String(lastError)}`, {
      hint: "Check network access, the base URL, the model name, and the API key.",
      cause: lastError,
    });
  }

  /**
   * Ask for JSON, validate it against a zod schema, and repair once if the
   * model returns malformed output.
   */
  async completeJson<S extends z.ZodTypeAny>(
    request: LlmRequest,
    schema: S,
    options: { attempts?: number; validate?: (value: z.infer<S>) => string | null } = {},
  ): Promise<{ value: z.infer<S>; raw: string; attempts: number }> {
    const attempts = options.attempts ?? 2;
    const messages: LlmMessage[] = [...request.messages];
    let lastRaw = "";
    let lastError = "";

    for (let attempt = 1; attempt <= attempts; attempt++) {
      const response = await this.complete({
        ...request,
        messages,
        json: true,
      });
      lastRaw = response.text;
      const parsed = parseWithSchema(lastRaw, schema);
      if (parsed.ok && parsed.value !== undefined) {
        const validationError = options.validate?.(parsed.value) ?? null;
        if (!validationError) {
          return { value: parsed.value, raw: lastRaw, attempts: attempt };
        }
        lastError = validationError;
      } else {
        lastError = parsed.error ?? "unknown parse error";
      }

      this.logger.warn(`Model returned invalid JSON (${truncate(lastError, 300)}); requesting a correction`);
      messages.push({ role: "assistant", content: truncate(lastRaw, 6_000) });
      messages.push({
        role: "user",
        content:
          `Your previous response could not be used: ${lastError}\n\n` +
          "Return ONLY a single valid JSON object matching the requested schema. " +
          "No markdown, no prose, no comments. Escape newlines inside strings. " +
          "If a field is unknown, use an empty array/string or the closest valid value.",
      });
      if (this.remainingBudget() < 2_000) break;
    }

    throw new LlmError(`Model did not return valid JSON after ${attempts} attempts: ${truncate(lastError, 500)}`, {
      hint: "Try a stronger model (e.g. a larger coding model) or lower temperature.",
    });
  }

  private assertBudget(estimatedInput: number): void {
    if (this.remainingBudget() <= estimatedInput) {
      throw new LlmError(
        `LLM token budget exhausted for this run (~${this.usage.inputTokens + this.usage.outputTokens} tokens used).`,
        { hint: "Raise llm.maxTokensPerRun or split the work across runs." },
      );
    }
  }

  private recordUsage(inputTokens: number, outputTokens: number): void {
    this.usage = {
      inputTokens: this.usage.inputTokens + inputTokens,
      outputTokens: this.usage.outputTokens + outputTokens,
      calls: this.usage.calls + 1,
    };
    this.onUsage?.({ ...this.usage });
  }

  private async callOnce(
    request: LlmRequest,
    opts: { maxTokens: number; temperature: number; signal?: AbortSignal },
  ): Promise<RawCompletion> {
    if (this.config.style === "anthropic") return this.callAnthropic(request, opts);
    return this.callOpenAiCompatible(request, opts);
  }

  private async callOpenAiCompatible(
    request: LlmRequest,
    opts: { maxTokens: number; temperature: number; signal?: AbortSignal },
  ): Promise<RawCompletion> {
    const messages: Array<{ role: string; content: string }> = [];
    if (request.system) messages.push({ role: "system", content: request.system });
    messages.push(...request.messages);

    // Newer OpenAI reasoning models reject `max_tokens` and non-default temperature.
    const reasoningModel = /^(o\d|gpt-5)/i.test(this.config.model);
    const body: Record<string, unknown> = {
      model: this.config.model,
      messages,
      stream: false,
    };
    if (reasoningModel) {
      body.max_completion_tokens = opts.maxTokens;
    } else {
      body.max_tokens = opts.maxTokens;
      body.temperature = opts.temperature;
    }
    if (request.json) {
      body.response_format = { type: "json_object" };
    }

    let response = await this.fetchWithTimeout(
      `${this.config.baseUrl}/chat/completions`,
      {
        method: "POST",
        headers: this.openAiHeaders(),
        body: JSON.stringify(body),
      },
      opts.signal,
    );

    // Some OpenAI-compatible servers reject response_format; retry without it.
    if (!response.ok && request.json && response.status === 400) {
      const text = await response.text();
      if (/response_format|json_object|not supported/i.test(text)) {
        delete body.response_format;
        response = await this.fetchWithTimeout(
          `${this.config.baseUrl}/chat/completions`,
          { method: "POST", headers: this.openAiHeaders(), body: JSON.stringify(body) },
          opts.signal,
        );
      } else {
        throw this.httpError(response.status, text);
      }
    }

    if (!response.ok) throw this.httpError(response.status, await response.text());

    const payload = (await response.json()) as {
      choices?: Array<{
        message?: { content?: string | null; reasoning_content?: string | null };
        text?: string;
        finish_reason?: string | null;
      }>;
      usage?: { prompt_tokens?: number; completion_tokens?: number };
      error?: { message?: string };
    };
    if (payload.error?.message) throw this.httpError(response.status, payload.error.message);

    const choice = payload.choices?.[0];
    const text = choice?.message?.content ?? choice?.text ?? "";
    if (!text.trim()) {
      const truncated = choice?.finish_reason === "length";
      throw new LlmError("Model returned an empty response", {
        hint: truncated
          ? "The model hit the token cap while reasoning. Raise llm.maxTokens or choose a non-reasoning model."
          : "Try a different model or check that the model supports chat completions.",
      });
    }
    return {
      text,
      inputTokens: payload.usage?.prompt_tokens ?? 0,
      outputTokens: payload.usage?.completion_tokens ?? estimateTokens(text),
    };
  }

  private async callAnthropic(
    request: LlmRequest,
    opts: { maxTokens: number; temperature: number; signal?: AbortSignal },
  ): Promise<RawCompletion> {
    const body: Record<string, unknown> = {
      model: this.config.model,
      max_tokens: opts.maxTokens,
      temperature: opts.temperature,
      messages: request.messages.map((message) => ({ role: message.role, content: message.content })),
    };
    if (request.system) body.system = request.system;

    const response = await this.fetchWithTimeout(
      `${this.config.baseUrl}/v1/messages`,
      {
        method: "POST",
        headers: {
          "content-type": "application/json",
          "x-api-key": this.config.apiKey ?? "",
          "anthropic-version": "2023-06-01",
          "user-agent": "ossfix",
        },
        body: JSON.stringify(body),
      },
      opts.signal,
    );

    if (!response.ok) throw this.httpError(response.status, await response.text());

    const payload = (await response.json()) as {
      content?: Array<{ type: string; text?: string }>;
      usage?: { input_tokens?: number; output_tokens?: number };
      error?: { message?: string };
    };
    if (payload.error?.message) throw this.httpError(response.status, payload.error.message);

    const text = (payload.content ?? [])
      .filter((block) => block.type === "text")
      .map((block) => block.text ?? "")
      .join("\n");
    if (!text.trim()) {
      throw new LlmError("Anthropic returned an empty response");
    }
    return {
      text,
      inputTokens: payload.usage?.input_tokens ?? 0,
      outputTokens: payload.usage?.output_tokens ?? estimateTokens(text),
    };
  }

  private openAiHeaders(): Record<string, string> {
    const headers: Record<string, string> = {
      "content-type": "application/json",
      "user-agent": "ossfix",
    };
    if (this.config.apiKey) headers.authorization = `Bearer ${this.config.apiKey}`;
    if (this.config.provider === "openrouter") {
      headers["HTTP-Referer"] = "https://github.com/ossfix/ossfix";
      headers["X-Title"] = "ossfix";
    }
    return headers;
  }

  private async fetchWithTimeout(url: string, init: RequestInit, signal?: AbortSignal): Promise<Response> {
    const controller = new AbortController();
    const merged = mergeSignals(signal, controller.signal);
    const timer = setTimeout(() => controller.abort(), this.config.timeoutMs);
    try {
      return await this.fetchImpl(url, { ...init, signal: merged });
    } catch (error) {
      if (merged?.aborted) {
        throw new LlmError(
          `LLM request timed out or was cancelled after ${Math.round(this.config.timeoutMs / 1000)}s`,
          { hint: "Increase llm.timeoutMs or choose a faster model.", cause: error, retryable: true },
        );
      }
      throw new LlmError(`LLM connection failed: ${(error as Error).message}`, {
        hint: "Check llm.baseUrl, network access, and proxy settings.",
        cause: error,
        retryable: true,
      });
    } finally {
      clearTimeout(timer);
    }
  }

  private httpError(status: number, bodyText: string): LlmError {
    const message = extractApiMessage(bodyText);
    const retryable = status === 408 || status === 409 || status === 429 || status >= 500;
    const hint =
      status === 401 || status === 403
        ? `Check the API key in ${this.config.apiKeyEnv ?? "your environment"} and that the model is enabled for this account.`
        : status === 404
          ? "Check llm.baseUrl and llm.model — the endpoint or model may not exist."
          : status === 429
            ? "The provider is rate limiting you. Wait a moment or use a different key."
            : undefined;
    return new LlmError(`LLM API error (${status}): ${truncate(message, 600)}`, { hint, retryable });
  }
}

function extractApiMessage(bodyText: string): string {
  if (!bodyText) return "empty response body";
  try {
    const parsed = JSON.parse(bodyText) as { error?: { message?: string } | string; message?: string };
    if (typeof parsed.error === "string") return parsed.error;
    if (parsed.error?.message) return parsed.error.message;
    if (parsed.message) return parsed.message;
  } catch {
    // not JSON
  }
  return bodyText.slice(0, 800);
}

function mergeSignals(...signals: Array<AbortSignal | undefined>): AbortSignal | undefined {
  const active = signals.filter((signal): signal is AbortSignal => Boolean(signal));
  if (active.length === 0) return undefined;
  if (active.length === 1) return active[0];
  if (typeof AbortSignal.any === "function") return AbortSignal.any(active);
  const controller = new AbortController();
  for (const signal of active) {
    if (signal.aborted) {
      controller.abort(signal.reason);
      break;
    }
    signal.addEventListener("abort", () => controller.abort(signal.reason), { once: true });
  }
  return controller.signal;
}

/** Shared helper to make provider errors inspectable. */
export function isRetryableLlmError(error: unknown): boolean {
  return error instanceof LlmError && Boolean((error as LlmError & { retryable?: boolean }).retryable);
}
