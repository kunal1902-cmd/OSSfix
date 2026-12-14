const secrets = new Set<string>();

/** Register a value that must never appear in logs, artifacts or diffs. */
export function registerSecret(value: string | undefined | null): void {
  if (!value) return;
  if (value.length < 6) return;
  secrets.add(value);
}

export function clearSecrets(): void {
  secrets.clear();
}

function knownSecretValues(): string[] {
  // Longest first so partial overlaps are replaced safely.
  return [...secrets].filter((s) => s.length >= 6).sort((a, b) => b.length - a.length);
}

const GENERIC_PATTERNS: Array<[RegExp, string]> = [
  // GitHub tokens: ghp_, gho_, ghu_, ghs_, ghr_, github_pat_
  [/\b(?:gh[pousr]_[A-Za-z0-9]{20,}|github_pat_[A-Za-z0-9_]{20,})\b/g, "[REDACTED_GITHUB_TOKEN]"],
  // Provider API keys
  [/\bsk-(?:ant-|or-)?[A-Za-z0-9_-]{20,}\b/g, "[REDACTED_API_KEY]"],
  [/\bAIza[0-9A-Za-z_-]{30,}\b/g, "[REDACTED_GOOGLE_KEY]"],
  [/\bAKIA[0-9A-Z]{16}\b/g, "[REDACTED_AWS_KEY]"],
  [/\bxox[abprs]-[A-Za-z0-9-]{10,}\b/g, "[REDACTED_SLACK_TOKEN]"],
  // Private keys
  [
    /-----BEGIN (?:RSA |EC |OPENSSH |PGP |DSA )?PRIVATE KEY-----[\s\S]{0,8000}?-----END (?:RSA |EC |OPENSSH |PGP |DSA )?PRIVATE KEY-----/g,
    "[REDACTED_PRIVATE_KEY]",
  ],
  // JWTs
  [/\beyJ[A-Za-z0-9_-]{8,}\.[A-Za-z0-9_-]{8,}\.[A-Za-z0-9_-]{8,}\b/g, "[REDACTED_JWT]"],
  // Basic auth in URLs
  [/(https?:\/\/)([^/\s:@]+):([^/\s@]+)@/g, "$1$2:[REDACTED]@"],
];

/** Remove registered secrets and well-known credential shapes from text. */
export function redact(text: string): string {
  if (!text) return text;
  let out = text;
  for (const secret of knownSecretValues()) {
    out = out.split(secret).join("[REDACTED]");
  }
  for (const [pattern, replacement] of GENERIC_PATTERNS) {
    out = out.replace(pattern, replacement);
  }
  return out;
}

export interface SecretFinding {
  rule: string;
  preview: string;
}

/**
 * Scan untrusted content (a repository diff or issue text) for credentials.
 * Deliberately stricter than `redact`: anything that smells like a key blocks
 * publication instead of being silently masked.
 */
const SCAN_RULES: Array<{ name: string; pattern: RegExp }> = [
  { name: "github-token", pattern: /\b(?:gh[pousr]_[A-Za-z0-9]{20,}|github_pat_[A-Za-z0-9_]{20,})\b/ },
  { name: "aws-access-key", pattern: /\bAKIA[0-9A-Z]{16}\b/ },
  { name: "private-key", pattern: /-----BEGIN (?:RSA |EC |OPENSSH |PGP |DSA )?PRIVATE KEY-----/ },
  { name: "provider-api-key", pattern: /\bsk-(?:ant-|or-)?[A-Za-z0-9_-]{24,}\b/ },
  { name: "google-api-key", pattern: /\bAIza[0-9A-Za-z_-]{30,}\b/ },
  { name: "slack-token", pattern: /\bxox[abprs]-[A-Za-z0-9-]{10,}\b/ },
  { name: "jwt", pattern: /\beyJ[A-Za-z0-9_-]{10,}\.[A-Za-z0-9_-]{10,}\.[A-Za-z0-9_-]{10,}\b/ },
  {
    name: "assigned-credential",
    pattern: /\b(?:api[_-]?key|secret|password|passwd|access[_-]?token|auth[_-]?token)\s*[:=]\s*["'][^"'\s]{16,}["']/i,
  },
  {
    name: "dotenv-value",
    // KEY=<long opaque value> on its own line
    pattern: /^[A-Z][A-Z0-9_]{2,}(?:_KEY|_SECRET|_TOKEN|_PASSWORD)\s*=\s*[^\s#]{16,}$/m,
  },
];

export function scanForSecrets(text: string): SecretFinding[] {
  if (!text) return [];
  const findings: SecretFinding[] = [];
  for (const rule of SCAN_RULES) {
    const match = rule.pattern.exec(text);
    if (!match) continue;
    const value = match[0];
    const preview = value.length <= 12 ? value : `${value.slice(0, 6)}…${value.slice(-4)}`;
    findings.push({ rule: rule.name, preview: redact(preview) });
  }
  return findings;
}
