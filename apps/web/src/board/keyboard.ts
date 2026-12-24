// Keyboard control for the board: a focused card, a selection, and the single
// keydown handler that drives both.
//
// Focus and selection are painted onto the DOM directly rather than threaded
// through props, for the same reason dnd.ts drives the drag imperatively: J
// held down on a 500-card board must not re-render 500 components. The signals
// below exist so the small things that genuinely need to react — the picker,
// the selection bar — can subscribe, and the cards themselves never do.
//
// Preact only writes `class` when the vnode's own value changed, and Card's is
// a constant string, so the classes we add here survive an ordinary re-render.
// New nodes are covered because setBoardLayout repaints after every layout
// change, and that runs in an effect after the board has committed.
import { signal } from "@preact/signals";
import type { UpdateTaskInput } from "@flow/shared";
import { addTags, me, tasks, updateTask } from "../store/index.js";
import { openTask } from "../shell/nav.js";

export type PickerKind = "status" | "assignee" | "priority" | "due" | "tags";

/** Task ids in reading order: columns left to right, cards top down. */
let columns: string[][] = [];
export const focusedTaskId = signal<string | null>(null);
export const selectedIds = signal<ReadonlySet<string>>(new Set());
export const openPicker = signal<PickerKind | null>(null);
export const cheatSheetOpen = signal(false);

/** The card a Shift-range extends from: whatever you last picked on purpose. */
let anchorId: string | null = null;

// --- painting --------------------------------------------------------------

function paint(scroll = false): void {
  for (const el of document.querySelectorAll<HTMLElement>("[data-task-id]")) {
    const id = el.dataset.taskId!;
    const focused = id === focusedTaskId.peek();
    el.classList.toggle("card-focused", focused);
    el.classList.toggle("card-selected", selectedIds.peek().has(id));
    if (focused && scroll) el.scrollIntoView({ block: "nearest", inline: "nearest" });
  }
}

function setFocused(id: string | null, scroll = false): void {
  focusedTaskId.value = id;
  paint(scroll);
}

function setSelection(next: ReadonlySet<string>): void {
  selectedIds.value = next;
  paint();
}

/**
 * Called from the board once it knows its columns. Also the moment stale focus
 * and stale selection get dropped: a card filtered away, moved by someone
 * else's delta, or deleted must not stay lit or stay selected.
 */
export function setBoardLayout(next: string[][]): void {
  columns = next;

  const live = new Set(columns.flat());
  if (!live.has(focusedTaskId.peek() ?? "")) focusedTaskId.value = null;
  if (!live.has(anchorId ?? "")) anchorId = null;

  const kept = [...selectedIds.peek()].filter((id) => live.has(id));
  if (kept.length !== selectedIds.peek().size) selectedIds.value = new Set(kept);

  paint();
}

export function resetBoardKeyboard(): void {
  anchorId = null;
  focusedTaskId.value = null;
  selectedIds.value = new Set();
  openPicker.value = null;
  cheatSheetOpen.value = false;
  paint();
}

// --- geometry --------------------------------------------------------------

function locate(id: string | null): { col: number; row: number } | null {
  if (id === null) return null;
  const col = columns.findIndex((ids) => ids.includes(id));
  return col === -1 ? null : { col, row: columns[col]!.indexOf(id) };
}

function moveFocus([across, down]: [number, number]): void {
  const at = locate(focusedTaskId.peek());
  if (!at) {
    setFocused(columns.flat()[0] ?? null, true);
    return;
  }

  // Sideways keeps your place down the column and skips columns the filters
  // emptied — landing on nothing would silently drop focus mid-keystroke.
  let col = at.col + across;
  while (columns[col]?.length === 0) col += across;
  const ids = columns[col];
  if (!ids) return;
  const row = Math.min(Math.max(at.row + down, 0), ids.length - 1);
  setFocused(ids[row]!, true);
}

/** Hover moves focus, so the pointer and the keyboard never disagree. */
export function focusCard(taskId: string): void {
  if (openPicker.peek() !== null || cheatSheetOpen.peek()) return;
  setFocused(taskId);
}

// --- selection -------------------------------------------------------------

function toggleSelect(taskId: string): void {
  const next = new Set(selectedIds.peek());
  if (!next.delete(taskId)) next.add(taskId);
  anchorId = taskId;
  setSelection(next);
}

/**
 * Extend the selection from the anchor to `taskId`. Ranges are per column —
 * a rectangle across four columns is not a thing anyone means by Shift-click on
 * a kanban board — so an anchor elsewhere degrades to a plain toggle.
 */
export function rangeSelect(taskId: string): void {
  const to = locate(taskId);
  const from = locate(anchorId);
  if (!to || from?.col !== to.col) {
    toggleSelect(taskId);
    return;
  }
  const range = columns[to.col]!.slice(Math.min(from.row, to.row), Math.max(from.row, to.row) + 1);
  setSelection(new Set([...selectedIds.peek(), ...range]));
}

export function clearSelection(): void {
  anchorId = null;
  setSelection(new Set());
}

/** Selection if there is one, the focused card otherwise. */
export function targetIds(): string[] {
  const sel = selectedIds.peek();
  if (sel.size > 0) return [...sel];
  const focused = focusedTaskId.peek();
  return focused === null ? [] : [focused];
}

// --- mutations -------------------------------------------------------------
// Sequential rather than one /api/tasks/bulk call: every updateTask is already
// optimistic and rolls itself back on failure, so a partial failure leaves the
// board consistent card by card. A bulk PATCH would need its own settle path in
// the store to get the same guarantee.

export type TargetPatch = Omit<UpdateTaskInput, "taskId">;

export function applyToTargets(patch: TargetPatch): void {
  for (const taskId of targetIds()) void updateTask({ taskId, ...patch });
}

export function addTagsToTargets(raw: string): void {
  for (const taskId of targetIds()) {
    const task = tasks.peek().get(taskId);
    if (task) addTags(task, raw);
  }
}

function assignToMe(): void {
  const assigneeId = me.peek()?.id;
  if (assigneeId) applyToTargets({ assigneeId });
}

// --- the key handler -------------------------------------------------------

/** Whether keystrokes there are text rather than shortcuts. */
export function typing(target: EventTarget | null): boolean {
  const el = target as HTMLElement | null;
  if (!el) return false;
  return ["INPUT", "TEXTAREA", "SELECT"].includes(el.tagName) || el.isContentEditable;
}

/**
 * Anything modal that is not ours — the palette, the task panel, the mobile
 * drawer's overlay. Asking the DOM avoids coupling focus handling to every
 * overlay component.
 */
export function modalUp(): boolean {
  return document.querySelector('[role="dialog"][aria-modal="true"]:not([data-board-overlay])') !== null;
}

const PICKER_KEYS: Record<string, PickerKind> = {
  s: "status",
  a: "assignee",
  p: "priority",
  d: "due",
  t: "tags",
};

/** Columns across, rows down. */
const NAV_KEYS: Record<string, [number, number]> = {
  j: [0, 1],
  arrowdown: [0, 1],
  k: [0, -1],
  arrowup: [0, -1],
  h: [-1, 0],
  arrowleft: [-1, 0],
  l: [1, 0],
  arrowright: [1, 0],
};

/** Escape unwinds one layer at a time, outermost first. */
function unwind(): boolean {
  if (openPicker.peek() !== null) openPicker.value = null;
  else if (selectedIds.peek().size > 0) clearSelection();
  else if (focusedTaskId.peek() !== null) setFocused(null);
  else return false;
  return true;
}

/** What a key does to the focused card or the selection, if anything. */
function taskAction(key: string, shift: boolean): (() => void) | undefined {
  if (targetIds().length === 0) return undefined;
  if (key === "i") return assignToMe;
  const picker = PICKER_KEYS[key];
  if (picker) return () => (openPicker.value = picker);
  const focused = focusedTaskId.peek();
  if (focused === null) return undefined;
  if (key === "x") return () => (shift ? rangeSelect(focused) : toggleSelect(focused));
  if (key === "enter") return () => openTask(focused);
  if (key === "c") return () => openTask(focused, { focus: "comment" });
  return undefined;
}

/**
 * Returns true when the key was consumed. The board calls this first, for keys
 * pressed outside a text field and without a modifier, and falls back to its
 * own handling (n, Escape closing a composer) when it returns false.
 */
export function handleBoardKey(ev: KeyboardEvent): boolean {
  if (typing(document.activeElement)) return false;
  // Tab can leave a card highlighted while a native control owns Enter.
  if (ev.key === "Enter") {
    const target = ev.target instanceof Element ? ev.target : document.activeElement;
    if (target?.closest("button, a[href]")) return false;
  }

  // The cheat sheet is ours, so it answers before the modal guard rather than
  // being locked out by it.
  const sheetOpen = cheatSheetOpen.peek();
  if (!sheetOpen && modalUp()) return false;
  if (ev.key === "?" || (sheetOpen && ev.key === "Escape")) {
    ev.preventDefault();
    cheatSheetOpen.value = !sheetOpen;
    return true;
  }
  if (sheetOpen) return false;
  if (ev.key === "Escape") return unwind();
  if (openPicker.peek() !== null) return false;

  const key = ev.key.toLowerCase();
  const nav = NAV_KEYS[key];
  const action = nav ? () => moveFocus(nav) : taskAction(key, ev.shiftKey);
  if (!action) return false;
  ev.preventDefault();
  action();
  return true;
}
