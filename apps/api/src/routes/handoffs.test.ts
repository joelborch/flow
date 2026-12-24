import { describe, expect, it, vi } from "vitest";
import { handoffRoutes, listHandoffsInputFromQuery } from "./handoffs.js";
import { apiClient, authOf, errorOf } from "./testkit.js";

// Real Hono routes against a stubbed DO binding. Who may move a handoff where
// is the DO's rule and is tested there; what is under test here is the
// validation, the query parsing and the error mapping on the way out.

const { actor } = authOf("member");
const api = (stub: Record<string, unknown>) => apiClient("member", handoffRoutes, stub);

const task = {
  id: "tk_h1",
  listId: "ls_bugs",
  title: "Pull March sessions",
  tags: ["handoff"],
  handoff: {
    requestedBy: "us_member",
    state: "requested",
    returnFormat: null,
    contextTaskIds: [],
    stateChangedAt: 1_780_000_000_000,
  },
};

describe("listHandoffsInputFromQuery", () => {
  it.each([
    ["sets only the keys that were supplied, so the contract's defaults apply", "", {}],
    ["treats an empty value as not supplied", "?direction=&states=&limit=", {}],
    [
      "reads direction, comma-separated states, and a numeric limit",
      "?direction=outgoing&states=done,declined&limit=10",
      { direction: "outgoing", states: ["done", "declined"], limit: 10 },
    ],
    ["reads repeated states", "?states=working&states=needs_input", { states: ["working", "needs_input"] }],
    [
      "takes state as another name for states rather than silently ignoring it",
      "?state=done",
      { states: ["done"] },
    ],
    [
      "hands a non-numeric limit to Zod as NaN so the error names the field",
      "?limit=ten",
      { limit: Number.NaN },
    ],
  ])("%s", (_what, query, input) => {
    const url = new URL(`https://flow.example.com/api/handoffs${query}`);
    expect(listHandoffsInputFromQuery(url)).toEqual(input);
  });
});

describe("POST /api/handoffs", () => {
  const body = {
    listId: "ls_bugs",
    toUserId: "us_sam",
    title: "Pull March sessions",
    ask: "Sessions by landing page for March.",
  };

  it("files the handoff as the caller and answers 201 { task }", async () => {
    const requestHandoff = vi.fn().mockResolvedValue(task);
    const res = await api({ requestHandoff })("POST", "/api/handoffs", body);
    expect(res.status).toBe(201);
    expect(await res.json()).toEqual({ task });
    expect(requestHandoff).toHaveBeenCalledWith(body, actor);
  });

  it("422s an empty ask with the contract's own sentence, before the DO", async () => {
    const requestHandoff = vi.fn();
    const res = await api({ requestHandoff })("POST", "/api/handoffs", { ...body, ask: "" });
    expect(res.status).toBe(422);
    expect(await errorOf(res)).toBe("invalid request body: ask: Describe what you need.");
    expect(requestHandoff).not.toHaveBeenCalled();
  });

  it("names every missing field in one line", async () => {
    const res = await api({ requestHandoff: vi.fn() })("POST", "/api/handoffs", {});
    expect(res.status).toBe(422);
    const error = await errorOf(res);
    for (const field of ["listId", "toUserId", "title", "ask"]) {
      expect(error, field).toContain(`${field}:`);
    }
  });

  it("passes a DO refusal through as a 422 with its sentence", async () => {
    const message = "us_sam is deactivated and can't receive a handoff.";
    const requestHandoff = vi.fn().mockRejectedValue(new Error(message));
    const res = await api({ requestHandoff })("POST", "/api/handoffs", body);
    expect(res.status).toBe(422);
    expect(await res.json()).toEqual({ error: message });
  });
});

describe("GET /api/handoffs", () => {
  it("defaults to incoming with a 50-row limit and answers { tasks }", async () => {
    const listHandoffs = vi.fn().mockResolvedValue([task]);
    const res = await api({ listHandoffs })("GET", "/api/handoffs");
    expect(res.status).toBe(200);
    expect(await res.json()).toEqual({ tasks: [task] });
    expect(listHandoffs).toHaveBeenCalledWith({ direction: "incoming", limit: 50 }, actor);
  });

  it("parses the query into ListHandoffsInput", async () => {
    const listHandoffs = vi.fn().mockResolvedValue([]);
    const res = await api({ listHandoffs })(
      "GET",
      "/api/handoffs?direction=outgoing&states=done,declined&limit=10"
    );
    expect(res.status).toBe(200);
    expect(listHandoffs).toHaveBeenCalledWith(
      { direction: "outgoing", states: ["done", "declined"], limit: 10 },
      actor
    );
  });

  it.each([
    ["?direction=sideways", "direction"],
    ["?states=blocked", "states"],
    ["?limit=ten", "limit"],
    ["?limit=500", "limit"],
  ])("422s %s, naming the field", async (qs, field) => {
    const listHandoffs = vi.fn();
    const res = await api({ listHandoffs })("GET", `/api/handoffs${qs}`);
    expect(res.status).toBe(422);
    const error = await errorOf(res);
    expect(error).toContain("invalid handoff query params:");
    expect(error).toContain(field);
    expect(listHandoffs).not.toHaveBeenCalled();
  });
});

describe("POST /api/tasks/:taskId/handoff", () => {
  const PATH = "/api/tasks/tk_h1/handoff";

  it("posts the reply as the caller and answers { task, comment }", async () => {
    const comment = { id: "cm_1", taskId: "tk_h1", authorId: "us_member", body: "Done", via: "api" };
    const replyHandoff = vi.fn().mockResolvedValue({ task, comment });
    const res = await api({ replyHandoff })("POST", PATH, { message: "Done", state: "done" });
    expect(res.status).toBe(200);
    expect(await res.json()).toEqual({ task, comment });
    expect(replyHandoff).toHaveBeenCalledWith({ taskId: "tk_h1", message: "Done", state: "done" }, actor);
  });

  it("takes taskId from the path, over any copy in the body", async () => {
    const replyHandoff = vi.fn().mockResolvedValue({ task, comment: null });
    await api({ replyHandoff })("POST", PATH, { taskId: "tk_other", state: "working" });
    expect(replyHandoff.mock.calls[0]![0]).toEqual({ taskId: "tk_h1", state: "working" });
  });

  it.each([
    ["a body with neither a message nor a state", {}, 422, "Send a message, a new state, or both."],
    ["an unknown state", { state: "blocked" }, 422, "state:"],
    ["malformed JSON", "{not json", 400, "request body is not valid JSON"],
  ])("refuses %s before the DO", async (_what, body, status, error) => {
    const replyHandoff = vi.fn();
    const res = await api({ replyHandoff })("POST", PATH, body);
    expect(res.status).toBe(status);
    expect(await errorOf(res)).toContain(error);
    expect(replyHandoff).not.toHaveBeenCalled();
  });

  it.each([
    ["a permission refusal is a 422", "Only the recipient can mark this handoff done.", 422],
    ["a missing task is a 404", "Task tk_h1 not found.", 404],
  ])("maps the DO's errors: %s", async (_what, error, status) => {
    const replyHandoff = vi.fn().mockRejectedValue(new Error(error));
    const res = await api({ replyHandoff })("POST", PATH, { state: "done" });
    expect(res.status).toBe(status);
    expect(await res.json()).toEqual({ error });
  });
});
