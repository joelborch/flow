import { z } from "zod";
import {
  Attachment, Comment, Id, List, Priority, Space, Subtask, Task, Ts, User,
} from "./entities.js";
import { AutomationRule } from "./automations.js";

// ---------------------------------------------------------------------------
// Delta events. Every committed mutation appends one event with a monotonic
// seq to the changes log. The same envelope is:
//   - broadcast to WebSocket clients (live board updates)
//   - replayed on reconnect (client sends last-seen seq)
//   - delivered to outbound webhooks (with HMAC signature)
// Clients apply patches; they never re-fetch the board after a mutation.
// ---------------------------------------------------------------------------

export const EntityKind = z.enum([
  "space", "list", "task", "subtask", "comment", "attachment", "user",
  "automation_rule",
]);
export type EntityKind = z.infer<typeof EntityKind>;

export const DeltaOp = z.enum(["create", "update", "delete"]);
export type DeltaOp = z.infer<typeof DeltaOp>;

export const Delta = z.object({
  seq: z.number().int(),
  op: DeltaOp,
  entity: EntityKind,
  id: Id,
  // create: full object. update: changed fields only. delete: null.
  data: z.record(z.string(), z.unknown()).nullable(),
  actorUserId: Id,
  at: Ts,
});
export type Delta = z.infer<typeof Delta>;

// --- WebSocket protocol ----------------------------------------------------

export const ClientMsg = z.discriminatedUnion("type", [
  // First message after connect. sinceSeq = last applied seq, or null for
  // a fresh client (server replies with snapshot).
  z.object({ type: z.literal("hello"), sinceSeq: z.number().int().nullable() }),
  z.object({ type: z.literal("ping") }),
]);
export type ClientMsg = z.infer<typeof ClientMsg>;

/**
 * A task as it travels inside a BoardSnapshot: the fields the board actually
 * draws, and nothing else. `description` is by far the biggest column in the
 * table and no card renders it, so the snapshot ships a single `hasDescription`
 * bit instead and the detail panel's own `GET /api/tasks/:id` fills in the real
 * text; `clickupId`, `startDate`, `createdBy` and `closedAt` are detail/audit
 * fields with no board consumer (closed-ness is read off the task's status, not
 * off `closedAt`).
 *
 * Only the SNAPSHOT is slimmed. Deltas keep carrying full `Task` objects on
 * create and the changed subset on update, so a client that has fetched a
 * task's detail keeps an entry that upgrades to a complete Task in place.
 */
export const SnapshotTask = Task.omit({
  description: true,
  clickupId: true,
  startDate: true,
  createdBy: true,
  closedAt: true,
}).extend({
  /** `description != ''` on the server. Lets the panel choose placeholder vs
   *  loading without waiting for the detail fetch. */
  hasDescription: z.boolean(),
});
export type SnapshotTask = z.infer<typeof SnapshotTask>;

type TaskDetailField = "description" | "clickupId" | "startDate" | "createdBy" | "closedAt";

/**
 * Client-side board task shape: starts from `SnapshotTask` and accepts
 * full `Task` detail fields in place without casts.
 */
export type BoardTask = Omit<Task, TaskDetailField> &
  Partial<Pick<Task, TaskDetailField>> & {
    hasDescription?: boolean;
  };

export const BoardSnapshot = z.object({
  seq: z.number().int(),
  spaces: z.array(Space),
  lists: z.array(List),
  tasks: z.array(SnapshotTask),
  subtasks: z.array(Subtask),
  users: z.array(User),
  automationRules: z.array(AutomationRule),
  // Comments and attachments load lazily per task, not in the snapshot.
});
export type BoardSnapshot = z.infer<typeof BoardSnapshot>;

export const ServerMsg = z.discriminatedUnion("type", [
  z.object({ type: z.literal("snapshot"), snapshot: BoardSnapshot }),
  z.object({ type: z.literal("deltas"), deltas: z.array(Delta) }),
  // Gap too large to replay — client must reconnect fresh.
  z.object({ type: z.literal("resync") }),
  z.object({ type: z.literal("pong") }),
]);
export type ServerMsg = z.infer<typeof ServerMsg>;

// --- Outbound webhook envelope --------------------------------------------

/**
 * Compatibility projection for receivers that were originally wired to
 * ClickUp automation webhooks and read `body.payload`. Flow-native receivers
 * should use `task`; this projection deliberately includes the common
 * ClickUp-shaped aliases needed during migration without pretending to be a
 * complete ClickUp task response.
 */
export const LegacyWebhookTaskPayload = z.object({
  id: Id,
  flow_id: Id,
  clickup_id: z.string().nullable(),
  name: z.string(),
  title: z.string(),
  description: z.string(),
  text_content: z.string(),
  status: z.object({ status: z.string() }),
  list: z.object({ id: Id, name: z.string() }),
  space: z.object({ id: Id, name: z.string() }),
  assignees: z.array(
    z.object({
      id: Id,
      username: z.string(),
      email: z.string(),
    })
  ),
  priority: z.object({ priority: Priority }).nullable(),
  due_date: z.string().nullable(),
  start_date: z.string().nullable(),
  date_created: z.string(),
  date_updated: z.string(),
  date_closed: z.string().nullable(),
  tags: z.array(z.object({ name: z.string() })),
  url: z.string().url(),
});
export type LegacyWebhookTaskPayload = z.infer<typeof LegacyWebhookTaskPayload>;

export const WebhookPayload = z.object({
  event: z.string(), // "task.status_changed", "task.created", ...
  delta: Delta,
  task: Task.nullable(), // full snapshot when the entity is a task
  // Backwards-compatible alias for legacy ClickUp-shaped workflow receivers.
  payload: LegacyWebhookTaskPayload.nullable().optional(),
  workspace: z.string(), // hostname, for multi-consumer routing
  // Set when long text was cut to fit the queue's 128KB message limit; each
  // cut string ends in TRUNCATION_MARKER (packages/core/src/side-effect-size.ts).
  truncated: z.boolean().optional(),
});
export type WebhookPayload = z.infer<typeof WebhookPayload>;

export const TaskDetail = z.object({
  task: Task,
  subtasks: z.array(Subtask),
  comments: z.array(Comment),
  attachments: z.array(Attachment),
  /**
   * Who a comment posted with emailToRequester would go to: the sender whose
   * email opened this ticket, verified or not (the sender is always on the
   * intake's allowlist, and a reply only reaches that address's real owner).
   * Null when the task didn't come in by email, its intake alias is gone, or
   * email replies are off. The task's "unverified" tag says whether
   * Cloudflare vouched for the sender.
   */
  emailReplyTo: z.string().nullable().default(null),
  /** The subject that reply would carry ("Re: <title>"); null whenever emailReplyTo is. */
  emailReplySubject: z.string().nullable().default(null),
});
export type TaskDetail = z.infer<typeof TaskDetail>;
