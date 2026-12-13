import { afterEach, describe, expect, it } from "vitest";
import { clearSecrets, redact, registerSecret, scanForSecrets } from "../../src/util/secrets.js";

afterEach(() => clearSecrets());

describe("scanForSecrets", () => {
  it("detects GitHub tokens", () => {
    const findings = scanForSecrets("token = 'ghp_abcdefghijklmnopqrstuvwxyz0123456789'");
    expect(findings.map((finding) => finding.rule)).toContain("github-token");
  });

  it("detects AWS access keys and private keys", () => {
    expect(scanForSecrets("AKIAIOSFODNN7EXAMPLE").map((f) => f.rule)).toContain("aws-access-key");
    expect(
      scanForSecrets("-----BEGIN RSA PRIVATE KEY-----\nabc\n-----END RSA PRIVATE KEY-----").map((f) => f.rule),
    ).toContain("private-key");
  });

  it("detects assigned credentials and dotenv values", () => {
    expect(scanForSecrets('api_key = "0123456789abcdef0123456789abcdef"').length).toBeGreaterThan(0);
    expect(scanForSecrets("STRIPE_SECRET=abcdefghijklmnopqrstuvwxyz123456").map((f) => f.rule)).toContain(
      "dotenv-value",
    );
  });

  it("leaves ordinary code alone", () => {
    expect(scanForSecrets("const password = userInput;\nif (password.length < 8) throw new Error();")).toEqual([]);
  });
});

describe("redact", () => {
  it("masks registered secrets", () => {
    registerSecret("super-secret-value-123");
    expect(redact("the value is super-secret-value-123")).toBe("the value is [REDACTED]");
  });

  it("masks well-known credential shapes", () => {
    const masked = redact("Authorization: ghp_abcdefghijklmnopqrstuvwxyz0123456789");
    expect(masked).not.toContain("ghp_abcdefghijklmnopqrstuvwxyz0123456789");
    expect(masked).toContain("[REDACTED");
  });

  it("masks basic auth in URLs", () => {
    expect(redact("https://user:password@example.com/x")).not.toContain(":password@");
  });
});
