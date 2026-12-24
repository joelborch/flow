// @vitest-environment happy-dom
import { act } from "preact/test-utils";
import type { Editor } from "@tiptap/core";
import { beforeEach, describe, expect, it, vi } from "vitest";

vi.mock("../store/index.js", async (importOriginal) => {
  const actual = await importOriginal<typeof import("../store/index.js")>();
  return { ...actual, updateTask: vi.fn() };
});

import { fakeTask, mountEach, root, show } from "../shell/testkit.js";
import { updateTask, type StoreTask } from "../store/index.js";
import { Description } from "./Description.js";

const SAMPLE = "## Heading 2\n\nThis is **bold** text.";

function mount(description = SAMPLE, over: Partial<StoreTask> = {}): void {
  show(<Description task={fakeTask({ id: "tk_test1", title: "Test Task", description, hasDescription: true, ...over })} />);
}

const button = (name: string) => Array.from(root.querySelectorAll("button")).find((b) => b.textContent === name);

const editor = () => root.querySelector<HTMLElement & { editor: Editor }>(".tiptap");

/** Opens the editor and waits for its lazy chunk to mount. */
async function edit(): Promise<void> {
  act(() => button("Edit")!.click());
  await vi.waitFor(async () => {
    await act(async () => undefined);
    expect(editor()).not.toBeNull();
  });
}

mountEach();
beforeEach(() => vi.clearAllMocks());

describe("Description component", () => {
  it("renders empty state placeholder when task has no description", () => {
    mount("", { hasDescription: false });
    expect(root.textContent).toContain("Add a description");
  });

  it("renders markdown in read mode when description is present", () => {
    mount();
    expect(root.querySelector("h2")?.textContent).toBe("Heading 2");
    expect(root.querySelector("strong")?.textContent).toBe("bold");
    expect(root.querySelector("button")?.textContent).toBe("Edit");
  });

  it("switches to edit mode when clicking Edit button", async () => {
    mount();
    await edit();
    expect(editor()).not.toBeNull();
    expect(root.textContent).toContain("⌘↵ to save · esc to cancel");
  });

  it.each(["Done", "shortcut", "blur"])("preserves formatted Markdown after editing, saving via %s and reopening", async (via) => {
    mount([
      "## Draft",
      "**Bold** [Guide](https://example.com/guide)",
      "- [x] Plan\n- [ ] Ship",
      "| Stage | Owner |\n| --- | --- |\n| Review | Team |",
      "![Diagram](/api/attachments/example)",
    ].join("\n\n"));
    await edit();
    const el = editor()!;
    // Use the mounted editor's real transaction and Markdown serializer.
    await act(() => { el.editor.commands.insertContentAt(1, "New "); });
    await act(() => {
      if (via === "Done") button("Done")!.click();
      else if (via === "blur") el.dispatchEvent(new FocusEvent("blur"));
      else el.dispatchEvent(new KeyboardEvent("keydown", { key: "Enter", metaKey: true, bubbles: true }));
    });

    expect(editor()).toBeNull();
    expect(updateTask).toHaveBeenCalledTimes(1);
    const saved = vi.mocked(updateTask).mock.calls[0]![0];
    expect(saved.taskId).toBe("tk_test1");
    expect(saved.description).toContain("## New Draft");
    expect(saved.description).toContain("![Diagram](/api/attachments/example)");
    mount(saved.description);
    expect(root.querySelector("h2")?.textContent).toBe("New Draft");
    await edit();
    const reopened = editor()!;
    expect(reopened.querySelector("h2")?.textContent).toBe("New Draft");
    expect(reopened.querySelector("strong")?.textContent).toBe("Bold");
    expect(reopened.querySelector("a")?.getAttribute("href")).toBe("https://example.com/guide");
    expect(reopened.querySelector('img[alt="Diagram"]')?.getAttribute("src")).toBe("/api/attachments/example");
    expect(Array.from(reopened.querySelectorAll("td"), (cell) => cell.textContent)).toEqual(["Review", "Team"]);
    expect(Array.from(reopened.querySelectorAll<HTMLInputElement>("input[type=checkbox]"), (box) => box.checked))
      .toEqual([true, false]);
  });

  it("exits edit mode on Escape and stops event propagation", async () => {
    mount();
    await edit();
    const el = editor()!;
    await act(() => { el.editor.commands.insertContentAt(1, "Discard "); });

    const heard = vi.fn();
    document.addEventListener("keydown", heard);
    act(() => {
      el.dispatchEvent(new KeyboardEvent("keydown", { key: "Escape", bubbles: true, cancelable: true }));
    });
    document.removeEventListener("keydown", heard);

    expect(editor()).toBeNull();
    expect(heard).not.toHaveBeenCalled();
    expect(updateTask).not.toHaveBeenCalled();
  });

  it("exits edit mode without mutation when Done is clicked on unmodified text", async () => {
    mount();
    await act(async () => button("Edit")!.click());
    act(() => button("Done")!.click());

    expect(editor()).toBeNull();
    expect(updateTask).not.toHaveBeenCalled();
  });
});
