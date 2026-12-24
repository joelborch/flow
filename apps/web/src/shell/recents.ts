// What you looked at lately, so the sidebar can offer
// it back without you hunting through ten spaces for it.
//
// The recording rule is a dwell gate rather than a navigation hook: passing
// through a list on the way somewhere else is not a visit, so an entry is only
// written once you have stayed put for DWELL_MS. The effect below re-runs on
// every route change and cancels the pending timer, which is what makes
// "still there when it fires" true by construction.
//
// Storage is deliberately raw and generous (30 entries, no resolution against
// the store): filtering is a read-time concern, and an id that resolves to
// nothing today may well resolve tomorrow — a list unarchived, a snapshot that
// finished hydrating. See `recentListRows` / `recentTaskRows` for the filters
// that actually decide what a reader sees.
import { computed, effect, signal, type ReadonlySignal, type Signal } from "@preact/signals";
import type { List } from "@flow/shared";
import { writeStored } from "../lib/storage.js";
import { listById, tasks, type StoreTask } from "../store/index.js";
import { activeListId, openTaskId } from "./nav.js";
import { pinnedLists, storedArray } from "./prefs.js";

const RECENTS_KEY = "flow.sidebar.recents";

type RecentKind = "list" | "task";
type RecentEntry = { kind: RecentKind; id: string; at: number };

/** How long you have to stay on a route before it counts as a visit. */
const DWELL_MS = 2_000;
/** Raw entries kept on disk, newest first. */
const MAX_RAW = 30;
/** Older than this and it is history, not "recent". */
const MAX_AGE_MS = 14 * 86_400_000;
const MAX_RECENT_LISTS = 8;
const MAX_RECENT_TASKS = 10;

/** Newest wins per id, newest first, capped. The only ordering rule there is. */
function dedupe(entries: RecentEntry[]): RecentEntry[] {
  return [...entries]
    .sort((a, b) => b.at - a.at)
    .filter((e, i, sorted) => sorted.findIndex((other) => other.id === e.id) === i)
    .slice(0, MAX_RAW);
}

function isEntry(v: unknown): v is RecentEntry {
  const e = v as Partial<RecentEntry> | null;
  return (e?.kind === "list" || e?.kind === "task") && typeof e.id === "string" && Number.isFinite(e.at);
}

const recents: Signal<RecentEntry[]> = signal(dedupe(storedArray(RECENTS_KEY).filter(isEntry)));

/**
 * Reads through `peek` so the recording effect never takes a dependency on the
 * signal it is about to write.
 */
function recordVisit(kind: RecentKind, id: string): void {
  const next = dedupe([{ kind, id, at: Date.now() }, ...recents.peek()]);
  recents.value = next;
  writeStored("localStorage", RECENTS_KEY, JSON.stringify(next));
}

// A board and an open task are two separate things to remember, and a deep link
// to a task lands on both at once — so a settled route can record either, or
// both. My Work has no id and is always one click away, so it records nothing.
if (typeof window !== "undefined") {
  effect(() => {
    const listId = activeListId.value;
    const taskId = openTaskId.value;
    if (listId === null && taskId === null) return;
    const timer = setTimeout(() => {
      if (listId !== null) recordVisit("list", listId);
      if (taskId !== null) recordVisit("task", taskId);
    }, DWELL_MS);
    return () => clearTimeout(timer);
  });
}

// --- read-time views -------------------------------------------------------
// Three filters, all of them applied on read rather than on write: stale
// entries age out, pinned lists are already on screen a few pixels higher, and
// an id the store cannot resolve has nothing to render.

function recentRows<T>(kind: RecentKind, max: number, resolve: (entry: RecentEntry) => T | undefined): T[] {
  const cutoff = Date.now() - MAX_AGE_MS;
  return recents.value
    .filter((e) => e.kind === kind && e.at >= cutoff)
    .flatMap((e) => resolve(e) ?? [])
    .slice(0, max);
}

export const recentListRows: ReadonlySignal<List[]> = computed(() =>
  recentRows("list", MAX_RECENT_LISTS, ({ id }) =>
    pinnedLists.value.includes(id) ? undefined : listById.value.get(id)
  )
);

export const recentTaskRows: ReadonlySignal<Array<{ task: StoreTask; at: number }>> = computed(() =>
  recentRows("task", MAX_RECENT_TASKS, ({ id, at }) => {
    const task = tasks.value.get(id);
    return task && { task, at };
  })
);
