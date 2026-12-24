import { describe, expect, it } from "vitest";
import { MIGRATIONS, applyMigrations, needsMigration, runMigrations, seedJobs } from "./schema.js";
import { dbBefore, memoryDb, migratedDb } from "./testkit.js";

// ---------------------------------------------------------------------------
// A migration failure must not brick the workspace. applyMigrations wraps each
// migration's statements + its _migrations insert in one `txn(...)` call and
// lets the wrapper roll back on any throw — so a failure on e.g. statement 3
// of 5 leaves nothing committed and no _migrations row, and a retry after a
// code fix applies the whole migration cleanly instead of dying on "duplicate
// column name".
//
// The wrapper is a parameter because workerd REJECTS explicit SAVEPOINT/BEGIN
// through sql.exec ("please use state.storage.transaction() or
// transactionSync()"): production passes ctx.storage.transactionSync, and
// these tests pass a node:sqlite savepoint wrapper with the same
// throws-roll-back contract. A test below pins that applyMigrations never
// issues explicit transaction statements through sql.exec again.
//
// needsMigration also used to compare COUNT(*) against MIGRATIONS.length,
// so a renamed/removed migration id could make count >= length and silently
// skip a genuinely new migration. It now checks that every known id is
// actually present in the applied set.
// ---------------------------------------------------------------------------

const names = (sql: SqlStorage, query: string): string[] =>
  sql.exec<{ name: string }>(query).toArray().map((r) => r.name);
const tables = (sql: SqlStorage) => names(sql, "SELECT name FROM sqlite_master WHERE type = 'table'");
const columns = (sql: SqlStorage, table: string) =>
  names(sql, `SELECT name FROM pragma_table_info('${table}') ORDER BY cid`);
const applied = (sql: SqlStorage) => names(sql, "SELECT id AS name FROM _migrations");

describe("applyMigrations: partial-failure rollback", () => {
  it("a statement throwing leaves no partial schema and no _migrations row", () => {
    const { sql, txn } = migratedDb();
    const before = { tables: tables(sql), applied: applied(sql) };
    const statements = [
      "CREATE TABLE backup_test (x INTEGER)",
      "THIS IS NOT VALID SQL",
      "CREATE TABLE backup_test_2 (x INTEGER)",
    ];
    expect(() => applyMigrations(sql, [{ id: "test-0001-partial", statements }], txn)).toThrow();
    expect({ tables: tables(sql), applied: applied(sql) }).toEqual(before);
  });

  it("a corrected re-run of the same id applies cleanly afterward", () => {
    const { sql, txn } = migratedDb();
    const run = (second: string) =>
      applyMigrations(
        sql,
        [{ id: "test-0002-partial", statements: ["CREATE TABLE backup_test_3 (x INTEGER)", second] }],
        txn
      );
    expect(() => run("NOT VALID SQL EITHER")).toThrow();
    expect(tables(sql)).not.toContain("backup_test_3");

    run("CREATE TABLE backup_test_4 (x INTEGER)");
    expect(tables(sql)).toEqual(expect.arrayContaining(["backup_test_3", "backup_test_4"]));
    expect(applied(sql)).toContain("test-0002-partial");
  });

  it("other already-applied migrations are untouched by a later failure", () => {
    const { sql, txn } = migratedDb();
    const before = applied(sql);
    const broken = [{ id: "test-0003-boom", statements: ["NOPE NOT SQL"] }];
    expect(() => applyMigrations(sql, broken, txn)).toThrow();
    expect(applied(sql)).toEqual(before);
  });

  it("returns the ids it newly applied, and only those", () => {
    const { sql, txn } = migratedDb();
    const extra = [
      { id: "test-0004-a", statements: ["CREATE TABLE returned_a (x INTEGER)"] },
      { id: "test-0004-b", statements: ["CREATE TABLE returned_b (x INTEGER)"] },
    ];
    expect(applyMigrations(sql, extra, txn)).toEqual(["test-0004-a", "test-0004-b"]);
    // Second pass: everything already applied, nothing returned.
    expect(applyMigrations(sql, extra, txn)).toEqual([]);
  });

  it("never issues explicit SAVEPOINT/BEGIN through sql.exec (forbidden in the DO runtime)", () => {
    const executed: string[] = [];
    migratedDb(executed);
    expect(executed).not.toHaveLength(0);
    expect(executed.filter((q) => /^\s*(SAVEPOINT|BEGIN|COMMIT|RELEASE|ROLLBACK)\b/i.test(q))).toEqual([]);
  });
});

describe("core-0012-email-intake", () => {
  it("creates both email tables and the sender and list rate-limit indexes", () => {
    const { sql } = migratedDb();
    expect(applied(sql)).toContain("core-0012-email-intake");
    expect(tables(sql)).toEqual(expect.arrayContaining(["email_intakes", "email_messages"]));
    expect(names(sql, "SELECT name FROM sqlite_master WHERE type = 'index'")).toEqual(
      expect.arrayContaining(["idx_email_messages_list", "idx_email_messages_sender"])
    );
  });

  it("keys email_messages by (message_id, list_id): once per list, never twice in one", () => {
    const { sql } = migratedDb();
    const insert = (listId: string) =>
      sql.exec(
        `INSERT INTO email_messages (message_id, list_id, alias, task_id, comment_id, sender, received_at)
         VALUES ('m@x', ?, 'help', 'tk_1', NULL, 'pat@x', 0)`,
        listId
      );
    insert("ls_a");
    insert("ls_b");
    expect(() => insert("ls_a")).toThrow();
  });

  it("enforces one list per alias at the storage level, as a backstop to the DO's check", () => {
    const { sql } = migratedDb();
    const insert = (listId: string) =>
      sql.exec(
        "INSERT INTO email_intakes (list_id, alias, allowed_senders, created_at, updated_at) VALUES (?, 'help', '[]', 0, 0)",
        listId
      );
    insert("ls_a");
    expect(() => insert("ls_b")).toThrow();
  });
});

describe("core-0013-handoffs", () => {
  it("adds the five nullable handoff columns to tasks and via to comments", () => {
    const { sql } = migratedDb();
    expect(applied(sql)).toContain("core-0013-handoffs");
    expect(columns(sql, "tasks")).toEqual(
      expect.arrayContaining([
        "handoff_requested_by",
        "handoff_state",
        "handoff_return",
        "handoff_context",
        "handoff_state_changed_at",
      ])
    );
    expect(columns(sql, "comments")).toContain("via");
  });

  it("indexes the incoming and outgoing list reads, partially, on handoff rows only", () => {
    const { sql } = migratedDb();
    const indexes = sql
      .exec<{ name: string; sql: string }>(
        `SELECT name, sql FROM sqlite_master WHERE type = 'index'
         AND name IN ('idx_tasks_handoff_incoming', 'idx_tasks_handoff_outgoing') ORDER BY name`
      )
      .toArray();
    expect(indexes.map((i) => i.name)).toEqual(["idx_tasks_handoff_incoming", "idx_tasks_handoff_outgoing"]);
    for (const index of indexes) expect(index.sql).toMatch(/WHERE handoff_state IS NOT NULL/);
    expect(indexes[0]?.sql).toMatch(/\(assignee_id, handoff_state, handoff_state_changed_at\)/);
    expect(indexes[1]?.sql).toMatch(/\(handoff_requested_by, handoff_state, handoff_state_changed_at\)/);
  });

  it("leaves rows from before it as ordinary tasks and unrecorded comments", () => {
    // Only the migrations before it: later ones (core-0017) read its columns.
    const { sql, txn, remaining } = dbBefore("core-0013-handoffs");
    sql.exec(
      `INSERT INTO tasks (id, list_id, title, status_id, position, created_by, created_at, updated_at)
       VALUES ('tk_old', 'ls_1', 'Old', 'st_1', 1, 'us_1', 0, 0)`
    );
    sql.exec(
      `INSERT INTO comments (id, task_id, author_id, body, created_at) VALUES ('cm_old', 'tk_old', 'us_1', 'hi', 0)`
    );

    expect(runMigrations(sql, txn)).toEqual(remaining);
    expect(sql.exec("SELECT handoff_state, handoff_requested_by FROM tasks WHERE id = 'tk_old'").one()).toEqual({
      handoff_state: null,
      handoff_requested_by: null,
    });
    expect(sql.exec("SELECT via FROM comments WHERE id = 'cm_old'").one()).toEqual({ via: null });
  });
});

describe("needsMigration", () => {
  it("false immediately after a fresh migration run", () => {
    expect(needsMigration(migratedDb().sql)).toBe(false);
  });

  it("true on a workspace that has never migrated", () => {
    expect(needsMigration(memoryDb().sql)).toBe(true);
  });

  it("true when a known migration id is missing, even though the row count matches", () => {
    const { sql } = migratedDb();
    expect(applied(sql)).toHaveLength(MIGRATIONS.length);

    // Simulate the exact bug this guards against: a migration id gets
    // renamed/removed in code, but the applied-ids table still holds the old
    // id from before the rename, plus a stand-in row keeping the count the
    // same as MIGRATIONS.length. The old COUNT(*) < length check would return
    // false here (count == length) even though a real MIGRATIONS id is
    // missing from the applied set.
    sql.exec("DELETE FROM _migrations WHERE id = ?", MIGRATIONS.at(-1)!.id);
    sql.exec("INSERT INTO _migrations (id, applied_at) VALUES ('renamed-stand-in-id', 0)");

    expect(applied(sql)).toHaveLength(MIGRATIONS.length); // counts match...
    expect(needsMigration(sql)).toBe(true); // ...but a real id is missing
  });
});

// ---------------------------------------------------------------------------
// seedJobs used to early-return when scheduled_jobs had ANY rows, so a job
// kind added later (the backup job) was never installed on a workspace that
// already had prune_changes + due_date_check. It now ensures each recurring
// kind individually and leaves existing rows — including their run_at —
// untouched.
// ---------------------------------------------------------------------------

describe("seedJobs", () => {
  const RECURRING = ["backup", "due_date_check", "prune_changes"];
  const NOW = 1_800_000_000_000;

  const insertJob = (sql: SqlStorage, kind: string, runAt: number, everyMs: number | null) =>
    sql.exec(
      "INSERT INTO scheduled_jobs (run_at, kind, payload, every_ms, created_at) VALUES (?, ?, NULL, ?, ?)",
      runAt,
      kind,
      everyMs,
      NOW
    );
  const jobRows = (sql: SqlStorage) =>
    sql
      .exec<{ kind: string; run_at: number; every_ms: number | null }>(
        "SELECT kind, run_at, every_ms FROM scheduled_jobs ORDER BY kind"
      )
      .toArray();

  it("installs all recurring kinds on an empty table", () => {
    const { sql } = migratedDb();
    expect(seedJobs(sql)).toBe(3);
    expect(jobRows(sql).map((r) => r.kind)).toEqual(RECURRING);
  });

  it("adds a missing kind to a workspace that already has the older jobs, preserving their run_at", () => {
    const { sql } = migratedDb();
    // The pre-backup prod state: only the two original jobs, mid-schedule.
    insertJob(sql, "prune_changes", 1_111, 86_400_000);
    insertJob(sql, "due_date_check", 2_222, 3_600_000);

    expect(seedJobs(sql, NOW)).toBe(1); // only backup is missing
    expect(jobRows(sql)).toEqual([
      expect.objectContaining({ kind: "backup" }),
      { kind: "due_date_check", run_at: 2_222, every_ms: 3_600_000 },
      { kind: "prune_changes", run_at: 1_111, every_ms: 86_400_000 },
    ]);
  });

  it("is idempotent: a second pass inserts nothing", () => {
    const { sql } = migratedDb();
    seedJobs(sql);
    const before = jobRows(sql);
    expect(seedJobs(sql)).toBe(0);
    expect(jobRows(sql)).toEqual(before);
  });

  it("a pending one-off of the same kind does not suppress the recurring seed", () => {
    const { sql } = migratedDb();
    insertJob(sql, "backup", NOW + 60_000, null); // scheduleJob-style one-off
    expect(seedJobs(sql, NOW)).toBe(3); // all three recurring kinds still installed
    const recurring = jobRows(sql).filter((r) => r.every_ms !== null);
    expect(recurring.map((r) => r.kind)).toEqual(RECURRING);
  });
});

describe("core-0014-email-replies", () => {
  it("adds the comment email columns and email_messages.authenticated", () => {
    const { sql } = migratedDb();
    expect(applied(sql)).toContain("core-0014-email-replies");
    expect(columns(sql, "comments")).toEqual(expect.arrayContaining(["email_to", "email_status"]));
    expect(columns(sql, "email_messages")).toContain("authenticated");
    expect(columns(sql, "api_keys")).toContain("can_email_requesters");
  });

  it("backfills authenticated from each message's email.ingest audit row, defaulting to unverified", () => {
    const { sql, txn, remaining } = dbBefore("core-0014-email-replies");
    const message = (messageId: string, taskId: string) =>
      sql.exec(
        `INSERT INTO email_messages (message_id, list_id, alias, task_id, comment_id, sender, received_at)
         VALUES (?, 'ls_1', 'support', ?, NULL, 'pat@clinic.example', 0)`,
        messageId,
        taskId
      );
    const ingestAudit = (messageId: string, taskId: string, authenticated: boolean, listId = "ls_1") =>
      sql.exec(
        `INSERT INTO audit (actor, action, entity, diff, at, actor_user_id, api_key_id)
         VALUES ('{}', 'email.ingest', ?, ?, 0, 'us_1', NULL)`,
        taskId,
        JSON.stringify({ listId, alias: "support", sender: "pat@clinic.example", authenticated, messageId, commentId: null })
      );
    message("verified@x", "tk_1");
    ingestAudit("verified@x", "tk_1", true);
    message("forged@x", "tk_2");
    ingestAudit("forged@x", "tk_2", false);
    message("other-list@x", "tk_3");
    ingestAudit("other-list@x", "tk_3", true, "ls_2");
    message("no-audit@x", "tk_4");
    sql.exec(
      `INSERT INTO comments (id, task_id, author_id, body, created_at) VALUES ('cm_old', 'tk_1', 'us_1', 'hi', 0)`
    );

    expect(runMigrations(sql, txn)).toEqual(remaining);
    const flags = sql.exec<{ message_id: string; authenticated: number }>(
      "SELECT message_id, authenticated FROM email_messages"
    );
    expect(Object.fromEntries(flags.toArray().map((r) => [r.message_id, r.authenticated]))).toEqual({
      "verified@x": 1,
      "forged@x": 0,
      "other-list@x": 0,
      "no-audit@x": 0,
    });
    expect(sql.exec("SELECT email_to, email_status FROM comments WHERE id = 'cm_old'").one()).toEqual({
      email_to: null,
      email_status: null,
    });
  });
});

describe("core-0017-handoff-turns", () => {
  it("gives open handoffs the turn their state implies and leaves everything else alone", () => {
    const { sql, txn, remaining } = dbBefore("core-0017-handoff-turns");
    const insert = (id: string, state: string | null, waitingOn: string | null = null, closedAt: number | null = null) =>
      sql.exec(
        `INSERT INTO tasks (id, list_id, title, status_id, position, created_by, created_at, updated_at, assignee_id,
                            handoff_state, handoff_requested_by, handoff_state_changed_at, waiting_on, closed_at)
         VALUES (?, 'ls_1', 't', 'st_1', 1, 'us_1', 0, 0, 'us_to', ?, ?, ?, ?, ?)`,
        id,
        state,
        state && "us_from",
        state && 0,
        waitingOn,
        closedAt
      );
    insert("tk_working", "working");
    insert("tk_needs", "needs_input");
    insert("tk_kept", "working", "us_other");
    insert("tk_closed", "done", null, 5);
    insert("tk_plain", null);

    expect(runMigrations(sql, txn)).toEqual(remaining);
    expect(sql.exec("SELECT id, waiting_on FROM tasks ORDER BY id").toArray()).toEqual([
      { id: "tk_closed", waiting_on: null },
      { id: "tk_kept", waiting_on: "us_other" },
      { id: "tk_needs", waiting_on: "us_from" },
      { id: "tk_plain", waiting_on: null },
      { id: "tk_working", waiting_on: "us_to" },
    ]);
  });
});
