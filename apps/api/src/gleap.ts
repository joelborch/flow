import { InboundTaskInput, isRecord } from "@flow/shared";
import { decodeEntities } from "./email-intake/content.js";

/**
 * Gleap's ticket.created event is a ticket object, not the small generic
 * webhook shape Flow accepts natively. Keep the source metadata beside the
 * mapped task so the inbound route can reconcile the rendered screenshot.
 */
type GleapSource = {
  ticketId: string;
  projectId: string | null;
  legacyExternalIds: string[];
  screenshotUrl: string | null;
  screenshotPending: boolean;
  screenshotFailed: boolean;
};

type GleapTaskInput = InboundTaskInput & {
  gleap: GleapSource | null;
};

export type GleapMapping = GleapTaskInput & {
  /** True when the payload matched InboundTaskInput rather than Gleap. */
  native: boolean;
};

const TITLE_KEYS: readonly string[] = ["title", "subject", "name", "summary", "headline"];
const DESCRIPTION_KEYS: readonly string[] = [
  "description",
  "message",
  "text",
  "body",
  "content",
  "comment",
  "details",
];
const EXTERNAL_ID_KEYS: readonly string[] = [
  "externalId",
  "external_id",
  "ticketId",
  "feedbackId",
  "id",
  "_id",
  "bugId",
  "shareToken",
];
const GLEAP_CONTAINER_KEYS: readonly string[] = ["data", "payload", "feedback", "bug", "ticket"];
const NESTED_KEYS: readonly string[] = [...GLEAP_CONTAINER_KEYS, "formData"];
const DASHBOARD_URL_KEYS: readonly string[] = [
  "dashboardURL",
  "dashboardUrl",
  "ticketURL",
  "ticketUrl",
  "reportURL",
  "reportUrl",
];
const SHARE_URL_KEYS: readonly string[] = ["shareURL", "shareUrl"];
const METADATA_KEYS: readonly string[] = [
  "browserName",
  "userAgent",
  "browser",
  "systemName",
  "sessionDuration",
  "devicePixelRatio",
  "screenWidth",
  "screenHeight",
  "innerWidth",
  "innerHeight",
  "currentUrl",
  "language",
  "mobile",
  "sdkVersion",
  "sdkType",
  "environment",
];
const MAX_DESCRIPTION_CHARS = 60_000;
const MAX_GLEAP_TITLE_CHARS = 120;
const MAX_GENERIC_TITLE_CHARS = 200;

type Rec = Record<string, unknown>;

function asString(value: unknown): string {
  if (typeof value === "string") return value.trim();
  if (typeof value === "number" && Number.isFinite(value)) return String(value);
  return "";
}

function asRecord(value: unknown): Rec {
  return isRecord(value) ? value : {};
}

function isBlank(value: unknown): boolean {
  return value === null || value === undefined || (typeof value === "string" && value.trim() === "");
}

function firstNonEmptyString(
  source: Rec,
  keys: readonly string[]
): { key: string; value: string } | null {
  for (const key of keys) {
    const value = asString(source[key]);
    if (value !== "") return { key, value };
  }
  return null;
}

function decodeHtmlEntities(value: string): string {
  return decodeEntities(value).replace(/\r\n/g, "\n").trim();
}

function truncateTitle(value: string, max: number): string {
  return value.length <= max ? value : `${value.slice(0, max - 3)}...`;
}

function validHttpUrl(value: unknown): string | null {
  if (typeof value !== "string" || value.trim() === "") return null;
  try {
    const url = new URL(value.trim());
    return url.protocol === "https:" || url.protocol === "http:" ? url.toString() : null;
  } catch {
    return null;
  }
}

function firstNamedUrl(source: Rec, keys: readonly string[]): string | null {
  for (const key of keys) {
    const url = validHttpUrl(source[key]);
    if (url !== null) return url;
  }
  return null;
}

function looksLikeGleapTicket(source: Rec): boolean {
  const event = asString(source["event"]);
  return (
    event.startsWith("ticket.") ||
    "bugId" in source ||
    "screenshotDataUrl" in source ||
    "screenshotUrl" in source ||
    "generatingScreenshot" in source ||
    isRecord(source["form"])
  );
}

function findGleapTicket(raw: Rec): Rec | null {
  for (const key of GLEAP_CONTAINER_KEYS) {
    const nested = raw[key];
    if (isRecord(nested) && looksLikeGleapTicket(nested)) return nested;
  }
  return looksLikeGleapTicket(raw) ? raw : null;
}

function collectTags(source: Rec, consumed?: Set<string>): string[] {
  const tags = new Set<string>(["gleap"]);
  for (const key of ["tags", "labels"]) {
    const value = source[key];
    if (!Array.isArray(value)) continue;
    consumed?.add(key);
    for (const entry of value) {
      if (typeof entry === "string" && entry.trim() !== "") tags.add(entry.trim());
    }
  }
  const type = asString(source["type"]);
  if (type !== "" && type.length <= 40) {
    consumed?.add("type");
    tags.add(type.toLowerCase());
  }
  return [...tags];
}

function reporterLabel(session: Rec): string {
  const name = asString(session["name"]);
  const email = asString(session["email"]);
  if (name !== "" && email !== "") return `${name} (${email})`;
  if (name !== "") return name;
  if (email !== "") return `Guest (${email})`;
  return "Guest";
}

function priorityLabel(value: string): string {
  const normalized = value.toUpperCase();
  if (normalized === "HIGH") return "🔴 High";
  if (normalized === "MEDIUM") return "🟠 Medium";
  if (normalized === "LOW") return "🟢 Low";
  return value;
}

function renderGleapDescription(ticket: Rec, reportText: string): string {
  const session = asRecord(ticket["session"]);
  const country = asString(asRecord(session["location"])["country"]);
  const priority = asString(ticket["priority"]);
  const internalId = asString(ticket["id"]) || asString(ticket["_id"]);
  const type = asString(ticket["type"]);
  const shareUrl = firstNamedUrl(ticket, SHARE_URL_KEYS);
  const dashboardUrl = firstNamedUrl(ticket, DASHBOARD_URL_KEYS);
  const info = [
    `**Reported by:** ${reporterLabel(session)}`,
    country && `**Location:** ${country}`,
    priority && `**Priority:** ${priorityLabel(priority)}`,
    internalId && `**Internal ID:** ${internalId}`,
    type && `**Type:** 🚨 ${type.toUpperCase()}`,
    shareUrl && `[Open share link](${shareUrl})`,
    dashboardUrl && `[Open ticket in Gleap](${dashboardUrl})`,
  ].filter(Boolean);

  const source = isRecord(ticket["metaData"]) ? ticket["metaData"] : asRecord(ticket["metadata"]);
  const metadata = METADATA_KEYS.flatMap((key) => {
    const raw = source[key];
    // `mobile` is the one flag; everything else is text or a number.
    const value = key !== "mobile" ? asString(raw) : typeof raw === "boolean" ? String(raw) : "";
    return value === "" ? [] : [`**${key}:** ${value}`];
  });

  const sections = ["Description:", reportText || "No description provided.", "", "Info", ...info];
  if (metadata.length > 0) sections.push("", "Metadata", ...metadata);
  return sections.join("\n");
}

function extractTicketReportText(ticket: Rec): string {
  return decodeHtmlEntities(
    asString(asRecord(asRecord(ticket["form"])["description"])["value"]) ||
      asString(asRecord(ticket["formData"])["description"]) ||
      asString(ticket["plainContent"]) ||
      asString(ticket["description"])
  );
}

function mapKnownGleapTicket(ticket: Rec): GleapTaskInput {
  const reportText = extractTicketReportText(ticket);
  const explicitTitle = decodeHtmlEntities(firstNonEmptyString(ticket, TITLE_KEYS)?.value ?? "");
  const firstLine = (reportText || explicitTitle).split("\n")[0]?.trim() ?? "";
  const bugId = asString(ticket["bugId"]);
  const title = truncateTitle(
    `${bugId === "" ? "" : `[${bugId}] `}${firstLine || "Untitled Gleap report"}`,
    MAX_GLEAP_TITLE_CHARS
  );

  const ticketId = firstNonEmptyString(ticket, ["id", "_id", "ticketId", "bugId"])?.value ?? "";
  const shareToken = asString(ticket["shareToken"]);
  const externalId = ticketId || shareToken;
  const projectId = asString(ticket["projectId"]) || asString(ticket["project"]);
  const externalUrl = firstNamedUrl(ticket, [...DASHBOARD_URL_KEYS, ...SHARE_URL_KEYS]);

  const mapped: GleapTaskInput = {
    title,
    description: renderGleapDescription(ticket, reportText || explicitTitle),
    tags: collectTags(ticket),
    gleap: {
      ticketId: externalId,
      projectId: projectId || null,
      legacyExternalIds: shareToken !== "" && shareToken !== externalId ? [shareToken] : [],
      screenshotUrl: validHttpUrl(ticket["screenshotUrl"]),
      screenshotPending: ticket["generatingScreenshot"] === true,
      screenshotFailed: ticket["screenshotRenderingFailed"] === true,
    },
  };
  if (externalId !== "") mapped.externalId = externalId;
  if (externalUrl !== null) mapped.externalUrl = externalUrl;
  return mapped;
}

/** Flatten a generic webhook envelope into one lookup space. */
function flatten(raw: Rec): { flat: Rec; leftovers: Rec } {
  const flat: Rec = { ...raw };
  const leftovers: Rec = {};
  for (const [key, value] of Object.entries(raw)) {
    if (!NESTED_KEYS.includes(key) || !isRecord(value)) continue;
    for (const [nestedKey, nestedValue] of Object.entries(value)) {
      if (isBlank(nestedValue)) continue;
      const isContentKey = TITLE_KEYS.includes(nestedKey) || DESCRIPTION_KEYS.includes(nestedKey);
      if (isContentKey || !(nestedKey in flat)) flat[nestedKey] = nestedValue;
      else leftovers[`${key}.${nestedKey}`] = nestedValue;
    }
  }
  return { flat, leftovers };
}

function findExternalUrl(source: Rec): { key: string; value: string } | null {
  for (const [key, value] of Object.entries(source)) {
    if (!/(url|link|href)$/i.test(key)) continue;
    const url = validHttpUrl(value);
    if (url !== null) return { key, value: url };
  }
  return null;
}

function renderLeftovers(leftovers: Rec): string {
  const keys = Object.keys(leftovers).sort();
  if (keys.length === 0) return "";
  const ordered = Object.fromEntries(keys.map((key) => [key, leftovers[key]]));
  try {
    return `\n\n---\n\n**Reported payload**\n\n\`\`\`json\n${JSON.stringify(ordered, null, 2)}\n\`\`\`\n`;
  } catch {
    return "";
  }
}

function collectLeftovers(flat: Rec, nestedLeftovers: Rec, consumed: Set<string>): Rec {
  const leftovers: Rec = { ...nestedLeftovers };
  for (const [key, value] of Object.entries(flat)) {
    if (!consumed.has(key) && !isBlank(value)) leftovers[key] = value;
  }
  return leftovers;
}

/** Preserve the old best-effort behavior for non-Gleap webhook senders. */
function mapGenericPayload(raw: Rec): GleapTaskInput {
  const { flat, leftovers: nestedLeftovers } = flatten(raw);
  const consumed = new Set(NESTED_KEYS);
  const titleHit = firstNonEmptyString(flat, TITLE_KEYS);
  const descriptionHit = firstNonEmptyString(flat, DESCRIPTION_KEYS);
  const urlHit = findExternalUrl(flat);
  const externalIdHit = firstNonEmptyString(flat, EXTERNAL_ID_KEYS);
  for (const hit of [titleHit, descriptionHit, urlHit, externalIdHit]) {
    if (hit) consumed.add(hit.key);
  }
  const tags = collectTags(flat, consumed);
  const leftovers = collectLeftovers(flat, nestedLeftovers, consumed);

  let description = [
    descriptionHit?.value,
    urlHit && `[View source](${urlHit.value})`,
    renderLeftovers(leftovers),
  ]
    .filter(Boolean)
    .join("\n\n")
    .trim();
  if (description.length > MAX_DESCRIPTION_CHARS) {
    description = `${description.slice(0, MAX_DESCRIPTION_CHARS)}\n\n_(payload truncated)_`;
  }

  const title =
    titleHit?.value || descriptionHit?.value.split("\n")[0]?.trim() || "Untitled Gleap report";
  const mapped: GleapTaskInput = {
    title: truncateTitle(title, MAX_GENERIC_TITLE_CHARS),
    description,
    tags,
    gleap: null,
  };
  if (externalIdHit) mapped.externalId = externalIdHit.value;
  if (urlHit) mapped.externalUrl = urlHit.value;
  return mapped;
}

/** Map either Flow's native intake shape or a real Gleap ticket payload. */
export function mapInboundPayload(raw: unknown): GleapMapping {
  if (!isRecord(raw)) {
    throw new Error(
      `inbound payload must be a JSON object, received ${Array.isArray(raw) ? "an array" : typeof raw}`
    );
  }

  const ticket = findGleapTicket(raw);
  if (ticket !== null) return { ...mapKnownGleapTicket(ticket), native: false };

  const native = InboundTaskInput.safeParse(raw);
  if (native.success) return { ...native.data, gleap: null, native: true };
  return { ...mapGenericPayload(raw), native: false };
}

/** Exported for direct mapper tests. */
export function mapGleapPayload(raw: Rec): GleapTaskInput {
  const ticket = findGleapTicket(raw);
  return ticket === null ? mapGenericPayload(raw) : mapKnownGleapTicket(ticket);
}
