// The ⌘K command palette.
//
// Three ranked sections, always in this order: tasks, then places (lists and
// spaces), then actions. Tasks come first because that is what the shortcut is
// reached for; actions come last because they are the only section that is
// still useful when nothing matched.
//
// Task results have two origins that are deliberately not the same thing:
//
//   local   — the loaded snapshot, filtered on every keystroke. Instant, and
//             the only source that can rank by how well the title matched.
//   server  — POST /api/tasks/search after a 250ms pause. FTS covers the
//             description and everything the tab never loaded, so a hit whose
//             task is absent from the snapshot is badged "archive". Opening it
//             still works: the panel fetches its own detail from /t/:id.
//
// Server hits are merged beneath the local ones rather than re-ranked with
// them — an FTS score and a title-match score are not comparable, and shuffling
// results under the cursor 250ms after the user stopped typing is worse than
// any ordering gain.
import { signal, type Signal } from "@preact/signals";
import { useEffect, useRef, useState } from "preact/hooks";
import type { List, TaskRow } from "@flow/shared";
import { api } from "../lib/api.js";
import { isDark, toggleDark } from "../lib/theme.js";
import { requestNewTask } from "../board/compose.js";
import { openSettings } from "../settings/route.js";
import { lists, me, spaces, statusById, tasks } from "../store/index.js";
import { breadcrumb, listById, listsOfSpace, orderedSpaces, spaceById } from "./data.js";
import { cn, plural } from "./format.js";
import { activeListId, openDrawer, openList, openTask, showMyWork } from "./nav.js";
import { newListFor, newSpaceOpen } from "./organize.js";
import { openQuickAdd, resolveQuickAddDestination } from "./quick-add.js";
import { recentListRows, recentTaskRows } from "./recents.js";
import {
  Bars, Inbox, ListIcon, Modal, Moon, Plus, Search, GearSmall, SpaceIcon, StatusDot, Sun,
} from "./ui.js";

// --- open/close ------------------------------------------------------------

const paletteOpen: Signal<boolean> = signal(false);

function openPalette(): void {
  paletteOpen.value = true;
}

function closePalette(): void {
  paletteOpen.value = false;
}

export function togglePalette(): void {
  paletteOpen.value = !paletteOpen.value;
}

// --- matching --------------------------------------------------------------

/**
 * Lower is better; Infinity means no match. The bands are wide enough that a
 * within-band tweak can never outrank a better kind of match: a prefix always
 * beats a word-start, which always beats a mid-word substring, which always
 * beats a scattered subsequence.
 */
function score(text: string, q: string): number {
  const t = text.toLowerCase();
  let at = t.indexOf(q);
  if (at === 0) return at;
  if (at > 0) {
    const midWord = /[a-z0-9]/.test(t[at - 1]!);
    return (midWord ? 30 : 10) + Math.min(at, 60) * 0.05;
  }
  // Subsequence: every query character in order, penalised by how far apart
  // the characters ended up and how late the first one landed.
  for (let i = 0; i < q.length; i++) {
    at = t.indexOf(q[i]!, at + 1);
    if (at === -1) return Infinity;
  }
  const first = t.indexOf(q[0]!);
  const gaps = at - first - (q.length - 1);
  return 100 + Math.min(gaps, 200) * 0.1 + Math.min(first, 60) * 0.05;
}

// --- items -----------------------------------------------------------------

type Section = "tasks" | "places" | "actions";

const SECTION_LABEL: Record<Section, string> = {
  tasks: "Tasks",
  places: "Lists & spaces",
  actions: "Actions",
};

type Item = {
  id: string;
  section: Section;
  label: string;
  /** Right-hand context: a breadcrumb, or what an action will do. */
  hint?: string;
  badge?: string;
  /** Status colour, for task rows. */
  dot?: string;
  icon?: typeof Search;
  run: () => void;
};

const MAX_TASKS = 8;
const MAX_PLACES = 6;

/** The best `max` of the scored rows, dropping whatever did not match. */
function ranked(rows: Array<[score: number, item: Item]>, max: number): Item[] {
  return rows
    .filter(([s]) => s < Infinity)
    .sort(([a, x], [b, y]) => a - b || x.label.localeCompare(y.label))
    .slice(0, max)
    .map(([, item]) => item);
}

function taskItem(
  row: { id: string; title: string; listId: string; statusId: string },
  badge?: string
): Item {
  return {
    id: `task:${row.id}`,
    section: "tasks",
    label: row.title,
    hint: breadcrumb(row.listId) || undefined,
    badge,
    dot: statusById.value.get(row.statusId)?.color,
    run: () => openTask(row.id),
  };
}

function listItem(list: List): Item {
  return {
    id: `list:${list.id}`,
    section: "places",
    label: list.name,
    hint: spaceById(list.spaceId)?.name ?? "Recent",
    icon: ListIcon,
    run: () => openList(list.spaceId, list.id),
  };
}

const MY_WORK: Item = {
  id: "place:my-work",
  section: "places",
  label: "My Work",
  hint: "Everything assigned to you",
  icon: Inbox,
  run: showMyWork,
};

/** Snapshot tasks whose title matches. Read during render, so it is reactive. */
function localTasks(q: string): Item[] {
  const hits: Array<[number, Item]> = [];
  for (const t of tasks.value.values()) {
    // A row without a title should never reach the store, but one bad row must
    // not take the whole palette down with it.
    const s = score(t.title ?? "", q);
    if (s < Infinity) hits.push([s, taskItem(t)]);
  }
  return ranked(hits, MAX_TASKS);
}

function places(q: string): Item[] {
  // My Work is pinned just above an equally-good list.
  const rows: Array<[number, Item]> = [[score(MY_WORK.label, q) - 1, MY_WORK]];

  for (const space of orderedSpaces(false)) {
    const spaceLists = listsOfSpace(space.id, false);
    const first = spaceLists[0];
    rows.push([
      score(space.name, q) + 2,
      {
        id: `space:${space.id}`,
        section: "places",
        label: space.name,
        hint: "Space",
        icon: SpaceIcon,
        // A space is not a destination on its own, so it opens its first list.
        run: () => {
          if (first) openList(space.id, first.id);
          else openDrawer();
        },
      },
    ]);
    for (const list of spaceLists) {
      // Matching against the breadcrumb means "acme bugs" finds it too.
      const s = Math.min(score(list.name, q), score(`${space.name} / ${list.name}`, q) + 1);
      rows.push([s, listItem(list)]);
    }
  }

  return ranked(rows, MAX_PLACES);
}

/** Definition order is the useful order here, so a match is kept, not ranked. */
function actions(q: string): Item[] {
  const list = listById(activeListId.value);
  const targetSpace = spaceById(list?.spaceId) ?? orderedSpaces(false)[0];
  const dark = isDark.value;

  const defs = [
    resolveQuickAddDestination(me.value, spaces.value, lists.value) && {
      label: "Quick add to Work Inbox",
      hint: "Q",
      icon: Plus,
      run: openQuickAdd,
    },
    list && {
      label: `New task in ${list.name}`,
      hint: "Opens the quick-add",
      icon: Plus,
      run: () => {
        openList(list.spaceId, list.id);
        requestNewTask(list.id);
      },
    },
    targetSpace && {
      label: "New list…",
      hint: targetSpace.name,
      icon: ListIcon,
      run: () => {
        newListFor.value = targetSpace.id;
      },
    },
    {
      label: "New space…",
      hint: "In the sidebar",
      icon: SpaceIcon,
      run: () => {
        // The composer lives in the sidebar, which is a slide-over on phones —
        // opening it behind a closed drawer would type into nothing.
        openDrawer();
        newSpaceOpen.value = true;
      },
    },
    {
      label: "Open settings",
      hint: "Automations, API keys, inbound",
      icon: GearSmall,
      run: openSettings,
    },
    {
      label: dark ? "Switch to light mode" : "Switch to dark mode",
      hint: "Appearance",
      icon: dark ? Sun : Moon,
      run: toggleDark,
    },
  ];

  return defs
    .filter((d) => !!d)
    .filter((d) => score(d.label, q) < Infinity)
    .map((d) => ({ id: `action:${d.label}`, section: "actions", ...d }));
}

/**
 * The empty-query view: what you were just doing, then the fixed rows.
 *
 * Recents come off the same store as the sidebar's Recent tab (shell/recents),
 * already aged out, de-pinned and resolved — so an id the snapshot cannot
 * explain simply does not appear here either. My Work and the actions sit
 * beneath them because they are always in the same place, and a list you closed
 * a minute ago is the thing you are most likely reaching for.
 */
function defaults(): Item[] {
  return [
    ...recentTaskRows.value.map(({ task }) => taskItem(task)),
    ...recentListRows.value.map(listItem),
    MY_WORK,
    ...actions(""),
  ];
}

/** Everything matching `q`: the snapshot's own hits first, then the server's. */
function results(q: string, serverRows: TaskRow[]): Item[] {
  const local = localTasks(q);
  const localIds = new Set(local.map((i) => i.id));
  const remote = serverRows
    .map((row) => taskItem(row, tasks.value.has(row.id) ? undefined : "archive"))
    .filter((i) => !localIds.has(i.id));
  return [...[...local, ...remote].slice(0, MAX_TASKS + 4), ...places(q), ...actions(q)];
}

// --- server search ---------------------------------------------------------

const DEBOUNCE_MS = 250;

function useServerHits(query: string): TaskRow[] {
  const [rows, setRows] = useState<TaskRow[]>([]);
  const seq = useRef(0);

  useEffect(() => {
    const q = query.trim();
    if (q.length < 2) {
      setRows([]);
      return;
    }
    const mine = ++seq.current;
    const timer = setTimeout(() => {
      api
        .searchTasks({ query: q, includeClosed: true, limit: 10 })
        .then((res) => {
          if (seq.current === mine) setRows(res.tasks);
        })
        .catch(() => {
          // The API being unreachable under `vite dev` is normal, and the local
          // results are already on screen. Fail quiet.
          if (seq.current === mine) setRows([]);
        });
    }, DEBOUNCE_MS);
    return () => clearTimeout(timer);
  }, [query]);

  return rows;
}

// --- the palette -----------------------------------------------------------

export function CommandPalette() {
  if (!paletteOpen.value) return null;
  return <Palette />;
}

function Palette() {
  const [query, setQuery] = useState("");
  const [cursor, setCursor] = useState(0);
  const inputRef = useRef<HTMLInputElement>(null);
  const listRef = useRef<HTMLDivElement>(null);

  const serverRows = useServerHits(query);
  const q = query.trim().toLowerCase();

  // Signals are read inside this render, so a delta arriving mid-search
  // refreshes the results without a refetch.
  const items = q === "" ? defaults() : results(q, serverRows);

  // The cursor is an index into a flat list, so Down never has to know where a
  // section ends. Clamped here rather than in the key handler because the list
  // also shrinks on its own when server hits arrive or a delta lands. An empty
  // list still has a row 0 for it to rest on.
  const count = Math.max(items.length, 1);
  const active = Math.min(cursor, count - 1);
  const step = (by: number): void => {
    setCursor((c) => (Math.min(c, count - 1) + by + count) % count);
  };

  useEffect(() => {
    inputRef.current?.focus();
  }, []);

  useEffect(() => {
    setCursor(0);
  }, [query]);

  useEffect(() => {
    const el = listRef.current?.querySelector<HTMLElement>("[data-active='true']");
    el?.scrollIntoView({ block: "nearest" });
  }, [active, items.length]);

  const run = (item: Item | undefined): void => {
    if (!item) return;
    closePalette();
    item.run();
  };

  const onKeyDown = (e: KeyboardEvent): void => {
    if (e.key === "ArrowDown" || (e.key === "n" && e.ctrlKey)) {
      e.preventDefault();
      step(1);
    } else if (e.key === "ArrowUp" || (e.key === "p" && e.ctrlKey)) {
      e.preventDefault();
      step(-1);
    } else if (e.key === "Enter") {
      e.preventDefault();
      run(items[active]);
    } else if (e.key === "Home") {
      setCursor(0);
    } else if (e.key === "End") {
      setCursor(count - 1);
    }
  };

  return (
    <Modal
      label="Command palette"
      onClose={closePalette}
      scrimClass="fixed inset-0 z-[65] flex items-start justify-center bg-black/30 px-4 pt-[12vh] animate-[flow-fade-in_120ms_ease-out]"
      panelClass="flex w-[560px] max-w-full flex-col overflow-hidden rounded-xl border border-line bg-surface shadow-2xl shadow-black/20 animate-[flow-pop_120ms_ease-out]"
    >
      <div class="flex items-center gap-2.5 border-b border-line px-3.5 py-3">
        <Search class="h-4 w-4 shrink-0 text-faint" />
        <input
          ref={inputRef}
          type="text"
          role="combobox"
          aria-expanded="true"
          aria-controls="flow-palette-results"
          aria-activedescendant={items[active] ? `flow-palette-${active}` : undefined}
          spellcheck={false}
          autocomplete="off"
          placeholder="Search tasks, jump to a list, run a command…"
          value={query}
          onInput={(e) => setQuery((e.target as HTMLInputElement).value)}
          onKeyDown={onKeyDown}
          class="min-w-0 flex-1 bg-transparent text-[14px] text-text outline-none placeholder:text-faint focus-visible:outline-hidden!"
        />
        <kbd class="hidden shrink-0 rounded border border-line bg-raised px-1.5 py-px font-sans text-[11px] font-medium text-faint sm:block">
          esc
        </kbd>
      </div>

      <div
        ref={listRef}
        id="flow-palette-results"
        role="listbox"
        class="scroll-y max-h-[52vh] min-h-0 overflow-y-auto p-1.5"
      >
        {items.length === 0 && (
          <p class="px-3 py-6 text-center text-[13px] text-faint">
            Nothing matches “{query.trim()}”.
          </p>
        )}
        {items.map((item, i) => {
          const Icon = item.icon;
          const on = i === active;
          return (
            <div key={item.id}>
              {item.section !== items[i - 1]?.section && (
                <p
                  class={cn(
                    "px-2 pb-1 text-[11px] font-semibold uppercase tracking-[0.07em] text-faint",
                    i === 0 ? "pt-1" : "pt-2.5"
                  )}
                >
                  {SECTION_LABEL[item.section]}
                </p>
              )}
              <button
                type="button"
                id={`flow-palette-${i}`}
                role="option"
                aria-selected={on}
                data-active={on ? "true" : "false"}
                onMouseMove={() => {
                  if (!on) setCursor(i);
                }}
                onClick={() => run(item)}
                class={cn(
                  "flex w-full items-center gap-2.5 rounded-lg px-2 py-[7px] text-left transition-colors",
                  on ? "bg-accent-soft" : "hover:bg-bg"
                )}
              >
                <span class="flex h-4 w-4 shrink-0 items-center justify-center">
                  {item.dot ? (
                    <StatusDot color={item.dot} />
                  ) : (
                    Icon && <Icon class="h-3.5 w-3.5 text-faint" />
                  )}
                </span>
                <span
                  class={cn(
                    "min-w-0 flex-1 truncate text-[14px]",
                    on ? "font-medium text-text" : "text-text"
                  )}
                >
                  {item.label}
                </span>
                {item.badge && (
                  <span class="shrink-0 rounded border border-line px-1 text-[11px] uppercase tracking-[0.07em] text-faint">
                    {item.badge}
                  </span>
                )}
                {item.hint && (
                  <span class="hidden max-w-[42%] shrink truncate text-[12px] text-faint sm:block">
                    {item.hint}
                  </span>
                )}
              </button>
            </div>
          );
        })}
      </div>

      <div class="hidden items-center gap-3 border-t border-line bg-raised px-3.5 py-2 text-[11px] text-faint sm:flex">
        <Hint keys="↑↓">navigate</Hint>
        <Hint keys="↵">open</Hint>
        <Hint keys="esc">close</Hint>
        <span class="ml-auto">{plural(items.length, "result")}</span>
      </div>
    </Modal>
  );
}

function Hint({ keys, children }: { keys: string; children: string }) {
  return (
    <span class="flex items-center gap-1">
      <kbd class="rounded border border-line bg-surface px-1 py-px font-sans text-[11px] font-medium text-faint">
        {keys}
      </kbd>
      {children}
    </span>
  );
}

// --- the shell's trigger ---------------------------------------------------

/** The top bar's search affordance. It has never been a text field — it opens
 *  the palette, which is where searching actually happens. */
export function PaletteTrigger() {
  return (
    <button
      type="button"
      onClick={openPalette}
      aria-label="Search tasks"
      class="group relative hidden h-[30px] w-[170px] items-center rounded-lg border border-line bg-surface pl-8 pr-11 text-left transition-colors hover:border-line-strong sm:flex md:w-[220px]"
    >
      <Search class="pointer-events-none absolute left-2.5 top-1/2 h-3.5 w-3.5 -translate-y-1/2 text-faint" />
      <span class="truncate text-[13px] text-faint">Search tasks</span>
      <kbd class="pointer-events-none absolute right-2 top-1/2 -translate-y-1/2 rounded border border-line bg-raised px-1 py-px font-sans text-[11px] font-medium text-faint">
        ⌘K
      </kbd>
    </button>
  );
}

/** The phone-width counterpart: just the magnifier. */
export function PaletteIconButton() {
  return (
    <button
      type="button"
      onClick={openPalette}
      aria-label="Search tasks"
      class="inline-flex h-[28px] w-[28px] shrink-0 items-center justify-center rounded-lg text-faint transition-colors hover:bg-bg hover:text-text sm:hidden"
    >
      <Search class="h-4 w-4" />
    </button>
  );
}

/** The hamburger. Only meaningful below `sm`, where the sidebar is a drawer. */
export function DrawerButton() {
  return (
    <button
      type="button"
      onClick={openDrawer}
      aria-label="Open navigation"
      class="-ml-1 inline-flex h-[28px] w-[28px] shrink-0 items-center justify-center rounded-lg text-muted transition-colors hover:bg-bg hover:text-text sm:hidden"
    >
      <Bars class="h-4 w-4" />
    </button>
  );
}
