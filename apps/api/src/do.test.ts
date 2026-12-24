import { describe, expect, it } from "vitest";
import { statusForDoError } from "./do.js";

// The DO throws plain Errors with caller-facing messages; the RPC proxy turns
// them into HTTP statuses. Missing entities are 404, a spent query budget is
// 429, and everything else is 422.

describe("statusForDoError", () => {
  it.each([
    [404, "Task tk_abc not found."],
    [404, "Subtask sb_abc not found."],
    [404, "Comment cm_abc not found."],
    [404, "Attachment at_abc not found."],
    [404, "Automation rule ar_abc not found."],
    [404, "API key ak_abc not found."],
    // Even when the message carries a suggestion tail, and whatever its case.
    [404, 'List ls_abc not found. Known lists: ls_1 ("Content Cycle").'],
    [404, "Space sp_abc not found. Known spaces: none yet."],
    [404, "NOT FOUND"],
    // A member's spent query budget, which only counts at the start.
    [429, "too many queries: members may run 30 a minute; try again in 12s"],
    [422, "query failed: too many queries mentioned here"],
    // Validation and conflict errors.
    [422, 'Unknown status "Shipped" for list ls_1. Valid statuses (in order): …'],
    [422, 'Space sp_1 ("Marketing") still has 3 list(s).'],
    [422, 'A list needs exactly one status of type "open", got 0 (none).'],
    [422, "Cannot create an API key for unknown user us_x."],
    // A word that merely starts with "found".
    [422, "the rule was not foundational"],
  ])("%i: %s", (status, message) => {
    expect(statusForDoError(message)).toBe(status);
  });
});
