// @vitest-environment happy-dom
import { act } from "preact/test-utils";
import { beforeEach, describe, expect, it, vi } from "vitest";
import type { Handoff, Task, User } from "@flow/shared";

vi.mock("../lib/api.js", async (importOriginal) => {
  const actual = await importOriginal<typeof import("../lib/api.js")>();
  return { ...actual, api: { ...actual.api, replyHandoff: vi.fn() } };
});
vi.mock("../shell/nav.js", async (importOriginal) => {
  const actual = await importOriginal<typeof import("../shell/nav.js")>();
  return { ...actual, openTask: vi.fn() };
});

import { api, ApiError } from "../lib/api.js";
import { toasts } from "../lib/toast.js";
import { openTask } from "../shell/nav.js";
import { BLAKE, fakeList, fakeTask, fakeUser, mountEach, root, show } from "../shell/testkit.js";
import { flush, lists, me, putTask, tasks, users, type StoreTask } from "../store/state.js";
import { HandoffStrip, handoffStatesFor } from "./HandoffStrip.js";

const DAY = 86_400_000;

// Blake is the recipient: `fakeTask` is assigned to them.
const MARA = fakeUser("us_mara", "Mara Whitfield", "member"); // requester
const ANA = fakeUser("us_ana", "Ana Prieto", "admin");
const DEVON = fakeUser("us_dev", "Devon Cruz", "member");

const HANDOFF: Handoff = {
  requestedBy: MARA.id,
  state: "working",
  returnFormat: "A table of page, sessions and change date",
  contextTaskIds: ["tk_ctx", "tk_gone"],
  stateChangedAt: 1,
};

function task(over: Partial<StoreTask> = {}): StoreTask {
  return fakeTask({ id: "tk_h", title: "Task tk_h", handoff: HANDOFF, ...over });
}

/** Reads the task from the store, as the panel does, so optimistic edits show. */
function Harness({ id }: { id: string }) {
  const t = tasks.value.get(id);
  return t ? <HandoffStrip task={t} /> : null;
}

function mount(t: StoreTask, viewer: User): void {
  putTask(t);
  flush();
  me.value = viewer;
  show(<Harness id={t.id} />);
}

function trigger(): HTMLButtonElement | null {
  return root.querySelector<HTMLButtonElement>('button[aria-haspopup="menu"]');
}

function openMenu(): HTMLButtonElement[] {
  act(() => trigger()!.click());
  return Array.from(root.querySelectorAll<HTMLButtonElement>('[role="menuitem"]'));
}

const label = (el: Element) => el.textContent?.trim();

mountEach();

beforeEach(() => {
  lists.value = [fakeList()];
  users.value = [MARA, BLAKE, ANA, DEVON];
  putTask(fakeTask({ id: "tk_ctx", title: "Homepage redesign brief" }));
  flush();
  vi.mocked(api.replyHandoff).mockReset();
  vi.mocked(openTask).mockReset();
  toasts.value = [];
});

describe("HandoffStrip", () => {
  it("renders nothing for an ordinary task, or one from a pre-handoff boot cache", () => {
    mount(task({ handoff: null }), BLAKE);
    expect(root.innerHTML).toBe("");

    const { handoff: _handoff, ...cached } = task({ id: "tk_cached" });
    mount(cached as StoreTask, BLAKE);
    expect(root.innerHTML).toBe("");
  });

  it("shows who asked, who it's for, when it's needed, the state, return and context", () => {
    mount(task({ dueDate: Date.now() + DAY }), DEVON);
    const text = root.textContent ?? "";
    expect(text).toContain("From Mara Whitfield (via agent)");
    expect(text).toContain("Blake Rivers");
    expect(text).toContain("needs by tomorrow");
    expect(text).toContain("Working");
    expect(text).toContain("Return: A table of page, sessions and change date");

    const links = Array.from(root.querySelectorAll("button")).filter((b) => b.getAttribute("aria-haspopup") === null);
    expect(links.map((b) => b.textContent)).toEqual(["Homepage redesign brief", "tk_gone"]);
    act(() => links[0]!.click());
    expect(openTask).toHaveBeenCalledWith("tk_ctx");
  });

  it("says Unassigned and leaves out what the handoff doesn't carry", () => {
    mount(task({ assigneeId: null, handoff: { ...HANDOFF, returnFormat: null, contextTaskIds: [] } }), DEVON);
    const text = root.textContent ?? "";
    expect(text).toContain("Unassigned");
    expect(text).not.toContain("needs by");
    expect(text).not.toContain("Return:");
    expect(text).not.toContain("Context:");
  });

  it.each([
    { who: "the recipient", viewer: BLAKE, moves: ["Requested", "Working", "Needs input", "Done", "Declined"] },
    { who: "an admin who is neither party", viewer: ANA, moves: ["Requested", "Working", "Needs input", "Done", "Declined"] },
    { who: "the requester", viewer: MARA, moves: ["Decline"] },
  ])("offers $who $moves", ({ viewer, moves }) => {
    mount(task(), viewer);
    expect(trigger()?.getAttribute("aria-label")).toBe("Handoff state: Working");
    expect(openMenu().map(label)).toEqual(moves);
  });

  it("shows everyone else a read-only pill", () => {
    mount(task(), DEVON);
    expect(trigger()).toBeNull();
    expect(root.textContent).toContain("Handoff state: Working");
  });

  it("gives a requester nothing to do once the handoff is finished", () => {
    const declined = task({ handoff: { ...HANDOFF, state: "declined" } });
    const done = task({ handoff: { ...HANDOFF, state: "done" } });
    expect(handoffStatesFor(declined, MARA)).toEqual([]);
    expect(handoffStatesFor(done, MARA)).toEqual([]);
    expect(handoffStatesFor(declined, BLAKE)).toHaveLength(5);
    expect(handoffStatesFor(task({ handoff: null }), BLAKE)).toEqual([]);
  });

  it("sends the chosen state and keeps the server's answer", async () => {
    const answer = task({ statusId: "st_done", handoff: { ...HANDOFF, state: "done", stateChangedAt: 2 } });
    vi.mocked(api.replyHandoff).mockResolvedValue({ task: answer as Task, comment: null });
    mount(task(), BLAKE);
    const done = openMenu().find((item) => label(item) === "Done")!;
    await act(async () => done.click());

    expect(api.replyHandoff).toHaveBeenCalledWith("tk_h", { state: "done" });
    await vi.waitFor(() => expect(tasks.value.get("tk_h")?.statusId).toBe("st_done"));
    expect(trigger()?.getAttribute("aria-label")).toBe("Handoff state: Done");
  });

  it("rolls back and toasts when the server refuses", async () => {
    vi.mocked(api.replyHandoff).mockRejectedValue(new ApiError(403, "Only the recipient can do that"));
    mount(task(), MARA);
    const [decline] = openMenu();
    await act(async () => decline!.click());

    expect(api.replyHandoff).toHaveBeenCalledWith("tk_h", { state: "declined" });
    await vi.waitFor(() => expect(toasts.value.map((t) => t.kind)).toEqual(["error"]));
    expect(toasts.value[0]!.message).toContain("Only the recipient can do that");
    expect(tasks.value.get("tk_h")?.handoff?.state).toBe("working");
  });
});
