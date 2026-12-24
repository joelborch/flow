import { describe, expect, it } from "vitest";
import { InboundTaskInput, LIMITS } from "@flow/shared";

// InboundTaskInput used to accept an unbounded title/description/tags (bare
// z.string().min(1) / z.array(z.string())), unlike every REST create-task
// path which runs through taskTitle()/taskDescription()/taskTags(). A hostile
// or misbehaving webhook sender could push a multi-megabyte title straight
// into the board. InboundTaskInput must reject the same oversized input REST
// would.
describe("InboundTaskInput respects the shared LIMITS", () => {
  const tags = (length: number) => Array.from({ length }, (_, i) => `tag${i}`);

  it.each([
    [
      "accepts a title/description/tags at the limit",
      { title: "x".repeat(LIMITS.titleMax), description: "y".repeat(LIMITS.descriptionMax), tags: tags(LIMITS.tagsMax) },
      true,
    ],
    ["rejects a title over titleMax", { title: "x".repeat(LIMITS.titleMax + 1) }, false],
    [
      "rejects a description over descriptionMax",
      { title: "a valid title", description: "y".repeat(LIMITS.descriptionMax + 1) },
      false,
    ],
    [
      "rejects a tag over tagMax characters",
      { title: "a valid title", tags: ["z".repeat(LIMITS.tagMax + 1)] },
      false,
    ],
    ["rejects more than tagsMax tags", { title: "a valid title", tags: tags(LIMITS.tagsMax + 1) }, false],
    ["still rejects an empty title", { title: "" }, false],
  ])("%s", (_what, input, accepted) => {
    expect(InboundTaskInput.safeParse(input).success).toBe(accepted);
  });
});
