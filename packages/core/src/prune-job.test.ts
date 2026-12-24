import { beforeEach, describe, expect, it } from "vitest";
import {
  AUDIT_PRUNE_BATCH,
  AUDIT_PRUNE_MAX_BATCHES,
  AUDIT_RETENTION_DAYS,
  AUTOMATION_RUNS_RETENTION,
  CHANGES_RETENTION,
  DAY_MS,
} from "./db-helpers.js";
import { bootWorkspace, runJob } from "./testkit.js";

let h: ReturnType<typeof bootWorkspace>;
beforeEach(() => {
  h = bootWorkspace();
});

/** Numbers rows 1..n for an INSERT ... SELECT. */
const UP_TO = "WITH RECURSIVE n(i) AS (SELECT 1 UNION ALL SELECT i + 1 FROM n WHERE i < ?)";

describe("prune_changes job", () => {
  /** What a log of rows numbered 1..total looks like once its `pruned` oldest are gone. */
  const newestOf = (total: number, pruned: number) => ({ oldest: pruned + 1, newest: total, n: total - pruned });

  it.each([
    [
      "does not prune automation_runs when row count is below AUTOMATION_RUNS_RETENTION",
      { total: 50, pruned: 0 },
      { total: 50, pruned: 0 },
    ],
    [
      "prunes oldest automation_runs exceeding AUTOMATION_RUNS_RETENTION and retains newest",
      { total: AUTOMATION_RUNS_RETENTION + 30, pruned: 30 },
      { total: 50, pruned: 0 },
    ],
    [
      "prunes both changes and automation_runs when both exceed their respective retention limits",
      { total: AUTOMATION_RUNS_RETENTION + 25, pruned: 25 },
      { total: CHANGES_RETENTION + 15, pruned: 15 },
    ],
  ])("%s", async (_case, runs, changes) => {
    h.db
      .prepare(
        `INSERT INTO automation_runs (id, rule_id, task_id, trigger, results, depth, at)
         ${UP_TO} SELECT i, 'ar_test', 'ta_' || i, 'task_created', '[]', 0, 1000 + i FROM n`
      )
      .run(runs.total);
    h.db
      .prepare(
        `INSERT INTO changes (seq, op, entity, entity_id, data, actor_user_id, at, space_id)
         ${UP_TO} SELECT i, 'create', 'task', 'ta_' || i, '{}', 'us_test', 1000 + i, 'sp_test' FROM n`
      )
      .run(changes.total);

    expect(await runJob(h.ws, "prune_changes")).toEqual({
      changes_pruned: changes.pruned,
      automation_runs_pruned: runs.pruned,
      audit_pruned: 0,
      processed: changes.pruned + runs.pruned,
    });

    expect(h.rows("SELECT MIN(id) AS oldest, MAX(id) AS newest, COUNT(*) AS n FROM automation_runs")).toEqual([
      newestOf(runs.total, runs.pruned),
    ]);
    expect(h.rows("SELECT MIN(seq) AS oldest, MAX(seq) AS newest, COUNT(*) AS n FROM changes")).toEqual([
      newestOf(changes.total, changes.pruned),
    ]);
  });
});

describe("prune_changes job: audit retention", () => {
  const NOW = Date.UTC(2026, 8, 24, 9);
  const CUTOFF = NOW - AUDIT_RETENTION_DAYS * DAY_MS;

  const insertAudit = (ats: number[]) => {
    h.db
      .prepare(
        `INSERT INTO audit (actor, action, entity, diff, at)
         SELECT '{}', 'task.update', 'tk_1', NULL, value FROM json_each(?)`
      )
      .run(JSON.stringify(ats));
  };
  const auditAts = () => h.rows<{ at: number }>("SELECT at FROM audit ORDER BY at").map((r) => r.at);

  it("deletes audit rows older than AUDIT_RETENTION_DAYS and keeps the rest", async () => {
    const kept = [...auditAts(), CUTOFF, CUTOFF + 1, NOW - DAY_MS]; // workspace setup may audit a few rows too
    insertAudit([CUTOFF - 10 * DAY_MS, CUTOFF - 1, CUTOFF, CUTOFF + 1, NOW - DAY_MS]);

    expect(await runJob(h.ws, "prune_changes", NOW)).toMatchObject({ audit_pruned: 2, processed: 2 });
    expect(auditAts()).toEqual(kept.sort((a, b) => a - b));
  });

  it("stops at AUDIT_PRUNE_MAX_BATCHES batches per run, oldest first, and finishes the backlog next run", async () => {
    const perRun = AUDIT_PRUNE_BATCH * AUDIT_PRUNE_MAX_BATCHES;
    const backlog = perRun + 7;
    insertAudit(Array.from({ length: backlog }, (_, i) => CUTOFF - DAY_MS - backlog + i));

    expect((await runJob(h.ws, "prune_changes", NOW)).audit_pruned).toBe(perRun);
    // The 7 survivors are the newest of the backlog.
    expect(auditAts()[0]).toBe(CUTOFF - DAY_MS - 7);

    expect((await runJob(h.ws, "prune_changes", NOW)).audit_pruned).toBe(7);
    expect(auditAts().every((at) => at >= CUTOFF)).toBe(true);
  });

  it("reads the expired range through idx_audit_at rather than scanning the table", () => {
    const plan = h.rows<{ detail: string }>(
      "EXPLAIN QUERY PLAN DELETE FROM audit WHERE id IN (SELECT id FROM audit WHERE at < ? ORDER BY at LIMIT ?)",
      CUTOFF,
      AUDIT_PRUNE_BATCH
    );
    const details = plan.map((row) => row.detail).join("\n");
    expect(details).toMatch(/idx_audit_at/);
    expect(details).not.toMatch(/SCAN audit(?! USING)/);
  });
});
