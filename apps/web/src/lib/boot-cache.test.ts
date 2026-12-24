// @vitest-environment happy-dom
import { afterEach, describe, expect, it } from "vitest";
import { BOOT_KEY, SCHEMA_STAMP, readBootCache } from "./boot-cache.js";

const goodList = { id: "ls_1", name: "Printing", statuses: [] };
const goodTask = { id: "tk_1", title: "Real", listId: "ls_1" };

function store(v: number, snapshot: Record<string, unknown>): void {
  localStorage.setItem(BOOT_KEY, JSON.stringify({ v, userId: "us_1", seq: 42, snapshot }));
}

afterEach(() => localStorage.clear());

describe("readBootCache", () => {
  it("discards a cache written under the previous stamp", () => {
    store(SCHEMA_STAMP - 1, { tasks: [goodTask], lists: [goodList] });
    expect(readBootCache()).toBeNull();
    expect(localStorage.getItem(BOOT_KEY)).toBeNull();
  });

  it("drops partial task and list rows but keeps the rest", () => {
    store(SCHEMA_STAMP, {
      tasks: [goodTask, { id: "tk_partial", statusId: "st_1" }, { id: "tk_nolist", title: "x" }],
      lists: [goodList, { id: "ls_partial", name: "Renamed" }],
    });
    const cached = readBootCache();
    expect(cached?.seq).toBe(42);
    expect(cached?.snapshot.tasks.map((t) => t.id)).toEqual(["tk_1"]);
    expect(cached?.snapshot.lists.map((l) => l.id)).toEqual(["ls_1"]);
  });
});
