// @vitest-environment happy-dom
import { render } from "preact";
import { act } from "preact/test-utils";
import { afterEach, expect, it, vi } from "vitest";
import { api } from "../lib/api.js";
import { demoTaskDetail } from "../lib/demo.js";
import { devSnapshot } from "../lib/dev-snapshot.js";
import { invalidateBootCache } from "../store/apply.js";
import { hydrate } from "../store/index.js";
import { clearFilters, search, showSnoozed } from "./filters.js";
import { Board } from "./index.js";

const root = document.createElement("div");

afterEach(async () => {
  await act(() => render(null, root));
  root.remove();
  clearFilters();
  invalidateBootCache();
  vi.restoreAllMocks();
});

function order(column: HTMLElement) {
  return Array.from(column.querySelectorAll<HTMLElement>("[data-task-id]"), (el) => el.dataset.taskId).join("");
}

function drag(destination: HTMLElement, before?: string) {
  const card = (id: string) => root.querySelector<HTMLElement>(`[data-task-id="${id}"]`)!;
  const source = card("A");
  const y = before ? card(before).getBoundingClientRect().top : 500;
  const pointer = (type: string, x: number, y: number) =>
    new PointerEvent(type, { pointerType: "mouse", bubbles: true, clientX: x, clientY: y });
  source.dispatchEvent(pointer("pointerdown", 80, source.getBoundingClientRect().top + 20));
  const x = destination.getBoundingClientRect().left + 80;
  window.dispatchEvent(pointer("pointermove", x, y));
  window.dispatchEvent(pointer("pointerup", x, y));
}

// Each letter is a card. Search hides H and snooze hides S. Drag A.
it.each([
  { from: "HABC", expected: "HBCA" },
  { from: "SABC", expected: "SBCA" },
  { from: "ABHC", before: "C", expected: "BHAC" },
  { from: "ABHCD", positions: [100, 200, 300, 300, 400], before: "C", expected: "BAHCD" },
  { from: "ABHSCD", positions: [100, 200, 200, 300, 300, 400], before: "C", expected: "BHASCD" },
  { from: "HCDA", positions: [100, 100, 200, 300], before: "C", expected: "AHCD" },
  { from: "ABCSH", positions: [100, 200, 300, 300, 400], expected: "BCSAH" },
  { from: "ABHCD", positions: [100, 200, 200, 200, 400], before: "C", expected: "ABHCD", unchanged: true },
  { from: "HBCA", before: "B", expected: "HABC" },
  { from: "ABCS", expected: "BCAS" },
  { from: "BHASC", before: "C", expected: "BHASC", unchanged: true },
  { from: "HA", expected: "HA", unchanged: true },
  { from: "A", to: "HBC", before: "C", expected: "HBAC" },
  { from: "A", to: "HS", expected: "AHS" },
  { from: "ABC", expected: "BCA" },
])("drops A from $from into $expected, including after reload", async ({ from, to, positions, before, expected, unchanged }) => {
  const snapshot = devSnapshot(1);
  const list = snapshot.lists[0]!;
  snapshot.subtasks = [];
  snapshot.tasks = [from, to ?? ""].flatMap((ids, col) => Array.from(ids, (id, i) => ({
    ...snapshot.tasks[0]!, id, title: id === "H" ? "Hidden" : `Show ${id}`,
    listId: list.id, statusId: list.statuses[col]!.id, createdAt: i, position: positions?.[i] ?? (i + 1) * 1024,
    snoozedUntil: id === "S" ? Date.now() + 86_400_000 : null,
  })));
  const move = vi.spyOn(api, "moveTask").mockImplementation(async ({ taskId, status, position }) => {
    const task = snapshot.tasks.find((t) => t.id === taskId)!;
    const moved = { ...task, statusId: list.statuses.find((s) => s.name === status)!.id, position: position! };
    snapshot.tasks = snapshot.tasks.map((t) => t.id === taskId ? moved : t);
    return demoTaskDetail(moved, [], snapshot.users).task;
  });
  document.body.append(root);
  hydrate(snapshot);
  await act(() => render(<Board listId={list.id} />, root));
  await act(() => { search.value = "Show"; });

  const columns = root.querySelectorAll<HTMLElement>("section .scroll-y");
  columns.forEach((col, i) => {
    col.getBoundingClientRect = () => new DOMRect(300 * i, 0, 250, 600);
    col.querySelectorAll<HTMLElement>("[data-task-id]").forEach((card, row) => {
      card.getBoundingClientRect = () => new DOMRect(300 * i + 10, 100 + row * 100, 225, 65);
    });
  });
  const destination = columns[to === undefined ? 0 : 1]!;
  await act(() => drag(destination, before));
  expect(move).toHaveBeenCalledTimes(unchanged ? 0 : 1);
  expect(order(destination)).toBe(expected.replace(/[HS]/g, ""));

  // Restore only the values sent over the wire, revealing the hidden cards.
  await act(() => {
    hydrate(snapshot);
    clearFilters();
    showSnoozed.value = true;
  });
  expect(order(destination)).toBe(expected);
  // Existing ties are valid, but the drop must not introduce a new one.
  const moved = snapshot.tasks.find((t) => t.id === "A")!;
  expect(snapshot.tasks.filter((t) => t.position === moved.position)).toEqual([moved]);
});
