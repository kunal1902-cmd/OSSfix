import { readFile } from "node:fs/promises";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import {
  commentStyleFor,
  detectLicense,
  licenseHeaderRecipe,
  spdxFromHeaders,
  spdxFromIssueText,
  spdxHeader,
} from "../../src/recipes/licenseHeader.js";
import { cleanupRepos, makeRepo, recipeContext } from "./helpers.js";

afterEach(cleanupRepos);

describe("detectLicense", () => {
  it("prefers a declared package license", () => {
    expect(detectLicense({ packageLicense: "Apache-2.0", licenseText: "MIT License" })).toBe("Apache-2.0");
  });

  it("recognises common license texts", () => {
    expect(detectLicense({ licenseText: "Apache License\nVersion 2.0, January 2004" })).toBe("Apache-2.0");
    expect(detectLicense({ licenseText: "GNU GENERAL PUBLIC LICENSE\nVersion 3, 29 June 2007" })).toBe("GPL-3.0-only");
    expect(detectLicense({ licenseText: "Permission is hereby granted, free of charge, to any person" })).toBe("MIT");
    expect(detectLicense({ licenseText: "The Unlicense\n\nThis is free and unencumbered software" })).toBe("Unlicense");
  });

  it("distinguishes the GPL family", () => {
    expect(detectLicense({ licenseText: "GNU LESSER GENERAL PUBLIC LICENSE\nVersion 2.1, February 1999" })).toBe(
      "LGPL-2.1-only",
    );
    expect(detectLicense({ licenseText: "GNU AFFERO GENERAL PUBLIC LICENSE\nVersion 3, 19 November 2007" })).toBe(
      "AGPL-3.0-only",
    );
    expect(detectLicense({ licenseText: "GNU GENERAL PUBLIC LICENSE\nVersion 2, June 1991" })).toBe("GPL-2.0-only");
  });

  it("returns null for an unrecognised license", () => {
    expect(detectLicense({ licenseText: "All rights reserved." })).toBeNull();
  });
});

describe("spdx hints", () => {
  it("reads an identifier quoted in the issue", () => {
    expect(spdxFromIssueText("Every file needs:\n```rust\n// SPDX-License-Identifier: GPL-3.0-or-later\n```")).toBe(
      "GPL-3.0-or-later",
    );
    expect(spdxFromIssueText("please add license headers")).toBeNull();
  });

  it("returns the most common identifier already in the repository", () => {
    expect(
      spdxFromHeaders([
        "// SPDX-License-Identifier: Apache-2.0\n",
        "// SPDX-License-Identifier: Apache-2.0\n",
        "// SPDX-License-Identifier: MIT\n",
      ]),
    ).toBe("Apache-2.0");
    expect(spdxFromHeaders(["export const x = 1;\n"])).toBeNull();
  });
});

describe("commentStyleFor", () => {
  it("maps extensions to comment styles", () => {
    expect(commentStyleFor("src/app.ts")).toBe("line");
    expect(commentStyleFor("scripts/build.py")).toBe("hash");
    expect(commentStyleFor("styles/main.css")).toBe("block");
    expect(commentStyleFor("index.html")).toBe("html");
    expect(commentStyleFor("schema.sql")).toBe("dash");
    expect(commentStyleFor("avahi-core/dns.c")).toBe("block");
    expect(commentStyleFor("Dockerfile")).toBe("hash");
    expect(commentStyleFor("README.md")).toBeNull();
    expect(commentStyleFor("data.json")).toBeNull();
  });

  it("builds the SPDX line per style", () => {
    expect(spdxHeader("line", "MIT")).toBe("// SPDX-License-Identifier: MIT");
    expect(spdxHeader("block", "MIT")).toBe("/* SPDX-License-Identifier: MIT */");
    expect(spdxHeader("html", "MIT")).toBe("<!-- SPDX-License-Identifier: MIT -->");
  });
});

describe("license-header recipe", () => {
  it("adds headers, skips existing ones, and preserves shebangs", async () => {
    const root = await makeRepo({
      "LICENSE": "MIT License\n\nPermission is hereby granted, free of charge",
      "src/app.ts": "export const x = 1;\n",
      "src/already.ts": "// SPDX-License-Identifier: MIT\n\nexport const y = 2;\n",
      "scripts/build.py": "#!/usr/bin/env python\nprint('hi')\n",
      "README.md": "# app\n",
    });
    const ctx = recipeContext(root, {
      issue: { title: "Add license headers", body: "Missing SPDX headers in source files", labels: [] },
      files: ["src/app.ts", "src/already.ts", "scripts/build.py", "README.md"],
    });
    expect(await licenseHeaderRecipe.match(ctx)).not.toBeNull();
    const result = await licenseHeaderRecipe.apply(ctx);

    expect(result.changedPaths.sort()).toEqual(["scripts/build.py", "src/app.ts"]);
    expect(await readFile(path.join(root, "src/app.ts"), "utf8")).toBe(
      "// SPDX-License-Identifier: MIT\n\nexport const x = 1;\n",
    );
    expect(await readFile(path.join(root, "scripts/build.py"), "utf8")).toBe(
      "#!/usr/bin/env python\n# SPDX-License-Identifier: MIT\n\nprint('hi')\n",
    );
    expect(await readFile(path.join(root, "README.md"), "utf8")).toBe("# app\n");
  });

  it("reports no change when the license cannot be determined", async () => {
    const root = await makeRepo({ "src/app.ts": "export const x = 1;\n" });
    const ctx = recipeContext(root, {
      issue: { title: "Add license header", body: "missing license notice", labels: [] },
      files: ["src/app.ts"],
    });
    const result = await licenseHeaderRecipe.apply(ctx);
    expect(result.changedPaths).toEqual([]);
    expect(result.details[0]).toMatch(/could not determine/);
  });

  it("prefers the header quoted in the issue over the LICENSE file", async () => {
    const root = await makeRepo({
      "LICENSE": "GNU GENERAL PUBLIC LICENSE\nVersion 3, 29 June 2007",
      "src/app.rs": "fn main() {}\n",
    });
    const ctx = recipeContext(root, {
      issue: {
        title: "Add the SPDX license header",
        body: "Every file needs `// SPDX-License-Identifier: GPL-3.0-or-later`",
        labels: [],
      },
      files: ["src/app.rs"],
    });
    await licenseHeaderRecipe.apply(ctx);
    expect(await readFile(path.join(root, "src/app.rs"), "utf8")).toBe(
      "// SPDX-License-Identifier: GPL-3.0-or-later\n\nfn main() {}\n",
    );
  });

  it("prefers an identifier the repository already uses", async () => {
    const root = await makeRepo({
      "package.json": JSON.stringify({ name: "app", license: "MIT" }),
      "src/existing.ts": "// SPDX-License-Identifier: Apache-2.0\n\nexport const a = 1;\n",
      "src/fresh.ts": "export const b = 2;\n",
    });
    const ctx = recipeContext(root, {
      issue: { title: "Add SPDX headers", body: "missing license header in src/fresh.ts", labels: [] },
      files: ["src/existing.ts", "src/fresh.ts"],
    });
    await licenseHeaderRecipe.apply(ctx);
    expect(await readFile(path.join(root, "src/fresh.ts"), "utf8")).toContain("Apache-2.0");
  });

  it("only touches files the issue lists", async () => {
    const root = await makeRepo({
      "LICENSE": "MIT License\n\nPermission is hereby granted, free of charge",
      "src/one.rs": "fn one() {}\n",
      "src/two.rs": "fn two() {}\n",
      "src/untouched.rs": "fn untouched() {}\n",
    });
    const ctx = recipeContext(root, {
      issue: {
        title: "Add SPDX headers",
        body: "These are missing it:\n- `src/one.rs`\n- `src/two.rs`\nLeave `src/untouched.rs` alone.",
        labels: [],
      },
      files: ["src/one.rs", "src/two.rs", "src/untouched.rs"],
    });
    const result = await licenseHeaderRecipe.apply(ctx);
    expect(result.changedPaths.sort()).toEqual(["src/one.rs", "src/two.rs"]);
    expect(await readFile(path.join(root, "src/untouched.rs"), "utf8")).toBe("fn untouched() {}\n");
  });

  it("leaves configuration files alone unless the issue names them", async () => {
    const root = await makeRepo({
      "LICENSE": "MIT License\n\nPermission is hereby granted, free of charge",
      "src/app.ts": "export const a = 1;\n",
      ".packit.yml": "---\nspecfile_path: app.spec\n",
    });
    const ctx = recipeContext(root, {
      issue: { title: "Add SPDX headers", body: "missing license notice", labels: [] },
      files: [".packit.yml", "src/app.ts"],
    });
    const result = await licenseHeaderRecipe.apply(ctx);
    expect(result.changedPaths).toEqual(["src/app.ts"]);

    const named = recipeContext(root, {
      issue: { title: "Add SPDX headers", body: "also add one to .packit.yml", labels: [] },
      files: [".packit.yml", "src/app.ts"],
    });
    const namedResult = await licenseHeaderRecipe.apply(named);
    expect(namedResult.changedPaths).toEqual([".packit.yml"]);
  });

  it("reports files left over the budget", async () => {
    const root = await makeRepo({
      "LICENSE": "MIT License\n\nPermission is hereby granted, free of charge",
      "a.ts": "export const a = 1;\n",
      "b.ts": "export const b = 1;\n",
      "c.ts": "export const c = 1;\n",
    });
    const ctx = recipeContext(root, {
      issue: { title: "Add SPDX headers", body: "missing license notice", labels: [] },
      files: ["a.ts", "b.ts", "c.ts"],
      maxFiles: 2,
    });
    const result = await licenseHeaderRecipe.apply(ctx);
    expect(result.changedPaths).toHaveLength(2);
    expect(result.details[1]).toMatch(/1 more file\(s\) still need a header/);
  });

  it("honours recipes.license over detection", async () => {
    const root = await makeRepo({ "src/app.ts": "export const x = 1;\n" });
    const ctx = recipeContext(root, {
      issue: { title: "Add license header", body: "missing license notice", labels: [] },
      files: ["src/app.ts"],
      license: "BSD-3-Clause",
    });
    await licenseHeaderRecipe.apply(ctx);
    expect(await readFile(path.join(root, "src/app.ts"), "utf8")).toContain("BSD-3-Clause");
  });
});
