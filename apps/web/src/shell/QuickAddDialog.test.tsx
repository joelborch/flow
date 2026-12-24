// @vitest-environment happy-dom
import { act } from "preact/test-utils";
import type { Task } from "@flow/shared";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

vi.mock("../store/index.js", async (importOriginal) => {
  const actual = await importOriginal<typeof import("../store/index.js")>();
  return { ...actual, createTask: vi.fn() };
});

import { QuickAddDialog } from "./QuickAddDialog.js";
import { createTask, lists, me, spaces } from "../store/index.js";
import { closeQuickAdd, openQuickAdd, quickAddOpen } from "./quick-add.js";
import { AVERY, BLAKE, fakeList, fakeSpace, mountEach, root, show } from "./testkit.js";

const inbox = fakeList();

mountEach();

beforeEach(() => {
  me.value = AVERY;
  spaces.value = [fakeSpace({ name: "Personal", visibility: "private" })];
  lists.value = [inbox];
  vi.mocked(createTask).mockReset();
  show(<QuickAddDialog />);
});

afterEach(() => act(closeQuickAdd));

function pressQ(): void {
  act(() => {
    window.dispatchEvent(new KeyboardEvent("keydown", { key: "q", bubbles: true }));
  });
}

/** Types `title` and submits, with the server answering `created`. */
async function submitTitle(title: string, created: Task | null): Promise<HTMLInputElement> {
  vi.mocked(createTask).mockResolvedValue(created);
  const input = root.querySelector<HTMLInputElement>('input[placeholder^="Task title"]')!;
  input.value = title;
  act(() => {
    input.dispatchEvent(new Event("input", { bubbles: true }));
  });
  await act(async () => {
    root.querySelector("form")!.dispatchEvent(new Event("submit", { bubbles: true, cancelable: true }));
  });
  return input;
}

describe("QuickAddDialog", () => {
  it("opens with Q and preserves the exact draft when creation fails", async () => {
    pressQ();
    expect(quickAddOpen.value).toBe(true);

    const input = await submitTitle("Call the dentist tomorrow", null);

    expect(quickAddOpen.value).toBe(true);
    expect(input.value).toBe("Call the dentist tomorrow");
  });

  it("submits the stripped title and resolved private target, then closes on success", async () => {
    act(openQuickAdd);

    await submitTitle("Call the dentist 2026-08-20", { id: "tk_created" } as Task);

    expect(createTask).toHaveBeenCalledWith({
      listId: inbox.id,
      title: "Call the dentist",
      description: "",
      status: "To Do",
      assigneeId: AVERY.id,
      dueDate: new Date(2026, 7, 20, 12, 0, 0, 0).getTime(),
    });
    expect(quickAddOpen.value).toBe(false);
  });

  it.each([
    ["for a member (non-owner)", () => (me.value = BLAKE)],
    ["when the owner has no Personal space set up", () => (spaces.value = [])],
  ])("fails closed %s", (_when, revoke) => {
    revoke();
    pressQ();
    expect(quickAddOpen.value).toBe(false);
    expect(createTask).not.toHaveBeenCalled();
  });

  it("stays closed behind another modal but opens over the compatible task panel", () => {
    const modal = document.createElement("div");
    modal.setAttribute("role", "dialog");
    modal.setAttribute("aria-modal", "true");
    document.body.append(modal);

    pressQ();
    expect(quickAddOpen.value).toBe(false);

    modal.setAttribute("data-quick-add-compatible", "");
    pressQ();
    expect(quickAddOpen.value).toBe(true);
  });
});
