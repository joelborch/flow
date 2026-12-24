import { describe, expect, it, vi } from "vitest";
import { isPublicPath, signInMode } from "./auth.js";
import type { Env } from "./env.js";

// GET /api/setup tells the web app whether sign-in is configured, so a fresh
// deploy shows its setup steps instead of redirecting to an Access login that
// doesn't exist on that hostname. The entrypoint pulls in the DO class, whose
// base class only exists in workerd.
vi.mock("cloudflare:workers", () => ({
  DurableObject: class {},
  WorkerEntrypoint: class {},
}));

const AUD = "a".repeat(64);

const TEAM = "acme.cloudflareaccess.com";

describe("signInMode", () => {
  it.each([
    ["access", "a real team domain and AUD", { ACCESS_TEAM_DOMAIN: TEAM, ACCESS_AUD: AUD }],
    [
      "access",
      "padded or upper-case values",
      { ACCESS_TEAM_DOMAIN: " Acme.CloudflareAccess.com ", ACCESS_AUD: ` ${AUD.toUpperCase()} ` },
    ],
    ["unconfigured", "a fresh deploy's empty values", { ACCESS_TEAM_DOMAIN: "", ACCESS_AUD: "" }],
    [
      "unconfigured",
      "the placeholder team",
      { ACCESS_TEAM_DOMAIN: "your-team.cloudflareaccess.com", ACCESS_AUD: AUD },
    ],
    ["unconfigured", "a missing AUD", { ACCESS_TEAM_DOMAIN: TEAM, ACCESS_AUD: "" }],
    ["unconfigured", "a domain that isn't an Access team", { ACCESS_TEAM_DOMAIN: "acme.example.com", ACCESS_AUD: AUD }],
    ["unconfigured", "an AUD that isn't hex", { ACCESS_TEAM_DOMAIN: TEAM, ACCESS_AUD: "not-hex" }],
    ["dev", "DEV_NO_AUTH, whatever Access says", { ACCESS_TEAM_DOMAIN: "", ACCESS_AUD: "", DEV_NO_AUTH: "true" }],
  ])("is %s for %s", (mode, _what, env) => {
    expect(signInMode(env)).toBe(mode);
  });
});

describe("GET /api/setup", () => {
  it("is public and answers with one word", async () => {
    expect(isPublicPath("/api/setup")).toBe(true);
    const { default: worker } = await import("./index.js");
    const env = { ACCESS_TEAM_DOMAIN: "", ACCESS_AUD: "", ASSETS: { fetch: vi.fn() } } as unknown as Env;
    const res = await worker.fetch(new Request("https://flow.example.com/api/setup"), env, {} as ExecutionContext);
    expect(res.status).toBe(200);
    expect(await res.json()).toEqual({ signIn: "unconfigured" });
  });
});
