// Primitives shared by the three settings panels.
// Deliberately small: the settings area is dense, mostly-text, and reuses the
// shell's tokens rather than inventing a second visual language.
import type { Signal } from "@preact/signals";
import type { ComponentChildren } from "preact";
import { useCallback, useEffect, useState } from "preact/hooks";
import { errorMessage } from "../lib/api.js";
import { cn } from "../shell/format.js";
import { Button, Chevron, ErrorNote } from "../shell/ui.js";

export { Button, CopyBlock, CopyButton, ErrorNote, Tag, useSubmit, X } from "../shell/ui.js";

// --- async loading ---------------------------------------------------------

type AsyncResult<T> = {
  status: "loading" | "ok" | "error";
  data: T | null;
  error: string | null;
  reload: () => void;
};

/**
 * One fetch, with a reload handle. Panels use this instead of ad-hoc effects so
 * every API-backed section fails the same way: a quiet inline notice, never a
 * thrown render.
 */
export function useAsync<T>(load: () => Promise<T>, deps: readonly unknown[]) {
  const [status, setStatus] = useState<AsyncResult<T>["status"]>("loading");
  const [data, setData] = useState<T | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [nonce, setNonce] = useState(0);

  useEffect(() => {
    let alive = true;
    setStatus("loading");
    setError(null);
    load().then(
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

/** The body of an API-backed section: loading, the failure with a retry, or
 *  `children` with the data. */
export function AsyncBody<T>({
  result: { status, data, error, reload },
  children,
}: {
  result: AsyncResult<T>;
  children: (data: T) => ComponentChildren;
}) {
  if (status === "loading") return <Loading />;
  if (status === "error") return error && <ErrorNote message={error} onRetry={reload} />;
  return data && <>{children(data)}</>;
}

// --- optimistic rows -------------------------------------------------------

/** Patch one row of a store list now, then settle it on the server's copy. A
 *  failure puts the list back as it was and rethrows. */
export async function saveOptimistically<T extends { id: string }>(
  list: Signal<T[]>,
  id: string,
  patch: Partial<T>,
  save: () => Promise<T>
): Promise<void> {
  const before = list.value;
  list.value = before.map((row) => (row.id === id ? { ...row, ...patch } : row));
  try {
    const saved = await save();
    list.value = list.value.map((row) => (row.id === saved.id ? saved : row));
  } catch (err) {
    list.value = before;
    throw err;
  }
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

export function Empty({ children }: { children: ComponentChildren }) {
  return <p class="px-4 py-6 text-center text-[13px] text-faint">{children}</p>;
}

export function Loading() {
  return <Empty>Loading…</Empty>;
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

/** The chevron button that opens a row's details. */
export function ExpandButton({
  name,
  expanded,
  onToggle,
  class: cls,
}: {
  name: string;
  expanded: boolean;
  onToggle: () => void;
  class?: string;
}) {
  return (
    <button
      type="button"
      onClick={onToggle}
      aria-expanded={expanded}
      aria-label={`${expanded ? "Collapse" : "Expand"} ${name}`}
      class={cn(cls, "shrink-0 rounded p-0.5 text-faint hover:bg-bg hover:text-text")}
    >
      <Chevron open={expanded} class="h-3.5 w-3.5" />
    </button>
  );
}

/** Inline confirm strip. Used for anything that acts on real data. Either
 *  answer closes it. */
export function Confirm({
  message,
  confirmLabel,
  tone = "primary",
  onConfirm,
  onClose,
}: {
  message: string;
  confirmLabel: string;
  tone?: "primary" | "danger";
  onConfirm: () => void;
  onClose: () => void;
}) {
  return (
    <div class="mt-2 flex flex-wrap items-center gap-2 rounded-lg border border-warn/30 bg-warn/[0.07] px-2.5 py-2">
      <p class="min-w-0 flex-1 text-[12px] text-text">{message}</p>
      <Button
        tone={tone}
        size="xs"
        onClick={() => {
          onClose();
          onConfirm();
        }}
      >
        {confirmLabel}
      </Button>
      <Button tone="ghost" size="xs" onClick={onClose}>
        Cancel
      </Button>
    </div>
  );
}
