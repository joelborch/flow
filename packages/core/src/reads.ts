import {
  type Actor,
  type ApiKey,
  type AuditEntry,
  type BoardSnapshot,
  type List,
  type SearchTasksInput,
  type SearchTasksResult,
  type Space,
  type Status,
  type TaskDetail,
  type User,
  errorMessage,
} from "@flow/shared";
import {
  API_KEY_COLUMNS,
  LIST_COLUMNS,
  SNAPSHOT_CLOSED_WINDOW_MS,
  SNAPSHOT_TASK_COLUMNS,
  SPACE_COLUMNS,
  USER_COLUMNS,
  type WorkspaceHost,
  assertSpaceWritable,
  emailReplyTarget,
  listAttachments,
  listAutomations,
  listComments,
  listRow,
  listSubtasks,
  listUsers,
  requireTask,
  spaceIdForTask,
  userById,
} from "./db-helpers.js";
import { replySubject } from "./email-intake.js";
import { type QueryResult, runReadOnlyQuery } from "./query.js";
import {
  type ApiKeyRow,
  type AuditRow,
  type ListRow,
  type StatusRow,
  toApiKey,
  toAuditEntry,
  toList,
  toListWithSecrets,
  toSnapshotTask,
  toSpace,
  toStatus,
  toSubtask,
  toUser,
} from "./rows.js";
import { searchTasks as runSearch } from "./search.js";
import { Where, findAll, findOne, firstRow } from "./sql.js";
import { STATUS_COLUMNS, listStatuses } from "./statuses.js";
import { toActor } from "./turn.js";
import { automationRulesForSnapshot, visibleSpaceIds } from "./visibility.js";

const LISTS_IN_ORDER = `SELECT ${LIST_COLUMNS} FROM lists ORDER BY space_id, position`;

/** Every space in board order, or only those in `visible` when it is a set. */
function visibleSpaces(sql: SqlStorage, visible: ReadonlySet<string> | null): Space[] {
  return findAll(sql, toSpace, `SELECT ${SPACE_COLUMNS} FROM spaces ORDER BY position`).filter(
    (sp) => visible === null || visible.has(sp.id)
  );
}

/**
 * Full board state. Closed tasks whose closedAt is older than 60 days are
 * omitted to keep the payload bounded — they stay queryable via searchTasks
 * with `includeClosed: true`.
 *
 * `forUserId` applies per-space permissions: spaces the user cannot see, and
 * every list, task and subtask under them, are absent from the result.
 * Omitting it returns the unfiltered workspace and is for internal callers
 * only — every request-serving path passes the authenticated user's id.
 */
export function getSnapshot(host: WorkspaceHost, forUserId?: string): BoardSnapshot {
  const { sql } = host;
  const cutoff = Date.now() - SNAPSHOT_CLOSED_WINDOW_MS;
  const seq = host.maxSeq();
  // Only an absent id means "unfiltered". An empty one is an unidentified
  // caller — a socket accepted without an id, say — and gets the same
  // treatment as an unknown member: workspace-visible spaces and nothing else.
  const visible = forUserId === undefined ? null : visibleSpaceIds(sql, forUserId);

  // One pass over statuses, grouped in memory, instead of a query per list.
  const statusesByList = new Map<string, Status[]>();
  const statusRows = findAll(
    sql,
    (r: StatusRow) => r,
    `SELECT ${STATUS_COLUMNS} FROM statuses ORDER BY list_id, position`
  );
  for (const row of statusRows) {
    const bucket = statusesByList.get(row.list_id);
    if (bucket) bucket.push(toStatus(row));
    else statusesByList.set(row.list_id, [toStatus(row)]);
  }

  // Each level filters on the one above it, so the hierarchy can only ever be
  // filtered consistently: no orphan list under a hidden space, no task whose
  // list is gone.
  const lists = findAll(
    sql,
    (r: ListRow) => toList(r, statusesByList.get(r.id) ?? []),
    LISTS_IN_ORDER
  ).filter((l) => visible === null || visible.has(l.spaceId));
  const listIds = new Set(lists.map((l) => l.id));

  const tasks = findAll(
    sql,
    toSnapshotTask,
    `SELECT ${SNAPSHOT_TASK_COLUMNS} FROM tasks
     WHERE closed_at IS NULL OR closed_at >= ?
     ORDER BY list_id, status_id, position`,
    cutoff
  ).filter((t) => visible === null || listIds.has(t.listId));
  const taskIds = new Set(tasks.map((t) => t.id));

  const subtasks = findAll(
    sql,
    toSubtask,
    `SELECT s.id, s.task_id, s.title, s.done, s.assignee_id, s.assigned_by, s.assigned_at,
            s.due_date, s.note, s.position, s.created_at
     FROM subtasks s JOIN tasks t ON t.id = s.task_id
     WHERE t.closed_at IS NULL OR t.closed_at >= ?
     ORDER BY s.task_id, s.position`,
    cutoff
  ).filter((s) => visible === null || taskIds.has(s.taskId));

  return {
    seq,
    spaces: visibleSpaces(sql, visible),
    lists,
    tasks,
    subtasks,
    users: listUsers(sql),
    // Automation rules are workspace wiring (webhook URLs, email targets,
    // cross-space actions): owners and admins only. `visible === null` is
    // exactly the privileged-or-internal case the space filters key off.
    automationRules: automationRulesForSnapshot(visible, () => listAutomations(sql)),
  };
}

/**
 * Lightweight hierarchy for MCP `flow_get_workspace_map` and pickers.
 * `forUserId` filters it by per-space permissions, exactly as getSnapshot does.
 */
export function getWorkspaceMap(
  host: WorkspaceHost,
  forUserId?: string
): {
  seq: number;
  spaces: Array<
    Space & { lists: Array<{ id: string; name: string; archived: boolean; statuses: Status[]; openTasks: number }> }
  >;
  users: User[];
} {
  const { sql } = host;
  const visible = forUserId === undefined ? null : visibleSpaceIds(sql, forUserId);
  const counts = new Map(
    findAll(
      sql,
      (r: { list_id: string; n: number }) => [r.list_id, r.n] as const,
      "SELECT list_id, COUNT(*) AS n FROM tasks WHERE closed_at IS NULL GROUP BY list_id"
    )
  );
  const lists = findAll(sql, (r: ListRow) => r, LISTS_IN_ORDER);

  return {
    seq: host.maxSeq(),
    spaces: visibleSpaces(sql, visible).map((sp) => ({
      ...sp,
      lists: lists
        .filter((l) => l.space_id === sp.id)
        .map((l) => ({
          id: l.id,
          name: l.name,
          archived: l.archived !== 0,
          statuses: listStatuses(sql, l.id),
          openTasks: counts.get(l.id) ?? 0,
        })),
    })),
    users: listUsers(sql),
  };
}

/**
 * One task with its children. `forUserId` refuses the read when the task
 * lives in a space that user cannot see — with the same sentence a blocked
 * write gets, rather than a bare 404, so nobody wastes time on a "missing"
 * task that is simply someone else's.
 */
export function getTaskDetail(host: WorkspaceHost, taskId: string, forUserId?: string): TaskDetail {
  const { sql } = host;
  const task = requireTask(sql, taskId);
  if (forUserId !== undefined) {
    assertSpaceWritable(sql, toActor(forUserId), spaceIdForTask(sql, taskId));
  }
  const replyTo = emailReplyTarget(host, task)?.to ?? null;
  return {
    task,
    subtasks: listSubtasks(sql, taskId),
    comments: listComments(sql, taskId),
    attachments: listAttachments(sql, taskId),
    emailReplyTo: replyTo,
    emailReplySubject: replyTo === null ? null : replySubject(task.title),
  };
}

/**
 * Many tasks' details in one DO turn, so a reader such as the monthly backup
 * makes one RPC per page instead of one per task, and every detail in the
 * batch comes from the same workspace state. A missing or hidden task becomes
 * an entry in `errors` with getTaskDetail's message rather than failing the
 * whole batch.
 */
export function getTaskDetails(
  host: WorkspaceHost,
  taskIds: string[],
  forUserId?: string
): { details: TaskDetail[]; errors: Array<{ taskId: string; error: string }> } {
  const details: TaskDetail[] = [];
  const errors: Array<{ taskId: string; error: string }> = [];
  for (const taskId of taskIds) {
    try {
      details.push(getTaskDetail(host, taskId, forUserId));
    } catch (err) {
      errors.push({ taskId, error: errorMessage(err) });
    }
  }
  return { details, errors };
}

/**
 * `actor` is optional for internal callers; when present, results are limited
 * to the spaces that user may see (including `total`, so paging stays honest).
 */
export function searchTasks(
  sql: SqlStorage,
  input: SearchTasksInput,
  actor?: string | Actor
): SearchTasksResult {
  const visible = actor === undefined ? null : visibleSpaceIds(sql, toActor(actor).userId);
  return runSearch(sql, input, visible);
}

export function getUserByEmail(sql: SqlStorage, email: string): User | null {
  return findOne(sql, toUser, `SELECT ${USER_COLUMNS} FROM users WHERE lower(email) = lower(?)`, email.trim());
}

export function getAuditLog(
  sql: SqlStorage,
  filter: {
    entity?: string;
    /** Mutation name, e.g. "task.update". */
    action?: string;
    userId?: string;
    apiKeyId?: string;
    /** Keyset cursor: the previous page's `nextBefore`. */
    before?: number;
    /** Inclusive lower timestamp bound (`at >= after`). */
    after?: number;
    limit?: number;
  } = {}
): { entries: AuditEntry[]; nextBefore: number | null } {
  const where = new Where();
  where.addIf("entity = ?", filter.entity);
  where.addIf("action = ?", filter.action);
  where.addIf("actor_user_id = ?", filter.userId);
  where.addIf("api_key_id = ?", filter.apiKeyId);
  where.addIf("id < ?", filter.before);
  where.addIf("at >= ?", filter.after);
  const limit = Math.min(Math.max(filter.limit ?? 100, 1), 500);
  const rows = findAll(
    sql,
    (r: AuditRow) => r,
    `SELECT id, actor, action, entity, diff, at FROM audit ${where} ORDER BY id DESC LIMIT ?`,
    ...where.params,
    limit
  );
  const last = rows[rows.length - 1];
  return {
    entries: rows.map(toAuditEntry),
    nextBefore: rows.length === limit && last ? last.id : null,
  };
}

/**
 * Read-only SQL over the query views (see ./query.ts), as forUserId sees
 * them: every space for an owner/admin, only their visible spaces for a
 * member, who also gets a lower row cap and a per-minute budget.
 */
export function runQuery(
  host: WorkspaceHost,
  text: string,
  maxRows: number | undefined,
  forUserId: string
): QueryResult {
  const visible = visibleSpaceIds(host.sql, forUserId);
  if (visible !== null) host.queryLimiter.take(forUserId);
  return runReadOnlyQuery(host.sql, (fn) => host.ctx.storage.transactionSync(fn), text, maxRows, visible);
}

/** Auth hot path: resolve a bearer token hash, stamping last_used_at. */
export function resolveApiKey(sql: SqlStorage, tokenHash: string): { key: ApiKey; user: User } | null {
  const row = firstRow<ApiKeyRow>(sql, `SELECT ${API_KEY_COLUMNS} FROM api_keys WHERE token_hash = ?`, tokenHash);
  if (!row || row.revoked_at !== null) return null;
  const user = userById(sql, row.user_id);
  if (!user) return null;
  // Not a delta-worthy change: no audit row, no broadcast.
  sql.exec("UPDATE api_keys SET last_used_at = ? WHERE id = ?", Date.now(), row.id);
  return { key: toApiKey(row), user };
}

export function listApiKeys(sql: SqlStorage): ApiKey[] {
  return findAll(sql, toApiKey, `SELECT ${API_KEY_COLUMNS} FROM api_keys ORDER BY created_at`);
}

/** The secret-carrying view of a list; only the two reads below may return it. */
function withSecrets(sql: SqlStorage, row: ListRow | undefined): List | null {
  return row === undefined ? null : toListWithSecrets(row, listStatuses(sql, row.id));
}

/**
 * Resolve the list behind an inbound webhook bearer token. The caller (the
 * inbound route) uses it for auth and never puts the list in a response body.
 */
export function getListByInboundToken(sql: SqlStorage, inboundToken: string): List | null {
  return withSecrets(
    sql,
    firstRow<ListRow>(sql, `SELECT ${LIST_COLUMNS} FROM lists WHERE inbound_token = ?`, inboundToken)
  );
}

/**
 * One list WITH its inbound token. Admin-only by contract — the api Worker
 * gates it — and the reason `getSnapshot()` can null the token unconditionally
 * without breaking the "show me the intake credential" flow.
 */
export function getListWithSecrets(sql: SqlStorage, listId: string): List | null {
  return withSecrets(sql, listRow(sql, listId));
}
