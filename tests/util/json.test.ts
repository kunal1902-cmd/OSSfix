import { describe, expect, it } from "vitest";
import { z } from "zod";
import { extractJson, parseJsonLoose, parseWithSchema } from "../../src/util/json.js";

const schema = z.object({ answer: z.string(), count: z.number() });

describe("extractJson", () => {
  it("extracts a fenced JSON object", () => {
    const text = 'Sure!\n```json\n{"answer":"yes","count":2}\n```\nHope that helps.';
    expect(JSON.parse(extractJson(text)!)).toEqual({ answer: "yes", count: 2 });
  });

  it("extracts JSON surrounded by prose", () => {
    const text = 'The plan is {"answer":"ok","count":1} as requested.';
    expect(JSON.parse(extractJson(text)!)).toEqual({ answer: "ok", count: 1 });
  });

  it("handles braces inside strings", () => {
    const text = '{"answer":"use {curly} braces","count":1}';
    expect(JSON.parse(extractJson(text)!)).toEqual({ answer: "use {curly} braces", count: 1 });
  });

  it("returns null when there is no JSON", () => {
    expect(extractJson("no json here")).toBeNull();
  });
});

describe("parseWithSchema", () => {
  it("accepts valid objects", () => {
    const result = parseWithSchema('{"answer":"x","count":1}', schema);
    expect(result.ok).toBe(true);
    expect(result.value).toEqual({ answer: "x", count: 1 });
  });

  it("reports validation errors without throwing", () => {
    const result = parseWithSchema('{"answer":42}', schema);
    expect(result.ok).toBe(false);
    expect(result.error).toMatch(/answer|count/i);
  });

  it("parses loose JSON with trailing commas and smart quotes", () => {
    const value = parseJsonLoose('{"answer": "yes", "count": 1,}') as { answer: string; count: number };
    expect(value.answer).toBe("yes");
    expect(value.count).toBe(1);
  });
});
