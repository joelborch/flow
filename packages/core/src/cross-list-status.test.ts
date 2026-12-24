import { describe, expect, it } from "vitest";
import type { Trigger } from "@flow/shared";
import { OWNER, seedWorkspace } from "./testkit.js";

// ---------------------------------------------------------------------------
// A cross-list move keeps the status NAME but swaps the status id.
//
// Statuses are per-list, so "Done" in list A and "Done" in list B have
// different ids. Comparing ids made every Done -> Done move look like a
// status change: `status_changed { to: ["Done"] }` rules re-fired (recurring
// rules minted a second occurrence) and stakeholders got a "status changed to
// Done" email. The product references statuses by name, case-insensitively,
// so the same name is no change — while a genuine same-list change, and a move
// that lands on a differently named status, still count.
// ---------------------------------------------------------------------------

const ASSIGNEE = "us_assignee";

/**
 * Lists A and B with the default To Do / In Progress / Done set, list C with
 * "Backlog" / "Shipped" (no "Done"), a `to: ["Done"]` tagging rule on every
 * list, and an assignee who has opted into status-change emails.
 */
function seeded() {
  const h = seedWorkspace({ users: { [ASSIGNEE]: "member" } });
  const { ws } = h;
  ws.setNotificationPrefs(ASSIGNEE, { status_change_on_my_task: true });

  const { id: spaceId } = h.space("S");
  const listA = h.list(spaceId, "A");
  const listB = h.list(spaceId, "B");
  const listC = h.list(spaceId, "C", [
    { name: "Backlog", color: "#999", type: "open" },
    { name: "Shipped", color: "#0a0", type: "closed" },
  ]);
  const tagOn = (trigger: Trigger, tag: string) =>
    h.rule({ scope: { kind: "space", spaceId }, trigger, actions: [{ kind: "add_tags", tags: [tag] }] });
  tagOn({ kind: "status_changed", to: ["done"] }, "fired-done");
  tagOn({ kind: "status_changed" }, "fired-any");

  const doneTask = h.task(listA.id, "Shipped it", { status: "Done", assigneeId: ASSIGNEE });
  /** What a status change left on the task and sent its assignee. */
  const effects = (taskId: string) => ({
    tags: ws.getTaskDetail(taskId).task.tags.sort(),
    emails: h.queued("email").filter((p) => p.to.includes("assignee@example.com") && /status/i.test(p.ruleId)).length,
  });

  return { ...h, listB, listC, doneTask, effects };
}

describe("cross-list move, same status name", () => {
  it("does not fire status_changed rules or email a status change", () => {
    const { ws, doneTask, listB, effects } = seeded();
    const moved = ws.moveTask({ taskId: doneTask.id, listId: listB.id }, OWNER);

    // The move really did swap the id for list B's own "Done".
    expect(moved.listId).toBe(listB.id);
    expect(moved.statusId).not.toBe(doneTask.statusId);
    expect(effects(doneTask.id)).toEqual({ tags: [], emails: 0 });
  });

  it("an explicit status name that matches case-insensitively is still no change", () => {
    const { ws, doneTask, listB, effects } = seeded();
    ws.moveTask({ taskId: doneTask.id, listId: listB.id, status: "DONE" }, OWNER);
    expect(effects(doneTask.id)).toEqual({ tags: [], emails: 0 });
  });
});

describe("genuine status changes still fire", () => {
  it("a same-list status change fires rules and emails", () => {
    const { ws, task, listB, effects } = seeded();
    const { id } = task(listB.id, "Open work", { assigneeId: ASSIGNEE });
    ws.updateTask({ taskId: id, status: "Done" }, OWNER);
    expect(effects(id)).toEqual({ tags: ["fired-any", "fired-done"], emails: 1 });
  });

  it("a cross-list move onto a differently named status fires rules and emails", () => {
    const { ws, doneTask, listC, effects } = seeded();
    // List C has no "Done", so the move falls back to its open status.
    const moved = ws.moveTask({ taskId: doneTask.id, listId: listC.id }, OWNER);
    expect(moved.statusId).toBe(listC.statuses.find((s) => s.name === "Backlog")?.id);
    expect(effects(doneTask.id)).toEqual({ tags: ["fired-any"], emails: 1 });
  });
});
