// Transient notices. Optimistic mutations that fail roll back and post one; a
// change that can be reversed posts one carrying an Undo.
import { signal } from "@preact/signals";

type ToastKind = "error" | "info";
type Action = { label: string; run: () => void };
type Toast = { id: number; kind: ToastKind; message: string; action?: Action };

export const toasts = signal<Toast[]>([]);

let nextId = 1;

export function toast(message: string, kind: ToastKind = "info", ttlMs = 5000, action?: Action): number {
  const id = nextId++;
  toasts.value = [...toasts.value, { id, kind, message, action }];
  setTimeout(() => dismissToast(id), ttlMs);
  return id;
}

export function dismissToast(id: number): void {
  toasts.value = toasts.value.filter((t) => t.id !== id);
}

// --- undo --------------------------------------------------------------------
// One undo is live at a time: the newest reversible change. Changes made in the
// same tick (a bulk edit applies one update per task) share a single toast.

const UNDO_TTL_MS = 7000;
let pending: Action[] = [];
let live: { id: number; items: Action[] } | null = null;

function postUndo(): void {
  const items = pending;
  pending = [];
  if (items.length === 0) return;
  if (live) dismissToast(live.id);
  const message = items.length === 1 ? items[0]!.label : `${items.length} tasks changed`;
  const id = toast(message, "info", UNDO_TTL_MS, { label: "Undo", run: undoLast });
  live = { id, items };
  setTimeout(() => {
    if (live?.id === id) live = null;
  }, UNDO_TTL_MS);
}

/**
 * Offer to reverse a change that was just made. Returns a function that
 * withdraws the offer, for a change the server then refused: it was rolled
 * back already, so there is nothing left to undo.
 */
export function offerUndo(label: string, run: () => void): () => void {
  const item: Action = { label, run };
  if (pending.push(item) === 1) queueMicrotask(postUndo);
  return () => {
    pending = pending.filter((p) => p !== item);
    if (!live?.items.includes(item)) return;
    live.items = live.items.filter((p) => p !== item);
    if (live.items.length > 0) return;
    dismissToast(live.id);
    live = null;
  };
}

/** Reverse the newest change while its toast is still up. Returns whether it did. */
export function undoLast(): boolean {
  if (!live) return false;
  const { id, items } = live;
  live = null;
  dismissToast(id);
  for (const item of items) item.run();
  return true;
}
