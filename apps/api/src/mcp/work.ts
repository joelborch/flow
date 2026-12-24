/**
 * Due-date bucketing for `flow_list_my_work`.
 *
 * Pure and UTC-based on purpose. An agent asking "what is on my plate" wants
 * day granularity, not millisecond granularity: a task due at 09:00 today is
 * still *today's* work at 17:00, not overdue. Comparing whole UTC days gives
 * that, and it makes the function deterministic to test — the alternative,
 * per-user local time, would need a timezone the workspace does not store.
 */

/**
 * The buckets, in the order an agent should read them, with the human labels
 * the tool result carries as its legend.
 */
export const DUE_BUCKET_LABELS = {
  overdue: "overdue",
  today: "due today",
  thisWeek: "due in the next 7 days",
  later: "due more than 7 days out",
  noDate: "no due date",
};
type DueBucket = keyof typeof DUE_BUCKET_LABELS;
export const DUE_BUCKETS = Object.keys(DUE_BUCKET_LABELS) as DueBucket[];

const DAY_MS = 86_400_000;

/** Whole UTC days since the epoch. */
function utcDay(ts: number): number {
  return Math.floor(ts / DAY_MS);
}

export function dueBucket(dueDate: number | null | undefined, now: number): DueBucket {
  if (dueDate === null || dueDate === undefined) return "noDate";
  const days = utcDay(dueDate) - utcDay(now);
  if (days < 0) return "overdue";
  if (days === 0) return "today";
  if (days <= 7) return "thisWeek";
  return "later";
}

/** One value per bucket, in reading order. */
export function eachDueBucket<V>(value: (bucket: DueBucket) => V): Record<DueBucket, V> {
  return Object.fromEntries(DUE_BUCKETS.map((bucket) => [bucket, value(bucket)])) as Record<
    DueBucket,
    V
  >;
}

/**
 * Group rows into the five buckets, preserving input order inside each and
 * always returning all five keys — an agent should be able to read
 * `buckets.overdue.length` without a presence check.
 */
export function groupByDueBucket<T extends { dueDate?: number | null }>(
  rows: readonly T[],
  now: number
): Record<DueBucket, T[]> {
  // Within a bucket, soonest first; undated rows keep their search order.
  const sorted = [...rows].sort((a, b) => (a.dueDate ?? 0) - (b.dueDate ?? 0));
  return eachDueBucket((bucket) => sorted.filter((row) => dueBucket(row.dueDate, now) === bucket));
}
