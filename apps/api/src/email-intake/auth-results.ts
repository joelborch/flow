import { decodeWords } from "postal-mime";

// --- address helpers --------------------------------------------------------

function localPart(address: string): string {
  const at = address.lastIndexOf("@");
  return at === -1 ? address : address.slice(0, at);
}

// --- mail classification ----------------------------------------------------

/**
 * `bounce` and `auto_reply` are dropped without a trace beyond a log line;
 * answering either is how mail loops start. `automated` mail (newsletters,
 * notifications, no-reply senders) may still open a ticket for an allowed
 * sender, but never gets an acknowledgement.
 */
export type MailKind = "bounce" | "auto_reply" | "automated" | "personal";

const BOUNCE_LOCAL_PARTS = new Set(["mailer-daemon", "postmaster"]);
const BULK_PRECEDENCE = new Set(["bulk", "junk", "list", "auto_reply"]);
const AUTO_REPLY_SUBJECT_RE =
  /^\s*(?:automatic reply|auto[- ]?reply|out of office auto ?reply|out of office reply)\s*:/i;
const NO_REPLY_LOCAL_RE = /^(?:no-?reply|do-?not-?reply)(?:[+._-]|$)/;

/** First token of a structured header, lowercased: "auto-replied; owner=x" → "auto-replied". */
function headerToken(value: string | null): string {
  return (value ?? "").split(";", 1)[0]!.trim().toLowerCase();
}

function flagged(value: string | null): boolean {
  const token = headerToken(value);
  return token !== "" && token !== "no" && token !== "false";
}

function isAutoReply(headers: Headers): boolean {
  if (headerToken(headers.get("Auto-Submitted")) === "auto-replied") return true;
  if (flagged(headers.get("X-Autoreply")) || flagged(headers.get("X-Autorespond"))) return true;
  return AUTO_REPLY_SUBJECT_RE.test(decodeWords(headers.get("Subject") ?? ""));
}

function isAutomated(sender: string, headers: Headers): boolean {
  const autoSubmitted = headerToken(headers.get("Auto-Submitted"));
  if (autoSubmitted !== "" && autoSubmitted !== "no") return true;
  if (BULK_PRECEDENCE.has(headerToken(headers.get("Precedence")))) return true;
  if (headers.has("List-Id") || headers.has("List-Unsubscribe")) return true;
  if (headers.has("X-Auto-Response-Suppress")) return true;
  return NO_REPLY_LOCAL_RE.test(localPart(sender));
}

export function classifyMail(sender: string, headers: Headers): MailKind {
  if (sender === "" || BOUNCE_LOCAL_PARTS.has(localPart(sender))) return "bounce";
  if (isAutoReply(headers)) return "auto_reply";
  return isAutomated(sender, headers) ? "automated" : "personal";
}

// --- sender authentication --------------------------------------------------

/** One header line, unfolded, in document order (postal-mime's `Email.headers`). */
export interface RawHeader {
  key: string;
  value: string;
}

/** Topmost first is how they are read; see `senderAuthentication`. */
export const AUTH_RESULTS_HEADERS = ["arc-authentication-results", "authentication-results"] as const;
const AUTH_RESULTS_HEADER_SET: ReadonlySet<string> = new Set(AUTH_RESULTS_HEADERS);

/** Long enough for any real results header; a forged giant one is only parsed this far. */
const AUTH_VALUE_MAX = 8192;

/** `mx.cloudflare.net` and friends: Cloudflare's receiving MTA names itself this way. */
const CLOUDFLARE_AUTHSERV_RE = /^(?:[a-z0-9-]+\.)*cloudflare\.(?:net|com)$/;

export function isCloudflareAuthservId(authservId: string): boolean {
  const idValue = authservId.toLowerCase();
  return idValue.length <= 100 && CLOUDFLARE_AUTHSERV_RE.test(idValue);
}

export interface AuthResult {
  /** "dkim", "spf", "dmarc", … without any "/version". */
  method: string;
  /** "pass", "fail", "softfail", … lowercased. */
  result: string;
  /** `ptype.property` → value, e.g. "header.d" → "example.com"; first occurrence wins. */
  props: ReadonlyMap<string, string>;
}

export interface ParsedAuthResults {
  /** ARC instance (`i=`), or null for a plain Authentication-Results header. */
  instance: number | null;
  authservId: string;
  results: AuthResult[];
}

/**
 * Split an Authentication-Results value (RFC 8601) into its `;` clauses, with
 * comments removed and quoted strings kept as one token, so a comment like
 * "(… designates 192.0.2.1 as permitted sender)" or a quoted reason can't
 * smuggle in a clause or a property. One pass, linear in the value.
 */
function authResultsClauses(value: string): string[] {
  const clauses: string[] = [];
  let current = "";
  let depth = 0;
  let quoted = false;
  for (let i = 0; i < value.length; i++) {
    const ch = value[i]!;
    if (depth > 0) {
      if (ch === "\\") i++;
      else if (ch === "(") depth++;
      else if (ch === ")") depth--;
      continue;
    }
    if (quoted) {
      const literal = ch === "\\" ? (value[++i] ?? "") : ch;
      if (ch === '"') quoted = false;
      // Whitespace inside quotes would split the token; \u0001 never appears in a real value.
      else current += /\s/.test(literal) ? "\u0001" : literal;
      continue;
    }
    if (ch === "(") {
      depth = 1;
      current += " ";
    } else if (ch === '"') quoted = true;
    else if (ch === ";") {
      clauses.push(current);
      current = "";
    } else current += ch;
  }
  clauses.push(current);
  // CFWS is allowed around "=" and "."; collapse first so these stay linear.
  return clauses.map((c) => c.replace(/\s+/g, " ").replace(/ ?= ?/g, "=").replace(/ ?\. ?/g, ".").trim());
}

function parseResinfo(clause: string): AuthResult | null {
  const [head = "", ...rest] = clause.split(" ");
  const eq = head.indexOf("=");
  if (eq <= 0) return null;
  const props = new Map<string, string>();
  for (const token of rest) {
    const at = token.indexOf("=");
    const key = token.slice(0, at).toLowerCase();
    // "reason=…" and other bare keys aren't properties.
    if (at <= 0 || !key.includes(".") || props.has(key)) continue;
    props.set(key, token.slice(at + 1));
  }
  return {
    method: head.slice(0, eq).toLowerCase().split("/", 1)[0]!,
    result: head.slice(eq + 1).toLowerCase(),
    props,
  };
}

/** Parse an Authentication-Results or ARC-Authentication-Results value. */
export function parseAuthResults(value: string): ParsedAuthResults {
  const clauses = authResultsClauses(value.slice(0, AUTH_VALUE_MAX));
  let instance: number | null = null;
  if (/^i=\d{1,3}$/i.test(clauses[0] ?? "")) instance = Number(clauses.shift()!.slice(2));
  const authservId = (clauses.shift() ?? "").split(" ", 1)[0]!.toLowerCase();
  const results = clauses.map(parseResinfo).filter((r): r is AuthResult => r !== null);
  return { instance, authservId, results };
}

const DOMAIN_RE = /^[a-z0-9_-]+(?:\.[a-z0-9_-]+)+$/;

/** The domain of an address or bare domain ("jane@Example.com" → "example.com"); null if it isn't one. */
function domainOf(value: string | undefined): string | null {
  if (value === undefined) return null;
  const lower = value.trim().toLowerCase();
  const domain = lower.slice(lower.lastIndexOf("@") + 1).replace(/\.$/, "");
  return domain.length <= 253 && DOMAIN_RE.test(domain) ? domain : null;
}

export interface SenderAuthentication {
  authenticated: boolean;
  /** Which Cloudflare result vouched for the sender's domain, when one did. */
  via: "dmarc" | "dkim" | "spf" | null;
}

const UNAUTHENTICATED: SenderAuthentication = { authenticated: false, via: null };

function vouchingMethod(results: readonly AuthResult[], senderDomain: string): SenderAuthentication["via"] {
  const passes = results.filter((r) => r.result === "pass");
  // Equal to the sender's domain or a parent of it: mail.example.com is
  // vouched for by a pass for example.com, never the other way round.
  const covers = (value: string | undefined): boolean => {
    const domain = domainOf(value);
    return domain !== null && (domain === senderDomain || senderDomain.endsWith(`.${domain}`));
  };
  // A DMARC pass is about the From header's domain, which the sender picks
  // freely, so it only counts when that domain is the envelope sender's.
  if (passes.some((r) => r.method === "dmarc" && covers(r.props.get("header.from")))) return "dmarc";
  if (passes.some((r) => r.method === "dkim" && covers(r.props.get("header.d") ?? r.props.get("header.i")))) {
    return "dkim";
  }
  if (passes.some((r) => r.method === "spf" && domainOf(r.props.get("smtp.mailfrom")) === senderDomain)) {
    return "spf";
  }
  return null;
}

/**
 * Whether Cloudflare's receiving MTA authenticated the envelope sender's
 * domain. Pure; reads nothing but `headers`, in document order.
 *
 * Only the topmost ARC-Authentication-Results and the topmost
 * Authentication-Results are considered, and each only when its authserv-id
 * is Cloudflare's. The receiving MTA prepends its headers, so anything a
 * sender wrote into the message (a results header naming Cloudflare
 * included) sits below Cloudflare's own and is never read. Authenticated
 * means one of:
 *
 * - `dmarc=pass` with `header.from` equal to (or a parent of) the sender's domain
 * - `dkim=pass` with `header.d` equal to (or a parent of) the sender's domain
 * - `spf=pass` with `smtp.mailfrom` in the sender's domain
 *
 * No Cloudflare results at all is unauthenticated: fail safe.
 */
export function senderAuthentication(headers: readonly RawHeader[], sender: string): SenderAuthentication {
  const senderDomain = sender.includes("@") ? domainOf(sender) : null;
  if (senderDomain === null) return UNAUTHENTICATED;
  for (const name of AUTH_RESULTS_HEADERS) {
    const topmost = headers.find((h) => h.key.toLowerCase() === name);
    if (topmost === undefined) continue;
    const parsed = parseAuthResults(topmost.value);
    if (!isCloudflareAuthservId(parsed.authservId)) continue;
    const via = vouchingMethod(parsed.results, senderDomain);
    if (via !== null) return { authenticated: true, via };
  }
  return UNAUTHENTICATED;
}

const AUTH_LOG_MAX_HEADERS = 8;
const AUTH_LOG_MAX_RESULTS = 4;
const LOG_TOKEN_RE = /^[a-z0-9_-]{1,24}$/;
const LOG_AUTHSERV_RE = /^[a-z0-9.-]{1,100}$/;

function logToken(value: string | undefined): string | null {
  if (value === undefined) return null;
  const lower = value.toLowerCase();
  return LOG_TOKEN_RE.test(lower) ? lower : "?";
}

/**
 * What the results headers said, for the go-live log that confirms the
 * parser against real Cloudflare mail. Result tokens and DOMAINS only: never
 * a local part, a comment, a reason or a body. Values that aren't a plain
 * token or domain are logged as "?" or null.
 */
export function authenticationLog(headers: readonly RawHeader[]): Record<string, unknown> {
  const authHeaders: Record<string, unknown>[] = [];
  let authHeaderCount = 0;
  headers.forEach((header, pos) => {
    const name = header.key.toLowerCase();
    if (!AUTH_RESULTS_HEADER_SET.has(name)) return;
    authHeaderCount++;
    if (authHeaders.length >= AUTH_LOG_MAX_HEADERS) return;
    const parsed = parseAuthResults(header.value);
    const pick = (method: string, ...props: string[]) =>
      parsed.results
        .filter((r) => r.method === method)
        .slice(0, AUTH_LOG_MAX_RESULTS)
        .map((r) => ({
          r: logToken(r.result),
          d: domainOf(props.map((p) => r.props.get(p)).find((v) => v !== undefined)),
        }));
    authHeaders.push({
      h: name,
      pos,
      i: parsed.instance,
      authserv: LOG_AUTHSERV_RE.test(parsed.authservId) ? parsed.authservId : "?",
      cf: isCloudflareAuthservId(parsed.authservId),
      dmarc: pick("dmarc", "header.from"),
      dkim: pick("dkim", "header.d", "header.i"),
      spf: pick("spf", "smtp.mailfrom"),
    });
  });
  const receivedSpf = headers.find((h) => h.key.toLowerCase() === "received-spf");
  return {
    authHeaders,
    authHeaderCount,
    firstReceivedPos: headers.findIndex((h) => h.key.toLowerCase() === "received"),
    receivedSpf: receivedSpf === undefined ? null : logToken(receivedSpf.value.trim().split(/[\s;(]/, 1)[0]),
  };
}
