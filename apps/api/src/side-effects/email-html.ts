const escapeHtml = (s: string) =>
  s
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/"/g, "&quot;");

const LINK_STYLE = "color:#4f46e5;text-decoration:underline";
const CODE_STYLE =
  "font-family:ui-monospace,SFMono-Regular,Menlo,Consolas,monospace;" +
  "font-size:13px;background-color:#f3f4f6;padding:1px 4px;border-radius:3px";

function inline(text: string): string {
  return escapeHtml(text)
    .replace(/`([^`]+)`/g, `<code style="${CODE_STYLE}">$1</code>`)
    .replace(
      /\[([^\]]+)\]\((https?:\/\/[^\s)]+)\)/g,
      `<a href="$2" style="${LINK_STYLE}">$1</a>`
    )
    // Autolink bare URLs. Requiring start-of-string/whitespace/( before the
    // URL keeps this from re-linking hrefs and link text produced above.
    .replace(/(^|[\s(])(https?:\/\/[^\s<]+)/g, (_whole, pre: string, url: string) => {
      const trimmed = url.replace(/[.,;:!?)\]]+$/, "");
      const rest = url.slice(trimmed.length);
      return `${pre}<a href="${trimmed}" style="${LINK_STYLE}">${trimmed}</a>${rest}`;
    })
    .replace(/\*\*([^*]+)\*\*/g, "<strong>$1</strong>")
    .replace(/(^|[^*])\*([^*\n]+)\*/g, "$1<em>$2</em>");
}

const HEADING_SIZES = ["22px", "18px", "16px", "14px", "14px", "14px"] as const;

/**
 * Just enough markdown for automation and notification emails: ATX headings,
 * bullet and numbered lists, blockquotes, bold/italic/code, markdown links and
 * autolinked bare URLs, horizontal rules, paragraphs. All input is
 * HTML-escaped before any transform (task descriptions and comments are user
 * content), so anything fancier degrades to escaped text. Returns a fragment;
 * renderEmailHtml wraps it in the branded shell.
 */
export function markdownToHtml(markdown: string): string {
  const out: string[] = [];
  let listTag: "ul" | "ol" | null = null;
  let paragraph: string[] = [];
  let quote: string[] = [];

  const closeParagraph = () => {
    if (paragraph.length > 0) {
      out.push(`<p style="margin:0 0 12px">${inline(paragraph.join(" "))}</p>`);
      paragraph = [];
    }
  };
  const closeList = () => {
    if (listTag !== null) {
      out.push(`</${listTag}>`);
      listTag = null;
    }
  };
  const closeQuote = () => {
    if (quote.length > 0) {
      out.push(
        '<blockquote style="margin:0 0 12px;padding:2px 0 2px 12px;' +
          'border-left:3px solid #d1d5db;color:#4b5563">' +
          quote.map((line) => inline(line)).join("<br />") +
          "</blockquote>"
      );
      quote = [];
    }
  };
  const emitListItem = (tag: "ul" | "ol", text: string) => {
    closeParagraph();
    if (listTag !== tag) {
      closeList();
      out.push(`<${tag} style="margin:0 0 12px;padding-left:24px">`);
      listTag = tag;
    }
    out.push(`<li>${inline(text)}</li>`);
  };

  for (const rawLine of markdown.replace(/\r\n/g, "\n").split("\n")) {
    const line = rawLine.trim();

    const quoted = /^>\s?(.*)$/.exec(line)?.[1];
    if (quoted !== undefined) {
      closeParagraph();
      closeList();
      quote.push(quoted);
      continue;
    }
    closeQuote();

    if (line.length === 0) {
      closeParagraph();
      closeList();
      continue;
    }

    if (/^(---+|\*\*\*+)$/.test(line)) {
      closeParagraph();
      closeList();
      out.push('<hr style="border:none;border-top:1px solid #e5e7eb;margin:16px 0" />');
      continue;
    }

    const heading = /^(#{1,6})\s+(.*)$/.exec(line);
    if (heading?.[1] && heading[2] !== undefined) {
      closeParagraph();
      closeList();
      const level = heading[1].length;
      out.push(
        `<h${level} style="margin:16px 0 8px;font-size:${HEADING_SIZES[level - 1]};` +
          `line-height:1.3">${inline(heading[2])}</h${level}>`
      );
      continue;
    }

    const bulletText = /^[-*+]\s+(.*)$/.exec(line)?.[1];
    if (bulletText !== undefined) {
      emitListItem("ul", bulletText);
      continue;
    }

    const numberedText = /^\d+[.)]\s+(.*)$/.exec(line)?.[1];
    if (numberedText !== undefined) {
      emitListItem("ol", numberedText);
      continue;
    }

    closeList();
    paragraph.push(line);
  }
  closeParagraph();
  closeList();
  closeQuote();

  return out.join("\n");
}

export interface EmailShellOptions {
  /**
   * "internal" recipients are workspace members (system notifications) whose
   * footer may link back to the app. "external" recipients (automation
   * send_email rules, e.g. clients) get a plain unlinked "Sent via {brand}" —
   * they have no Flow access, so nothing in the shell links to it.
   */
  audience: "internal" | "external";
  /** Footer link host for internal mail, e.g. "flow.example.com". */
  appHostname: string;
  /** Wordmark shown in the shell header, e.g. from emailBrandName(env). */
  brandName: string;
}

/**
 * Render markdown into the branded, email-client-safe HTML shell: inline
 * styles only, single centered column capped at 600px, system font stack, no
 * images, no external resources.
 */
export function renderEmailHtml(markdown: string, opts: EmailShellOptions): string {
  const host = escapeHtml(opts.appHostname);
  const brand = escapeHtml(opts.brandName);
  const footer =
    opts.audience === "internal"
      ? `Sent by ${brand} · <a href="https://${host}" style="color:#9aa0ab;text-decoration:underline">${host}</a>`
      : `Sent via ${brand}`;

  return (
    '<div style="margin:0;padding:24px 12px;background-color:#f4f5f7">' +
    '<div style="max-width:600px;margin:0 auto;background-color:#ffffff;' +
    "border:1px solid #e4e6ea;border-top:3px solid #4f46e5;border-radius:6px;" +
    "padding:28px 32px;font-family:-apple-system,'Segoe UI',Roboto,Helvetica,Arial,sans-serif;" +
    'font-size:14px;line-height:1.55;color:#1f2430">' +
    '<div style="margin:0 0 20px;padding:0 0 14px;border-bottom:1px solid #eceef1">' +
    `<div style="font-size:16px;font-weight:600;color:#111827">${brand}</div>` +
    '<div style="font-size:12px;color:#8b919e;margin-top:2px">via Flow</div>' +
    "</div>" +
    markdownToHtml(markdown) +
    '<div style="margin:24px 0 0;padding:14px 0 0;border-top:1px solid #eceef1;' +
    `font-size:12px;color:#9aa0ab">${footer}</div>` +
    "</div>" +
    "</div>"
  );
}
