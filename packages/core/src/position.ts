import { column, scalar } from "./sql.js";

// Fractional ordering. Tasks are ordered inside a (list, status) column and
// subtasks inside a task; a move only rewrites the one row that moved.
const POSITION_STEP = 1024;

/**
 * A key strictly between two neighbours. `null` means "no neighbour on that
 * side". Doubles give ~50 consecutive midpoint inserts at the same spot before
 * precision runs out, which `needsRebalance` detects.
 */
export function between(prev: number | null, next: number | null): number {
  if (prev === null && next === null) return POSITION_STEP;
  if (prev === null) return next! - POSITION_STEP;
  if (next === null) return prev + POSITION_STEP;
  return (prev + next) / 2;
}

/** True when prev/next have collapsed and the column should be renumbered. */
export function needsRebalance(prev: number | null, next: number | null): boolean {
  if (prev === null || next === null) return false;
  return Math.abs(next - prev) < 1e-6;
}

/** Renumber a column to clean multiples of POSITION_STEP, order preserved. */
export function rebalanceTaskColumn(sql: SqlStorage, listId: string, statusId: string): void {
  const taskIds = column(
    sql,
    "SELECT id FROM tasks WHERE list_id = ? AND status_id = ? ORDER BY position, created_at",
    listId,
    statusId
  );
  taskIds.forEach((taskId, i) => {
    sql.exec("UPDATE tasks SET position = ? WHERE id = ?", (i + 1) * POSITION_STEP, taskId);
  });
}

/**
 * True when any adjacent pair in the column has collapsed. Clients omit
 * `position` on a move precisely when their local midpoint would underflow, so
 * the DO checks this and renumbers before assigning.
 */
export function columnHasCollapsed(sql: SqlStorage, listId: string, statusId: string): boolean {
  const positions = column<number>(
    sql,
    "SELECT position FROM tasks WHERE list_id = ? AND status_id = ? ORDER BY position",
    listId,
    statusId
  );
  return positions.some((position, i) => i > 0 && needsRebalance(positions[i - 1]!, position));
}

/** Position for appending after the largest one `maxQuery` finds. */
function appendPosition(sql: SqlStorage, maxQuery: string, ...params: string[]): number {
  return between(scalar<number | null>(sql, maxQuery, ...params), null);
}

/** Position for appending to the end of a (list, status) column. */
export function nextTaskPosition(sql: SqlStorage, listId: string, statusId: string): number {
  return appendPosition(sql, "SELECT MAX(position) FROM tasks WHERE list_id = ? AND status_id = ?", listId, statusId);
}

/** Position for appending to the end of a task's subtask list. */
export function nextSubtaskPosition(sql: SqlStorage, taskId: string): number {
  return appendPosition(sql, "SELECT MAX(position) FROM subtasks WHERE task_id = ?", taskId);
}

/** Position for appending after the last space. */
export function nextSpacePosition(sql: SqlStorage): number {
  return appendPosition(sql, "SELECT MAX(position) FROM spaces");
}

/** Position for appending to the end of a space's lists. */
export function nextListPosition(sql: SqlStorage, spaceId: string): number {
  return appendPosition(sql, "SELECT MAX(position) FROM lists WHERE space_id = ?", spaceId);
}
