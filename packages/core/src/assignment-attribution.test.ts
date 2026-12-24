import { describe, expect, it } from "vitest";
import { ASSIGNMENT_ATTRIBUTION_MIGRATION_ID, runMigrations } from "./schema.js";
import { OWNER, actorOf, dbBefore, seedWorkspace } from "./testkit.js";

const BLAKE = "us_blake";
const UNASSIGNED = { assigneeId: null, assignedBy: null, assignedAt: null };

const automationActor = actorOf(OWNER, "automation", { automationRuleId: "ar_test" });

function seeded() {
  const h = seedWorkspace({ users: { [BLAKE]: "admin" } });
  return { ...h, list: h.list(h.space("Ops").id, "Inbox") };
}

describe("assignment attribution", () => {
  it("tracks human task delegation in the task, snapshot, and reassignment path", () => {
    const { ws, list, task } = seeded();
    const created = task(list.id, "Prepare packet", { assigneeId: BLAKE });
    const taskId = created.id;
    expect(created).toMatchObject({ assignedBy: OWNER, assignedAt: created.createdAt });
    expect(ws.getSnapshot(OWNER).tasks[0]).toMatchObject({ assignedBy: OWNER, assignedAt: created.createdAt });

    const automated = ws.updateTask({ taskId, assigneeId: OWNER }, automationActor);
    expect(automated).toMatchObject({ assigneeId: OWNER, assignedBy: null, assignedAt: null });

    const delegatedAgain = ws.updateTask({ taskId, assigneeId: BLAKE }, OWNER);
    expect(delegatedAgain).toMatchObject({ assignedBy: OWNER, assignedAt: expect.any(Number) });

    expect(ws.updateTask({ taskId, assigneeId: null }, OWNER)).toMatchObject(UNASSIGNED);
  });

  it("tracks task and subtask assignments with the same semantics", () => {
    const { ws, list, task } = seeded();
    const subtask = ws.createSubtask({ taskId: task(list.id, "Parent").id, title: "Print", assigneeId: BLAKE }, OWNER);
    expect(subtask.assignedBy).toBe(OWNER);
    expect(ws.getSnapshot(OWNER).subtasks[0]?.assignedBy).toBe(OWNER);
    expect(ws.updateSubtask({ subtaskId: subtask.id, assigneeId: null }, OWNER)).toMatchObject(UNASSIGNED);
  });

  it("backfills clear human history and clears automated history", () => {
    const { sql, txn } = dbBefore(ASSIGNMENT_ATTRIBUTION_MIGRATION_ID);
    const assigned = (id: string, action: string, actor: typeof automationActor, at: number) => {
      sql.exec(
        `INSERT INTO tasks (id, list_id, title, status_id, assignee_id, position, created_by, created_at, updated_at)
         VALUES (?, 'ls_1', 'Assigned', 'st_1', ?, 0, ?, 10, 10)`,
        id,
        BLAKE,
        OWNER
      );
      sql.exec(
        "INSERT INTO audit (actor, action, entity, diff, at, actor_user_id, api_key_id) VALUES (?, ?, ?, ?, ?, ?, NULL)",
        JSON.stringify(actor),
        action,
        id,
        JSON.stringify({ assigneeId: BLAKE }),
        at,
        OWNER
      );
    };
    assigned("tk_human", "task.update", actorOf(OWNER, "ui"), 20);
    assigned("tk_auto", "automation.set_assignee", automationActor, 30);

    runMigrations(sql, txn);
    expect(sql.exec("SELECT id, assigned_by, assigned_at FROM tasks ORDER BY id").toArray()).toEqual([
      { id: "tk_auto", assigned_by: null, assigned_at: null },
      { id: "tk_human", assigned_by: OWNER, assigned_at: 20 },
    ]);
  });
});
