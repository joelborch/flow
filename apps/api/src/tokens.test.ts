import { describe, expect, it } from "vitest";
import {
  TOKEN_PREFIX,
  base64UrlDecode,
  base64UrlEncode,
  generateApiToken,
  sha256Hex,
  looksLikeApiToken,
  parseBearer,
} from "./tokens.js";
import { validateClaims, AccessJwtError, normalizeTeamDomain } from "./access-jwt.js";

describe("base64url", () => {
  it("round-trips arbitrary bytes", () => {
    const bytes = new Uint8Array([0, 1, 2, 250, 251, 252, 253, 254, 255]);
    expect([...base64UrlDecode(base64UrlEncode(bytes))]).toEqual([...bytes]);
  });

  it("emits no padding and no url-unsafe characters", () => {
    for (let len = 1; len <= 34; len++) {
      const bytes = new Uint8Array(len).fill(255);
      const encoded = base64UrlEncode(bytes);
      expect(encoded).not.toMatch(/[+/=]/);
    }
  });
});

describe("generateApiToken", () => {
  it("is prefixed and long enough to pass the cheap pre-filter", () => {
    const token = generateApiToken();
    expect(token.startsWith(TOKEN_PREFIX)).toBe(true);
    // 32 bytes -> 43 base64url chars, no padding.
    expect(token.length).toBe(TOKEN_PREFIX.length + 43);
    expect(looksLikeApiToken(token)).toBe(true);
  });

  it("does not repeat", () => {
    const tokens = new Set(Array.from({ length: 200 }, () => generateApiToken()));
    expect(tokens.size).toBe(200);
  });

  // Inbound-webhook tokens are minted by the DO under its own prefix and must
  // never satisfy the api-key pre-filter.
  it.each(["inb_Yk3vQ8mLp2ZxW9nR4tJ7bH5cF1dG6sA0eK", "flow_short", ""])(
    "rejects a credential that is not a workspace api key: %j",
    (credential) => {
      expect(looksLikeApiToken(credential)).toBe(false);
    }
  );
});

describe("sha256Hex", () => {
  it("matches a known sha256 vector", async () => {
    // sha256("abc")
    expect(await sha256Hex("abc")).toBe(
      "ba7816bf8f01cfea414140de5dae2223b00361a396177a9cb410ff61f20015ad"
    );
  });

  it("is 64 lowercase hex chars", async () => {
    expect(await sha256Hex(generateApiToken())).toMatch(/^[0-9a-f]{64}$/);
  });

  it("is stable for the same token and different across tokens", async () => {
    const token = generateApiToken();
    expect(await sha256Hex(token)).toBe(await sha256Hex(token));
    expect(await sha256Hex(token)).not.toBe(await sha256Hex(generateApiToken()));
  });

  it("is sensitive to a single-character change", async () => {
    expect(await sha256Hex("flow_aaaa")).not.toBe(await sha256Hex("flow_aaab"));
  });
});

describe("parseBearer", () => {
  it.each([
    ["extracts the credential", "Bearer flow_abc", "flow_abc"],
    ["tolerates extra whitespace", "  bearer   flow_abc  ", "flow_abc"],
    ["is case-insensitive on the scheme", "BEARER flow_abc", "flow_abc"],
    ["is null for a missing header", undefined, null],
    ["is null for a null header", null, null],
    ["is null for an empty header", "", null],
    ["is null for another scheme", "Basic dXNlcjpwYXNz", null],
    ["is null for a scheme with no credential", "Bearer", null],
    ["is null for a scheme with only spaces after it", "Bearer    ", null],
  ])("%s", (_what, header, credential) => {
    expect(parseBearer(header)).toBe(credential);
  });
});

describe("normalizeTeamDomain", () => {
  it.each(["https://acme.cloudflareaccess.com/", "acme.cloudflareaccess.com"])(
    "strips scheme and trailing slashes from %s",
    (domain) => {
      expect(normalizeTeamDomain(domain)).toBe("acme.cloudflareaccess.com");
    }
  );

  it("rejects an unset value rather than fetching a bogus URL", () => {
    expect(() => normalizeTeamDomain("   ")).toThrow(AccessJwtError);
  });
});

describe("validateClaims", () => {
  const team = "acme.cloudflareaccess.com";
  const aud = "deadbeef";
  const now = 1_800_000_000_000; // fixed clock
  const nowS = Math.floor(now / 1000);
  const validate = (over: Record<string, unknown>) =>
    validateClaims(
      {
        aud: [aud],
        iss: `https://${team}`,
        email: "Alice@Example.com",
        sub: "u1",
        exp: nowS + 600,
        iat: nowS - 10,
        ...over,
      },
      team,
      aud,
      now
    );

  // The email always comes back lowercased.
  it.each([
    ["a well-formed token", {}],
    ["a string aud as well as an array", { aud }],
    ["a trailing slash on the issuer", { iss: `https://${team}/` }],
    // 30s past exp is within the 60s skew allowance.
    ["a small clock skew past exp", { exp: nowS - 30 }],
  ])("accepts %s", (_what, over) => {
    expect(validate(over)).toEqual({ email: "alice@example.com", aud: [aud] });
  });

  it.each([
    ["minted for a different application", { aud: ["other"] }, /audience does not match/],
    ["from a different team domain", { iss: "https://evil.cloudflareaccess.com" }, /is not https:\/\/acme/],
    ["that has expired", { exp: nowS - 3600 }, /has expired/],
    ["with no exp at all", { exp: undefined }, /no exp claim/],
    ["that is not yet valid", { nbf: nowS + 3600 }, /not valid yet/],
    // Service tokens are not users.
    ["with no email", { email: undefined }, /no email claim/],
  ])("rejects a token %s", (_what, over, reason) => {
    expect(() => validate(over)).toThrow(reason);
  });
});
