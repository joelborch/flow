import { describe, expect, it } from "vitest";
import { actorOf } from "./testkit.js";
import { auditActor, diffOf, toActor } from "./turn.js";

describe("auditActor", () => {
  const human = actorOf("us_alice", "api", { apiKeyId: "ak_claude" });

  it("passes the actor through untouched outside an automation", () => {
    expect(auditActor(human, null)).toBe(human);
  });

  // The user stays, so the trail still says who set the chain off; the api key
  // goes, because it did not make this particular change.
  it.each([
    ["someone using an api key", human],
    ["a UI actor with no key", toActor("us_amy", "ui")],
    ["an already-automation actor", actorOf("us_owner", "automation")],
    ["another rule's actor", actorOf("us_owner", "automation", { automationRuleId: "ar_first" })],
  ])("attributes what %s set off to the rule running now", (_case, actor) => {
    expect(auditActor(actor, "ar_review")).toEqual({
      userId: actor.userId,
      via: "automation",
      apiKeyId: null,
      automationRuleId: "ar_review",
    });
  });
});

describe("diffOf", () => {
  it("reports only the keys that actually changed", () => {
    const before = { title: "a", statusId: "st_1", tags: ["x"] };
    const after = { title: "a", statusId: "st_2", tags: ["x"] };
    expect(diffOf(before, after, ["title", "statusId", "tags"])).toEqual({ statusId: "st_2" });
  });

  it("compares arrays by value, not identity", () => {
    const before = { tags: ["x"] };
    expect(diffOf(before, { tags: ["x"] }, ["tags"])).toEqual({});
    expect(diffOf(before, { tags: ["x", "y"] }, ["tags"])).toEqual({ tags: ["x", "y"] });
  });

  it("compares objects by value, and reports null <-> object both ways", () => {
    const handoff = (state: string) => ({ requestedBy: "us_a", state, contextTaskIds: [] });
    expect(diffOf({ handoff: handoff("working") }, { handoff: handoff("working") }, ["handoff"])).toEqual({});
    expect(diffOf({ handoff: handoff("working") }, { handoff: handoff("done") }, ["handoff"])).toEqual({
      handoff: handoff("done"),
    });
    expect(diffOf({ handoff: null }, { handoff: handoff("requested") }, ["handoff"])).toEqual({
      handoff: handoff("requested"),
    });
    expect(diffOf({ handoff: handoff("done") }, { handoff: null }, ["handoff"])).toEqual({ handoff: null });
    expect(diffOf({ handoff: null }, { handoff: null }, ["handoff"])).toEqual({});
  });
});
