/**
 * A budget of uses per rolling minute, counted in DO memory. It resets when
 * the DO is evicted, which only ever forgives, and since the workspace is one
 * DO the count is global.
 */
export class RollingMinute {
  private recent: number[] = [];

  constructor(
    private readonly limit: number,
    private readonly now: () => number
  ) {}

  /** Counts one use and returns 0, or the seconds to wait when the budget is spent. */
  take(): number {
    const now = this.now();
    this.recent = this.recent.filter((at) => at > now - 60_000);
    if (this.recent.length >= this.limit) {
      return Math.max(1, Math.ceil((this.recent[0]! + 60_000 - now) / 1000));
    }
    this.recent.push(now);
    return 0;
  }
}
