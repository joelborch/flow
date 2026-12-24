import { Hono } from "hono";
import { z } from "zod";
import { requireAdmin } from "../auth.js";
import { workspace } from "../do.js";
import type { AppEnv } from "../env.js";
import { parseOrThrow } from "../errors.js";
import { suppliedParams } from "./query-params.js";

export const adminRoutes = new Hono<AppEnv>();

// Manual backup trigger. Owner/admin-only maintenance endpoint.
adminRoutes.post("/admin/backup", async (c) => {
  requireAdmin(c);
  const result = await workspace(c.env).runBackupNow();
  return c.json({ ok: true, ...result });
});

// Full backup status, including the last error message and object key that
// the public /api/health deliberately leaves out.
adminRoutes.get("/admin/backup", async (c) => {
  requireAdmin(c);
  return c.json(await workspace(c.env).getBackupStatus());
});

const AuditQuery = z.object({
  /** Which key made the change — the reason the audit trail records key ids. */
  apiKeyId: z.string().min(4).optional(),
  userId: z.string().min(4).optional(),
  /** Entity id, e.g. "tk_abc123". */
  entity: z.string().min(1).optional(),
  /** Mutation name, e.g. "task.update". */
  action: z.string().min(1).optional(),
  before: z.coerce.number().int().nonnegative().optional(),
  after: z.coerce.number().int().nonnegative().optional(),
  limit: z.coerce.number().int().min(1).max(500).default(100),
});

adminRoutes.get("/audit", async (c) => {
  // The audit trail is workspace-wide history — who changed what, everywhere,
  // including spaces a member cannot see. Owner/admin only, like the routes
  // that shape the workspace.
  requireAdmin(c);
  const filter = parseOrThrow(AuditQuery, suppliedParams(c), "audit query params");
  const { entries, nextBefore } = await workspace(c.env).getAuditLog(filter);
  return c.json({ entries, cursor: nextBefore });
});
