import { Hono } from "hono";
import { vi, type Mock } from "vitest";
import type { Actor, Role, User } from "@flow/shared";
import type { AppEnv, AuthContext, Env } from "../env.js";
import { onError } from "../errors.js";

export function testUser(role: Role): User {
  return {
    id: `us_${role}`,
    email: `${role}@example.com`,
    name: role,
    role,
    deactivated: false,
    createdAt: 1_700_000_000_000,
  };
}

export function authOf(role: Role, via: Actor["via"] = "api"): AuthContext {
  return {
    user: testUser(role),
    apiKey: null,
    actor: { userId: `us_${role}`, via, apiKeyId: null, automationRuleId: null },
  };
}

export function authedApp(auth: AuthContext | Role, router: Hono<AppEnv>): Hono<AppEnv> {
  const resolved = typeof auth === "string" ? authOf(auth) : auth;
  const app = new Hono<AppEnv>();
  app.onError(onError);
  app.use("*", async (c, next) => {
    c.set("auth", resolved);
    return next();
  });
  app.route("/api", router);
  return app;
}

export function workspaceEnv(stub: unknown, extra: Record<string, unknown> = {}): Env {
  return {
    WORKSPACE: { idFromName: () => ({}), get: () => stub },
    ...extra,
  } as unknown as Env;
}

type SendJson = (method: string, path: string, body?: unknown) => Promise<Response>;

/**
 * One router's real routes, signed in as `auth` over a stubbed DO. A string
 * body goes out as it is, so a test can send malformed JSON.
 */
export function apiClient(
  auth: AuthContext | Role,
  router: Hono<AppEnv>,
  stub: unknown,
  vars: Record<string, unknown> = {}
): SendJson {
  const app = authedApp(auth, router);
  const env = workspaceEnv(stub, vars);
  return async (method, path, body) =>
    app.request(
      path,
      {
        method,
        headers: { "Content-Type": "application/json" },
        body: typeof body === "string" ? body : JSON.stringify(body),
      },
      env
    );
}

/** The sentence in an `{ error }` response. */
export async function errorOf(res: Response): Promise<string> {
  const { error } = (await res.json()) as { error: string };
  return error;
}

export const executionContext = {
  waitUntil: () => undefined,
  passThroughOnException: () => undefined,
  props: {},
} as unknown as ExecutionContext;

/** Keep an expected log line out of the test output; restored by `vi.restoreAllMocks`. */
export function muteConsole(method: "log" | "warn" | "error") {
  return vi.spyOn(console, method).mockImplementation(() => undefined);
}

/** Vars for a deployment that really sends mail, with the binding's `send` recorded. */
export function liveEmailEnv(over: Record<string, unknown> = {}): { env: Env; send: Mock } {
  const send = vi.fn().mockResolvedValue(undefined);
  const env = {
    EMAIL_DRY_RUN: "false",
    EMAIL_FROM: "flow@mail.acme-ops.com",
    APP_HOSTNAME: "flow.example.com",
    SEND_EMAIL: { send },
    ...over,
  } as unknown as Env;
  return { env, send };
}

type FakeMessage = { body: unknown; attempts: number; ack: Mock; retry: Mock };

export function fakeMessage(body: unknown, attempts = 1): FakeMessage {
  return { body, attempts, ack: vi.fn(), retry: vi.fn() };
}

export function fakeBatch(messages: FakeMessage[], queue = "flow-side-effects"): MessageBatch {
  return { queue, messages } as unknown as MessageBatch;
}
