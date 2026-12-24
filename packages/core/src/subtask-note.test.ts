import { describe, expect, it } from "vitest";
import { CreateSubtaskInput, UpdateSubtaskInput } from "@flow/shared";
import { OWNER, seedWorkspace } from "./testkit.js";

// ---------------------------------------------------------------------------
// The subtask `note` column (core-0009) round-tripped through the real
// Workspace class: create carries it, update sets and clears it, and both the
// snapshot and the per-task listing read it back.
// ---------------------------------------------------------------------------

function seeded() {
  const { ws, space, list, task } = seedWorkspace();
  const taskId = task(list(space("Ops").id, "Inbox").id, "Parent").id;
  return {
    create: (over: Partial<CreateSubtaskInput> = {}) =>
      ws.createSubtask(CreateSubtaskInput.parse({ taskId, title: "Step", ...over }), OWNER),
    update: (subtaskId: string, change: Omit<UpdateSubtaskInput, "subtaskId">) =>
      ws.updateSubtask(UpdateSubtaskInput.parse({ subtaskId, ...change }), OWNER),
    /** The one subtask's note, as the task's listing and the snapshot each read it back. */
    readBack: () => [ws.listSubtasks(taskId)[0]?.note, ws.getSnapshot(OWNER).subtasks[0]?.note],
  };
}

describe("subtask notes", () => {
  it("carries a note through create and reads it back everywhere", () => {
    const { create, readBack } = seeded();
    const note = "Use the March numbers.";
    expect(create({ note }).note).toBe(note);
    expect(readBack()).toEqual([note, note]);
  });

  it("defaults to null and survives unrelated updates", () => {
    const { create, update } = seeded();
    const created = create();
    expect(created.note).toBeNull();
    expect(update(created.id, { title: "Renamed" }).note).toBeNull();
  });

  it("updateSubtask sets and clears the note", () => {
    const { create, update, readBack } = seeded();
    const { id } = create();
    const note = "Check the shared sheet first.";
    expect(update(id, { note })).toMatchObject({ note, title: "Step" });
    expect(update(id, { note: null }).note).toBeNull();
    expect(readBack()).toEqual([null, null]);
  });
});
