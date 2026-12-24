import { errorMessage, mergeNotificationPrefs, type Actor, type NotificationPref, type Task } from "@flow/shared";
import { drainAutomations, loadTaskFacts } from "./automation-apply.js";
import { taskUrl } from "./automation/template.js";
import type { AutomationDelta, SideEffectPayload, TaskFacts } from "./automation/types.js";
import {
  type WorkspaceHost,
  findTask,
  hasRealEmail,
  markEmailReply,
  recordDeliveryFailure,
  spaceIdForDelta,
  userById,
} from "./db-helpers.js";
import {
  type NotifyKind,
  PREF_KEY,
  notificationTag,
  readNotificationPrefs,
  recipientsFor,
  renderNotification,
  writeNotificationPrefs,
} from "./notifications.js";
import { appHostname, isSandbox } from "./env.js";
import { toSpaceVisibility } from "./rows.js";
import { SIDE_EFFECTS_MESSAGE_BYTES, chunkSideEffects } from "./side-effect-size.js";
import { column, scalar } from "./sql.js";
import { getStatus } from "./statuses.js";
import { Turn } from "./turn.js";
import { userSeesSpace } from "./visibility.js";
import { broadcastDeltas, resyncForSpaceMoves } from "./ws.js";

// =========================================================================
// Mutation turns
// =========================================================================

export function executeTurn<T>(host: WorkspaceHost, actor: Actor, fn: (t: Turn) => T): T {
  // Before anything is written, so a refused turn changes nothing.
  if (isSandbox(host.env)) host.sandboxWrites.take();
  const t = new Turn(host.sql, actor, Date.now(), (entity, entityId, taskId) =>
    spaceIdForDelta(host.sql, entity, entityId, taskId)
  );
  const result = fn(t);
  drainAutomations(host, t);
  // After automations, so a rule that reassigns or moves a task also notifies.
  drainNotifications(host, t);
  // After automations too: a move_to_list rule can carry a task across spaces.
  resyncForSpaceMoves(host, t);
  flushTurn(host, t);
  return result;
}

/**
 * A mutation turn whose result is a Task, re-read after the automation drain.
 *
 * Automations run inline in this same turn, so by the time the turn ends the
 * row may no longer look like what the mutation itself wrote — a rule can have
 * moved the task, changed its status or retagged it. Returning the pre-drain
 * value made `move()` report the status the caller asked for while the board
 * (fed by deltas) showed the automation's. Re-reading closes that gap.
 *
 * The row can only be missing if something deleted the task mid-turn, which
 * nothing does today; the pre-drain value is the honest fallback.
 */
export function executeTaskTurn(host: WorkspaceHost, actor: Actor, fn: (t: Turn) => Task): Task {
  const before = host.runTurn(actor, fn);
  return findTask(host.sql, before.id) ?? before;
}

// =========================================================================
// Notification preferences (per user, self-service via the REST layer)
// =========================================================================

/** Merge the patch onto the user's current prefs and persist the full set. */
export function setNotificationPrefs(
  sql: SqlStorage,
  userId: string,
  patch: Partial<NotificationPref>
): NotificationPref {
  const next = mergeNotificationPrefs({ ...readNotificationPrefs(sql, userId), ...patch });
  writeNotificationPrefs(sql, userId, next, Date.now());
  return next;
}

// =========================================================================
// System email notifications
//
// Independent of automation rules: always-on per each recipient's prefs. Runs
// after the automation drain so a rule-driven reassign/move/status change also
// notifies. A recipient is never emailed about their own action.
// =========================================================================

/** One thing that happened to a task, as its email describes it. */
interface Change {
  kind: NotifyKind;
  /** Who an assignment or a passed turn landed on. */
  landedOn?: string | null;
  statusName?: string;
  commentBody?: string;
}

function drainNotifications(host: WorkspaceHost, t: Turn): void {
  for (const { delta } of t.entries) {
    try {
      notifyForDelta(host, t, delta);
    } catch (err) {
      console.error("notification failed", delta.entity, delta.id, err);
    }
  }
}

function notifyForDelta(host: WorkspaceHost, t: Turn, delta: AutomationDelta): void {
  if (delta.entity === "task" && delta.op === "create") {
    notifyTaskCreate(host, t, delta);
  } else if (delta.entity === "task" && delta.op === "update") {
    notifyTaskUpdate(host, t, delta);
  } else if (delta.entity === "comment" && delta.op === "create") {
    notifyCommentCreate(host, t, delta);
  }
}

function notifyTaskCreate(host: WorkspaceHost, t: Turn, delta: AutomationDelta): void {
  // Only handoffs: an ordinary task created with an assignee has never emailed
  // anyone (assignment notifications ride the update path).
  if (delta.data?.["handoff"] == null) return;
  const facts = loadTaskFacts(host.sql, delta.id);
  if (facts !== null) notify(host, t, facts, delta.actorUserId, { kind: "assigned", landedOn: assignedTo(delta) });
}

function notifyTaskUpdate(host: WorkspaceHost, t: Turn, delta: AutomationDelta): void {
  const data = delta.data ?? {};
  const facts = loadTaskFacts(host.sql, delta.id);
  if (facts === null) return;
  const actorId = delta.actorUserId;

  if ("assigneeId" in data) {
    notify(host, t, facts, actorId, { kind: "assigned", landedOn: assignedTo(delta) });
  }
  const passedTo = turnPassedTo(delta);
  if (passedTo !== undefined && facts.task.closedAt === null) {
    const commentBody = turnCommentBody(t, delta.id, actorId);
    notify(host, t, facts, actorId, { kind: "turn", landedOn: passedTo, commentBody });
  }
  if ("statusId" in data) {
    const statusName = getStatus(host.sql, String(data["statusId"]))?.name ?? facts.statusName;
    // Status ids are per-list: a cross-list move from "Done" to "Done" swaps
    // the id but is not a status change anyone should be emailed about.
    const prevStatusId = delta.prev?.["statusId"];
    const prevName =
      typeof prevStatusId === "string" ? getStatus(host.sql, prevStatusId)?.name : undefined;
    if (prevName?.toLowerCase() !== statusName.toLowerCase()) {
      notify(host, t, facts, actorId, { kind: "status", statusName });
    }
  }
}

function notifyCommentCreate(host: WorkspaceHost, t: Turn, delta: AutomationDelta): void {
  const taskId = commentedTaskId(delta);
  const facts = taskId === undefined ? null : loadTaskFacts(host.sql, taskId);
  if (facts === null) return;
  // Whoever this same change passed the turn to reads the comment in their
  // "Your turn" email, so they aren't sent it twice.
  const toldByTurn = turnEmailRecipient(host.sql, t, delta.actorUserId, facts);
  const commentBody = String(delta.data?.["body"] ?? "");
  notify(host, t, facts, delta.actorUserId, { kind: "comment", commentBody }, toldByTurn);
}

function assignedTo(delta: AutomationDelta): string | null {
  return (delta.data?.["assigneeId"] as string | null | undefined) ?? null;
}

/**
 * Who a task update passes the turn to (null when it clears it). Undefined when
 * it leaves the turn alone, or when the same change also assigned that person:
 * they get one email, not two.
 */
function turnPassedTo(delta: AutomationDelta): string | null | undefined {
  const data = delta.data ?? {};
  if (!("waitingOn" in data)) return undefined;
  const next = (data["waitingOn"] as string | null) ?? null;
  return "assigneeId" in data && data["assigneeId"] === next ? undefined : next;
}

function commentedTaskId(delta: AutomationDelta): string | undefined {
  return delta.taskId ?? (delta.data?.["taskId"] as string | undefined);
}

/** The actor's latest comment on the task in this turn: the note that came with a pass. */
function turnCommentBody(t: Turn, taskId: string, actorId: string): string | undefined {
  let body: string | undefined;
  for (const { delta } of t.entries) {
    if (delta.entity !== "comment" || delta.op !== "create" || delta.actorUserId !== actorId) continue;
    if (commentedTaskId(delta) === taskId) body = String(delta.data?.["body"] ?? "");
  }
  return body;
}

/**
 * Who this turn's changes send a "Your turn" email to for the task, or null.
 * Mirrors the turn branch of notifyTaskUpdate, including the preference gate,
 * so a comment is only held back from someone who really gets that email.
 */
function turnEmailRecipient(sql: SqlStorage, t: Turn, actorId: string, { task }: TaskFacts): string | null {
  if (task.closedAt !== null) return null;
  let recipient: string | null = null;
  for (const { delta } of t.entries) {
    if (delta.entity !== "task" || delta.op !== "update" || delta.id !== task.id) continue;
    const passedTo = turnPassedTo(delta);
    if (delta.actorUserId !== actorId || passedTo === undefined) continue;
    recipient = passedTo === actorId ? null : passedTo;
  }
  if (recipient === null) return null;
  return readNotificationPrefs(sql, recipient)[PREF_KEY.turn] ? recipient : null;
}

/** Email one change to everyone it concerns, except `alreadyTold`. */
function notify(
  host: WorkspaceHost,
  t: Turn,
  facts: TaskFacts,
  actorId: string,
  change: Change,
  alreadyTold: string | null = null
): void {
  for (const recipientId of recipientsFor(change.kind, facts.task, actorId, change.landedOn)) {
    if (recipientId !== alreadyTold) sendNotification(host, t, facts, recipientId, actorId, change);
  }
}

/**
 * Resolve one recipient, gate on their prefs and a real email, render the
 * template and enqueue a kind:"email" side effect. Dry-run is applied
 * transitively by the queue consumer (EMAIL_DRY_RUN).
 */
function sendNotification(
  host: WorkspaceHost,
  t: Turn,
  { task, space }: TaskFacts,
  recipientId: string,
  actorId: string,
  { kind, statusName, commentBody }: Change
): void {
  const { sql, env } = host;
  const recipient = userById(sql, recipientId);
  // No user, deactivated, or no real (non-placeholder) email => skip.
  if (recipient === null || recipient.deactivated || !hasRealEmail(recipient.email)) return;

  // Space gate: a stakeholder (task creator / assignee) who can no longer
  // see the task's space — removed from a private space's membership — must
  // not be emailed its titles, statuses or comment bodies. A space row that
  // has gone missing is treated as private (fail closed).
  const stored = column(sql, "SELECT visibility FROM spaces WHERE id = ?", space.id)[0];
  const visibility = toSpaceVisibility(stored ?? "private");
  if (!userSeesSpace(sql, recipient, { id: space.id, visibility })) return;

  if (!readNotificationPrefs(sql, recipientId)[PREF_KEY[kind]]) return;

  const { subject, body } = renderNotification(kind, {
    taskTitle: task.title,
    // APP_HOSTNAME is required deployment config; "localhost" keeps links
    // well-formed (never a real domain) if a deployment forgets to set it.
    taskUrl: taskUrl(appHostname(env), task.id),
    actorName: userById(sql, actorId)?.name ?? "Someone",
    statusName,
    commentBody,
  });
  t.enqueue({
    kind: "email",
    to: [recipient.email],
    cc: [],
    bcc: [],
    subject,
    body,
    ruleId: notificationTag(kind),
    taskId: task.id,
  });
}

function flushTurn(host: WorkspaceHost, t: Turn): void {
  broadcastDeltas(host, t.scopedBroadcastable());

  // Queues' sendBatch caps at 100 messages / 256KB, and each message at
  // 128KB. A single bulk operation (e.g. a bulk status change firing a
  // webhook rule) can enqueue far more than that in one turn, and one big
  // task description can blow the per-message cap, so chunkSideEffects
  // truncates oversized payloads and chunks on both batch limits rather than
  // let sendBatch throw the whole chunk away. Anything that still never
  // reaches the queue gets an ok:false run-log row, because the engine
  // already logged it as "queued".
  const chunks = chunkSideEffects(t.sideEffects, (payload, bytes) =>
    recordEnqueueFailures(
      host,
      [payload],
      `not sent: payload is ${bytes} bytes even after truncation, over the ${SIDE_EFFECTS_MESSAGE_BYTES}-byte queue message budget`
    )
  );
  for (const chunk of chunks) {
    const batch = chunk.map((body) => ({ body }));
    host.ctx.waitUntil(
      host.env.SIDE_EFFECTS.sendBatch(batch).catch((err: unknown) => {
        console.error("side effect enqueue failed", { messages: chunk.length }, err);
        recordEnqueueFailures(
          host,
          chunk,
          `not sent: queue rejected the batch (${errorMessage(err)})`
        );
      })
    );
  }

  // Cheap indexed MIN; only re-arms when an automation queued a new job.
  const next = scalar<number | null>(host.sql, "SELECT MIN(run_at) AS next FROM scheduled_jobs");
  if (next !== null && next !== host.armedAlarm) host.ctx.waitUntil(host.armAlarm());
}

/**
 * Same ok:false row the queue consumer writes for a failed delivery, for
 * side effects that never made it onto the queue at all. Only automation
 * payloads have a rule to log against; notification emails (ruleId
 * "notify:*") get the console line alone. An emailed comment that never
 * reached the queue is marked failed on its card, in a turn of its own
 * because this can run while the turn that wrote it is still flushing.
 */
function recordEnqueueFailures(host: WorkspaceHost, payloads: readonly SideEffectPayload[], detail: string): void {
  for (const payload of payloads) {
    if (payload.kind === "email-reply") {
      host.ctx.waitUntil(Promise.resolve().then(() => markEmailReply(host, payload.commentId, "failed")));
      continue;
    }
    const { ruleId, taskId, kind } = payload;
    if (ruleId.startsWith("notify:")) continue;
    const target = kind === "webhook" ? `webhook ${payload.url}` : "email";
    recordDeliveryFailure(host.sql, { ruleId, taskId, kind, detail: `${target} ${detail}` });
  }
}
