import { describe, expect, it } from "vitest";
import { DUE_BUCKETS, dueBucket, groupByDueBucket } from "./work.js";
import { buildNameIndex, type WorkspaceMap } from "./context.js";
import { distinctTags, taskView } from "./views.js";

const DAY = 86_400_000;
/** Fixed instant: 2026-03-10T12:00:00.000Z, mid-day so both edges are testable. */
const NOW = Date.UTC(2026, 2, 10, 12, 0, 0);
const utcNoon = (day: number) => Date.UTC(2026, 2, day, 12, 0, 0);

describe("dueBucket", () => {
  // By whole UTC day, not by instant: 09:00 today is still today's work at
  // 12:00, and 23:59 today is not "later".
  it.each([
    ["today", "09:00 today", Date.UTC(2026, 2, 10, 9, 0, 0)],
    ["today", "the last second of today", Date.UTC(2026, 2, 10, 23, 59, 59)],
    ["today", "the first second of today", Date.UTC(2026, 2, 10, 0, 0, 0)],
    ["overdue", "the last second of yesterday", Date.UTC(2026, 2, 9, 23, 59, 59)],
    ["overdue", "a month ago", NOW - 30 * DAY],
    ["overdue", "the epoch", 0],
    ["thisWeek", "tomorrow", utcNoon(11)],
    ["thisWeek", "day seven", utcNoon(17)],
    ["later", "day eight", utcNoon(18)],
    ["later", "a month out", utcNoon(40)],
    ["noDate", "null", null],
    ["noDate", "undefined", undefined],
  ])("%s: %s", (bucket, _what, dueDate) => {
    expect(dueBucket(dueDate, NOW)).toBe(bucket);
  });
});

describe("groupByDueBucket", () => {
  const rows = [
    { id: "later", dueDate: utcNoon(25) },
    { id: "overdue-old", dueDate: utcNoon(1) },
    { id: "none", dueDate: null },
    { id: "today", dueDate: utcNoon(10) },
    { id: "week-late", dueDate: utcNoon(17) },
    { id: "overdue-recent", dueDate: utcNoon(9) },
    { id: "week-early", dueDate: utcNoon(11) },
    { id: "none-2", dueDate: null },
  ];

  it("always returns all five buckets", () => {
    expect(Object.entries(groupByDueBucket([], NOW))).toEqual(DUE_BUCKETS.map((bucket) => [bucket, []]));
  });

  it("places every row in exactly one bucket, soonest first, with undated rows in search order", () => {
    const grouped = groupByDueBucket(rows, NOW);
    const ids = Object.fromEntries(DUE_BUCKETS.map((bucket) => [bucket, grouped[bucket].map((r) => r.id)]));
    expect(ids).toEqual({
      overdue: ["overdue-old", "overdue-recent"],
      today: ["today"],
      thisWeek: ["week-early", "week-late"],
      later: ["later"],
      noDate: ["none", "none-2"],
    });
  });
});

// ---------------------------------------------------------------------------
// Name resolution + result shaping
// ---------------------------------------------------------------------------

const map: WorkspaceMap = {
  seq: 12,
  spaces: [
    {
      id: "sp_eng",
      name: "Engineering",
      color: null,
      position: 1,
      archived: false,
      createdAt: 0,
      lists: [
        {
          id: "ls_bugs",
          name: "Bugs",
          archived: false,
          openTasks: 3,
          statuses: [
            { id: "st_todo", name: "Triage", color: "#888", type: "open", position: 1 },
            { id: "st_done", name: "Shipped", color: "#0a0", type: "closed", position: 2 },
          ],
        },
      ],
    },
  ],
  users: [
    {
      id: "us_alice",
      email: "alice@example.com",
      name: "Alice",
      role: "owner",
      deactivated: false,
      createdAt: 0,
    },
  ],
} as WorkspaceMap;

describe("buildNameIndex", () => {
  const names = buildNameIndex(map);

  it("resolves statuses, lists, spaces and users to names", () => {
    expect(names.statusName("st_todo")).toBe("Triage");
    expect(names.listName("ls_bugs")).toBe("Bugs");
    expect(names.spaceNameForList("ls_bugs")).toBe("Engineering");
    expect(names.userName("us_alice")).toBe("Alice");
    expect(names.statusName("st_done")).toBe("Shipped");
  });

  it("degrades to the raw id rather than to null, so results stay actionable", () => {
    expect(names.statusName("st_missing")).toBe("st_missing");
    expect(names.listName("ls_missing")).toBe("ls_missing");
    expect(names.userName("us_missing")).toBe("us_missing");
    expect(names.userName(null)).toBeNull();
  });
});

describe("taskView", () => {
  it("replaces ids with names and keeps the ids the write tools need", () => {
    const view = taskView(
      {
        id: "tk_1",
        listId: "ls_bugs",
        title: "Checkout fails",
        statusId: "st_todo",
        assigneeId: "us_alice",
        waitingOn: null,
        priority: "urgent",
        dueDate: NOW,
        tags: ["bug"],
        position: 1,
        updatedAt: NOW,
      },
      buildNameIndex(map)
    );
    expect(view).toMatchObject({
      status: "Triage",
      list: "Bugs",
      space: "Engineering",
      assignee: "Alice",
      // With no turn passed, the move is the assignee's.
      turn: "Alice",
      listId: "ls_bugs",
      assigneeId: "us_alice",
    });
    expect(view).not.toHaveProperty("statusId");
    expect(view).not.toHaveProperty("position");
  });
});

describe("distinctTags", () => {
  it("de-duplicates and sorts the tags in use", () => {
    expect(
      distinctTags([{ tags: ["p1", "bug"] }, { tags: ["bug"] }, { tags: [] }, { tags: ["Api"] }])
    ).toEqual(["Api", "bug", "p1"]);
  });
});
