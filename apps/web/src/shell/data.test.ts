import { afterEach, beforeEach, describe, expect, it } from "vitest";
import type { Subtask } from "@flow/shared";
import { flush, lists, putSubtask, putTask, type StoreTask } from "../store/state.js";
import { assignedOutBy, myOpenSubtasks, myOpenTasks, waitingOnOthersTasks, workOf } from "./data.js";
import { AVERY, BLAKE, fakeList, fakeSubtask, fakeTask, resetStore } from "./testkit.js";

const NOW = 1_800_000_000_000;

function seed(tasks: StoreTask[], subtasks: Subtask[] = []): void {
  tasks.forEach(putTask);
  subtasks.forEach(putSubtask);
  flush();
}

beforeEach(() => {
  lists.value = [fakeList()];
});

afterEach(resetStore);

describe("assignedOutBy", () => {
  it("returns only open work currently delegated by the viewer", () => {
    seed(
      [
        fakeTask({ id: "tk_keep", title: "Keep", dueDate: NOW + 1_000 }),
        fakeTask({ id: "tk_self", title: "Self", assigneeId: AVERY.id }),
        fakeTask({ id: "tk_other", title: "Other assigner", assignedBy: BLAKE.id }),
        fakeTask({ id: "tk_closed", title: "Closed", statusId: "st_done" }),
        fakeTask({ id: "tk_parent", title: "Parent" }),
      ],
      [
        fakeSubtask({ id: "sb_keep", taskId: "tk_parent", title: "Delegated step", dueDate: NOW }),
        fakeSubtask({ id: "sb_done", taskId: "tk_parent", title: "Done step", done: true }),
      ]
    );

    expect(assignedOutBy(AVERY.id).map((item) => workOf(item).id)).toEqual(["sb_keep", "tk_keep", "tk_parent"]);
  });
});

describe("ballHolder routing in myOpenTasks, assignedOutBy, and waitingOnOthersTasks", () => {
  it("routes tasks to the ball holder and moves handed-off owned tasks to waitingOnOthersTasks", () => {
    const mine = { assigneeId: AVERY.id };
    seed([
      fakeTask({ id: "tk_owned_active", title: "Mine", ...mine }),
      fakeTask({ id: "tk_owned_legacy", title: "Legacy cache", ...mine, waitingOn: undefined as unknown as null }),
      fakeTask({ id: "tk_owned_waiting", title: "Ball on Blake", ...mine, waitingOn: BLAKE.id }),
      fakeTask({ id: "tk_blake_my_turn", title: "Blake task my turn", waitingOn: AVERY.id }),
      fakeTask({ id: "tk_blake_delegated", title: "Blake delegated" }),
    ]);

    expect(myOpenTasks(AVERY.id).map((t) => t.id).sort()).toEqual(["tk_blake_my_turn", "tk_owned_active", "tk_owned_legacy"]);
    expect(waitingOnOthersTasks(AVERY.id).map((t) => t.id)).toEqual(["tk_owned_waiting"]);
    expect(assignedOutBy(AVERY.id).map((item) => workOf(item).id)).toEqual(["tk_blake_delegated"]);
  });
});

describe("myOpenSubtasks", () => {
  const parent = fakeTask({ id: "tk_parent", title: "Parent" });
  const mine = (title: string, over: Partial<Subtask> = {}): Subtask =>
    fakeSubtask({ id: `sb_${title}`, taskId: parent.id, title, assigneeId: AVERY.id, ...over });
  const titles = (): string[] => myOpenSubtasks(AVERY.id).map((x) => x.subtask.title);

  it("returns my undone subtasks on open parents, due date then title", () => {
    seed(
      [parent],
      [mine("b no due"), mine("later", { dueDate: 2000 }), mine("sooner", { dueDate: 1000 }), mine("a no due")]
    );
    expect(titles()).toEqual(["sooner", "later", "a no due", "b no due"]);
    expect(myOpenSubtasks(AVERY.id).every((x) => x.parent.id === parent.id)).toBe(true);
  });

  it("excludes done subtasks, other people's subtasks, and unassigned ones", () => {
    seed(
      [parent],
      [
        mine("mine"),
        mine("done", { done: true }),
        mine("theirs", { assigneeId: BLAKE.id }),
        mine("nobody's", { assigneeId: null }),
      ]
    );
    expect(titles()).toEqual(["mine"]);
  });

  it("excludes subtasks whose parent is closed or missing from the store", () => {
    seed(
      [parent, fakeTask({ id: "tk_closed", title: "Closed", statusId: "st_done" })],
      [
        mine("on open parent"),
        mine("on closed parent", { taskId: "tk_closed" }),
        mine("orphan", { taskId: "tk_gone" }),
      ]
    );
    expect(titles()).toEqual(["on open parent"]);
  });

  it.each([null, undefined])("returns nothing for a missing user id (%s)", (meId) => {
    seed([parent], [mine("mine")]);
    expect(myOpenSubtasks(meId)).toEqual([]);
  });
});
