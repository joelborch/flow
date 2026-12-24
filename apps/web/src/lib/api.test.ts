// @vitest-environment happy-dom
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

describe("API session recovery", () => {
  const replace = vi.fn();

  beforeEach(() => {
    replace.mockReset();
    vi.resetModules();
    vi.stubGlobal("window", { location: { href: "https://flow.example.com/settings?tab=api-keys", replace } });
    localStorage.setItem("flow.boot", "cached");
    localStorage.setItem("flow.me", "cached");
  });

  afterEach(() => {
    localStorage.clear();
    sessionStorage.clear();
    vi.unstubAllGlobals();
  });

  /** A freshly loaded client whose every request gets this answer. */
  async function clientAnswering(status: number, body: unknown) {
    vi.stubGlobal("fetch", vi.fn().mockResolvedValue(new Response(JSON.stringify(body), { status })));
    return (await import("./api.js")).api;
  }

  it("clears caches and reauthenticates through Access on the first 401", async () => {
    const api = await clientAnswering(401, { error: "Access token expired" });

    await expect(api.me()).rejects.toMatchObject({
      status: 401,
      message: "Session expired, redirecting to login",
    });

    expect(localStorage.getItem("flow.boot")).toBeNull();
    expect(localStorage.getItem("flow.me")).toBeNull();
    expect(sessionStorage.getItem("flow.auth-retry")).not.toBeNull();
    expect(replace).toHaveBeenCalledWith(
      "/cdn-cgi/access/logout?returnTo=https%3A%2F%2Fflow.example.com%2Fsettings%3Ftab%3Dapi-keys"
    );
  });

  it("shows the setup steps instead of redirecting when sign-in isn't configured", async () => {
    const fetchMock = vi.fn(async (url: string) =>
      url === "/api/setup"
        ? new Response(JSON.stringify({ signIn: "unconfigured" }), { status: 200 })
        : new Response(JSON.stringify({ error: "unauthenticated" }), { status: 401 })
    );
    vi.stubGlobal("fetch", fetchMock);
    const { api } = await import("./api.js");
    const { setupNeeded } = await import("./setup.js");

    await expect(api.me()).rejects.toMatchObject({ status: 401 });
    await expect(api.me()).rejects.toMatchObject({ status: 401 });
    expect(setupNeeded.value).toBe(true);
    expect(replace).not.toHaveBeenCalled();
    // Asked once per page load, however many requests 401.
    expect(fetchMock.mock.calls.filter(([url]) => url === "/api/setup")).toHaveLength(1);
    expect(localStorage.getItem("flow.boot")).toBe("cached");
  });

  it("surfaces the server error instead of looping after a recent retry", async () => {
    sessionStorage.setItem("flow.auth-retry", String(Date.now()));
    const message = "Access token audience does not match";
    const api = await clientAnswering(401, { error: message });

    await expect(api.me()).rejects.toMatchObject({ status: 401, message });
    expect(replace).not.toHaveBeenCalled();
  });

  it("leaves the page alone when a background fetch opts out of the redirect", async () => {
    const message = "Access token expired";
    const api = await clientAnswering(401, { error: message });

    await expect(api.taskDetail("tk_1", { authRedirect: false })).rejects.toMatchObject({ status: 401, message });
    expect(replace).not.toHaveBeenCalled();
    expect(localStorage.getItem("flow.boot")).toBe("cached");
  });

  it("clears the retry guard after a successful request", async () => {
    sessionStorage.setItem("flow.auth-retry", String(Date.now()));
    const api = await clientAnswering(200, { user: { id: "us_avery", email: "avery@example.com" } });

    await api.me();

    expect(sessionStorage.getItem("flow.auth-retry")).toBeNull();
  });
});
