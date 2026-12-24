import { beforeEach, describe, expect, it, vi } from "vitest";
import { AccessJwtError } from "./access-jwt.js";
import { Hono } from "hono";
import type { ApiKey } from "@flow/shared";
import type { AppEnv, Env } from "./env.js";
import { onError } from "./errors.js";
import { errorOf, testUser } from "./routes/testkit.js";
import { generateApiToken } from "./tokens.js";

// The CSRF gate on ambient browser credentials. JWT verification and the DO
// are stubbed: what is under test is which requests reach them at all.

const mocks = vi.hoisted(() => ({
  verifyAccessJwt: vi.fn(),
  resolveMemberEmail: vi.fn(),
  resolveApiKey: vi.fn(),
}));

vi.mock("./access-jwt.js", async (importOriginal) => ({
  ...(await importOriginal<typeof import("./access-jwt.js")>()),
  verifyAccessJwt: mocks.verifyAccessJwt,
}));
vi.mock("./do.js", () => ({
  findUserByEmail: mocks.resolveMemberEmail,
  resolveMemberEmail: mocks.resolveMemberEmail,
  findApiKeyByName: async () => null,
  workspace: () => ({ resolveApiKey: mocks.resolveApiKey }),
}));

import { authMiddleware } from "./auth.js";

const ORIGIN = "https://flow.example.com";
const EVIL = { Origin: "https://evil.example" };
const COOKIE = { Cookie: "CF_Authorization=header.payload.sig" };
const ASSERTION = { "Cf-Access-Jwt-Assertion": "header.payload.sig" };
const OAUTH_BEARER = { Authorization: "Bearer oauth:test-only-opaque-token" };
const OAUTH = { ...OAUTH_BEARER, ...ASSERTION };
const API_KEY = { Authorization: `Bearer ${generateApiToken()}` };

const user = testUser("admin");
const key: ApiKey = {
  id: "ak_1",
  userId: user.id,
  name: "script",
  tokenHash: "0".repeat(64),
  createdAt: 1_700_000_000_000,
  lastUsedAt: null,
  revokedAt: null,
  canEmailRequesters: false,
};

const env = {
  ACCESS_TEAM_DOMAIN: "team.cloudflareaccess.com",
  ACCESS_AUD: "aud",
  OWNER_EMAIL: user.email,
} as unknown as Env;

const app = new Hono<AppEnv>();
app.onError(onError);
app.use("/api/*", authMiddleware);
app.use("/mcp", authMiddleware);
app.use("/mcp/*", authMiddleware);
for (const path of ["/api/automations", "/mcp", "/mcp/oauth"]) {
  app.all(path, (c) => c.json({ ok: true, via: c.get("auth").actor.via }));
}
app.all("/api/inbound/:token", (c) => c.json({ ok: true }));

const send = async (
  path: string,
  headers: Record<string, string> = {},
  vars: Partial<Env> = {},
  method = "POST"
) =>
  app.request(
    `${ORIGIN}${path}`,
    { method, headers, body: method === "GET" ? undefined : "{}" },
    { ...env, ...vars }
  );

beforeEach(() => {
  vi.resetAllMocks();
  mocks.verifyAccessJwt.mockResolvedValue({ email: user.email });
  mocks.resolveMemberEmail.mockResolvedValue(user);
  mocks.resolveApiKey.mockResolvedValue({ user, key });
});

describe("authMiddleware — opt-in Managed OAuth on MCP only", () => {
  const ENABLED = { MCP_ACCESS_OAUTH_ENABLED: "true", MCP_ACCESS_AUD: "mcp-audience" };
  const oauth = (headers: Record<string, string>) => send("/mcp/oauth", headers, ENABLED);

  // Access may strip the OAuth bearer before forwarding, so the signed
  // assertion alone has to be enough.
  it.each([
    ["the OAuth bearer and the Access assertion", OAUTH],
    ["the signed assertion when Access strips the bearer", ASSERTION],
  ])("resolves the workspace user without an API key from %s", async (_what, headers) => {
    const res = await oauth(headers);
    expect(res.status).toBe(200);
    expect(await res.json()).toEqual({ ok: true, via: "mcp" });
    expect(mocks.verifyAccessJwt).toHaveBeenCalledWith("header.payload.sig", env.ACCESS_TEAM_DOMAIN, "mcp-audience");
    expect(mocks.resolveMemberEmail).toHaveBeenCalledWith({ ...env, ...ENABLED }, user.email);
    expect(mocks.resolveApiKey).not.toHaveBeenCalled();
  });

  it.each<[string, string, Record<string, string>, Partial<Env>]>([
    ["an anonymous request when Access strips the bearer", "/mcp/oauth", {}, {}],
    ["anything while the flag is unset", "/mcp/oauth", OAUTH, { MCP_ACCESS_OAUTH_ENABLED: undefined }],
    ['anything while the flag is "false"', "/mcp/oauth", OAUTH, { MCP_ACCESS_OAUTH_ENABLED: "false" }],
    ['anything while the flag is "TRUE"', "/mcp/oauth", OAUTH, { MCP_ACCESS_OAUTH_ENABLED: "TRUE" }],
    ["OAuth credentials on REST", "/api/automations", OAUTH, {}],
    ["OAuth credentials on the original /mcp", "/mcp", OAUTH, {}],
    ["OAuth without its own application audience", "/mcp/oauth", OAUTH, { MCP_ACCESS_AUD: "" }],
    ["a browser cookie or token prefix without the assertion", "/mcp/oauth", { ...OAUTH_BEARER, ...COOKIE }, {}],
  ])("401s %s, before any JWT is verified", async (_what, path, headers, vars) => {
    const res = await send(path, headers, { ...ENABLED, ...vars });
    expect(res.status).toBe(401);
    expect(mocks.verifyAccessJwt).not.toHaveBeenCalled();
    expect(mocks.resolveMemberEmail).not.toHaveBeenCalled();
  });

  it.each([
    ["with a bearer", OAUTH],
    ["without a bearer", ASSERTION],
  ])("rejects an invalid or expired assertion %s", async (_what, headers) => {
    mocks.verifyAccessJwt.mockRejectedValueOnce(new AccessJwtError("wrong audience or expired assertion"));
    expect((await oauth(headers)).status).toBe(401);
    expect(mocks.resolveMemberEmail).not.toHaveBeenCalled();
  });

  it.each([
    ["a verified identity that is not a workspace member", null],
    ["a deactivated workspace member", { ...user, deactivated: true }],
  ])("rejects %s", async (_what, member) => {
    mocks.resolveMemberEmail.mockResolvedValueOnce(member);
    expect((await oauth(OAUTH)).status).toBe(403);
  });

  it.each<Record<string, string>>([
    { ...OAUTH, ...EVIL },
    { ...OAUTH, Origin: "null" },
    { ...OAUTH, "Sec-Fetch-Site": "cross-site" },
    { ...OAUTH, "Sec-Fetch-Site": "same-site" },
    { ...ASSERTION, ...COOKIE },
  ])("preserves the browser CSRF gate for %j", async (headers) => {
    expect((await oauth(headers)).status).toBe(403);
    expect(mocks.verifyAccessJwt).not.toHaveBeenCalled();
  });

  it("keeps the Claude/CLI API-key path working with OAuth enabled", async () => {
    const res = await send("/mcp", API_KEY, ENABLED);
    expect(res.status).toBe(200);
    expect(mocks.resolveApiKey).toHaveBeenCalled();
    expect(mocks.verifyAccessJwt).not.toHaveBeenCalled();
  });
});

describe("authMiddleware — CSRF gate for cookie and Access-header sessions", () => {
  const fromEvil = `Origin ${EVIL.Origin} is not ${ORIGIN}`;

  it.each<[string, string, Record<string, string>, string]>([
    ["POST", "a cross-origin cookie", { ...COOKIE, ...EVIL }, fromEvil],
    ["PATCH", "a cross-origin cookie", { ...COOKIE, ...EVIL }, fromEvil],
    ["PUT", "a cross-origin cookie", { ...COOKIE, ...EVIL }, fromEvil],
    ["DELETE", "a cross-origin cookie", { ...COOKIE, ...EVIL }, fromEvil],
    ["POST", "a cross-origin Access JWT header", { ...ASSERTION, ...EVIL }, fromEvil],
    ["POST", "the opaque Origin a sandboxed frame sends", { ...COOKIE, Origin: "null" }, "Origin null is not"],
    ["POST", "cross-site without an Origin", { ...COOKIE, "Sec-Fetch-Site": "cross-site" }, "Sec-Fetch-Site"],
    ["POST", "same-site without an Origin", { ...COOKIE, "Sec-Fetch-Site": "same-site" }, "Sec-Fetch-Site"],
    ["POST", "neither Origin nor Sec-Fetch-Site", COOKIE, "Sec-Fetch-Site"],
  ])("403s a %s with %s before the JWT is even verified", async (method, _what, headers, reason) => {
    const res = await send("/api/automations", headers, {}, method);
    expect(res.status).toBe(403);
    const error = await errorOf(res);
    expect(error).toContain("cross-origin request refused");
    expect(error).toContain(reason);
    expect(mocks.verifyAccessJwt).not.toHaveBeenCalled();
  });

  it.each<[string, Record<string, string>, string]>([
    ["a same-origin cookie POST", { ...COOKIE, Origin: ORIGIN }, "POST"],
    ["a cookie POST with Sec-Fetch-Site and no Origin", { ...COOKIE, "Sec-Fetch-Site": "same-origin" }, "POST"],
    ["a same-origin Access JWT header", { ...ASSERTION, Origin: ORIGIN }, "POST"],
    ["a GET, even from a foreign origin", { ...COOKIE, ...EVIL }, "GET"],
  ])("lets %s through", async (_what, headers, method) => {
    const res = await send("/api/automations", headers, {}, method);
    expect(res.status).toBe(200);
    expect(await res.json()).toEqual({ ok: true, via: "ui" });
  });
});

describe("authMiddleware — credentials the gate leaves alone", () => {
  it.each<[string, string, Record<string, string>, string]>([
    ["a bearer api key POST from a foreign origin", "/api/automations", { ...API_KEY, ...EVIL }, "api"],
    ["a bearer api key POST with no origin at all", "/api/automations", API_KEY, "api"],
    ["a bearer api key through /mcp even with a stray cookie", "/mcp", { ...API_KEY, ...COOKIE }, "mcp"],
  ])("lets %s", async (_what, path, headers, via) => {
    const res = await send(path, headers);
    expect(res.status).toBe(200);
    expect(await res.json()).toEqual({ ok: true, via });
  });

  it("skips /api/inbound/*, which authenticates by its own token", async () => {
    expect((await send("/api/inbound/inb_token", EVIL)).status).toBe(200);
  });

  it("leaves the DEV_NO_AUTH path ungated", async () => {
    expect((await send("/api/automations", EVIL, { DEV_NO_AUTH: "true" })).status).toBe(200);
  });
});
