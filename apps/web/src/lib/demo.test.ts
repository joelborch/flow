import { describe, expect, it } from "vitest";
import type { BoardTask } from "@flow/shared";
import { devSnapshot } from "./dev-snapshot.js";
import { demoRequest, demoTaskDetail, type DemoSource } from "./demo.js";

const { subtasks, users, ...snapshot } = devSnapshot(48);
const tasks = snapshot.tasks as BoardTask[];
const src: DemoSource = {
  task: (id) => tasks.find((t) => t.id === id),
  subtasks: (id) => subtasks.filter((s) => s.taskId === id),
  users: () => users,
};

describe("demo mode", () => {
  it("answers a task's detail from the sample board, with a description and its subtasks", () => {
    const task = tasks.find((t) => src.subtasks(t.id).length > 0)!;
    const answer = demoRequest("GET", `/api/tasks/${task.id}`, src);
    expect(answer.answered).toBe(true);
    const detail = (answer as { value: unknown }).value as ReturnType<typeof demoTaskDetail>;
    expect(detail.task.id).toBe(task.id);
    expect(detail.task.description.length).toBeGreaterThan(20);
    expect(detail.subtasks).toEqual(src.subtasks(task.id));
    expect(detail.emailReplyTo).toBeNull();
  });

  it("gives the sample handoff an agent exchange in its comments", () => {
    const task = tasks.find((t) => t.handoff !== null)!;
    const { comments } = demoTaskDetail(task, [], users);
    expect(comments).toHaveLength(2);
    expect(comments.every((c) => c.via === "mcp")).toBe(true);
    expect(comments[0]!.authorId).toBe(task.handoff!.requestedBy);
  });

  it("answers /api/me and a task's comments, and nothing it doesn't model", () => {
    expect(demoRequest("GET", "/api/me", src)).toEqual({ answered: true, value: users[0] });
    expect(demoRequest("GET", `/api/tasks/${tasks[0]!.id}/comments`, src)).toMatchObject({
      answered: true,
      value: { comments: expect.any(Array) },
    });
    expect(demoRequest("GET", "/api/tasks/tk_missing", src)).toEqual({ answered: false });
    expect(demoRequest("GET", "/api/automations", src)).toEqual({ answered: false });
  });

  it.each(["POST", "PATCH", "PUT", "DELETE"])("turns a %s away", (method) => {
    expect(demoRequest(method, `/api/tasks/${tasks[0]!.id}`, src)).toEqual({ answered: false });
  });

  it("has the demo owner delegate some work, so My Work's assigned-out rail has rows", () => {
    const delegated = tasks.filter((t) => t.assignedBy === "us_alice");
    expect(delegated.length).toBeGreaterThan(0);
    expect(delegated.every((t) => t.assigneeId !== "us_alice" && t.assignedAt !== null)).toBe(true);
  });
});
