import { describe, expect, it, vi } from "vitest";
import type { Actor, ApiKey, Role } from "@flow/shared";
import { CommentOnTaskArgs } from "../mcp/schemas.js";
import { apiKeyRoutes } from "./api-keys.js";
import { taskRoutes } from "./tasks.js";
import { apiClient, authOf, testUser } from "./testkit.js";

// POST /api/tasks/:taskId/comments with emailToRequester, and PATCH
// /api/api-keys/:id, which allows a key to send those. Whether the ticket can
// be answered is the DO's rule and is tested there; under test here is that a
// key nobody allowed gets a plain 403 before the DO is called, that only an
// owner or admin can allow one, and that MCP's comment tool never offers the
// option at all.

const PERSON = authOf("owner", "ui").actor;
const API_KEY: Actor = { ...authOf("owner").actor, apiKeyId: "ak_1" };

const apiKey = (canEmailRequesters: boolean): ApiKey => ({
  id: "ak_1",
  userId: "us_owner",
  name: "cli",
  tokenHash: "0".repeat(64),
  createdAt: 0,
  lastUsedAt: null,
  revokedAt: null,
  canEmailRequesters,
});

function appWith(actor: Actor, key: ApiKey | null = null, role: Role = "owner") {
  const createComment = vi.fn().mockResolvedValue({ id: "cm_1" });
  const setApiKeyEmailRequesters = vi.fn().mockResolvedValue(apiKey(true));
  const auth = { user: testUser(role), apiKey: key, actor };
  const stub = { createComment, setApiKeyEmailRequesters };
  return {
    createComment,
    setApiKeyEmailRequesters,
    post: (body: unknown) => apiClient(auth, taskRoutes, stub)("POST", "/api/tasks/tk_1/comments", body),
    patchKey: (body: unknown) => apiClient(auth, apiKeyRoutes, stub)("PATCH", "/api/api-keys/ak_1", body),
  };
}

describe("POST /api/tasks/:taskId/comments with emailToRequester", () => {
  const emailed = { body: "Done", emailToRequester: true };

  it.each([
    ["a person's reply", PERSON, null, emailed],
    ["a reply from a key an owner allowed to email requesters", API_KEY, apiKey(true), emailed],
    ["an ordinary comment from any api key", API_KEY, null, { body: "Note" }],
  ])("passes %s through to the DO", async (_what, actor, key, body) => {
    const { post, createComment } = appWith(actor, key);
    expect((await post(body)).status).toBe(201);
    expect(createComment).toHaveBeenCalledWith({ taskId: "tk_1", ...body }, actor);
  });

  it("turns away a key nobody allowed, with a 403 before the DO is called", async () => {
    const { post, createComment } = appWith(API_KEY, apiKey(false));
    const res = await post(emailed);
    expect(res.status).toBe(403);
    expect(await res.json()).toEqual({ error: expect.stringMatching(/allowed to email requesters/) });
    expect(createComment).not.toHaveBeenCalled();
  });
});

describe("flow_comment_on_task", () => {
  it("has no email option, and strips one an agent sends anyway", () => {
    expect(Object.keys(CommentOnTaskArgs.shape)).not.toContain("emailToRequester");
    expect(CommentOnTaskArgs.parse({ taskId: "tk_1", body: "Done", emailToRequester: true })).toEqual({
      taskId: "tk_1",
      body: "Done",
    });
  });
});

describe("PATCH /api/api-keys/:apiKeyId", () => {
  // From an owner's api key too, since that's how it's set without a switch in the app.
  it.each([
    ["an owner in the app", PERSON, null],
    ["an owner's api key", API_KEY, apiKey(false)],
  ])("lets %s allow a key, returning it without the hash", async (_who, actor, key) => {
    const { patchKey, setApiKeyEmailRequesters } = appWith(actor, key);
    const res = await patchKey({ canEmailRequesters: true });
    expect(res.status).toBe(200);
    expect(setApiKeyEmailRequesters).toHaveBeenCalledWith("ak_1", true, actor);
    const body = (await res.json()) as { apiKey: Record<string, unknown> };
    expect(body.apiKey).toMatchObject({ id: "ak_1", canEmailRequesters: true, tokenFingerprint: "00000000" });
    expect(body.apiKey).not.toHaveProperty("tokenHash");
  });

  it("is 403 for a member", async () => {
    const { patchKey, setApiKeyEmailRequesters } = appWith(PERSON, null, "member");
    expect((await patchKey({ canEmailRequesters: true })).status).toBe(403);
    expect(setApiKeyEmailRequesters).not.toHaveBeenCalled();
  });

  it("is 422 without a boolean", async () => {
    const { patchKey } = appWith(PERSON);
    expect((await patchKey({ canEmailRequesters: "yes" })).status).toBe(422);
  });
});
