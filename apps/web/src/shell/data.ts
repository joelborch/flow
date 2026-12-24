// Read-only derivations for the sidebar, top bar and
// task panel. These lean on the store's own computed lookup maps rather than
// re-scanning arrays, and must be called during render so the signal reads
// register as dependencies.
import { computed } from "@preact/signals";
import type { List, Priority, Space, Status, Subtask, User } from "@flow/shared";
import { PRIORITY_ORDER } from "../lib/fmt.js";
import {
  listById as listMap, lists, listsBySpace, spaceById as spaceMap, spaces,
  statusById as statusMap, subtasks, tasks, userById as userMap, type StoreTask,
} from "../store/index.js";

export function listById(listId: string | null | undefined): List | undefined {
  return listId ? listMap.value.get(listId) : undefined;
}

export function spaceById(spaceId: string | null | undefined): Space | undefined {
  return spaceId ? spaceMap.value.get(spaceId) : undefined;
}

export function spaceOfList(listId: string | null | undefined): Space | undefined {
  return spaceById(listById(listId)?.spaceId);
}

/** "Space / List", or an empty string when the store doesn't hold the list. */
export function breadcrumb(listId: string): string {
  return [spaceOfList(listId)?.name, listById(listId)?.name].filter(Boolean).join(" / ");
}

export function userById(userId: string | null | undefined): User | undefined {
  return userId ? userMap.value.get(userId) : undefined;
}

export function taskById(taskId: string | null | undefined): StoreTask | undefined {
  return taskId ? tasks.value.get(taskId) : undefined;
}

/** Statuses of a list in board order: open first, closed last. */
export function statusesOf(listId: string | null | undefined): Status[] {
  const l = listById(listId);
  if (!l) return [];
  return [...l.statuses].sort((a, b) => a.position - b.position);
}

export function statusOfTask(task: StoreTask | null | undefined): Status | undefined {
  return task ? statusMap.value.get(task.statusId) : undefined;
}

export function isClosed(task: StoreTask): boolean {
  return statusOfTask(task)?.type === "closed";
}

/** Every open task `wanted` picks out. */
function openTasks(wanted: (task: StoreTask) => boolean): StoreTask[] {
  return [...tasks.value.values()].filter((task) => wanted(task) && !isClosed(task));
}

/** A subtask paired with the open parent task it belongs to. */
export type OpenSubtask = { subtask: Subtask; parent: StoreTask };

/** Every undone subtask `wanted` picks out. A closed parent retires its
 *  checklist with it, so those never surface. */
function openSubtasks(wanted: (subtask: Subtask) => boolean): OpenSubtask[] {
  return [...subtasks.value.values()].flat().flatMap((subtask) => {
    if (subtask.done || !wanted(subtask)) return [];
    const parent = tasks.value.get(subtask.taskId);
    return parent && !isClosed(parent) ? [{ subtask, parent }] : [];
  });
}

/** One row of work: a task, or a subtask on someone's (possibly not mine) task. */
export type WorkItem = { kind: "task"; task: StoreTask } | ({ kind: "subtask" } & OpenSubtask);

export function asTaskItem(task: StoreTask): WorkItem {
  return { kind: "task", task };
}

export function asSubtaskItem(open: OpenSubtask): WorkItem {
  return { kind: "subtask", ...open };
}

/** The task or subtask itself, for the fields both carry (id, title, due date, assignee). */
export function workOf(item: WorkItem): StoreTask | Subtask {
  return item.kind === "task" ? item.task : item.subtask;
}

type Sortable = { title: string; dueDate: number | null; priority?: Priority | null };

function byDueDate(a: Sortable, b: Sortable): number {
  return (a.dueDate ?? Number.MAX_SAFE_INTEGER) - (b.dueDate ?? Number.MAX_SAFE_INTEGER);
}

function priorityRank({ priority }: Sortable): number {
  return priority ? PRIORITY_ORDER.indexOf(priority) : PRIORITY_ORDER.length;
}

/** Due date, then priority (subtasks have none, so they sort after prioritized
 *  tasks on the same day), then title. */
export function byUrgency(a: Sortable, b: Sortable): number {
  return byDueDate(a, b) || priorityRank(a) - priorityRank(b) || a.title.localeCompare(b.title);
}

/** Open tasks where it is my turn (`waitingOn` if set, otherwise the assignee), ordered by due date then priority. */
export function myOpenTasks(meId: string | null | undefined): StoreTask[] {
  if (!meId) return [];
  return openTasks((task) => (task.waitingOn ?? task.assigneeId) === meId).sort(byUrgency);
}

/** Subtasks assigned to me, not done, on a still-open parent; due date then title. */
export function myOpenSubtasks(meId: string | null | undefined): OpenSubtask[] {
  if (!meId) return [];
  return openSubtasks((subtask) => subtask.assigneeId === meId).sort((a, b) =>
    byUrgency(a.subtask, b.subtask)
  );
}

/** Open work whose current assignee was most recently chosen by me. */
export function assignedOutBy(meId: string | null | undefined): WorkItem[] {
  if (!meId) return [];
  const delegated = (work: StoreTask | Subtask): boolean =>
    work.assignedBy === meId && work.assigneeId !== null && work.assigneeId !== meId;
  const items = [
    ...openTasks((task) => delegated(task) && task.waitingOn !== meId).map(asTaskItem),
    ...openSubtasks(delegated).map(asSubtaskItem),
  ];
  return items.sort((x, y) => {
    const a = workOf(x);
    const b = workOf(y);
    return byDueDate(a, b) || (b.assignedAt ?? 0) - (a.assignedAt ?? 0) || a.title.localeCompare(b.title);
  });
}

/** Open tasks I own (`assigneeId === meId`) where it is someone else's turn. */
export function waitingOnOthersTasks(meId: string | null | undefined): StoreTask[] {
  if (!meId) return [];
  return openTasks(
    (task) => task.assigneeId === meId && task.waitingOn != null && task.waitingOn !== meId
  ).sort((a, b) => byDueDate(a, b) || a.title.localeCompare(b.title));
}

export function listsOfSpace(spaceId: string, includeArchived: boolean): List[] {
  // listsBySpace already drops archived lists, so the toggle has to go back to
  // the raw array when someone asks to see them.
  if (!includeArchived) return listsBySpace.value.get(spaceId) ?? [];
  return lists.value
    .filter((l) => l.spaceId === spaceId)
    .sort((a, b) => a.position - b.position);
}

export function orderedSpaces(includeArchived: boolean): Space[] {
  const all = [...spaces.value].sort((a, b) => a.position - b.position);
  return includeArchived ? all : all.filter((s) => !s.archived);
}

/**
 * Open task count per list. One pass over every task, cached until the tasks or
 * statuses change — the sidebar asks for this once per list per render, and at
 * sixty lists a per-list scan would be sixty full sweeps of the workspace.
 */
const openCountByList = computed(() => {
  const statuses = statusMap.value;
  const out = new Map<string, number>();
  for (const t of tasks.value.values()) {
    if (statuses.get(t.statusId)?.type === "closed") continue;
    out.set(t.listId, (out.get(t.listId) ?? 0) + 1);
  }
  return out;
});

/** Open task count for a list — the only number worth putting in the sidebar. */
export function openCountOfList(listId: string): number {
  return openCountByList.value.get(listId) ?? 0;
}

/**
 * Everything open in a space, so a collapsed space still reads as busy or
 * quiet. Archived lists are excluded whatever the archived toggle says: their
 * leftovers are not work anyone is being asked to do.
 */
export function openCountOfSpace(spaceId: string): number {
  return listsOfSpace(spaceId, false).reduce((n, l) => n + openCountOfList(l.id), 0);
}
