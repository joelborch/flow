import type { Status } from "./entities.js";

/** Narrow unknown values to plain non-array objects. */
export function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

/** Canonical unknown-error formatting without losing Error messages. */
export function errorMessage(err: unknown): string {
  return err instanceof Error ? err.message : String(err);
}

/**
 * True when a task's snooze is actively in the future.
 * `snoozedUntil === now` counts as expired to match the server wake sweep.
 */
export function isSnoozed(snoozedUntil: number | null, now = Date.now()): boolean {
  return snoozedUntil !== null && snoozedUntil > now;
}

/** Resolve a list's default open status by position order, falling back to the first status. */
export function findOpenStatus(statuses: readonly Status[]): Status | undefined {
  if (statuses.length === 0) return undefined;
  const sorted = [...statuses].sort((a, b) => a.position - b.position);
  return sorted.find((s) => s.type === "open") ?? sorted[0];
}
