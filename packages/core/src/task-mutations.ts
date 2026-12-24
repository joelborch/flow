import {
  type Actor,
  type Attachment,
  type BulkResult,
  type BulkUpdateInput,
  type Comment,
  type CreateTaskInput,
  type Handoff,
  type MoveTaskInput,
  type Status,
  type Subtask,
  type Task,
  type UpdateTaskInput,
  errorMessage,
} from "@flow/shared";
import type { SideEffectPayload } from "./automation/types.js";
import {
  type CreateAttachmentInput,
  type ParsedCommentInput,
  type ParsedSubtaskInput,
  type ParsedToggleInput,
  type SetAttachmentDriveStorageInput,
  TASK_DIFF_KEYS,
  type WorkspaceHost,
  assertListWritable,
  assertSpaceWritable,
  assertTaskWritable,
  commentRow,
  emailReplyTarget,
  handoffValues,
  humanAssigner,
  insertTaskRow,
  normalizeTags,
  prevOf,
  requireAttachment,
  requireListRow,
  requirePrivileged,
  requireSubtask,
  requireTask,
  spaceIdForTask,
} from "./db-helpers.js";
import { replySubject, type EmailReplyTarget } from "./email-intake.js";
import { handoffStateForStatusMove, handoffTurnHolder } from "./handoffs.js";
import { isEmailIntakeReplyEnabled } from "./env.js";
import { id } from "./id.js";
import {
  columnHasCollapsed,
  needsRebalance,
  nextSubtaskPosition,
  nextTaskPosition,
  rebalanceTaskColumn,
} from "./position.js";
import { type ApiKeyRow, tagsText } from "./rows.js";
import { wakesOnComment } from "./snooze.js";
import { RowPatch, column, firstRow } from "./sql.js";
import { getStatus, listStatuses, openStatus, resolveStatusName } from "./statuses.js";
import { type Turn, diffOf, toActor } from "./turn.js";
import { requireAssignee } from "./users.js";

// =========================================================================
// Task mutations
// =========================================================================

/**
 * The handoff a status move implies for a handoff task closed or reopened
 * without going through replyHandoff, or undefined to leave it as it is.
 */
function impliedHandoff(t: Turn, before: Task, nowClosed: boolean): Handoff | undefined {
  if (before.handoff === null) return undefined;
  const next = handoffStateForStatusMove(before.handoff.state, before.closedAt !== null, nowClosed);
  return next === null ? undefined : { ...before.handoff, state: next, stateChangedAt: t.now };
}

export function createTask(host: WorkspaceHost, input: CreateTaskInput, actor: string | Actor): Task {
  return host.runTaskTurn(toActor(actor), (t) => {
    assertListWritable(host.sql, t.actor, input.listId);
    return applyTaskCreate(host, t, input);
  });
}

/**
 * `handoff` is internal (requestHandoff): CreateTaskInput has no handoff
 * field, so no client can file one except through that RPC.
 */
export function applyTaskCreate(
  host: WorkspaceHost,
  t: Turn,
  input: CreateTaskInput,
  handoff: Handoff | null = null
): Task {
  const { sql } = host;
  const listRow = requireListRow(sql, input.listId);
  const status =
    input.status === undefined
      ? openStatus(sql, listRow.id)
      : resolveStatusName(sql, listRow.id, input.status);

  // Unknown ids used to land in the row unchecked (assignee_id has no FK), so
  // the task silently pointed at nobody. Validate before anything is written.
  requireAssignee(sql, input.assigneeId);
  requireAssignee(sql, input.waitingOn, "waitingOn");
  for (const sub of input.subtasks ?? []) requireAssignee(sql, sub.assigneeId);

  const tags = normalizeTags(input.tags ?? []);
  const taskId = id("tk_");
  const assigneeId = input.assigneeId ?? null;
  const assignedBy = humanAssigner(t, assigneeId);
  const task: Task = {
    id: taskId,
    listId: listRow.id,
    title: input.title,
    description: input.description,
    statusId: status.id,
    assigneeId,
    assignedBy,
    assignedAt: assignedBy === null ? null : t.now,
    // A closed task is nobody's turn; a new handoff starts on its recipient.
    waitingOn:
      status.type === "closed"
        ? null
        : (input.waitingOn ??
          (handoff === null ? null : handoffTurnHolder(handoff.state, assigneeId, handoff.requestedBy))),
    priority: input.priority ?? null,
    dueDate: input.dueDate ?? null,
    startDate: input.startDate ?? null,
    // A brand-new task is never born asleep; snoozing is an explicit update.
    snoozedUntil: null,
    blockedNote: null,
    tags,
    position: nextTaskPosition(sql, listRow.id, status.id),
    createdBy: t.actor.userId,
    createdAt: t.now,
    updatedAt: t.now,
    closedAt: status.type === "closed" ? t.now : null,
    clickupId: null,
    handoff,
  };

  insertTaskRow(sql, task);
  t.emit("create", "task", taskId, task);
  t.audit("task.create", taskId, { listId: task.listId, title: task.title });

  // Inline subtasks: each gets its own delta so clients patch incrementally.
  for (const sub of input.subtasks ?? []) {
    applySubtaskCreate(host, t, {
      taskId,
      title: sub.title,
      assigneeId: sub.assigneeId ?? null,
      dueDate: null,
    });
  }
  return task;
}

export function updateTask(host: WorkspaceHost, input: UpdateTaskInput, actor: string | Actor): Task {
  return host.runTaskTurn(toActor(actor), (t) => {
    assertTaskWritable(host.sql, t.actor, input.taskId);
    return applyTaskUpdate(host, t, input, "task.update");
  });
}

/** A new assignee, with who chose them; see humanAssigner for who counts. */
function patchAssignee(
  sql: SqlStorage,
  t: Turn,
  p: RowPatch,
  next: string | null | undefined,
  current: string | null
): void {
  if (next === undefined || next === current) return;
  requireAssignee(sql, next);
  const assignedBy = humanAssigner(t, next);
  p.set("assignee_id", next);
  p.set("assigned_by", assignedBy);
  p.set("assigned_at", assignedBy === null ? null : t.now);
}

function patchStatusChange(
  sql: SqlStorage,
  t: Turn,
  p: RowPatch,
  before: Task,
  statusName: string | undefined,
  explicitHandoff: Handoff | undefined
): { endsClosed: boolean; handoff: Handoff | undefined } {
  const status = statusName === undefined ? undefined : resolveStatusName(sql, before.listId, statusName);
  if (status === undefined || status.id === before.statusId) {
    return { endsClosed: before.closedAt !== null, handoff: explicitHandoff };
  }
  p.set("status_id", status.id);
  // Closed-type membership is what drives closedAt, both directions.
  const closing = status.type === "closed";
  if (closing !== (before.closedAt !== null)) p.set("closed_at", closing ? t.now : null);
  // The task joins the end of its new column.
  p.set("position", nextTaskPosition(sql, before.listId, status.id));
  return { endsClosed: closing, handoff: explicitHandoff ?? impliedHandoff(t, before, closing) };
}

/**
 * Resolve who holds the turn after an update. Closed tasks clear it; an explicit
 * waitingOn wins otherwise; changing a handoff or owner updates it by state rules.
 */
function resolveNextWaitingOn(
  explicitWaitingOn: string | null | undefined,
  before: Task,
  finalAssigneeId: string | null,
  finalHandoff: Handoff | null,
  endsClosed: boolean
): string | null {
  if (endsClosed) return null;
  if (explicitWaitingOn !== undefined) return explicitWaitingOn;
  const assigneeChanged = finalAssigneeId !== before.assigneeId;
  const handoffMoved = finalHandoff !== null && finalHandoff.state !== before.handoff?.state;
  if (finalHandoff !== null && (handoffMoved || assigneeChanged)) {
    return handoffTurnHolder(finalHandoff.state, finalAssigneeId, finalHandoff.requestedBy);
  }
  return assigneeChanged ? null : before.waitingOn;
}

function patchHandoffColumns(
  p: RowPatch,
  handoff: Handoff | undefined,
  beforeHandoff: Handoff | null
): void {
  if (handoff === undefined || JSON.stringify(handoff) === JSON.stringify(beforeHandoff)) return;
  const [requestedBy, state, returnFormat, context, stateChangedAt] = handoffValues(handoff);
  p.set("handoff_requested_by", requestedBy);
  p.set("handoff_state", state);
  p.set("handoff_return", returnFormat);
  p.set("handoff_context", context);
  p.set("handoff_state_changed_at", stateChangedAt);
}

/** Emit and audit whatever differs from `before` once a task row has been rewritten. */
function commitTaskChange(sql: SqlStorage, t: Turn, before: Task, action: string): Task {
  const after = requireTask(sql, before.id);
  const patch = diffOf(before, after, TASK_DIFF_KEYS);
  if (Object.keys(patch).length === 0) return after;
  patch.updatedAt = after.updatedAt;
  // `prev` lets status_changed / assignee_changed / tag_added rules see what
  // the value used to be; a Delta's data holds changed fields only.
  t.emit("update", "task", after.id, patch, { prev: prevOf(before, patch) });
  t.audit(action, after.id, patch);
  return after;
}

/**
 * `handoff` is internal (replyHandoff), for the same reason as on
 * applyTaskCreate: UpdateTaskInput cannot carry it. It lands in the same
 * UPDATE as any status move, so a handoff closing its task is one delta.
 */
export function applyTaskUpdate(
  host: WorkspaceHost,
  t: Turn,
  input: UpdateTaskInput,
  action: string,
  explicitHandoff?: Handoff
): Task {
  const { sql } = host;
  const before = requireTask(sql, input.taskId);
  const p = new RowPatch();

  p.setIf(input.title, before.title, "title");
  p.setIf(input.description, before.description, "description");
  patchAssignee(sql, t, p, input.assigneeId, before.assigneeId);
  requireAssignee(sql, input.waitingOn, "waitingOn");

  p.setIf(input.priority, before.priority, "priority");
  p.setIf(input.dueDate, before.dueDate, "due_date");
  p.setIf(input.startDate, before.startDate, "start_date");
  // Snooze and its note are ordinary nullable fields: null clears them, and
  // they ride the normal changed-fields delta. Nothing here touches the
  // status — a task wakes up exactly where it went to sleep.
  p.setIf(input.snoozedUntil, before.snoozedUntil, "snoozed_until");
  p.setIf(input.blockedNote, before.blockedNote, "blocked_note");
  if (input.tags !== undefined) {
    const tags = normalizeTags(input.tags);
    if (JSON.stringify(tags) !== JSON.stringify(before.tags)) {
      p.set("tags", JSON.stringify(tags));
      p.set("tags_text", tagsText(tags));
    }
  }

  const { endsClosed, handoff } = patchStatusChange(sql, t, p, before, input.status, explicitHandoff);
  const nextWaitingOn = resolveNextWaitingOn(
    input.waitingOn,
    before,
    input.assigneeId === undefined ? before.assigneeId : input.assigneeId,
    handoff ?? before.handoff,
    endsClosed
  );
  p.setIf(nextWaitingOn, before.waitingOn, "waiting_on");

  // A turn note says what the next person needs to do, so it only makes
  // sense on a change that hands the turn to someone. Checked before any
  // write, because a throw does not roll back what the turn already wrote.
  if (input.turnNote !== undefined && (nextWaitingOn === null || nextWaitingOn === before.waitingOn)) {
    throw new Error(
      nextWaitingOn === null
        ? "turnNote needs waitingOn set to a person in the same update (and the task left open)."
        : `The turn is already on ${nextWaitingOn}, so there is nothing to pass. Use a comment to add a note.`
    );
  }
  patchHandoffColumns(p, handoff, before.handoff);

  if (p.isEmpty) return before;

  p.set("updated_at", t.now);
  p.update(sql, "tasks", before.id);
  const after = commitTaskChange(sql, t, before, action);
  // The note is an ordinary comment, so it shows in the thread for everyone;
  // notifyForDelta quotes it in the turn email instead of sending a second one.
  if (input.turnNote !== undefined) applyCommentCreate(host, t, { taskId: after.id, body: input.turnNote });
  return after;
}

export function moveTask(host: WorkspaceHost, input: MoveTaskInput, actor: string | Actor): Task {
  return host.runTaskTurn(toActor(actor), (t) => {
    // Both ends: you may not drag a task out of a space you cannot see, and
    // you may not smuggle one into a private space you are not a member of.
    assertTaskWritable(host.sql, t.actor, input.taskId);
    if (input.listId !== undefined) assertListWritable(host.sql, t.actor, input.listId);
    return applyTaskMove(host, t, input, "task.move");
  });
}

/** A named status, or the task's own; statuses are per-list, so a cross-list move re-resolves it by name. */
function resolveMoveStatus(sql: SqlStorage, before: Task, targetListId: string, name: string | undefined): Status {
  if (name !== undefined) return resolveStatusName(sql, targetListId, name);
  const current = getStatus(sql, before.statusId);
  const kept =
    targetListId === before.listId
      ? current
      : listStatuses(sql, targetListId).find((s) => s.name.toLowerCase() === current?.name.toLowerCase());
  return kept ?? openStatus(sql, targetListId);
}

export function applyTaskMove(
  host: WorkspaceHost,
  t: Turn,
  input: MoveTaskInput,
  action: string
): Task {
  const { sql } = host;
  const before = requireTask(sql, input.taskId);
  const targetListId = input.listId ?? before.listId;
  if (input.listId !== undefined) requireListRow(sql, input.listId);
  const status = resolveMoveStatus(sql, before, targetListId, input.status);

  let { position } = input;
  if (position === undefined) {
    // Clients omit `position` when their own midpoint would underflow, so
    // renumber the target column first and only then append. Either way the
    // Task returned below carries the authoritative final position.
    if (columnHasCollapsed(sql, targetListId, status.id)) {
      rebalanceTaskColumn(sql, targetListId, status.id);
    }
    position = nextTaskPosition(sql, targetListId, status.id);
  }

  const closing = status.type === "closed";
  const handoff = impliedHandoff(t, before, closing);
  const p = new RowPatch();
  p.set("list_id", targetListId);
  p.set("status_id", status.id);
  p.set("position", position);
  p.set("closed_at", closing ? (before.closedAt ?? t.now) : null);
  p.set("updated_at", t.now);
  if (closing) p.set("waiting_on", null);
  else if (handoff !== undefined) {
    p.set("waiting_on", handoffTurnHolder(handoff.state, before.assigneeId, handoff.requestedBy));
  }
  patchHandoffColumns(p, handoff, before.handoff);
  p.update(sql, "tasks", before.id);

  // A client-supplied midpoint can collapse after enough inserts; renumber
  // the column once and re-read rather than let ordering go non-deterministic.
  const neighbours = sql
    .exec<{ prev: number | null; next: number | null }>(
      `SELECT (SELECT MAX(position) FROM tasks WHERE list_id = ? AND status_id = ? AND position < ?) AS prev,
              (SELECT MIN(position) FROM tasks WHERE list_id = ? AND status_id = ? AND position > ?) AS next`,
      targetListId,
      status.id,
      position,
      targetListId,
      status.id,
      position
    )
    .one();
  if (needsRebalance(neighbours.prev, position) || needsRebalance(position, neighbours.next)) {
    rebalanceTaskColumn(sql, targetListId, status.id);
  }
  return commitTaskChange(sql, t, before, action);
}

/**
 * Per-item results: one bad row never rolls back the good ones, and the
 * caller can retry exactly the failures.
 */
export function bulkUpdate(
  host: WorkspaceHost,
  input: BulkUpdateInput,
  actor: string | Actor
): BulkResult {
  return host.runTurn(toActor(actor), (t) => {
    const results: BulkResult["results"] = [];
    for (const update of input.updates) {
      try {
        // Per item, like every other bulk failure: one task in a space the
        // caller cannot see fails that row and leaves the rest of the batch.
        assertTaskWritable(host.sql, t.actor, update.taskId);
        const task = applyTaskUpdate(host, t, update, "task.bulk_update");
        results.push({ taskId: task.id, ok: true, error: null });
      } catch (err) {
        results.push({
          taskId: update.taskId ?? null,
          ok: false,
          error: errorMessage(err),
        });
      }
    }
    return { results };
  });
}

/**
 * An attachments row about to be deleted is the only record of its R2 key, so
 * park the key in pending_object_deletes first: the route's waitUntil (or the
 * backup job's daily sweep, if the Worker is evicted before that runs) deletes
 * the object and clears the row afterward.
 */
function parkObjectDelete(sql: SqlStorage, r2Key: string, now: number): void {
  sql.exec("INSERT OR IGNORE INTO pending_object_deletes (r2_key, enqueued_at) VALUES (?, ?)", r2Key, now);
}

/** Returns the r2Keys of any deleted attachments so the caller can clean up R2. */
export function deleteTask(
  host: WorkspaceHost,
  taskId: string,
  actor: string | Actor
): { ok: true; r2Keys: string[] } {
  return host.runTurn(toActor(actor), (t) => {
    const { sql } = host;
    const task = requireTask(sql, taskId);
    const spaceId = spaceIdForTask(sql, taskId);
    assertSpaceWritable(sql, t.actor, spaceId);
    // Subtasks are in the snapshot, so they need their own delete deltas.
    // Comments and attachments are lazy-loaded per task and need none.
    const subtaskIds = column(sql, "SELECT id FROM subtasks WHERE task_id = ?", taskId);
    const r2Keys = column(sql, "SELECT r2_key FROM attachments WHERE task_id = ?", taskId);
    for (const r2Key of r2Keys) parkObjectDelete(sql, r2Key, t.now);

    // automation_due_fires: the engine's due-date fired-guard would otherwise
    // keep dead rows.
    for (const table of ["subtasks", "comments", "attachments", "automation_due_fires"]) {
      sql.exec(`DELETE FROM ${table} WHERE task_id = ?`, taskId);
    }
    sql.exec("DELETE FROM tasks WHERE id = ?", taskId);

    // The rows are gone by now, so the space is passed explicitly: the
    // broadcast filter still has to know which board these deletes belong to.
    for (const sid of subtaskIds) t.emit("delete", "subtask", sid, null, { taskId, spaceId });
    t.emit("delete", "task", taskId, null, { spaceId });
    t.audit("task.delete", taskId, { listId: task.listId, title: task.title });
    return { ok: true, r2Keys };
  });
}

/**
 * Drops rows from pending_object_deletes once the caller has actually
 * removed the R2 objects (a delete route's waitUntil, or the backup job's
 * sweep). Not wrapped in runTurn: this is bookkeeping cleanup for storage
 * that already has no workspace-visible representation, not a mutation —
 * it has no actor, produces no delta, and belongs in no audit log.
 */
export function clearPendingObjectDeletes(
  sql: SqlStorage,
  r2Keys: string[]
): { ok: true; cleared: number } {
  for (const r2Key of r2Keys) {
    sql.exec("DELETE FROM pending_object_deletes WHERE r2_key = ?", r2Key);
  }
  return { ok: true, cleared: r2Keys.length };
}

// =========================================================================
// Subtasks (Asana-style: done/not-done, no statuses)
// =========================================================================

export function createSubtask(
  host: WorkspaceHost,
  input: ParsedSubtaskInput,
  actor: string | Actor
): Subtask {
  return host.runTurn(toActor(actor), (t) => {
    assertTaskWritable(host.sql, t.actor, input.taskId);
    return applySubtaskCreate(host, t, {
      taskId: input.taskId,
      title: input.title,
      assigneeId: input.assigneeId ?? null,
      dueDate: input.dueDate ?? null,
      note: input.note ?? null,
    });
  });
}

export function applySubtaskCreate(
  host: WorkspaceHost,
  t: Turn,
  input: { taskId: string; title: string; assigneeId: string | null; dueDate: number | null; note?: string | null }
): Subtask {
  const { sql } = host;
  requireTask(sql, input.taskId);
  requireAssignee(sql, input.assigneeId);
  const assignedBy = humanAssigner(t, input.assigneeId);
  const subtask: Subtask = {
    id: id("sb_"),
    taskId: input.taskId,
    title: input.title,
    done: false,
    assigneeId: input.assigneeId,
    assignedBy,
    assignedAt: assignedBy === null ? null : t.now,
    dueDate: input.dueDate,
    note: input.note ?? null,
    position: nextSubtaskPosition(sql, input.taskId),
    createdAt: t.now,
  };
  sql.exec(
    `INSERT INTO subtasks (id, task_id, title, done, assignee_id, assigned_by, assigned_at,
                           due_date, note, position, created_at)
     VALUES (?, ?, ?, 0, ?, ?, ?, ?, ?, ?, ?)`,
    subtask.id,
    subtask.taskId,
    subtask.title,
    subtask.assigneeId,
    subtask.assignedBy,
    subtask.assignedAt,
    subtask.dueDate,
    subtask.note,
    subtask.position,
    subtask.createdAt
  );
  t.emit("create", "subtask", subtask.id, subtask, { taskId: subtask.taskId });
  t.audit("subtask.create", subtask.id, { taskId: subtask.taskId, title: subtask.title });
  return subtask;
}

/** The subtask, once the actor is known to be allowed to change its task. */
function writableSubtask(sql: SqlStorage, t: Turn, subtaskId: string): Subtask {
  const subtask = requireSubtask(sql, subtaskId);
  assertTaskWritable(sql, t.actor, subtask.taskId);
  return subtask;
}

export function updateSubtask(
  host: WorkspaceHost,
  input: {
    subtaskId: string;
    title?: string;
    assigneeId?: string | null;
    dueDate?: number | null;
    note?: string | null;
    position?: number;
  },
  actor: string | Actor
): Subtask {
  return host.runTurn(toActor(actor), (t) => {
    const { sql } = host;
    const before = writableSubtask(sql, t, input.subtaskId);
    const p = new RowPatch();
    p.setIf(input.title, before.title, "title");
    patchAssignee(sql, t, p, input.assigneeId, before.assigneeId);
    p.setIf(input.dueDate, before.dueDate, "due_date");
    p.setIf(input.note, before.note, "note");
    p.setIf(input.position, before.position, "position");
    if (p.isEmpty) return before;
    p.update(sql, "subtasks", before.id);
    const after = requireSubtask(sql, before.id);
    const patch = diffOf(before, after, [
      "title",
      "assigneeId",
      "assignedBy",
      "assignedAt",
      "dueDate",
      "note",
      "position",
      "done",
    ]);
    t.emit("update", "subtask", after.id, patch, { taskId: after.taskId });
    t.audit("subtask.update", after.id, patch);
    return after;
  });
}

export function toggleSubtask(
  host: WorkspaceHost,
  input: ParsedToggleInput,
  actor: string | Actor
): Subtask {
  return host.runTurn(toActor(actor), (t) => {
    const { sql } = host;
    const before = writableSubtask(sql, t, input.subtaskId);
    const { done } = input;
    if (before.done === done) return before;
    sql.exec("UPDATE subtasks SET done = ? WHERE id = ?", done ? 1 : 0, before.id);
    // all_subtasks_done is a trigger the engine derives from this delta.
    t.emit("update", "subtask", before.id, { done }, { taskId: before.taskId });
    t.audit("subtask.toggle", before.id, { done, taskId: before.taskId });
    return { ...before, done };
  });
}

export function deleteSubtask(
  host: WorkspaceHost,
  subtaskId: string,
  actor: string | Actor
): { ok: true } {
  return host.runTurn(toActor(actor), (t) => {
    const { sql } = host;
    const { taskId } = writableSubtask(sql, t, subtaskId);
    const spaceId = spaceIdForTask(sql, taskId);
    sql.exec("DELETE FROM subtasks WHERE id = ?", subtaskId);
    t.emit("delete", "subtask", subtaskId, null, { taskId, spaceId });
    t.audit("subtask.delete", subtaskId, { taskId });
    return { ok: true };
  });
}

// =========================================================================
// Comments
// =========================================================================

export function createComment(
  host: WorkspaceHost,
  input: ParsedCommentInput,
  actor: string | Actor
): Comment {
  return host.runTurn(toActor(actor), (t) => {
    // A missing task resolves to no space, so this passes and the not-found
    // error comes from applyCommentCreate's requireTaskRow instead.
    assertTaskWritable(host.sql, t.actor, input.taskId);
    // Every reply check runs before the comment is written, since a throw
    // does not roll back what the turn already wrote.
    const reply = input.emailToRequester === true ? requireEmailReply(host, t.actor, input.taskId) : null;
    const comment = applyCommentCreate(host, t, input, reply?.target.to ?? null);
    if (reply !== null) {
      const { target, title } = reply;
      const payload: SideEffectPayload = {
        kind: "email-reply",
        to: target.to,
        alias: target.alias,
        subject: replySubject(title),
        body: comment.body,
        inReplyTo: target.inReplyTo,
        references: target.references,
        taskId: comment.taskId,
        commentId: comment.id,
      };
      t.enqueue(payload);
      t.audit("comment.email_reply", comment.id, { taskId: comment.taskId, to: target.to });
    }
    return comment;
  });
}

/**
 * The checks for emailing a comment back: a person in the web app, or an api
 * key an owner or admin allowed to (never MCP, and never a key nobody
 * allowed, so no agent writes to a client on its own), replies turned on,
 * and a requester to write to.
 */
function requireEmailReply(
  host: WorkspaceHost,
  actor: Actor,
  taskId: string
): { target: EmailReplyTarget; title: string } {
  if (!mayEmailRequesters(host.sql, actor)) {
    throw new Error(
      "Email replies need an API key allowed to email requesters (PATCH /api/api-keys/:id), and never go over MCP."
    );
  }
  if (!isEmailIntakeReplyEnabled(host.env)) throw new Error("Email replies are turned off.");
  const task = requireTask(host.sql, taskId);
  const target = emailReplyTarget(host, task);
  if (target === null) {
    throw new Error(`Task ${taskId} has no email sender to reply to.`);
  }
  return { target, title: task.title };
}

function mayEmailRequesters(sql: SqlStorage, actor: Actor): boolean {
  if (actor.via === "ui") return actor.apiKeyId === null;
  if (actor.via !== "api" || actor.apiKeyId === null) return false;
  const row = firstRow<Pick<ApiKeyRow, "can_email_requesters" | "revoked_at">>(
    sql,
    "SELECT can_email_requesters, revoked_at FROM api_keys WHERE id = ?",
    actor.apiKeyId
  );
  return row !== undefined && row.revoked_at === null && row.can_email_requesters === 1;
}

/** The comment write itself, shared with ingestEmail. Callers check access. */
export function applyCommentCreate(
  host: WorkspaceHost,
  t: Turn,
  input: ParsedCommentInput,
  emailTo: string | null = null
): Comment {
  const { sql } = host;
  const { snoozedUntil } = requireTask(sql, input.taskId);
  const comment: Comment = {
    id: id("cm_"),
    taskId: input.taskId,
    authorId: t.actor.userId,
    body: input.body,
    createdAt: t.now,
    // How it arrived: "api"/"mcp" is the author's agent, "ui" the person,
    // "webhook" an inbound email. Recorded on the row, not inferred later.
    via: t.actor.via,
    emailTo,
    emailStatus: emailTo === null ? null : "sending",
  };
  sql.exec(
    `INSERT INTO comments (id, task_id, author_id, body, created_at, via, email_to, email_status)
     VALUES (?, ?, ?, ?, ?, ?, ?, ?)`,
    comment.id,
    comment.taskId,
    comment.authorId,
    comment.body,
    comment.createdAt,
    comment.via,
    comment.emailTo,
    comment.emailStatus
  );
  t.emit("create", "comment", comment.id, comment, { taskId: comment.taskId });
  t.audit("comment.create", comment.id, { taskId: comment.taskId });
  // Activity wakes a snoozed task, in this same turn: the comment delta and
  // the task's snoozedUntil -> null delta commit and broadcast together, so
  // nobody ever sees the comment land on a card that is still asleep.
  if (wakesOnComment(snoozedUntil)) {
    applyTaskUpdate(host, t, { taskId: comment.taskId, snoozedUntil: null }, "task.wake");
  }
  return comment;
}

export function deleteComment(
  host: WorkspaceHost,
  commentId: string,
  actor: string | Actor
): { ok: true } {
  return host.runTurn(toActor(actor), (t) => {
    const { sql } = host;
    const row = commentRow(sql, commentId);
    if (!row) throw new Error(`Comment ${commentId} not found.`);
    assertTaskWritable(sql, t.actor, row.task_id);
    const spaceId = spaceIdForTask(sql, row.task_id);
    sql.exec("DELETE FROM comments WHERE id = ?", commentId);
    t.emit("delete", "comment", commentId, null, { spaceId });
    t.audit("comment.delete", commentId, { taskId: row.task_id });
    return { ok: true };
  });
}

// =========================================================================
// Attachments — the api Worker does the R2 upload, the DO owns the metadata
// =========================================================================

export function createAttachment(
  host: WorkspaceHost,
  input: CreateAttachmentInput,
  actor: string | Actor
): Attachment {
  return host.runTurn(toActor(actor), (t) => {
    requireTask(host.sql, input.taskId);
    assertTaskWritable(host.sql, t.actor, input.taskId);
    return applyAttachmentCreate(host, t, input);
  });
}

/**
 * The metadata write, shared with ingestEmail. Honours a caller-supplied id
 * (the R2 key embeds it); callers check the task exists and is writable.
 */
export function applyAttachmentCreate(
  host: WorkspaceHost,
  t: Turn,
  input: CreateAttachmentInput
): Attachment {
  const attachment: Attachment = {
    id: input.id ?? id("at_"),
    taskId: input.taskId,
    filename: input.filename,
    r2Key: input.r2Key,
    storageProvider: "r2",
    driveFileId: null,
    driveWebViewLink: null,
    driveDestination: null,
    migrationState: "r2",
    size: input.size,
    mimeType: input.mimeType,
    uploadedBy: t.actor.userId,
    createdAt: t.now,
  };
  host.sql.exec(
    `INSERT INTO attachments (id, task_id, filename, r2_key, size, mime_type, uploaded_by, created_at)
     VALUES (?, ?, ?, ?, ?, ?, ?, ?)`,
    attachment.id,
    attachment.taskId,
    attachment.filename,
    attachment.r2Key,
    attachment.size,
    attachment.mimeType,
    attachment.uploadedBy,
    attachment.createdAt
  );
  t.emit("create", "attachment", attachment.id, attachment, { taskId: attachment.taskId });
  t.audit("attachment.create", attachment.id, {
    taskId: attachment.taskId,
    filename: attachment.filename,
  });
  return attachment;
}

/**
 * Make a verified Drive file canonical while retaining the R2 key until a
 * separate, read-back-gated cleanup call succeeds.
 */
export function setAttachmentDriveStorage(
  host: WorkspaceHost,
  input: SetAttachmentDriveStorageInput,
  actor: string | Actor
): Attachment {
  return host.runTurn(toActor(actor), (t) => {
    const { sql } = host;
    requirePrivileged(sql, t.actor, "Finalizing Drive attachment storage");
    const before = requireAttachment(sql, input.attachmentId);
    if (before.storageProvider === "drive") {
      if (
        before.driveFileId !== input.driveFileId ||
        before.driveWebViewLink !== input.driveWebViewLink ||
        before.driveDestination !== input.driveDestination
      ) {
        throw new Error(`Attachment ${input.attachmentId} already points at a different Drive file.`);
      }
      return before;
    }
    sql.exec(
      `UPDATE attachments
       SET storage_provider = 'drive',
           drive_file_id = ?,
           drive_web_view_link = ?,
           drive_destination = ?,
           migration_state = 'cleanup_pending'
       WHERE id = ?`,
      input.driveFileId,
      input.driveWebViewLink,
      input.driveDestination,
      input.attachmentId
    );
    const after = requireAttachment(sql, input.attachmentId);
    t.emit("update", "attachment", after.id, after, { taskId: after.taskId });
    t.audit("attachment.storage.drive", after.id, {
      taskId: after.taskId,
      driveFileId: after.driveFileId,
      driveDestination: after.driveDestination,
      migrationState: after.migrationState,
    });
    return after;
  });
}

/** Mark cleanup complete only for the exact Drive file the caller read back. */
export function markAttachmentDriveCleanupComplete(
  host: WorkspaceHost,
  attachmentId: string,
  driveFileId: string,
  actor: string | Actor
): Attachment {
  return host.runTurn(toActor(actor), (t) => {
    const { sql } = host;
    requirePrivileged(sql, t.actor, "Completing Drive attachment cleanup");
    const before = requireAttachment(sql, attachmentId);
    if (before.storageProvider !== "drive" || before.driveFileId !== driveFileId) {
      throw new Error(`Attachment ${attachmentId} does not match Drive file ${driveFileId}.`);
    }
    if (before.migrationState === "complete") return before;
    if (before.migrationState !== "cleanup_pending") {
      throw new Error(`Attachment ${attachmentId} is not awaiting R2 cleanup.`);
    }
    sql.exec("UPDATE attachments SET migration_state = 'complete' WHERE id = ?", attachmentId);
    const after = requireAttachment(sql, attachmentId);
    t.emit("update", "attachment", after.id, after, { taskId: after.taskId });
    t.audit("attachment.storage.r2_deleted", after.id, {
      taskId: after.taskId,
      driveFileId,
      r2Key: after.r2Key,
    });
    return after;
  });
}

/**
 * Returns the r2Key so the caller can delete the object from R2 (and clear
 * the pending_object_deletes row this parks in the same turn).
 */
export function deleteAttachment(
  host: WorkspaceHost,
  attachmentId: string,
  actor: string | Actor
): { ok: true; r2Key: string } {
  return host.runTurn(toActor(actor), (t) => {
    const { sql } = host;
    const before = requireAttachment(sql, attachmentId);
    assertTaskWritable(sql, t.actor, before.taskId);
    const spaceId = spaceIdForTask(sql, before.taskId);
    parkObjectDelete(sql, before.r2Key, t.now);
    sql.exec("DELETE FROM attachments WHERE id = ?", attachmentId);
    t.emit("delete", "attachment", attachmentId, null, { spaceId });
    t.audit("attachment.delete", attachmentId, { taskId: before.taskId });
    return { ok: true, r2Key: before.r2Key };
  });
}
