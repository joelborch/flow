// Shared visual primitives: icons, avatars, menus,
// chips. One accent (#5b5bd6) is used across the whole app; everything else is
// restrained neutrals.
import type { ComponentChildren, RefObject, VNode } from "preact";
import { useEffect, useMemo, useRef, useState } from "preact/hooks";
import type { Priority, User } from "@flow/shared";
import { errorMessage } from "../lib/api.js";
import {
  avatarHue, initials, PRIORITY_COLOR, PRIORITY_LABEL, PRIORITY_ORDER,
} from "../lib/fmt.js";
import { cn } from "./format.js";

// Priority colour/label and the avatar hue come from lib/fmt so a chip in the
// panel and the same chip on a board card are identical.
export { PRIORITY_COLOR, PRIORITY_LABEL, PRIORITY_ORDER as PRIORITIES };

// --- dialogs -----------------------------------------------------------------

const FOCUSABLE_SELECTOR =
  'a[href], button:not([disabled]), input:not([disabled]), textarea:not([disabled]), select:not([disabled]), [tabindex]:not([tabindex="-1"])';

function focusableIn(container: HTMLElement): HTMLElement[] {
  return Array.from(container.querySelectorAll<HTMLElement>(FOCUSABLE_SELECTOR)).filter(
    (el) => el.offsetParent !== null || el === document.activeElement
  );
}

/**
 * Turns a `role="dialog"` container into an actual trap: focus moves in on
 * open, Tab/Shift+Tab cycle within it instead of leaking to the page behind,
 * and the element that had focus before opening gets it back on close. Give
 * the container a `tabIndex={-1}` so it has somewhere to land when it holds
 * nothing focusable of its own.
 *
 * `open` defaults to true for dialogs that mount/unmount rather than
 * toggling a boolean — the effect's cleanup (on unmount) is what restores
 * focus for those. If the container already autofocuses something of its
 * own (an input, say) via an effect declared before this hook runs, this
 * hook sees that element already focused and leaves it alone.
 */
export function useDialogFocus(containerRef: RefObject<HTMLElement | null>, open = true): void {
  useEffect(() => {
    if (!open) return;
    const restoreTo = document.activeElement as HTMLElement | null;
    const opened = containerRef.current;
    if (opened && !opened.contains(restoreTo)) {
      (focusableIn(opened)[0] ?? opened).focus({ preventScroll: true });
    }
    const onKeyDown = (e: KeyboardEvent) => {
      const container = containerRef.current;
      if (e.key !== "Tab" || !container) return;
      const items = focusableIn(container);
      const [first, last] = [items[0], items.at(-1)];
      const edge = e.shiftKey ? first : last;
      const wrapTo = e.shiftKey ? last : first;
      const active = document.activeElement;
      if (wrapTo && active !== edge && container.contains(active)) return;
      e.preventDefault();
      (wrapTo ?? container).focus();
    };
    document.addEventListener("keydown", onKeyDown);
    return () => {
      document.removeEventListener("keydown", onKeyDown);
      if (restoreTo && document.contains(restoreTo)) restoreTo.focus({ preventScroll: true });
    };
  }, [open]);
}

/**
 * Escape closes whatever is on top and nothing else: the key is taken in the
 * capture phase and stopped, so the task panel, menu or drawer underneath never
 * sees it. `onEscape` is captured when `active` turns on.
 */
export function useEscape(onEscape: () => void, active = true): void {
  useEffect(() => {
    if (!active) return;
    const onKey = (e: KeyboardEvent) => {
      if (e.key !== "Escape") return;
      e.preventDefault();
      e.stopPropagation();
      onEscape();
    };
    document.addEventListener("keydown", onKey, true);
    return () => document.removeEventListener("keydown", onKey, true);
  }, [active]);
}

/** A dialog over a scrim. Escape closes it, and so does pressing the scrim
 *  (`onScrim` overrides that half). Pass `panelRef` to pair it with useDialogFocus. */
export function Modal({
  label,
  scrimClass,
  panelClass,
  panelRef,
  onClose,
  onScrim = onClose,
  children,
}: {
  label: string;
  scrimClass: string;
  panelClass: string;
  panelRef?: RefObject<HTMLDivElement | null>;
  onClose: () => void;
  onScrim?: () => void;
  children: ComponentChildren;
}) {
  useEscape(onClose);
  return (
    <div
      class={scrimClass}
      onMouseDown={(e) => {
        if (e.target === e.currentTarget) onScrim();
      }}
    >
      <div
        ref={panelRef}
        tabIndex={panelRef && -1}
        role="dialog"
        aria-modal="true"
        aria-label={label}
        class={panelClass}
      >
        {children}
      </div>
    </div>
  );
}

// --- writes ------------------------------------------------------------------

/**
 * One write at a time. `busy` is up while it runs, a second submit meanwhile is
 * ignored, and a failure reaches `onError` as a sentence to show.
 */
export function useSubmit() {
  const [busy, setBusy] = useState(false);
  async function submit(write: () => Promise<void>, onError: (message: string) => void): Promise<void> {
    if (busy) return;
    setBusy(true);
    try {
      await write();
    } catch (err) {
      onError(errorMessage(err));
    } finally {
      setBusy(false);
    }
  }
  return [busy, submit] as const;
}

// --- icons -----------------------------------------------------------------
// 16px grid, 1.6 stroke, currentColor. Deliberately spare.

type IconProps = { class?: string };

function svg(path: VNode | VNode[]) {
  return function Icon({ class: cls }: IconProps) {
    return (
      <svg
        viewBox="0 0 16 16"
        fill="none"
        stroke="currentColor"
        stroke-width="1.6"
        stroke-linecap="round"
        stroke-linejoin="round"
        aria-hidden="true"
        class={cn("h-4 w-4 shrink-0", cls)}
      >
        {path}
      </svg>
    );
  };
}

export const ChevronRight = svg(<path d="M6 3.5 10.5 8 6 12.5" />);
export const ChevronDown = svg(<path d="M3.5 6 8 10.5 12.5 6" />);
/** Down while the thing it discloses is open, right while it's closed. */
export function Chevron({ open, class: cls }: IconProps & { open: boolean }) {
  return open ? <ChevronDown class={cls} /> : <ChevronRight class={cls} />;
}
export const Check = svg(<path d="M3 8.5 6.25 11.75 13 5" />);
export const X = svg(<path d="M4 4l8 8M12 4l-8 8" />);
export const Plus = svg(<path d="M8 3.5v9M3.5 8h9" />);
export const HelpIcon = svg([
  <circle cx="8" cy="8" r="5.75" />,
  <path d="M6.4 6.4a1.7 1.7 0 1 1 2.5 1.5c-.6.35-.9.75-.9 1.35" />,
  <circle cx="8" cy="11.4" r="0.5" fill="currentColor" />,
]);
export const Dots = svg([
  <circle cx="3.5" cy="8" r="0.6" fill="currentColor" />,
  <circle cx="8" cy="8" r="0.6" fill="currentColor" />,
  <circle cx="12.5" cy="8" r="0.6" fill="currentColor" />,
]);
export const Search = svg([
  <circle cx="7" cy="7" r="3.75" />,
  <path d="M10 10l3 3" />,
]);
export const MailIcon = svg([
  <rect x="2" y="3.5" width="12" height="9" rx="1.5" />,
  <path d="m2.5 4.5 5.5 4.5 5.5-4.5" />,
]);
export const Inbox = svg([
  <path d="M2 8.5h3l1 2h4l1-2h3" />,
  <path d="M3.5 3.5h9l1.5 5v4.5h-12V8.5l1.5-5Z" />,
]);
export const CalendarIcon = svg([
  <rect x="2.5" y="3.5" width="11" height="10" rx="2" />,
  <path d="M2.5 6.5h11M5.5 2v2M10.5 2v2" />,
]);
const FlagIcon = svg(<path d="M4 14V2.5h8l-1.5 3 1.5 3H4" />);
export const TagIcon = svg([
  <path d="M8.5 2.5H13V7l-6 6-4.5-4.5 6-6Z" />,
  <circle cx="10.75" cy="5.25" r=".9" fill="currentColor" stroke="none" />,
]);
export const Paperclip = svg(
  <path d="M11 6 6.5 10.5a2.12 2.12 0 0 0 3 3l4-4a3.5 3.5 0 0 0-5-5l-4.5 4.5a4.5 4.5 0 0 0 6.5 6.5" />
);
export const Upload = svg([
  <path d="M8 11V3.5" />,
  <path d="M5 6.5 8 3.5l3 3" />,
  <path d="M3 11v1.5h10V11" />,
]);
export const Archive = svg([
  <rect x="2.5" y="3" width="11" height="3" rx="1" />,
  <path d="M3.5 6v6.5a1 1 0 0 0 1 1h7a1 1 0 0 0 1-1V6M6.5 9h3" />,
]);
export const Bars = svg(<path d="M2.5 4.5h11M2.5 8h11M2.5 11.5h11" />);
/** Short text lines — "there are words here": subtask notes and the like. */
export const NoteLines = svg(<path d="M3 5h10M3 8h10M3 11h5.5" />);
export const ListIcon = svg([
  <path d="M3 4.5h10M3 8h10M3 11.5h6" />,
]);
export const SpaceIcon = svg([
  <path d="M8 2 14 5.25 8 8.5 2 5.25 8 2Z" />,
  <path d="M2.5 8.5 8 11.5l5.5-3M2.5 11.5 8 14.5l5.5-3" />,
]);
export const Moon = svg(<path d="M13 9.6A5.6 5.6 0 0 1 6.4 3a5.6 5.6 0 1 0 6.6 6.6Z" />);
export const Sun = svg([
  <circle cx="8" cy="8" r="2.8" />,
  <path d="M8 1.5v1.4M8 13.1v1.4M1.5 8h1.4M13.1 8h1.4M3.4 3.4l1 1M11.6 11.6l1 1M12.6 3.4l-1 1M4.4 11.6l-1 1" />,
]);
export const PersonIcon = svg([
  <circle cx="8" cy="5.2" r="2.6" fill="none" />,
  <path d="M2.9 13.4a5.3 5.3 0 0 1 10.2 0" />,
]);
export const GearSmall = svg([
  <circle cx="8" cy="8" r="2.1" />,
  <path d="M8 1.8v1.6M8 12.6v1.6M2.2 8h1.6M12.2 8h1.6M3.9 3.9l1.1 1.1M11 11l1.1 1.1M12.1 3.9 11 5M5 11l-1.1 1.1" />,
]);
export const LockIcon = svg([
  <rect x="3.5" y="7.5" width="9" height="6" rx="1.3" />,
  <path d="M5.5 7.5V5.3a2.5 2.5 0 0 1 5 0V7.5" />,
]);
export const ExternalLink = svg([
  <path d="M9.5 2.5h4v4M13.5 2.5l-6 6" />,
  <path d="M11.5 9.5v3a1 1 0 0 1-1 1h-7a1 1 0 0 1-1-1v-7a1 1 0 0 1 1-1h3" />,
]);

/**
 * Opens a task title's link in a new tab from inside a row or card whose own
 * click opens the task. A span rather than an anchor because My Work rows are
 * <button>s, which can't legally hold a link; it swallows the click so the task
 * doesn't open too, and data-no-drag keeps a press on it from starting a card
 * drag. The task panel shows a real, focusable link for keyboard users.
 */
export function TitleLinkIcon({ url, class: cls }: { url: string; class?: string }) {
  return (
    <span
      aria-hidden="true"
      title={`Open ${url}`}
      data-no-drag
      onClick={(e) => {
        e.stopPropagation();
        window.open(url, "_blank", "noopener,noreferrer");
      }}
      class={cn("shrink-0 cursor-pointer rounded p-0.5 text-faint transition-colors hover:text-accent", cls)}
    >
      <ExternalLink class="h-3.5 w-3.5" />
    </span>
  );
}

// --- avatar ----------------------------------------------------------------

const AVATAR_SIZE = {
  xs: "h-4 w-4 text-[8px]",
  card: "h-[18px] w-[18px] shrink-0 text-[9px] tracking-wide",
  sm: "h-5 w-5 text-[9px]",
  md: "h-6 w-6 text-[10px]",
};

export function Avatar({
  user,
  size = "md",
  title,
}: {
  user: User | null | undefined;
  size?: keyof typeof AVATAR_SIZE;
  title?: string;
}) {
  const dims = AVATAR_SIZE[size];

  if (!user) {
    return (
      <span
        title={title ?? "Unassigned"}
        class={cn(
          "inline-flex items-center justify-center rounded-full border border-dashed border-line-strong text-faint",
          dims
        )}
      >
        <svg viewBox="0 0 16 16" class="h-2.5 w-2.5" fill="currentColor" aria-hidden="true">
          <circle cx="8" cy="6" r="2.4" />
          <path d="M3.2 14c.4-2.6 2.4-4 4.8-4s4.4 1.4 4.8 4Z" />
        </svg>
      </span>
    );
  }

  return (
    <span
      title={title ?? user.name}
      style={{ backgroundColor: `hsl(${avatarHue(user)} 45% 36%)` }}
      class={cn(
        "inline-flex select-none items-center justify-center rounded-full font-semibold uppercase tracking-tight text-white",
        user.deactivated && "opacity-45 saturate-50",
        dims
      )}
    >
      {initials(user.name)}
    </span>
  );
}

// --- priority --------------------------------------------------------------

export function PriorityFlag({ priority, class: cls }: { priority: Priority; class?: string }) {
  return (
    <span style={{ color: PRIORITY_COLOR[priority] }} class={cn("inline-flex", cls)}>
      <FlagIcon class="h-3.5 w-3.5" />
    </span>
  );
}

// --- status dot ------------------------------------------------------------

export function StatusDot({ color, class: cls }: { color: string; class?: string }) {
  return (
    <span
      style={{ borderColor: color, backgroundColor: `${color}26` }}
      class={cn("inline-block h-2.5 w-2.5 shrink-0 rounded-full border-[1.5px]", cls)}
    />
  );
}

// --- menu (popover) -------------------------------------------------------

export function Menu({
  trigger,
  children,
  width = "w-60",
  align = "left",
  label,
}: {
  trigger: (state: { open: boolean }) => ComponentChildren;
  children: (close: () => void) => ComponentChildren;
  width?: string;
  align?: "left" | "right";
  label?: string;
}) {
  const [open, setOpen] = useState(false);
  const ref = useRef<HTMLDivElement>(null);

  useEffect(() => {
    if (!open) return;
    const onDown = (e: MouseEvent) => {
      if (ref.current && !ref.current.contains(e.target as Node)) setOpen(false);
    };
    document.addEventListener("mousedown", onDown, true);
    return () => document.removeEventListener("mousedown", onDown, true);
  }, [open]);
  useEscape(() => setOpen(false), open);

  return (
    <div class="relative" ref={ref}>
      <button
        type="button"
        aria-haspopup="menu"
        aria-expanded={open}
        aria-label={label}
        onClick={() => setOpen((v) => !v)}
        class="block max-w-full rounded-md text-left outline-none focus-visible:ring-2 focus-visible:ring-accent/40"
      >
        {trigger({ open })}
      </button>
      {open && (
        <div
          role="menu"
          class={cn(
            "absolute z-40 mt-1.5 origin-top overflow-hidden rounded-xl border border-line bg-surface p-1 shadow-xl shadow-black/[0.08]",
            "animate-[flow-pop_120ms_ease-out]",
            width,
            align === "right" ? "right-0" : "left-0"
          )}
        >
          {children(() => setOpen(false))}
        </div>
      )}
    </div>
  );
}

export function MenuItem({
  children,
  onClick,
  selected,
  danger,
}: {
  children: ComponentChildren;
  onClick: () => void;
  selected?: boolean;
  danger?: boolean;
}) {
  return (
    <button
      type="button"
      role="menuitem"
      onClick={onClick}
      class={cn(
        "flex w-full items-center gap-2 rounded-lg px-2 py-1.5 text-left text-[13px] outline-none",
        danger ? "text-danger hover:bg-danger-soft" : "text-text hover:bg-bg",
        selected && !danger && "font-medium text-text"
      )}
    >
      <span class="min-w-0 flex-1 truncate">{children}</span>
      {selected && <Check class="h-3.5 w-3.5 text-accent" />}
    </button>
  );
}

export function UserSearchMenu({
  label,
  align = "left",
  trigger,
  users,
  selectedId,
  selectedLabel = "assigned",
  placeholder = "Assign to…",
  unassignedLabel,
  listClass = "max-h-64 pt-1",
  onSelect,
  footer,
}: {
  label: string;
  align?: "left" | "right";
  trigger: (state: { open: boolean }) => ComponentChildren;
  users: readonly User[];
  selectedId: string | null;
  selectedLabel?: string;
  placeholder?: string;
  unassignedLabel?: string;
  listClass?: string;
  onSelect: (userId: string | null) => void;
  footer?: (close: () => void) => ComponentChildren;
}) {
  const [q, setQ] = useState("");
  const matches = useMemo(() => {
    const needle = q.trim().toLowerCase();
    return users
      .filter((u) => !u.deactivated || u.id === selectedId)
      .filter((u) => u.name.toLowerCase().includes(needle) || u.email.toLowerCase().includes(needle))
      .slice(0, 50);
  }, [q, users, selectedId]);

  return (
    <Menu label={label} width="w-64" align={align} trigger={trigger}>
      {(close) => (
        <div>
          <div class="flex items-center gap-1.5 border-b border-line px-2 pb-1.5 text-faint">
            <Search class="h-3.5 w-3.5" />
            <input
              autofocus
              value={q}
              placeholder={placeholder}
              onInput={(e) => setQ((e.currentTarget as HTMLInputElement).value)}
              class="w-full bg-transparent py-1 text-[16px] text-text placeholder:text-faint focus:outline-none sm:text-[13px]"
            />
          </div>
          <div class={cn("scroll-y overflow-y-auto", listClass)}>
            {unassignedLabel && (
              <MenuItem
                selected={selectedId === null}
                onClick={() => {
                  close();
                  onSelect(null);
                }}
              >
                <span class="text-muted">{unassignedLabel}</span>
              </MenuItem>
            )}
            {matches.map((u) => (
              <button
                key={u.id}
                type="button"
                role="menuitem"
                onClick={() => {
                  close();
                  onSelect(u.id);
                }}
                class="flex w-full items-center gap-2 rounded-lg px-2 py-2 text-left text-[13px] text-text hover:bg-bg sm:py-1.5"
              >
                <Avatar user={u} size="sm" />
                <span class="min-w-0 flex-1 truncate">{u.name}</span>
                {u.id === selectedId && <span class="text-[11px] text-faint">{selectedLabel}</span>}
              </button>
            ))}
            {matches.length === 0 && <p class="px-2 py-2 text-[13px] text-faint">No one matches “{q}”.</p>}
          </div>
          {footer?.(close)}
        </div>
      )}
    </Menu>
  );
}

// --- misc ------------------------------------------------------------------

export function SectionLabel({ children, right }: { children: ComponentChildren; right?: ComponentChildren }) {
  return (
    <div class="mb-2.5 flex items-center justify-between">
      <h3 class="text-[11px] font-semibold uppercase tracking-[0.07em] text-faint">{children}</h3>
      {right}
    </div>
  );
}

/**
 * The one pill. Every small label in the app (tags, states, turn, overdue,
 * roles) is this shape in one of these tones, so they read as the same family
 * on every screen. `PILL_SM` is the dense variant for board cards and rows.
 */
export const PILL = "inline-flex max-w-full items-center gap-1 rounded-md px-1.5 py-0.5 text-[12px] font-medium";
export const PILL_SM = "inline-flex max-w-full shrink-0 items-center gap-1 rounded px-1.5 py-px text-[11px] font-medium";
export type PillTone = "neutral" | "accent" | "ok" | "warn" | "danger" | "outline";
export const PILL_TONE: Record<PillTone, string> = {
  neutral: "bg-bg text-muted",
  accent: "bg-accent-soft text-accent",
  ok: "bg-ok/12 text-ok",
  warn: "bg-warn/15 text-warn",
  danger: "bg-danger-soft text-danger",
  outline: "bg-surface text-muted ring-1 ring-inset ring-line",
};

/** A pill holding one truncating label; `after` sits beside it, never clipped. */
export function Tag({
  children,
  tone = "neutral",
  title,
  after,
}: {
  children: ComponentChildren;
  tone?: PillTone;
  title?: string;
  after?: ComponentChildren;
}) {
  return (
    <span title={title} class={cn(PILL, PILL_TONE[tone])}>
      <span class="truncate">{children}</span>
      {after}
    </span>
  );
}

export function Chip({
  children,
  onRemove,
  tone = "neutral",
  title,
}: {
  children: ComponentChildren;
  onRemove?: () => void;
  tone?: "neutral" | "accent" | "warn";
  title?: string;
}) {
  return (
    <Tag
      title={title}
      tone={tone === "warn" ? "danger" : tone}
      after={
        onRemove && (
          <button
            type="button"
            onClick={onRemove}
            aria-label="Remove"
            class="-mr-0.5 rounded p-0.5 opacity-55 transition-opacity hover:opacity-100"
          >
            <X class="h-2.5 w-2.5" />
          </button>
        )
      }
    >
      {children}
    </Tag>
  );
}

// --- button ------------------------------------------------------------------

const BUTTON_SIZE = {
  xs: "h-[24px] px-2 text-[12px]",
  sm: "h-[28px] px-2.5 text-[13px]",
};
const BUTTON_TONE = {
  primary: "border-accent bg-accent text-white hover:bg-accent/90",
  danger: "border-danger/40 bg-danger-soft text-danger hover:border-danger/70",
  default: "border-line bg-surface text-text hover:border-line-strong hover:bg-raised",
  ghost: "border-transparent bg-transparent text-muted hover:bg-bg hover:text-text",
};

export function Button({
  children,
  onClick,
  tone = "default",
  size = "sm",
  disabled,
  type = "button",
  ariaLabel,
}: {
  children: ComponentChildren;
  onClick?: () => void;
  tone?: keyof typeof BUTTON_TONE;
  size?: keyof typeof BUTTON_SIZE;
  disabled?: boolean;
  type?: "button" | "submit";
  /** For a short label repeated down a list ("Edit", "Copy"), so each one still
   *  names the row it acts on. */
  ariaLabel?: string;
}) {
  return (
    <button
      type={type}
      onClick={onClick}
      disabled={disabled}
      aria-label={ariaLabel}
      class={cn(
        "inline-flex shrink-0 items-center gap-1.5 rounded-lg border font-medium transition-colors disabled:cursor-not-allowed disabled:opacity-50",
        BUTTON_SIZE[size],
        BUTTON_TONE[tone]
      )}
    >
      {children}
    </button>
  );
}

// --- notices & copyable blocks ---------------------------------------------

/** The one failure surface. Never a crash: the API being unreachable is normal
 *  in `vite dev`, and the signal-backed parts of the page must stay usable. */
export function ErrorNote({ message, onRetry }: { message: string; onRetry?: () => void }) {
  return (
    <div class="m-3 flex items-start gap-3 rounded-lg border border-danger/30 bg-danger-soft px-3 py-2">
      <p class="min-w-0 flex-1 text-[13px] leading-relaxed text-danger">{message}</p>
      {onRetry && (
        <button
          type="button"
          onClick={onRetry}
          class="shrink-0 rounded-md px-1.5 py-0.5 text-[12px] font-medium text-danger underline-offset-2 hover:underline"
        >
          Retry
        </button>
      )}
    </div>
  );
}

export function CopyButton({ value, ariaLabel }: { value: string; ariaLabel?: string }) {
  const [copied, setCopied] = useState(false);
  const showCopied = () => {
    setCopied(true);
    setTimeout(() => setCopied(false), 1600);
  };
  const copy = () => {
    if (navigator.clipboard?.writeText) {
      navigator.clipboard.writeText(value).then(showCopied, () => setCopied(false));
      return;
    }
    // Older/insecure-context fallback so the value is never simply unobtainable.
    const el = document.createElement("textarea");
    el.value = value;
    el.style.position = "fixed";
    el.style.opacity = "0";
    document.body.append(el);
    el.select();
    try {
      document.execCommand("copy");
      showCopied();
    } finally {
      el.remove();
    }
  };
  return (
    <Button size="xs" ariaLabel={ariaLabel} onClick={copy}>
      {copied ? (
        <>
          <Check class="h-3 w-3 text-ok" /> Copied
        </>
      ) : (
        "Copy"
      )}
    </Button>
  );
}

/** Monospace block with a copy button. `warning` is for values shown once. */
export function CopyBlock({
  value,
  label,
  warning,
}: {
  value: string;
  label: string;
  warning?: string;
}) {
  return (
    <div class="rounded-lg border border-line bg-raised">
      <div class="flex items-center gap-2 border-b border-line px-2.5 py-1.5">
        <span class="min-w-0 flex-1 truncate text-[11px] font-semibold uppercase tracking-[0.07em] text-faint">
          {label}
        </span>
        <CopyButton value={value} />
      </div>
      <pre class="scroll-y max-h-40 overflow-x-auto px-2.5 py-2 font-mono text-[12px] leading-relaxed text-text">
        {value}
      </pre>
      {warning && (
        <p class="border-t border-line px-2.5 py-1.5 text-[12px] font-medium text-warn">{warning}</p>
      )}
    </div>
  );
}

/** Global keyframes. Rendered once by the Shell; styles.css is not ours. */
export const KEYFRAMES = `
@keyframes flow-pop { from { opacity: 0; transform: translateY(-2px) scale(.985) } to { opacity: 1; transform: none } }
@keyframes flow-slide-in { from { transform: translateX(16px); opacity: .4 } to { transform: none; opacity: 1 } }
@keyframes flow-fade-in { from { opacity: 0 } to { opacity: 1 } }
`;
