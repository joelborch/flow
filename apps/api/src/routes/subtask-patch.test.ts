import { beforeEach, describe, expect, it, vi } from "vitest";
import { taskRoutes } from "./tasks.js";
import { apiClient, authOf, errorOf } from "./testkit.js";

const { actor } = authOf("member");

describe("PATCH /api/subtasks/:subtaskId", () => {
  const stub = { updateSubtask: vi.fn(), toggleSubtask: vi.fn() };
  const patch = (body: unknown) => apiClient("member", taskRoutes, stub)("PATCH", "/api/subtasks/sb_123", body);

  beforeEach(() => {
    vi.resetAllMocks();
  });

  it("throws 400 Bad Request on empty body and does not call any DO method", async () => {
    const res = await patch({});
    expect(res.status).toBe(400);
    expect(await errorOf(res)).toBe(
      "PATCH /subtasks/:id needs at least one of title, assigneeId, dueDate, note, done"
    );
    expect(stub.updateSubtask).not.toHaveBeenCalled();
    expect(stub.toggleSubtask).not.toHaveBeenCalled();
  });

  it.each([
    ["toggleSubtask", "updateSubtask", { done: false }],
    ["updateSubtask", "toggleSubtask", { assigneeId: null }],
  ] as const)("calls %s and not %s, and returns 200 OK on %j", async (called, untouched, body) => {
    const subtask = { id: "sb_123", title: "Task step", ...body };
    stub[called].mockResolvedValue(subtask);

    const res = await patch(body);

    expect(res.status).toBe(200);
    expect(await res.json()).toEqual(subtask);
    expect(stub[called]).toHaveBeenCalledWith({ subtaskId: "sb_123", ...body }, actor);
    expect(stub[untouched]).not.toHaveBeenCalled();
  });
});
