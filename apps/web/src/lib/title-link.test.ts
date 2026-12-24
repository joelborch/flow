import { expect, it } from "vitest";
import { titleLink } from "./title-link.js";

it.each([
  // A bare URL comes back as it is.
  ["https://x.com/example/status/1234567890", "https://x.com/example/status/1234567890"],
  // Inside a sentence, trailing punctuation is dropped.
  ["Read this: https://example.com/post.", "https://example.com/post"],
  ["(see https://example.com/a)", "https://example.com/a"],
  // A paren the URL itself opened stays.
  ["https://en.wikipedia.org/wiki/Flow_(psychology)", "https://en.wikipedia.org/wiki/Flow_(psychology)"],
  // No http(s) link at all.
  ["Call the printer", null],
  ["javascript:alert(1)", null],
  ["x.com/someone/status/1", null],
  ["https://", null],
])("titleLink(%j) is %j", (title, link) => {
  expect(titleLink(title)).toBe(link);
});
