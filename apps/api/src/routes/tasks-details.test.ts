import { describe, expect, it, vi } from "vitest";
import { taskRoutes, TASK_DETAILS_MAX } from "./tasks.js";
import { apiClient } from "./testkit.js";

// POST /api/tasks/details is the bulk form of GET /api/tasks/:taskId. The
// per-task visibility rules are tested on the DO in visibility-storage.test.ts;
// here the DO is a stub.

function setup() {
  const getTaskDetails = vi.fn(async (ids: string[]) => ({
    details: [],
    errors: ids.map((taskId) => ({ taskId, error: "nope" })),
  }));
  const send = apiClient("member", taskRoutes, { getTaskDetails });
  return { post: (body: unknown) => send("POST", "/api/tasks/details", body), getTaskDetails };
}

describe("POST /api/tasks/details", () => {
  it("reads the ids in one DO call, deduplicated, as the caller", async () => {
    const { post, getTaskDetails } = setup();
    const res = await post({ taskIds: ["tk_a", "tk_b", "tk_a"] });
    expect(res.status).toBe(200);
    expect(getTaskDetails).toHaveBeenCalledTimes(1);
    expect(getTaskDetails).toHaveBeenCalledWith(["tk_a", "tk_b"], "us_member");
    expect(await res.json()).toEqual({
      details: [],
      errors: [
        { taskId: "tk_a", error: "nope" },
        { taskId: "tk_b", error: "nope" },
      ],
    });
  });

  it.each([
    ["an empty", 0],
    ["an oversized", TASK_DETAILS_MAX + 1],
  ])("422s %s batch without reaching the DO", async (_what, length) => {
    const { post, getTaskDetails } = setup();
    const taskIds = Array.from({ length }, (_, i) => `tk_${i}`);
    expect((await post({ taskIds })).status).toBe(422);
    expect(getTaskDetails).not.toHaveBeenCalled();
  });
});
