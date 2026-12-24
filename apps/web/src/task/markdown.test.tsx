// @vitest-environment happy-dom
import { describe, expect, it } from "vitest";
import { mountEach, root, show } from "../shell/testkit.js";
import { Markdown, safeUrl } from "./markdown.js";

mountEach();

it.each([
  ["https://example.com/a?b=1", "https://example.com/a?b=1"],
  ["mailto:team@example.com", "mailto:team@example.com"],
  ["/tasks/123", "/tasks/123"],
  ["#section", "#section"],
  ["./guide", "./guide"],
  // A bare email is normalized.
  ["user+tag@example.co", "mailto:user+tag@example.co"],
  // Everything else is blocked, control-character obfuscation included.
  [undefined, undefined],
  ["javascript:alert(1)", undefined],
  ["java\nscript:alert(1)", undefined],
  ["data:text/html,<script>alert(1)</script>", undefined],
  ["vbscript:msgbox(1)", undefined],
])("safeUrl(%j) is %j", (raw, url) => {
  expect(safeUrl(raw)).toBe(url);
});

describe("Markdown renderer", () => {
  const text = (selector: string) => root.querySelector(selector)?.textContent;
  const texts = (selector: string) => Array.from(root.querySelectorAll(selector), (el) => el.textContent);

  it("renders headings h1-h4, horizontal rules, fences, and blockquotes with lazy continuation", () => {
    const src = [
      "# Heading One",
      "## Heading Two",
      "### Heading Three",
      "##### Clamped **Four**",
      "",
      "---",
      "",
      "```ts",
      "const x = 1;",
      "```",
      "",
      "> First line",
      "lazy continuation",
    ].join("\n");

    show(<Markdown source={src} />);

    expect(text("h1")).toBe("Heading One");
    expect(text("h2")).toBe("Heading Two");
    expect(text("h3")).toBe("Heading Three");
    expect(text("h4 strong")).toBe("Four");
    expect(root.querySelector("hr")).not.toBeNull();
    expect(text("pre span")).toBe("ts");
    expect(text("pre code")).toBe("const x = 1;");
    expect(text("blockquote p")).toBe("First line lazy continuation");
  });

  it("renders tables padded/truncated to header width and distinguishes list types", () => {
    const src = [
      "| A | B |",
      "| --- | --- |",
      "| 1 |",
      "| 2 | 3 | extra |",
      "",
      "3. Third item",
      "4. Fourth item",
      "",
      "- Parent",
      "  - Nested",
      "",
      "Tasks:",
      "",
      "- [x] Done item",
      "- [ ] Open item",
    ].join("\n");

    show(<Markdown source={src} />);

    expect(root.querySelectorAll("tbody tr").length).toBe(2);
    expect(texts("tbody tr:first-child td")).toEqual(["1", ""]);
    expect(texts("tbody tr:last-child td")).toEqual(["2", "3"]);

    expect(root.querySelector("ol")?.getAttribute("start")).toBe("3");
    expect(root.querySelectorAll("ul").length).toBe(3);
    expect(root.querySelectorAll("ul li span.line-through").length).toBe(1);
  });

  it("handles inline formatting, escapes, hard breaks, bare URL punctuation, and links in link labels", () => {
    const src = "See ` code ` **b** *i* ~~s~~ foo\\_bar https://example.com/a, then  \nnext line and [bad](javascript:x)";
    show(<Markdown source={src} />);

    expect(text("code")).toBe("code");
    expect(text("strong")).toBe("b");
    expect(text("em")).toBe("i");
    expect(text("s")).toBe("s");
    expect(root.querySelector("br")).not.toBeNull();
    expect(root.textContent).toContain("foo_bar");

    const links = () => Array.from(root.querySelectorAll("a"), (a) => [a.getAttribute("href"), a.textContent]);
    expect(links()).toEqual([["https://example.com/a", "https://example.com/a"]]);
    expect(root.textContent).toContain(", then");

    show(<Markdown source="[https://inner.test](https://outer.test)" />);
    expect(links()).toEqual([["https://outer.test", "https://inner.test"]]);
  });
});
