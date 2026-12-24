import { beforeEach, describe, expect, it, vi } from "vitest";
import type { Delta, Subtask, Task, TaskDetail } from "@flow/shared";

vi.mock("../lib/api.js", () => ({
  api: { taskDetail: vi.fn() },
}));

import { api } from "../lib/api.js";
import { fakeList, fakeSubtask, fakeTask } from "../shell/testkit.js";
import { applyDeltas, hydrate } from "./apply.js";
import { comments, getSubtask, lists, statusById, subtasks, taskIndex } from "./state.js";

const taskDetail = vi.mocked(api.taskDetail);

const LIST = fakeList();

function task(id: string, patch: Partial<Task> = {}): Task {
  return {
    ...fakeTask({ id, title: `Task ${id}` }),
    description: "",
    startDate: null,
    createdBy: "us_1",
    closedAt: null,
    clickupId: null,
    ...patch,
  };
}

function subtask(id: string, taskId: string): Subtask {
  return fakeSubtask({ id, taskId, title: `Subtask ${id}` });
}

function detail(t: Task, extra: Partial<TaskDetail> = {}): TaskDetail {
  return { task: t, subtasks: [], comments: [], attachments: [], emailReplyTo: null, emailReplySubject: null, ...extra };
}

let seq: number;
function delta(entity: Delta["entity"], op: Delta["op"], id: string, data: object | null): Delta {
  return { seq: ++seq, entity, op, id, data: data as Delta["data"], actorUserId: "us_2", at: 0 };
}

function apply(...args: Parameters<typeof delta>): void {
  applyDeltas([delta(...args)]);
}

/** Let the background fetch and its `.then` chain settle. */
async function settle(): Promise<void> {
  for (let i = 0; i < 5; i++) await Promise.resolve();
}

/** Holds every detail fetch open until its id is answered. */
function holdFetches() {
  const waiting = new Map<string, (d: TaskDetail) => void>();
  taskDetail.mockImplementation((id) => new Promise((r) => waiting.set(id, r)));
  return async (answer: TaskDetail) => {
    waiting.get(answer.task.id)!(answer);
    await settle();
  };
}

function snapshot(over: Partial<Parameters<typeof hydrate>[0]>): void {
  hydrate({ seq, spaces: [], lists: [LIST], tasks: [], subtasks: [], users: [], automationRules: [], ...over });
}

beforeEach(() => {
  taskDetail.mockReset();
  seq = 10;
  snapshot({
    tasks: [{ ...fakeTask({ id: "tk_known", title: "Task tk_known" }), hasDescription: false }],
    subtasks: [subtask("sb_known", "tk_known")],
  });
});

describe("task deltas", () => {
  it("inserts a task on create", () => {
    apply("task", "create", "tk_new", task("tk_new"));
    expect(taskIndex.get("tk_new")?.title).toBe("Task tk_new");
    expect(taskDetail).not.toHaveBeenCalled();
  });

  it("merges an update into a task it holds", () => {
    apply("task", "update", "tk_known", { statusId: "st_done", updatedAt: 5 });
    const t = taskIndex.get("tk_known");
    expect(t?.statusId).toBe("st_done");
    expect(t?.title).toBe("Task tk_known");
    expect(t?.listId).toBe(LIST.id);
    expect(taskDetail).not.toHaveBeenCalled();
  });

  it("never inserts a partial row for an update to an unknown id", async () => {
    taskDetail.mockRejectedValue(Object.assign(new Error("not found"), { status: 404 }));
    apply("task", "update", "tk_old", { statusId: "st_open", updatedAt: 5 });
    expect(taskIndex.has("tk_old")).toBe(false);
    await settle();
    // A 404/403 (private or gone) is swallowed and still inserts nothing.
    expect(taskIndex.has("tk_old")).toBe(false);
    expect(taskDetail).toHaveBeenCalledWith("tk_old", { authRedirect: false });
  });

  it("fetches an unknown task whole and replays updates that raced the fetch", async () => {
    const answer = holdFetches();

    apply("task", "update", "tk_old", { statusId: "st_open", updatedAt: 5 });
    apply("task", "update", "tk_old", { title: "Renamed", updatedAt: 6 });
    // One fetch per id, however many updates arrive while it is out.
    expect(taskDetail).toHaveBeenCalledTimes(1);
    expect(taskIndex.has("tk_old")).toBe(false);

    // The server answered from before the rename landed.
    await answer(
      detail(task("tk_old", { title: "Original", statusId: "st_open", updatedAt: 5 }), {
        subtasks: [subtask("sb_old", "tk_old")],
      })
    );

    const t = taskIndex.get("tk_old");
    expect(t?.title).toBe("Renamed");
    expect(t?.listId).toBe(LIST.id);
    expect(t?.updatedAt).toBe(6);
    expect(subtasks.value.get("tk_old")?.map((s) => s.id)).toEqual(["sb_old"]);
    expect(comments.value.get("tk_old")).toEqual([]);
  });

  it("drops the fetched task when it was deleted while the fetch was out", async () => {
    const answer = holdFetches();
    apply("task", "update", "tk_old", { statusId: "st_done" });
    apply("task", "delete", "tk_old", null);
    await answer(detail(task("tk_old")));
    expect(taskIndex.has("tk_old")).toBe(false);
  });

  it("runs at most four fetches at once and starts the next as one finishes", async () => {
    const answer = holdFetches();
    const ids = ["tk_a", "tk_b", "tk_c", "tk_d", "tk_e", "tk_f"];
    applyDeltas(ids.map((id) => delta("task", "update", id, { title: "x" })));
    expect(taskDetail).toHaveBeenCalledTimes(4);

    await answer(detail(task("tk_a")));
    expect(taskDetail).toHaveBeenCalledTimes(5);

    for (const id of ids.slice(1)) await answer(detail(task(id)));
    expect(taskDetail).toHaveBeenCalledTimes(6);
    expect(ids.every((id) => taskIndex.has(id))).toBe(true);
  });

  it("discards an answer to a fetch that a fresh snapshot superseded", async () => {
    const answer = holdFetches();
    apply("task", "update", "tk_old", { statusId: "st_open" });
    // A resync snapshot lands (say it just revoked access to tk_old's space).
    snapshot({ seq: 50 });
    await answer(detail(task("tk_old")));
    expect(taskIndex.has("tk_old")).toBe(false);
  });

  it("drops a task still closed beyond the snapshot window, but adopts one reopened", async () => {
    const longAgo = Date.now() - 90 * 24 * 60 * 60 * 1000;
    taskDetail.mockImplementation(async (id: string) =>
      detail(task(id, { statusId: "st_done", closedAt: longAgo }))
    );
    apply("task", "update", "tk_archived", { tags: ["x"] });
    await settle();
    expect(taskIndex.has("tk_archived")).toBe(false);

    apply("task", "update", "tk_reopened", { statusId: "st_open", closedAt: null });
    await settle();
    expect(taskIndex.get("tk_reopened")?.statusId).toBe("st_open");
  });

  it("ignores a fetched answer that is not a whole task", async () => {
    taskDetail.mockResolvedValue({ task: { id: "tk_old" } } as unknown as TaskDetail);
    apply("task", "update", "tk_old", { statusId: "st_done" });
    await settle();
    expect(taskIndex.has("tk_old")).toBe(false);
  });
});

describe("subtask deltas", () => {
  it("inserts on create", () => {
    apply("subtask", "create", "sb_new", subtask("sb_new", "tk_known"));
    expect(getSubtask("sb_new")?.title).toBe("Subtask sb_new");
  });

  it("merges an update into a subtask it holds", () => {
    apply("subtask", "update", "sb_known", { done: true });
    expect(getSubtask("sb_known")).toMatchObject({ done: true, title: "Subtask sb_known" });
  });

  it("ignores an update for an unknown id", () => {
    apply("subtask", "update", "sb_ghost", { done: true });
    expect(getSubtask("sb_ghost")).toBeUndefined();
  });
});

describe("row deltas (lists and friends)", () => {
  it("ignores an update for an unknown list instead of inserting one with no statuses", () => {
    apply("list", "update", "ls_ghost", { name: "Renamed" });
    expect(lists.value.map((l) => l.id)).toEqual([LIST.id]);
    // The derived status map is what used to throw on a statuses-less list.
    expect(() => statusById.value).not.toThrow();
  });

  it("inserts a list on create and merges a later update", () => {
    apply("list", "create", "ls_2", fakeList({ id: "ls_2", name: "Second", position: 1 }));
    apply("list", "update", "ls_2", { name: "Renamed" });
    const l = lists.value.find((x) => x.id === "ls_2");
    expect(l?.name).toBe("Renamed");
    expect(l?.statuses).toHaveLength(2);
  });
});
