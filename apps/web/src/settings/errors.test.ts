import { describe, expect, it } from "vitest";
import { ApiError, errorMessage } from "../lib/api.js";

describe("errorMessage", () => {
  it.each([
    [502, "502 Bad Gateway", "Flow's server had a problem (502). Retry in a moment."],
    [0, "Failed to fetch", "Can't reach Flow. Check your connection, then retry."],
    [403, "403 Forbidden", "You don't have access to this. An owner or admin can change that."],
    [404, "", "This couldn't be found. It may have been deleted."],
  ])("replaces a bare %i status line with what happened and what to do", (code, line, sentence) => {
    expect(errorMessage(new ApiError(code, line))).toBe(sentence);
  });

  it.each([
    new ApiError(403, "Only owners and admins can create automation rules."),
    new ApiError(500, "The list has no open status."),
    new Error("boom"),
  ])("keeps a message the API wrote itself, since it names the cause: %s", (error) => {
    expect(errorMessage(error)).toBe(error.message);
  });
});
