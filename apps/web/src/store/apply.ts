// Snapshot hydration and delta application. Deltas are authoritative: applying
// one for an entity drops any optimistic overlay still held for it.
import type { BoardSnapshot, Comment, Delta, Subtask, Task } from "@flow/shared";
import { api } from "../lib/api.js";
import { clearBootCache, isWholeTask, writeBootCache } from "../lib/boot-cache.js";
import {
  automationRules, byPosition, clearPending, comments, flush, getSubtask, hydrated, lastSeq,
  lists, me, putSubtask, putTask, putThread, removeSubtask, removeTask, resetIndexes, setSeq,
  spaces, subtasks, taskIndex, users,
} from "./state.js";

// --- boot cache ------------------------------------------------------------
// The board as it stands, written to localStorage so the next load paints it
// before the socket has even answered. Deltas arrive in bursts, so the write is
// debounced: a busy minute costs one serialisation every two seconds, not one
// per mutation.

const FLUSH_DEBOUNCE_MS = 2000;
let flushTimer: ReturnType<typeof setTimeout> | undefined;

function persistNow(): void {
  flushTimer = undefined;
  const seq = lastSeq.value;
  const userId = me.value?.id;
  // Without an identity we cannot label the record, and an unlabelled board
  // could be restored for the wrong user on the next load.
  if (seq === null || !userId || !hydrated.value) return;
  writeBootCache(userId, seq, {
    seq,
    spaces: spaces.value,
    lists: lists.value,
    // StoreTask is a superset of SnapshotTask; the detail fields it may carry
    // ride along harmlessly and are re-fetched on the next panel open anyway.
    tasks: [...taskIndex.values()].map((t) => ({
      ...t,
      hasDescription: t.description === undefined ? t.hasDescription === true : t.description !== "",
    })),
    subtasks: [...subtasks.value.values()].flat(),
    users: users.value,
    automationRules: automationRules.value,
  });
}

/** Queue a boot-cache write. Cheap to call on every delta batch. */
export function scheduleBootCacheFlush(): void {
  flushTimer ??= setTimeout(persistNow, FLUSH_DEBOUNCE_MS);
}

/** Drop the cache and any queued write — used when the server asks to resync. */
export function invalidateBootCache(): void {
  clearTimeout(flushTimer);
  flushTimer = undefined;
  clearBootCache();
}

export function hydrate(snapshot: BoardSnapshot): void {
  // Forget every pending adoption: a fresh snapshot supersedes them all.
  adopting.clear();
  adoptQueue.length = 0;
  resetIndexes();
  spaces.value = [...snapshot.spaces].sort(byPosition);
  lists.value = [...snapshot.lists].sort(byPosition);
  users.value = snapshot.users;
  automationRules.value = snapshot.automationRules;
  snapshot.tasks.forEach(putTask);
  snapshot.subtasks.forEach(putSubtask);
  comments.value = new Map();
  setSeq(snapshot.seq);
  flush();
  hydrated.value = true;
  scheduleBootCacheFlush();
}

// --- tasks we never held -----------------------------------------------------
// The snapshot leaves out tasks closed more than 60 days ago, and a task can
// move into a space this user has only just been let into. The first delta for
// either is an `update` carrying nothing but the changed fields, so the task is
// fetched whole instead. One fetch per id: updates that land while it is out
// queue on the entry and replay on top of the answer, so a response the server
// built before them cannot roll them back.
//
// A bulk edit of old closed tasks reaches every connected client at once, so
// at most ADOPT_CONCURRENCY fetches run at a time and the rest wait. A task
// that is still closed beyond the snapshot's window is dropped on arrival: the
// next snapshot would leave it out, so holding it only bloats the boot cache.
// `hydrate` clears the entries, so an answer to a fetch started before a
// snapshot (which may have just revoked this user's access) is discarded.

const ADOPT_CONCURRENCY = 4;
/** Mirrors SNAPSHOT_CLOSED_WINDOW_MS in packages/core/src/db-helpers.ts. */
const SNAPSHOT_CLOSED_WINDOW_MS = 60 * 24 * 60 * 60 * 1000;

/** The updates held for each task on its way, oldest first. */
const adopting = new Map<string, Partial<Task>[]>();
const adoptQueue: string[] = [];
let adoptsInFlight = 0;

function adoptUnknownTask(id: string, patch: Partial<Task>): void {
  const pending = adopting.get(id);
  if (pending) {
    pending.push(patch);
    return;
  }
  adopting.set(id, [patch]);
  adoptQueue.push(id);
  pumpAdoptions();
}

function pumpAdoptions(): void {
  while (adoptsInFlight < ADOPT_CONCURRENCY && adoptQueue.length > 0) {
    const id = adoptQueue.shift()!;
    const patches = adopting.get(id);
    if (!patches) continue; // deleted while it waited
    adoptsInFlight++;
    // Background work nobody asked for, so a 401 must not bounce the page to
    // login, and a 403/404/422 (a private task, or one already gone) is simply
    // not ours to show. Every failure is dropped; the next update retries.
    void api
      .taskDetail(id, { authRedirect: false })
      .then((detail) => {
        // Deleted while in flight, or superseded by a snapshot.
        if (adopting.get(id) !== patches) return;
        adopting.delete(id);
        // A create landed it meanwhile, and that copy has seen every delta
        // since, so it wins.
        if (taskIndex.has(id) || !isWholeTask(detail?.task)) return;
        const task: Task = Object.assign({}, detail.task, ...patches);
        if (task.closedAt != null && task.closedAt < Date.now() - SNAPSHOT_CLOSED_WINDOW_MS) return;
        mergeTaskDetail({ ...detail, task });
        scheduleBootCacheFlush();
      })
      .catch(() => {
        if (adopting.get(id) === patches) adopting.delete(id);
      })
      .finally(() => {
        adoptsInFlight--;
        pumpAdoptions();
      });
  }
}

// --- deltas ------------------------------------------------------------------
// An `update` carries only the fields that changed, so it can never stand in
// for a whole row: one for an id we do not hold is dropped rather than inserted
// half-built. Tasks are the exception, fetched whole by adoptUnknownTask.

/** Apply one delta to a small row array. */
function upsertRow<T extends { id: string }>(rows: T[], { id, op, data }: Delta): T[] {
  if (op === "delete") return rows.filter((r) => r.id !== id);
  if (rows.some((r) => r.id === id)) return rows.map((r) => (r.id === id ? { ...r, ...data } : r));
  return op === "create" && data ? [...rows, { ...(data as T), id }] : rows;
}

function applyTask({ id, op, data }: Delta): void {
  const prev = taskIndex.get(id);
  if (op === "delete") {
    removeTask(id);
    adopting.delete(id);
  } else if (data) {
    if (op === "create") putTask({ ...(data as Task), id });
    else if (prev) putTask({ ...prev, ...data });
    else adoptUnknownTask(id, data);
  }
  clearPending(id);
}

function applySubtask({ id, op, data }: Delta): void {
  const prev = getSubtask(id);
  if (op === "delete") removeSubtask(id);
  else if (data && op === "create") putSubtask({ ...(data as Subtask), id });
  // Subtasks of a task adopted above arrive with its detail.
  else if (data && prev) putSubtask({ ...prev, ...data });
}

function applyComment(d: Delta): void {
  const next = new Map(comments.value);
  if (d.op === "delete") {
    for (const [taskId, thread] of next) {
      if (thread.some((c) => c.id === d.id)) next.set(taskId, upsertRow(thread, d));
    }
  } else {
    // Threads load when a task is opened. Until then an update has nothing to
    // change, but a new comment is kept for the panel to open with.
    const { taskId = "" } = (d.data ?? {}) as Partial<Comment>;
    const thread = next.get(taskId);
    if (taskId && (thread || d.op === "create")) next.set(taskId, upsertRow(thread ?? [], d));
  }
  comments.value = next;
}

function applyOne(d: Delta): void {
  switch (d.entity) {
    case "task":
      return applyTask(d);
    case "subtask":
      return applySubtask(d);
    case "comment":
      return applyComment(d);
    case "space":
      spaces.value = upsertRow(spaces.value, d).sort(byPosition);
      return;
    case "list":
      lists.value = upsertRow(lists.value, d).sort(byPosition);
      return;
    case "user":
      users.value = upsertRow(users.value, d);
      if (me.value?.id === d.id) me.value = users.value.find((u) => u.id === d.id) ?? me.value;
      return;
    case "automation_rule":
      automationRules.value = upsertRow(automationRules.value, d);
      return;
    case "attachment":
      // Attachments render from TaskDetail, which the panel refetches on open.
      return;
  }
}

export function applyDeltas(deltas: readonly Delta[]): void {
  if (deltas.length === 0) return;
  deltas.forEach(applyOne);
  setSeq(deltas.reduce((max, d) => Math.max(max, d.seq), -Infinity));
  flush();
  scheduleBootCacheFlush();
}

/** Merge a TaskDetail response (task + subtasks + comments) into the store. */
export function mergeTaskDetail(detail: { task: Task; subtasks: Subtask[]; comments: Comment[] }): void {
  const { task } = detail;
  putTask(task);
  for (const s of subtasks.value.get(task.id) ?? []) {
    if (!detail.subtasks.some((n) => n.id === s.id)) removeSubtask(s.id);
  }
  detail.subtasks.forEach(putSubtask);
  putThread(task.id, [...detail.comments].sort((a, b) => a.createdAt - b.createdAt));
  flush();
}
