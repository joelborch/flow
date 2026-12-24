import { describe, expect, it } from "vitest";
import type { ServerMsg } from "@flow/shared";
import { resyncFloor } from "./sync-floor.js";
import { type FakeSocket, OWNER, fakeSocket, hello, seedWorkspace } from "./testkit.js";

// ---------------------------------------------------------------------------
// Mutations that change who can see something must resync, not just patch.
//
// A task or list moved across spaces is broadcast as an ordinary update
// stamped with the NEW space, so a member who sees only the destination got a
// partial row for a task they never held, and a member who sees only the
// source never learned it left. Role changes flip a user's whole visible set,
// and a deactivated user's open sockets kept streaming. Each of these must bump
// the resync floor (offline clients) and resync or close the affected sockets
// (connected clients) — while same-space moves stay a plain patch.
// ---------------------------------------------------------------------------

const MEMBER_A = "us_a";
const MEMBER_B = "us_b";

/**
 * Private spaces A (member_a) and B (member_b), workspace-visible spaces C and
 * D, one task in each of A and C, and a second list in A. The owner is in
 * neither private member list, and everyone has a live socket.
 */
function seeded() {
  const h = seedWorkspace({ users: { [MEMBER_A]: "member", [MEMBER_B]: "member" } });
  const { ws, ctx } = h;
  const task = (listId: string, title: string) => h.task(listId, title, { subtasks: [{ title: `${title} sub` }] });

  const a = h.space("Alpha");
  const b = h.space("Beta");
  const c = h.space("Common");
  const d = h.space("Delta");
  const aList = h.list(a.id, "A list");
  const aList2 = h.list(a.id, "A list 2");
  const bList = h.list(b.id, "B list");
  const cList = h.list(c.id, "C list");
  const dList = h.list(d.id, "D list");
  const aTask = task(aList.id, "A task");
  const cTask = task(cList.id, "C task");
  h.makePrivate(a.id, [MEMBER_A]);
  h.makePrivate(b.id, [MEMBER_B]);

  // A delta past the setup's floor bumps, so "floor unchanged" is observable
  // and a hello from `seq` is a genuine replay candidate.
  task(cList.id, "marker");
  const seq = ws.getSnapshot().seq;

  const socks = { owner: fakeSocket(OWNER), a: fakeSocket(MEMBER_A), b: fakeSocket(MEMBER_B) };
  for (const s of Object.values(socks)) ctx.acceptWebSocket(s.ws);

  const floor = () => resyncFloor(ctx.storage.sql);
  const floorBefore = floor();
  return {
    ...h, c, aList, aList2, bList, cList, dList, aTask, cTask, socks,
    move: (taskId: string, listId: string) => ws.moveTask({ taskId, listId }, OWNER),
    /** A reconnect by someone who went offline before the change under test. */
    reconnect: (userId: string) => hello(ws, userId, seq),
    /** How far the change under test raised the resync floor. */
    floorRise: () => floor() - floorBefore,
  };
}

const kinds = (s: FakeSocket) => s.frames.map((f) => f.type);
const resynced = (socks: Record<"owner" | "a" | "b", FakeSocket>) =>
  Object.entries(socks).flatMap(([who, s]) => (kinds(s).includes("resync") ? [who] : []));

/** The board of the one snapshot a hello was answered with. */
function snapshotOf(s: FakeSocket) {
  expect(kinds(s)).toEqual(["snapshot"]);
  return (s.frames[0] as Extract<ServerMsg, { type: "snapshot" }>).snapshot;
}

describe("moveTask across spaces", () => {
  it("resyncs exactly the members whose view of the task changed, before the half-patch", () => {
    const { move, aTask, bList, socks } = seeded();
    move(aTask.id, bList.id);

    // A lost the task, B gained it; the owner sees both ends and just patches.
    expect(resynced(socks)).toEqual(["a", "b"]);
    expect(kinds(socks.owner)).toEqual(["deltas"]);
    // resync first, so the client drops the partial row that follows.
    expect(kinds(socks.b)).toEqual(["resync", "deltas"]);
  });

  it("bumps the floor so an offline member reconnecting from before the move gets a snapshot", async () => {
    const { move, aTask, bList, floorRise, reconnect } = seeded();
    move(aTask.id, bList.id);
    expect(floorRise()).toBeGreaterThan(0);

    // The full task and its subtask, not a partial row.
    const b = snapshotOf(await reconnect(MEMBER_B));
    expect(b.tasks.find((t) => t.id === aTask.id)?.title).toBe("A task");
    expect(b.subtasks.some((s) => s.taskId === aTask.id)).toBe(true);

    const a = snapshotOf(await reconnect(MEMBER_A));
    expect(a.tasks.some((t) => t.id === aTask.id)).toBe(false);
  });

  it("private -> workspace resyncs only the member who never had the task", () => {
    const { move, aTask, cList, socks } = seeded();
    move(aTask.id, cList.id);
    // A sees both A and C: the patch is enough. B sees C but never saw A.
    expect(resynced(socks)).toEqual(["b"]);
    expect(kinds(socks.a)).toEqual(["deltas"]);
  });

  it("a same-space cross-list move stays a plain patch: no resync, no floor bump, replay still works", async () => {
    const { move, aTask, aList2, socks, floorRise, reconnect } = seeded();
    move(aTask.id, aList2.id);
    expect(floorRise()).toBe(0);
    expect(kinds(socks.a)).toEqual(["deltas"]);
    expect(socks.b.frames).toEqual([]);
    expect(kinds(await reconnect(MEMBER_A))).toEqual(["deltas"]);
  });

  it("a move between two workspace-visible spaces bumps nothing", () => {
    const { move, cTask, dList, socks, floorRise } = seeded();
    move(cTask.id, dList.id);
    expect(floorRise()).toBe(0);
    for (const s of Object.values(socks)) expect(kinds(s)).toEqual(["deltas"]);
  });

  it("an automation move_to_list across spaces resyncs too", () => {
    const { ws, rule, cList, bList, cTask, socks, floorRise } = seeded();
    rule({
      scope: { kind: "list", listId: cList.id },
      trigger: { kind: "status_changed", to: ["Done"] },
      actions: [{ kind: "move_to_list", listId: bList.id }],
    });
    for (const s of Object.values(socks)) s.frames.length = 0;
    expect(floorRise()).toBe(0);

    // The member's own edit trips the rule; the rule carries it into B.
    ws.updateTask({ taskId: cTask.id, status: "Done" }, MEMBER_A);
    expect(ws.getTaskDetail(cTask.id).task.listId).toBe(bList.id);
    expect(floorRise()).toBeGreaterThan(0);
    // B could already see C, and now sees B: both ends visible, so a patch.
    expect(resynced(socks)).toEqual(["a"]);
  });
});

describe("updateList across spaces", () => {
  it("moving a list resyncs members whose view of it (and its tasks) changed, and bumps the floor", async () => {
    const { ws, aList, aTask, c, socks, floorRise, reconnect } = seeded();
    ws.updateList({ listId: aList.id, spaceId: c.id }, OWNER);

    expect(floorRise()).toBeGreaterThan(0);
    expect(resynced(socks)).toEqual(["b"]);
    // B's snapshot now carries the list's task, which it never had before.
    const b = snapshotOf(await reconnect(MEMBER_B));
    expect(b.tasks.some((t) => t.id === aTask.id)).toBe(true);
  });

  it("a rename leaves everyone on plain patches", () => {
    const { ws, cList, socks, floorRise } = seeded();
    ws.updateList({ listId: cList.id, name: "Renamed" }, OWNER);
    expect(floorRise()).toBe(0);
    expect(resynced(socks)).toEqual([]);
  });
});

describe("upsertUser access changes", () => {
  const A = { id: MEMBER_A, email: "a@example.com" };

  it("promotion resyncs the promoted user (now privileged) and bumps the floor", () => {
    const { ws, socks, floorRise } = seeded();
    ws.upsertUser({ ...A, role: "admin" }, OWNER);
    expect(floorRise()).toBeGreaterThan(0);
    expect(resynced(socks)).toEqual(["a"]);
  });

  it("demotion resyncs the demoted user", () => {
    const { ws, socks } = seeded();
    ws.upsertUser({ ...A, role: "admin" }, OWNER);
    socks.a.frames.length = 0;
    ws.upsertUser({ ...A, role: "member" }, OWNER);
    expect(resynced(socks)).toEqual(["a"]);
  });

  it("a rename or an owner<->admin change resyncs nobody", () => {
    const { ws, socks, floorRise } = seeded();
    ws.upsertUser({ ...A, name: "Renamed" }, OWNER);
    ws.upsertUser({ id: OWNER, email: "owner@example.com", role: "admin" }, OWNER);
    expect(floorRise()).toBe(0);
    expect(resynced(socks)).toEqual([]);
  });

  it("deactivation closes that user's open sockets and nobody else's", () => {
    const { ws, socks } = seeded();
    ws.upsertUser({ ...A, deactivated: true }, OWNER);
    expect(socks.a.closes.map((c) => c.code)).toEqual([1008]);
    expect(socks.b.closes).toEqual([]);
    expect(socks.owner.closes).toEqual([]);
  });

  it("a deactivated user's hello gets neither a snapshot nor a replay", async () => {
    const { ws, reconnect } = seeded();
    ws.upsertUser({ ...A, deactivated: true }, OWNER);

    const fresh = await hello(ws, MEMBER_A, null);
    expect(fresh.frames).toEqual([]);
    expect(fresh.closes[0]?.code).toBe(1008);
    expect((await reconnect(MEMBER_A)).frames).toEqual([]);

    // Reactivated, the same hello works again.
    ws.upsertUser({ ...A, deactivated: false }, OWNER);
    expect(kinds(await hello(ws, MEMBER_A, null))).toEqual(["snapshot"]);
  });
});
