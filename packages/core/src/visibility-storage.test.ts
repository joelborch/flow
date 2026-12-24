import { describe, expect, it } from "vitest";
import { CreateSpaceInput, SearchTasksInput } from "@flow/shared";
import { QUERY_MEMBER_PER_MINUTE } from "./query.js";
import { OWNER, deltasOf, fakeSocket, hello, ids, seedWorkspace } from "./testkit.js";

// ---------------------------------------------------------------------------
// Storage-level per-space permission tests against the real Workspace class.
//
// Covers the two hardening fixes:
//   1. Notification emails are gated by canSeeSpace — a stakeholder removed
//      from a private space's membership no longer receives task titles /
//      comment bodies by email, while members and owners/admins still do, and
//      automation send_email side effects (external recipients) are untouched.
//   2. Delta replay reads the space id STORED on each `changes` row
//      (core-0007-changes-space-id), so create/delete deltas for rows that
//      lived and died inside a private space no longer leak to reconnecting
//      members once live resolution can't answer. Null stored ids fail closed
//      for space-scoped entities; workspace-scoped deltas (`user`) still
//      reach everyone.
// ---------------------------------------------------------------------------

const MEMBER_A = "us_a";
const MEMBER_B = "us_b";

const freshWorkspace = () => seedWorkspace({ users: { [MEMBER_A]: "member", [MEMBER_B]: "member" } });

/**
 * Two private spaces (A: member_a, B: member_b), one workspace-visible space
 * C, one list + one task (with a subtask) in each. Content is created while
 * everything is still workspace-visible, then A and B are flipped private with
 * exactly one member each — the owner is deliberately NOT left in either
 * member list.
 */
function seededWorkspace() {
  const h = freshWorkspace();
  const make = (name: string) => {
    const space = h.space(name);
    const list = h.list(space.id, `${name} list`);
    const task = h.task(list.id, `${name} task`, { subtasks: [{ title: `${name} subtask` }] });
    return { space, list, task };
  };
  const a = make("Alpha");
  const b = make("Beta");
  const c = make("Common");
  h.makePrivate(a.space.id, [MEMBER_A]);
  h.makePrivate(b.space.id, [MEMBER_B]);
  return { ...h, a, b, c };
}

describe("snapshot cascade", () => {
  it("a member of one private space gets exactly that space's subtree", () => {
    const { ws, a, b, c } = seededWorkspace();
    const snap = ws.getSnapshot(MEMBER_A);

    expect(ids(snap.spaces)).toEqual(ids([a.space, c.space]));
    expect(ids(snap.lists)).toEqual(ids([a.list, c.list]));
    expect(ids(snap.tasks)).toEqual(ids([a.task, c.task]));
    expect(snap.subtasks.map((s) => s.taskId).sort()).toEqual(ids([a.task, c.task]));
    // Nothing from space B leaks through any level of the cascade.
    expect(JSON.stringify(snap)).not.toContain(b.task.id);
  });

  it("a privileged user gets everything", () => {
    const { ws, a, b, c } = seededWorkspace();
    const snap = ws.getSnapshot(OWNER);
    expect(ids(snap.spaces)).toEqual(ids([a.space, b.space, c.space]));
    expect(ids(snap.tasks)).toEqual(ids([a.task, b.task, c.task]));
  });
});

describe("searchTasks", () => {
  it("rows and total respect visibleSpaceIds for a member", () => {
    const { ws, a, b, c } = seededWorkspace();
    const forMember = ws.searchTasks(SearchTasksInput.parse({}), MEMBER_A);
    expect(ids(forMember.tasks)).toEqual(ids([a.task, c.task]));
    expect(forMember.total).toBe(2);

    const forOwner = ws.searchTasks(SearchTasksInput.parse({}), OWNER);
    expect(ids(forOwner.tasks)).toEqual(ids([a.task, b.task, c.task]));
    expect(forOwner.total).toBe(3);
  });
});

describe("replay after row deletion", () => {
  /** A task created and deleted in B, which member A can't see, replayed from just before it. */
  function secretLivedAndDied() {
    const h = seededWorkspace();
    // Advance seq past the resync floor (bumped by the membership mutations)
    // so the hello handler replays instead of falling back to a snapshot.
    h.task(h.c.list.id, "public marker");
    const sinceSeq = h.ws.getSnapshot().seq;
    const secret = h.task(h.b.list.id, "secret in B", { description: "hidden body" });
    h.ws.deleteTask(secret.id, OWNER);
    return { ...h, secret, replayTo: (userId: string) => hello(h.ws, userId, sinceSeq) };
  }

  it("create/delete deltas for a row that lived and died in a private space never reach a non-member, but reach the owner", async () => {
    const { secret, replayTo } = secretLivedAndDied();

    const member = await replayTo(MEMBER_A);
    expect(member.frames.some((f) => f.type === "snapshot")).toBe(false);
    expect(deltasOf(member).filter((d) => d.id === secret.id)).toEqual([]);
    expect(JSON.stringify(member.frames)).not.toContain("secret in B");

    const ownerDeltas = deltasOf(await replayTo(OWNER));
    expect(ownerDeltas.filter((d) => d.id === secret.id).map((d) => d.op)).toEqual(["create", "delete"]);
  });

  it("pre-migration rows (null space_id) fail closed for deleted private rows, while user deltas still reach everyone", async () => {
    const { ws, db, c, task, secret, replayTo } = secretLivedAndDied();
    const alive = task(c.list.id, "public alive");
    ws.upsertUser({ id: "us_newbie", email: "n@example.com", name: "Newbie" }, OWNER);

    // Simulate rows written before core-0007-changes-space-id.
    db.prepare("UPDATE changes SET space_id = NULL").run();

    const memberDeltas = deltasOf(await replayTo(MEMBER_A));
    // Deleted private row: live resolution returns null too -> fail closed.
    expect(memberDeltas.filter((d) => d.id === secret.id)).toEqual([]);
    // Live row in a workspace space: live resolution still answers -> visible.
    expect(memberDeltas.some((d) => d.id === alive.id)).toBe(true);
    // Workspace-scoped delta with a legitimately-null space: visible.
    expect(memberDeltas.some((d) => d.entity === "user" && d.id === "us_newbie")).toBe(true);

    // Owner/admin replay is never filtered, resolved or not.
    const ownerDeltas = deltasOf(await replayTo(OWNER));
    expect(ownerDeltas.filter((d) => d.id === secret.id)).toHaveLength(2);
  });
});

describe("notification space gate", () => {
  it("skips a creator who lost access, keeps the member assignee, keeps the owner", () => {
    const { ws, space, list, task, makePrivate, queued, sendBatch } = freshWorkspace();
    const recipients = () => queued("email").flatMap((p) => p.to);

    // MEMBER_B creates the task (becomes creator) while the space is still
    // workspace-visible; MEMBER_A is the assignee.
    const { id: spaceId } = space("P");
    const { id: listId } = list(spaceId, "P list");
    const membersTask = task(listId, "P task", { assigneeId: MEMBER_A }, MEMBER_B);
    // Flip private with MEMBER_A as the only member: the creator (MEMBER_B)
    // and the owner both fall out of the membership list.
    makePrivate(spaceId, [MEMBER_A]);

    // Owner comments -> stakeholders are assignee MEMBER_A + creator MEMBER_B.
    ws.createComment({ taskId: membersTask.id, body: "status?" }, OWNER);
    expect(recipients()).toEqual(["a@example.com"]);

    // Owner-created task in the same private space: owner is not in
    // space_members but is privileged, so a member's comment still emails them.
    const ownersTask = task(listId, "Owner task", { assigneeId: MEMBER_A });
    sendBatch.mockClear();
    ws.createComment({ taskId: ownersTask.id, body: "done" }, MEMBER_A);
    expect(recipients()).toEqual(["owner@example.com"]);
  });

  it("automation send_email side effects to external addresses are not gated", () => {
    const { ws, space, list, task, rule, queued } = freshWorkspace();
    const { id: spaceId } = space("P");
    const { id: listId } = list(spaceId, "P list");
    ws.setSpaceVisibility({ spaceId, visibility: "private" }, OWNER);
    const to = ["external@vendor.example"];
    const { id: ruleId } = rule({
      scope: { kind: "list", listId },
      trigger: { kind: "task_created" },
      actions: [{ kind: "send_email", to, subject: "New: {{task.title}}", body: "created" }],
    });
    task(listId, "Private task");

    expect(queued("email").filter((p) => p.ruleId === ruleId)).toEqual([
      expect.objectContaining({ to, subject: "New: Private task" }),
    ]);
  });
});

describe("stored space_id column", () => {
  it("stamps every space-scoped delta row and leaves user deltas null", () => {
    const { rows, b } = seededWorkspace();
    const changes = rows<{ entity: string; entity_id: string; space_id: string | null }>(
      "SELECT entity, entity_id, space_id FROM changes ORDER BY seq"
    );
    for (const row of changes) {
      if (row.entity === "user") expect(row.space_id).toBeNull();
      else expect(row.space_id).not.toBeNull();
    }
    const taskRow = changes.find((r) => r.entity === "task" && r.entity_id === b.task.id);
    expect(taskRow?.space_id).toBe(b.space.id);
  });

  it("keeps the stamped space on delete deltas after the row is gone", () => {
    const { ws, rows, b } = seededWorkspace();
    ws.deleteTask(b.task.id, OWNER);
    expect(
      rows("SELECT space_id FROM changes WHERE entity = 'task' AND entity_id = ? AND op = 'delete'", b.task.id)
    ).toEqual([{ space_id: b.space.id }]);
  });
});

describe("createSpace: born private", () => {
  // CreateSpaceInput.parse applies the schema default: no visibility given.
  it.each([
    ["defaults to private and auto-adds the creator as a member", MEMBER_A],
    // Owner sees everything regardless of membership, but the row should
    // still exist so behavior is consistent whoever the creator is.
    ["also adds an admin/owner creator as a member, for consistency", OWNER],
  ])("%s", (_, creator) => {
    const { ws } = freshWorkspace();
    const space = ws.createSpace(CreateSpaceInput.parse({ name: "Solo" }), creator);
    expect(space.visibility).toBe("private");
    expect(ws.listSpaceMembers(space.id)).toEqual([creator]);
  });

  it("an explicit visibility: \"workspace\" still opts out of the private default", () => {
    const { ws } = freshWorkspace();
    const space = ws.createSpace(CreateSpaceInput.parse({ name: "Public", visibility: "workspace" }), OWNER);
    expect(space.visibility).toBe("workspace");
    expect(ws.listSpaceMembers(space.id)).toEqual([]);
  });

  it("the create delta for a private space reaches only owner/admin + its members, not other members", () => {
    const { ws, ctx } = freshWorkspace();
    const sockets = [OWNER, MEMBER_A, MEMBER_B].map(fakeSocket);
    for (const socket of sockets) ctx.acceptWebSocket(socket.ws);

    // MEMBER_A creates a space; it is born private, so MEMBER_A is auto-added.
    const space = ws.createSpace(CreateSpaceInput.parse({ name: "Secret" }), MEMBER_A);

    const creates = sockets.map((socket) =>
      deltasOf(socket).filter((d) => d.entity === "space" && d.id === space.id && d.op === "create")
    );
    expect(creates.map((deltas) => deltas.length)).toEqual([1, 1, 0]);
  });
});

describe("runQuery", () => {
  it("scopes the views to the caller's spaces and leaves owners unscoped", () => {
    const { ws, a, b, c } = seededWorkspace();
    const visibleTo = (userId: string) =>
      ws.runQuery("SELECT id FROM tasks_v", undefined, userId).rows.map((r) => r[0]).sort();

    expect(visibleTo(MEMBER_A)).toEqual(ids([a.task, c.task]));
    expect(visibleTo(MEMBER_B)).toEqual(ids([b.task, c.task]));
    expect(visibleTo(OWNER)).toEqual(ids([a.task, b.task, c.task]));
  });

  it("rate-limits members but not owners", () => {
    const { ws } = freshWorkspace();
    const query = (userId: string) => ws.runQuery("SELECT 1", undefined, userId);
    for (let i = 0; i < QUERY_MEMBER_PER_MINUTE; i++) query(MEMBER_A);
    expect(() => query(MEMBER_A)).toThrow(/^too many queries/);
    // Member B's budget is separate, and the owner has none.
    query(MEMBER_B);
    for (let i = 0; i <= QUERY_MEMBER_PER_MINUTE; i++) query(OWNER);
  });
});

describe("getTaskDetails", () => {
  it("matches getTaskDetail for each task and reports hidden or missing ids", () => {
    const { ws, a, b, c } = seededWorkspace();

    const owner = ws.getTaskDetails([a.task.id, b.task.id, c.task.id], OWNER);
    expect(owner.errors).toEqual([]);
    expect(owner.details).toEqual([a, b, c].map((x) => ws.getTaskDetail(x.task.id, OWNER)));

    const member = ws.getTaskDetails([a.task.id, b.task.id, "tk_missing"], MEMBER_A);
    expect(member.details.map((d) => d.task.id)).toEqual([a.task.id]);
    expect(member.errors.map((e) => e.taskId)).toEqual([b.task.id, "tk_missing"]);
    expect(member.errors[0]!.error).toMatch(/private/i);
    expect(JSON.stringify(member.details)).not.toContain(b.task.id);
  });
});

describe("setSpaceVisibility and setSpaceMembers", () => {
  it("audits space.set_visibility with { visibility }, resyncs all members, and keeps 'Changing a space\\'s members' error text", () => {
    const { ws, ctx } = freshWorkspace();
    const { id: spaceId } = ws.createSpace(CreateSpaceInput.parse({ name: "S" }), MEMBER_A);
    const sockets = [MEMBER_A, MEMBER_B].map(fakeSocket);
    for (const socket of sockets) ctx.acceptWebSocket(socket.ws);

    ws.setSpaceVisibility({ spaceId, visibility: "workspace" }, OWNER);

    expect(ws.getAuditLog({ entity: spaceId, action: "space.set_visibility" }).entries).toEqual([
      expect.objectContaining({ diff: { visibility: "workspace" } }),
    ]);
    // The existing member and the non-member must both receive resync.
    for (const { frames } of sockets) expect(frames.some((f) => f.type === "resync")).toBe(true);

    expect(() => ws.setSpaceMembers({ spaceId, userIds: [MEMBER_A] }, MEMBER_A)).toThrow(
      /Changing a space's members/
    );
  });
});
