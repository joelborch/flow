// System email notifications: recipient resolution + templates + pref storage.
//
// Pure and dependency-free except for @flow/shared and the tiny taskUrl helper
// shared with automations (so notification links match automation links). The
// DO (packages/core/src/index.ts) is the only caller of the I/O-touching pref
// helpers; the resolution and template functions are pure and unit-tested.
//
// These are NOT automation rules. They evaluate for every committed mutation
// turn, gated only by each recipient's NotificationPref, and reuse the existing
// kind:"email" side-effect (which honors EMAIL_DRY_RUN in the queue consumer).
// The import path never opens a Turn (it writes SQL directly and emits no
// deltas), so — exactly like automations — notifications never fire on import.

import { type NotificationPref, type Task, mergeNotificationPrefs } from "@flow/shared";
import { parseJson } from "./rows.js";
import { column } from "./sql.js";

/** The deltas that produce a notification today. `mention` is not here. */
export type NotifyKind = "assigned" | "turn" | "comment" | "status";

/** Which per-user pref gates each notification kind. */
export const PREF_KEY: Record<NotifyKind, keyof NotificationPref> = {
  assigned: "assigned_to_me",
  // The ball landing on you is a request to act, the same signal as an
  // assignment, so it shares that preference instead of adding a new one.
  turn: "assigned_to_me",
  comment: "comment_on_my_task",
  status: "status_change_on_my_task",
};

/**
 * Who one change is emailed to. An assignment or a passed turn tells only the
 * person it `landedOn`, and nobody when it was cleared (null). A comment or a
 * status change tells the task's stakeholders: its assignee, then its creator.
 *
 * Every path drops the actor, so you are never emailed about your own action,
 * and an assignee who is also the creator is told once.
 */
export function recipientsFor(
  kind: NotifyKind,
  task: Pick<Task, "assigneeId" | "createdBy">,
  actorId: string,
  landedOn: string | null = null
): string[] {
  const candidates = kind === "assigned" || kind === "turn" ? [landedOn] : [task.assigneeId, task.createdBy];
  return [...new Set(candidates)].filter((id): id is string => id !== null && id !== actorId);
}

// ---------------------------------------------------------------------------
// Templates (pure). Markdown bodies; the side-effect consumer renders HTML.
// ---------------------------------------------------------------------------

export interface NotificationInput {
  taskTitle: string;
  taskUrl: string;
  /** Who set the change off (assigner / commenter / mover). */
  actorName: string;
  /** New status display name — status changes only. */
  statusName?: string;
  /** The comment's markdown body — comments, and the note on a turn pass. */
  commentBody?: string;
}

/** As markdown so a `#hash` title or `*stars*` never break the layout. */
function asQuote(markdown: string): string {
  return markdown
    .replace(/\r\n/g, "\n")
    .split("\n")
    .map((line) => `> ${line}`)
    .join("\n");
}

const TEMPLATES: Record<NotifyKind, (input: NotificationInput) => { subject: string; paragraphs: string[] }> = {
  assigned: ({ actorName, taskTitle }) => ({
    subject: `You were assigned: ${taskTitle}`,
    paragraphs: [`**${actorName}** assigned you to **${taskTitle}**.`],
  }),
  turn: ({ actorName, taskTitle, commentBody }) => ({
    subject: `Your turn: ${taskTitle}`,
    paragraphs: [
      `**${actorName}** passed **${taskTitle}** to you. It's your turn.`,
      // The note that came with the pass, when there was one.
      ...(commentBody ? [asQuote(commentBody)] : []),
    ],
  }),
  comment: ({ actorName, taskTitle, commentBody }) => ({
    subject: `New comment on ${taskTitle}`,
    paragraphs: [`**${actorName}** commented on **${taskTitle}**:`, asQuote(commentBody ?? "")],
  }),
  status: ({ actorName, taskTitle, statusName }) => ({
    subject: `${taskTitle} moved to ${statusName ?? ""}`,
    paragraphs: [`**${actorName}** moved **${taskTitle}** to **${statusName ?? ""}**.`],
  }),
};

export function renderNotification(kind: NotifyKind, input: NotificationInput): { subject: string; body: string } {
  const { subject, paragraphs } = TEMPLATES[kind](input);
  return { subject, body: [...paragraphs, `[Open the task](${input.taskUrl})`].join("\n\n") };
}

/** The event name recorded on the queued payload's `ruleId` slot, for logs. */
export function notificationTag(kind: NotifyKind): string {
  // A turn shares the assignment preference but keeps its own tag in the logs.
  return `notify:${kind === "turn" ? "turn_passed_to_me" : PREF_KEY[kind]}`;
}

// ---------------------------------------------------------------------------
// Pref storage. The `notification_prefs` table is (user_id PK, prefs JSON,
// updated_at). A missing row means "defaults" — reads never require a prior
// write, and a write stores the fully-merged set.
// ---------------------------------------------------------------------------

/** Read one user's prefs, merged onto the defaults. Missing row => defaults. */
export function readNotificationPrefs(sql: SqlStorage, userId: string): NotificationPref {
  const stored = column(sql, "SELECT prefs FROM notification_prefs WHERE user_id = ?", userId)[0];
  return mergeNotificationPrefs(parseJson(stored ?? "null", undefined));
}

/** Upsert one user's prefs (already merged onto defaults by the caller). */
export function writeNotificationPrefs(
  sql: SqlStorage,
  userId: string,
  prefs: NotificationPref,
  now: number
): void {
  sql.exec(
    `INSERT INTO notification_prefs (user_id, prefs, updated_at)
     VALUES (?, ?, ?)
     ON CONFLICT (user_id) DO UPDATE SET prefs = excluded.prefs, updated_at = excluded.updated_at`,
    userId,
    JSON.stringify(prefs),
    now
  );
}
