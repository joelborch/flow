// @vitest-environment happy-dom
import { act } from "preact/test-utils";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { api } from "../lib/api.js";
import { demoTaskDetail } from "../lib/demo.js";
import { devSnapshot } from "../lib/dev-snapshot.js";
import { closeTask, openList, openTaskId } from "../shell/nav.js";
import { mountEach, root, show } from "../shell/testkit.js";
import { invalidateBootCache } from "../store/apply.js";
import { applyDeltas, hydrate, me, tasks } from "../store/index.js";
import { clearFilters } from "./filters.js";
import { Board } from "./index.js";

const snapshot = devSnapshot(2);
const list = snapshot.lists[0]!;
const user = snapshot.users[0]!;
const cards = ["a", "b", "c"].map((id, position) => ({
  ...snapshot.tasks[0]!, id, position, listId: list.id, statusId: list.statuses[0]!.id,
  snoozedUntil: null, assigneeId: null,
}));
mountEach();

beforeEach(() => {
  openList(list.spaceId, list.id);
  me.value = user;
  hydrate({ ...snapshot, tasks: cards, subtasks: [] });
  vi.spyOn(api, "updateTask").mockImplementation(async ({ taskId, assigneeId }) => ({
    ...demoTaskDetail(tasks.peek().get(taskId)!, [], snapshot.users).task,
    assigneeId: assigneeId ?? null,
  }));
  show(<Board listId={list.id} />);
  const first = card("a");
  first.dispatchEvent(new PointerEvent("pointerenter", { pointerType: "mouse" }));
  first.dispatchEvent(new PointerEvent("pointerleave", { pointerType: "mouse" }));
  first.focus();
});

afterEach(() => {
  closeTask();
  clearFilters();
  invalidateBootCache();
  vi.restoreAllMocks();
});

function card(id: string): HTMLElement {
  return root.querySelector<HTMLElement>(`[data-task-id="${id}"]`)!;
}

function press(key: string) {
  return act(() => {
    document.activeElement!.dispatchEvent(new KeyboardEvent("keydown", { key, bubbles: true, cancelable: true }));
  });
}

function tabToSecond() {
  // happy-dom doesn't perform Tab's default focus traversal.
  card("b").focus();
}

it.each([
  { target: "the tabbed-to card, though another was hovered", moves: [], opens: "b" },
  { target: "the card J moves to from Tab focus", moves: ["j"], opens: "c" },
])("opens only $target", async ({ moves, opens }) => {
  tabToSecond();
  for (const key of moves) await press(key);
  const push = vi.spyOn(history, "pushState");
  await press("Enter");
  expect(openTaskId.value).toBe(opens);
  expect(push).toHaveBeenCalledTimes(1);
});

it("keeps the keyboard target in sync when a live edit brings a card into the search results", async () => {
  const search = root.querySelector<HTMLInputElement>('input[type="search"]')!;
  await act(() => {
    search.value = "incoming edit";
    search.dispatchEvent(new Event("input", { bubbles: true }));
  });
  expect(root.querySelector("[data-task-id]")).toBeNull();
  await act(() => applyDeltas([{
    seq: snapshot.seq + 1, entity: "task", op: "update", id: "b",
    data: { title: "Incoming edit" }, actorUserId: "us_other", at: Date.now(),
  }]));
  const visible = root.querySelectorAll<HTMLElement>("[data-task-id]");
  expect(visible).toHaveLength(1);
  expect(visible[0]!.textContent).toContain("Incoming edit");
  visible[0]!.focus();
  await press("Enter");
  expect(openTaskId.value).toBe("b");
});

it("assigns the tabbed-to card when there is no selection", async () => {
  tabToSecond();
  await press("i");
  expect(api.updateTask).toHaveBeenCalledExactlyOnceWith({ taskId: "b", assigneeId: user.id });
});

it("keeps explicit selection for I while Enter follows focus", async () => {
  await press("x");
  tabToSecond();
  await press("I");
  expect(api.updateTask).toHaveBeenCalledExactlyOnceWith({ taskId: "a", assigneeId: user.id });
  await press("Enter");
  expect(openTaskId.value).toBe("b");
});

it.each(["Enter", " "])("keeps %j activation after Escape clears the highlight", async (key) => {
  tabToSecond();
  await press("Escape");
  await press(key);
  expect(openTaskId.value).toBe("b");
});

it.each(["Add task", "link"])("leaves Enter to the focused %s after leaving a card", async (control) => {
  const link = document.createElement("a");
  link.href = "#help";
  root.append(link);
  const add = root.querySelector<HTMLButtonElement>('button[aria-label^="Add task to"]')!;
  const target = control === "link" ? link : add;
  target.focus();
  expect(document.activeElement).toBe(target);
  const enter = new KeyboardEvent("keydown", { key: "Enter", bubbles: true, cancelable: true });
  await act(() => { target.dispatchEvent(enter); });
  expect(enter.defaultPrevented).toBe(false);
  expect(openTaskId.value).toBeNull();
});
