import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { UpdateTaskInput } from "@flow/shared";
import { offerUndo, toasts, undoLast } from "../lib/toast.js";
import { undoInputFor } from "./mutations.js";
import type { StoreTask } from "./state.js";

const base = {
  id: "tk_1",
  assigneeId: "us_avery",
  waitingOn: "us_blake",
  priority: "normal",
  dueDate: 100,
  snoozedUntil: null,
  tags: ["ops"],
} as unknown as StoreTask;

// Undoing a status change or a reassignment also hands back the turn, which
// both of those clear. A change that changes nothing, or typing, offers nothing.
it.each<[Partial<UpdateTaskInput>, ReturnType<typeof undoInputFor>]>([
  [{ priority: "urgent" }, { input: { taskId: "tk_1", priority: "normal" }, label: "Priority changed" }],
  [{ dueDate: null, tags: [] }, { input: { taskId: "tk_1", dueDate: 100, tags: ["ops"] }, label: "Task updated" }],
  [
    { status: "Done" },
    { input: { taskId: "tk_1", status: "To Do", waitingOn: "us_blake" }, label: "Status changed" },
  ],
  [
    { assigneeId: "us_casey" },
    { input: { taskId: "tk_1", assigneeId: "us_avery", waitingOn: "us_blake" }, label: "Assignee changed" },
  ],
  [{ priority: "normal" }, null],
  [{ status: "to do" }, null],
  [{ title: "New title" }, null],
])("undoInputFor answers a change of %j with the update that puts it back", (change, undo) => {
  expect(undoInputFor(base, { taskId: "tk_1", ...change }, "To Do")).toEqual(undo);
});

describe("offerUndo", () => {
  beforeEach(() => {
    vi.useFakeTimers();
    toasts.value = [];
  });
  afterEach(() => {
    vi.useRealTimers();
  });

  it("shows one toast for changes made together, and reverses all of them", async () => {
    const ran: string[] = [];
    offerUndo("Status changed", () => ran.push("a"));
    offerUndo("Status changed", () => ran.push("b"));
    await Promise.resolve();
    expect(toasts.value.map((t) => t.message)).toEqual(["2 tasks changed"]);
    expect(undoLast()).toBe(true);
    expect(ran).toEqual(["a", "b"]);
    expect(toasts.value).toEqual([]);
    // Nothing left to undo.
    expect(undoLast()).toBe(false);
  });

  it("keeps only the newest change undoable, and lets it expire", async () => {
    const ran: string[] = [];
    offerUndo("Priority changed", () => ran.push("first"));
    await Promise.resolve();
    offerUndo("Due date changed", () => ran.push("second"));
    await Promise.resolve();
    expect(toasts.value.map((t) => t.message)).toEqual(["Due date changed"]);
    vi.advanceTimersByTime(8000);
    expect(undoLast()).toBe(false);
    expect(ran).toEqual([]);
  });

  it("withdraws the offer for a change the server refused", async () => {
    const withdrawA = offerUndo("Status changed", () => undefined);
    offerUndo("Status changed", () => undefined);
    await Promise.resolve();
    withdrawA();
    // One of the two still stands.
    expect(toasts.value).toHaveLength(1);
    const withdrawOnly = offerUndo("Priority changed", () => undefined);
    await Promise.resolve();
    withdrawOnly();
    expect(toasts.value).toEqual([]);
    expect(undoLast()).toBe(false);
  });
});
