import type { CalendarRecurrence } from "@flow/shared";

type LocalParts = Record<"year" | "month" | "day" | "hour" | "minute" | "second", number>;

const formatters = new Map<string, Intl.DateTimeFormat>();

function formatter(timeZone: string): Intl.DateTimeFormat {
  const existing = formatters.get(timeZone);
  if (existing) return existing;
  const created = new Intl.DateTimeFormat("en-US", {
    timeZone,
    year: "numeric",
    month: "2-digit",
    day: "2-digit",
    hour: "2-digit",
    minute: "2-digit",
    second: "2-digit",
    hourCycle: "h23",
  });
  formatters.set(timeZone, created);
  return created;
}

/** Throws a RangeError for an unknown zone, so a malformed rule fails its action visibly. */
function localParts(epochMs: number, timeZone: string): LocalParts {
  const parts = formatter(timeZone).formatToParts(new Date(epochMs));
  return Object.fromEntries(parts.map((part) => [part.type, Number(part.value)])) as LocalParts;
}

function localAsUtc(parts: LocalParts): number {
  return Date.UTC(
    parts.year,
    parts.month - 1,
    parts.day,
    parts.hour,
    parts.minute,
    parts.second
  );
}

/** Convert a wall-clock time in an IANA zone to epoch ms without a date library. */
function epochForLocal(parts: LocalParts, timeZone: string): number {
  const target = localAsUtc(parts);
  let guess = target;
  // Two passes cover offset changes around DST boundaries. Recurring task times
  // are ordinary daytime values, so ambiguous/non-existent wall times do not apply.
  for (let pass = 0; pass < 3; pass += 1) {
    const observed = localAsUtc(localParts(guess, timeZone));
    const corrected = guess + (target - observed);
    if (corrected === guess) return guess;
    guess = corrected;
  }
  return guess;
}

function daysInMonth(year: number, month: number): number {
  return new Date(Date.UTC(year, month, 0)).getUTCDate();
}

function addDays(parts: LocalParts, days: number): LocalParts {
  const value = new Date(localAsUtc({ ...parts, day: parts.day + days }));
  return {
    ...parts,
    year: value.getUTCFullYear(),
    month: value.getUTCMonth() + 1,
    day: value.getUTCDate(),
  };
}

/** The date itself, or the Monday after when it falls on a weekend. */
function skipWeekend(parts: LocalParts): LocalParts {
  const weekday = new Date(localAsUtc(parts)).getUTCDay();
  if (weekday === 6) return addDays(parts, 2);
  return weekday === 0 ? addDays(parts, 1) : parts;
}

function addMonths(parts: LocalParts, months: number): LocalParts {
  const index = parts.year * 12 + parts.month - 1 + months;
  const year = Math.floor(index / 12);
  const month = (index % 12) + 1;
  return { ...parts, year, month, day: Math.min(parts.day, daysInMonth(year, month)) };
}

function nextOccurrence(current: LocalParts, recurrence: CalendarRecurrence): LocalParts {
  switch (recurrence.kind) {
    case "weekdays":
      return skipWeekend(addDays(current, 1));
    case "weekly":
      return addDays(current, 7 * recurrence.interval);
    case "monthly":
      return addMonths(current, recurrence.interval);
    case "yearly":
      return addMonths(current, 12 * recurrence.interval);
  }
}

export function nextRecurringDue(
  currentDueMs: number,
  recurrence: CalendarRecurrence,
  timeZone: string
): number {
  return epochForLocal(nextOccurrence(localParts(currentDueMs, timeZone), recurrence), timeZone);
}

/**
 * The due date a set_due_date action stamps when it fires at `nowMs`: the same
 * local day before `cutoffHour`, the next day from `cutoffHour` on, and with
 * `businessDays` a Saturday or Sunday result rolls forward to Monday (so a
 * weekend arrival is due Monday whatever the hour). Returned as local noon,
 * the value the web date picker stores, so the day reads the same in any
 * nearby timezone.
 */
export function dueDateWithCutoff(
  nowMs: number,
  cutoffHour: number,
  timeZone: string,
  businessDays: boolean
): number {
  const now = localParts(nowMs, timeZone);
  let due: LocalParts = { ...now, hour: 12, minute: 0, second: 0 };
  if (now.hour >= cutoffHour) due = addDays(due, 1);
  if (businessDays) due = skipWeekend(due);
  return epochForLocal(due, timeZone);
}
