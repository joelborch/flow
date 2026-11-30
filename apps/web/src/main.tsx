import { render } from "preact";
import { useEffect } from "preact/hooks";
import { Board } from "./board/index.js";
import { readBootCache, readCachedMe, setBootUserId } from "./lib/boot-cache.js";
import { MY_WORK_PATH, listPath, navigate, route, routeListId, routeTaskId } from "./lib/router.js";
import { DEMO, DEMO_EMBED, DEPLOY_URL, REPO_URL } from "./lib/demo.js";
import { setupNeeded } from "./lib/setup.js";
import { dismissToast, toasts, undoLast } from "./lib/toast.js";
import { settingsOpen } from "./settings/route.js";
import Shell, { activeListId } from "./shell/index.js";
import { SetupScreen } from "./shell/SetupScreen.js";
import {
  bootDemo, connect, firstList, hydrate, hydrated, listById, me, tasks,
} from "./store/index.js";
import "./styles.css";

// --- cached boot -----------------------------------------------------------
// Painting the real board is a local operation: last load's snapshot is sitting
// in localStorage, and the socket the inline script opened is already asking
// for the deltas since. Both happen before render, so the first frame is the
// user's actual workspace rather than "Connecting…".
//
// The cache is written for whoever was signed in at the time. We cannot know
// synchronously whether that is still this person, so store/ws.ts reconciles it
// against /api/me a moment later and wipes-and-reloads on a mismatch.
if (DEMO) {
  // The static demo has no server and no cache worth trusting: sample board now.
  bootDemo();
} else {
  const cached = readBootCache();
  if (cached) {
    setBootUserId(cached.userId);
    hydrate(cached.snapshot);
    me.value = readCachedMe();
  }
}

// --- toasts ----------------------------------------------------------------

export function Toasts() {
  // Cmd/Ctrl+Z reverses the newest change while its toast is up. A field with
  // a caret keeps its own undo.
  useEffect(() => {
    const onKey = (ev: KeyboardEvent) => {
      if (ev.key.toLowerCase() !== "z" || !(ev.metaKey || ev.ctrlKey) || ev.shiftKey || ev.altKey) return;
      const el = ev.target as HTMLElement | null;
      const tag = el?.tagName;
      if (tag === "INPUT" || tag === "TEXTAREA" || tag === "SELECT" || el?.isContentEditable === true) return;
      if (undoLast()) ev.preventDefault();
    };
    window.addEventListener("keydown", onKey);
    return () => window.removeEventListener("keydown", onKey);
  }, []);

  const items = toasts.value;
  return (
    <div
      role="status"
      aria-live="polite"
      class="pointer-events-none fixed bottom-4 left-1/2 z-[70] flex -translate-x-1/2 flex-col items-center gap-1.5"
    >
      {items.map((t) =>
        t.action ? (
          <div
            key={t.id}
            class="pointer-events-auto flex items-center gap-2 rounded-lg border border-line bg-surface py-1 pl-3 pr-1.5 text-[12px] text-text shadow-md"
          >
            <span class="text-muted">{t.message}</span>
            <button
              type="button"
              onClick={t.action.run}
              class="rounded-md px-2 py-1 font-medium text-accent transition-colors hover:bg-accent-soft"
            >
              {t.action.label}
            </button>
          </div>
        ) : (
          <button
            key={t.id}
            type="button"
            onClick={() => dismissToast(t.id)}
            class={`pointer-events-auto rounded-lg border px-3 py-1.5 text-[12px] ${
              t.kind === "error"
                ? "border-danger bg-danger-soft text-danger"
                : "border-line bg-surface text-muted"
            }`}
          >
            {t.message}
          </button>
        )
      )}
    </div>
  );
}

/** Demo build only: says the board is sample data and points at the real thing. */
function DemoBadge() {
  return (
    <div class="fixed bottom-3 right-3 z-30 flex items-center gap-2 rounded-full border border-line bg-surface/95 px-3 py-1.5 text-[12px] text-muted shadow-sm backdrop-blur">
      <span>Read-only demo with sample data</span>
      <a href={DEPLOY_URL} target="_blank" rel="noopener noreferrer" class="font-medium text-accent hover:underline">
        Deploy your own
      </a>
      <a href={REPO_URL} target="_blank" rel="noopener noreferrer" class="text-muted hover:text-text hover:underline">
        GitHub
      </a>
    </div>
  );
}

// --- app -------------------------------------------------------------------

function App() {
  useEffect(() => {
    void connect();
  }, []);

  const fallbackList = firstList.value;
  const routed = routeListId.value;
  // The shell's view signal wins: it returns null while My Work is up, and
  // the URL's list id otherwise.
  const shellList = activeListId.value;

  // Default route: My Work. /settings and /my-work carry no list id and are
  // legitimate destinations, so they opt out of the redirect — otherwise a
  // settings deep link would be bounced on hydration.
  //
  // A bare /t/:taskId is also list-less, and it is a real deep link (the one the
  // panel's header hands out). The redirect has to carry the task segment along
  // or the panel is closed before it ever opens; when the task is already in the
  // snapshot we land on its own board rather than an arbitrary first list.
  const inSettings = settingsOpen.value;
  const deepTaskId = routeTaskId.value;
  const deepTaskListId = deepTaskId ? (tasks.value.get(deepTaskId)?.listId ?? null) : null;
  const deepTaskSpaceId = deepTaskListId
    ? (listById.value.get(deepTaskListId)?.spaceId ?? null)
    : null;
  const onMyWork = route.value.myWork;
  useEffect(() => {
    if (routed || inSettings || onMyWork) return;
    // The bare root opens on My Work, with or without any lists yet.
    if (deepTaskId === null) {
      navigate(MY_WORK_PATH, { replace: true });
      return;
    }
    if (!fallbackList) return;
    const spaceId = deepTaskSpaceId ?? fallbackList.spaceId;
    const listId = deepTaskListId ?? fallbackList.id;
    navigate(listPath(spaceId, listId, deepTaskId), { replace: true });
  }, [routed, fallbackList?.id, inSettings, onMyWork, deepTaskId, deepTaskListId, deepTaskSpaceId]);

  // A fresh deploy with no sign-in configured: the steps, not an empty board.
  if (setupNeeded.value) return <SetupScreen />;

  const listId = shellList ?? routed ?? fallbackList?.id ?? null;

  const content = listId ? (
    <Board listId={listId} />
  ) : (
    <div class="grid h-full place-items-center text-[13px] text-faint">
      {hydrated.value ? "No lists yet." : "Connecting…"}
    </div>
  );

  return (
    <>
      <Shell>{content}</Shell>
      <Toasts />
      {DEMO && !DEMO_EMBED && <DemoBadge />}
    </>
  );
}

// DEV: a handle on the store so delta application can be poked from the
// console before the Worker is running. Stripped from production builds.
if (import.meta.env.DEV) {
  void import("./store/index.js").then((store) => {
    (globalThis as unknown as Record<string, unknown>).__flow = store;
  });
}

const mount = document.getElementById("app");
if (mount) render(<App />, mount);
