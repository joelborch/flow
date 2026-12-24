import { describe, expect, it } from "vitest";
import { MoveTaskInput, type SearchTasksInput, UpdateTaskInput } from "@flow/shared";
import { queryViews } from "./query.js";
import { OWNER, ids, seedWorkspace } from "./testkit.js";

const BLAKE = "us_blake";
const CASEY = "us_casey";

/** One list, and the owner and Blake (an admin) passing the ball between them. */
function seeded() {
  const h = seedWorkspace({ users: { [BLAKE]: "admin", [CASEY]: "member" } });
  const { ws } = h;
  const list = h.list(h.space("Eng").id, "Sprint");
  /** The owner's task, unless told otherwise. */
  const task = (title: string, over: Parameters<typeof h.task>[2] = {}) =>
    h.task(list.id, title, { assigneeId: OWNER, ...over });
  const update = (taskId: string, change: Omit<UpdateTaskInput, "taskId">, by = OWNER) =>
    ws.updateTask(UpdateTaskInput.parse({ taskId, ...change }), by);
  const moveTo = (taskId: string, status: string) => ws.moveTask(MoveTaskInput.parse({ taskId, status }), OWNER);
  const requestNumbers = () =>
    ws.requestHandoff(
      { listId: list.id, toUserId: BLAKE, title: "Pull the numbers", ask: "Sessions by page, please." },
      OWNER
    );

  const turnEmails = () => h.queued("email").filter((p) => p.ruleId === "notify:turn_passed_to_me");
  const emailsTo = (address: string) => h.queued("email").filter((p) => p.to.includes(address));
  const tasksView = <R>(columns: string) =>
    h.rows<R>(`WITH tasks_v AS (${queryViews(null).tasks_v}) SELECT ${columns} FROM tasks_v ORDER BY title`);

  return { ...h, list, task, update, moveTo, requestNumbers, turnEmails, emailsTo, tasksView };
}

describe("waitingOn (ball in court)", () => {
  it("persists waitingOn on create and update independently of assigneeId", () => {
    const { ws, task, update, tasksView } = seeded();

    const created = task("Review PR", { waitingOn: BLAKE });
    expect(created).toMatchObject({ assigneeId: OWNER, waitingOn: BLAKE });
    expect(tasksView("waiting_on, waiting_on_name")).toEqual([{ waiting_on: BLAKE, waiting_on_name: "Blake" }]);

    expect(update(created.id, { waitingOn: OWNER }, BLAKE)).toMatchObject({ assigneeId: OWNER, waitingOn: OWNER });
    expect(update(created.id, { waitingOn: null }).waitingOn).toBeNull();
    expect(ws.getSnapshot(OWNER).tasks).toEqual([expect.objectContaining({ id: created.id, waitingOn: null })]);
  });

  it("rejects unknown waitingOn user ids", () => {
    const { task } = seeded();
    expect(() => task("Bad handoff", { waitingOn: "us_nonexistent" })).toThrow(/Unknown waitingOn "us_nonexistent"/);
  });

  it("emails the person the ball lands on, and nobody else", () => {
    const { task, update, turnEmails } = seeded();
    const { id } = task("Review PR");

    update(id, { waitingOn: BLAKE });
    const toBlake = expect.objectContaining({ to: ["blake@example.com"], subject: "Your turn: Review PR" });
    expect(turnEmails()).toEqual([toBlake]);

    // Taking the ball yourself, or clearing it, tells no one.
    update(id, { waitingOn: OWNER });
    update(id, { waitingOn: null });
    expect(turnEmails()).toHaveLength(1);

    // Passed back by Blake: the owner is told.
    update(id, { waitingOn: OWNER }, BLAKE);
    expect(turnEmails()).toEqual([toBlake, expect.objectContaining({ to: ["owner@example.com"] })]);
  });

  it("sends one email, not two, when the same change assigns and passes the ball", () => {
    const { task, update, queued } = seeded();
    const { id } = task("Draft copy", { assigneeId: null });
    update(id, { assigneeId: BLAKE, waitingOn: BLAKE });
    expect(queued("email").map((p) => p.ruleId)).toEqual(["notify:assigned_to_me"]);
  });

  it("respects the recipient's assignment preference", () => {
    const { ws, task, update, turnEmails } = seeded();
    ws.setNotificationPrefs(BLAKE, { assigned_to_me: false });
    update(task("Quiet one").id, { waitingOn: BLAKE });
    expect(turnEmails()).toHaveLength(0);
  });

  it("clears the turn when a task closes, by update or by move, and keeps it clear on reopen", () => {
    const { task, update, moveTo, turnEmails } = seeded();
    const viaUpdate = task("Close by update", { waitingOn: BLAKE });
    const closed = update(viaUpdate.id, { status: "Done" });
    expect(closed.closedAt).not.toBeNull();
    expect(closed.waitingOn).toBeNull();
    expect(update(viaUpdate.id, { status: "To Do" }).waitingOn).toBeNull();

    const viaMove = task("Close by move", { waitingOn: BLAKE });
    expect(moveTo(viaMove.id, "Done").waitingOn).toBeNull();

    // Closing and passing the ball in one change: the close wins, and no one is emailed.
    const both = task("Both at once");
    const before = turnEmails().length;
    expect(update(both.id, { status: "Done", waitingOn: BLAKE }).waitingOn).toBeNull();
    // A turn can't be set on a task that is already closed.
    expect(update(both.id, { waitingOn: BLAKE }).waitingOn).toBeNull();
    expect(turnEmails()).toHaveLength(before);

    // A task created closed is nobody's turn.
    expect(task("Born closed", { status: "Done", waitingOn: BLAKE }).waitingOn).toBeNull();
  });

  it("lets a handoff's state set the turn: recipient, then requester on needs_input, then back", () => {
    const { ws, requestNumbers, moveTo, turnEmails } = seeded();
    const handoff = requestNumbers();
    expect(handoff.waitingOn).toBe(BLAKE);
    // Filing it sent the assignment email, not a second "your turn" one.
    expect(turnEmails()).toHaveLength(0);

    const asked = ws.replyHandoff({ taskId: handoff.id, state: "needs_input", message: "Which date range?" }, BLAKE);
    expect(asked.task.waitingOn).toBe(OWNER);
    expect(turnEmails().at(-1)?.to).toEqual(["owner@example.com"]);

    // The requester answering hands it back as "working".
    const answered = ws.replyHandoff({ taskId: handoff.id, message: "Last 90 days." }, OWNER);
    expect(answered.task).toMatchObject({ waitingOn: BLAKE, handoff: { state: "working" } });

    const done = ws.replyHandoff({ taskId: handoff.id, state: "done", message: "Attached." }, BLAKE);
    expect(done.task.closedAt).not.toBeNull();
    expect(done.task.waitingOn).toBeNull();

    // Reopening a finished handoff by hand puts it back on the recipient.
    expect(moveTo(handoff.id, "To Do")).toMatchObject({ waitingOn: BLAKE, handoff: { state: "working" } });
  });

  it("clears a turn left on someone else when an ordinary task is reassigned", () => {
    const { task, update } = seeded();
    const { id } = task("Call list", { waitingOn: BLAKE });
    expect(update(id, { assigneeId: CASEY }).waitingOn).toBeNull();
    // Reassigning and naming a turn in the same change keeps the named turn.
    expect(update(id, { assigneeId: OWNER, waitingOn: BLAKE }).waitingOn).toBe(BLAKE);
    // A change that doesn't touch the assignee leaves the turn alone.
    expect(update(id, { title: "Call list v2" }).waitingOn).toBe(BLAKE);
  });

  it("posts a turn note as a comment and quotes it in one email, not two", () => {
    const { ws, task, update, turnEmails, emailsTo } = seeded();
    const { id } = task("Landing page");

    update(id, { waitingOn: BLAKE, turnNote: "Please QA the mobile layout." });
    expect(ws.getTaskDetail(id).comments.map((c) => c.body)).toEqual(["Please QA the mobile layout."]);
    expect(turnEmails()).toHaveLength(1);
    expect(turnEmails()[0]?.body).toContain("> Please QA the mobile layout.");
    // Blake reads the note in the turn email; no separate comment email reaches him.
    expect(emailsTo("blake@example.com").map((p) => p.ruleId)).toEqual(["notify:turn_passed_to_me"]);

    // With turn emails switched off, the note still reaches its reader as a comment email.
    ws.setNotificationPrefs(OWNER, { assigned_to_me: false });
    update(id, { waitingOn: OWNER, turnNote: "Two spacing bugs, listed below." }, BLAKE);
    expect(emailsTo("owner@example.com").map((p) => p.ruleId)).toEqual(["notify:comment_on_my_task"]);
  });

  it("refuses a turn note that has no pass to go with", () => {
    const { ws, task, update } = seeded();
    const { id } = task("Notes only", { waitingOn: BLAKE });
    expect(() => update(id, { turnNote: "FYI" })).toThrow(/already on us_blake/);
    expect(() => update(id, { waitingOn: null, turnNote: "FYI" })).toThrow(/turnNote needs waitingOn/);
    // Nothing was written by the refused updates.
    expect(ws.getTaskDetail(id)).toMatchObject({ comments: [], task: { waitingOn: BLAKE } });
  });

  it("sends the requester one email when a handoff reply asks for input", () => {
    const { ws, requestNumbers, sendBatch, emailsTo } = seeded();
    const handoff = requestNumbers();
    sendBatch.mockClear();
    ws.replyHandoff({ taskId: handoff.id, state: "needs_input", message: "Which date range?" }, BLAKE);
    const toRequester = emailsTo("owner@example.com");
    expect(toRequester.map((p) => p.ruleId)).toEqual(["notify:turn_passed_to_me"]);
    expect(toRequester[0]?.body).toContain("> Which date range?");
  });

  it("finds tasks by whose turn it is, not only by who owns them", () => {
    const { ws, task, tasksView } = seeded();
    const mine = task("Mine, my turn");
    const passedAway = task("Mine, Blake's turn", { waitingOn: BLAKE });
    const passedToMe = task("Blake's, my turn", { assigneeId: BLAKE, waitingOn: OWNER });

    const search = (filter: Partial<SearchTasksInput>) =>
      ws.searchTasks({ includeClosed: false, limit: 50, ...filter }, OWNER).tasks;
    expect(ids(search({ turnOf: OWNER }))).toEqual(ids([mine, passedToMe]));
    // Search rows carry the turn, so a list can show it without a second read.
    expect(search({ turnOf: BLAKE })).toEqual([expect.objectContaining({ id: passedAway.id, waitingOn: BLAKE })]);
    expect(ids(search({ assigneeId: OWNER }))).toEqual(ids([mine, passedAway]));

    expect(tasksView("id, turn_user_id, turn_user_name")).toEqual([
      { id: passedToMe.id, turn_user_id: OWNER, turn_user_name: "Owner" },
      { id: passedAway.id, turn_user_id: BLAKE, turn_user_name: "Blake" },
      { id: mine.id, turn_user_id: OWNER, turn_user_name: "Owner" },
    ]);
  });
});
