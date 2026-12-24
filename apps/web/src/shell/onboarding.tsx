// The first-login welcome overlay.
//
// It exists for one reason: a new person lands on a board they have never seen,
// and the two things they need — the keyboard, and a key for their agent — are
// both invisible until somebody points at them. So it is three short steps in a
// single panel rather than a wizard: nothing to page through, one button that
// actually does something, and Esc gets you out for good.
//
// "For good" is a localStorage flag, not server state. Getting the panel again
// after clearing a browser is a far smaller cost than a workspace-wide write on
// every first paint, and Settings keeps a link that reopens it deliberately.
import type { ComponentChildren } from "preact";
import { useEffect, useState } from "preact/hooks";
import { signal } from "@preact/signals";
import { APP_ORIGIN, settingsApi, type CreatedApiKey } from "../lib/api.js";
import { me } from "../store/index.js";
import { DEMO } from "../lib/demo.js";
import { writeStored } from "../lib/storage.js";
import { canUseQuickAdd } from "./quick-add.js";
import { Button, CopyBlock, ErrorNote, useEscape, useSubmit, X } from "./ui.js";

/** Bump the suffix to show a rewritten welcome to people who saw the old one. */
const ONBOARDED_KEY = "flow.onboarded.v1";

const onboardingOpen = signal(false);

/** localStorage throws in a locked-down browser; a welcome panel is never worth
 *  taking the app down for. */
function hasOnboarded(): boolean {
  try {
    return localStorage.getItem(ONBOARDED_KEY) !== null;
  } catch {
    // Unreadable storage means we cannot prove they are new — assume they are
    // not, rather than showing the panel on every single load.
    return true;
  }
}

/** Settings' "Connect an agent" link. Reopens the panel for reference. */
export function openOnboarding(): void {
  onboardingOpen.value = true;
}

/** Esc, Skip, or the close button. Dismiss and completion are the same act:
 *  once you have seen it, you have seen it. */
function dismissOnboarding(): void {
  writeStored("localStorage", ONBOARDED_KEY, String(Date.now()));
  onboardingOpen.value = false;
}

/** Auto-open runs at most once per page load, whatever `me` does afterwards. */
let autoOpenChecked = false;

export const SHOWN_ONCE = "This token is shown only once and cannot be recovered.";

export const mcpCommand = (token: string) =>
  `claude mcp add --transport http flow ${APP_ORIGIN}/mcp \\\n  --header "Authorization: Bearer ${token}"`;

function Step({
  n,
  title,
  children,
}: {
  n: number;
  title: string;
  children: ComponentChildren;
}) {
  return (
    <section class="flex gap-3 border-b border-line px-4 py-3.5 last:border-b-0 sm:px-5">
      <span class="mt-[1px] inline-flex h-[20px] w-[20px] shrink-0 items-center justify-center rounded-full bg-accent-soft text-[12px] font-semibold text-accent">
        {n}
      </span>
      <div class="min-w-0 flex-1 space-y-2">
        <h3 class="text-[13px] font-semibold tracking-[-0.01em] text-text">{title}</h3>
        {children}
      </div>
    </section>
  );
}

function Key({ children }: { children: ComponentChildren }) {
  return (
    <kbd class="rounded-md border border-line bg-raised px-1.5 py-0.5 font-sans text-[12px] font-medium text-text">
      {children}
    </kbd>
  );
}

/**
 * Step 2. The button is the whole point of the screen: one click turns "you
 * could connect an agent" into two blocks you paste into a terminal. The token
 * comes back exactly once, so the reveal says so and never re-fetches.
 */
function ConnectAgent() {
  const [created, setCreated] = useState<CreatedApiKey | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [busy, submit] = useSubmit();

  // Left retryable on purpose: the usual failure here is the Worker not
  // running yet, which fixes itself a second later.
  function create(): void {
    setError(null);
    void submit(async () => setCreated(await settingsApi.createApiKey("my-agent")), setError);
  }

  if (!created) {
    return (
      <>
        <p class="text-[13px] leading-relaxed text-muted">
          Mint a key that acts as you, then paste the command below into your terminal. Anything the
          agent does shows up as your work, with the key recorded beside it.
        </p>
        {error && <ErrorNote message={error} />}
        <Button disabled={busy} onClick={create}>
          {busy ? "Creating…" : error ? "Try again" : "Create my API key"}
        </Button>
      </>
    );
  }

  return (
    <div class="space-y-2.5">
      <CopyBlock label="Claude Code" value={mcpCommand(created.token)} warning={created.warning || SHOWN_ONCE} />
      <CopyBlock
        label="Any REST client"
        value={`Base URL: ${APP_ORIGIN}/api\nAuthorization: Bearer ${created.token}`}
      />
    </div>
  );
}

/** Step 2's list: the keys to press, and what they do. */
const SHORTCUTS = [
  { keys: ["⌘K"], does: "jump to any task, list or action." },
  { keys: ["?"], does: "every shortcut on the board." },
  { keys: ["N"], does: "new task in the board column you're on." },
  { keys: ["J", "K"], does: "move through My Work and the board." },
];
const QUICK_ADD_SHORTCUT = { keys: ["Q"], does: "quick add to your private Work Inbox." };

export function Onboarding() {
  const open = onboardingOpen.value;
  // The trigger: storage says they are new, and we know who they are. Waiting
  // for `me` keeps the panel from flashing over a still-blank shell, and keeps
  // step 2's create call from firing before auth has resolved.
  const identified = me.value !== null;

  useEffect(() => {
    if (autoOpenChecked || !identified) return;
    autoOpenChecked = true;
    // The demo has no server to mint step 2's key against, so it never auto-opens.
    if (!DEMO && !hasOnboarded()) onboardingOpen.value = true;
  }, [identified]);

  useEscape(dismissOnboarding, open);

  if (!open) return null;

  return (
    <div
      role="dialog"
      aria-modal="true"
      aria-label="Welcome to Flow"
      class="fixed inset-0 z-[80] flex bg-black/40 animate-[flow-fade-in_120ms_ease-out] sm:items-center sm:justify-center sm:p-6"
    >
      <div
        class={
          // Full-screen below sm — a 375px viewport has no room for a card with
          // a margin — and a centered, scrollable panel above it.
          "scroll-y flex w-full flex-col overflow-y-auto border-line bg-surface " +
          "max-sm:h-full max-sm:pb-[env(safe-area-inset-bottom)] " +
          "sm:max-h-full sm:max-w-[560px] sm:rounded-xl sm:border sm:shadow-2xl"
        }
      >
        <header class="flex items-start gap-3 border-b border-line px-4 py-3.5 sm:px-5">
          <div class="min-w-0 flex-1">
            <h2 class="text-[15px] font-semibold tracking-[-0.01em] text-text">Welcome to Flow</h2>
            <p class="mt-0.5 text-[13px] leading-relaxed text-muted">
              Three things worth knowing before you start. You can reopen this from the sidebar.
            </p>
          </div>
          <button
            type="button"
            onClick={dismissOnboarding}
            aria-label="Close"
            class="inline-flex h-[24px] w-[24px] shrink-0 items-center justify-center rounded-lg text-faint transition-colors hover:bg-bg hover:text-text"
          >
            <X class="h-3 w-3" />
          </button>
        </header>

        {/* Ordered by who needs what: everyone needs to know where their work
            is and what "your turn" means; the keyboard is next; connecting an
            agent is last, since many teammates never will. */}
        <Step n={1} title="Your work is on My Work">
          <p class="text-[13px] leading-relaxed text-muted">
            Flow opens on <span class="font-medium text-text">My Work</span>: every task that is yours to
            move right now, across every list.
          </p>
          <p class="text-[13px] leading-relaxed text-muted">
            A task has an owner and a <span class="font-medium text-text">turn</span>. Pass the turn when
            you need something from a teammate, and they pass it back. The owner never changes, and
            "Your turn" always means the next move is yours.
          </p>
        </Step>

        <Step n={2} title="The keyboard is the fast path">
          <ul class="space-y-1 text-[13px] leading-relaxed text-muted">
            {[...SHORTCUTS, ...(canUseQuickAdd(me.value) ? [QUICK_ADD_SHORTCUT] : [])].map(({ keys, does }) => (
              <li key={does}>
                {keys.map((key) => [<Key key={key}>{key}</Key>, " "])}
                <span class="ml-1">{does}</span>
              </li>
            ))}
          </ul>
        </Step>

        <Step n={3} title="Connect an AI agent, if you use one">
          <ConnectAgent />
        </Step>

        <footer class="mt-auto flex items-center justify-end gap-2 border-t border-line px-4 py-3 sm:px-5">
          <Button tone="primary" onClick={dismissOnboarding}>
            Start using Flow
          </Button>
        </footer>
      </div>
    </div>
  );
}
