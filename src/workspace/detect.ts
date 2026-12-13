import path from "node:path";
import { readTextCapped } from "../util/fs.js";
import { commandExists } from "../util/shell.js";

export type Ecosystem =
  | "node"
  | "python"
  | "go"
  | "rust"
  | "java-maven"
  | "java-gradle"
  | "ruby"
  | "php"
  | "dotnet"
  | "unknown";

export interface TestPlan {
  ecosystem: Ecosystem;
  /** Primary verification command, or null when nothing sensible was found. */
  command: string | null;
  /** Secondary check (lint/typecheck) when tests are unavailable. */
  fallbackCommand?: string | null;
  installCommand?: string | null;
  installRequired: boolean;
  evidence: string[];
  testFiles: string[];
  confidence: "high" | "medium" | "low" | "none";
}

export interface DetectOptions {
  root: string;
  files: string[];
  commandOverride?: string;
  signal?: AbortSignal;
}

const TEST_FILE_PATTERNS = [
  /(^|\/)(tests?|__tests__|spec|specs)\//i,
  /\.(test|spec)\.[cm]?[jt]sx?$/i,
  /(^|\/)test_[^/]+\.py$/i,
  /_test\.go$/i,
  /_test\.rs$/i,
];

function looksLikeTestFile(file: string): boolean {
  return TEST_FILE_PATTERNS.some((pattern) => pattern.test(file));
}

function has(files: string[], name: string): boolean {
  return files.some((file) => file === name);
}

function hasEnding(files: string[], suffix: string): boolean {
  return files.some((file) => file.toLowerCase().endsWith(suffix));
}

function hasPrefix(files: string[], prefix: string): boolean {
  return files.some((file) => file.startsWith(prefix));
}

function sampleTests(files: string[]): string[] {
  return files.filter(looksLikeTestFile).slice(0, 12);
}

/**
 * Detect the repository's ecosystem and the most reliable verification
 * command. Prefers explicit project configuration over guesses.
 */
export async function detectTestPlan(options: DetectOptions): Promise<TestPlan> {
  const { root, files } = options;
  const testFiles = sampleTests(files);

  if (options.commandOverride) {
    return {
      ecosystem: guessEcosystem(files),
      command: options.commandOverride,
      installRequired: false,
      evidence: ["test.command override in config"],
      testFiles,
      confidence: "high",
    };
  }

  let fallbackPlan: TestPlan | null = null;

  if (has(files, "package.json")) {
    const plan = await detectNode(root, files, testFiles);
    if (plan.command) return plan;
    // Keep looking: monorepos sometimes have a Python or Go core, but fall
    // back to the Node lint/typecheck command if nothing better exists.
    if (plan.fallbackCommand) fallbackPlan = plan;
  }
  if (has(files, "pyproject.toml") || has(files, "setup.py") || has(files, "setup.cfg") || has(files, "pytest.ini") || has(files, "tox.ini") || hasPrefix(files, "tests/")) {
    const plan = await detectPython(root, files, testFiles);
    if (plan.command) return plan;
  }
  if (has(files, "go.mod")) {
    return {
      ecosystem: "go",
      command: "go test ./...",
      installRequired: false,
      evidence: ["go.mod"],
      testFiles,
      confidence: "high",
    };
  }
  if (has(files, "Cargo.toml")) {
    return {
      ecosystem: "rust",
      command: "cargo test --quiet",
      installRequired: false,
      evidence: ["Cargo.toml"],
      testFiles,
      confidence: "high",
    };
  }
  if (has(files, "pom.xml")) {
    return {
      ecosystem: "java-maven",
      command: "mvn -B -q test",
      installRequired: false,
      evidence: ["pom.xml"],
      testFiles,
      confidence: "high",
    };
  }
  if (has(files, "build.gradle") || has(files, "build.gradle.kts")) {
    const wrapper = process.platform === "win32" ? "gradlew.bat" : "./gradlew";
    return {
      ecosystem: "java-gradle",
      command: has(files, "gradlew") || has(files, "gradlew.bat") ? `${wrapper} test` : "gradle test",
      installRequired: false,
      evidence: [has(files, "build.gradle") ? "build.gradle" : "build.gradle.kts"],
      testFiles,
      confidence: "high",
    };
  }
  if (has(files, "Gemfile") || has(files, "Rakefile")) {
    const command = has(files, "Rakefile") ? "bundle exec rake test" : "bundle exec rspec";
    return {
      ecosystem: "ruby",
      command,
      installRequired: false,
      evidence: [has(files, "Rakefile") ? "Rakefile" : "Gemfile"],
      testFiles,
      confidence: "medium",
    };
  }
  if (has(files, "composer.json")) {
    return {
      ecosystem: "php",
      command: "composer test",
      installRequired: false,
      evidence: ["composer.json"],
      testFiles,
      confidence: "medium",
    };
  }
  if (hasEnding(files, ".sln") || hasEnding(files, ".csproj")) {
    return {
      ecosystem: "dotnet",
      command: "dotnet test --nologo",
      installRequired: false,
      evidence: ["dotnet project file"],
      testFiles,
      confidence: "medium",
    };
  }
  if (has(files, "Makefile")) {
    try {
      const makefile = await readTextCapped(path.join(root, "Makefile"), 60_000);
      if (/^test(?:[:\s]|$)/m.test(makefile.text)) {
        return {
          ecosystem: guessEcosystem(files),
          command: "make test",
          installRequired: false,
          evidence: ["Makefile test target"],
          testFiles,
          confidence: "medium",
        };
      }
    } catch {
      // ignore unreadable Makefile
    }
  }

  if (fallbackPlan) return fallbackPlan;

  return {
    ecosystem: guessEcosystem(files),
    command: null,
    installRequired: false,
    evidence: ["no recognised test configuration"],
    testFiles,
    confidence: "none",
  };
}

async function detectNode(root: string, files: string[], testFiles: string[]): Promise<TestPlan> {
  let scripts: Record<string, string> = {};
  try {
    const raw = await readTextCapped(path.join(root, "package.json"), 200_000);
    const parsed = JSON.parse(raw.text) as { scripts?: Record<string, string>; packageManager?: string };
    scripts = parsed.scripts ?? {};
  } catch {
    scripts = {};
  }

  const pm = await detectPackageManager(root, files);
  const evidence: string[] = ["package.json"];
  const isPlaceholder = (script: string | undefined) =>
    !script || /no test specified|exit 1(?!\d)|echo .*error/i.test(script);

  const testScript = ["test", "test:unit", "test:ci", "tests", "test:all"].find(
    (name) => scripts[name] && !isPlaceholder(scripts[name]),
  );

  const installCommand =
    files.some((file) => /^(package-lock\.json|npm-shrinkwrap\.json)$/.test(file)) && !files.some((f) => f.startsWith("node_modules/"))
      ? `${pm} ci --ignore-scripts`
      : `${pm} install --ignore-scripts`;

  if (testScript) {
    evidence.push(`scripts.${testScript}`);
    return {
      ecosystem: "node",
      command: `${pm} run ${testScript}${testScript === "test" ? "" : ""}`,
      fallbackCommand: pickFallbackScript(scripts, pm),
      installCommand,
      installRequired: true,
      evidence,
      testFiles,
      confidence: "high",
    };
  }

  const fallback = pickFallbackScript(scripts, pm);
  return {
    ecosystem: "node",
    command: null,
    fallbackCommand: fallback,
    installCommand,
    installRequired: true,
    evidence: [...evidence, "no test script"],
    testFiles,
    confidence: fallback ? "low" : "none",
  };
}

function pickFallbackScript(scripts: Record<string, string>, pm: string): string | null {
  for (const name of ["typecheck", "lint", "check", "build"]) {
    if (scripts[name]) return `${pm} run ${name}`;
  }
  return null;
}

async function detectPackageManager(root: string, files: string[]): Promise<string> {
  if (has(files, "pnpm-lock.yaml") && (await commandExists("pnpm"))) return "pnpm";
  if (has(files, "yarn.lock") && (await commandExists("yarn"))) return "yarn";
  if ((has(files, "bun.lockb") || has(files, "bun.lock")) && (await commandExists("bun"))) return "bun";
  return "npm";
}

async function detectPython(root: string, files: string[], testFiles: string[]): Promise<TestPlan> {
  const evidence: string[] = [];
  let pytestConfigured = false;

  if (has(files, "pytest.ini") || has(files, "conftest.py") || has(files, "tox.ini")) {
    pytestConfigured = true;
    evidence.push(files.find((f) => f === "pytest.ini" || f === "conftest.py" || f === "tox.ini") ?? "pytest config");
  }
  if (has(files, "pyproject.toml")) {
    evidence.push("pyproject.toml");
    try {
      const raw = await readTextCapped(path.join(root, "pyproject.toml"), 100_000);
      if (/\[tool\.pytest/.test(raw.text) || /pytest/.test(raw.text)) pytestConfigured = true;
    } catch {
      // ignore
    }
  }
  if (testFiles.some((file) => file.endsWith(".py"))) pytestConfigured = true;

  const venvPython = await detectVenvPython(root);
  const python = venvPython ?? (await detectPythonBinary());
  const prefix = python.includes("/") || python.includes("\\") ? `"${python}"` : python;

  let installCommand: string | null = null;
  let installRequired = false;
  if (venvPython) {
    evidence.push("virtualenv detected");
    if (has(files, "requirements.txt")) {
      installCommand = `${prefix} -m pip install -q -r requirements.txt`;
      installRequired = true;
    } else if (has(files, "pyproject.toml")) {
      installCommand = `${prefix} -m pip install -q -e .`;
      installRequired = true;
    }
  }

  if (pytestConfigured) {
    return {
      ecosystem: "python",
      command: `${prefix} -m pytest -q`,
      installCommand: installCommand ?? undefined,
      installRequired,
      evidence,
      testFiles,
      confidence: evidence.includes("pyproject.toml") || has(files, "pytest.ini") ? "high" : "medium",
    };
  }

  if (hasPrefix(files, "tests/")) {
    return {
      ecosystem: "python",
      command: `${prefix} -m unittest discover -s tests -q`,
      installCommand: installCommand ?? undefined,
      installRequired,
      evidence: [...evidence, "tests/ directory"],
      testFiles,
      confidence: "low",
    };
  }

  return {
    ecosystem: "python",
    command: null,
    installCommand: installCommand ?? undefined,
    installRequired,
    evidence,
    testFiles,
    confidence: "none",
  };
}

async function detectVenvPython(root: string): Promise<string | null> {
  const candidates =
    process.platform === "win32"
      ? [".venv/Scripts/python.exe", "venv/Scripts/python.exe", "env/Scripts/python.exe"]
      : [".venv/bin/python", "venv/bin/python", "env/bin/python"];
  for (const relative of candidates) {
    const absolute = path.join(root, relative);
    try {
      const { access } = await import("node:fs/promises");
      await access(absolute);
      return absolute;
    } catch {
      // continue
    }
  }
  return null;
}

async function detectPythonBinary(): Promise<string> {
  if (await commandExists("python", ["--version"])) return "python";
  if (await commandExists("python3", ["--version"])) return "python3";
  return "python";
}

function guessEcosystem(files: string[]): Ecosystem {
  if (has(files, "package.json")) return "node";
  if (has(files, "go.mod")) return "go";
  if (has(files, "Cargo.toml")) return "rust";
  if (has(files, "pyproject.toml") || has(files, "requirements.txt") || has(files, "setup.py")) return "python";
  if (has(files, "pom.xml")) return "java-maven";
  if (has(files, "build.gradle") || has(files, "build.gradle.kts")) return "java-gradle";
  if (has(files, "Gemfile")) return "ruby";
  if (has(files, "composer.json")) return "php";
  return "unknown";
}

const DOCKER_IMAGES: Record<Ecosystem, string | undefined> = {
  node: "node:22-bookworm",
  python: "python:3.12-bookworm",
  go: "golang:1.23-bookworm",
  rust: "rust:1.83-bookworm",
  "java-maven": "maven:3.9-eclipse-temurin-21",
  "java-gradle": "gradle:8.10-jdk21",
  ruby: "ruby:3.3-bookworm",
  php: "php:8.3-cli",
  dotnet: "mcr.microsoft.com/dotnet/sdk:8.0",
  unknown: undefined,
};

export function dockerImageFor(plan: TestPlan, override?: string): string | undefined {
  return override ?? DOCKER_IMAGES[plan.ecosystem];
}
