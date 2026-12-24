// @vitest-environment happy-dom
import { act } from "preact/test-utils";
import { beforeEach, describe, expect, it } from "vitest";
import { flush, lists, me, putTask, spaces, users, type StoreTask } from "../store/state.js";
import { MyWork, myWorkKey } from "./MyWork.js";
import { AVERY, BLAKE, fakeList, fakeSpace, fakeTask, mountEach, root, show } from "./testkit.js";

const DAY = 86_400_000;

mountEach();

beforeEach(() => {
  spaces.value = [fakeSpace()];
  lists.value = [fakeList()];
  users.value = [AVERY, BLAKE];
  me.value = AVERY;
});

/** Renders My Work over `tasks`, with the With others rail opened. */
function renderMyWork(tasks: StoreTask[]) {
  tasks.forEach(putTask);
  flush();
  show(<MyWork />);

  const aside = root.querySelector("aside")!;
  expect(aside.textContent).toContain("With others");
  expect(aside.querySelectorAll("li")).toHaveLength(0);

  const header = aside.querySelector<HTMLButtonElement>('button[aria-expanded="false"]')!;
  act(() => header.click());
  expect(header.getAttribute("aria-expanded")).toBe("true");
  return { main: root.querySelector("main")!, aside };
}

describe("My Work With others rail", () => {
  it("starts collapsed, then shows five items across Delegated and Their turn and expands the rest", () => {
    const { aside } = renderMyWork(
      [1, 2, 3, 4, 5, 6].map((i) =>
        fakeTask({ id: `tk_${i}`, title: `Delegated task ${i}`, dueDate: Date.now() + i * DAY })
      )
    );
    expect(aside.textContent).toContain("Delegated");
    expect(aside.textContent).toContain("Blake Rivers");
    expect(aside.querySelectorAll("li")).toHaveLength(5);

    const viewAll = [...aside.querySelectorAll("button")].find((b) => b.textContent?.trim() === "View all 6");
    expect(viewAll).toBeDefined();
    act(() => viewAll?.click());
    expect(aside.querySelectorAll("li")).toHaveLength(6);
    expect(aside.textContent).toContain("Show less");
  });

  it("shows both Delegated and Their turn subgroups and renders my-turn tasks in main buckets with owner chip", () => {
    const now = Date.now();
    const { main, aside } = renderMyWork([
      fakeTask({ id: "tk_delegated", title: "Delegated to Blake", dueDate: now + DAY }),
      fakeTask({
        id: "tk_waiting",
        title: "My task waiting on Blake",
        assigneeId: AVERY.id,
        waitingOn: BLAKE.id,
        dueDate: now + 2 * DAY,
      }),
      fakeTask({ id: "tk_my_turn", title: "Blake task handed to me", waitingOn: AVERY.id, dueDate: now }),
    ]);

    expect(main.textContent).toContain("Blake task handed to me");
    expect(main.textContent).toContain("for Blake");
    expect(main.textContent).not.toContain("My task waiting on Blake");

    expect(aside.textContent).toContain("Delegated");
    expect(aside.textContent).toContain("Their turn");
    expect(aside.textContent).toContain("Delegated to Blake");
    expect(aside.textContent).toContain("My task waiting on Blake");
    expect(aside.textContent).not.toContain("Blake task handed to me");
  });
});

describe("myWorkKey", () => {
  const rows = [{} as HTMLElement, {} as HTMLElement];
  const last = rows[1]!;

  it.each([
    { key: "j", does: "next" },
    { key: "ArrowDown", does: "next" },
    { key: "k", focused: last, does: "prev" },
    { key: "ArrowUp", focused: last, does: "prev" },
    { key: "N", does: "new" },
    // Nothing focused yet: either way enters the list from the top.
    { key: "k", does: "next" },
    // Browser shortcuts, unbound keys and an empty list are left alone.
    { key: "j", metaKey: true, does: null },
    { key: "x", does: null },
    { key: "j", among: [], does: null },
  ])("answers $does for $key", ({ key, metaKey = false, focused = null, among = rows, does }) => {
    const event = { key, metaKey, ctrlKey: false, altKey: false } as KeyboardEvent;
    expect(myWorkKey(event, among, focused)).toBe(does);
  });
});
