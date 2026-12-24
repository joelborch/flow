import { findOpenStatus, type Status, type StatusType } from "@flow/shared";
import { id } from "./id.js";
import { toStatus } from "./rows.js";
import { findAll, findOne } from "./sql.js";

// ---------------------------------------------------------------------------
// Status semantics: statuses are per-list and ordered. Exactly one "open"
// status, always first; exactly one "closed" status, always last; any number
// of "custom" in between.
//
// Mutation inputs reference a status by NAME, case-insensitively, and every
// failure to resolve one lists the valid names — agents read these messages.
// ---------------------------------------------------------------------------

export interface StatusSpec {
  name: string;
  color: string;
  type: StatusType;
}

export const DEFAULT_STATUSES: readonly StatusSpec[] = [
  { name: "To Do", color: "#8b8f9a", type: "open" },
  { name: "In Progress", color: "#3b82f6", type: "custom" },
  { name: "Done", color: "#22c55e", type: "closed" },
];

/** Order left-to-right and enforce the one-open-first / one-closed-last rule. */
export function normalizeStatusSpecs(
  input: ReadonlyArray<{ name: string; color?: string; type: StatusType }> | undefined
): StatusSpec[] {
  if (!input || input.length === 0) return [...DEFAULT_STATUSES];

  const specs: StatusSpec[] = input.map((s) => ({
    name: s.name.trim(),
    color: s.color?.trim() || "#8b8f9a",
    type: s.type,
  }));

  const seen = new Set<string>();
  for (const s of specs) {
    if (s.name === "") throw new Error("Status names cannot be empty.");
    const key = s.name.toLowerCase();
    if (seen.has(key)) {
      throw new Error(`Duplicate status name "${s.name}" — status names must be unique per list.`);
    }
    seen.add(key);
  }

  const exactlyOne = (type: "open" | "closed"): StatusSpec => {
    const found = specs.filter((s) => s.type === type);
    if (found.length !== 1) {
      const names = found.map((s) => s.name).join(", ") || "none";
      throw new Error(`A list needs exactly one status of type "${type}", got ${found.length} (${names}).`);
    }
    return found[0]!;
  };
  // Open first, closed last, customs keep their given order in between.
  return [exactlyOne("open"), ...specs.filter((s) => s.type === "custom"), exactlyOne("closed")];
}

export function insertStatuses(
  sql: SqlStorage,
  listId: string,
  specs: readonly StatusSpec[]
): Status[] {
  return specs.map((spec, position) => {
    const status: Status = { id: id("st_"), ...spec, position };
    sql.exec(
      "INSERT INTO statuses (id, list_id, name, color, type, position) VALUES (?, ?, ?, ?, ?, ?)",
      status.id,
      listId,
      status.name,
      status.color,
      status.type,
      status.position
    );
    return status;
  });
}

export const STATUS_COLUMNS = "id, list_id, name, color, type, position";

export function listStatuses(sql: SqlStorage, listId: string): Status[] {
  return findAll(sql, toStatus, `SELECT ${STATUS_COLUMNS} FROM statuses WHERE list_id = ? ORDER BY position`, listId);
}

export function getStatus(sql: SqlStorage, statusId: string): Status | null {
  return findOne(sql, toStatus, `SELECT ${STATUS_COLUMNS} FROM statuses WHERE id = ?`, statusId);
}

/** The list's "open" status — the default for newly created tasks. */
export function openStatus(sql: SqlStorage, listId: string): Status {
  const hit = findOpenStatus(listStatuses(sql, listId));
  if (!hit) {
    throw new Error(`List ${listId} has no statuses — the list is malformed.`);
  }
  return hit;
}

/** The list's "closed" status — where a finished or declined handoff lands. */
export function closedStatus(sql: SqlStorage, listId: string): Status {
  const statuses = listStatuses(sql, listId);
  if (statuses.length === 0) {
    throw new Error(`List ${listId} has no statuses — the list is malformed.`);
  }
  return statuses.find((s) => s.type === "closed") ?? statuses[statuses.length - 1]!;
}

/**
 * Resolve a status NAME (case-insensitive, whitespace-tolerant) within a list.
 * Throws with the full valid set so callers — including LLM agents — can
 * correct themselves without another round trip.
 */
export function resolveStatusName(sql: SqlStorage, listId: string, name: string): Status {
  const statuses = listStatuses(sql, listId);
  const wanted = name.trim().toLowerCase();
  const hit = statuses.find((s) => s.name.toLowerCase() === wanted);
  if (hit) return hit;
  throw new Error(
    `Unknown status "${name}" for list ${listId}. Valid statuses (in order): ${statuses
      .map((s) => `"${s.name}" (${s.type})`)
      .join(", ")}.`
  );
}

/** Resolve many names at once, e.g. the searchTasks status filter. */
export function resolveStatusNamesAcrossLists(sql: SqlStorage, names: readonly string[]): string[] {
  const wanted = new Set(names.map((n) => n.trim().toLowerCase()));
  if (wanted.size === 0) return [];
  const rows = sql
    .exec<{ id: string; name: string }>("SELECT id, name FROM statuses")
    .toArray();
  const ids = rows.filter((r) => wanted.has(r.name.toLowerCase())).map((r) => r.id);
  if (ids.length === 0) {
    const known = [...new Set(rows.map((r) => r.name))].sort();
    throw new Error(
      `No status matches ${[...wanted].map((n) => `"${n}"`).join(", ")}. ` +
        `Known status names in this workspace: ${known.map((n) => `"${n}"`).join(", ")}.`
    );
  }
  return ids;
}
