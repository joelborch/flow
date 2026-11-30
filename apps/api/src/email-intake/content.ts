import type { Email } from "postal-mime";
import { LIMITS } from "@flow/shared";

/** Text and HTML parts are cut to this many characters before any regex or normalization runs. */
export const BODY_SOURCE_MAX = 2 * LIMITS.descriptionMax;

/** Attachments kept per message; the rest are counted in the task text. */
export const MAX_ATTACHMENTS = 20;

/** First line of the text of anything filed from mail Cloudflare couldn't authenticate. */
export const UNVERIFIED_NOTE = "**Unverified sender** — Cloudflare could not authenticate this message.";

const TRUNCATION_NOTE = "\n\n_[Truncated: the rest of this email was too long to include.]_";

/** Slice to `max` UTF-16 units without leaving half a surrogate pair at the end. */
function sliceSafe(text: string, max: number): string {
  const cut = text.slice(0, max);
  const last = cut.charCodeAt(cut.length - 1);
  return last >= 0xd800 && last <= 0xdbff ? cut.slice(0, -1) : cut;
}

/** Cap `text` at `max` characters, replacing the overflow with a visible note. */
export function truncateWithNote(text: string, max: number, note = TRUNCATION_NOTE): string {
  if (text.length <= max) return text;
  return sliceSafe(text, max - note.length).trimEnd() + note;
}

const REPLY_PREFIX_RE = /^(?:(?:re|fwd?)(?:\[\d+\])?\s*:\s*)+/i;

/** Subject → task title: whitespace collapsed, Re:/Fwd:/Fw: stripped, capped. */
export function titleFromSubject(subject: string | null | undefined): string {
  const collapsed = (subject ?? "").replace(/\s+/g, " ").trim();
  const title = collapsed.replace(REPLY_PREFIX_RE, "").trim() || "(no subject)";
  return title.length <= LIMITS.titleMax ? title : `${sliceSafe(title, LIMITS.titleMax - 1).trimEnd()}…`;
}

const MARKDOWN_INLINE_RE = /[\\`*_[\]()<>!~]/g;

/** Backslash-escape the characters that open inline markdown (emphasis, code, links, images, HTML). */
export function escapeMarkdown(text: string): string {
  return text.replace(MARKDOWN_INLINE_RE, "\\$&");
}

/**
 * `![alt](url)` → `!\[alt](url)`. Markdown images load from wherever they
 * point the moment a task is opened, which makes them tracking pixels; an
 * escaped one renders as a link (or literal text) instead.
 */
export function escapeImageSyntax(text: string): string {
  return text.replaceAll("![", "!\\[");
}

/**
 * "Jane Doe <jane@example.com>", or the bare address when there is no usable
 * name. Both name and address are markdown-escaped, so neither can restyle the
 * line it sits on, link somewhere, or embed an image.
 */
export function formatSender(displayName: string | null | undefined, sender: string): string {
  const name = sliceSafe(
    (displayName ?? "")
      .replace(/[\u0000-\u001f\u007f]/g, " ")
      .replace(/\s+/g, " ")
      .trim(),
    100
  ).trim();
  const address = escapeMarkdown(sender);
  return name === "" || name.toLowerCase() === sender ? address : `${escapeMarkdown(name)} <${address}>`;
}

const ENTITIES = new Map<string, string>([
  ["amp", "&"], ["lt", "<"], ["gt", ">"], ["quot", '"'], ["apos", "'"], ["nbsp", " "],
  ["ndash", "–"], ["mdash", "—"], ["hellip", "…"], ["lsquo", "‘"], ["rsquo", "’"],
  ["ldquo", "“"], ["rdquo", "”"], ["bull", "•"], ["middot", "·"], ["copy", "©"],
  ["reg", "®"], ["trade", "™"],
]);

export function decodeEntities(text: string): string {
  return text.replace(/&(#x[0-9a-f]+|#\d+|[a-z]+);/gi, (whole, ref: string) => {
    if (!ref.startsWith("#")) return ENTITIES.get(ref.toLowerCase()) ?? whole;
    const hex = ref[1] === "x" || ref[1] === "X";
    const code = Number.parseInt(ref.slice(hex ? 2 : 1), hex ? 16 : 10);
    const valid = code > 0 && code <= 0x10ffff && (code < 0xd800 || code > 0xdfff);
    return valid ? String.fromCodePoint(code) : whole;
  });
}

/** A link's text and target → "label (https://x)", so the link survives as text. */
function linkAsText(label: string, href: string): string {
  const text = label.trim();
  if (text === "" || text === href) return href;
  return text.includes(href) ? text : `${text} (${href})`;
}

/** Trim each line, collapse runs of spaces, and keep at most one blank line in a row. */
function tidyLines(text: string): string {
  return text
    .split("\n")
    .map((line) => line.replace(/[ \t\u00a0]+/g, " ").trim())
    .join("\n")
    .replace(/\n{3,}/g, "\n\n")
    .trim();
}

const PARAGRAPH_TAGS = new Set([
  "p", "div", "h1", "h2", "h3", "h4", "h5", "h6", "blockquote", "pre", "table", "ul", "ol",
]);
/** Elements whose content is never text; dropped up to their closing tag. */
const RAW_TEXT_TAGS = ["script", "style", "title"] as const;
const HREF_RE = /(?:^|\s)href\s*=\s*(?:"([^"]*)"|'([^']*)'|([^\s"'>]+))/i;

function isAsciiLetter(code: number): boolean {
  return (code >= 65 && code <= 90) || (code >= 97 && code <= 122);
}

function isTagNameChar(code: number): boolean {
  return isAsciiLetter(code) || (code >= 48 && code <= 57) || code === 45 || code === 58;
}

function httpHref(attributes: string): string | null {
  const m = HREF_RE.exec(attributes);
  const href = (m?.[1] ?? m?.[2] ?? m?.[3] ?? "").trim();
  return /^https?:/i.test(href) ? href : null;
}

function emitSimpleTag(name: string, closing: boolean, emit: (text: string) => void): void {
  if (name === "br" || name === "tr") emit("\n");
  else if (name === "li") {
    if (!closing) emit("\n- ");
  } else if (PARAGRAPH_TAGS.has(name)) emit(closing ? "\n\n" : "\n");
  else if (name === "td" || name === "th") emit(" ");
}

function skipDirectiveOrComment(html: string, i: number, nextGt: (from: number) => number): number | null {
  if (html.startsWith("<!--", i)) {
    const end = html.indexOf("-->", i + 4);
    return end === -1 ? html.length : end + 3;
  }
  const after = html[i + 1];
  if (after === "!" || after === "?") {
    const end = nextGt(i + 1);
    return end === -1 ? html.length : end + 1;
  }
  return null;
}

/**
 * Readable plain text from an HTML-only email: script/style/title dropped,
 * block elements and <br> turned into line breaks, list items into "- "
 * bullets, links kept as "label (url)", common entities decoded.
 *
 * A single forward scan rather than a chain of regexes: every search starts
 * where the last one stopped, and a search that comes up empty (an unclosed
 * comment, tag or <title>) is never repeated, so the work is linear in the
 * input whatever it contains.
 */
export function htmlToText(html: string): string {
  const out: string[] = [];
  let link: { href: string; label: string[] } | null = null;
  const emit = (text: string): void => void (link === null ? out : link.label).push(text);
  const closeLink = (): void => {
    if (link !== null) out.push(linkAsText(link.label.join(""), link.href));
    link = null;
  };

  let gt = -2;
  const nextGt = (from: number): number => {
    if (gt !== -1 && gt < from) gt = html.indexOf(">", from);
    return gt;
  };
  const rawClose = new Map<string, RegExp>(
    RAW_TEXT_TAGS.map((tag) => [tag, new RegExp(`</${tag}\\b`, "gi")] as const)
  );
  const unclosed = new Set<string>();

  const skipRawTag = (name: string, from: number): number => {
    const close = unclosed.has(name) ? undefined : rawClose.get(name);
    if (close === undefined) return from;
    close.lastIndex = from;
    const match = close.exec(html);
    if (match === null) {
      unclosed.add(name);
      return from;
    }
    const closeEnd = nextGt(match.index);
    return closeEnd === -1 ? html.length : closeEnd + 1;
  };

  let i = 0;
  while (i < html.length) {
    const lt = html.indexOf("<", i);
    const textEnd = lt === -1 ? html.length : lt;
    if (textEnd > i) emit(html.slice(i, textEnd).replace(/\s+/g, " "));
    if (lt === -1) break;
    i = lt;

    const skipped = skipDirectiveOrComment(html, i, nextGt);
    if (skipped !== null) {
      i = skipped;
      continue;
    }
    const closing = html[i + 1] === "/";
    const nameStart = i + (closing ? 2 : 1);
    if (!isAsciiLetter(html.charCodeAt(nameStart))) {
      emit("<");
      i += 1;
      continue;
    }
    const end = nextGt(nameStart);
    if (end === -1) break;
    let nameEnd = nameStart;
    while (nameEnd < end && isTagNameChar(html.charCodeAt(nameEnd))) nameEnd++;
    const name = html.slice(nameStart, nameEnd).toLowerCase();
    i = end + 1;

    if (!closing && rawClose.has(name)) {
      i = skipRawTag(name, i);
      continue;
    }
    if (name === "a") {
      closeLink();
      const href = closing ? null : httpHref(html.slice(nameEnd, end));
      if (href !== null) link = { href, label: [] };
    } else {
      emitSimpleTag(name, closing, emit);
    }
  }
  closeLink();
  return tidyLines(decodeEntities(out.join("")));
}

function normalizeNewlines(text: string): string {
  return text.replace(/\r\n?/g, "\n");
}

/** A part cut to BODY_SOURCE_MAX, and whether anything was cut. */
export function clip(part: string | undefined): { value: string; cut: boolean } {
  const value = part ?? "";
  return value.length > BODY_SOURCE_MAX
    ? { value: sliceSafe(value, BODY_SOURCE_MAX), cut: true }
    : { value, cut: false };
}

/**
 * The message's own words: the text part, else the HTML part flattened to
 * text. Each part is cut to BODY_SOURCE_MAX before anything else touches it,
 * with a visible note when that dropped something.
 */
export function bodyText(parsed: Pick<Email, "text" | "html">): string {
  const text = clip(parsed.text);
  const plain = normalizeNewlines(text.value).trim();
  if (plain !== "") return text.cut ? plain + TRUNCATION_NOTE : plain;
  if (!parsed.html) return "";
  const html = clip(parsed.html);
  const flattened = htmlToText(html.value);
  return html.cut && flattened !== "" ? flattened + TRUNCATION_NOTE : flattened;
}

/**
 * Email line breaks are meaningful (signatures, addresses, short lists), but a
 * single newline in markdown is a soft break that reflows into a space. Two
 * trailing spaces make it a hard break in the web editor, and the side-effects
 * email renderer trims them away, so neither surface shows them.
 */
export function hardBreaks(text: string): string {
  const lines = text.split("\n");
  return lines
    .map((line, i) =>
      line.trim() !== "" && (lines[i + 1] ?? "").trim() !== "" ? `${line.trimEnd()}  ` : line
    )
    .join("\n");
}

const ORIGINAL_MESSAGE_RE = /^-{2,}\s*Original Message\s*-{2,}$/i;
const RULE_RE = /^(?:_{10,}|-{10,})$/;
const OUTLOOK_FROM_RE = /^\*?From:\*?\s/i;
const OUTLOOK_SENT_RE = /^\*?(?:Sent|Date):\*?\s/i;
const WROTE_RE = /\bwrote:$/;

/** Index of the line where quoted history starts, or `lines.length` if none. */
function quoteStart(lines: readonly string[]): number {
  for (let i = 0; i < lines.length; i++) {
    const line = lines[i]!.trim();
    if (ORIGINAL_MESSAGE_RE.test(line)) return i;
    // Gmail/Apple: "On Mon, … Jane <jane@example.com> wrote:", sometimes wrapped
    // so "wrote:" lands on the following line.
    if (/^On\s/.test(line) && (WROTE_RE.test(line) || WROTE_RE.test(lines[i + 1]?.trim() ?? ""))) {
      return i;
    }
    // Outlook: a "From:" header block with "Sent:" (or "Date:") just below it,
    // often under a rule of underscores.
    const next = lines.slice(i + 1, i + 4).map((l) => l.trim());
    if (OUTLOOK_FROM_RE.test(line) && next.some((l) => OUTLOOK_SENT_RE.test(l))) {
      return i > 0 && RULE_RE.test(lines[i - 1]!.trim()) ? i - 1 : i;
    }
  }
  return lines.length;
}

/** A reply with its quoted history removed, so the comment holds only what's new. */
export function stripQuotedReply(text: string): string {
  const lines = normalizeNewlines(text).split("\n");
  const kept = lines.slice(0, quoteStart(lines));
  while (kept.length > 0) {
    const last = kept[kept.length - 1]!.trim();
    if (last !== "" && !last.startsWith(">")) break;
    kept.pop();
  }
  return kept.join("\n").trim();
}

/** What the formatters need to know about a message beyond its text. */
export interface MessageNotes {
  /** From `senderAuthentication`; false puts UNVERIFIED_NOTE first. */
  authenticated: boolean;
  /** Attachments dropped over MAX_ATTACHMENTS. */
  skippedAttachments: number;
}

function skippedNote(skipped: number): string | null {
  if (skipped <= 0) return null;
  const what = skipped === 1 ? "1 more attachment was" : `${skipped} more attachments were`;
  return `_${what} not saved: at most ${MAX_ATTACHMENTS} are kept per email._`;
}

/** The lines above the message text, which truncation never reaches. */
function preamble(fromLine: string, notes: MessageNotes): string {
  return [notes.authenticated ? null : UNVERIFIED_NOTE, fromLine, skippedNote(notes.skippedAttachments)]
    .filter((line): line is string => line !== null)
    .join("\n\n");
}

export function formatDescription(from: string, body: string, notes: MessageNotes): string {
  const text = body === "" ? "_No message text._" : hardBreaks(escapeImageSyntax(body));
  return truncateWithNote(`${preamble(`**From:** ${from}`, notes)}\n\n${text}`, LIMITS.descriptionMax);
}

export function formatCommentBody(
  from: string,
  reply: string,
  attachmentCount: number,
  notes: MessageNotes
): string {
  let text = hardBreaks(escapeImageSyntax(reply));
  if (text === "") {
    text =
      attachmentCount > 0
        ? `_No message text; ${attachmentCount === 1 ? "1 attachment" : `${attachmentCount} attachments`} added to the task._`
        : "_No message text._";
  }
  return truncateWithNote(`${preamble(`**Email reply from** ${from}`, notes)}\n\n${text}`, LIMITS.commentBodyMax);
}
