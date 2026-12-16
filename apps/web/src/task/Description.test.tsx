// @vitest-environment happy-dom
import { act } from "preact/test-utils";
import { render } from "preact";
import type { Editor } from "@tiptap/core";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

vi.mock("../store/index.js", async (importOriginal) => {
  const actual = await importOriginal<typeof import("../store/index.js")>();
  return { ...actual, updateTask: vi.fn() };
});

import { Description } from "./Description.js";
import { updateTask, type StoreTask } from "../store/index.js";

let root: HTMLDivElement;

const sampleTask: StoreTask = {
  id: "tk_test1",
  listId: "ls_1",
  statusId: "st_1",
  title: "Test Task",
  description: "## Heading 2\n\nThis is **bold** text.",
  hasDescription: true,
  priority: "urgent",
  assigneeId: null,
  assignedBy: null,
  assignedAt: null,
  waitingOn: null,
  dueDate: null,
  startDate: null,
  snoozedUntil: null,
  blockedNote: null,
  tags: [],
  position: 0,
  createdBy: "us_1",
  createdAt: 0,
  updatedAt: 0,
  closedAt: null,
  clickupId: null,
  handoff: null,
};

beforeEach(() => {
  root = document.createElement("div");
  document.body.append(root);
  vi.clearAllMocks();
});

afterEach(() => {
  render(null, root);
  root.remove();
});

describe("Description component", () => {
  it("renders empty state placeholder when task has no description", () => {
    const emptyTask: StoreTask = {
      ...sampleTask,
      description: "",
      hasDescription: false,
    };

    act(() => {
      render(<Description task={emptyTask} />, root);
    });

    expect(root.textContent).toContain("Add a description");
  });

  it("renders markdown in read mode when description is present", () => {
    act(() => {
      render(<Description task={sampleTask} />, root);
    });

    const h2 = root.querySelector("h2");
    const strong = root.querySelector("strong");
    expect(h2).not.toBeNull();
    expect(h2?.textContent).toBe("Heading 2");
    expect(strong?.textContent).toBe("bold");
    expect(root.querySelector("button")?.textContent).toBe("Edit");
  });

  const enterEditMode = async (editBtn: HTMLButtonElement | undefined) => {
    act(() => {
      editBtn?.click();
    });
    for (let i = 0; i < 20; i++) {
      await act(async () => {
        await new Promise((r) => setTimeout(r, 10));
      });
      if (root.querySelector(".tiptap")) break;
    }
  };

  it("switches to edit mode when clicking Edit button", async () => {
    act(() => {
      render(<Description task={sampleTask} />, root);
    });

    const editBtn = Array.from(root.querySelectorAll("button")).find(
      (b) => b.textContent === "Edit"
    );
    expect(editBtn).toBeDefined();

    await enterEditMode(editBtn);

    expect(root.querySelector(".tiptap")).not.toBeNull();
    expect(root.textContent).toContain("⌘↵ to save · esc to cancel");
  });

  it.each(["Done", "shortcut", "blur"])("preserves formatted Markdown after editing, saving via %s and reopening", async (via) => {
    const description = [
      "## Draft",
      "**Bold** [Guide](https://example.com/guide)",
      "- [x] Plan\n- [ ] Ship",
      "| Stage | Owner |\n| --- | --- |\n| Review | Team |",
      "![Diagram](/api/attachments/example)",
    ].join("\n\n");
    const button = (name: string) => Array.from(root.querySelectorAll("button")).find(b => b.textContent === name);
    await act(() => render(<Description task={{ ...sampleTask, description }} />, root));
    await enterEditMode(button("Edit"));
    const el = root.querySelector<HTMLElement & { editor: Editor }>(".tiptap")!;
    // Use the mounted editor's real transaction and Markdown serializer.
    await act(() => { el.editor.commands.insertContentAt(1, "New "); });
    await act(() => {
      if (via === "Done") button("Done")!.click();
      else if (via === "blur") el.dispatchEvent(new FocusEvent("blur"));
      else el.dispatchEvent(new KeyboardEvent("keydown", { key: "Enter", metaKey: true, bubbles: true }));
    });

    expect(root.querySelector(".tiptap")).toBeNull();
    expect(updateTask).toHaveBeenCalledTimes(1);
    const saved = vi.mocked(updateTask).mock.calls[0]![0];
    expect(saved.taskId).toBe(sampleTask.id);
    expect(saved.description).toContain("## New Draft");
    expect(saved.description).toContain("![Diagram](/api/attachments/example)");
    await act(() => render(<Description task={{ ...sampleTask, description: saved.description }} />, root));
    expect(root.querySelector("h2")?.textContent).toBe("New Draft");
    await enterEditMode(button("Edit"));
    const reopened = root.querySelector(".tiptap")!;
    expect(reopened.querySelector("h2")?.textContent).toBe("New Draft");
    expect(reopened.querySelector("strong")?.textContent).toBe("Bold");
    expect(reopened.querySelector("a")?.getAttribute("href")).toBe("https://example.com/guide");
    expect(reopened.querySelector('img[alt="Diagram"]')?.getAttribute("src")).toBe("/api/attachments/example");
    expect(Array.from(reopened.querySelectorAll("td"), cell => cell.textContent)).toEqual(["Review", "Team"]);
    expect(Array.from(reopened.querySelectorAll<HTMLInputElement>("input[type=checkbox]"), box => box.checked))
      .toEqual([true, false]);
  });

  it("exits edit mode on Escape and stops event propagation", async () => {
    act(() => {
      render(<Description task={sampleTask} />, root);
    });

    const editBtn = Array.from(root.querySelectorAll("button")).find(
      (b) => b.textContent === "Edit"
    );
    await enterEditMode(editBtn);

    const editorEl = root.querySelector<HTMLElement & { editor: Editor }>(".tiptap");
    expect(editorEl).not.toBeNull();
    await act(() => { editorEl!.editor.commands.insertContentAt(1, "Discard "); });

    let documentEscHeard = false;
    const docListener = (e: KeyboardEvent) => {
      if (e.key === "Escape") documentEscHeard = true;
    };
    document.addEventListener("keydown", docListener);

    act(() => {
      const escEvent = new KeyboardEvent("keydown", {
        key: "Escape",
        bubbles: true,
        cancelable: true,
      });
      editorEl?.dispatchEvent(escEvent);
    });

    document.removeEventListener("keydown", docListener);

    // Editor should be closed and document listener should NOT have heard the bubbled event
    expect(root.querySelector(".tiptap")).toBeNull();
    expect(documentEscHeard).toBe(false);
    expect(updateTask).not.toHaveBeenCalled();
  });

  it("exits edit mode without mutation when Done is clicked on unmodified text", async () => {
    act(() => {
      render(<Description task={sampleTask} />, root);
    });

    const editBtn = Array.from(root.querySelectorAll("button")).find(
      (b) => b.textContent === "Edit"
    );
    await act(async () => {
      editBtn?.click();
    });

    const doneBtn = Array.from(root.querySelectorAll("button")).find(
      (b) => b.textContent === "Done"
    );
    expect(doneBtn).toBeDefined();

    act(() => {
      doneBtn?.click();
    });

    expect(root.querySelector(".tiptap")).toBeNull();
    expect(updateTask).not.toHaveBeenCalled();
  });
});
