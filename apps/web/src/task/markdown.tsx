// A compact CommonMark-subset renderer that emits Preact VNodes directly.
// Nothing here ever touches innerHTML / dangerouslySetInnerHTML, so there is no
// HTML string to sanitize: text becomes text nodes and the only attributes we
// ever set are href/src, both passed through an allowlist (safeUrl). That makes
// the sanitizer trivially auditable and drops the `marked` dependency.
//
// Supported: ATX headings, paragraphs, **bold**, *italic*, ~~strike~~, `code`,
// fenced code blocks, links + autolinks, images, ordered/unordered lists with
// nesting, task-list checkboxes, blockquotes, horizontal rules, hard breaks.
import type { VNode } from "preact";

// --- URL allowlist ---------------------------------------------------------

const SCHEME_OK = /^(?:https?:\/\/|mailto:)/i;

export function safeUrl(raw: string | undefined): string | undefined {
  if (!raw) return undefined;
  // Strip whitespace and control characters so "java\nscript:" can't slip past
  // the scheme check. Hyphens and the rest of the URL are left intact.
  const t = raw.replace(/[\s\u0000-\u001f\u007f]/g, "");
  if (SCHEME_OK.test(t)) return t;
  // Same-origin relative links and in-page anchors.
  if (/^(?:\/|#|\.{1,2}\/)/.test(t)) return t;
  // Bare email.
  if (/^[\w.+-]+@[\w-]+(?:\.[\w-]+)+$/.test(t)) return `mailto:${t}`;
  return undefined; // javascript:, data:, vbscript:, everything else
}

// --- typography ------------------------------------------------------------
// The description is the centerpiece: 15px body, 1.65 leading, ~64ch measure.

// Imported descriptions are full of bare URLs and ClickUp attachment links that
// run well past 64ch as a single unbroken token. Without an explicit break rule
// they widen the block, which widens the panel's scroll container, and the whole
// task detail gains a horizontal scrollbar. `break-words` here is
// overflow-wrap:anywhere — it only splits a word that would otherwise overflow.
const BREAK = "break-words";

const S = {
  p: `mt-3.5 text-[15px] leading-[1.65] text-text ${BREAK}`,
  h1: `mt-7 mb-1.5 text-[19px] font-semibold tracking-[-0.015em] text-text ${BREAK}`,
  h2: `mt-6 mb-1.5 text-[16px] font-semibold tracking-[-0.012em] text-text ${BREAK}`,
  h3: `mt-5 mb-1 text-[15px] font-semibold text-text ${BREAK}`,
  h4: `mt-4 mb-1 text-[12px] font-semibold uppercase tracking-[0.07em] text-muted ${BREAK}`,
  ul: "mt-3 space-y-1.5 pl-5 text-[15px] list-disc marker:text-faint",
  ol: "mt-3 space-y-1.5 pl-5 text-[15px] list-decimal marker:text-[13px] marker:font-medium marker:text-faint",
  li: `text-[15px] leading-[1.6] text-text ${BREAK} [&>ul]:mt-1.5 [&>ol]:mt-1.5 [&>p]:mt-0`,
  tasks: "mt-3 space-y-1.5",
  code: "mt-4 overflow-x-auto rounded-lg border border-line bg-bg px-3.5 py-3 font-mono text-[13px] leading-[1.6] text-text scroll-y",
  inlineCode: `rounded bg-bg px-1.5 py-[1px] font-mono text-[0.86em] text-text ${BREAK}`,
  quote: `mt-4 border-l-2 border-line pl-4 text-[15px] leading-[1.65] text-muted ${BREAK} [&>p]:mt-2 [&>p:first-child]:mt-0`,
  hr: "my-6 border-0 border-t border-line",
  a: `font-medium text-accent underline decoration-accent/30 underline-offset-2 transition-colors hover:decoration-accent ${BREAK}`,
  img: "mt-4 max-w-full rounded-lg border border-line",
  // A table is the one block that legitimately wants to be wider than the
  // measure, so it scrolls inside its own box instead of stretching the column.
  tableWrap: "mt-4 max-w-full overflow-x-auto rounded-lg border border-line scroll-y",
  table: "w-full border-collapse text-[14px]",
  th: "border-b border-line bg-bg px-3 py-2 text-left align-top font-semibold text-text",
  td: "border-b border-line px-3 py-2 align-top text-text last:border-b-0",
} as const;

/** Wrapper class for a rendered markdown body. */
export const PROSE = "min-w-0 max-w-[64ch] [&>*:first-child]:mt-0";

// --- inline ----------------------------------------------------------------

const INLINE_SRC = [
  "(`+)([\\s\\S]*?)\\1", //                                     1,2  code span
  "\\*\\*([\\s\\S]+?)\\*\\*", //                                3    strong
  "__([\\s\\S]+?)__", //                                        4    strong
  "\\*([^*\\n]+?)\\*", //                                       5    em
  "(?<![A-Za-z0-9])_([^_\\n]+?)_(?![A-Za-z0-9])", //            6    em
  "~~([\\s\\S]+?)~~", //                                        7    strike
  "!\\[([^\\]]*)\\]\\(\\s*((?:[^()\\s]|\\([^()\\s]*\\))*)[^)]*\\)", //   8,9  image
  "\\[([^\\]]*)\\]\\(\\s*((?:[^()\\s]|\\([^()\\s]*\\))*)[^)]*\\)", //    10,11 link
  "<((?:https?://|mailto:)[^>\\s]+)>", //                       12   autolink
  // 13  bare URL. Imported comments are often forwarded email, where a
  // link is never wrapped in markdown syntax — without this they render as dead
  // text. Ordered last so a link's own destination is consumed by 10/11 first.
  "(?<![\\w@./-])(https?://[^\\s<>()\\[\\]]+)",
].join("|");

/** Sentence punctuation that followed a bare URL rather than belonging to it. */
const URL_TAIL = /[.,;:!?'"“”’]+$/;

/** CommonMark backslash escapes: `\_` renders as `_`, not as the two chars.
 * ClickUp's exporter escapes aggressively (`[https://…\_x](https://…_x)`), so
 * without this every imported link label sprouts literal backslashes. */
function unescapeMd(text: string): string {
  return text.replace(/\\([\\`*_{}\[\]()#+\-.!~<>|])/g, "$1");
}

function renderAnchor(key: string, href: string | undefined, content: string | (string | VNode)[]): VNode {
  return href
    ? <a key={key} href={href} target="_blank" rel="noopener noreferrer nofollow" class={S.a}>{content}</a>
    : <span key={key}>{content}</span>;
}

function renderInlineLink(m: RegExpExecArray, key: string): { node: VNode; end: number } {
  const fullEnd = m.index + m[0].length;
  if (m[11] !== undefined) {
    return { node: renderAnchor(key, safeUrl(m[11]), inline(m[10] ?? "", key, true)), end: fullEnd };
  }
  if (m[12] !== undefined) {
    // An autolinked address reads as the address, not as "mailto:…".
    return { node: renderAnchor(key, safeUrl(m[12]), m[12].replace(/^mailto:/i, "")), end: fullEnd };
  }
  // Trailing sentence punctuation belongs to the prose, not to the address,
  // so it is handed back to the scan rather than swallowed by the anchor.
  const raw = m[13] ?? "";
  const tail = URL_TAIL.exec(raw)?.[0] ?? "";
  const url = tail === "" ? raw : raw.slice(0, raw.length - tail.length);
  return { node: renderAnchor(key, safeUrl(url), url), end: fullEnd - tail.length };
}

function renderInlineMatch(m: RegExpExecArray, key: string, noLinks: boolean): { node: string | VNode; end: number } {
  const fullEnd = m.index + m[0].length;

  // Inside a link label, nested anchors are both invalid HTML and actively
  // harmful: ClickUp exports `[escaped-url](url)`, and linkifying the
  // escaped label would put the backslashes into the clickable href.
  if (m[11] !== undefined || m[12] !== undefined || m[13] !== undefined) {
    return noLinks ? { node: unescapeMd(m[0]), end: fullEnd } : renderInlineLink(m, key);
  }
  if (m[1] !== undefined) {
    return { node: <code key={key} class={S.inlineCode}>{(m[2] ?? "").replace(/^ | $/g, "")}</code>, end: fullEnd };
  }
  const strong = m[3] ?? m[4];
  if (strong !== undefined) {
    return { node: <strong key={key} class="font-semibold text-text">{inline(strong, key)}</strong>, end: fullEnd };
  }
  const em = m[5] ?? m[6];
  if (em !== undefined) {
    return { node: <em key={key} class="italic">{inline(em, key)}</em>, end: fullEnd };
  }
  if (m[7] !== undefined) {
    return { node: <s key={key} class="text-faint">{inline(m[7], key)}</s>, end: fullEnd };
  }
  const alt = m[8] ?? "";
  const imgSrc = safeUrl(m[9]);
  return {
    node: imgSrc
      ? <img key={key} src={imgSrc} alt={alt} loading="lazy" class={S.img} />
      : <span key={key} class="text-faint">{alt}</span>,
    end: fullEnd,
  };
}

export function inline(src: string, key: string, noLinks = false): (string | VNode)[] {
  // A fresh regex per call: recursion into inline() would otherwise reset
  // lastIndex on a shared global regex and truncate the outer scan.
  const re = new RegExp(INLINE_SRC, "g");
  const out: (string | VNode)[] = [];
  let last = 0;
  let n = 0;
  let m: RegExpExecArray | null;

  while ((m = re.exec(src)) !== null) {
    if (m[0].length === 0) {
      re.lastIndex++;
      continue;
    }
    if (m.index > last) out.push(unescapeMd(src.slice(last, m.index)));
    const { node, end } = renderInlineMatch(m, `${key}.${n++}`, noLinks);
    out.push(node);
    last = end;
  }
  if (last < src.length) out.push(unescapeMd(src.slice(last)));
  return out;
}

/** Splits on hard breaks (two trailing spaces or a backslash) inside a block. */
function inlineWithBreaks(text: string, key: string): (string | VNode)[] {
  const segments = text.split(/(?: {2,}|\\)\n/);
  if (segments.length === 1) return inline(text.replace(/\n/g, " "), key);
  const out: (string | VNode)[] = [];
  segments.forEach((seg, i) => {
    if (i > 0) out.push(<br key={`${key}.br${i}`} />);
    out.push(...inline(seg.replace(/\n/g, " "), `${key}.s${i}`));
  });
  return out;
}

// --- blocks ----------------------------------------------------------------

const RE_HEADING = /^ {0,3}(#{1,6})\s+(.*?)\s*#*\s*$/;
const RE_FENCE = /^ {0,3}(```+|~~~+)\s*([\w+#.-]*)\s*$/;
const RE_HR = /^ {0,3}([-*_])[ \t]*(?:\1[ \t]*){2,}$/;
const RE_QUOTE = /^ {0,3}>[ \t]?(.*)$/;
const RE_BULLET = /^([ \t]*)([-*+])[ \t]+(.*)$/;
const RE_ORDERED = /^([ \t]*)(\d{1,9})[.)][ \t]+(.*)$/;
const RE_TASK = /^\[([ xX])\][ \t]+(.*)$/;
// A GFM table: a row of pipe-separated cells, then a row of dashes. Both are
// required — a lone line with a pipe in it is just a paragraph.
const RE_TABLE_ROW = /^ {0,3}\|.*\|[ \t]*$/;
const RE_TABLE_RULE = /^ {0,3}\|(?:[ \t]*:?-{1,}:?[ \t]*\|)+[ \t]*$/;

/** Splits one `| a | b |` row into its cells. */
function tableCells(line: string): string[] {
  const body = line.trim().replace(/^\|/, "").replace(/\|$/, "");
  return body.split("|").map((c) => c.trim());
}

function indentOf(ws: string): number {
  let n = 0;
  for (const ch of ws) n += ch === "\t" ? 4 : 1;
  return n;
}

type Item = { marker: "bullet" | "ordered"; checked: boolean | null; lines: string[] };

type BlockStep = { node: VNode; next: number };

function consumeFence(lines: string[], start: number, fence: RegExpExecArray, key: string): BlockStep {
  const close = fence[1] ?? "```";
  const body: string[] = [];
  let i = start + 1;
  while (i < lines.length) {
    const l = lines[i] ?? "";
    if (l.trimEnd().startsWith(close) && l.trim().replace(/[`~]/g, "") === "") {
      i++;
      break;
    }
    body.push(l);
    i++;
  }
  const lang = fence[2] ?? "";
  return {
    node: (
      <pre key={key} class={S.code}>
        {lang && <span class="mb-1.5 block select-none text-[11px] font-semibold uppercase tracking-[0.07em] text-faint">{lang}</span>}
        <code>{body.join("\n")}</code>
      </pre>
    ),
    next: i,
  };
}

function renderHeading(heading: RegExpExecArray, key: string): VNode {
  const depth = (heading[1] ?? "#").length;
  const kids = inline(heading[2] ?? "", key);
  if (depth === 1) return <h1 key={key} class={S.h1}>{kids}</h1>;
  if (depth === 2) return <h2 key={key} class={S.h2}>{kids}</h2>;
  if (depth === 3) return <h3 key={key} class={S.h3}>{kids}</h3>;
  return <h4 key={key} class={S.h4}>{kids}</h4>;
}

function consumeBlockquote(lines: string[], start: number, key: string): BlockStep {
  const inner: string[] = [];
  let i = start;
  while (i < lines.length) {
    const l = lines[i] ?? "";
    const q = RE_QUOTE.exec(l);
    if (q) {
      inner.push(q[1] ?? "");
      i++;
      continue;
    }
    if (l.trim() === "") break;
    inner.push(l); // lazy continuation
    i++;
  }
  return { node: <blockquote key={key} class={S.quote}>{blocks(inner, key)}</blockquote>, next: i };
}

function consumeTable(lines: string[], start: number, key: string): BlockStep {
  const head = tableCells(lines[start] ?? "");
  const width = head.length;
  let i = start + 2;
  const body: string[][] = [];
  while (i < lines.length && RE_TABLE_ROW.test(lines[i] ?? "")) {
    const cells = tableCells(lines[i] ?? "");
    while (cells.length < width) cells.push("");
    body.push(cells.slice(0, width));
    i++;
  }
  return {
    node: (
      <div key={key} class={S.tableWrap}>
        <table class={S.table}>
          <thead>
            <tr>
              {head.map((cell, c) => (
                <th key={`${key}.h${c}`} class={S.th}>
                  {inline(cell, `${key}.h${c}`)}
                </th>
              ))}
            </tr>
          </thead>
          <tbody>
            {body.map((row, r) => (
              <tr key={`${key}.r${r}`}>
                {row.map((cell, c) => (
                  <td key={`${key}.r${r}c${c}`} class={S.td}>
                    {inline(cell, `${key}.r${r}c${c}`)}
                  </td>
                ))}
              </tr>
            ))}
          </tbody>
        </table>
      </div>
    ),
    next: i,
  };
}

type ListMarkerMatch = { kind: Item["marker"]; indent: number; rawContent: string };

function matchListMarker(line: string): ListMarkerMatch | null {
  const bullet = RE_BULLET.exec(line);
  if (bullet) {
    return { kind: "bullet", indent: indentOf(bullet[1] ?? ""), rawContent: bullet[3] ?? "" };
  }
  const ordered = RE_ORDERED.exec(line);
  if (ordered) {
    return { kind: "ordered", indent: indentOf(ordered[1] ?? ""), rawContent: ordered[3] ?? "" };
  }
  return null;
}

function parseListItem(match: ListMarkerMatch): Item {
  const task = RE_TASK.exec(match.rawContent);
  if (!task) return { marker: match.kind, checked: null, lines: [match.rawContent] };
  return {
    marker: match.kind,
    checked: (task[1] ?? " ").toLowerCase() === "x",
    lines: [task[2] ?? ""],
  };
}

function parseListItems(
  lines: string[],
  start: number,
  baseIndent: number,
  kind: Item["marker"]
): { items: Item[]; next: number } {
  const items: Item[] = [];
  let i = start;
  while (i < lines.length) {
    const l = lines[i] ?? "";
    if (l.trim() === "") {
      // A blank line ends the list unless the next line continues it.
      const cont = matchListMarker(lines[i + 1] ?? "");
      if (!cont || cont.indent < baseIndent) break;
      i++;
      continue;
    }
    const match = matchListMarker(l);
    const ind = match ? match.indent : indentOf(/^[ \t]*/.exec(l)?.[0] ?? "");
    if (match && ind <= baseIndent + 1) {
      if (match.kind !== kind) break;
      items.push(parseListItem(match));
      i++;
      continue;
    }
    if (items.length > 0 && ind > baseIndent) {
      // Continuation / nested content belonging to the current item.
      items[items.length - 1]?.lines.push(l.slice(Math.min(l.length, baseIndent + 2)));
      i++;
      continue;
    }
    break;
  }
  return { items, next: i };
}

function renderTaskList(items: Item[], key: string): VNode {
  return (
    <ul key={key} class={S.tasks}>
      {items.map((it, idx) => (
        <li key={`${key}.t${idx}`} class="flex items-start gap-2.5 text-[15px] leading-[1.6] text-text">
          <span
            aria-hidden="true"
            class={
              it.checked
                ? "mt-[3px] flex h-[15px] w-[15px] shrink-0 items-center justify-center rounded bg-accent text-white"
                : "mt-[3px] h-[15px] w-[15px] shrink-0 rounded border border-line-strong"
            }
          >
            {it.checked && (
              <svg viewBox="0 0 16 16" class="h-2.5 w-2.5" fill="none" stroke="currentColor" stroke-width="2.4" stroke-linecap="round" stroke-linejoin="round">
                <path d="M3.5 8.5 6.2 11.2 12.5 5" />
              </svg>
            )}
          </span>
          <span class={it.checked ? "text-faint line-through decoration-line-strong" : undefined}>
            {itemChildren(it, `${key}.t${idx}`)}
          </span>
        </li>
      ))}
    </ul>
  );
}

function consumeList(
  lines: string[],
  start: number,
  first: RegExpExecArray,
  kind: Item["marker"],
  key: string
): BlockStep {
  const { items, next } = parseListItems(lines, start, indentOf(first[1] ?? ""), kind);
  if (items.length > 0 && items.every((it) => it.checked !== null)) {
    return { node: renderTaskList(items, key), next };
  }
  const listItems = items.map((it, idx) => (
    <li key={`${key}.i${idx}`} class={S.li}>{itemChildren(it, `${key}.i${idx}`)}</li>
  ));
  if (kind === "ordered") {
    const startAttr = Number(first[2] ?? "1");
    return {
      node: <ol key={key} class={S.ol} start={startAttr === 1 ? undefined : startAttr}>{listItems}</ol>,
      next,
    };
  }
  return { node: <ul key={key} class={S.ul}>{listItems}</ul>, next };
}

function startsNewBlock(lines: string[], index: number): boolean {
  const line = lines[index] ?? "";
  return (
    RE_HEADING.test(line) ||
    RE_FENCE.test(line) ||
    RE_HR.test(line) ||
    RE_QUOTE.test(line) ||
    RE_BULLET.test(line) ||
    RE_ORDERED.test(line) ||
    (RE_TABLE_ROW.test(line) && RE_TABLE_RULE.test(lines[index + 1] ?? ""))
  );
}

function consumeParagraph(lines: string[], start: number, key: string): BlockStep {
  const para: string[] = [];
  let i = start;
  while (i < lines.length) {
    const l = lines[i] ?? "";
    if (l.trim() === "") break;
    if (para.length > 0 && startsNewBlock(lines, i)) break;
    para.push(l);
    i++;
  }
  return { node: <p key={key} class={S.p}>{inlineWithBreaks(para.join("\n"), key)}</p>, next: i };
}

function consumeBlock(lines: string[], i: number, key: string): BlockStep {
  const line = lines[i] ?? "";
  const fence = RE_FENCE.exec(line);
  if (fence) return consumeFence(lines, i, fence, key);
  if (RE_HR.test(line)) return { node: <hr key={key} class={S.hr} />, next: i + 1 };

  const heading = RE_HEADING.exec(line);
  if (heading) return { node: renderHeading(heading, key), next: i + 1 };
  if (RE_QUOTE.test(line)) return consumeBlockquote(lines, i, key);
  // Tables. Imported ClickUp descriptions carry them, and without this branch
  // the whole grid lands in a paragraph as a wall of pipe characters.
  if (RE_TABLE_ROW.test(line) && RE_TABLE_RULE.test(lines[i + 1] ?? "")) {
    return consumeTable(lines, i, key);
  }
  const bullet = RE_BULLET.exec(line);
  if (bullet) return consumeList(lines, i, bullet, "bullet", key);
  const ordered = RE_ORDERED.exec(line);
  if (ordered) return consumeList(lines, i, ordered, "ordered", key);
  return consumeParagraph(lines, i, key);
}

function blocks(lines: string[], key: string): VNode[] {
  const out: VNode[] = [];
  let i = 0;
  let n = 0;

  while (i < lines.length) {
    if ((lines[i] ?? "").trim() === "") {
      i++;
      continue;
    }
    const step = consumeBlock(lines, i, `${key}.${n++}`);
    out.push(step.node);
    i = step.next;
  }

  return out;
}

/** An item is inline-only when it has no nested block content. */
function itemChildren(item: Item, key: string): (string | VNode)[] | VNode[] {
  const rest = item.lines.slice(1);
  const hasBlocks = rest.some((l) => l.trim() !== "");
  if (!hasBlocks) return inlineWithBreaks(item.lines[0] ?? "", key);
  return blocks(item.lines, key);
}

export function renderMarkdown(source: string): VNode[] {
  const normalized = source.replace(/\r\n?/g, "\n").replace(/\t/g, "    ");
  return blocks(normalized.split("\n"), "md");
}

/** Rendered markdown body with reading typography. */
export function Markdown({ source, class: cls }: { source: string; class?: string }) {
  return <div class={cls ? `${PROSE} ${cls}` : PROSE}>{renderMarkdown(source)}</div>;
}
