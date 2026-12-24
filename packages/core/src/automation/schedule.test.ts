import { describe, expect, it } from "vitest";
import type { Condition } from "@flow/shared";
import { DAY_MS } from "../db-helpers.js";
import { sweepDueDateAutomations } from "./schedule.js";
import { makeCtx, makeFacts, makeRule, makeTask } from "./testkit.js";

const NOW = 1_700_000_100_000;

const dueFacts = (dueDate: number, statusId = "st_todo") =>
  makeFacts({ task: makeTask({ dueDate, statusId }) });

/** One rule watching `daysBefore` a deadline, and tk_1 with the given due date in its scope. */
const dueCtx = (daysBefore: number, dueDate: number, conditions: Condition[] = []) =>
  makeCtx({
    rules: [makeRule({ id: "ar_due", trigger: { kind: "due_date_approaching", daysBefore }, conditions })],
    facts: dueFacts(dueDate),
    dueTaskIds: ["tk_1"],
  });

describe("sweepDueDateAutomations", () => {
  it("fires once for a task inside the window", () => {
    const ctx = dueCtx(2, NOW + DAY_MS);
    const result = sweepDueDateAutomations(ctx, NOW);

    expect(result.rulesConsidered).toBe(1);
    expect(result.firings).toEqual([{ ruleId: "ar_due", taskId: "tk_1", dueDate: NOW + DAY_MS }]);
    expect(ctx.applied.map((a) => a.action.kind)).toEqual(["add_tags"]);
    expect(ctx.runs[0]?.trigger).toBe("task.due_date_approaching");
  });

  it("does not fire twice for the same task + due date", () => {
    const ctx = dueCtx(2, NOW + DAY_MS);
    sweepDueDateAutomations(ctx, NOW);
    expect(sweepDueDateAutomations(ctx, NOW + 60_000).firings).toEqual([]);
    expect(ctx.applied).toHaveLength(1);
  });

  it("arms again when the due date moves", () => {
    const ctx = dueCtx(2, NOW + DAY_MS);
    sweepDueDateAutomations(ctx, NOW);
    // Same task, new deadline -> new guard key.
    ctx.loadTaskFacts = () => dueFacts(NOW + 2 * DAY_MS - 1);
    expect(sweepDueDateAutomations(ctx, NOW).firings).toHaveLength(1);
    expect(ctx.applied).toHaveLength(2);
  });

  it.each([
    ["outside the daysBefore window", 1, NOW + 5 * DAY_MS],
    ["already past due", 3, NOW - DAY_MS],
  ])("ignores tasks %s", (_case, daysBefore, dueDate) => {
    const ctx = dueCtx(daysBefore, dueDate);
    expect(sweepDueDateAutomations(ctx, NOW).firings).toEqual([]);
    expect(ctx.applied).toEqual([]);
  });

  it("respects conditions and leaves the guard unset so it can fire later", () => {
    const ctx = dueCtx(2, NOW + DAY_MS, [{ kind: "status_is", names: ["IN REVIEW"] }]);
    expect(sweepDueDateAutomations(ctx, NOW).firings).toEqual([]);
    expect(ctx.sql.exec("SELECT * FROM automation_due_fires").toArray()).toEqual([]);

    ctx.loadTaskFacts = () => dueFacts(NOW + DAY_MS, "st_review");
    expect(sweepDueDateAutomations(ctx, NOW).firings).toHaveLength(1);
  });

  it("does nothing when no due_date_approaching rule is enabled", () => {
    const ctx = makeCtx({ rules: [makeRule()], facts: dueFacts(NOW + DAY_MS), dueTaskIds: ["tk_1"] });
    expect(sweepDueDateAutomations(ctx, NOW).rulesConsidered).toBe(0);
    expect(ctx.applied).toEqual([]);
  });

  it("skips a rule whose scope query blows up rather than aborting the sweep", () => {
    const ctx = dueCtx(2, NOW + DAY_MS);
    ctx.listTaskIdsDueBetween = () => {
      throw new Error("bad scope");
    };
    expect(() => sweepDueDateAutomations(ctx, NOW)).not.toThrow();
  });
});
