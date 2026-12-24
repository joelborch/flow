// The boot cache: last known snapshot + seq in localStorage, so a reload paints
// the real board immediately and the socket only has to replay the deltas since.
//
// THE STORAGE KEY AND THE RECORD LAYOUT ARE MIRRORED BY THE INLINE SCRIPT IN
// index.html. That script opens the WebSocket before the bundle has even been
// fetched, and to send a useful `hello` it needs the seq — which it lifts out of
// this record with a regex rather than parsing a megabyte of JSON in <head>.
// That works only because `seq` is serialised BEFORE `snapshot` (see `write`
// below), so the first `"seq":` in the string is the top-level one. Change the
// key, the field name, or the field order here and you must change it there too.

import type { BoardSnapshot, BoardTask, User } from "@flow/shared";
import { readStored, writeStored } from "./storage.js";

/**
 * Cache format version. Anything persisted under a different stamp is thrown
 * away on boot rather than migrated — the cache is a pure optimisation and the
 * socket will refill it in one round trip.
 *
 * 1 — snapshots carried full `Task` rows.
 * 2 — snapshots carry `SnapshotTask` (no description/startDate/createdBy/
 *     closedAt/clickupId, plus `hasDescription`).
 * 3 — same layout. Bumped to discard caches written while an `update` delta
 *     for an unknown id could insert a partial row (no title, listId or
 *     statuses) that then survived every reload.
 */
export const SCHEMA_STAMP = 4;

/** Mirrored in index.html. */
export const BOOT_KEY = "flow.boot";
/** The /api/me answer, so the first paint knows who you are. */
const ME_KEY = "flow.me";

type BootCache = {
  v: number;
  userId: string;
  seq: number;
  snapshot: BoardSnapshot;
};

let disabled = false;

/** An `update` delta carries only what changed; every view needs both of these. */
export function isWholeTask(task: Partial<BoardTask> | null | undefined): boolean {
  return typeof task?.title === "string" && typeof task.listId === "string";
}

export function readBootCache(): BootCache | null {
  const raw = readStored("localStorage", BOOT_KEY);
  if (!raw) return null;
  try {
    const { v, userId, seq, snapshot } = JSON.parse(raw) as Partial<BootCache>;
    if (
      v === SCHEMA_STAMP &&
      typeof userId === "string" &&
      typeof seq === "number" &&
      Array.isArray(snapshot?.tasks) &&
      Array.isArray(snapshot.lists)
    ) {
      // Belt and braces for the partial-row bug stamp 3 retired: a row missing
      // what every view indexes on would throw on first render, so drop it. The
      // client never held the real row anyway, only a fragment of an update.
      snapshot.tasks = snapshot.tasks.filter(isWholeTask);
      snapshot.lists = snapshot.lists.filter((l) => Array.isArray(l?.statuses));
      return { v, userId, seq, snapshot };
    }
  } catch {
    // Corrupt entry: boot as if there were none.
  }
  clearBootCache();
  return null;
}

/**
 * Persist the board. Key order matters: `seq` must be written before
 * `snapshot` so index.html can find it without parsing (see the file header).
 */
export function writeBootCache(userId: string, seq: number, snapshot: BoardSnapshot): void {
  if (disabled) return;
  const record: BootCache = { v: SCHEMA_STAMP, userId, seq, snapshot };
  if (writeStored("localStorage", BOOT_KEY, JSON.stringify(record))) return;
  // Out of quota, or storage denied. Drop the stale entry and stop trying for
  // this page — a half-written board is worse than none.
  disabled = true;
  clearBootCache();
}

export function clearBootCache(): void {
  writeStored("localStorage", BOOT_KEY, null);
}

export function readCachedMe(): User | null {
  try {
    const user = JSON.parse(readStored("localStorage", ME_KEY) ?? "null") as User | null;
    return typeof user?.id === "string" && typeof user.email === "string" ? user : null;
  } catch {
    return null;
  }
}

/** Forget the board and the person it was cached for. */
export function clearCachedSession(): void {
  clearBootCache();
  writeStored("localStorage", ME_KEY, null);
}

/** Whose board this page hydrated from, or null if it booted cold. */
let bootUserId: string | null = null;

export function setBootUserId(userId: string): void {
  bootUserId = userId;
}

/**
 * The identity check for a cached boot. We hydrate before we know who the
 * request will authenticate as, so the real /api/me answer has to be reconciled
 * afterwards: a different user means the board on screen is someone else's, and
 * the only safe move is to wipe both caches and reload into a clean fetch.
 * Returns true when it is reloading, so callers can stop.
 */
export function reconcileBootUser(user: User): boolean {
  if (bootUserId !== null && bootUserId !== user.id) {
    clearCachedSession();
    location.reload();
    return true;
  }
  bootUserId = user.id;
  writeStored("localStorage", ME_KEY, JSON.stringify(user));
  return false;
}
