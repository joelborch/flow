// Primitives shared by the three settings panels.
// Deliberately small: the settings area is dense, mostly-text, and reuses the
// shell's tokens rather than inventing a second visual language.
import type { ComponentChildren } from "preact";
import { useCallback, useEffect, useRef, useState } from "preact/hooks";
import { errorMessage } from "../lib/api.js";
import { cn } from "../shell/format.js";
import {
  Button, Check, ChevronDown, ChevronRight, CopyBlock, ErrorNote, PILL, PILL_TONE, useCopy, X,
} from "../shell/ui.js";

export { Button, Check, ChevronDown, ChevronRight, CopyBlock, ErrorNote, errorMessage, useCopy, X };

// --- async loading ---------------------------------------------------------

export type AsyncStatus = "loading" | "ok" | "error";

/**
 * One fetch, with a reload handle. Panels use this instead of ad-hoc effects so
 * every API-backed section fails the same way: a quiet inline notice, never a
 * thrown render.
 */
export function useAsync<T>(load: () => Promise<T>, deps: readonly unknown[]) {
  const [status, setStatus] = useState<AsyncStatus>("loading");
  const [data, setData] = useState<T | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [nonce, setNonce] = useState(0);
  const loadRef = useRef(load);
  loadRef.current = load;

  useEffect(() => {
    let alive = true;
    setStatus("loading");
    setError(null);
    loadRef.current().then(
      (value) => {
        if (!alive) return;
        setData(value);
        setStatus("ok");
      },
      (err: unknown) => {
        if (!alive) return;
        setError(errorMessage(err));
        setStatus("error");
      }
    );
    return () => {
      alive = false;
    };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [...deps, nonce]);

  const reload = useCallback(() => setNonce((n) => n + 1), []);
  return { status, data, error, reload, setData } as const;
}

// --- layout ----------------------------------------------------------------

export function Panel({
  title,
  description,
  right,
  children,
}: {
  title: string;
  description?: string;
  right?: ComponentChildren;
  children: ComponentChildren;
}) {
  return (
    <section class="rounded-xl border border-line bg-surface">
      <header class="flex items-start gap-3 border-b border-line px-4 py-3">
        <div class="min-w-0 flex-1">
          <h2 class="text-[13px] font-semibold tracking-[-0.01em] text-text">{title}</h2>
          {description && <p class="mt-0.5 text-[12px] leading-relaxed text-muted">{description}</p>}
        </div>
        {right && <div class="shrink-0">{right}</div>}
      </header>
      {children}
    </section>
  );
}

export function Row({ children, class: cls }: { children: ComponentChildren; class?: string }) {
  return <div class={cn("border-b border-line px-4 py-2.5 last:border-b-0", cls)}>{children}</div>;
}

export function Empty({ children }: { children: ComponentChildren }) {
  return <p class="px-4 py-6 text-center text-[13px] text-faint">{children}</p>;
}

export function Loading({ children = "Loading…" }: { children?: ComponentChildren }) {
  return <p class="px-4 py-6 text-center text-[13px] text-faint">{children}</p>;
}

// --- controls --------------------------------------------------------------

export function TextInput({
  value,
  onInput,
  placeholder,
  ariaLabel,
  mono,
  onEnter,
}: {
  value: string;
  onInput: (v: string) => void;
  placeholder?: string;
  ariaLabel: string;
  mono?: boolean;
  onEnter?: () => void;
}) {
  return (
    <input
      type="text"
      value={value}
      aria-label={ariaLabel}
      placeholder={placeholder}
      onInput={(e) => onInput((e.currentTarget as HTMLInputElement).value)}
      onKeyDown={(e) => {
        if (e.key === "Enter" && onEnter) {
          e.preventDefault();
          onEnter();
        }
      }}
      class={cn(
        "h-[28px] min-w-0 rounded-lg border border-line bg-surface px-2.5 text-[13px] text-text transition-colors placeholder:text-faint hover:border-line-strong focus:border-accent/50 focus:outline-none focus:ring-2 focus:ring-accent/10",
        mono && "font-mono"
      )}
    />
  );
}

/** Enabled/disabled switch. Purely presentational — the confirm step lives in
 *  the caller, because only it knows what the flip is about to do. */
export function Switch({
  checked,
  onChange,
  label,
  busy,
}: {
  checked: boolean;
  onChange: (next: boolean) => void;
  label: string;
  busy?: boolean;
}) {
  return (
    <button
      type="button"
      role="switch"
      aria-checked={checked}
      aria-label={label}
      disabled={busy}
      onClick={() => onChange(!checked)}
      class={cn(
        "relative h-[18px] w-[30px] shrink-0 rounded-full border transition-colors disabled:opacity-50",
        checked ? "border-accent bg-accent" : "border-line-strong bg-raised"
      )}
    >
      <span
        class={cn(
          "absolute top-[2px] h-[12px] w-[12px] rounded-full bg-surface shadow-sm transition-transform",
          checked ? "translate-x-[14px]" : "translate-x-[2px]"
        )}
      />
    </button>
  );
}

/** Inline confirm strip. Used for anything that acts on real data. */
export function Confirm({
  message,
  confirmLabel,
  tone = "primary",
  onConfirm,
  onCancel,
}: {
  message: string;
  confirmLabel: string;
  tone?: "primary" | "danger";
  onConfirm: () => void;
  onCancel: () => void;
}) {
  return (
    <div class="mt-2 flex flex-wrap items-center gap-2 rounded-lg border border-warn/30 bg-warn/[0.07] px-2.5 py-2">
      <p class="min-w-0 flex-1 text-[12px] text-text">{message}</p>
      <Button tone={tone} size="xs" onClick={onConfirm}>
        {confirmLabel}
      </Button>
      <Button tone="ghost" size="xs" onClick={onCancel}>
        Cancel
      </Button>
    </div>
  );
}

// --- chips -----------------------------------------------------------------

export function Tag({
  children,
  tone = "neutral",
  title,
}: {
  children: ComponentChildren;
  tone?: "neutral" | "accent" | "ok" | "warn" | "danger";
  title?: string;
}) {
  return (
    <span
      title={title}
      class={cn(PILL, PILL_TONE[tone])}
    >
      <span class="truncate">{children}</span>
    </span>
  );
}
