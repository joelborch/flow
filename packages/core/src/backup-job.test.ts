import { beforeEach, describe, expect, it } from "vitest";
import { BACKUP_STALE_MS } from "./db-helpers.js";
import { OWNER, bootWorkspace, fakeR2Bucket, runJob, seedWorkspace } from "./testkit.js";

// ---------------------------------------------------------------------------
// The daily `backup` job dumps every user table to gzipped NDJSON in R2 and
// prunes to the newest 30 objects under `backups/`. R2 is a tiny in-memory
// stand-in (put/list/delete) rather than miniflare.
// ---------------------------------------------------------------------------

const HOUR = 3_600_000;

/** The lines of the one backup in the bucket. */
async function dumped(objects: ReturnType<typeof fakeR2Bucket>["objects"]) {
  expect(objects.size).toBe(1);
  const [[key, body]] = [...objects] as [[string, ArrayBuffer]];
  const stream = new Blob([body]).stream().pipeThrough(new DecompressionStream("gzip"));
  const lines = (await new Response(stream).text())
    .trim()
    .split("\n")
    .map((l) => JSON.parse(l) as { table: string; row: Record<string, unknown> });
  return { key, lines, tables: new Set(lines.map((l) => l.table)) };
}

describe("backup job", () => {
  let h: ReturnType<typeof seedWorkspace>;
  let objects: ReturnType<typeof fakeR2Bucket>["objects"];

  beforeEach(() => {
    const r2 = fakeR2Bucket();
    objects = r2.objects;
    h = seedWorkspace({ env: { ATTACHMENTS: r2.bucket } });
    h.task(h.list(h.space("Space A").id, "List A").id, "Task A");
  });

  it("produces gzipped NDJSON with rows from tasks, spaces and users, keyed by date", async () => {
    // Fixed clock so the R2 key is deterministic.
    const result = await runJob(h.ws, "backup", Date.UTC(2026, 0, 15, 6));
    expect(result.processed).toBeGreaterThanOrEqual(4); // at least the 4 seeded rows

    const { key, lines } = await dumped(objects);
    expect(key).toBe("backups/2026-01-15.ndjson.gz");
    const rowsOf = (table: string) => lines.filter((l) => l.table === table).map((l) => l.row);
    expect(rowsOf("users")).toContainEqual(expect.objectContaining({ id: OWNER, email: "owner@example.com" }));
    expect(rowsOf("spaces")).toContainEqual(expect.objectContaining({ name: "Space A" }));
    expect(rowsOf("tasks")).toContainEqual(expect.objectContaining({ title: "Task A" }));
  });

  it("excludes leading-underscore tables — prod's sqlite_master exposes the runtime's _cf_KV, which is prohibited to SELECT and used to kill every backup", async () => {
    // node:sqlite has no _cf_KV, so fabricate one the way workerd exposes it.
    // If the filter regresses, this table shows up in the dump (here) and the
    // whole backup throws (in prod).
    h.db.prepare("CREATE TABLE _cf_KV (key TEXT PRIMARY KEY, value BLOB)").run();
    h.db.prepare("INSERT INTO _cf_KV (key, value) VALUES ('alarm', 'internal')").run();

    await runJob(h.ws, "backup");

    const { tables } = await dumped(objects);
    expect(tables).not.toContain("_cf_KV");
    expect(tables).not.toContain("_migrations");
    expect(tables).toContain("tasks"); // still a real backup, not an empty one
  });

  it("runBackupNow runs the same backup immediately", async () => {
    const stats = await h.ws.runBackupNow();
    expect(stats.processed).toBeGreaterThanOrEqual(4);
    expect([...objects.keys()]).toEqual([expect.stringMatching(/^backups\/\d{4}-\d{2}-\d{2}\.ndjson\.gz$/)]);
  });

  it("prunes backups/ down to the newest 30 objects after a successful run", async () => {
    // Seed 32 older backups directly (bypassing runBackup — we only care
    // about the prune behavior here, not re-serializing the DB 32 times).
    // Days 30 to 32 are fabricated keys, but still sort as the newest.
    const seeded = Array.from({ length: 32 }, (_, i) => `backups/2026-01-${String(i + 1).padStart(2, "0")}.ndjson.gz`);
    for (const key of seeded) objects.set(key, new ArrayBuffer(0));

    await runJob(h.ws, "backup", Date.UTC(2026, 1, 2, 6)); // sorts after all seeded days

    // 32 old + 1 new = 33, pruned down to 30: the 3 oldest are gone, and
    // today's backup and the most recent of the old ones survive.
    expect([...objects.keys()].sort()).toEqual([...seeded.slice(3), "backups/2026-02-02.ndjson.gz"]);
  });
});

describe("backup outcome in job_status", () => {
  const NOW = Date.UTC(2026, 8, 20, 5);

  function freshWorkspace() {
    const { bucket } = fakeR2Bucket();
    return { bucket, ws: bootWorkspace({ env: { ATTACHMENTS: bucket } }).ws };
  }
  const failWith = (message: string) => async () => {
    throw new Error(message);
  };

  it("records the last success with its key and row count, and goes stale after 36h", async () => {
    const { ws } = freshWorkspace();
    expect(ws.getBackupStatus()).toEqual({
      lastSuccessAt: null,
      lastSuccess: null,
      lastFailureAt: null,
      lastFailureError: null,
      stale: true, // never backed up
    });

    const stats = await runJob(ws, "backup", NOW);

    expect(ws.getBackupStatus(NOW + HOUR)).toEqual({
      lastSuccessAt: NOW,
      lastSuccess: { key: "backups/2026-09-20.ndjson.gz", rows: stats.processed, bytes: stats.bytes },
      lastFailureAt: null,
      lastFailureError: null,
      stale: false,
    });
    expect(ws.getBackupStatus(NOW + BACKUP_STALE_MS).stale).toBe(false);
    expect(ws.getBackupStatus(NOW + BACKUP_STALE_MS + 1).stale).toBe(true);
  });

  it("records a failed run's time and error, rethrows, and keeps the previous success", async () => {
    const { ws, bucket } = freshWorkspace();
    await runJob(ws, "backup", NOW);

    const nextDay = NOW + 24 * HOUR;
    bucket.put = failWith("R2 put failed: 503 Service Unavailable");
    await expect(runJob(ws, "backup", nextDay)).rejects.toThrow("R2 put failed");

    // 37h after the last success
    expect(ws.getBackupStatus(nextDay + 13 * HOUR)).toMatchObject({
      lastSuccessAt: NOW,
      lastFailureAt: nextDay,
      lastFailureError: "R2 put failed: 503 Service Unavailable",
      stale: true,
    });
  });

  it("counts a backup whose post-write cleanup fails as written, and records the cleanup failure", async () => {
    const { ws, bucket } = freshWorkspace();
    bucket.list = failWith("list timed out");
    await expect(runJob(ws, "backup", NOW)).rejects.toThrow("list timed out");

    expect(ws.getBackupStatus(NOW)).toMatchObject({
      lastSuccessAt: NOW,
      stale: false,
      lastFailureAt: NOW,
      lastFailureError:
        "backups/2026-09-20.ndjson.gz was written, but post-backup cleanup failed: list timed out",
    });
  });

  it("runBackupNow records its outcome too", async () => {
    const { ws } = freshWorkspace();
    const before = Date.now();
    await ws.runBackupNow();
    const status = ws.getBackupStatus();
    expect(status.lastSuccessAt).toBeGreaterThanOrEqual(before);
    expect(status.stale).toBe(false);
  });
});

describe("alarm: a backup that kills the isolate cannot wedge the schedule", () => {
  it("runs the other due jobs first, and claims the backup durably before starting it", async () => {
    const events: string[] = [];
    const { bucket } = fakeR2Bucket();
    // A put that never settles stands in for the isolate dying mid-backup:
    // nothing after it in runBackup, or in alarm(), ever runs.
    const started = new Promise<void>((resolve) => {
      bucket.put = () => {
        events.push("put");
        resolve();
        return new Promise(() => undefined);
      };
    });

    const { ws, db, rows } = bootWorkspace({ env: { ATTACHMENTS: bucket }, events });
    const nextRun = (kind: string) =>
      rows<{ run_at: number }>("SELECT run_at FROM scheduled_jobs WHERE kind = ? AND every_ms IS NOT NULL", kind)[0]!
        .run_at;
    const now = Date.now();
    // The backup is the OLDEST due job, which used to make it run first.
    db.prepare("UPDATE scheduled_jobs SET run_at = ? WHERE kind = 'backup'").run(now - 2_000);
    db.prepare("UPDATE scheduled_jobs SET run_at = ? WHERE kind = 'prune_changes'").run(now - 1_000);

    void ws.alarm();
    await started;

    // prune_changes ran and was rescheduled before the backup started ...
    expect(nextRun("prune_changes")).toBeGreaterThan(now);
    // ... and the backup was advanced to tomorrow, with the write synced,
    // before it touched R2.
    expect(nextRun("backup")).toBeGreaterThan(now);
    expect(events.slice(-2)).toEqual(["sync", "put"]);

    // "Restart": a fresh instance over the same storage. A due one-off job
    // runs; the backup that killed the last one is not retried first.
    const healthy = fakeR2Bucket();
    const restarted = bootWorkspace({ db, env: { ATTACHMENTS: healthy.bucket } });
    restarted.ws.scheduleJob({ runAt: Date.now() - 1, kind: "snooze_wake" });
    await restarted.ws.alarm();

    expect(healthy.objects.size).toBe(0);
    expect(rows("SELECT id FROM scheduled_jobs WHERE kind = 'snooze_wake'")).toEqual([]);
  });
});
