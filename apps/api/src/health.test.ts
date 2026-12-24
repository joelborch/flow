import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { BackupStatus } from "@flow/core";
import { HEALTH_CACHE_MS, cachedBackupHealth, resetHealthCache } from "./do.js";
import type { Env } from "./env.js";
import worker from "./index.js";
import { executionContext, fakeBatch, fakeMessage, muteConsole, workspaceEnv } from "./routes/testkit.js";

// /api/health is unauthenticated, so it must report backup freshness without
// leaking the error text or the bucket key that GET /api/admin/backup carries.
// The entrypoint pulls in the DO class, whose base class only exists in workerd.
vi.mock("cloudflare:workers", () => ({
  DurableObject: class {},
  WorkerEntrypoint: class {},
}));

const STATUS: BackupStatus = {
  lastSuccessAt: 1_758_690_000_000,
  lastSuccess: { key: "backups/2026-09-24.ndjson.gz", rows: 1234, bytes: 56_789 },
  lastFailureAt: 1_758_600_000_000,
  lastFailureError: "R2 put failed: bucket flow-attachments returned 503",
  stale: false,
};

const envWith = (getBackupStatus: () => Promise<BackupStatus>, vars = {}) =>
  workspaceEnv({ getBackupStatus }, vars);

const get = (path: string, env: Env) =>
  worker.fetch(new Request(`https://flow.example${path}`), env, executionContext);

beforeEach(() => resetHealthCache());

afterEach(() => {
  vi.restoreAllMocks();
});

describe("GET /api/health", () => {
  // Overdue backups don't change ok: the app itself is up.
  it.each([false, true])(
    "reports backup times and stale: %s, and nothing an anonymous caller shouldn't see",
    async (stale) => {
      const res = await get("/api/health", envWith(async () => ({ ...STATUS, stale })));
      expect(res.status).toBe(200);
      const body = (await res.json()) as Record<string, unknown>;
      expect(body.ok).toBe(true);
      expect(body.backup).toEqual({
        lastSuccessAt: STATUS.lastSuccessAt,
        lastFailureAt: STATUS.lastFailureAt,
        stale,
      });
      const raw = JSON.stringify(body);
      expect(raw).not.toContain("R2 put failed");
      expect(raw).not.toContain("backups/");
    }
  );

  it("is a 503 with ok:false when the workspace DO can't be reached", async () => {
    muteConsole("error");
    const unreachable = vi.fn().mockRejectedValue(new Error("Durable Object reset because its code was updated."));
    const res = await get("/api/health", envWith(unreachable));
    expect(res.status).toBe(503);
    expect(await res.json()).toMatchObject({ ok: false, backup: null });
  });

  it("reuses a good answer for a minute, so uptime pings don't all reach the DO", async () => {
    const getBackupStatus = vi.fn(async () => STATUS);
    const env = envWith(getBackupStatus);
    await cachedBackupHealth(env, 1_000);
    await cachedBackupHealth(env, 1_000 + HEALTH_CACHE_MS - 1);
    expect(getBackupStatus).toHaveBeenCalledTimes(1);
    await cachedBackupHealth(env, 1_000 + HEALTH_CACHE_MS);
    expect(getBackupStatus).toHaveBeenCalledTimes(2);
  });

  it("never caches a failure, so an unreachable DO is re-checked on the next call", async () => {
    const env = envWith(vi.fn().mockRejectedValueOnce(new Error("reset")).mockResolvedValueOnce(STATUS));
    await expect(cachedBackupHealth(env, 1_000)).rejects.toThrow("reset");
    await expect(cachedBackupHealth(env, 1_001)).resolves.toMatchObject({ stale: false });
  });

  it("keeps /api/health and /api/setup serving even when Access is configured, EMAIL_DRY_RUN is false, and email vars are unset", async () => {
    const env = envWith(async () => STATUS, {
      ACCESS_TEAM_DOMAIN: "acme.cloudflareaccess.com",
      ACCESS_AUD: "a".repeat(64),
      EMAIL_DRY_RUN: "false",
    });

    const health = await get("/api/health", env);
    expect(health.status).toBe(200);
    await expect(health.json()).resolves.toMatchObject({ ok: true });

    const setup = await get("/api/setup", env);
    expect(setup.status).toBe(200);
    await expect(setup.json()).resolves.toEqual({ signIn: "access" });
  });
});

describe("queue", () => {
  it("dispatches renamed template DLQ batches (ending in -dlq) to handleDeadLetterBatch", async () => {
    muteConsole("error");
    const recordDeliveryFailure = vi.fn().mockResolvedValue({ ok: true });
    const msg = fakeMessage(
      {
        kind: "webhook",
        url: "https://example.com/hook",
        body: { event: "task.updated" },
        ruleId: "ar_1",
        taskId: "tk_1",
      },
      5
    );

    await worker.queue(fakeBatch([msg], "flow-selfhost-example-dlq"), workspaceEnv({ recordDeliveryFailure }));

    expect(recordDeliveryFailure).toHaveBeenCalledWith(
      expect.objectContaining({ ruleId: "ar_1", taskId: "tk_1", kind: "webhook" })
    );
    expect(msg.ack).toHaveBeenCalledOnce();
  });
});
