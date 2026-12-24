import { Hono } from "hono";
import { requireAuth } from "../auth.js";
import { workspace } from "../do.js";
import type { AppEnv } from "../env.js";
import { readInput } from "../errors.js";
import { QueryArgs } from "../mcp/schemas.js";

export const queryRoutes = new Hono<AppEnv>();

queryRoutes.post("/query", async (c) => {
  // Open to every signed-in user. The DO scopes the views to what this caller
  // can see, and caps a member's rows and queries per minute, since one heavy
  // query holds the single DO for everyone.
  const auth = requireAuth(c);
  const { sql, maxRows } = await readInput(c, QueryArgs);
  const started = Date.now();
  const result = await workspace(c.env).runQuery(sql, maxRows, auth.user.id);
  return c.json({ ...result, rowCount: result.rows.length, ms: Date.now() - started });
});
