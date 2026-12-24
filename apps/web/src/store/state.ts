// Entity state. The authoritative copy is a plain Map (`taskIndex`); signals
// are views published from it. Writes go through put/remove/flush so a delta
// batch only republishes the lists it actually touched — a status change in one
// list never re-renders another list's columns.
import { computed, signal, type ReadonlySignal, type Signal } from "@preact/signals";
import type {
  AutomationRule, BoardTask, Comment, List, Space, Status, Subtask, User,
} from "@flow/shared";
import { writeStored } from "../lib/storage.js";

/** Re-exported alias for client modules working with hydrated snapshot/detail tasks. */
export type StoreTask = BoardTask;

// --- connection ------------------------------------------------------------

export const connected = signal(false);
/** True once a snapshot (real or DEV fallback) has been applied. */
export const hydrated = signal(false);
/** Last delta seq applied. Sent back as `hello.sinceSeq` on reconnect. */
export const lastSeq = signal<number | null>(null);

export function setSeq(seq: number | null): void {
  lastSeq.value = seq;
  writeStored("sessionStorage", "flow.seq", seq === null ? null : String(seq));
}

// --- entity signals --------------------------------------------------------

export const spaces = signal<Space[]>([]);
export const lists = signal<List[]>([]);
export const tasks = signal<Map<string, StoreTask>>(new Map());
export const subtasks = signal<Map<string, Subtask[]>>(new Map());
export const comments = signal<Map<string, Comment[]>>(new Map());
export const users = signal<User[]>([]);
export const me = signal<User | null>(null);
export const automationRules = signal<AutomationRule[]>([]);

/** Replace one task's comment thread. */
export function putThread(taskId: string, thread: Comment[]): void {
  comments.value = new Map(comments.value).set(taskId, thread);
}

// --- optimistic overlay ----------------------------------------------------
// Server deltas always win. An in-flight mutation records the pre-mutation
// task so a failed request can roll back; the entry is dropped as soon as the
// authoritative delta for that id arrives.

const pendingTasks = new Map<string, { prev: StoreTask | null; inFlight: number }>();

export function beginPending(taskId: string): void {
  const entry = pendingTasks.get(taskId);
  if (entry) entry.inFlight++;
  else pendingTasks.set(taskId, { prev: taskIndex.get(taskId) ?? null, inFlight: 1 });
}

/**
 * Resolve an in-flight mutation. Returns what to restore if it failed: the
 * pre-mutation task, null if there was none, or undefined when a delta or a
 * later mutation still in flight has superseded it.
 */
export function endPending(taskId: string): StoreTask | null | undefined {
  const entry = pendingTasks.get(taskId);
  if (!entry) return undefined;
  entry.inFlight--;
  if (entry.inFlight > 0) return undefined;
  pendingTasks.delete(taskId);
  return entry.prev;
}

export function clearPending(taskId: string): void {
  pendingTasks.delete(taskId);
}

// --- lookups ---------------------------------------------------------------

export const byPosition = (a: { position: number }, b: { position: number }): number =>
  a.position - b.position;

function byId<T extends { id: string }>(rows: T[]): Map<string, T> {
  return new Map(rows.map((row) => [row.id, row]));
}

function groupSorted<T>(
  rows: Iterable<T>,
  keyOf: (row: T) => string,
  compare: (a: T, b: T) => number
): Map<string, T[]> {
  const groups = new Map<string, T[]>();
  for (const row of rows) {
    const group = groups.get(keyOf(row));
    if (group) group.push(row);
    else groups.set(keyOf(row), [row]);
  }
  for (const group of groups.values()) group.sort(compare);
  return groups;
}

export const listById = computed(() => byId(lists.value));
export const spaceById = computed(() => byId(spaces.value));
export const userById = computed(() => byId(users.value));

/** Every status in the workspace, keyed by id — statuses live inside lists. */
export const statusById = computed(() => byId(lists.value.flatMap((l) => l.statuses)));

export const listsBySpace = computed(() =>
  groupSorted(lists.value.filter((l) => !l.archived), (l) => l.spaceId, byPosition)
);

/** First list in position order — the default route. */
export const firstList = computed<List | null>(() => {
  for (const space of [...spaces.value].sort(byPosition)) {
    const first = listsBySpace.value.get(space.id)?.[0];
    if (first) return first;
  }
  return [...lists.value].sort(byPosition)[0] ?? null;
});

// --- task index ------------------------------------------------------------

export const taskIndex = new Map<string, StoreTask>();
const subtaskIndex = new Map<string, Subtask>();
/** Live, unsorted tasks of each list on screen. Only republished when that list changes. */
const bucketByList = new Map<string, Signal<StoreTask[]>>();

const dirtyLists = new Set<string>();
let taskMapDirty = false;
let subtaskMapDirty = false;

function tasksInList(listId: string): StoreTask[] {
  return [...taskIndex.values()].filter((t) => t.listId === listId);
}

export function putTask(task: StoreTask): void {
  const prev = taskIndex.get(task.id);
  if (prev) dirtyLists.add(prev.listId);
  taskIndex.set(task.id, task);
  dirtyLists.add(task.listId);
  taskMapDirty = true;
}

export function removeTask(taskId: string): void {
  const prev = taskIndex.get(taskId);
  if (!prev) return;
  taskIndex.delete(taskId);
  dirtyLists.add(prev.listId);
  taskMapDirty = true;
}

export function putSubtask(sub: Subtask): void {
  subtaskIndex.set(sub.id, sub);
  subtaskMapDirty = true;
}

export function removeSubtask(subtaskId: string): void {
  if (subtaskIndex.delete(subtaskId)) subtaskMapDirty = true;
}

export function getSubtask(subtaskId: string): Subtask | undefined {
  return subtaskIndex.get(subtaskId);
}

export function resetIndexes(): void {
  taskIndex.clear();
  subtaskIndex.clear();
  for (const [listId, bucket] of bucketByList) {
    bucket.value = [];
    dirtyLists.add(listId);
  }
  taskMapDirty = true;
  subtaskMapDirty = true;
}

/** Publish everything touched since the last flush. Call once per batch. */
export function flush(): void {
  for (const listId of dirtyLists) {
    const bucket = bucketByList.get(listId);
    if (bucket) bucket.value = tasksInList(listId);
  }
  dirtyLists.clear();
  if (taskMapDirty) {
    tasks.value = new Map(taskIndex);
    taskMapDirty = false;
  }
  if (subtaskMapDirty) {
    subtasks.value = groupSorted(subtaskIndex.values(), (s) => s.taskId, byPosition);
    subtaskMapDirty = false;
  }
}

// --- derived board shape ---------------------------------------------------

type StatusColumns = Map<string, StoreTask[]>;

const columnsByList = new Map<string, ReadonlySignal<StatusColumns>>();

function order(a: StoreTask, b: StoreTask): number {
  return a.position - b.position || a.createdAt - b.createdAt || (a.id < b.id ? -1 : 1);
}

/**
 * Tasks of one list grouped by statusId and sorted by fractional position.
 * Cached per list, so a delta in another list costs nothing here.
 */
export function tasksByListAndStatus(listId: string): ReadonlySignal<StatusColumns> {
  let columns = columnsByList.get(listId);
  if (!columns) {
    const bucket = signal(tasksInList(listId));
    bucketByList.set(listId, bucket);
    columns = computed(() => groupSorted(bucket.value, (t) => t.statusId, order));
    columnsByList.set(listId, columns);
  }
  return columns;
}

export function subtaskProgress(taskId: string): { done: number; total: number } {
  const rows = subtasks.value.get(taskId) ?? [];
  return { done: rows.filter((s) => s.done).length, total: rows.length };
}
