// Optimistic mutations. Each one patches local state, fires the REST call, and
// then lets the authoritative answer overwrite the guess. A failed call rolls
// the entity back to its pre-mutation value and posts a toast.
import type { Signal } from "@preact/signals";
import type {
  CreateListInput, CreateSpaceInput, CreateTaskInput, HandoffState, List, MoveTaskInput, Space,
  Subtask, Task, TaskDetail, UpdateTaskInput,
} from "@flow/shared";
import { findOpenStatus } from "@flow/shared/primitives";
import { api, ApiError, type ListPatch, type SpacePatch, type SubtaskPatch } from "../lib/api.js";
import { append } from "../lib/frac.js";
import { offerUndo, toast } from "../lib/toast.js";
import { mergeTaskDetail } from "./apply.js";
import {
  beginPending, byPosition, comments, endPending, flush, getSubtask, listById, lists, me,
  putSubtask, putTask, putThread, removeSubtask, removeTask, spaces, statusById, subtasks,
  taskIndex, type StoreTask,
} from "./state.js";

function rid(prefix: string): string {
  const rand = Math.random().toString(36).slice(2, 10);
  return `${prefix}_tmp${Date.now().toString(36)}${rand}`;
}

/** Say what didn't happen, and why. */
function toastFailure(what: string, err: unknown): void {
  let reason = err instanceof Error ? err.message : "unknown error";
  if (err instanceof ApiError && err.status === 0) reason = "no connection";
  toast(`${what} — ${reason}`, "error");
}

// --- tasks -----------------------------------------------------------------

function rollbackTask(taskId: string, err: unknown): void {
  const prev = endPending(taskId);
  if (prev) putTask(prev);
  else if (prev === null) removeTask(taskId);
  flush();
  toastFailure("Couldn't save", err);
}

/** Show `guess` until the server answers: its value wins, a failure rolls back. */
async function optimisticTask(
  guess: StoreTask,
  call: () => Promise<Task>,
  onFailure?: () => void
): Promise<void> {
  beginPending(guess.id);
  putTask(guess);
  flush();
  try {
    putTask(await call());
    endPending(guess.id);
    flush();
  } catch (err) {
    onFailure?.();
    rollbackTask(guess.id, err);
  }
}

/** The id of the list's status called `name` (case-insensitive), if it has one. */
function statusIdFor(listId: string, name: string | undefined, fallback: string): string {
  const lower = name?.toLowerCase();
  const statuses = listById.value.get(listId)?.statuses;
  return statuses?.find((s) => s.name.toLowerCase() === lower)?.id ?? fallback;
}

function positionAtEnd(listId: string, statusId: string): number {
  const column = [...taskIndex.values()].filter((t) => t.listId === listId && t.statusId === statusId);
  return append(column.map((t) => t.position));
}

/** Who holds a task or subtask, and who handed it to them when. */
function assignment(
  assigneeId: string | null | undefined,
  now: number
): Pick<Task, "assigneeId" | "assignedBy" | "assignedAt"> {
  if (assigneeId == null) return { assigneeId: null, assignedBy: null, assignedAt: null };
  return { assigneeId, assignedBy: me.value?.id ?? null, assignedAt: now };
}

function draftTask(input: CreateTaskInput, list: List): Task {
  const now = Date.now();
  const statusId = statusIdFor(list.id, input.status, findOpenStatus(list.statuses)!.id);
  return {
    id: rid("tk"),
    listId: input.listId,
    title: input.title,
    description: input.description ?? "",
    statusId,
    ...assignment(input.assigneeId, now),
    waitingOn: input.waitingOn ?? null,
    priority: input.priority ?? null,
    dueDate: input.dueDate ?? null,
    startDate: input.startDate ?? null,
    snoozedUntil: null,
    blockedNote: null,
    tags: input.tags ?? [],
    position: positionAtEnd(input.listId, statusId),
    createdBy: me.value?.id ?? "us_unknown",
    createdAt: now,
    updatedAt: now,
    closedAt: null,
    clickupId: null,
    handoff: null,
  };
}

function draftSubtask(taskId: string, title: string, position: number, assigneeId?: string | null): Subtask {
  const now = Date.now();
  return {
    id: rid("sb"),
    taskId,
    title,
    done: false,
    ...assignment(assigneeId, now),
    dueDate: null,
    note: null,
    position,
    createdAt: now,
  };
}

function clearSubtasks(taskId: string): void {
  for (const s of subtasks.value.get(taskId) ?? []) removeSubtask(s.id);
}

export async function createTask(input: CreateTaskInput): Promise<Task | null> {
  const list = listById.value.get(input.listId);
  if (!list) {
    toast("That list is gone — reload to catch up", "error");
    return null;
  }
  const draft = draftTask(input, list);
  beginPending(draft.id);
  putTask(draft);
  input.subtasks?.forEach((s, i) => putSubtask(draftSubtask(draft.id, s.title, i, s.assigneeId)));
  flush();

  try {
    const created = await api.createTask(input);
    // The server assigns the real id; drop the placeholder and its subtasks.
    clearSubtasks(draft.id);
    removeTask(draft.id);
    putTask(created);
    endPending(draft.id);
    flush();
    return created;
  } catch (err) {
    clearSubtasks(draft.id);
    rollbackTask(draft.id, err);
    return null;
  }
}

/** Fields that go back on their own, with the toast's wording for each. */
const UNDO_LABEL = {
  waitingOn: "Turn passed",
  priority: "Priority changed",
  dueDate: "Due date changed",
  snoozedUntil: "Snooze changed",
  tags: "Tags changed",
};

/**
 * The update that puts a task back as it was before `input`, or null when
 * `input` changes nothing worth offering back (typing in the title or the
 * description has its own undo in the field).
 */
export function undoInputFor(prev: StoreTask, input: UpdateTaskInput, prevStatusName: string | null): { input: UpdateTaskInput; label: string } | null {
  const back: UpdateTaskInput = { taskId: prev.id };
  const labels: string[] = [];
  if (input.status !== undefined && prevStatusName !== null && input.status.toLowerCase() !== prevStatusName.toLowerCase()) {
    back.status = prevStatusName;
    // Closing a task clears its turn, so reopening it has to hand the turn back.
    if (prev.waitingOn !== null) back.waitingOn = prev.waitingOn;
    labels.push("Status changed");
  }
  if (input.assigneeId !== undefined && input.assigneeId !== prev.assigneeId) {
    back.assigneeId = prev.assigneeId;
    // Reassigning clears a turn left on someone else; put that back too.
    back.waitingOn = prev.waitingOn;
    labels.push("Assignee changed");
  }
  for (const field of Object.keys(UNDO_LABEL) as (keyof typeof UNDO_LABEL)[]) {
    if (input[field] !== undefined && JSON.stringify(input[field]) !== JSON.stringify(prev[field])) {
      Object.assign(back, { [field]: prev[field] });
      labels.push(UNDO_LABEL[field]);
    }
  }
  if (labels.length === 0) return null;
  return { input: back, label: labels.length === 1 ? labels[0]! : "Task updated" };
}

export async function updateTask(input: UpdateTaskInput, opts?: { undoable?: boolean }): Promise<void> {
  const prev = taskIndex.get(input.taskId);
  if (!prev) return;
  const now = Date.now();
  // The turn note becomes a comment, so it is no part of the task itself.
  const { taskId, status, assigneeId, turnNote, ...fields } = input;
  const guess: StoreTask = {
    ...prev,
    ...fields,
    ...(assigneeId !== undefined && assignment(assigneeId, now)),
    statusId: statusIdFor(prev.listId, status, prev.statusId),
    updatedAt: now,
  };

  // Offer the change back, unless this call is itself an undo.
  const undo =
    opts?.undoable === false
      ? null
      : undoInputFor(prev, input, statusById.value.get(prev.statusId)?.name ?? null);
  // If the server refuses the change, the rollback already put it back, so an
  // Undo for it would undo nothing.
  const withdraw = undo
    ? offerUndo(undo.label, () => void updateTask(undo.input, { undoable: false }))
    : undefined;

  await optimisticTask(guess, () => api.updateTask(input), withdraw);
}

/** Add comma-separated tags. They merge rather than replace, so nothing new means no update. */
export function addTags(task: StoreTask, raw: string): void {
  const typed = raw.split(",").map((part) => part.trim().replace(/^#/, "")).filter(Boolean);
  const tags = [...new Set([...task.tags, ...typed])];
  if (typed.some((tag) => !task.tags.includes(tag))) void updateTask({ taskId: task.id, tags });
}

/**
 * Move an agent handoff along. The server decides who may set what, and closes
 * the task on done/declined, so only the state is guessed here; the task it
 * answers with (new status included) replaces the guess, and a refusal rolls
 * back and toasts like any other task edit.
 */
export async function setHandoffState(taskId: string, state: HandoffState): Promise<void> {
  const prev = taskIndex.get(taskId);
  // A boot cache written before handoffs existed has no `handoff` at all.
  if (!prev?.handoff || prev.handoff.state === state) return;
  const now = Date.now();
  await optimisticTask(
    { ...prev, handoff: { ...prev.handoff, state, stateChangedAt: now }, updatedAt: now },
    async () => (await api.replyHandoff(taskId, { state })).task
  );
}

export async function moveTask(input: MoveTaskInput): Promise<void> {
  const prev = taskIndex.get(input.taskId);
  if (!prev) return;
  const listId = input.listId ?? prev.listId;
  const statusId = statusIdFor(listId, input.status, prev.statusId);
  const position = input.position ?? positionAtEnd(listId, statusId);
  await optimisticTask({ ...prev, listId, statusId, position, updatedAt: Date.now() }, () =>
    api.moveTask({ ...input, position })
  );
}

export async function deleteTask(taskId: string): Promise<void> {
  if (!taskIndex.has(taskId)) return;
  beginPending(taskId);
  removeTask(taskId);
  flush();
  try {
    await api.deleteTask(taskId);
    endPending(taskId);
  } catch (err) {
    rollbackTask(taskId, err);
  }
}

// --- subtasks & comments ---------------------------------------------------

async function patchSubtask(
  subtaskId: string,
  patch: SubtaskPatch,
  failure: string,
  guess: Partial<Subtask> = patch
): Promise<void> {
  const prev = getSubtask(subtaskId);
  if (!prev) return;
  putSubtask({ ...prev, ...guess });
  flush();
  try {
    putSubtask(await api.updateSubtask(subtaskId, patch));
    flush();
  } catch (err) {
    putSubtask(prev);
    flush();
    toastFailure(failure, err);
  }
}

export async function toggleSubtask(subtaskId: string, done: boolean): Promise<void> {
  await patchSubtask(subtaskId, { done }, "Couldn't update the subtask");
}

export async function setSubtaskAssignee(subtaskId: string, assigneeId: string | null): Promise<void> {
  if (getSubtask(subtaskId)?.assigneeId === assigneeId) return;
  await patchSubtask(subtaskId, { assigneeId }, "Couldn't assign the subtask", assignment(assigneeId, Date.now()));
}

export async function setSubtaskNote(subtaskId: string, note: string | null): Promise<void> {
  if ((getSubtask(subtaskId)?.note ?? null) === note) return;
  await patchSubtask(subtaskId, { note }, "Couldn't save the note");
}

export async function createSubtask(taskId: string, title: string): Promise<void> {
  const siblings = subtasks.value.get(taskId) ?? [];
  const draft = draftSubtask(taskId, title, append(siblings.map((s) => s.position)));
  putSubtask(draft);
  flush();
  try {
    const created = await api.createSubtask(taskId, title);
    removeSubtask(draft.id);
    putSubtask(created);
    flush();
  } catch (err) {
    removeSubtask(draft.id);
    flush();
    toastFailure("Couldn't add the subtask", err);
  }
}

/** Resolves false when the post failed (already rolled back and toasted), so
 *  the composer can hand the draft back instead of losing it. */
export async function addComment(taskId: string, body: string): Promise<boolean> {
  const tempId = rid("cm");
  const threadWithout = (...ids: string[]) =>
    (comments.value.get(taskId) ?? []).filter((c) => !ids.includes(c.id));
  putThread(taskId, [
    ...threadWithout(),
    {
      id: tempId,
      taskId,
      authorId: me.value?.id ?? "us_unknown",
      body,
      createdAt: Date.now(),
      via: "ui",
      emailTo: null,
      emailStatus: null,
    },
  ]);
  try {
    const created = await api.addComment(taskId, body);
    // Filter the server id too: the WS delta may have landed this comment
    // before the REST response resolved, and appending without that check
    // duplicates it in the open panel.
    putThread(taskId, [...threadWithout(tempId, created.id), created]);
    return true;
  } catch (err) {
    putThread(taskId, threadWithout(tempId));
    toastFailure("Couldn't post the comment", err);
    return false;
  }
}

// --- spaces & lists --------------------------------------------------------
// Same shape as the task mutations: patch the signal, fire the call, let the
// server's answer overwrite the guess, roll back and toast on failure. Spaces
// and lists are small arrays kept in position order, so the "index" here is
// just the sorted array itself.

type Row = { id: string; position: number };

function dropRow<T extends Row>(sig: Signal<T[]>, id: string): void {
  sig.value = sig.value.filter((r) => r.id !== id);
}

/** Replace-or-insert one row in a position-ordered signal array. */
function putRow<T extends Row>(sig: Signal<T[]>, row: T): void {
  sig.value = [...sig.value.filter((r) => r.id !== row.id), row].sort(byPosition);
}

/** Resolves to null when the call failed and the optimistic row was rolled back. */
async function createRow<T extends Row>(
  sig: Signal<T[]>,
  draft: T,
  call: () => Promise<T>,
  failure: string
): Promise<T | null> {
  putRow(sig, draft);
  try {
    const created = await call();
    dropRow(sig, draft.id);
    putRow(sig, created);
    return created;
  } catch (err) {
    dropRow(sig, draft.id);
    toastFailure(failure, err);
    return null;
  }
}

async function updateRow<T extends Row>(
  sig: Signal<T[]>,
  id: string,
  patch: Partial<T>,
  call: (prev: T) => Promise<T>,
  failure: string
): Promise<boolean> {
  const prev = sig.value.find((r) => r.id === id);
  if (!prev) return false;
  putRow(sig, { ...prev, ...patch });
  try {
    putRow(sig, await call(prev));
    return true;
  } catch (err) {
    putRow(sig, prev);
    toastFailure(failure, err);
    return false;
  }
}

/** What the server gives a list created without statuses of its own. */
const DEFAULT_STATUSES: NonNullable<CreateListInput["statuses"]> = [
  { name: "To Do", color: "#8b8f9a", type: "open" },
  { name: "In Progress", color: "#3b82f6", type: "custom" },
  { name: "Done", color: "#22c55e", type: "closed" },
];

/**
 * Create a space. Resolves to the server's space, or null when the call failed
 * and the optimistic row was rolled back — callers navigate only on a real id.
 */
export async function createSpace(input: CreateSpaceInput): Promise<Space | null> {
  const draft: Space = {
    id: rid("sp"),
    name: input.name,
    color: input.color ?? null,
    position: append(spaces.value.map((s) => s.position)),
    archived: false,
    // Spaces are born private unless the caller opts into workspace-wide
    // visibility (CreateSpaceInput defaults to "private" server-side too).
    visibility: input.visibility,
    createdAt: Date.now(),
  };
  return createRow(spaces, draft, () => api.createSpace(input), "Couldn't create the space");
}

/** Create a list. Omit `statuses` to take the server's To Do / In Progress / Done. */
export async function createList(input: CreateListInput): Promise<List | null> {
  const siblings = lists.value.filter((l) => l.spaceId === input.spaceId);
  const specs = input.statuses && input.statuses.length >= 2 ? input.statuses : DEFAULT_STATUSES;
  const draft: List = {
    id: rid("ls"),
    spaceId: input.spaceId,
    name: input.name,
    position: append(siblings.map((l) => l.position)),
    archived: false,
    // Optimistic statuses need ids too, so the new list's board can render at once.
    statuses: specs.map((s, i) => ({ ...s, id: rid("st"), position: i })),
    inboundToken: null,
    createdAt: Date.now(),
  };
  return createRow(lists, draft, () => api.createList(input), "Couldn't create the list");
}

export async function updateList(listId: string, patch: ListPatch): Promise<boolean> {
  // The PATCH response omits inboundToken by design; keep the one we hold.
  const call = async (prev: List): Promise<List> => {
    const after = await api.updateList(listId, patch);
    return { ...after, inboundToken: listById.value.get(listId)?.inboundToken ?? prev.inboundToken };
  };
  return updateRow(lists, listId, patch, call, "Couldn't update the list");
}

export async function updateSpace(spaceId: string, patch: SpacePatch): Promise<boolean> {
  return updateRow(spaces, spaceId, patch, () => api.updateSpace(spaceId, patch), "Couldn't update the space");
}

// --- task detail -----------------------------------------------------------
// Opening a card costs one round trip for its detail. The board knows which
// card the pointer is resting on ~80ms before the click lands, which is most of
// that trip, so we spend it early. Two guards keep it from becoming traffic:
// an in-flight map (shared by prefetches and real opens, so an open never
// doubles up on a prefetch already running) and a small LRU of ids already
// fetched.

const detailInFlight = new Map<string, Promise<TaskDetail | null>>();
const PREFETCH_LRU_MAX = 30;
/** Insertion-ordered, so the first entry is the least recently touched. */
const prefetched = new Set<string>();

/**
 * Load comments/attachments for one task. Falls back to whatever the board
 * already holds when the API is unreachable, so the panel still opens. Never
 * rejects.
 */
export async function fetchTaskDetail(taskId: string): Promise<TaskDetail | null> {
  const inflight = detailInFlight.get(taskId);
  if (inflight) return inflight;
  const load = loadTaskDetail(taskId).finally(() => detailInFlight.delete(taskId));
  detailInFlight.set(taskId, load);
  return load;
}

async function loadTaskDetail(taskId: string): Promise<TaskDetail | null> {
  try {
    const detail = await api.taskDetail(taskId);
    mergeTaskDetail(detail);
    prefetched.delete(taskId);
    prefetched.add(taskId);
    const [oldest] = prefetched;
    if (prefetched.size > PREFETCH_LRU_MAX) prefetched.delete(oldest!);
    return detail;
  } catch {
    const task = taskIndex.get(taskId);
    if (!task) return null;
    // The board copy is a SnapshotTask; a TaskDetail is a full Task, so the
    // detail-only fields fall back to their empty values rather than lying
    // about content we have never fetched.
    return {
      task: {
        ...task,
        description: task.description ?? "",
        startDate: task.startDate ?? null,
        createdBy: task.createdBy ?? "",
        closedAt: task.closedAt ?? null,
        clickupId: task.clickupId ?? null,
      },
      subtasks: subtasks.value.get(taskId) ?? [],
      comments: comments.value.get(taskId) ?? [],
      attachments: [],
      // Unknown offline; only API clients read these anyway.
      emailReplyTo: null,
      emailReplySubject: null,
    };
  }
}

/**
 * Warm one task's detail. Fire-and-forget: it merges into the store exactly as
 * `fetchTaskDetail` does, so the panel finds description, subtasks and comments
 * already present and renders without a spinner. Never throws.
 */
export function prefetchTaskDetail(taskId: string): void {
  if (!prefetched.has(taskId)) void fetchTaskDetail(taskId);
}
