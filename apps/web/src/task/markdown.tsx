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

type Inline = (string | VNode)[];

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
const PROSE = "min-w-0 max-w-[64ch] [&>*:first-child]:mt-0";

// --- inline ----------------------------------------------------------------

const INLINE = new RegExp([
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
].join("|"), "g");

/** Sentence punctuation that followed a bare URL rather than belonging to it. */
const URL_TAIL = /[.,;:!?'"“”’]+$/;

/** CommonMark backslash escapes: `\_` renders as `_`, not as the two chars.
 * ClickUp's exporter escapes aggressively (`[https://…\_x](https://…_x)`), so
 * without this every imported link label sprouts literal backslashes. */
function unescapeMd(text: string): string {
  return text.replace(/\\([\\`*_{}\[\]()#+\-.!~<>|])/g, "$1");
}

function styledNode(m: RegExpExecArray): VNode {
  const strong = m[3] ?? m[4];
  const em = m[5] ?? m[6];
  if (m[2] !== undefined) return <code class={S.inlineCode}>{m[2].replace(/^ | $/g, "")}</code>;
  if (strong !== undefined) return <strong class="font-semibold text-text">{inline(strong)}</strong>;
  if (em !== undefined) return <em class="italic">{inline(em)}</em>;
  if (m[7] !== undefined) return <s class="text-faint">{inline(m[7])}</s>;
  const src = safeUrl(m[9]);
  return src ? <img src={src} alt={m[8]} loading="lazy" class={S.img} /> : <span class="text-faint">{m[8]}</span>;
}

function linkNode(href: string | undefined, content: string | Inline): VNode {
  return href
    ? <a href={href} target="_blank" rel="noopener noreferrer nofollow" class={S.a}>{content}</a>
    : <span>{content}</span>;
}

function inline(src: string, noLinks = false): Inline {
  const out: Inline = [];
  let last = 0;
  // matchAll scans with its own copy of the regex, so the recursion is safe.
  for (const m of src.matchAll(INLINE)) {
    if (m.index > last) out.push(unescapeMd(src.slice(last, m.index)));
    last = m.index + m[0].length;
    const address = m[11] ?? m[12] ?? m[13];
    if (address === undefined) {
      out.push(styledNode(m));
    } else if (noLinks) {
      // Inside a link label, nested anchors are both invalid HTML and actively
      // harmful: ClickUp exports `[escaped-url](url)`, and linkifying the
      // escaped label would put the backslashes into the clickable href.
      out.push(unescapeMd(m[0]));
    } else if (m[10] !== undefined) {
      out.push(linkNode(safeUrl(address), inline(m[10], true)));
    } else {
      // Punctuation that trails a bare URL belongs to the prose, not to the
      // address, so it is left for the next slice of text.
      const url = m[13] === undefined ? address : address.replace(URL_TAIL, "");
      last -= address.length - url.length;
      // An autolinked address reads as the address, not as "mailto:…".
      out.push(linkNode(safeUrl(url), url.replace(/^mailto:/i, "")));
    }
  }
  if (last < src.length) out.push(unescapeMd(src.slice(last)));
  return out;
}

/** Splits on hard breaks (two trailing spaces or a backslash) inside a block. */
function inlineWithBreaks(text: string): Inline {
  return text.split(/(?: {2,}|\\)\n/).flatMap((segment, i) => {
    const nodes = inline(segment.replace(/\n/g, " "));
    return i === 0 ? nodes : [<br />, ...nodes];
  });
}

// --- blocks ----------------------------------------------------------------

const RE_HEADING = /^ {0,3}(#{1,6})\s+(.*?)\s*#*\s*$/;
const RE_FENCE = /^ {0,3}(```+|~~~+)\s*([\w+#.-]*)\s*$/;
const RE_HR = /^ {0,3}([-*_])[ \t]*(?:\1[ \t]*){2,}$/;
const RE_QUOTE = /^ {0,3}>[ \t]?(.*)$/;
// 1 indent, 2 the number (ordered items only), 3 content.
const RE_LIST = /^( *)(?:[-*+]|(\d{1,9})[.)])[ \t]+(.*)$/;
const RE_TASK = /^\[([ xX])\][ \t]+(.*)$/;
// A GFM table: a row of pipe-separated cells, then a row of dashes. Both are
// required — a lone line with a pipe in it is just a paragraph.
const RE_TABLE_ROW = /^ {0,3}\|.*\|[ \t]*$/;
const RE_TABLE_RULE = /^ {0,3}\|(?:[ \t]*:?-{1,}:?[ \t]*\|)+[ \t]*$/;

const isBlank = (line: string): boolean => line.trim() === "";

const startsTable = (line: string, next = ""): boolean => RE_TABLE_ROW.test(line) && RE_TABLE_RULE.test(next);

/** Splits one `| a | b |` row into its cells. */
function tableCells(line: string): string[] {
  return line.trim().replace(/^\||\|$/g, "").split("|").map((cell) => cell.trim());
}

// Every block function below takes the lines it renders off the front of `lines`.

function takeWhile(lines: string[], keep: (line: string, index: number) => boolean): string[] {
  const end = lines.findIndex((line, i) => !keep(line, i));
  return lines.splice(0, end === -1 ? lines.length : end);
}

function fence(lines: string[], close: string, lang: string): VNode {
  lines.shift();
  const body = takeWhile(lines, (l) => !l.trimEnd().startsWith(close) || l.trim().replace(/[`~]/g, "") !== "");
  lines.shift(); // the closing fence, if there is one
  return (
    <pre class={S.code}>
      {lang && <span class="mb-1.5 block select-none text-[11px] font-semibold uppercase tracking-[0.07em] text-faint">{lang}</span>}
      <code>{body.join("\n")}</code>
    </pre>
  );
}

function heading(lines: string[], hashes: string, text: string): VNode {
  lines.shift();
  const Tag = (["h1", "h2", "h3"] as const)[hashes.length - 1] ?? "h4";
  return <Tag class={S[Tag]}>{inline(text)}</Tag>;
}

/** Runs to the next blank line: an unmarked line lazily continues the quote. */
function blockquote(lines: string[]): VNode {
  const inner = takeWhile(lines, (l) => !isBlank(l)).map((l) => l.replace(RE_QUOTE, "$1"));
  return <blockquote class={S.quote}>{blocks(inner)}</blockquote>;
}

function table(lines: string[]): VNode {
  const [head = [], , ...body] = takeWhile(lines, (l) => RE_TABLE_ROW.test(l)).map(tableCells);
  return (
    <div class={S.tableWrap}>
      <table class={S.table}>
        <thead>
          <tr>
            {head.map((cell) => <th class={S.th}>{inline(cell)}</th>)}
          </tr>
        </thead>
        <tbody>
          {body.map((row) => (
            <tr>
              {head.map((_, column) => <td class={S.td}>{inline(row[column] ?? "")}</td>)}
            </tr>
          ))}
        </tbody>
      </table>
    </div>
  );
}

/** `checked` is null for an item without a task checkbox. */
type Item = { checked: boolean | null; lines: string[] };

function takeListItems(lines: string[], baseIndent: number, ordered: boolean): Item[] {
  const items: Item[] = [];
  for (let line = lines[0]; line !== undefined; line = lines[0]) {
    if (isBlank(line)) {
      // A blank line ends the list unless the next line continues it.
      const next = RE_LIST.exec(lines[1] ?? "");
      if (!next || next[1]!.length < baseIndent) break;
      lines.shift();
      continue;
    }
    const marker = RE_LIST.exec(line);
    const indent = line.search(/[^ ]/);
    if (marker && indent <= baseIndent + 1) {
      if ((marker[2] !== undefined) !== ordered) break;
      const content = marker[3]!;
      const task = RE_TASK.exec(content);
      items.push(task ? { checked: task[1] !== " ", lines: [task[2]!] } : { checked: null, lines: [content] });
    } else if (indent > baseIndent) {
      // Continuation / nested content belonging to the current item.
      items.at(-1)!.lines.push(line.slice(baseIndent + 2));
    } else {
      break;
    }
    lines.shift();
  }
  return items;
}

/** An item is inline-only when it has no nested block content. */
function itemChildren({ lines }: Item): Inline {
  return lines.slice(1).every(isBlank) ? inlineWithBreaks(lines[0]!) : blocks(lines);
}

function taskItem(item: Item): VNode {
  return (
    <li class="flex items-start gap-2.5 text-[15px] leading-[1.6] text-text">
      <span
        aria-hidden="true"
        class={
          item.checked
            ? "mt-[3px] flex h-[15px] w-[15px] shrink-0 items-center justify-center rounded bg-accent text-white"
            : "mt-[3px] h-[15px] w-[15px] shrink-0 rounded border border-line-strong"
        }
      >
        {item.checked && (
          <svg viewBox="0 0 16 16" class="h-2.5 w-2.5" fill="none" stroke="currentColor" stroke-width="2.4" stroke-linecap="round" stroke-linejoin="round">
            <path d="M3.5 8.5 6.2 11.2 12.5 5" />
          </svg>
        )}
      </span>
      <span class={item.checked ? "text-faint line-through decoration-line-strong" : undefined}>
        {itemChildren(item)}
      </span>
    </li>
  );
}

function list(lines: string[], indent: string, number: string | undefined): VNode {
  const items = takeListItems(lines, indent.length, number !== undefined);
  if (items.every((item) => item.checked !== null)) return <ul class={S.tasks}>{items.map(taskItem)}</ul>;
  const rows = items.map((item) => <li class={S.li}>{itemChildren(item)}</li>);
  if (number === undefined) return <ul class={S.ul}>{rows}</ul>;
  const start = Number(number);
  return <ol class={S.ol} start={start === 1 ? undefined : start}>{rows}</ol>;
}

function paragraph(lines: string[]): VNode {
  const interrupts = (line: string, next: string | undefined) =>
    [RE_HEADING, RE_FENCE, RE_HR, RE_QUOTE, RE_LIST].some((re) => re.test(line)) || startsTable(line, next);
  const text = takeWhile(lines, (l, i) => !isBlank(l) && (i === 0 || !interrupts(l, lines[i + 1])));
  return <p class={S.p}>{inlineWithBreaks(text.join("\n"))}</p>;
}

function block(lines: string[], line: string): VNode {
  const fenced = RE_FENCE.exec(line);
  if (fenced) return fence(lines, fenced[1]!, fenced[2]!);
  if (RE_HR.test(line)) {
    lines.shift();
    return <hr class={S.hr} />;
  }
  const headed = RE_HEADING.exec(line);
  if (headed) return heading(lines, headed[1]!, headed[2]!);
  if (RE_QUOTE.test(line)) return blockquote(lines);
  // Tables. Imported ClickUp descriptions carry them, and without this branch
  // the whole grid lands in a paragraph as a wall of pipe characters.
  if (startsTable(line, lines[1])) return table(lines);
  const listed = RE_LIST.exec(line);
  if (listed) return list(lines, listed[1]!, listed[2]);
  return paragraph(lines);
}

/** Each block sits in its own Fragment so that an edit pairs blocks up by
 *  position. Left bare, Preact would pair them by tag, and a list could inherit
 *  the DOM node, and the `start`, of a different one. */
function blocks(lines: string[]): VNode[] {
  const out: VNode[] = [];
  for (let line = lines[0]; line !== undefined; line = lines[0]) {
    if (isBlank(line)) lines.shift();
    else out.push(<>{block(lines, line)}</>);
  }
  return out;
}

/** Rendered markdown body with reading typography. */
export function Markdown({ source, class: cls }: { source: string; class?: string }) {
  const lines = source.replace(/\r\n?/g, "\n").replace(/\t/g, "    ").split("\n");
  return <div class={cls ? `${PROSE} ${cls}` : PROSE}>{blocks(lines)}</div>;
}
