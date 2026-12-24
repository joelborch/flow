import { describe, expect, it } from "vitest";
import {
  Comment,
  CreateCommentInput,
  CreateSubtaskInput,
  CreateTaskInput,
  LIMITS,
  Subtask,
  Task,
  UpdateSubtaskInput,
  UpdateTaskInput,
} from "@flow/shared";

// The contract caps live in packages/shared; @flow/core is the nearest package
// with a test runner, so they are exercised from here.

interface Schema {
  safeParse(input: unknown): { success: boolean; error?: { issues: { message: string }[] } };
}

/** "" when the schema accepts `input`, otherwise why it doesn't. */
const refusal = (schema: Schema, input: unknown): string => {
  const { error } = schema.safeParse(input);
  return error === undefined ? "" : error.issues.map((i) => i.message).join("; ");
};

const createTask = (over: object) => refusal(CreateTaskInput, { listId: "ls_1", title: "ok", ...over });
const updateTask = (over: object) => refusal(UpdateTaskInput, { taskId: "tk_1", ...over });
const createSubtask = (over: object) => refusal(CreateSubtaskInput, { taskId: "tk_1", title: "ok", ...over });
const subtask = (over: object) =>
  refusal(Subtask, { id: "sb_1", taskId: "tk_1", title: "ok", position: 1, createdAt: 0, ...over });

const manyTags = (count: number) => Array.from({ length: count }, (_, i) => `t${i}`);

describe("input caps", () => {
  it("accepts a title exactly at the cap and rejects one over it", () => {
    expect(createTask({ title: "a".repeat(LIMITS.titleMax) })).toBe("");
    expect(createTask({ title: "a".repeat(LIMITS.titleMax + 1) })).toContain("500 characters or fewer");
  });

  it("caps the title on UpdateTaskInput and the Task entity too", () => {
    const title = "a".repeat(LIMITS.titleMax + 1);
    const task = {
      id: "tk_1",
      listId: "ls_1",
      statusId: "st_1",
      position: 1,
      createdBy: "us_1",
      createdAt: 0,
      updatedAt: 0,
    };
    expect(updateTask({ title })).toContain("500 characters or fewer");
    expect(refusal(Task, { ...task, title })).toContain("500 characters or fewer");
  });

  it("caps descriptions at 100000 characters", () => {
    expect(LIMITS.descriptionMax).toBe(100_000);
    expect(createTask({ description: "d".repeat(LIMITS.descriptionMax) })).toBe("");
    expect(createTask({ description: "d".repeat(LIMITS.descriptionMax + 1) })).toContain("100000 characters or fewer");
  });

  it("caps comment bodies at 20000 characters", () => {
    const full = "b".repeat(LIMITS.commentBodyMax);
    const over = `${full}b`;
    const comment = { id: "cm_1", taskId: "tk_1", authorId: "us_1", createdAt: 0 };
    expect(refusal(CreateCommentInput, { taskId: "tk_1", body: full })).toBe("");
    expect(refusal(CreateCommentInput, { taskId: "tk_1", body: over })).toContain("20000 characters or fewer");
    expect(refusal(Comment, { ...comment, body: over })).toContain("20000 characters or fewer");
  });

  it("caps subtask titles at 500 characters everywhere they are declared", () => {
    const title = "s".repeat(LIMITS.subtaskTitleMax + 1);
    expect(createSubtask({ title })).toContain("Subtask title");
    expect(subtask({ title })).toContain("Subtask title");
    expect(createTask({ subtasks: [{ title }] })).toContain("Subtask title");
  });

  it("caps subtask notes at 2000 characters on create, update, and the entity", () => {
    const note = "n".repeat(LIMITS.subtaskNoteMax + 1);
    const message = `${LIMITS.subtaskNoteMax} characters or fewer`;
    expect(createSubtask({ note })).toContain(message);
    expect(refusal(UpdateSubtaskInput, { subtaskId: "sb_1", note })).toContain(message);
    expect(refusal(UpdateSubtaskInput, { subtaskId: "sb_1", note: null })).toBe("");
    expect(subtask({ note })).toContain(message);
  });

  it("caps a tag at 100 chars and a task at 50 tags", () => {
    expect(createTask({ tags: ["t".repeat(LIMITS.tagMax + 1)] })).toContain("100 characters or fewer");
    expect(updateTask({ tags: manyTags(LIMITS.tagsMax + 1) })).toContain("at most 50 tags");
    expect(updateTask({ tags: manyTags(LIMITS.tagsMax) })).toBe("");
  });

  // zod >=4.6 measures strings in code points, not UTF-16 units, so an emoji
  // counts as one character against every cap. Callers that trim with
  // `.length` (email intake, import) stay within the caps, since a string's
  // UTF-16 length is never smaller than its code-point count.
  it("counts an emoji as one character against the caps", () => {
    const emoji = "😀";
    expect(emoji).toHaveLength(2);
    expect(createTask({ title: emoji.repeat(LIMITS.titleMax) })).toBe("");
    expect(createTask({ title: emoji.repeat(LIMITS.titleMax + 1) })).toContain("500 characters or fewer");
    expect(createTask({ title: emoji })).toBe("");
  });

  it("keeps a title trimmed to the cap by UTF-16 length within the cap", () => {
    expect(createTask({ title: "😀".repeat(LIMITS.titleMax).slice(0, LIMITS.titleMax) })).toBe("");
  });
});
