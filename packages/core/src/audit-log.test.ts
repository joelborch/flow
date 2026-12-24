import { describe, expect, it } from "vitest";
import type { Actor } from "@flow/shared";
import { actorOf, bootWorkspace } from "./testkit.js";

describe("Workspace.getAuditLog", () => {
  it("filters by entity, action, userId, apiKeyId, after (inclusive), and before cursor", () => {
    const { ws, db } = bootWorkspace();
    const audit = (actor: Actor, action: string, entity: string, at: number) =>
      db
        .prepare(
          `INSERT INTO audit (actor, actor_user_id, api_key_id, action, entity, diff, at) VALUES (?, ?, ?, ?, ?, '{}', ?)`
        )
        .run(JSON.stringify(actor), actor.userId, actor.apiKeyId, action, entity, at);
    audit(actorOf("us_1", "ui"), "task.create", "tk_1", 1_000);
    audit(actorOf("us_1", "api", { apiKeyId: "ak_1" }), "task.update", "tk_1", 2_000);
    audit(actorOf("us_2", "mcp", { apiKeyId: "ak_2" }), "task.update", "tk_2", 3_000);

    /** When the matching entries happened, and the cursor for the page after them. */
    const page = (filter: Parameters<typeof ws.getAuditLog>[0]) => {
      const { entries, nextBefore } = ws.getAuditLog(filter);
      return { ats: entries.map((e) => e.at), nextBefore, lastId: entries.at(-1)?.id };
    };
    expect(page({ after: 2_000 })).toMatchObject({ ats: [3_000, 2_000], nextBefore: null });

    const first = page({ limit: 2 });
    expect(first.ats).toEqual([3_000, 2_000]);
    expect(first.nextBefore).toBe(first.lastId);
    expect(page({ before: first.nextBefore!, limit: 2 })).toMatchObject({ ats: [1_000], nextBefore: null });

    expect(page({ entity: "tk_1", action: "task.update" }).ats).toEqual([2_000]);
    expect(page({ userId: "us_2" }).ats).toEqual([3_000]);
    expect(page({ apiKeyId: "ak_1" }).ats).toEqual([2_000]);
  });
});
