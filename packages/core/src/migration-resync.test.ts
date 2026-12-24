import { describe, expect, it } from "vitest";
import { CHANGES_SPACE_ID_MIGRATION_ID } from "./schema.js";
import { resyncFloor } from "./sync-floor.js";
import { bootWorkspace, dbBefore, hello } from "./testkit.js";

// ---------------------------------------------------------------------------
// `changes` rows written before core-0007-changes-space-id have no stored
// space_id. filterReplay's fail-closed fallback maps such a row to an
// unresolved-space sentinel when the entity no longer exists, so a member
// replaying across the migration boundary would silently lose delete-deltas
// for entities in spaces they CAN see — ghost rows on their board. The remedy:
// when core-0007 first applies, the constructor bumps the resync floor to the
// then-current MAX(seq), so every client's next hello answers with one full
// snapshot instead of replaying the ambiguous rows.
// ---------------------------------------------------------------------------

/**
 * A database in the exact pre-deploy prod state: every migration up to (but
 * not including) core-0007 applied, plus `changes` rows at seq 1..3 written
 * without a space_id column — the ambiguous rows the floor bump exists for.
 */
function preMigrationDb() {
  const h = dbBefore(CHANGES_SPACE_ID_MIGRATION_ID);
  for (const entityId of ["ta_0", "ta_1", "ta_2"]) {
    h.sql.exec(
      "INSERT INTO changes (op, entity, entity_id, data, actor_user_id, at) VALUES ('create', 'task', ?, '{}', 'us_x', 1000)",
      entityId
    );
  }
  return h;
}

/** Boots over `db` and reports which frames a client last at `sinceSeq` is answered with. */
async function framesFor(db: ReturnType<typeof preMigrationDb>["db"], sinceSeq: number) {
  const { ws } = bootWorkspace({ db });
  const { frames } = await hello(ws, ws.listUsers()[0]!.id, sinceSeq);
  return frames.map((f) => f.type);
}

describe("core-0007 first-apply resync floor bump", () => {
  it("bumps the floor to MAX(seq) so an old sinceSeq gets a snapshot, not a replay", async () => {
    const { db, sql } = preMigrationDb();
    // Never "deltas" across the boundary.
    expect(await framesFor(db, 1)).toEqual(["snapshot"]);
    expect(resyncFloor(sql)).toBe(3);
  });

  it("does not bump again on later wakes — post-migration deltas replay normally", async () => {
    const { db, sql } = preMigrationDb();
    bootWorkspace({ db }); // first boot: applies 0007, floor = 3

    // New (post-0007) rows land after the migration, at seq 4 and 5.
    for (const entityId of ["ta_8", "ta_9"]) {
      sql.exec(
        "INSERT INTO changes (op, entity, entity_id, data, actor_user_id, at, space_id) VALUES ('update', 'task', ?, '{\"delta\":true}', 'us_x', 2000, NULL)",
        entityId
      );
    }

    // Eviction + rewake over the same storage. sinceSeq is strictly above the
    // floor, so the seq-5 row replays as a delta (floor is <=-inclusive, so
    // seq 3 itself would still snapshot).
    expect(await framesFor(db, 4)).toEqual(["deltas"]);
    expect(resyncFloor(sql)).toBe(3); // unchanged
  });

  it("a fresh workspace keeps floor 0 — nothing ambiguous to snapshot over", () => {
    expect(resyncFloor(bootWorkspace().ctx.storage.sql)).toBe(0);
  });
});
