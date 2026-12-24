import { afterEach, describe, expect, it, vi } from "vitest";
import { OWNER, seedWorkspace } from "./testkit.js";

// ---------------------------------------------------------------------------
// set_due_date: a ticket that arrives before the cutoff is due that day, one
// that arrives later is due the next business day.
// ---------------------------------------------------------------------------

/** Files a task at `now` in a list whose email tickets go to the owner, due by a 10 a.m. New York cutoff. */
function createAt(now: number, tags: string[]) {
  const { ws, space, list, task, rule } = seedWorkspace();
  const { id: listId } = list(space("S").id, "Ongoing");
  rule({
    scope: { kind: "list", listId },
    trigger: { kind: "task_created" },
    conditions: [{ kind: "has_tag", tags: ["email"] }],
    actions: [
      { kind: "set_assignee", userId: OWNER },
      { kind: "set_due_date", cutoffHour: 10, timeZone: "America/New_York", businessDays: true },
    ],
  });
  vi.spyOn(Date, "now").mockReturnValue(now);
  return ws.getTaskDetail(task(listId, "Ticket", { tags }).id).task;
}

afterEach(() => {
  vi.restoreAllMocks();
});

describe("set_due_date automation action", () => {
  it("dates an email ticket from when it arrived, and assigns it in the same turn", () => {
    // Thursday Oct 15: 9:30 a.m. EDT is 13:30 UTC; 2 p.m. EDT is 18:00 UTC.
    const early = createAt(Date.UTC(2026, 9, 15, 13, 30), ["email"]);
    const late = createAt(Date.UTC(2026, 9, 15, 18, 0), ["email"]);
    expect(early).toMatchObject({ assigneeId: OWNER, dueDate: Date.UTC(2026, 9, 15, 16) }); // Thu noon EDT
    expect(late).toMatchObject({ assigneeId: OWNER, dueDate: Date.UTC(2026, 9, 16, 16) }); // Fri noon EDT
  });

  it("rolls a Friday-afternoon ticket to Monday", () => {
    const friday = createAt(Date.UTC(2026, 9, 16, 19, 0), ["email"]); // 3 p.m. EDT
    expect(friday.dueDate).toBe(Date.UTC(2026, 9, 19, 16)); // Mon noon EDT
  });

  it("leaves tasks the rule doesn't match alone", () => {
    const typedByHand = createAt(Date.UTC(2026, 9, 15, 13, 30), []);
    expect(typedByHand).toMatchObject({ assigneeId: null, dueDate: null });
  });
});
