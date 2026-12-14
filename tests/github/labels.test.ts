import { describe, expect, it } from "vitest";
import { configSchema } from "../../src/config.js";
import { desiredPrLabels, labelColor, sizeLabelFor, trackLabelsFor } from "../../src/github/labels.js";

describe("sizeLabelFor", () => {
  it("uses the conventional thresholds", () => {
    expect(sizeLabelFor(10, 10)).toBe("size: S");
    expect(sizeLabelFor(100, 100)).toBe("size: M");
    expect(sizeLabelFor(200, 300)).toBe("size: L");
    expect(sizeLabelFor(500, 400)).toBe("size: XL (please split)");
  });

  it("treats the boundary as the next size", () => {
    expect(sizeLabelFor(49, 0)).toBe("size: S");
    expect(sizeLabelFor(50, 0)).toBe("size: M");
    expect(sizeLabelFor(0, 300)).toBe("size: L");
    expect(sizeLabelFor(0, 800)).toBe("size: XL (please split)");
  });
});

describe("trackLabelsFor", () => {
  const tracks = [
    { label: "track: backend", paths: ["src/server/**"] },
    { label: "track: docs", paths: ["docs/**", "*.md"] },
    { label: "track: infra", paths: [".github/**"] },
  ];

  it("matches changed paths against globs", () => {
    expect(trackLabelsFor(["src/server/api.ts", "README.md"], tracks)).toEqual(["track: backend", "track: docs"]);
  });

  it("returns nothing when no path matches", () => {
    expect(trackLabelsFor(["src/client/app.ts"], tracks)).toEqual([]);
  });

  it("includes hidden directories", () => {
    expect(trackLabelsFor([".github/workflows/ci.yml"], tracks)).toEqual(["track: infra"]);
  });
});

describe("labelColor", () => {
  it("grades size labels and leaves other labels neutral", () => {
    expect(labelColor("size: S")).toBe("0e8a16");
    expect(labelColor("size: XL (please split)")).toBe("b60205");
    expect(labelColor("track: docs")).toBe("ededed");
  });
});

describe("desiredPrLabels", () => {
  const config = configSchema.parse({
    pr: { labels: ["automated"], labelTracks: [{ label: "track: backend", paths: ["src/**"] }] },
  });

  it("merges configured labels with size and track labels", () => {
    const labels = desiredPrLabels({
      config,
      changedPaths: ["src/app.ts"],
      additions: 5,
      deletions: 5,
      size: true,
      tracks: true,
    });
    expect(labels.sort()).toEqual(["automated", "size: S", "track: backend"]);
  });

  it("can turn the optional labels off", () => {
    expect(
      desiredPrLabels({ config, changedPaths: ["src/app.ts"], additions: 1, deletions: 1, size: false, tracks: false }),
    ).toEqual(["automated"]);
  });
});
