// Native pointer-event drag and drop. Deliberately imperative: nothing here
// touches signals during a drag, so a 500-card board never re-renders while the
// pointer moves. The lifted card is a cloned node driven by `transform`, the
// insertion point is a single fixed-position rule, and hit testing runs off
// cached rects — transform/opacity only, no layout writes in the hot path.
import { moveTask, statusById, tasksByListAndStatus, type StoreTask } from "../store/index.js";
import { between } from "../lib/frac.js";

type Column = { el: HTMLElement; listId: string; statusId: string };

const columns = new Map<string, Column>();

export function registerColumn(statusId: string, listId: string, el: HTMLElement | null): void {
  if (el) columns.set(statusId, { el, listId, statusId });
  else columns.delete(statusId);
}

const DRAG_THRESHOLD = 4;
const TOUCH_HOLD_MS = 340;
const EDGE = 52;
const EDGE_SPEED = 14;

type CardRect = { id: string; top: number; bottom: number };

/** A pressed card, and where the pointer pressed it. */
type Press = {
  taskId: string;
  listId: string;
  el: HTMLElement;
  x: number;
  y: number;
  holdTimer?: ReturnType<typeof setTimeout>;
};

/** Once lifted, `x` and `y` follow the pointer. */
type Drag = Press & {
  ghost: HTMLElement;
  rule: HTMLElement;
  grabX: number;
  grabY: number;
  touchAction: string;
  /** Aborting it removes every listener the drag added. */
  listeners: AbortController;
  frame?: number;
  /** Empty until the pointer has been over a column. */
  overStatusId: string;
  cache?: { scrollTop: number; rects: CardRect[] };
  /** The visible cards either side of the drop rule. */
  prev?: CardRect;
  next?: CardRect;
};

let drag: Drag | null = null;
let candidate: Press | null = null;
let lastDragEnd = 0;

/** True right after a drag, so the card's click handler can stand down. */
export function consumedByDrag(): boolean {
  return Date.now() - lastDragEnd < 120;
}

export function isDragging(): boolean {
  return drag !== null;
}

// --- start -----------------------------------------------------------------

export function onCardPointerDown(ev: PointerEvent, taskId: string, listId: string): void {
  if (ev.button !== 0 || drag) return;
  if ((ev.target as Element).closest("button, a, input, textarea, select, [data-no-drag]")) return;

  const { clientX: x, clientY: y } = ev;
  candidate = { taskId, listId, el: ev.currentTarget as HTMLElement, x, y };
  if (ev.pointerType === "touch") {
    candidate.holdTimer = setTimeout(() => {
      if (candidate) start(candidate, x, y);
    }, TOUCH_HOLD_MS);
  }

  window.addEventListener("pointermove", onCandidateMove);
  window.addEventListener("pointerup", clearCandidate);
  window.addEventListener("pointercancel", clearCandidate);
}

function clearCandidate(): void {
  clearTimeout(candidate?.holdTimer);
  candidate = null;
  window.removeEventListener("pointermove", onCandidateMove);
  window.removeEventListener("pointerup", clearCandidate);
  window.removeEventListener("pointercancel", clearCandidate);
}

function onCandidateMove(ev: PointerEvent): void {
  if (!candidate) return;
  if (Math.hypot(ev.clientX - candidate.x, ev.clientY - candidate.y) < DRAG_THRESHOLD) return;
  // A swipe that never became a hold is a scroll, not a drag.
  if (ev.pointerType === "touch") clearCandidate();
  else start(candidate, ev.clientX, ev.clientY);
}

function start(press: Press, x: number, y: number): void {
  const rect = press.el.getBoundingClientRect();
  const ghost = press.el.cloneNode(true) as HTMLElement;
  ghost.classList.add("drag-ghost");
  ghost.style.width = `${rect.width}px`;
  ghost.style.height = `${rect.height}px`;

  const rule = document.createElement("div");
  rule.className = "drop-rule";
  rule.style.opacity = "0";
  document.body.append(ghost, rule);

  drag = {
    ...press,
    x,
    y,
    ghost,
    rule,
    grabX: x - rect.left,
    grabY: y - rect.top,
    touchAction: document.body.style.touchAction,
    listeners: new AbortController(),
    overStatusId: "",
  };

  press.el.classList.add("drag-source");
  document.body.classList.add("is-dragging");
  // A touch drag begins mid-gesture, after the hold timer; killing pan on the
  // body stops the column scrolling out from under the finger, and the
  // long-press context menu never gets to interrupt.
  document.body.style.touchAction = "none";

  clearCandidate();
  const { signal } = drag.listeners;
  window.addEventListener("contextmenu", (ev) => ev.preventDefault(), { signal });
  window.addEventListener("keydown", onDragKey, { signal });
  window.addEventListener("pointermove", onDragMove, { signal });
  window.addEventListener("pointerup", onDragUp, { signal });
  window.addEventListener("pointercancel", teardown, { signal });
  paint();
}

// --- move ------------------------------------------------------------------

function onDragMove(ev: PointerEvent): void {
  if (!drag) return;
  ev.preventDefault();
  drag.x = ev.clientX;
  drag.y = ev.clientY;
  drag.frame ??= requestAnimationFrame(paint);
}

/** The column under the pointer, or else the nearest one sideways. */
function columnAt(x: number, y: number): Column | null {
  let nearest: Column | null = null;
  let bestDx = Infinity;
  for (const col of columns.values()) {
    const r = col.el.getBoundingClientRect();
    if (x >= r.left && x <= r.right && y >= r.top - 200 && y <= r.bottom + 200) return col;
    const dx = Math.abs(x - (r.left + r.width / 2));
    if (dx < bestDx) {
      bestDx = dx;
      nearest = col;
    }
  }
  return nearest;
}

/** Where a column's other cards sit, measured once per scroll position. */
function cardRects(d: Drag, col: Column): CardRect[] {
  const { scrollTop } = col.el;
  if (d.cache?.scrollTop !== scrollTop) {
    const cards = [...col.el.querySelectorAll<HTMLElement>("[data-task-id]")];
    const others = cards.filter((card) => card.dataset.taskId !== d.taskId);
    const rects = others.map((card) => {
      const { top, bottom } = card.getBoundingClientRect();
      return { id: card.dataset.taskId!, top, bottom };
    });
    d.cache = { scrollTop, rects };
  }
  return d.cache.rects;
}

/** Drop the highlight from the column the drag was last over. */
function leaveColumn(d: Drag): void {
  columns.get(d.overStatusId)?.el.parentElement?.classList.remove("is-over");
}

function paint(): void {
  const d = drag;
  if (!d) return;
  d.frame = undefined;

  d.ghost.style.transform = `translate3d(${d.x - d.grabX}px, ${d.y - d.grabY}px, 0) rotate(1deg) scale(1.02)`;

  const col = columnAt(d.x, d.y);
  if (!col) {
    d.rule.style.opacity = "0";
    return;
  }

  if (d.overStatusId !== col.statusId) {
    leaveColumn(d);
    col.el.parentElement?.classList.add("is-over");
    d.overStatusId = col.statusId;
    d.cache = undefined;
  }

  // Auto-scroll when hovering near a column's ends.
  const r = col.el.getBoundingClientRect();
  if (d.y < r.top + EDGE) col.el.scrollTop -= EDGE_SPEED;
  else if (d.y > r.bottom - EDGE) col.el.scrollTop += EDGE_SPEED;

  const rects = cardRects(d, col);
  const below = rects.findIndex((c) => d.y < c.top + (c.bottom - c.top) / 2);
  const index = below === -1 ? rects.length : below;
  const prev = rects[index - 1];
  const next = rects[index];
  Object.assign(d, { prev, next });
  let ruleY = r.top + 8;
  if (prev && next) ruleY = (prev.bottom + next.top) / 2;
  else if (prev) ruleY = prev.bottom + 3;
  else if (next) ruleY = next.top - 4;
  ruleY = Math.min(Math.max(ruleY, r.top + 2), r.bottom - 4);

  d.rule.style.opacity = "1";
  d.rule.style.width = `${r.width - 16}px`;
  d.rule.style.transform = `translate3d(${r.left + 8}px, ${ruleY}px, 0)`;
}

function onDragKey(ev: KeyboardEvent): void {
  if (ev.key === "Escape") teardown();
}

// --- end -------------------------------------------------------------------

function teardown(): void {
  if (!drag) return;
  if (drag.frame !== undefined) cancelAnimationFrame(drag.frame);
  drag.listeners.abort();
  drag.ghost.remove();
  drag.rule.remove();
  drag.el.classList.remove("drag-source");
  document.body.classList.remove("is-dragging");
  document.body.style.touchAction = drag.touchAction;
  leaveColumn(drag);
  drag = null;
  lastDragEnd = Date.now();
}

// Prefer the gap just before the next visible card, or just after the last
// one. If positions tie, try the other gaps inside the same visible interval.
function dropPosition(column: readonly StoreTask[], left: number, right: number): number | null {
  const hasNext = right < column.length;
  const step = hasNext ? -1 : 1;
  for (let i = hasNext ? right : left + 1; i > left && i <= right; i += step) {
    const before = column[i - 1]?.position;
    const after = column[i]?.position;
    const position = between(before, after);
    if (position !== null && position > (before ?? -Infinity) && position < (after ?? Infinity)) {
      return position;
    }
  }
  return null;
}

function onDragUp(): void {
  if (!drag) return;
  const { taskId, listId, overStatusId, prev, next } = drag;
  teardown();
  const col = columns.get(overStatusId);
  const status = statusById.value.get(overStatusId);
  if (!col || !status) return;

  // The drop rule counts visible cards only. Locate its two anchors in the
  // full column so filtered and snoozed cards keep their positions.
  const column = tasksByListAndStatus(col.listId).peek().get(overStatusId) ?? [];
  const indexOf = (id: string): number => column.findIndex((t) => t.id === id);
  const left = prev ? indexOf(prev.id) : -1;
  const right = next ? indexOf(next.id) : column.length;
  if ((prev && left < 0) || left >= right) return; // Anchors vanished or crossed.

  // A drop in the original visible gap is a no-op even with hidden neighbours.
  const origIndex = indexOf(taskId);
  if (col.listId === listId && left < origIndex && origIndex < right) return;

  const position = dropPosition(column, left, right);
  if (position === null) return; // Omitting position would append outside the drop interval.
  void moveTask({ taskId, listId: col.listId, status: status.name, position });
}
