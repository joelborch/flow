import { beforeEach, describe, expect, it, vi } from "vitest";
import type { Role } from "@flow/shared";
import { adminRoutes } from "./admin.js";
import { apiClient, errorOf } from "./testkit.js";

const status = {
  lastSuccessAt: 1_758_690_000_000,
  lastSuccess: { key: "backups/2026-09-24.ndjson.gz", rows: 1234, bytes: 56_789 },
  lastFailureAt: 1_758_600_000_000,
  lastFailureError: "R2 put failed: 503",
  stale: false,
};

const stub = { getBackupStatus: vi.fn(), runBackupNow: vi.fn(), getAuditLog: vi.fn() };
const as = (role: Role) => apiClient(role, adminRoutes, stub);

beforeEach(() => {
  vi.resetAllMocks();
  stub.getBackupStatus.mockResolvedValue(status);
  stub.runBackupNow.mockResolvedValue(status.lastSuccess);
  stub.getAuditLog.mockResolvedValue({ entries: [], nextBefore: null });
});

describe("GET /admin/backup", () => {
  it("gives admins the full status, including the error and object key /api/health leaves out", async () => {
    const res = await as("owner")("GET", "/api/admin/backup");
    expect(res.status).toBe(200);
    expect(await res.json()).toEqual(status);

    const trigger = await as("owner")("POST", "/api/admin/backup");
    expect(trigger.status).toBe(200);
    expect(stub.runBackupNow).toHaveBeenCalledOnce();
  });

  it.each(["GET", "POST"])("refuses a member's %s without touching the backup", async (method) => {
    expect((await as("member")(method, "/api/admin/backup")).status).toBe(403);
    expect(stub.getBackupStatus).not.toHaveBeenCalled();
    expect(stub.runBackupNow).not.toHaveBeenCalled();
  });
});

// GET /api/audit is workspace-wide history — every space, every actor — so it
// carries the same owner/admin gate as the routes that shape the workspace.
// The gate under test is requireAdmin, not the audit walk itself.
describe("GET /api/audit — admin gate", () => {
  it("403s a member, naming the role and the requirement", async () => {
    const res = await as("member")("GET", "/api/audit");
    expect(res.status).toBe(403);
    const error = await errorOf(res);
    expect(error).toContain("owner or admin");
    expect(error).toContain("member");
  });

  it.each<Role>(["owner", "admin"])("still serves an %s", async (role) => {
    const res = await as(role)("GET", "/api/audit");
    expect(res.status).toBe(200);
    expect(await res.json()).toEqual({ entries: [], cursor: null });
  });
});
