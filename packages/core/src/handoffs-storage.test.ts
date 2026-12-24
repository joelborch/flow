import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { type Actor, HandoffState, ListHandoffsInput, type ReplyHandoffInput, RequestHandoffInput } from "@flow/shared";
import { OWNER, actorOf, seedWorkspace } from "./testkit.js";

// ---------------------------------------------------------------------------
// Agent handoffs against the real Workspace class: requestHandoff's task shape,
// assignment email and every refusal (all before a single write);
// replyHandoff's comment `via`, its state rules per role, the close/reopen
// status moves and the audit row; the `handoff` field riding task deltas only
// when it changes; listHandoffs' direction, state filter, ordering, limit and
// per-space visibility.
// ---------------------------------------------------------------------------

const ADMIN = "us_admin";
/** Files the handoffs. */
const ALICE = "us_alice";
/** Receives them. */
const BOB = "us_bob";
/** Neither: a member with no part in the exchange. */
const CAROL = "us_carol";
const GONE = "us_gone";

const agent = (userId: string, via: Actor["via"] = "mcp"): Actor =>
  actorOf(userId, via, { apiKeyId: via === "ui" ? null : `ak_${userId}` });

/** A controllable Date.now, so stateChangedAt ordering is deterministic. */
let clock = 1_800_000_000_000;
beforeEach(() => {
  clock = 1_800_000_000_000;
  vi.spyOn(Date, "now").mockImplementation(() => clock);
});
afterEach(() => {
  vi.restoreAllMocks();
});
const tick = (): void => {
  clock += 1_000;
};

/**
 * "Ops" is workspace-visible with list "Requests"; "Vault" is private with
 * list "Hidden", whose members are the owner and Alice. Every user has a real
 * address, so notification emails are observable through sendBatch.
 */
function seeded() {
  const h = seedWorkspace({ users: { [ADMIN]: "admin", [ALICE]: "member", [BOB]: "member", [CAROL]: "member" } });
  const { ws } = h;
  ws.upsertUser({ id: GONE, email: "gone@example.com", name: "Gone", deactivated: true }, OWNER);

  const ops = h.space("Ops");
  const requests = h.list(ops.id, "Requests");
  const vault = h.space("Vault");
  const hidden = h.list(vault.id, "Hidden");
  h.makePrivate(vault.id, [OWNER, ALICE]);

  /** Alice asks Bob for something, unless told otherwise. */
  const request = (over: Partial<RequestHandoffInput> = {}, by = ALICE) =>
    ws.requestHandoff(
      RequestHandoffInput.parse({
        listId: requests.id,
        toUserId: BOB,
        title: "Pull last month's sessions",
        ask: "Which pages lost the most sessions in September?",
        ...over,
      }),
      agent(by)
    );
  const reply = (taskId: string, input: Omit<ReplyHandoffInput, "taskId">, by: string, via?: Actor["via"]) =>
    ws.replyHandoff({ taskId, ...input }, agent(by, via));
  /** The handoff's state after `by` replies. */
  const stateAfter = (...args: Parameters<typeof reply>) => reply(...args).task.handoff?.state;
  const handoffs = (by: string, over: Partial<ListHandoffsInput> = {}) =>
    ws.listHandoffs(ListHandoffsInput.parse(over), by).map((task) => task.id);

  const parsed = (json: string | null) => (json === null ? null : (JSON.parse(json) as Record<string, unknown>));
  /** Every task delta's data for one task, oldest first, as stored in `changes`. */
  const taskDeltas = (taskId: string) =>
    h
      .rows<{ op: string; data: string | null }>(
        "SELECT op, data FROM changes WHERE entity = 'task' AND entity_id = ? ORDER BY seq",
        taskId
      )
      .map((r) => ({ op: r.op, data: parsed(r.data) }));
  const audit = (taskId: string, action: string) =>
    h
      .rows<{ diff: string | null }>("SELECT diff FROM audit WHERE entity = ? AND action = ? ORDER BY id", taskId, action)
      .map((r) => parsed(r.diff));
  const statusName = (taskId: string) => {
    const { listId, statusId } = ws.getTaskDetail(taskId).task;
    const { statuses } = ws.getSnapshot().lists.find((l) => l.id === listId)!;
    return statuses.find((s) => s.id === statusId)?.name;
  };

  return { ...h, ops, requests, vault, hidden, request, reply, stateAfter, handoffs, taskDeltas, audit, statusName };
}

// ---------------------------------------------------------------------------

describe("requestHandoff", () => {
  it("files an ordinary task for the recipient, with the handoff attached", () => {
    const h = seeded();
    const context = h.task(h.requests.id, "Background", {}, ALICE);
    tick();
    const dueDate = clock + 86_400_000;
    const returnFormat = "a table of page, sessions, change date";
    const task = h.request({ returnFormat, contextTaskIds: [context.id], dueDate });

    expect(task).toMatchObject({
      listId: h.requests.id,
      title: "Pull last month's sessions",
      description: "Which pages lost the most sessions in September?",
      assigneeId: BOB,
      assignedBy: ALICE,
      assignedAt: clock,
      dueDate,
      tags: ["handoff"],
      createdBy: ALICE,
      closedAt: null,
      handoff: {
        requestedBy: ALICE,
        state: "requested",
        returnFormat,
        contextTaskIds: [context.id],
        stateChangedAt: clock,
      },
    });
    expect(h.statusName(task.id)).toBe("To Do");
    // Persisted, not just returned: a fresh read and the snapshot agree.
    expect(h.ws.getTaskDetail(task.id).task.handoff).toEqual(task.handoff);
    expect(h.ws.getSnapshot().tasks.find((t) => t.id === task.id)?.handoff).toEqual(task.handoff);
    // The create delta carries the whole task, handoff included.
    expect(h.taskDeltas(task.id)[0]).toMatchObject({ op: "create", data: { handoff: task.handoff } });
    expect(h.audit(task.id, "handoff.request")).toEqual([{ toUserId: BOB, contextTaskIds: [context.id] }]);
  });

  it("defaults returnFormat to null, contextTaskIds to [] and the due date to none", () => {
    expect(seeded().request()).toMatchObject({ dueDate: null, handoff: { returnFormat: null, contextTaskIds: [] } });
  });

  it("emails the recipient an assignment notice; an ordinary assigned create still sends none", () => {
    const h = seeded();
    const task = h.request();
    const assigned = h.queued("email").filter((e) => e.ruleId === "notify:assigned_to_me");
    expect(assigned).toHaveLength(1);
    expect(assigned[0]).toMatchObject({ to: ["bob@example.com"], taskId: task.id });
    expect(assigned[0]?.subject).toContain("Pull last month's sessions");

    h.sendBatch.mockClear();
    h.task(h.requests.id, "Plain", { assigneeId: BOB }, ALICE);
    expect(h.queued("email")).toEqual([]);
  });

  it("refuses each bad request with a sentence naming the problem, before writing anything", () => {
    const h = seeded();
    const secret = h.task(h.hidden.id, "Secret", {}, ALICE);
    const vault = `${h.vault.id} is private`;
    const before = { tasks: h.count("tasks"), changes: h.count("changes") };

    const refusals: Array<[over: Partial<RequestHandoffInput>, message: string | RegExp, by?: string]> = [
      [{ toUserId: "us_nobody" }, /Unknown toUserId "us_nobody"\. Active teammates: .*us_bob \("Bob"\)/],
      [{ toUserId: ALICE }, "can't hand off to yourself (us_alice)"],
      [{ toUserId: GONE }, "Gone (us_gone) is deactivated"],
      [{ listId: h.hidden.id }, `Bob (us_bob) can't see space ${h.vault.id} ("Vault")`],
      [{ contextTaskIds: ["tk_missing"] }, "Context task tk_missing not found"],
      // Bob files for Alice, pointing at a task in a space Bob can't see.
      [
        { toUserId: ALICE, contextTaskIds: [secret.id] },
        `Context task ${secret.id} isn't visible to you. Space ${vault}`,
        BOB,
      ],
      // Bob can't write to the private list at all.
      [{ listId: h.hidden.id, toUserId: ALICE }, `Space ${vault}`, BOB],
      [{ listId: "ls_missing" }, "List ls_missing not found"],
    ];
    for (const [over, message, by] of refusals) expect(() => h.request(over, by)).toThrow(message);
    expect(() => h.request({ toUserId: "us_nobody" })).not.toThrow(/us_gone/);

    // Contract limits, re-checked by the DO for callers that skipped the route.
    const unparsed = (over: Partial<RequestHandoffInput>) => () =>
      h.ws.requestHandoff({ listId: h.requests.id, toUserId: BOB, title: "T", ask: "A", ...over }, ALICE);
    expect(unparsed({ ask: "" })).toThrow("Invalid handoff request: ask: Describe what you need.");
    expect(unparsed({ contextTaskIds: Array.from({ length: 21 }, (_, i) => `tk_${i}`) })).toThrow(
      "Invalid handoff request: contextTaskIds"
    );

    expect({ tasks: h.count("tasks"), changes: h.count("changes") }).toEqual(before);
  });

  it("refuses a context task the recipient can't see, since their agent couldn't read it", () => {
    const h = seeded();
    const secret = h.task(h.hidden.id, "Secret", {}, ALICE);
    expect(() => h.request({ contextTaskIds: [secret.id] })).toThrow(/Bob can't see/);
  });

  it("accepts private context both ends can see, de-duplicated in order", () => {
    const h = seeded();
    h.ws.setSpaceMembers({ spaceId: h.vault.id, userIds: [OWNER, ALICE, BOB] }, OWNER);
    const secret = h.task(h.hidden.id, "Secret", {}, ALICE);
    const open = h.task(h.requests.id, "Open", {}, ALICE);
    const task = h.request({ contextTaskIds: [secret.id, open.id, secret.id] });
    expect(task.handoff?.contextTaskIds).toEqual([secret.id, open.id]);
  });
});

// ---------------------------------------------------------------------------

describe("replyHandoff: messages", () => {
  it("posts the message as a comment that records how it arrived", () => {
    const { ws, request, reply } = seeded();
    const taskId = request().id;

    const fromBob = reply(taskId, { message: "On it." }, BOB, "api");
    expect(fromBob.comment).toMatchObject({ taskId, authorId: BOB, body: "On it.", via: "api" });
    expect(fromBob.task.handoff?.state).toBe("requested"); // a message alone moves nothing

    reply(taskId, { message: "Thanks!" }, ALICE, "mcp");
    ws.createComment({ taskId, body: "Typed by a person" }, agent(CAROL, "ui"));
    expect(ws.listComments(taskId).map((c) => [c.authorId, c.via])).toEqual([
      [BOB, "api"],
      [ALICE, "mcp"],
      [CAROL, "ui"],
    ]);
  });

  it("wakes a snoozed handoff, exactly like any other comment", () => {
    const { ws, request, reply } = seeded();
    const taskId = request().id;
    ws.updateTask({ taskId, snoozedUntil: clock + 86_400_000 }, BOB);
    expect(reply(taskId, { message: "Back on this" }, BOB).task.snoozedUntil).toBeNull();
  });

  it("refuses a task that is not a handoff", () => {
    const h = seeded();
    const plain = h.task(h.requests.id, "Plain", {}, ALICE);
    expect(() => h.reply(plain.id, { message: "hi" }, ALICE)).toThrow(`Task ${plain.id} is not a handoff`);
    expect(h.ws.listComments(plain.id)).toEqual([]);
  });
});

describe("replyHandoff: who may set which state", () => {
  it("the recipient may set any state, and each change stamps stateChangedAt", () => {
    const { request, reply } = seeded();
    const taskId = request().id;
    for (const state of ["working", "needs_input", "requested", "done", "declined", "working"] as const) {
      tick();
      expect(reply(taskId, { state }, BOB).task.handoff).toMatchObject({ state, stateChangedAt: clock });
    }
  });

  it("the requester may withdraw (declined) and nothing else", () => {
    const { request, stateAfter } = seeded();
    const taskId = request().id;
    for (const state of HandoffState.options.filter((s) => s !== "declined")) {
      expect(() => stateAfter(taskId, { state }, ALICE)).toThrow(
        /As the requester you can only withdraw handoff .* \(state "declined"\), and only while it's still open\. The recipient \(Bob \(us_bob\)\)/
      );
    }
    expect(stateAfter(taskId, { state: "declined" }, ALICE)).toBe("declined");
  });

  it("the requester can't decline a handoff the recipient already finished", () => {
    const { ws, request, reply } = seeded();
    const taskId = request().id;
    reply(taskId, { state: "done", message: "Here you go." }, BOB);
    expect(() => reply(taskId, { state: "declined" }, ALICE)).toThrow(/only while it's still open/);
    expect(ws.getTaskDetail(taskId).task.handoff?.state).toBe("done");
  });

  it("a requester's message on needs_input hands it back as working; nowhere else", () => {
    const { request, reply, stateAfter } = seeded();
    const taskId = request().id;
    reply(taskId, { message: "Which month?", state: "needs_input" }, BOB);
    // The recipient's own follow-up leaves it waiting on the requester.
    expect(stateAfter(taskId, { message: "Also, which site?" }, BOB)).toBe("needs_input");
    tick();
    const answered = reply(taskId, { message: "September, both sites." }, ALICE);
    expect(answered.task.handoff).toMatchObject({ state: "working", stateChangedAt: clock });
    expect(answered.comment?.body).toBe("September, both sites.");
    // On a working handoff the requester's message changes nothing.
    expect(stateAfter(taskId, { message: "No rush." }, ALICE)).toBe("working");
  });

  it("refuses anyone who is neither recipient, requester, owner nor admin", () => {
    const { ws, request, reply } = seeded();
    const taskId = request().id;
    for (const input of [{ message: "me too" }, { state: "done" as const }]) {
      expect(() => reply(taskId, input, CAROL)).toThrow(
        /Only handoff .*'s recipient \(Bob \(us_bob\)\) or requester \(Alice \(us_alice\)\) can reply/
      );
    }
    expect(ws.listComments(taskId)).toEqual([]);
  });

  it("owners and admins may set any state", () => {
    const { request, stateAfter } = seeded();
    const taskId = request().id;
    expect(stateAfter(taskId, { state: "working" }, OWNER)).toBe("working");
    expect(stateAfter(taskId, { state: "done" }, ADMIN)).toBe("done");
  });

  it("the recipient is the CURRENT assignee: reassigning hands the role over", () => {
    const { ws, request, stateAfter } = seeded();
    const taskId = request().id;
    ws.updateTask({ taskId, assigneeId: CAROL }, ALICE);
    expect(stateAfter(taskId, { state: "working" }, CAROL)).toBe("working");
    expect(() => stateAfter(taskId, { state: "done" }, BOB)).toThrow(/Only handoff/);
  });

  it("validates before writing: a refused state change posts no comment", () => {
    const { ws, request, reply, count } = seeded();
    const taskId = request().id;
    const changesBefore = count("changes");
    expect(() => reply(taskId, { message: "Done!", state: "done" }, ALICE)).toThrow(/only withdraw/);
    expect(ws.listComments(taskId)).toEqual([]);
    expect(count("changes")).toBe(changesBefore);
  });

  it("an unchanged state is a no-op: no delta, no audit, the old stateChangedAt", () => {
    const { request, reply, count, audit } = seeded();
    const taskId = request().id;
    const stamped = reply(taskId, { state: "working" }, BOB).task.handoff!.stateChangedAt;
    const changesBefore = count("changes");
    tick();
    const { task: after, comment } = reply(taskId, { state: "working" }, BOB);
    expect(comment).toBeNull();
    expect(after.handoff?.stateChangedAt).toBe(stamped);
    expect(count("changes")).toBe(changesBefore);
    expect(audit(taskId, "handoff.state")).toEqual([{ from: "requested", to: "working" }]);
  });
});

describe("replyHandoff: the task follows the state", () => {
  it("done closes the task; going back to an open state reopens it", () => {
    const { request, reply, statusName, audit } = seeded();
    const taskId = request().id;
    tick();
    const done = reply(taskId, { message: "Here's the table.", state: "done" }, BOB).task;
    expect(statusName(taskId)).toBe("Done");
    expect(done).toMatchObject({ closedAt: clock, handoff: { state: "done" } });

    const reopened = reply(taskId, { state: "working" }, BOB).task;
    expect(statusName(taskId)).toBe("To Do");
    expect(reopened.closedAt).toBeNull();

    expect(audit(taskId, "handoff.state")).toEqual([
      { from: "requested", to: "done" },
      { from: "done", to: "working" },
    ]);
  });

  it("declined closes too, and done -> declined leaves an already-closed task alone", () => {
    const { request, reply, statusName, taskDeltas } = seeded();
    const withdrawn = request();
    reply(withdrawn.id, { state: "declined" }, ALICE);
    expect(statusName(withdrawn.id)).toBe("Done");

    const other = request();
    const { closedAt } = reply(other.id, { state: "done" }, BOB).task;
    expect(closedAt).toBe(clock);
    tick();
    expect(reply(other.id, { state: "declined" }, BOB).task.closedAt).toBe(closedAt);
    expect(taskDeltas(other.id).at(-1)?.data).not.toHaveProperty("statusId");
  });

  it("uses the list's own closed and open statuses, whatever they are called", () => {
    const h = seeded();
    const custom = h.list(h.ops.id, "Custom", [
      { name: "Inbox", color: "#999", type: "open" },
      { name: "Doing", color: "#36f", type: "custom" },
      { name: "Shipped", color: "#0a0", type: "closed" },
    ]);
    const taskId = h.request({ listId: custom.id }).id;
    h.ws.updateTask({ taskId, status: "Doing" }, BOB);
    h.reply(taskId, { state: "done" }, BOB);
    expect(h.statusName(taskId)).toBe("Shipped");
    h.reply(taskId, { state: "needs_input" }, BOB);
    expect(h.statusName(taskId)).toBe("Inbox");
  });
});

describe("deltas carry handoff only when it changes", () => {
  it("a state change is one task update with the whole new handoff and the status move", () => {
    const { request, reply, taskDeltas } = seeded();
    const taskId = request().id;
    reply(taskId, { state: "done" }, BOB);
    const deltas = taskDeltas(taskId);
    // Exactly one update for the state change (create + this one).
    expect(deltas.map((d) => d.op)).toEqual(["create", "update"]);
    expect(deltas[1]?.data).toMatchObject({
      statusId: expect.any(String),
      closedAt: clock,
      handoff: { requestedBy: ALICE, state: "done", returnFormat: null, contextTaskIds: [], stateChangedAt: clock },
    });
  });

  it("an ordinary update to a handoff task leaves handoff out of the patch", () => {
    const { ws, request, taskDeltas } = seeded();
    const taskId = request().id;
    ws.updateTask({ taskId, title: "Renamed", priority: "high" }, BOB);
    expect(Object.keys(taskDeltas(taskId).at(-1)?.data ?? {}).sort()).toEqual(["priority", "title", "updatedAt"]);
    ws.moveTask({ taskId, status: "In Progress" }, BOB);
    expect(taskDeltas(taskId).at(-1)?.data).not.toHaveProperty("handoff");
  });
});

// ---------------------------------------------------------------------------

describe("listHandoffs", () => {
  it("incoming is what's assigned to me, outgoing what I filed, newest state change first", () => {
    const { request, reply, handoffs } = seeded();
    const first = request({ title: "First" });
    tick();
    const second = request({ title: "Second" });
    tick();
    const fromBob = request({ title: "Bob asks Alice", toUserId: ALICE }, BOB);
    tick();
    reply(first.id, { state: "working" }, BOB); // first is now the newest change

    expect(handoffs(BOB)).toEqual([first.id, second.id]);
    expect(handoffs(ALICE)).toEqual([fromBob.id]);
    expect(handoffs(ALICE, { direction: "outgoing" })).toEqual([first.id, second.id]);
    expect(handoffs(BOB, { direction: "outgoing" })).toEqual([fromBob.id]);
    expect(handoffs(CAROL)).toEqual([]);
  });

  it("defaults to the open states; naming terminal states returns the closed tasks", () => {
    const { ws, request, reply, handoffs } = seeded();
    const open = request({ title: "Open" });
    tick();
    const done = request({ title: "Done" });
    reply(done.id, { state: "done" }, BOB);
    tick();
    const declined = request({ title: "Declined" });
    reply(declined.id, { state: "declined" }, ALICE);

    expect(handoffs(BOB)).toEqual([open.id]);
    expect(handoffs(BOB, { states: ["done"] })).toEqual([done.id]);
    expect(handoffs(BOB, { states: ["done", "declined"] })).toEqual([declined.id, done.id]);
    expect(handoffs(BOB, { states: ["requested", "done"] })).toEqual([done.id, open.id]);
    expect(ws.getTaskDetail(done.id).task.closedAt).not.toBeNull();
  });

  it("closing a handoff task by hand marks it done, and reopening it puts it back to working", () => {
    const { ws, request, handoffs } = seeded();
    const taskId = request({ title: "Closed by hand" }).id;

    const done = ws.updateTask({ taskId, status: "Done" }, BOB);
    expect(done.handoff?.state).toBe("done");
    expect(handoffs(BOB)).toEqual([]);
    expect(handoffs(ALICE, { direction: "outgoing", states: ["done"] })).toEqual([taskId]);

    tick();
    const reopened = ws.moveTask({ taskId, status: "To Do" }, BOB);
    expect(reopened.handoff?.state).toBe("working");
    expect(reopened.handoff?.stateChangedAt).toBeGreaterThan(done.handoff!.stateChangedAt);
    expect(handoffs(BOB)).toEqual([taskId]);
  });

  it("honours the limit", () => {
    const { request, handoffs } = seeded();
    const filed = [0, 1, 2, 3].map((i) => {
      tick();
      return request({ title: `Ask ${i}` }).id;
    });
    expect(handoffs(BOB, { limit: 2 })).toEqual([filed[3], filed[2]]);
  });

  it("only returns handoffs in spaces the caller can still see", () => {
    const h = seeded();
    const hidden = h.request({ listId: h.hidden.id, toUserId: OWNER });
    tick();
    const visible = h.request({ toUserId: OWNER });
    expect(h.handoffs(ALICE, { direction: "outgoing" })).toEqual([visible.id, hidden.id]);

    // Alice loses the private space: her own request there drops out of her list.
    h.ws.setSpaceMembers({ spaceId: h.vault.id, userIds: [OWNER] }, OWNER);
    expect(h.handoffs(ALICE, { direction: "outgoing" })).toEqual([visible.id]);
    // The owner sees everything.
    expect(h.handoffs(OWNER)).toEqual([visible.id, hidden.id]);
  });

  it("ignores ordinary tasks entirely", () => {
    const h = seeded();
    h.task(h.requests.id, "Plain", { assigneeId: BOB }, ALICE);
    expect(h.handoffs(BOB)).toEqual([]);
  });
});
