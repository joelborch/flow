/// <reference types="@cloudflare/workers-types" />
import { DurableObject } from "cloudflare:workers";
import type {
  Actor, BulkUpdateInput, CreateTaskInput, ListHandoffsInput, MoveTaskInput, NotificationPref,
  ReplyHandoffInput, RequestHandoffInput, SearchTasksInput, SetEmailIntakeInput, SpaceVisibility,
  UpdateTaskInput, UpsertAutomationInput, WorkspaceRpc,
} from "@flow/shared";
import { armAlarm, getBackupStatus, handleAlarm, runBackupNow, runJob, scheduleJob } from "./alarm.js";
import { deleteAutomation, listAutomationRuns, upsertAutomation } from "./automation-apply.js";
import type { JobRow } from "./rows.js";
import { isSandbox, type CoreEnv } from "./env.js";
import {
  type CreateApiKeyInput, type CreateAttachmentInput, type ParsedCommentInput, type ParsedListInput,
  type ParsedSpaceInput, type ParsedSubtaskInput, type ParsedToggleInput,
  type SetAttachmentDriveStorageInput, type UpsertUserInput, type WorkspaceHost, getAttachment,
  listAttachments, listAutomations, listComments, listSubtasks, listUsers, markEmailReply,
  recordDeliveryFailure, requireSpace,
} from "./db-helpers.js";
import { checkEmailIntake, ingestEmail, listEmailIntakes, setEmailIntake } from "./email-intake-store.js";
import type { IngestEmailInput } from "./email-intake.js";
import { listHandoffs, replyHandoff, requestHandoff } from "./handoffs-store.js";
import { executeTaskTurn, executeTurn, setNotificationPrefs } from "./notify-drain.js";
import { readNotificationPrefs } from "./notifications.js";
import { QueryRateLimiter } from "./query.js";
import {
  getAuditLog, getListByInboundToken, getListWithSecrets, getSnapshot, getTaskDetail, getTaskDetails,
  getUserByEmail, getWorkspaceMap, listApiKeys, resolveApiKey, runQuery, searchTasks,
} from "./reads.js";
import { SandboxWriteBudget } from "./sandbox-seed.js";
import {
  ASSIGNMENT_ATTRIBUTION_MIGRATION_ID, CHANGES_SPACE_ID_MIGRATION_ID, needsMigration,
  runMigrations, seedIfEmpty, seedJobs,
} from "./schema.js";
import { scalar } from "./sql.js";
import { bumpResyncFloor } from "./sync-floor.js";
import {
  bulkUpdate, clearPendingObjectDeletes, createAttachment, createComment, createSubtask, createTask,
  deleteAttachment, deleteComment, deleteSubtask, deleteTask, markAttachmentDriveCleanupComplete,
  moveTask, setAttachmentDriveStorage, toggleSubtask, updateSubtask, updateTask,
} from "./task-mutations.js";
import { listSpaceMemberIds } from "./visibility.js";
import {
  claimOwner, createApiKey, createList, createSpace, deleteList, deleteSpace, revokeApiKey,
  seedSandbox, setApiKeyEmailRequesters, setListInboundToken, setSpaceMembers, setSpaceVisibility,
  updateList, updateSpace, upsertUser, wipeSandbox,
} from "./workspace-mutations.js";
import { handleWsClose, handleWsError, handleWsFetch, handleWsMessage } from "./ws.js";

export { SANDBOX_KEY_NAME, SANDBOX_MEMBER_ID } from "./sandbox-seed.js";
export { EMAIL_INGEST_PERMANENT_ERROR, type IngestEmailInput, type IngestEmailResult } from "./email-intake.js";
export type { BackupStatus } from "./db-helpers.js";

/** Full Worker/DO environment combining internal `CoreEnv` with the `WORKSPACE` binding. */
export interface Env extends CoreEnv {
  WORKSPACE: DurableObjectNamespace<Workspace>;
}

/** Who a mutation is attributed to: a full actor, or a bare user id acting over the API. */
type ActorArg = string | Actor;

/**
 * The workspace Durable Object: a single instance holds the entire workspace
 * (all spaces/lists/tasks) in its SQLite storage. It is the ONLY writer.
 *
 * Every mutation runs as one synchronous turn — rows, one Delta per entity
 * change in `changes`, an audit row, inline automation evaluation — and only
 * then broadcasts to hibernating WebSockets and enqueues outbound side effects.
 *
 * The RPC methods are the Worker's whole surface. Each one hands over to the
 * function of the same name, where its contract and return type are documented;
 * they are spelled out here because DO RPC only exposes prototype methods.
 */
export class Workspace extends DurableObject<Env> implements WorkspaceRpc {
  private readonly sql: SqlStorage;
  private readonly host: WorkspaceHost;

  constructor(ctx: DurableObjectState, env: Env) {
    super(ctx, env);
    this.sql = ctx.storage.sql;
    this.host = {
      ctx,
      env,
      sql: this.sql,
      /** Members' runQuery budget; in memory, so an eviction resets it. */
      queryLimiter: new QueryRateLimiter(),
      /** Sandbox only: one write budget every visitor shares (see SandboxWriteBudget). */
      sandboxWrites: new SandboxWriteBudget(),
      /** Cached view of the armed alarm so mutations rarely await getAlarm(). */
      armedAlarm: null,
      maxSeq: () => scalar(this.sql, "SELECT COALESCE(MAX(seq), 0) AS v FROM changes"),
      runTurn: (actor, fn) => executeTurn(this.host, actor, fn),
      runTaskTurn: (actor, fn) => executeTaskTurn(this.host, actor, fn),
      armAlarm: () => armAlarm(this.host),
      getSnapshot: (forUserId) => getSnapshot(this.host, forUserId),
    };

    // Hot path: one SELECT on _migrations plus seedJobs' per-kind guards
    // (three COUNTs on a table with a handful of rows). Only a genuinely
    // out-of-date instance — or one missing a newly-added job kind — pays
    // for blockConcurrencyWhile.
    if (needsMigration(this.sql)) {
      ctx.blockConcurrencyWhile(async () => {
        // Explicit SAVEPOINT/BEGIN through sql.exec is forbidden in the DO
        // runtime; transactionSync is the sanctioned per-migration atomicity
        // (it rolls back automatically when the callback throws).
        const applied = runMigrations(this.sql, (fn) => ctx.storage.transactionSync(fn));
        // Pre-0007 changes rows carry no space_id, so replaying them can
        // withhold legitimate delete-deltas from members (fail-closed
        // fallback in filterReplay). Bump the resync floor to the current
        // MAX(seq) exactly once when either snapshot-affecting migration first
        // applies, so every client's next hello takes one full snapshot.
        if (
          applied.includes(CHANGES_SPACE_ID_MIGRATION_ID) ||
          applied.includes(ASSIGNMENT_ATTRIBUTION_MIGRATION_ID)
        ) {
          bumpResyncFloor(this.sql, this.host.maxSeq());
        }
        seedIfEmpty(this.sql);
        if (!isSandbox(env)) seedJobs(this.sql);
        await armAlarm(this.host);
      });
    } else if (!isSandbox(env) && seedJobs(this.sql) > 0) {
      // A job kind added after this workspace last migrated (seedJobs used to
      // run only on an empty scheduled_jobs table, which left new kinds dead
      // on existing workspaces). Re-arm so the new job's run_at is honored.
      ctx.blockConcurrencyWhile(() => armAlarm(this.host));
    }
  }

  // --- WebSockets (Hibernation API) -------------------------------------------

  fetch(req: Request): Response { return handleWsFetch(this.host, req); }
  async webSocketMessage(ws: WebSocket, message: string | ArrayBuffer): Promise<void> {
    return handleWsMessage(this.host, ws, message);
  }
  async webSocketClose(ws: WebSocket, code: number, reason: string): Promise<void> {
    handleWsClose(ws, code, reason);
  }
  async webSocketError(_ws: WebSocket, error: unknown): Promise<void> { handleWsError(error); }

  // --- Notification preferences (per user, self-service via the REST layer) ---

  getNotificationPrefs(userId: string) { return readNotificationPrefs(this.sql, userId); }
  setNotificationPrefs(userId: string, patch: Partial<NotificationPref>) {
    return setNotificationPrefs(this.sql, userId, patch);
  }

  // --- Reads ------------------------------------------------------------------

  /** Members of a space, oldest first. Owner/admin-gated by the caller. */
  listSpaceMembers(spaceId: string) {
    requireSpace(this.sql, spaceId);
    return listSpaceMemberIds(this.sql, spaceId);
  }
  getSnapshot(forUserId?: string) { return getSnapshot(this.host, forUserId); }
  getWorkspaceMap(forUserId?: string) { return getWorkspaceMap(this.host, forUserId); }
  getTaskDetail(taskId: string, forUserId?: string) { return getTaskDetail(this.host, taskId, forUserId); }
  getTaskDetails(taskIds: string[], forUserId?: string) {
    return getTaskDetails(this.host, taskIds, forUserId);
  }
  searchTasks(input: SearchTasksInput, actor?: ActorArg) { return searchTasks(this.sql, input, actor); }
  listUsers() { return listUsers(this.sql); }
  getUserByEmail(email: string) { return getUserByEmail(this.sql, email); }
  listSubtasks(taskId: string) { return listSubtasks(this.sql, taskId); }
  listComments(taskId: string) { return listComments(this.sql, taskId); }
  listAttachments(taskId: string) { return listAttachments(this.sql, taskId); }
  getAttachment(attachmentId: string) { return getAttachment(this.sql, attachmentId); }
  listAutomations() { return listAutomations(this.sql); }
  listAutomationRuns(filter?: Parameters<typeof listAutomationRuns>[1]) {
    return listAutomationRuns(this.sql, filter);
  }
  getAuditLog(filter?: Parameters<typeof getAuditLog>[1]) { return getAuditLog(this.sql, filter); }
  runQuery(text: string, maxRows: number | undefined, forUserId: string) {
    return runQuery(this.host, text, maxRows, forUserId);
  }
  resolveApiKey(tokenHash: string) { return resolveApiKey(this.sql, tokenHash); }
  listApiKeys() { return listApiKeys(this.sql); }
  getListByInboundToken(inboundToken: string) { return getListByInboundToken(this.sql, inboundToken); }
  getListWithSecrets(listId: string) { return getListWithSecrets(this.sql, listId); }

  // --- Tasks ------------------------------------------------------------------

  createTask(input: CreateTaskInput, actor: ActorArg) { return createTask(this.host, input, actor); }
  updateTask(input: UpdateTaskInput, actor: ActorArg) { return updateTask(this.host, input, actor); }
  moveTask(input: MoveTaskInput, actor: ActorArg) { return moveTask(this.host, input, actor); }
  bulkUpdate(input: BulkUpdateInput, actor: ActorArg) { return bulkUpdate(this.host, input, actor); }
  deleteTask(taskId: string, actor: ActorArg) { return deleteTask(this.host, taskId, actor); }
  clearPendingObjectDeletes(r2Keys: string[]) { return clearPendingObjectDeletes(this.sql, r2Keys); }

  // --- Subtasks (Asana-style: done/not-done, no statuses) ---------------------

  createSubtask(input: ParsedSubtaskInput, actor: ActorArg) { return createSubtask(this.host, input, actor); }
  updateSubtask(input: Parameters<typeof updateSubtask>[1], actor: ActorArg) {
    return updateSubtask(this.host, input, actor);
  }
  toggleSubtask(input: ParsedToggleInput, actor: ActorArg) { return toggleSubtask(this.host, input, actor); }
  deleteSubtask(subtaskId: string, actor: ActorArg) { return deleteSubtask(this.host, subtaskId, actor); }

  // --- Comments ---------------------------------------------------------------

  createComment(input: ParsedCommentInput, actor: ActorArg) { return createComment(this.host, input, actor); }
  markEmailReply(commentId: string, status: "sent" | "failed") {
    return markEmailReply(this.host, commentId, status);
  }
  deleteComment(commentId: string, actor: ActorArg) { return deleteComment(this.host, commentId, actor); }

  // --- Agent handoffs (see ./handoffs.ts for the state rules) -----------------

  requestHandoff(input: RequestHandoffInput, actor: ActorArg) { return requestHandoff(this.host, input, actor); }
  replyHandoff(input: ReplyHandoffInput, actor: ActorArg) { return replyHandoff(this.host, input, actor); }
  listHandoffs(input: ListHandoffsInput, actor: ActorArg) { return listHandoffs(this.sql, input, actor); }

  // --- Attachments: the api Worker does the R2 upload, the DO owns the metadata

  createAttachment(input: CreateAttachmentInput, actor: ActorArg) {
    return createAttachment(this.host, input, actor);
  }
  setAttachmentDriveStorage(input: SetAttachmentDriveStorageInput, actor: ActorArg) {
    return setAttachmentDriveStorage(this.host, input, actor);
  }
  markAttachmentDriveCleanupComplete(attachmentId: string, driveFileId: string, actor: ActorArg) {
    return markAttachmentDriveCleanupComplete(this.host, attachmentId, driveFileId, actor);
  }
  deleteAttachment(attachmentId: string, actor: ActorArg) {
    return deleteAttachment(this.host, attachmentId, actor);
  }

  // --- Spaces & lists ---------------------------------------------------------

  createSpace(input: ParsedSpaceInput, actor: ActorArg) { return createSpace(this.host, input, actor); }
  updateSpace(input: Parameters<typeof updateSpace>[1], actor: ActorArg) {
    return updateSpace(this.host, input, actor);
  }
  setSpaceVisibility(input: { spaceId: string; visibility: SpaceVisibility }, actor: ActorArg) {
    return setSpaceVisibility(this.host, input, actor);
  }
  setSpaceMembers(input: { spaceId: string; userIds: string[] }, actor: ActorArg) {
    return setSpaceMembers(this.host, input, actor);
  }
  deleteSpace(spaceId: string, actor: ActorArg) { return deleteSpace(this.host, spaceId, actor); }
  createList(input: ParsedListInput, actor: ActorArg) { return createList(this.host, input, actor); }
  updateList(input: Parameters<typeof updateList>[1], actor: ActorArg) {
    return updateList(this.host, input, actor);
  }
  setListInboundToken(input: { listId: string; enabled: boolean }, actor: ActorArg) {
    return setListInboundToken(this.host, input, actor);
  }
  deleteList(listId: string, actor: ActorArg) { return deleteList(this.host, listId, actor); }

  // --- Email intake (see ./email-intake.ts) -----------------------------------

  listEmailIntakes() { return listEmailIntakes(this.sql); }
  setEmailIntake(listId: string, input: SetEmailIntakeInput | null, actor: ActorArg) {
    return setEmailIntake(this.host, listId, input, actor);
  }
  checkEmailIntake(input: { alias: string; sender: string; messageId: string }) {
    return checkEmailIntake(this.sql, input);
  }
  ingestEmail(input: IngestEmailInput, actor: ActorArg) { return ingestEmail(this.host, input, actor); }

  // --- Users, API keys, automation rules --------------------------------------

  claimOwner(email: string) { return claimOwner(this.host, email); }
  upsertUser(input: UpsertUserInput, actor: ActorArg) { return upsertUser(this.host, input, actor); }
  createApiKey(input: CreateApiKeyInput, actor: ActorArg) { return createApiKey(this.host, input, actor); }
  revokeApiKey(keyId: string, actor: ActorArg) { return revokeApiKey(this.host, keyId, actor); }
  setApiKeyEmailRequesters(keyId: string, allowed: boolean, actor: ActorArg) {
    return setApiKeyEmailRequesters(this.host, keyId, allowed, actor);
  }
  upsertAutomation(input: UpsertAutomationInput, actor: ActorArg) {
    return upsertAutomation(this.host, input, actor);
  }
  deleteAutomation(ruleId: string, actor: ActorArg) { return deleteAutomation(this.host, ruleId, actor); }

  // --- Alarm, scheduled jobs and queue reports --------------------------------

  async alarm(alarmInfo?: AlarmInvocationInfo): Promise<void> { return handleAlarm(this.host, alarmInfo); }
  private runJob(job: JobRow, now: number) { return runJob(this.host, job, now); }
  scheduleJob(input: Parameters<typeof scheduleJob>[1]): void { scheduleJob(this.host, input); }
  runBackupNow() { return runBackupNow(this.host); }
  getBackupStatus(now?: number) { return getBackupStatus(this.sql, now); }
  recordDeliveryFailure(input: Parameters<typeof recordDeliveryFailure>[1]) {
    return recordDeliveryFailure(this.sql, input);
  }

  // --- Public sandbox (refused anywhere SANDBOX isn't on) ---------------------

  async wipeSandbox() { return wipeSandbox(this.host); }
  seedSandbox(now?: number) { return seedSandbox(this.host, now); }
}
