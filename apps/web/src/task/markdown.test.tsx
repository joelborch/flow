// @vitest-environment happy-dom
import { render } from "preact";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { Markdown, inline, safeUrl } from "./markdown.js";

let root: HTMLDivElement;

beforeEach(() => {
  root = document.createElement("div");
  document.body.append(root);
});

afterEach(() => {
  render(null, root);
  root.remove();
});

describe("safeUrl", () => {
  it("allows http(s), mailto, relative paths, and normalizes bare emails", () => {
    expect(safeUrl("https://example.com/a?b=1")).toBe("https://example.com/a?b=1");
    expect(safeUrl("mailto:team@example.com")).toBe("mailto:team@example.com");
    expect(safeUrl("/tasks/123")).toBe("/tasks/123");
    expect(safeUrl("#section")).toBe("#section");
    expect(safeUrl("./guide")).toBe("./guide");
    expect(safeUrl("user+tag@example.co")).toBe("mailto:user+tag@example.co");
  });

  it("blocks javascript, control-character obfuscation, data, and vbscript schemes", () => {
    expect(safeUrl(undefined)).toBeUndefined();
    expect(safeUrl("javascript:alert(1)")).toBeUndefined();
    expect(safeUrl("java\nscript:alert(1)")).toBeUndefined();
    expect(safeUrl("data:text/html,<script>alert(1)</script>")).toBeUndefined();
    expect(safeUrl("vbscript:msgbox(1)")).toBeUndefined();
  });
});

describe("Markdown renderer", () => {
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

    render(<Markdown source={src} />, root);

    expect(root.querySelector("h1")?.textContent).toBe("Heading One");
    expect(root.querySelector("h2")?.textContent).toBe("Heading Two");
    expect(root.querySelector("h3")?.textContent).toBe("Heading Three");
    expect(root.querySelector("h4 strong")?.textContent).toBe("Four");
    expect(root.querySelector("hr")).not.toBeNull();
    expect(root.querySelector("pre span")?.textContent).toBe("ts");
    expect(root.querySelector("pre code")?.textContent).toBe("const x = 1;");
    expect(root.querySelector("blockquote p")?.textContent).toBe("First line lazy continuation");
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

    render(<Markdown source={src} />, root);

    const rows = root.querySelectorAll("tbody tr");
    expect(rows.length).toBe(2);
    expect(Array.from(rows[0]!.querySelectorAll("td")).map((td) => td.textContent)).toEqual(["1", ""]);
    expect(Array.from(rows[1]!.querySelectorAll("td")).map((td) => td.textContent)).toEqual(["2", "3"]);

    const ol = root.querySelector("ol");
    expect(ol?.getAttribute("start")).toBe("3");
    expect(root.querySelectorAll("ul").length).toBe(3);
    expect(root.querySelectorAll("ul li span.line-through").length).toBe(1);
  });

  it("handles inline formatting, escapes, hard breaks, bare URL punctuation, and noLinks", () => {
    const src = "See ` code ` **b** *i* ~~s~~ foo\\_bar https://example.com/a, then  \nnext line and [bad](javascript:x)";
    render(<Markdown source={src} />, root);

    expect(root.querySelector("code")?.textContent).toBe("code");
    expect(root.querySelector("strong")?.textContent).toBe("b");
    expect(root.querySelector("em")?.textContent).toBe("i");
    expect(root.querySelector("s")?.textContent).toBe("s");
    expect(root.querySelector("br")).not.toBeNull();
    expect(root.textContent).toContain("foo_bar");

    const anchors = root.querySelectorAll("a");
    expect(anchors.length).toBe(1);
    expect(anchors[0]?.getAttribute("href")).toBe("https://example.com/a");
    expect(root.textContent).toContain(", then");

    render(<div>{inline("[https://inner.test](https://outer.test)", "k")}</div>, root);
    const links = root.querySelectorAll("a");
    expect(links.length).toBe(1);
    expect(links[0]?.getAttribute("href")).toBe("https://outer.test");
    expect(links[0]?.textContent).toBe("https://inner.test");
  });
});
