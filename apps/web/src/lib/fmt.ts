// Small display formatters shared by the board and (optionally) the shell.
import type { Priority, User } from "@flow/shared";

export function initials(name: string): string {
  const [first, ...rest] = name.trim().split(/\s+/);
  if (!first) return "?";
  const last = rest.at(-1);
  return (last ? first[0]! + last[0]! : first.slice(0, 2)).toUpperCase();
}

export function firstName(user: Pick<User, "name">): string {
  return user.name.split(" ")[0]!;
}

/** Stable per-user hue so an avatar keeps the same colour everywhere. */
export function avatarHue(user: Pick<User, "id">): number {
  let h = 0;
  for (let i = 0; i < user.id.length; i++) h = (h * 31 + user.id.charCodeAt(i)) % 360;
  return h;
}

/** Machine-only idempotency tags remain searchable but stay out of task chrome. */
export function visibleTags(tags: readonly string[]): string[] {
  return tags.filter((tag) => !tag.startsWith("ext:"));
}

const DAY = 86_400_000;

function startOfDay(ts: number): number {
  return new Date(ts).setHours(0, 0, 0, 0);
}

/** Whole days from today to `ts` — negative in the past, 0 today. */
export function daysUntil(ts: number, now = Date.now()): number {
  return Math.round((startOfDay(ts) - startOfDay(now)) / DAY);
}

const MONTHS = ["Jan", "Feb", "Mar", "Apr", "May", "Jun", "Jul", "Aug", "Sep", "Oct", "Nov", "Dec"];

/** Terse date for a card chip: "Today", "Tue", "12 Mar". */
export function dueLabel(ts: number, now = Date.now()): string {
  const d = daysUntil(ts, now);
  if (d === 0) return "Today";
  if (d === 1) return "Tomorrow";
  if (d === -1) return "Yesterday";
  const date = new Date(ts);
  if (d > 1 && d < 7) return date.toLocaleDateString(undefined, { weekday: "short" });
  const label = `${date.getDate()} ${MONTHS[date.getMonth()]}`;
  return date.getFullYear() === new Date(now).getFullYear()
    ? label
    : `${label} ${String(date.getFullYear()).slice(2)}`;
}

export function isOverdue(ts: number | null, now = Date.now()): boolean {
  return ts !== null && daysUntil(ts, now) < 0;
}

/**
 * Is this task parked right now? The server's hourly sweep is what actually
 * clears an expired snooze, so a card can sit here with a wake time up to an
 * hour in the past; reading the clock rather than waiting for the delta means
 * the board un-hides it the moment it is due, and the sweep's delta just
 * confirms what the UI already showed.
 */
export { isSnoozed } from "@flow/shared/primitives";

/** Card chip copy: "zZ Tomorrow", "zZ 12 Mar". */
export function snoozeLabel(ts: number, now = Date.now()): string {
  return `zZ ${dueLabel(ts, now)}`;
}

/** `dueLabel` mid-sentence: "Tomorrow" is a common noun there, "Fri" and "12 Mar" are not. */
export function dueInSentence(ts: number, now = Date.now()): string {
  const label = dueLabel(ts, now);
  return Math.abs(daysUntil(ts, now)) <= 1 ? label.toLowerCase() : label;
}

/** Panel copy: "Snoozed until tomorrow", "Snoozed until Fri", "Snoozed until 12 Mar". */
export function snoozeUntilLabel(ts: number, now = Date.now()): string {
  return `Snoozed until ${dueInSentence(ts, now)}`;
}

/** Tomorrow / next Monday at 9am local — the two snooze presets. */
export function snoozePreset(kind: "tomorrow" | "week", now = Date.now()): number {
  const d = new Date(now);
  d.setHours(9, 0, 0, 0);
  // Next Monday; a snooze taken on a Monday lands on the following one, never
  // "in a few hours".
  const daysToMonday = ((8 - d.getDay()) % 7) || 7;
  return d.setDate(d.getDate() + (kind === "tomorrow" ? 1 : daysToMonday));
}

export const PRIORITY_LABEL: Record<Priority, string> = {
  urgent: "Urgent",
  high: "High",
  normal: "Normal",
  low: "Low",
};

export const PRIORITY_COLOR: Record<Priority, string> = {
  urgent: "var(--color-danger)",
  high: "var(--color-warn)",
  normal: "var(--color-accent)",
  // Muted but readable as text — line tokens fail contrast when used as labels.
  low: "var(--color-muted)",
};

export const PRIORITY_ORDER: Priority[] = ["urgent", "high", "normal", "low"];
