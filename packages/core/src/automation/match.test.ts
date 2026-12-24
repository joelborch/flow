import { describe, expect, it } from "vitest";
import type { AutomationRule, Condition, Trigger } from "@flow/shared";
import {
  deltaTaskId,
  evaluateConditions,
  eventNameForTrigger,
  matchesTrigger,
  ruleAppliesToScope,
  SYNTHETIC_TRIGGER_KEY,
} from "./match.js";
import { createdDelta, makeFacts, makeRule, makeTask, subtaskDelta, taskDelta, viewOf } from "./testkit.js";
import type { AutomationDelta, TaskFacts } from "./types.js";

const match = (trigger: Trigger, facts: TaskFacts, delta: AutomationDelta) =>
  matchesTrigger(trigger, delta, viewOf(facts, delta));

describe("deltaTaskId", () => {
  it("uses the delta id for task deltas and taskId for child entities", () => {
    expect(deltaTaskId(taskDelta({ title: "x" }))).toBe("tk_1");
    expect(deltaTaskId(subtaskDelta("tk_7"))).toBe("tk_7");
  });

  it("returns null when a child delta carries no owning task", () => {
    const d = subtaskDelta();
    delete d.taskId;
    expect(deltaTaskId(d)).toBeNull();
  });
});

describe("trigger: task_created", () => {
  it("matches only a task create delta", () => {
    const facts = makeFacts();
    expect(match({ kind: "task_created" }, facts, createdDelta())).toBe(true);
    expect(match({ kind: "task_created" }, facts, taskDelta({ title: "x" }))).toBe(false);
  });
});

describe("trigger: status_changed", () => {
  const facts = makeFacts({ task: makeTask({ statusId: "st_sent" }) });
  const delta = taskDelta({ statusId: "st_sent" }, { statusId: "st_editing" });

  it("matches from/to by name, case-insensitively", () => {
    expect(match({ kind: "status_changed", from: ["editing"], to: ["sent to client"] }, facts, delta)).toBe(true);
    expect(match({ kind: "status_changed", from: ["EDITING"], to: ["SENT TO CLIENT"] }, facts, delta)).toBe(true);
  });

  it("treats omitted from/to as any", () => {
    expect(match({ kind: "status_changed" }, facts, delta)).toBe(true);
    expect(match({ kind: "status_changed", to: ["SENT TO CLIENT"] }, facts, delta)).toBe(true);
  });

  it("rejects a non-matching from or to", () => {
    expect(match({ kind: "status_changed", from: ["IN REVIEW"] }, facts, delta)).toBe(false);
    expect(match({ kind: "status_changed", to: ["APPROVED"] }, facts, delta)).toBe(false);
  });

  it("ignores deltas that didn't touch the status", () => {
    expect(match({ kind: "status_changed" }, facts, taskDelta({ title: "x" }))).toBe(false);
  });

  it("ignores a no-op status write", () => {
    const noop = taskDelta({ statusId: "st_sent" }, { statusId: "st_sent" });
    expect(match({ kind: "status_changed" }, facts, noop)).toBe(false);
  });

  it("does not match on task creation", () => {
    expect(match({ kind: "status_changed" }, facts, taskDelta({ statusId: "st_sent" }, null, "create"))).toBe(false);
  });

  describe("cross-list moves (status ids are per-list)", () => {
    // "Done" in list A and "done" in list B are different ids, same status.
    const names: Record<string, string> = { st_done_a: "Done", st_done_b: "done", st_todo_b: "To Do" };
    /** Move from "Done" in ls_a to `toId` in ls_b. */
    const moveTo = (trigger: Trigger, toId: string) => {
      const moved = makeFacts({ task: makeTask({ listId: "ls_b", statusId: toId }), statusName: names[toId]! });
      const delta = taskDelta({ listId: "ls_b", statusId: toId }, { listId: "ls_a", statusId: "st_done_a" });
      return matchesTrigger(trigger, delta, viewOf(moved, delta, names));
    };

    it("does not fire when the status name is unchanged, case-insensitively", () => {
      expect(moveTo({ kind: "status_changed", to: ["Done"] }, "st_done_b")).toBe(false);
      expect(moveTo({ kind: "status_changed" }, "st_done_b")).toBe(false);
    });

    it("still fires when the move lands on a differently named status", () => {
      expect(moveTo({ kind: "status_changed", from: ["done"], to: ["to do"] }, "st_todo_b")).toBe(true);
    });
  });
});

describe("trigger: tag_added", () => {
  const facts = makeFacts({ task: makeTask({ tags: ["urgent", "QA"] }) });
  const added = taskDelta({ tags: ["urgent", "QA"] }, { tags: ["urgent"] });

  it.each([
    ["matches a newly added tag case-insensitively", "qa", added, true],
    ["ignores tags that were already there", "urgent", added, false],
    ["ignores unrelated tag changes", "needs review", added, false],
    ["fires for tags present at creation", "qa", createdDelta(), true],
  ])("%s", (_case, tag, delta, matches) => {
    expect(match({ kind: "tag_added", tags: [tag] }, facts, delta)).toBe(matches);
  });
});

describe("trigger: assignee_changed", () => {
  const facts = makeFacts({ task: makeTask({ assigneeId: "us_bob" }) });
  const delta = taskDelta({ assigneeId: "us_bob" }, { assigneeId: "us_alice" });

  it("matches any reassignment when toUserId is omitted", () => {
    expect(match({ kind: "assignee_changed" }, facts, delta)).toBe(true);
  });

  it("matches a specific new assignee", () => {
    expect(match({ kind: "assignee_changed", toUserId: "us_bob" }, facts, delta)).toBe(true);
    expect(match({ kind: "assignee_changed", toUserId: "us_alice" }, facts, delta)).toBe(false);
  });

  it("ignores a no-op reassignment", () => {
    const noop = taskDelta({ assigneeId: "us_bob" }, { assigneeId: "us_bob" });
    expect(match({ kind: "assignee_changed" }, facts, noop)).toBe(false);
  });
});

describe("trigger: all_subtasks_done", () => {
  it.each([
    ["matches when a subtask change leaves every subtask done", 3, 3, subtaskDelta(), true],
    ["does not match while subtasks remain open", 3, 2, subtaskDelta(), false],
    ["does not match a task with no subtasks at all", 0, 0, subtaskDelta(), false],
    ["does not match on task-level deltas, so it can't re-fire on every edit", 1, 1, taskDelta({ title: "x" }), false],
    ["does not match when a subtask is merely created", 1, 1, { ...subtaskDelta(), op: "create" as const }, false],
  ])("%s", (_case, subtaskTotal, subtaskDone, delta, matches) => {
    expect(match({ kind: "all_subtasks_done" }, makeFacts({ subtaskTotal, subtaskDone }), delta)).toBe(matches);
  });
});

describe("trigger: due_date_approaching", () => {
  const facts = makeFacts({ task: makeTask({ dueDate: 1_700_000_000_000 }) });
  const trigger: Trigger = { kind: "due_date_approaching", daysBefore: 3 };
  /** The scheduler's own delta for a rule that watches `daysBefore` ahead. */
  const synthetic = (daysBefore: number) =>
    taskDelta({ [SYNTHETIC_TRIGGER_KEY]: "due_date_approaching", daysBefore });

  it("never matches a real mutation, not even one that sets the due date", () => {
    expect(match(trigger, facts, taskDelta({ dueDate: 1 }, { dueDate: null }))).toBe(false);
    expect(match(trigger, facts, createdDelta())).toBe(false);
  });

  it("matches the scheduler's synthetic delta for its own window", () => {
    expect(match(trigger, facts, synthetic(3))).toBe(true);
  });

  it("ignores a synthetic delta for a different daysBefore window", () => {
    expect(match(trigger, facts, synthetic(7))).toBe(false);
  });

  it("does not let other triggers fire off a synthetic delta", () => {
    expect(match({ kind: "status_changed" }, facts, synthetic(3))).toBe(false);
    expect(match({ kind: "task_created" }, facts, synthetic(3))).toBe(false);
    expect(match({ kind: "tag_added", tags: ["qa"] }, facts, synthetic(3))).toBe(false);
  });
});

describe("conditions (AND)", () => {
  const task = makeTask({ statusId: "st_review", tags: ["QA"], assigneeId: "us_bob", priority: "high" });
  const holds = (conditions: Condition[], facts = makeFacts({ task })) => evaluateConditions(conditions, viewOf(facts));

  it("holds vacuously when empty", () => {
    expect(holds([])).toBe(true);
  });

  it("matches status by name, case-insensitively", () => {
    expect(holds([{ kind: "status_is", names: ["in review"] }])).toBe(true);
    expect(holds([{ kind: "status_is", names: ["EDITING"] }])).toBe(false);
  });

  it("matches tags case-insensitively", () => {
    expect(holds([{ kind: "has_tag", tags: ["qa"] }])).toBe(true);
    expect(holds([{ kind: "has_tag", tags: ["nope"] }])).toBe(false);
  });

  it("matches assignee and priority", () => {
    expect(holds([{ kind: "assignee_is", userIds: ["us_bob"] }])).toBe(true);
    expect(holds([{ kind: "assignee_is", userIds: ["us_alice"] }])).toBe(false);
    expect(holds([{ kind: "priority_is", priorities: ["high"] }])).toBe(true);
    expect(holds([{ kind: "priority_is", priorities: ["low"] }])).toBe(false);
  });

  it("ANDs — one failure sinks the set", () => {
    const both: Condition[] = [
      { kind: "status_is", names: ["IN REVIEW"] },
      { kind: "has_tag", tags: ["QA"] },
    ];
    expect(holds(both)).toBe(true);
    expect(holds([...both, { kind: "priority_is", priorities: ["low"] }])).toBe(false);
  });

  it("never matches null assignee or priority", () => {
    expect(holds([{ kind: "assignee_is", userIds: ["us_bob"] }], makeFacts())).toBe(false);
    expect(holds([{ kind: "priority_is", priorities: ["high"] }], makeFacts())).toBe(false);
  });
});

describe("scope", () => {
  // The default task sits in list ls_1, in space sp_1.
  const applies = (scope: AutomationRule["scope"]) => ruleAppliesToScope(makeRule({ scope }), viewOf());

  it("matches the task's own list", () => {
    expect(applies({ kind: "list", listId: "ls_1" })).toBe(true);
    expect(applies({ kind: "list", listId: "ls_2" })).toBe(false);
  });

  it("matches the task's containing space", () => {
    expect(applies({ kind: "space", spaceId: "sp_1" })).toBe(true);
    expect(applies({ kind: "space", spaceId: "sp_2" })).toBe(false);
  });
});

describe("eventNameForTrigger", () => {
  it("maps every trigger kind to a webhook event name", () => {
    expect(eventNameForTrigger({ kind: "task_created" })).toBe("task.created");
    expect(eventNameForTrigger({ kind: "status_changed" })).toBe("task.status_changed");
    expect(eventNameForTrigger({ kind: "tag_added", tags: ["qa"] })).toBe("task.tag_added");
    expect(eventNameForTrigger({ kind: "assignee_changed" })).toBe("task.assignee_changed");
    expect(eventNameForTrigger({ kind: "all_subtasks_done" })).toBe("task.all_subtasks_done");
    expect(eventNameForTrigger({ kind: "due_date_approaching", daysBefore: 1 })).toBe(
      "task.due_date_approaching"
    );
  });
});
