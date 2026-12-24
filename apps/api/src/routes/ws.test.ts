import { beforeEach, describe, expect, it, vi } from "vitest";
import { Hono } from "hono";
import { WS_USER_HEADER, type AppEnv } from "../env.js";
import { onError } from "../errors.js";
import { authOf, errorOf, workspaceEnv } from "./testkit.js";
import { handleWebSocketUpgrade } from "./ws.js";

const mockResolveAuth = vi.fn();
vi.mock("../auth.js", () => ({
  resolveAuth: (c: unknown) => mockResolveAuth(c),
}));

const APP_ORIGIN = "https://flow.example.com";

describe("GET /ws — WebSocket upgrade origin check", () => {
  const stubFetch = vi.fn();
  const app = new Hono<AppEnv>();
  app.onError(onError);
  app.get("/ws", handleWebSocketUpgrade);

  beforeEach(() => {
    vi.clearAllMocks();
    stubFetch.mockImplementation(async () => new Response("do-upgrade-response"));
    mockResolveAuth.mockResolvedValue(authOf("member", "ui"));
  });

  async function upgrade(host: string, origin: string | null): Promise<Response> {
    // The spoofed identity must never survive the trip to the DO.
    const headers = new Headers({ Upgrade: "websocket", [WS_USER_HEADER]: "us_spoofed" });
    if (origin !== null) headers.set("Origin", origin);
    const env = workspaceEnv({ fetch: stubFetch }, { APP_HOSTNAME: "flow.example.com" });
    return app.fetch(new Request(`${host}/ws`, { headers }), env);
  }

  it.each([
    ["Origin matches https://${APP_HOSTNAME}", APP_ORIGIN, APP_ORIGIN],
    // Dev: Vite on :5173 proxies /ws to the Worker on localhost:8787, so the
    // origin and the host the request arrived on are the same machine.
    ["a localhost Origin reaches the Worker on localhost", "http://localhost:8787", "http://localhost:5173"],
    ["there is no Origin header", APP_ORIGIN, null],
  ])("passes to DO stub when %s", async (_when, host, origin) => {
    const res = await upgrade(host, origin);
    expect(res.status).toBe(200);
    expect(await res.text()).toBe("do-upgrade-response");
    expect(stubFetch).toHaveBeenCalledTimes(1);
    const forwarded = stubFetch.mock.calls[0]![0] as Request;
    expect(forwarded.headers.get(WS_USER_HEADER)).toBe("us_member");
  });

  const crossOrigin = (origin: string) => `cross-origin websocket connection rejected from ${origin}`;

  it.each([
    // The dev origin against the deployed host is the residual CSWSH vector: a
    // page served from the victim's own localhost. Rejected, because the
    // request did not arrive on localhost.
    ["a localhost Origin against the deployed hostname", "http://localhost:5173", crossOrigin("http://localhost:5173")],
    [
      "a lookalike origin that merely suffixes the app hostname",
      `${APP_ORIGIN}.evil.com`,
      crossOrigin(`${APP_ORIGIN}.evil.com`),
    ],
    ["a foreign Origin", "https://evil.attacker.com", crossOrigin("https://evil.attacker.com")],
    ["an invalid Origin header", "not-a-valid-url", "invalid websocket origin header"],
  ])("rejects %s with 403 Forbidden without DO fetch", async (_what, origin, error) => {
    const res = await upgrade(APP_ORIGIN, origin);
    expect(res.status).toBe(403);
    expect(await errorOf(res)).toBe(error);
    expect(stubFetch).not.toHaveBeenCalled();
  });
});
