import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { EMAIL_INGEST_PERMANENT_ERROR, type IngestEmailInput } from "@flow/core";
import { LIMITS } from "@flow/shared";
import type { Env } from "./env.js";
import { ApiError } from "./errors.js";

const mocks = vi.hoisted(() => ({
  workspace: vi.fn(),
  findOwnerActor: vi.fn(),
}));

// @flow/core's index pulls in the DO class, whose base class only exists in workerd.
vi.mock("cloudflare:workers", () => ({ DurableObject: class {}, WorkerEntrypoint: class {} }));
vi.mock("./do.js", () => ({ workspace: mocks.workspace }));
vi.mock("./auth.js", () => ({ findOwnerActor: mocks.findOwnerActor }));

import { ACK_SUBJECT } from "./email-intake/ack.js";
import { attachmentFilename, deleteUploads } from "./email-intake/attachments.js";
import {
  authenticationLog,
  classifyMail,
  isCloudflareAuthservId,
  parseAuthResults,
  senderAuthentication,
  type RawHeader,
} from "./email-intake/auth-results.js";
import {
  BODY_SOURCE_MAX,
  MAX_ATTACHMENTS,
  UNVERIFIED_NOTE,
  bodyText,
  decodeEntities,
  escapeImageSyntax,
  formatCommentBody,
  formatDescription,
  formatSender,
  hardBreaks,
  htmlToText,
  stripQuotedReply,
  titleFromSubject,
  truncateWithNote,
  type MessageNotes,
} from "./email-intake/content.js";
import {
  MAX_REFERENCE_IDS,
  PERMANENT_REJECT,
  REJECT_REASONS,
  fallbackMessageId,
  handleEmail,
  isPermanentIngestError,
  normalizeSender,
  parseAlias,
  referenceIds,
} from "./email-intake/index.js";
import { HEADER_VALUE_MAX_BYTES, threadingHeaders } from "./email-thread.js";
import { muteConsole } from "./routes/testkit.js";
import { DEFAULT_EMAIL_FROM } from "./side-effects/email-config.js";

// ---------------------------------------------------------------------------
// Pure helpers
// ---------------------------------------------------------------------------

describe("parseAlias / normalizeSender", () => {
  // The lowercased local part, without a +suffix.
  it.each([
    ["Acme@tickets.example.com", "acme"],
    ["acme+urgent@tickets.example.com", "acme"],
    ["<Front.Desk@tickets.example.com>", "front.desk"],
  ])("reads the alias of %s as %s", (address, alias) => {
    expect(parseAlias(address)).toBe(alias);
  });

  // The null sender becomes empty.
  it.each([
    [" Jane@Example.COM ", "jane@example.com"],
    ["<>", ""],
    ["", ""],
  ])("normalizes the envelope sender %j to %j", (address, sender) => {
    expect(normalizeSender(address)).toBe(sender);
  });
});

describe("classifyMail", () => {
  it.each<[string, string, Record<string, string>]>([
    ["bounce", "", {}],
    ["bounce", "mailer-daemon@mx.example.com", {}],
    ["bounce", "postmaster@example.com", {}],
    ["auto_reply", "jane@example.com", { "Auto-Submitted": "auto-replied" }],
    ["auto_reply", "jane@example.com", { "Auto-Submitted": "Auto-Replied; owner=x" }],
    ["auto_reply", "jane@example.com", { "X-Autoreply": "yes" }],
    ["auto_reply", "jane@example.com", { "X-Autorespond": "on" }],
    ["auto_reply", "jane@example.com", { Subject: "Automatic reply: Printer" }],
    ["auto_reply", "jane@example.com", { Subject: "Out of Office AutoReply: Printer" }],
    // RFC 2047-encoded subjects are decoded before matching.
    ["auto_reply", "jane@example.com", { Subject: "=?UTF-8?Q?Automatic_reply:_Caf=C3=A9?=" }],
    // Bulk and auto-generated mail: a ticket is allowed, an ack is not.
    ["automated", "jane@example.com", { "Auto-Submitted": "auto-generated" }],
    ["automated", "jane@example.com", { Precedence: "bulk" }],
    ["automated", "jane@example.com", { Precedence: "list" }],
    ["automated", "jane@example.com", { Precedence: "junk" }],
    ["automated", "jane@example.com", { Precedence: "auto_reply" }],
    ["automated", "jane@example.com", { "List-Id": "<news.example.com>" }],
    ["automated", "jane@example.com", { "List-Unsubscribe": "<mailto:unsub@example.com>" }],
    ["automated", "jane@example.com", { "X-Auto-Response-Suppress": "All" }],
    ["automated", "noreply@example.com", {}],
    ["automated", "do-not-reply+x@example.com", {}],
    ["personal", "jane@example.com", {}],
    ["personal", "jane@example.com", { "Auto-Submitted": "no" }],
    ["personal", "noreen@example.com", { Subject: "Out of office supplies" }],
  ])("%s: mail from %j with %j", (kind, sender, headers) => {
    expect(classifyMail(sender, new Headers(headers))).toBe(kind);
  });
});

// ---------------------------------------------------------------------------
// Sender authentication
// ---------------------------------------------------------------------------

const hdr = (key: string, value: string): RawHeader => ({ key, value });
const cfArc = (results: string, authserv = "mx.cloudflare.net"): RawHeader =>
  hdr("arc-authentication-results", `i=1; ${authserv}; ${results}`);
const cfAr = (results: string, authserv = "mx.cloudflare.net"): RawHeader =>
  hdr("authentication-results", `${authserv}; ${results}`);

/** What Cloudflare's receiving MTA is expected to write for an aligned Google Workspace sender. */
const CF_RESULTS =
  "dkim=pass header.d=example.com header.s=google header.b=AbC123; " +
  "dmarc=pass header.from=example.com policy.dmarc=none; " +
  "spf=pass (mx.cloudflare.net: domain of jane@example.com designates 192.0.2.1 as permitted sender) " +
  "smtp.mailfrom=jane@example.com; arc=none smtp.remote-ip=192.0.2.1";

describe("parseAuthResults", () => {
  it("reads the ARC instance, the authserv-id and each method's properties", () => {
    const parsed = parseAuthResults(`i=2; MX.Cloudflare.NET; ${CF_RESULTS}`);
    expect(parsed.instance).toBe(2);
    expect(parsed.authservId).toBe("mx.cloudflare.net");
    expect(parsed.results.map((r) => [r.method, r.result])).toEqual([
      ["dkim", "pass"],
      ["dmarc", "pass"],
      ["spf", "pass"],
      ["arc", "none"],
    ]);
    expect(parsed.results[0]!.props.get("header.d")).toBe("example.com");
    expect(parsed.results[2]!.props.get("smtp.mailfrom")).toBe("jane@example.com");
  });

  it("drops comments and keeps quoted strings whole, so neither can add a clause or a property", () => {
    const parsed = parseAuthResults(
      'mx.cloudflare.net; spf=fail (x; dkim=pass header.d=example.com) smtp.mailfrom=a.example; ' +
        'dkim=fail reason="dkim=pass header.d=example.com; spf=pass" header.d=b.example'
    );
    expect(parsed.instance).toBeNull();
    expect(parsed.results.map((r) => [r.method, r.result, [...r.props]])).toEqual([
      ["spf", "fail", [["smtp.mailfrom", "a.example"]]],
      ["dkim", "fail", [["header.d", "b.example"]]],
    ]);
  });

  it("tolerates whitespace around = and a method version", () => {
    const [result] = parseAuthResults("mx.cloudflare.net 1; dkim/1 = pass header.d = example.com").results;
    expect(result).toMatchObject({ method: "dkim", result: "pass" });
    expect(result!.props.get("header.d")).toBe("example.com");
  });
});

describe("isCloudflareAuthservId", () => {
  // Cloudflare's hosts, and nothing that merely contains the name.
  it.each([
    ["mx.cloudflare.net", true],
    ["mx.cloudflare.com", true],
    ["cloudflare.net", true],
    ["evilcloudflare.net", false],
    ["mx.cloudflare.net.attacker.example", false],
    ["mx.google.com", false],
    ["", false],
  ])("%j: %s", (authservId, isCloudflare) => {
    expect(isCloudflareAuthservId(authservId)).toBe(isCloudflare);
  });
});

describe("senderAuthentication", () => {
  it.each<[string | null, string, RawHeader[], string?]>([
    ["dmarc", "Cloudflare's ARC results for an aligned sender", [cfArc(CF_RESULTS)]],
    ["dmarc", "Cloudflare's plain results for an aligned sender", [cfAr(CF_RESULTS)]],
    [
      // MAIL FROM:<anyone@example.com>, signed by attacker.example, SPF permerror.
      null,
      "the forged-MAIL-FROM attack: a pass for the attacker's own domain",
      [
        cfArc(
          "dkim=pass header.d=attacker.example; dmarc=pass header.from=attacker.example; " +
            "spf=permerror smtp.mailfrom=jane@example.com"
        ),
      ],
    ],
    // DMARC counts only for the sender's domain or a parent of it.
    ["dmarc", "DMARC for a parent domain", [cfArc("dmarc=pass header.from=example.com")], "jane@mail.example.com"],
    [null, "DMARC for a subdomain", [cfArc("dmarc=pass header.from=mail.example.com")]],
    [null, "DMARC for no domain", [cfArc("dmarc=pass")]],
    [null, "a DMARC failure", [cfArc("dmarc=fail header.from=example.com")]],
    // DKIM counts for header.d equal to or a parent of the sender's domain.
    ["dkim", "DKIM for the sender's domain", [cfArc("dkim=pass header.d=example.com")]],
    ["dkim", "DKIM for a parent domain", [cfArc("dkim=pass header.d=example.com")], "jane@mail.example.com"],
    ["dkim", "DKIM by header.i", [cfArc("dkim=pass header.i=@example.com")]],
    [null, "DKIM for a subdomain", [cfArc("dkim=pass header.d=mail.example.com")]],
    [null, "DKIM for a lookalike", [cfArc("dkim=pass header.d=notexample.com")]],
    [null, "a DKIM failure", [cfArc("dkim=fail header.d=example.com")]],
    // SPF counts only for smtp.mailfrom in the sender's own domain.
    ["spf", "SPF for the sender", [cfArc("spf=pass smtp.mailfrom=jane@example.com")]],
    ["spf", "SPF for the bare domain", [cfArc("spf=pass smtp.mailfrom=example.com")]],
    [null, "SPF for another domain", [cfArc("spf=pass smtp.mailfrom=bob@attacker.example")]],
    [null, "SPF for a subdomain", [cfArc("spf=pass smtp.mailfrom=jane@sub.example.com")]],
    [null, "an SPF softfail", [cfArc("spf=softfail smtp.mailfrom=jane@example.com")]],
    // Results from any other authserv-id are ignored.
    [null, "Google's own results", [cfArc(CF_RESULTS, "mx.google.com")]],
    [null, "a host dressed up as Cloudflare's", [cfAr(CF_RESULTS, "mx.cloudflare.net.attacker.example")]],
    // Only the topmost header of each kind is read, so a sender's own copy
    // below Cloudflare's is ignored.
    [
      null,
      "a forged ARC header below the real one",
      [
        cfArc("dkim=pass header.d=attacker.example; spf=permerror smtp.mailfrom=jane@example.com"),
        cfArc("dmarc=pass header.from=example.com"),
      ],
    ],
    [
      null,
      "Cloudflare-looking results under a non-Cloudflare topmost header",
      [cfAr("none", "mx.attacker.example"), cfAr("dmarc=pass header.from=example.com")],
    ],
    [
      null,
      "a comment that reads like a pass",
      [cfArc("spf=fail (mx.cloudflare.net: dkim=pass; header.d=example.com) smtp.mailfrom=bob@attacker.example")],
    ],
    [
      null,
      "a reason that reads like a pass",
      [cfArc('dkim=fail reason="dkim=pass header.d=example.com" header.d=attacker.example')],
    ],
    [
      "dkim",
      "any letter case",
      [hdr("ARC-Authentication-Results", "i=1; MX.CLOUDFLARE.NET; DKIM=Pass Header.D=Example.COM")],
    ],
    // Fails safe.
    [null, "no results", []],
    [null, "Received-SPF alone", [hdr("received-spf", "pass (mx.cloudflare.net)")]],
    [null, "no sender", [cfArc(CF_RESULTS)], ""],
    [null, "a no-result header", [cfAr("none")]],
  ])("authenticates by %s: %s", (via, _what, headers, sender = "jane@example.com") => {
    expect(senderAuthentication(headers, sender)).toEqual({ authenticated: via !== null, via });
  });
});

describe("authenticationLog", () => {
  it("logs result tokens and domains, never local parts or comments", () => {
    const headers = [
      cfArc(CF_RESULTS),
      hdr("received-spf", "pass (mx.cloudflare.net: domain of jane@example.com designates 192.0.2.1) receiver=x"),
      hdr("received", "from mail.example.com by mx.cloudflare.net"),
      hdr("authentication-results", "jane@example.com; dmarc=pass header.from=jane@example.com"),
    ];
    const log = authenticationLog(headers);
    expect(log).toEqual({
      authHeaders: [
        {
          h: "arc-authentication-results",
          pos: 0,
          i: 1,
          authserv: "mx.cloudflare.net",
          cf: true,
          dmarc: [{ r: "pass", d: "example.com" }],
          dkim: [{ r: "pass", d: "example.com" }],
          spf: [{ r: "pass", d: "example.com" }],
        },
        {
          h: "authentication-results",
          pos: 3,
          i: null,
          authserv: "?",
          cf: false,
          dmarc: [{ r: "pass", d: "example.com" }],
          dkim: [],
          spf: [],
        },
      ],
      authHeaderCount: 2,
      firstReceivedPos: 2,
      receivedSpf: "pass",
    });
    expect(JSON.stringify(log)).not.toContain("jane");
    expect(JSON.stringify(log)).not.toContain("192.0.2.1");
  });

  it("caps how many headers it describes", () => {
    const log = authenticationLog(Array.from({ length: 50 }, () => cfArc(CF_RESULTS)));
    expect(log.authHeaders).toHaveLength(8);
    expect(log.authHeaderCount).toBe(50);
  });
});

// ---------------------------------------------------------------------------
// Text
// ---------------------------------------------------------------------------

describe("titleFromSubject", () => {
  it.each([
    ["collapses whitespace and strips reply/forward prefixes", "Re: FW:  Printer \n  broken", "Printer broken"],
    ["strips counted prefixes", "RE: Fwd: Re[2]: printer jam", "printer jam"],
    ["leaves a word that merely starts with Re", "Renewal notice", "Renewal notice"],
    ["falls back for a missing subject", undefined, "(no subject)"],
    ["falls back for a blank subject", "  ", "(no subject)"],
    ["falls back for a prefix-only subject", "Re:", "(no subject)"],
    ["caps at LIMITS.titleMax", "a".repeat(LIMITS.titleMax + 50), `${"a".repeat(LIMITS.titleMax - 1)}…`],
  ])("%s", (_what, subject, title) => {
    expect(titleFromSubject(subject)).toBe(title);
  });
});

describe("formatSender", () => {
  it.each([
    ["shows the display name beside the envelope address", "Jane Doe", "Jane Doe <jane@example.com>"],
    ["escapes parentheses", "Jane (Front Desk)", "Jane \\(Front Desk\\) <jane@example.com>"],
    [
      "escapes markdown in the name so it can't restyle the line",
      "*Jane* _[Doe]_ <x>",
      "\\*Jane\\* \\_\\[Doe\\]\\_ \\<x\\> <jane@example.com>",
    ],
    ["keeps the name on one line", "Jane\r\nBcc: x", "Jane Bcc: x <jane@example.com>"],
    ["uses the bare address when there is no name", "", "jane@example.com"],
    ["uses the bare address when the name repeats it", "JANE@example.com", "jane@example.com"],
    ["uses the bare address when the name is missing", undefined, "jane@example.com"],
  ])("%s", (_what, name, formatted) => {
    expect(formatSender(name, "jane@example.com")).toBe(formatted);
  });

  it("escapes markdown in the address, which an @domain allowlist leaves to the sender", () => {
    expect(formatSender("", "![x](https://t.example/p)@example.com")).toBe(
      "\\!\\[x\\]\\(https://t.example/p\\)@example.com"
    );
  });
});

describe("escapeImageSyntax", () => {
  it("turns every markdown image into a non-image, leaving links alone", () => {
    expect(escapeImageSyntax("a ![pixel](https://t.example/p.gif) [link](https://x.example) ![r][1]")).toBe(
      "a !\\[pixel](https://t.example/p.gif) [link](https://x.example) !\\[r][1]"
    );
  });
});

describe("htmlToText", () => {
  it.each([
    [
      "drops style/script/head and turns blocks into lines",
      "<html><head><title>x</title><style>p{color:red}</style></head><body>" +
        "<p>Hello&nbsp;team,</p><p>Please see <a href=\"https://example.com/x?a=1&amp;b=2\">the page</a>." +
        "<br>Line two</p><ul><li>One</li><li>Two &amp; three</li></ul>" +
        "<script>alert(1)</script><div>Bye &lt;3</div></body></html>",
      "Hello team,\n\nPlease see the page (https://example.com/x?a=1&b=2).\nLine two\n\n- One\n- Two & three\n\nBye <3",
    ],
    [
      "keeps a link once when its text is already the URL",
      '<a href="https://example.com">https://example.com</a>',
      "https://example.com",
    ],
    [
      "collapses source whitespace and blank-line runs",
      "<div>\n  a\n  b\n</div><div></div><div></div><div>c</div>",
      "a b\n\nc",
    ],
    [
      "keeps link text that wraps blocks, with a single-quoted href",
      "<a href='https://x.example'><div>Pay now</div></a>",
      "Pay now (https://x.example)",
    ],
    ["reads an unquoted href", "<a href=https://x.example>here</a>", "here (https://x.example)"],
    ["leaves out a mailto: href", '<a href="mailto:x@example.com">mail</a>', "mail"],
    // Unclosed and malformed markup never loses the text.
    ["handles an unclosed link", '<p>See <a href="https://x.example">the doc', "See the doc (https://x.example)"],
    ["handles an unclosed title", "<title>Subject<p>Body text", "Subject\nBody text"],
    ["handles a bare < and an unclosed comment", "<p>a < b and c</p><!-- hidden", "a < b and c"],
    ["handles an unterminated tag", "<p>kept</p><div", "kept"],
  ])("%s", (_what, html, text) => {
    expect(htmlToText(html)).toBe(text);
  });

  it.each([
    ["unclosed links", '<a href="https://x.example/">'.repeat(110_000)],
    ["unclosed titles", "<title>x".repeat(400_000)],
    ["unclosed links and titles", '<a href="https://x.example/"><title>'.repeat(80_000)],
    ["unclosed comments", "<!--x".repeat(600_000)],
    ["bare angle brackets", "<".repeat(3_000_000)],
    ["unterminated tags", "<li".repeat(1_000_000)],
    ["long entity-like runs", `&#${"1".repeat(3_000_000)}`],
  ])("stays linear on pathological input: %s", (_what, html) => {
    const start = performance.now();
    htmlToText(html);
    expect(performance.now() - start).toBeLessThan(1000);
  });
});

describe("decodeEntities", () => {
  it("decodes named, decimal and hex references", () => {
    expect(decodeEntities("&rsquo;&#169;&#x1F600;&AMP;")).toBe("’©😀&");
  });

  it("leaves unknown names, prototype keys and lone surrogates alone", () => {
    expect(decodeEntities("&bogus; &constructor; &#55296;")).toBe("&bogus; &constructor; &#55296;");
  });
});

describe("bodyText", () => {
  it.each([
    ["prefers the text part and normalises newlines", { text: "  a\r\nb\r\n", html: "<p>ignored</p>" }, "a\nb"],
    ["falls back to the HTML part", { text: " \n", html: "<p>From html</p>" }, "From html"],
    ["falls back to nothing", { text: undefined, html: undefined }, ""],
  ])("%s", (_what, parts, text) => {
    expect(bodyText(parts)).toBe(text);
  });

  it.each([
    ["text", { text: "x".repeat(BODY_SOURCE_MAX * 3), html: undefined }],
    ["HTML", { text: undefined, html: `<p>${"y".repeat(BODY_SOURCE_MAX * 3)}</p>` }],
  ])("cuts an oversized %s part before transforming it, and says so", (_what, parts) => {
    const text = bodyText(parts);
    expect(text.length).toBeLessThan(BODY_SOURCE_MAX + 200);
    expect(text).toContain("Truncated");
  });
});

describe("hardBreaks", () => {
  it("hard-breaks lines inside a paragraph only", () => {
    expect(hardBreaks("Thanks,\nJane\n\nNext")).toBe("Thanks,  \nJane\n\nNext");
  });
});

describe("stripQuotedReply", () => {
  it.each([
    [
      "cuts at a Gmail attribution line",
      "Works now.\n\nOn Mon, Oct 13, 2026 at 9:05 AM Jane <jane@example.com> wrote:\n> old",
      "Works now.",
    ],
    [
      "cuts at an attribution that wraps before 'wrote:'",
      "Works now.\n\nOn Mon, Oct 13, 2026 at 9:05 AM Jane Doe <\njane@example.com> wrote:\n> old",
      "Works now.",
    ],
    [
      "cuts at Outlook's Original Message separator",
      "Fine.\n-----Original Message-----\nFrom: x\nold",
      "Fine.",
    ],
    [
      "cuts at an Outlook From:/Sent: header block and its rule",
      "Attached.\n\n________________________________\nFrom: Example Co <flow@mail.example.com>\n" +
        "Sent: Monday, October 13, 2026 9:05 AM\nTo: Jane\nSubject: Re: Printer\n\nold text",
      "Attached.",
    ],
    [
      "drops trailing > lines but keeps inline quoting",
      "> you asked\nmy answer\n\n> old 1\n> old 2\n",
      "> you asked\nmy answer",
    ],
    ["leaves a body with no quote alone", "From: the front desk, all good", "From: the front desk, all good"],
    ["empties a fully quoted body", "> only quoted", ""],
  ])("%s", (_what, body, reply) => {
    expect(stripQuotedReply(body)).toBe(reply);
  });
});

describe("truncation and formatting", () => {
  const FROM = "j@example.com";
  const VERIFIED: MessageNotes = { authenticated: true, skippedAttachments: 0 };
  const UNVERIFIED: MessageNotes = { authenticated: false, skippedAttachments: 0 };

  it("leaves text under the cap untouched", () => {
    expect(truncateWithNote("short", 10)).toBe("short");
  });

  it.each([
    ["text", truncateWithNote("x".repeat(500), 200), 200],
    ["a description", formatDescription(FROM, "y".repeat(LIMITS.descriptionMax), VERIFIED), LIMITS.descriptionMax],
    ["a comment", formatCommentBody(FROM, "z".repeat(LIMITS.commentBodyMax), 0, VERIFIED), LIMITS.commentBodyMax],
  ])("truncates %s to exactly the cap with a visible note", (_what, truncated, cap) => {
    expect(truncated).toHaveLength(cap);
    expect(truncated).toContain("Truncated");
  });

  it.each([
    ["puts the From line above the body", "a\nb", "a  \nb"],
    ["says so when there is no text", "", "_No message text._"],
    ["escapes markdown images", "see ![x](https://t.example/p.gif)", "see !\\[x](https://t.example/p.gif)"],
  ])("description: %s", (_what, body, formatted) => {
    expect(formatDescription(FROM, body, VERIFIED)).toBe(`**From:** ${FROM}\n\n${formatted}`);
  });

  it("marks an unverified sender first and notes skipped attachments, above anything truncation cuts", () => {
    const notes = { authenticated: false, skippedAttachments: 3 };
    const description = formatDescription(FROM, "z".repeat(LIMITS.descriptionMax), notes);
    const top = `${UNVERIFIED_NOTE}\n\n**From:** ${FROM}\n\n_3 more attachments were not saved`;
    expect(description.slice(0, top.length)).toBe(top);
    expect(description).toHaveLength(LIMITS.descriptionMax);
  });

  it.each([
    ["formats a reply", "ok", 0, "ok"],
    ["says so when only attachments came", "", 2, "_No message text; 2 attachments added to the task._"],
    ["says so when nothing came", "", 0, "_No message text._"],
    ["escapes markdown images", "![x](https://t.example/p.gif)", 0, "!\\[x](https://t.example/p.gif)"],
  ])("comment: %s, marked when the sender is unverified", (_what, body, attachments, formatted) => {
    const comment = `**Email reply from** ${FROM}\n\n${formatted}`;
    expect(formatCommentBody(FROM, body, attachments, VERIFIED)).toBe(comment);
    expect(formatCommentBody(FROM, body, attachments, UNVERIFIED)).toBe(`${UNVERIFIED_NOTE}\n\n${comment}`);
  });
});

describe("attachmentFilename", () => {
  it.each([
    ["sanitizes the sender's name like uploads do", "../../etc/passwd", 1, "text/plain", "passwd"],
    ["drops quotes", 'a"b.pdf', 1, "application/pdf", "ab.pdf"],
    ["falls back to attachment-N plus an extension from the type", null, 2, "image/png", "attachment-2.png"],
    ["falls back for a dots-only name", "...", 3, "application/pdf", "attachment-3.pdf"],
    ["falls back to .bin for an unknown type", "  ", 1, "application/x-unknown", "attachment-1.bin"],
  ])("%s", (_what, name, position, mimeType, filename) => {
    expect(attachmentFilename(name, position, mimeType)).toBe(filename);
  });
});

describe("threadingHeaders", () => {
  it("points at the original and appends it to its References", () => {
    expect(threadingHeaders("m3@example.com", ["m1@example.com", "m2@example.com"])).toEqual({
      "In-Reply-To": "<m3@example.com>",
      References: "<m1@example.com> <m2@example.com> <m3@example.com>",
    });
  });

  it("has nothing to point at for a synthesized id", () => {
    expect(threadingHeaders("sha256:abc", [])).toBeNull();
  });

  it("drops ids from the middle to fit the header cap, keeping the root and the newest", () => {
    const parents = Array.from({ length: 200 }, (_, i) => `id-${i}@example.com`);
    const references = threadingHeaders("last@example.com", parents)?.References ?? "";
    expect(new TextEncoder().encode(references).byteLength).toBeLessThanOrEqual(HEADER_VALUE_MAX_BYTES);
    expect(references).toMatch(/^<id-0@example\.com> /);
    expect(references).toMatch(/<id-199@example\.com> <last@example\.com>$/);
  });
});

/** More References than referenceIds keeps. */
const THIRTY_REFERENCES = Array.from({ length: 30 }, (_, i) => `<r${i}@example.com>`).join(" ");

describe("referenceIds / fallbackMessageId", () => {
  it("keeps In-Reply-To and the earliest References, capped", () => {
    const ids = referenceIds(
      new Headers({ "In-Reply-To": "<parent@example.com>", References: THIRTY_REFERENCES })
    );
    expect(ids).toHaveLength(MAX_REFERENCE_IDS);
    expect(ids.slice(0, 3)).toEqual(["parent@example.com", "r0@example.com", "r1@example.com"]);
  });

  it("derives the same id from the same sender-written headers and size", async () => {
    const base = { From: "Jane <jane@example.com>", Date: "Mon, 13 Oct 2026 09:05:00 -0400", Subject: "Hi", To: "a@b" };
    const idOf = (over: Record<string, string>, size = 1234) =>
      fallbackMessageId(new Headers({ ...base, ...over }), size);
    const id = await idOf({ Received: "from a by mx1" });
    expect(id).toMatch(/^sha256:[0-9a-f]{64}$/);
    expect(await idOf({ Received: "from b by mx2" })).toBe(id);
    expect(await idOf({ Subject: "Other" })).not.toBe(id);
    expect(await idOf({}, 1235)).not.toBe(id);
  });
});

describe("isPermanentIngestError", () => {
  it.each([
    ["the core prefix", new Error(`${EMAIL_INGEST_PERMANENT_ERROR}: no Message-ID`), true],
    ["the core prefix, wrapped by the DO proxy", new ApiError(422, `${EMAIL_INGEST_PERMANENT_ERROR}: x`), true],
    ["any other error", new Error("Durable Object reset"), false],
    ["a thrown string", "Network connection lost", false],
  ])("matches the core prefix anywhere in the message: %s", (_what, err, permanent) => {
    expect(isPermanentIngestError(err)).toBe(permanent);
  });
});

// ---------------------------------------------------------------------------
// The handler, against synthetic MIME
// ---------------------------------------------------------------------------

const CRLF = "\r\n";
const INTAKE_ADDRESS = "Acme+urgent@tickets.example.com";
const CF_AUTH_HEADER = `ARC-Authentication-Results: i=1; mx.cloudflare.net; ${CF_RESULTS}`;

interface Mail {
  id?: string;
  subject: string;
  from?: string;
  /** What Cloudflare's MTA put on top; an authenticating result by default. */
  received?: string[];
  headers?: string[];
  type?: string;
  lines: string[];
}

function mime({
  id,
  subject,
  from = "Jane Doe <jane@example.com>",
  received = [CF_AUTH_HEADER],
  headers = [],
  type = "text/plain; charset=utf-8",
  lines,
}: Mail): string {
  return [
    ...received,
    `From: ${from}`,
    "To: acme@tickets.example.com",
    `Subject: ${subject}`,
    ...(id === undefined ? [] : [`Message-ID: <${id}>`]),
    ...headers,
    "MIME-Version: 1.0",
    `Content-Type: ${type}`,
    "",
    ...lines,
  ].join(CRLF);
}

const plain = {
  id: "plain-1@mail.example.com",
  subject: "Re: FW:  Printer   is broken",
  from: '"Jane Doe" <jane@example.com>',
  lines: ["The front desk printer jams on every page.", "Tried restarting it twice.", "", "Thanks,", "Jane"],
};
const PLAIN = mime(plain);

const htmlOnly = (html: string) =>
  mime({ id: "html-1@mail.example.com", subject: "Portal down", type: "text/html; charset=utf-8", lines: [html] });

const reply = {
  id: "reply-1@mail.example.com",
  subject: "Re: Printer is broken",
  headers: [
    "In-Reply-To: <ack-1@mail.example.com>",
    "References: <plain-1@mail.example.com> <ack-1@mail.example.com>",
  ],
  lines: [
    "It's working now, thanks!",
    "",
    "On Mon, Oct 13, 2026 at 9:05 AM Example Co <flow@mail.example.com> wrote:",
    "> Thanks for your email.",
  ],
};

const PDF_BYTES = "%PDF-1.4\nsynthetic\n";
const PNG_BYTES = "\x89PNG\r\n\x1a\nsynthetic";

const textPart = (text: string) => ["Content-Type: text/plain; charset=utf-8", "", text];
const binaryPart = (headers: string[], bytes: string) => [
  ...headers,
  "Content-Transfer-Encoding: base64",
  "",
  btoa(bytes).replace(/.{76}/g, `$&${CRLF}`),
];
const pdfPart = (name: string, bytes = PDF_BYTES) =>
  binaryPart(
    [`Content-Type: application/pdf; name="${name}"`, `Content-Disposition: attachment; filename="${name}"`],
    bytes
  );

const multipart = (id: string, subject: string, parts: string[][], kind = "mixed") =>
  mime({
    id,
    subject,
    type: `multipart/${kind}; boundary="b1"`,
    lines: [...parts.flatMap((part) => ["--b1", ...part]), "--b1--"],
  });

const WITH_ATTACHMENTS = multipart("att-1@mail.example.com", "Lab report", [
  textPart("Report attached."),
  pdfPart("report.pdf"),
  binaryPart(
    ["Content-Type: image/png", "Content-Disposition: inline", "Content-ID: <logo@example.com>"],
    PNG_BYTES
  ),
]);

/** Header block of a raw message, unfolded, as a Headers object. */
function headersOf(raw: string): Headers {
  const block = raw.split(`${CRLF}${CRLF}`, 1)[0]!.replace(/\r\n[ \t]+/g, " ");
  const headers = new Headers();
  for (const line of block.split(CRLF)) {
    const colon = line.indexOf(":");
    if (colon > 0) headers.append(line.slice(0, colon).trim(), line.slice(colon + 1).trim());
  }
  return headers;
}

const actor = { userId: "us_owner", via: "webhook", apiKeyId: null, automationRuleId: null };

const put = vi.fn();
const remove = vi.fn();
const send = vi.fn();
const checkEmailIntake = vi.fn();
const ingestEmail = vi.fn();
const setReject = vi.fn();
const readRaw = vi.fn();

const env = {
  ATTACHMENTS: { put, delete: remove },
  SEND_EMAIL: { send },
  EMAIL_DRY_RUN: "true",
  EMAIL_FROM: "flow@mail.acme-ops.com",
  EMAIL_INTAKE_ACK: "true",
  APP_HOSTNAME: "flow.example.com",
} as unknown as Env;
const LIVE = { EMAIL_DRY_RUN: "false" };

beforeEach(() => {
  vi.resetAllMocks();
  put.mockResolvedValue({});
  send.mockResolvedValue({ messageId: "sent-1@example.com" });
  checkEmailIntake.mockResolvedValue({ status: "ok", listId: "ls_acme" });
  ingestEmail.mockResolvedValue({ status: "created", taskId: "tk_new", listId: "ls_acme" });
  mocks.workspace.mockReturnValue({ checkEmailIntake, ingestEmail });
  mocks.findOwnerActor.mockResolvedValue({ user: { id: "us_owner" }, actor });
  for (const method of ["log", "warn", "error"] as const) muteConsole(method);
});

afterEach(() => {
  vi.restoreAllMocks();
});

/** Hand over one message the way Cloudflare does, and wait for its waitUntil work. */
async function run(
  raw: string,
  vars: Partial<Env> = {},
  { from = "Jane@Example.com", headers = {} }: { from?: string; headers?: Record<string, string> } = {}
): Promise<void> {
  const allHeaders = headersOf(raw);
  for (const [name, value] of Object.entries(headers)) allHeaders.set(name, value);
  // Single-use, like the real stream: a second read is a bug.
  const stream = new Response(raw).body!;
  const message = {
    from,
    to: INTAKE_ADDRESS,
    headers: allHeaders,
    rawSize: raw.length,
    get raw() {
      readRaw();
      return stream;
    },
    setReject,
  } as unknown as ForwardableEmailMessage;
  const pending: Promise<unknown>[] = [];
  const ctx = { waitUntil: (p: Promise<unknown>) => void pending.push(p) } as unknown as ExecutionContext;
  await handleEmail(message, { ...env, ...vars }, ctx);
  await Promise.all(pending);
}

const ingested = () => ingestEmail.mock.calls[0]![0] as IngestEmailInput;
const uploadedKeys = () => put.mock.calls.map((call) => call[0] as string);
const lines = (method: "log" | "warn" | "error") =>
  vi.mocked(console[method]).mock.calls.map((args) => args.join(" "));
const entries = (msg: string) =>
  lines("log")
    .filter((line) => line.startsWith("{"))
    .map((line) => JSON.parse(line) as Record<string, unknown>)
    .filter((entry) => entry.msg === msg);
const outcome = () => entries("email intake")[0];
const dryRunLine = () => lines("log").find((line) => line.startsWith("[EMAIL_DRY_RUN]"));

/** The refusals the DO can answer with, and how each one is told to the sender. */
const REFUSALS: Array<[{ status: string; taskId?: string }, string[][]]> = [
  [{ status: "unknown_alias" }, [[REJECT_REASONS.unknown_alias]]],
  [{ status: "sender_not_allowed" }, [[REJECT_REASONS.sender_not_allowed]]],
  [{ status: "rate_limited" }, [[REJECT_REASONS.rate_limited]]],
  // Already filed: nothing to tell anyone.
  [{ status: "duplicate", taskId: "tk_old" }, []],
];

describe("handleEmail — pre-check", () => {
  it.each(REFUSALS)("stops at %j before reading or uploading anything", async (refusal, rejects) => {
    checkEmailIntake.mockResolvedValue(refusal);
    await run(WITH_ATTACHMENTS);
    expect(setReject.mock.calls).toEqual(rejects);
    expect(readRaw).not.toHaveBeenCalled();
    expect(put).not.toHaveBeenCalled();
    expect(ingestEmail).not.toHaveBeenCalled();
  });

  it("words the rejects without revealing which aliases exist", () => {
    expect(REJECT_REASONS.unknown_alias).toBe(REJECT_REASONS.sender_not_allowed);
    expect(REJECT_REASONS.sender_not_allowed).toBe("This address only accepts mail from approved senders.");
    expect(REJECT_REASONS.rate_limited).toBe(
      "Too many messages to this address in the last hour; this message was not accepted."
    );
  });

  it("checks the lowercased alias, envelope sender and normalized Message-ID", async () => {
    await run(PLAIN);
    expect(checkEmailIntake).toHaveBeenCalledWith({
      alias: "acme",
      sender: "jane@example.com",
      messageId: "plain-1@mail.example.com",
    });
  });

  it("derives a fallback id from stable headers when there is no Message-ID, without reading the stream first", async () => {
    const raw = mime({ ...plain, id: undefined });
    checkEmailIntake.mockResolvedValueOnce({ status: "sender_not_allowed" });
    await run(raw);
    expect(readRaw).not.toHaveBeenCalled();

    await run(raw, LIVE);
    const [first, second] = checkEmailIntake.mock.calls.map((call) => call[0].messageId as string);
    expect(first).toMatch(/^sha256:[0-9a-f]{64}$/);
    expect(second).toBe(first);
    expect(readRaw).toHaveBeenCalledOnce();
    expect(ingested().messageId).toBe(first);
    // No real id to thread on, so only the RFC 3834 marker is sent.
    expect(send.mock.calls[0]![0].headers).toEqual({ "Auto-Submitted": "auto-replied" });
  });
});

describe("handleEmail — dropped without a trace", () => {
  it.each([
    ["the null sender", { from: "<>" }],
    ["mailer-daemon", { from: "MAILER-DAEMON@mx.example.com" }],
    ["an Auto-Submitted: auto-replied message", { headers: { "Auto-Submitted": "auto-replied" } }],
    ["an out-of-office subject", { headers: { Subject: "Automatic reply: Printer" } }],
  ])("drops %s: no check, no reject, no ticket", async (_label, envelope) => {
    await run(PLAIN, {}, envelope);
    expect(checkEmailIntake).not.toHaveBeenCalled();
    expect(setReject).not.toHaveBeenCalled();
    expect(ingestEmail).not.toHaveBeenCalled();
  });
});

describe("handleEmail — new ticket", () => {
  it("builds the ingest input from a plain-text message, as the owner", async () => {
    await run(PLAIN);
    const text = "The front desk printer jams on every page.  \nTried restarting it twice.\n\nThanks,  \nJane";
    expect(mocks.findOwnerActor).toHaveBeenCalledOnce();
    expect(ingestEmail).toHaveBeenCalledWith(
      {
        alias: "acme",
        sender: "jane@example.com",
        authenticated: true,
        messageId: "plain-1@mail.example.com",
        referenceIds: [],
        task: {
          title: "Printer is broken",
          description: `**From:** Jane Doe <jane@example.com>\n\n${text}`,
        },
        commentBody: `**Email reply from** Jane Doe <jane@example.com>\n\n${text}`,
        attachments: [],
      },
      actor
    );
  });

  it("rethrows (a temporary failure) when there is no owner to act as, before uploading", async () => {
    mocks.findOwnerActor.mockResolvedValue(null);
    await expect(run(WITH_ATTACHMENTS)).rejects.toThrow("OWNER_EMAIL");
    expect(put).not.toHaveBeenCalled();
    expect(ingestEmail).not.toHaveBeenCalled();
  });

  it("flattens an HTML-only body to text", async () => {
    await run(
      htmlOnly("<html><body><p>The portal is down.</p><p>Since <b>9am</b>.<br>Thanks</p></body></html>")
    );
    expect(ingested().task.description).toBe(
      "**From:** Jane Doe <jane@example.com>\n\nThe portal is down.\n\nSince 9am.  \nThanks"
    );
  });

  it("finishes quickly on a multi-megabyte pathological HTML body", async () => {
    const raw = htmlOnly(
      '<a href="https://x.example/"><title>'.repeat(60_000) + "<!--".repeat(200_000)
    );
    expect(raw.length).toBeGreaterThan(2_000_000);
    const start = performance.now();
    await run(raw);
    expect(performance.now() - start).toBeLessThan(2000);
    expect(ingested().task.description.length).toBeLessThanOrEqual(LIMITS.descriptionMax);
  });

  it("uploads attachments under the email/ namespace, unreferenced inline images included", async () => {
    await run(WITH_ATTACHMENTS);
    expect(put).toHaveBeenCalledTimes(2);
    const attachments = ingested().attachments;
    expect(attachments.map((a) => [a.filename, a.mimeType, a.size])).toEqual([
      ["report.pdf", "application/pdf", PDF_BYTES.length],
      ["attachment-2.png", "image/png", PNG_BYTES.length],
    ]);
    const [pdfKey, pdfBody, pdfOpts] = put.mock.calls[0]!;
    expect(pdfKey).toMatch(/^email\/[0-9a-f]{16}\/at_[A-Za-z0-9_-]+\/report\.pdf$/);
    expect(pdfKey).toBe(attachments[0]!.r2Key);
    expect(pdfKey).toContain(`/${attachments[0]!.id}/`);
    expect(new TextDecoder().decode(pdfBody as Uint8Array)).toBe(PDF_BYTES);
    expect(pdfOpts.httpMetadata).toEqual({
      contentType: "application/pdf",
      contentDisposition: `attachment; filename="report.pdf"; filename*=UTF-8''report.pdf`,
    });
    expect(pdfOpts.customMetadata).toEqual({
      attachmentId: attachments[0]!.id,
      source: "email",
      uploadedBy: "us_owner",
    });
    // Same message, same prefix; allowlisted raster images may render inline.
    const [pngKey, , pngOpts] = put.mock.calls[1]!;
    expect(pngKey.split("/")[1]).toBe(pdfKey.split("/")[1]);
    expect(pngOpts.httpMetadata.contentDisposition).toMatch(/^inline; /);
  });

  it("drops small cid:-referenced inline images but keeps large ones", async () => {
    const photo = "J".repeat(20_000);
    const parts = [
      [
        "Content-Type: text/html; charset=utf-8",
        "",
        '<p>See photo</p><img src="cid:photo@example.com"><img src="cid:logo@example.com">',
      ],
      binaryPart(["Content-Type: image/png", "Content-ID: <logo@example.com>"], PNG_BYTES),
      binaryPart(
        [
          "Content-Type: image/jpeg",
          "Content-ID: <photo@example.com>",
          'Content-Disposition: inline; filename="photo.jpg"',
        ],
        photo
      ),
    ];
    await run(multipart("sig-1@mail.example.com", "With signature", parts, "related"));
    expect(ingested().attachments.map((a) => [a.filename, a.size])).toEqual([["photo.jpg", photo.length]]);
    expect(outcome()).toMatchObject({ attachments: 1, inlineImagesDropped: 1, skippedAttachments: 0 });
  });

  it(`keeps at most ${MAX_ATTACHMENTS} attachments, uploads a few at a time, and notes the rest`, async () => {
    let inFlight = 0;
    let maxInFlight = 0;
    put.mockImplementation(async () => {
      inFlight++;
      maxInFlight = Math.max(maxInFlight, inFlight);
      await new Promise((resolve) => setTimeout(resolve, 1));
      inFlight--;
      return {};
    });
    const scans = Array.from({ length: MAX_ATTACHMENTS + 3 }, (_, i) =>
      pdfPart(`scan-${i + 1}.pdf`, `${PDF_BYTES}${i}`)
    );
    await run(multipart("many-1@mail.example.com", "Scans", [textPart("All scans."), ...scans]));
    expect(put).toHaveBeenCalledTimes(MAX_ATTACHMENTS);
    expect(maxInFlight).toBeGreaterThan(1);
    expect(maxInFlight).toBeLessThanOrEqual(4);
    const input = ingested();
    expect(input.attachments.at(-1)?.filename).toBe(`scan-${MAX_ATTACHMENTS}.pdf`);
    expect(input.task.description).toContain("_3 more attachments were not saved: at most 20 are kept per email._");
    expect(input.commentBody).toContain("_3 more attachments were not saved");
  });

  it("sends a generic ack with threading headers when live", async () => {
    await run(PLAIN, LIVE);
    expect(send).toHaveBeenCalledOnce();
    const sent = send.mock.calls[0]![0];
    expect(sent).toMatchObject({
      from: { email: "flow@mail.acme-ops.com", name: DEFAULT_EMAIL_FROM.name },
      to: "jane@example.com",
      replyTo: INTAKE_ADDRESS,
      subject: ACK_SUBJECT,
      headers: {
        "In-Reply-To": "<plain-1@mail.example.com>",
        References: "<plain-1@mail.example.com>",
        "Auto-Submitted": "auto-replied",
      },
    });
    expect(sent.text).toContain("opened a ticket.");
    expect(sent.text).toContain("reply to this email");
    // Nothing the sender wrote goes back out.
    expect(`${sent.subject}${sent.text}${sent.html}`).not.toMatch(/printer/i);
    // Clients can't sign in, so the ack never links to Flow.
    expect(sent.html).toContain("Sent via Flow");
    expect(`${sent.text}${sent.html}`).not.toContain("flow.example.com");
  });

  it("never reflects a subject carrying a link", async () => {
    await run(mime({ ...plain, subject: "Reset at https://evil.example/x" }), LIVE);
    expect(JSON.stringify(send.mock.calls[0]![0])).not.toContain("evil.example");
  });

  it("carries the original References ahead of its Message-ID", async () => {
    const headers = ["References: <root@example.com> <mid@example.com>", "In-Reply-To: <mid@example.com>"];
    await run(mime({ ...plain, headers }), LIVE);
    expect(send.mock.calls[0]![0].headers.References).toBe(
      "<root@example.com> <mid@example.com> <plain-1@mail.example.com>"
    );
  });

  it("caps referenceIds, keeping In-Reply-To and the thread root", async () => {
    const headers = [`References: ${THIRTY_REFERENCES}`, "In-Reply-To: <r29@example.com>"];
    await run(mime({ ...plain, headers }));
    const ids = ingested().referenceIds;
    expect(ids).toHaveLength(MAX_REFERENCE_IDS);
    expect(ids.slice(0, 2)).toEqual(["r29@example.com", "r0@example.com"]);
  });

  it.each(["true", undefined])("only logs the ack when EMAIL_DRY_RUN is %s", async (dryRun) => {
    await run(PLAIN, { EMAIL_DRY_RUN: dryRun as string });
    expect(send).not.toHaveBeenCalled();
    expect(dryRunLine()).toContain("to:       jane@example.com");
    expect(dryRunLine()).toContain(`reply-to: ${INTAKE_ADDRESS}`);
  });

  it.each([
    ["automated mail", "true", { Precedence: "bulk" }],
    ["anything while EMAIL_INTAKE_ACK is unset", undefined, {}],
    ["anything while EMAIL_INTAKE_ACK is off", "false", {}],
  ])("never acknowledges %s, even when live", async (_what, ack, headers) => {
    await run(PLAIN, { ...LIVE, EMAIL_INTAKE_ACK: ack }, { headers });
    expect(ingestEmail).toHaveBeenCalledOnce();
    expect(send).not.toHaveBeenCalled();
    expect(dryRunLine()).toBeUndefined();
  });

  it("logs structured outcomes without bodies, keys or filenames", async () => {
    await run(WITH_ATTACHMENTS);
    expect(outcome()).toMatchObject({
      alias: "acme",
      status: "created",
      taskId: "tk_new",
      authenticated: true,
      attachments: 2,
      attachmentIds: ingested().attachments.map((a) => a.id),
    });
    const all = [...lines("log"), ...lines("error"), ...lines("warn")]
      .filter((line) => line.startsWith("{"))
      .join("\n");
    expect(all).not.toContain("Report attached");
    expect(all).not.toContain("report.pdf");
    expect(all).not.toContain("email/");
  });
});

const COMMENTED = { status: "commented", taskId: "tk_new", commentId: "cm_1", listId: "ls_acme" };

describe("handleEmail — authentication", () => {
  it("logs one compact auth line per message: domains and tokens, no local parts", async () => {
    await run(PLAIN);
    const logged = entries("email intake auth");
    expect(logged).toHaveLength(1);
    expect(logged[0]).toMatchObject({
      alias: "acme",
      authenticated: true,
      via: "dmarc",
      authHeaders: [{ h: "arc-authentication-results", pos: 0, i: 1, authserv: "mx.cloudflare.net", cf: true }],
      inHeadersObject: ["arc-authentication-results"],
    });
    expect(JSON.stringify(logged)).not.toContain("jane@");
    expect(JSON.stringify(logged)).not.toContain("printer");
  });

  it("files unauthenticated mail as unverified, marked, and never acknowledged", async () => {
    await run(mime({ ...plain, received: [] }), LIVE);
    const input = ingested();
    expect(input.authenticated).toBe(false);
    const top = `${UNVERIFIED_NOTE}\n\n**From:** Jane Doe <jane@example.com>`;
    expect(input.task.description.slice(0, top.length)).toBe(top);
    expect(send).not.toHaveBeenCalled();
    expect(outcome()).toMatchObject({ status: "created", authenticated: false, acknowledge: false });
    expect(entries("email intake auth")[0]).toMatchObject({
      authenticated: false,
      authHeaders: [],
      authHeaderCount: 0,
    });
  });

  it("does not trust a results header a forger put below Cloudflare's", async () => {
    const received = [
      "ARC-Authentication-Results: i=1; mx.cloudflare.net; dkim=pass header.d=attacker.example; spf=permerror smtp.mailfrom=jane@example.com",
      "Received: from mail.attacker.example by mx.cloudflare.net",
      "ARC-Authentication-Results: i=1; mx.cloudflare.net; dmarc=pass header.from=example.com",
      "Authentication-Results: mx.attacker.example; dmarc=pass header.from=example.com",
    ];
    await run(mime({ ...plain, received }), LIVE);
    expect(ingested().authenticated).toBe(false);
    expect(send).not.toHaveBeenCalled();
  });

  it("marks an unauthenticated reply's comment", async () => {
    ingestEmail.mockResolvedValue(COMMENTED);
    await run(mime({ ...reply, received: [] }));
    expect(ingested().commentBody).toBe(
      `${UNVERIFIED_NOTE}\n\n**Email reply from** Jane Doe <jane@example.com>\n\nIt's working now, thanks!`
    );
  });
});

describe("handleEmail — acknowledgement failures", () => {
  it("retries once without custom headers when the binding refuses them", async () => {
    send.mockRejectedValueOnce(Object.assign(new Error("header not allowed"), { code: "E_HEADER_NOT_ALLOWED" }));
    await run(PLAIN, LIVE);
    expect(send).toHaveBeenCalledTimes(2);
    expect(send.mock.calls[1]![0].headers).toBeUndefined();
    expect(send.mock.calls[1]![0].replyTo).toBe(INTAKE_ADDRESS);
    expect(lines("warn").join("\n")).toContain("threading headers were refused");
    expect(lines("error")).toEqual([]);
  });

  it.each<[string, Partial<Env>, number, string]>([
    ["the mail service refuses it", {}, 1, "email intake ack failed"],
    ["the SEND_EMAIL binding is missing", { SEND_EMAIL: undefined }, 0, "SEND_EMAIL binding is missing"],
    ["EMAIL_FROM is unset", { EMAIL_FROM: undefined }, 0, "email intake ack failed"],
    ["EMAIL_FROM is a placeholder", { EMAIL_FROM: "flow@mail.example.com" }, 0, "email intake ack failed"],
  ])("logs it and still completes the ingest when %s", async (_when, vars, sends, error) => {
    send.mockRejectedValue(Object.assign(new Error("no DMARC"), { code: "E_DELIVERY_FAILED" }));
    await run(PLAIN, { ...LIVE, ...vars });
    expect(ingestEmail).toHaveBeenCalledOnce();
    expect(send).toHaveBeenCalledTimes(sends);
    expect(setReject).not.toHaveBeenCalled();
    expect(lines("error").join("\n")).toContain(error);
  });
});

describe("handleEmail — replies and refusals at ingest", () => {
  it("passes threading ids and a quote-stripped comment, and sends no ack", async () => {
    ingestEmail.mockResolvedValue(COMMENTED);
    await run(mime(reply), LIVE);
    const input = ingested();
    expect(input.referenceIds).toEqual(["ack-1@mail.example.com", "plain-1@mail.example.com"]);
    expect(input.commentBody).toBe("**Email reply from** Jane Doe <jane@example.com>\n\nIt's working now, thanks!");
    expect(send).not.toHaveBeenCalled();
  });

  it.each(REFUSALS)("deletes the uploads when ingest says %j", async (refusal, rejects) => {
    ingestEmail.mockResolvedValue(refusal);
    await run(WITH_ATTACHMENTS, LIVE);
    expect(uploadedKeys()).toHaveLength(2);
    expect(remove).toHaveBeenCalledWith(uploadedKeys());
    expect(setReject.mock.calls).toEqual(rejects);
    expect(send).not.toHaveBeenCalled();
  });

  it("keeps the uploads and returns quietly when ingest threw after its turn committed", async () => {
    ingestEmail.mockRejectedValue(new Error("Network connection lost."));
    checkEmailIntake
      .mockResolvedValueOnce({ status: "ok", listId: "ls_acme" })
      .mockResolvedValueOnce({ status: "duplicate", taskId: "tk_filed" });
    await run(WITH_ATTACHMENTS, LIVE);
    expect(checkEmailIntake).toHaveBeenCalledTimes(2);
    expect(checkEmailIntake.mock.calls[1]![0]).toEqual(checkEmailIntake.mock.calls[0]![0]);
    expect(remove).not.toHaveBeenCalled();
    expect(setReject).not.toHaveBeenCalled();
    expect(send).not.toHaveBeenCalled();
    expect(outcome()).toMatchObject({ status: "duplicate", stage: "ingest_error", taskId: "tk_filed" });
  });

  it("deletes the uploads and rethrows when ingest threw and nothing was filed, so the sender retries", async () => {
    const boom = new Error("Durable Object reset");
    ingestEmail.mockRejectedValue(boom);
    await expect(run(WITH_ATTACHMENTS)).rejects.toBe(boom);
    expect(checkEmailIntake).toHaveBeenCalledTimes(2);
    expect(remove).toHaveBeenCalledWith(uploadedKeys());
    expect(setReject).not.toHaveBeenCalled();
  });

  it("keeps the uploads and rethrows when it can't tell whether ingest committed", async () => {
    const boom = new Error("Network connection lost.");
    ingestEmail.mockRejectedValue(boom);
    checkEmailIntake
      .mockResolvedValueOnce({ status: "ok", listId: "ls_acme" })
      .mockRejectedValueOnce(new Error("Network connection lost."));
    await expect(run(WITH_ATTACHMENTS)).rejects.toBe(boom);
    expect(remove).not.toHaveBeenCalled();
    const logged = lines("error").join("\n");
    expect(logged).toContain("outcome is unknown");
    expect(logged).not.toContain("report.pdf");
  });

  it.each([
    ["a plain error", new Error(`${EMAIL_INGEST_PERMANENT_ERROR}: Space sp_x is private; ask an owner/admin for access.`)],
    ["the DO proxy's wrapped error", new ApiError(422, `${EMAIL_INGEST_PERMANENT_ERROR}: Attachment id at_x is already in use.`)],
  ])("rejects a permanent refusal (%s) instead of asking for a retry", async (_label, err) => {
    ingestEmail.mockRejectedValue(err);
    await run(WITH_ATTACHMENTS, LIVE);
    expect(setReject).toHaveBeenCalledWith(PERMANENT_REJECT);
    expect(remove).toHaveBeenCalledWith(uploadedKeys());
    expect(checkEmailIntake).toHaveBeenCalledOnce();
    expect(send).not.toHaveBeenCalled();
    expect(outcome()).toMatchObject({ status: "rejected", stage: "ingest" });
  });

  it("cleans up and rethrows when an upload fails, starting no new uploads", async () => {
    put.mockResolvedValueOnce({}).mockResolvedValueOnce({}).mockRejectedValueOnce(new Error("R2 503"));
    const parts = Array.from({ length: 10 }, (_, i) => pdfPart(`f${i}.pdf`, `${PDF_BYTES}${i}`));
    await expect(run(multipart("up-1@mail.example.com", "Files", parts))).rejects.toThrow("R2 503");
    // Four lanes start at once; once the failure lands, no lane picks up more.
    expect(put.mock.calls.length).toBeLessThan(10);
    expect(remove).toHaveBeenCalledWith(uploadedKeys());
    expect(ingestEmail).not.toHaveBeenCalled();
  });
});

describe("deleteUploads", () => {
  it("deletes in batches R2 accepts and logs ids, never keys", async () => {
    remove.mockResolvedValueOnce(undefined).mockRejectedValueOnce(new Error("R2 500"));
    const uploads = Array.from({ length: 2500 }, (_, i) => ({
      id: `at_${i}`,
      r2Key: `email/abc/at_${i}/private-name-${i}.pdf`,
    }));
    await deleteUploads(env, uploads);
    expect(remove.mock.calls.map(([keys]) => keys.length)).toEqual([1000, 1000, 500]);
    const logged = lines("error").join("\n");
    expect(logged).toContain("at_1000");
    expect(logged).not.toContain("private-name-");
    expect(logged).not.toContain("email/");
  });
});
