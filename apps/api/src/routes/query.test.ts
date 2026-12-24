import { describe, expect, it, vi } from "vitest";
import type { Role } from "@flow/shared";
import { queryRoutes } from "./query.js";
import { apiClient, errorOf } from "./testkit.js";

// POST /api/query is open to every signed-in user and passes the caller's id to
// the DO, which scopes the views and rate-limits members. The SQL gate and the
// scoping are tested in packages/core/src/query.test.ts; here the DO is a stub.

const post = (role: Role, runQuery: () => Promise<unknown>, body: unknown) =>
  apiClient(role, queryRoutes, { runQuery })("POST", "/api/query", body);

describe("POST /api/query", () => {
  it.each<Role>(["owner", "admin", "member"])("runs for an %s as that user, defaulting maxRows to 200", async (role) => {
    const runQuery = vi.fn(async () => ({ columns: ["n"], rows: [[2]], truncated: false }));
    const res = await post(role, runQuery, { sql: "SELECT count(*) AS n FROM tasks_v" });
    expect(res.status).toBe(200);
    expect(runQuery).toHaveBeenCalledWith("SELECT count(*) AS n FROM tasks_v", 200, `us_${role}`);
    const body = (await res.json()) as Record<string, unknown>;
    expect(body).toMatchObject({ columns: ["n"], rows: [[2]], truncated: false, rowCount: 1 });
    expect(typeof body.ms).toBe("number");
  });

  it.each([
    ["a missing sql", {}],
    ["an out-of-range maxRows", { sql: "SELECT 1", maxRows: 5000 }],
  ])("422s %s", async (_what, body) => {
    expect((await post("owner", vi.fn(), body)).status).toBe(422);
  });

  it.each([
    ["a member's spent budget", 429, "too many queries: members may run 30 a minute; try again in 12s"],
    ["a refusal", 422, `"tasks" is a base table and isn't queryable; use the views (tasks_v)`],
  ])("passes %s through as a readable %i", async (_what, status, message) => {
    const runQuery = vi.fn().mockRejectedValue(new Error(message));
    const res = await post("member", runQuery, { sql: "SELECT * FROM tasks" });
    expect(res.status).toBe(status);
    expect(await errorOf(res)).toContain(message);
  });
});
