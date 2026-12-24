import type { SearchTasksInput, SearchTasksResult } from "@flow/shared";
import { type TaskRowSql, toTaskRow } from "./rows.js";
import { Where, findAll, placeholders, scalar } from "./sql.js";
import { resolveStatusNamesAcrossLists } from "./statuses.js";

// ---------------------------------------------------------------------------
// searchTasks: FTS5 over title+description, combined with structured filters
// and keyset pagination.
//
// The sort is always (updated_at DESC, id DESC) rather than FTS rank, because
// that ordering is stable under concurrent writes — which is what makes the
// cursor safe. Relevance ranking would let a row move between pages.
// ---------------------------------------------------------------------------

/** What `toTaskRow` reads; a result row is a summary, so no description. */
const SELECT_COLUMNS = `t.id, t.list_id, t.title, t.status_id, t.assignee_id, t.waiting_on, t.priority,
  t.due_date, t.tags, t.position, t.updated_at`;

/**
 * Turn free text into a safe FTS5 MATCH expression: word tokens only, each
 * quoted (so operators in user input are inert) and prefix-matched, ANDed.
 * Returns null when the text has no usable tokens.
 */
function ftsExpression(text: string): string | null {
  const tokens = text.toLowerCase().match(/[\p{L}\p{N}_]+/gu);
  if (!tokens || tokens.length === 0) return null;
  return tokens
    .slice(0, 16)
    .map((t) => `"${t}"*`)
    .join(" AND ");
}

interface Cursor {
  updatedAt: number;
  id: string;
}

function encodeCursor(c: Cursor): string {
  return btoa(`${c.updatedAt}:${c.id}`);
}

function decodeCursor(raw: string): Cursor {
  const invalid = `Invalid cursor "${raw}" — pass back the cursor from the previous page verbatim.`;
  let decoded: string;
  try {
    decoded = atob(raw);
  } catch {
    throw new Error(invalid);
  }
  const at = decoded.indexOf(":");
  const updatedAt = Number(decoded.slice(0, at));
  const id = decoded.slice(at + 1);
  if (at < 0 || !Number.isFinite(updatedAt) || id === "") throw new Error(invalid);
  return { updatedAt, id };
}

/**
 * The structured filters, or null when nothing can match and the scan should
 * be skipped entirely.
 *
 * `visibleSpaceIds` is the caller's per-space permission filter: null means "no
 * filtering" (an owner/admin, or an internal call), a set means results are
 * restricted to lists in those spaces. It is applied before COUNT, so `total`
 * reflects what the caller may actually see rather than teasing them with rows
 * they cannot open.
 */
function searchFilters(
  sql: SqlStorage,
  input: SearchTasksInput,
  visibleSpaceIds: ReadonlySet<string> | null
): Where | null {
  const where = new Where();

  if (visibleSpaceIds !== null) {
    const ids = [...visibleSpaceIds];
    // A member with access to nothing matches nothing.
    if (ids.length === 0) return null;
    where.add(`t.list_id IN (SELECT id FROM lists WHERE space_id IN (${placeholders(ids)}))`, ...ids);
  }

  if (input.query !== undefined && input.query.trim() !== "") {
    const expr = ftsExpression(input.query);
    // Query was punctuation only.
    if (expr === null) return null;
    where.add("t.id IN (SELECT task_id FROM tasks_fts WHERE tasks_fts MATCH ?)", expr);
  }

  where.addIf("t.list_id = ?", input.listId);
  where.addIf("t.list_id IN (SELECT id FROM lists WHERE space_id = ?)", input.spaceId);
  if (input.status && input.status.length > 0) {
    const statusIds = resolveStatusNamesAcrossLists(sql, input.status);
    where.add(`t.status_id IN (${placeholders(statusIds)})`, ...statusIds);
  }
  where.addIf("t.assignee_id = ?", input.assigneeId);
  where.addIf("COALESCE(t.waiting_on, t.assignee_id) = ?", input.turnOf);
  for (const tag of input.tags ?? []) {
    where.add("t.tags_text LIKE ?", `%|${tag.trim().toLowerCase()}|%`);
  }
  if (!input.includeClosed) where.add("t.closed_at IS NULL");
  where.addIf("t.due_date IS NOT NULL AND t.due_date <= ?", input.dueBefore);
  where.addIf("t.due_date IS NOT NULL AND t.due_date >= ?", input.dueAfter);
  where.addIf("t.updated_at >= ?", input.updatedAfter);
  return where;
}

export function searchTasks(
  sql: SqlStorage,
  input: SearchTasksInput,
  visibleSpaceIds: ReadonlySet<string> | null = null
): SearchTasksResult {
  const where = searchFilters(sql, input, visibleSpaceIds);
  if (where === null) return { tasks: [], cursor: null, total: 0 };

  // Keyset predicate is added after COUNT so `total` is the full result size.
  const total = scalar(sql, `SELECT COUNT(*) FROM tasks t ${where}`, ...where.params);
  if (input.cursor !== undefined) {
    const c = decodeCursor(input.cursor);
    where.add("(t.updated_at < ? OR (t.updated_at = ? AND t.id < ?))", c.updatedAt, c.updatedAt, c.id);
  }

  const rows = findAll(
    sql,
    (r: TaskRowSql) => r,
    `SELECT ${SELECT_COLUMNS} FROM tasks t ${where}
     ORDER BY t.updated_at DESC, t.id DESC LIMIT ?`,
    ...where.params,
    input.limit + 1
  );

  const hasMore = rows.length > input.limit;
  const page = rows.slice(0, input.limit);
  const last = page.at(-1);

  return {
    tasks: page.map(toTaskRow),
    cursor: hasMore && last ? encodeCursor({ updatedAt: last.updated_at, id: last.id }) : null,
    total,
  };
}
