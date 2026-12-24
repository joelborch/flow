// Sidebar preferences — the state that decides how
// much of a 10-space, 60-list workspace is on screen at once.
//
// Three separate lifetimes, deliberately:
//   expandedSpaces   localStorage. Spaces are collapsed until you open one, so
//                    a fresh browser shows ten headers rather than sixty rows.
//   pinnedLists      localStorage. Per-browser, not per-user: pins are not in
//                    the workspace contract, so a second machine starts empty.
//   dormantOpen      memory only. Peeking at a space's inactive lists is a
//                    momentary thing; it should not follow you into tomorrow.
//
// Kept out of nav.ts because nav owns routing and the mobile drawer, and this
// module has to read the store to resolve the active list's space.
import { effect, signal, type Signal } from "@preact/signals";
import { readStored, writeStored } from "../lib/storage.js";
import { listById } from "../store/index.js";
import { activeListId } from "./nav.js";

const EXPANDED_SPACES_KEY = "flow.sidebar.expandedSpaces";
const PINNED_LISTS_KEY = "flow.sidebar.pinnedLists";
const SIDEBAR_MODE_KEY = "flow.sidebar.mode";

/** The JSON array stored under `key`; anything else on disk is ignored. */
export function storedArray(key: string): unknown[] {
  try {
    const parsed: unknown = JSON.parse(readStored("localStorage", key) ?? "[]");
    return Array.isArray(parsed) ? parsed : [];
  } catch {
    return [];
  }
}

function storedIds(key: string): string[] {
  return storedArray(key).filter((v) => typeof v === "string");
}

/** A copy of `ids` with `id` flipped in or out. */
function toggled(ids: ReadonlySet<string>, id: string): Set<string> {
  const next = new Set(ids);
  if (!next.delete(id)) next.add(id);
  return next;
}

// --- sidebar mode ----------------------------------------------------------
// Which of the two scroll regions the nav is showing. localStorage, same
// lifetime as the pins: it is a way of working, not a momentary peek.

export type SidebarMode = "projects" | "recent";

export const sidebarMode: Signal<SidebarMode> = signal(
  readStored("localStorage", SIDEBAR_MODE_KEY) === "recent" ? "recent" : "projects"
);

export function setSidebarMode(mode: SidebarMode): void {
  sidebarMode.value = mode;
  writeStored("localStorage", SIDEBAR_MODE_KEY, mode);
}

// --- expanded spaces -------------------------------------------------------

export const expandedSpaces: Signal<Set<string>> = signal(new Set(storedIds(EXPANDED_SPACES_KEY)));

function commitExpanded(next: Set<string>): void {
  expandedSpaces.value = next;
  writeStored("localStorage", EXPANDED_SPACES_KEY, JSON.stringify([...next]));
}

export function toggleSpace(spaceId: string): void {
  commitExpanded(toggled(expandedSpaces.value, spaceId));
}

/**
 * Reads through `peek` so callers inside an effect — the auto-expand below —
 * do not take a dependency on the very signal they are about to write.
 */
export function expandSpace(spaceId: string): void {
  const cur = expandedSpaces.peek();
  if (cur.has(spaceId)) return;
  commitExpanded(new Set([...cur, spaceId]));
}

/**
 * Navigating to a list opens its space, so a deep link or a ⌘K jump never
 * lands you on a board whose list is hidden in a collapsed group.
 */
effect(() => {
  const id = activeListId.value;
  if (id === null) return;
  const spaceId = listById.value.get(id)?.spaceId;
  if (spaceId) expandSpace(spaceId);
});

// --- dormant lists ---------------------------------------------------------

/** Spaces whose "N inactive lists" group is currently open. */
export const dormantOpen: Signal<Set<string>> = signal(new Set());

export function toggleDormant(spaceId: string): void {
  dormantOpen.value = toggled(dormantOpen.value, spaceId);
}

/**
 * Below this a bucket is pointless: one hidden list behind a one-line expander
 * saves no space and costs a click.
 */
export const DORMANT_MIN = 2;

// --- pinned lists ----------------------------------------------------------

/** Most recently pinned first — the whole ordering model, no drag handles. */
export const pinnedLists: Signal<string[]> = signal(storedIds(PINNED_LISTS_KEY));

export function isPinned(listId: string): boolean {
  return pinnedLists.value.includes(listId);
}

export function togglePin(listId: string): void {
  const cur = pinnedLists.value;
  const next = cur.includes(listId) ? cur.filter((id) => id !== listId) : [listId, ...cur];
  pinnedLists.value = next;
  writeStored("localStorage", PINNED_LISTS_KEY, JSON.stringify(next));
}
