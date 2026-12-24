import { describe, expect, it } from "vitest";
import { runMigrations } from "./schema.js";
import { REPLAY_GAP_LIMIT, bumpResyncFloor, needsSnapshot, resyncFloor } from "./sync-floor.js";
import { migratedDb, sqliteStorage } from "./testkit.js";

// ---------------------------------------------------------------------------
// The resync floor exists because delta-less mutations — seedSandbox,
// setSpaceMembers, setSpaceVisibility — change board state without writing to
// the `changes` log. A client offline at that moment reconnects with an old
// sinceSeq, sees no seq gap, replays deltas only, and never learns about the
// change (the real-world symptom: a freshly imported space missing from the
// sidebar, then entrenched by the boot cache). needsSnapshot is the hello
// handler's decision, pure; the floor read/bump run against real SQLite via
// node:sqlite, through the actual production migrations, so the sync_meta DDL
// and the upsert are exercised for real.
// ---------------------------------------------------------------------------

describe("resyncFloor / bumpResyncFloor", () => {
  it("reads 0 on a fresh workspace that never had a delta-less mutation", () => {
    expect(resyncFloor(migratedDb().sql)).toBe(0);
  });

  it("stores the bumped seq and reads it back", () => {
    const { sql } = migratedDb();
    bumpResyncFloor(sql, 42);
    expect(resyncFloor(sql)).toBe(42);
  });

  it("only ever raises the floor — a lower bump cannot reopen replay", () => {
    const { sql } = migratedDb();
    bumpResyncFloor(sql, 42);
    bumpResyncFloor(sql, 7);
    expect(resyncFloor(sql)).toBe(42);
    bumpResyncFloor(sql, 100);
    expect(resyncFloor(sql)).toBe(100);
  });

  it("persists in SQLite, not memory — a rehydrated DO sees the same floor", () => {
    // Two independent SqlStorage wrappers over one database stand in for the
    // DO being evicted and re-instantiated over the same storage.
    const { db, sql } = migratedDb();
    bumpResyncFloor(sql, 42);
    expect(resyncFloor(sqliteStorage(db))).toBe(42);
  });

  it("survives the migration runner re-running (redeploy over live storage)", () => {
    const { sql, txn } = migratedDb();
    bumpResyncFloor(sql, 42);
    runMigrations(sql, txn); // idempotent: CREATE IF NOT EXISTS + applied-id set
    expect(resyncFloor(sql)).toBe(42);
  });
});

describe("needsSnapshot", () => {
  const snapshots = (args: Partial<Parameters<typeof needsSnapshot>[0]>) =>
    needsSnapshot({ sinceSeq: 100, maxSeq: 100, minSeq: 1, floor: 0, gapLimit: REPLAY_GAP_LIMIT, ...args });

  it("replays a normal reconnect with no floor in play", () => {
    expect(snapshots({ sinceSeq: 90 })).toBe(false);
    expect(snapshots({ sinceSeq: 100 })).toBe(false);
  });

  it("snapshots when sinceSeq predates the floor — the delta-less resync case", () => {
    // A floor at maxSeq 100 writes zero deltas: a client holding any pre-floor
    // seq must get the snapshot, because a replay would deliver nothing and
    // silently skip the updated state.
    expect(snapshots({ sinceSeq: 90, floor: 100 })).toBe(true);
  });

  it("snapshots even at sinceSeq == floor — seq did not advance, so an offline client is indistinguishable from a caught-up one", () => {
    expect(snapshots({ sinceSeq: 100, floor: 100 })).toBe(true);
  });

  it("replays again once real deltas land past the floor", () => {
    expect(snapshots({ maxSeq: 105, sinceSeq: 101, floor: 100 })).toBe(false);
  });

  it("keeps the pre-existing snapshot triggers: ahead of log, gap limit, pruned tail", () => {
    expect(snapshots({ sinceSeq: 101 })).toBe(true); // ahead
    expect(snapshots({ maxSeq: REPLAY_GAP_LIMIT + 10, sinceSeq: 1 })).toBe(true); // gap
    expect(snapshots({ minSeq: 50, sinceSeq: 40 })).toBe(true); // pruned
    expect(snapshots({ minSeq: 50, sinceSeq: 49 })).toBe(false); // tail intact
  });

  it("treats a fresh floor of 0 as inert for any real sinceSeq", () => {
    expect(snapshots({ sinceSeq: 1, minSeq: null })).toBe(false);
  });
});
