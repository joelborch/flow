/// <reference types="@cloudflare/workers-types" />
import { z } from "zod";
import { isRecord, type Attachment, type Actor } from "@flow/shared";
import { resolveInboundActor } from "./auth.js";
import { workspace } from "./do.js";
import type { Env } from "./env.js";
import { attachmentKey } from "./routes/attachments.js";
import { sha256Hex } from "./tokens.js";

const GLEAP_TICKET_API = "https://api.gleap.io/v3/tickets";
const DEFAULT_GLEAP_ATTACHMENT_HOSTS = [".gleap.io"];
const MAX_GLEAP_TICKET_BYTES = 5 * 1024 * 1024;
const MAX_GLEAP_SCREENSHOT_BYTES = 20 * 1024 * 1024;
const MAX_GLEAP_REDIRECTS = 3;
/** The image types a screenshot may be, with the extension each is stored under. */
const SCREENSHOT_EXTENSIONS = new Map([
  ["image/jpeg", "jpg"],
  ["image/png", "png"],
  ["image/webp", "webp"],
]);

type GleapScreenshotResult =
  | { status: "attached"; attachment: Attachment }
  | { status: "already-attached"; attachment: Attachment }
  | { status: "not-ready" }
  | { status: "unavailable" };

type Fetcher = typeof fetch;
type Rec = Record<string, unknown>;

function asString(value: unknown): string {
  return typeof value === "string" ? value.trim() : "";
}

/**
 * Resolve one project's Gleap token without a default or cross-project
 * fallback. Any malformed entry invalidates the whole secret so deployment
 * mistakes fail closed instead of partially working with ambiguous state.
 */
export function gleapProjectToken(projectId: string, rawSecret?: string): string | null {
  const exactProjectId = projectId.trim();
  if (exactProjectId === "" || !rawSecret) return null;

  let parsed: unknown;
  try {
    parsed = JSON.parse(rawSecret);
  } catch {
    return null;
  }
  if (!isRecord(parsed)) return null;

  const malformed = Object.entries(parsed).some(
    ([key, value]) => key.trim() === "" || asString(value) === ""
  );
  if (malformed || !Object.hasOwn(parsed, exactProjectId)) return null;
  return asString(parsed[exactProjectId]);
}

export const GleapScreenshotJobSchema = z
  .object({
    kind: z.literal("gleap-screenshot"),
    taskId: z.string().trim().min(1),
    ticketId: z.string().trim().min(1),
    projectId: z.string().trim().catch(""),
    screenshotUrl: z.string().trim().nullable().transform((v) => v || null),
  })
  .refine((v) => v.projectId !== "" || v.screenshotUrl !== null);

export type GleapScreenshotJob = z.infer<typeof GleapScreenshotJobSchema>;

export function gleapRetryDelay(attempt: number): number {
  return [10, 30, 60, 120][Math.max(attempt - 1, 0)] ?? 300;
}

function gleapAttachmentHosts(configured?: string): string[] {
  const values = (configured ?? "")
    .split(",")
    .map((value) => value.trim().toLowerCase())
    .filter(Boolean);
  return values.length > 0 ? values : DEFAULT_GLEAP_ATTACHMENT_HOSTS;
}

export function assertAllowedGleapAssetUrl(value: string, allowedHosts: readonly string[]): URL {
  let url: URL;
  try {
    url = new URL(value);
  } catch {
    throw new Error("Gleap screenshot URL is invalid");
  }
  if (url.protocol !== "https:" || (url.port !== "" && url.port !== "443")) {
    throw new Error("Gleap screenshot URL must use HTTPS on the default port");
  }
  if (url.username !== "" || url.password !== "") {
    throw new Error("Gleap screenshot URL must not contain user information");
  }
  const host = url.hostname.toLowerCase();
  const allowed = allowedHosts.some((entry) => {
    const normalized = entry.toLowerCase();
    return normalized.startsWith(".")
      ? host === normalized.slice(1) || host.endsWith(normalized)
      : host === normalized;
  });
  if (!allowed) throw new Error(`Gleap screenshot host ${host} is not allowlisted`);
  return url;
}

/** Drop a response nobody will read, so its connection is freed. */
async function discard(response: Response): Promise<void> {
  await response.body?.cancel().catch(() => undefined);
}

async function readBoundedBody(response: Response, limit: number): Promise<Uint8Array> {
  const declared = Number(response.headers.get("content-length") ?? 0);
  if (Number.isFinite(declared) && declared > limit) {
    throw new Error(`response is ${declared} bytes; limit is ${limit}`);
  }
  if (response.body === null) throw new Error("response body is empty");

  const reader = response.body.getReader();
  const chunks: Uint8Array[] = [];
  let total = 0;
  try {
    while (true) {
      const { done, value } = await reader.read();
      if (done) break;
      total += value.byteLength;
      if (total > limit) throw new Error(`response exceeds ${limit} bytes`);
      chunks.push(value);
    }
  } finally {
    reader.releaseLock();
  }

  return new Uint8Array(await new Blob(chunks).arrayBuffer());
}

async function fetchGleapTicket(
  job: GleapScreenshotJob,
  token: string,
  fetcher: Fetcher
): Promise<Rec> {
  const response = await fetcher(`${GLEAP_TICKET_API}/${encodeURIComponent(job.ticketId)}`, {
    headers: { Authorization: `Bearer ${token}`, project: job.projectId },
    redirect: "manual",
    signal: AbortSignal.timeout(10_000),
  });
  if (!response.ok) {
    await discard(response);
    throw new Error(
      response.status >= 300 && response.status < 400
        ? "Gleap ticket lookup redirected unexpectedly"
        : `Gleap ticket lookup returned ${response.status}`
    );
  }
  const body = await readBoundedBody(response, MAX_GLEAP_TICKET_BYTES);
  const parsed: unknown = JSON.parse(new TextDecoder().decode(body));
  if (!isRecord(parsed)) throw new Error("Gleap ticket lookup returned a non-object");
  return parsed;
}

async function fetchAllowedImage(
  rawUrl: string,
  allowedHosts: readonly string[],
  fetcher: Fetcher
): Promise<{ body: Uint8Array; mimeType: string }> {
  let url = assertAllowedGleapAssetUrl(rawUrl, allowedHosts);
  for (let redirect = 0; ; redirect += 1) {
    const response = await fetcher(url.toString(), {
      redirect: "manual",
      signal: AbortSignal.timeout(30_000),
    });
    if (response.status >= 300 && response.status < 400) {
      const location = response.headers.get("location");
      await discard(response);
      if (location === null || redirect === MAX_GLEAP_REDIRECTS) {
        throw new Error("Gleap screenshot redirect could not be resolved safely");
      }
      url = assertAllowedGleapAssetUrl(new URL(location, url).toString(), allowedHosts);
      continue;
    }
    if (!response.ok) {
      await discard(response);
      throw new Error(`Gleap screenshot returned ${response.status}`);
    }
    const contentType = response.headers.get("content-type") ?? "";
    const mimeType = contentType.split(";", 1)[0]!.trim().toLowerCase();
    if (!SCREENSHOT_EXTENSIONS.has(mimeType)) {
      await discard(response);
      throw new Error(`Gleap screenshot content type ${mimeType || "(missing)"} is not an image`);
    }
    return { body: await readBoundedBody(response, MAX_GLEAP_SCREENSHOT_BYTES), mimeType };
  }
}

function filenameFor(job: GleapScreenshotJob, mimeType: string): string {
  const safeTicketId = job.ticketId.replace(/[^a-z0-9_-]+/gi, "-").slice(0, 80);
  return `gleap-${safeTicketId}.${SCREENSHOT_EXTENSIONS.get(mimeType)}`;
}

async function storeScreenshot(
  job: GleapScreenshotJob,
  url: string,
  env: Env,
  actor: Actor,
  fetcher: Fetcher
): Promise<GleapScreenshotResult> {
  const ws = workspace(env);
  // Deterministic, so a retried job finds the screenshot it already stored.
  const digest = await sha256Hex(`${job.taskId}\0${job.ticketId}\0screenshot`);
  const attachmentId = `at_${digest.slice(0, 20)}`;
  const detail = await ws.getTaskDetail(job.taskId);
  const existing = detail.attachments.find((attachment) => attachment.id === attachmentId);
  if (existing) return { status: "already-attached", attachment: existing };

  const allowedHosts = gleapAttachmentHosts(env.GLEAP_ATTACHMENT_HOSTS);
  const image = await fetchAllowedImage(url, allowedHosts, fetcher);
  const filename = filenameFor(job, image.mimeType);
  const r2Key = attachmentKey(job.taskId, attachmentId, filename);
  await env.ATTACHMENTS.put(r2Key, image.body, {
    httpMetadata: { contentType: image.mimeType },
    customMetadata: { taskId: job.taskId, attachmentId, source: "gleap" },
  });

  try {
    const attachment = await ws.createAttachment(
      {
        id: attachmentId,
        taskId: job.taskId,
        filename,
        r2Key,
        size: image.body.byteLength,
        mimeType: image.mimeType,
      },
      actor
    );
    return { status: "attached", attachment };
  } catch (error) {
    const after = await ws.getTaskDetail(job.taskId).catch(() => null);
    const wonRace = after?.attachments.find((attachment) => attachment.id === attachmentId);
    if (wonRace) return { status: "already-attached", attachment: wonRace };
    await env.ATTACHMENTS.delete(r2Key).catch(() => undefined);
    throw error;
  }
}

export async function reconcileGleapScreenshot(
  job: GleapScreenshotJob,
  env: Env,
  fetcher: Fetcher = fetch
): Promise<GleapScreenshotResult> {
  let screenshotUrl = job.screenshotUrl;
  if (screenshotUrl === null) {
    const token = gleapProjectToken(job.projectId, env.GLEAP_PROJECT_TOKENS_JSON);
    if (!token) throw new Error(`Gleap API token is not configured for project ${job.projectId}`);
    const ticket = await fetchGleapTicket(job, token, fetcher);
    if (ticket["screenshotRenderingFailed"] === true) return { status: "unavailable" };
    screenshotUrl = asString(ticket["screenshotUrl"]);
    if (screenshotUrl === "") {
      return { status: ticket["generatingScreenshot"] === true ? "not-ready" : "unavailable" };
    }
  }

  const { actor } = await resolveInboundActor(env);
  return storeScreenshot(job, screenshotUrl, env, actor, fetcher);
}
