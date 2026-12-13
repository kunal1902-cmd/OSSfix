import { describe, expect, it } from "vitest";
import {
  commitSubject,
  countOccurrences,
  extractKeywords,
  findTolerant,
  formatDuration,
  humanBytes,
  parseIssueRef,
  parsePrRef,
  parseRepoRef,
  slugify,
  textSimilarity,
  truncate,
  truncateTail,
} from "../../src/util/text.js";

describe("reference parsing", () => {
  it("parses owner/repo#number", () => {
    expect(parseIssueRef("octocat/hello-world#42")).toEqual({ owner: "octocat", repo: "hello-world", number: 42 });
  });

  it("parses issue URLs and owner/repo number forms", () => {
    expect(parseIssueRef("https://github.com/octocat/hello-world/issues/7")).toEqual({
      owner: "octocat",
      repo: "hello-world",
      number: 7,
    });
    expect(parseIssueRef("octocat/hello-world 12").number).toBe(12);
    expect(parseIssueRef("octocat/hello-world/issues/3").number).toBe(3);
  });

  it("rejects invalid issue references", () => {
    expect(() => parseIssueRef("hello-world")).toThrow(/Invalid issue reference/);
  });

  it("parses pull request references", () => {
    expect(parsePrRef("https://github.com/a/b/pull/9")).toEqual({ owner: "a", repo: "b", number: 9 });
    expect(parsePrRef("a/b#9")).toEqual({ owner: "a", repo: "b", number: 9 });
  });

  it("normalises repository URLs", () => {
    expect(parseRepoRef("https://github.com/nodejs/node.git")).toEqual({ owner: "nodejs", repo: "node" });
  });
});

describe("text helpers", () => {
  it("extracts identifiers rather than stopwords", () => {
    const keywords = extractKeywords(
      "The parseConfigFile() function fails with a TypeError when configPath is undefined. Expected it to work.",
    );
    expect(keywords).toContain("parseConfigFile");
    expect(keywords).toContain("configPath");
    expect(keywords).not.toContain("the");
  });

  it("scores similar issue text higher than unrelated text", () => {
    const a = "Segmentation fault when parsing an empty configuration file";
    const b = "Crash on empty configuration file during parsing";
    const c = "Add dark mode to the settings dialog";
    expect(textSimilarity(a, b)).toBeGreaterThan(textSimilarity(a, c));
  });

  it("tolerates CRLF drift in find blocks", () => {
    const content = "one\r\ntwo\r\nthree";
    expect(findTolerant(content, "two\nthree")).toBe("two\r\nthree");
  });

  it("counts overlapping-safe occurrences", () => {
    expect(countOccurrences("aaaa", "aa")).toBe(2);
    expect(countOccurrences("abc", "z")).toBe(0);
  });

  it("formats durations and sizes", () => {
    expect(formatDuration(500)).toBe("500ms");
    expect(formatDuration(2_500)).toBe("2.5s");
    expect(formatDuration(65_000)).toBe("1m 5s");
    expect(humanBytes(1_536)).toBe("1.5 KB");
  });

  it("truncates from either end", () => {
    expect(truncate("abcdef", 5, "...").length).toBeLessThanOrEqual(6);
    expect(truncateTail("abcdef", 4, "..").startsWith("..")).toBe(true);
  });

  it("builds a bounded commit subject", () => {
    const subject = commitSubject("Fix the extremely long title ".repeat(5), 72);
    expect(subject.length).toBeLessThanOrEqual(72);
    expect(subject.endsWith(".")).toBe(false);
  });

  it("slugifies titles", () => {
    expect(slugify("Crash: on 'empty' input!", 20)).toBe("crash-on-empty-input");
  });
});
