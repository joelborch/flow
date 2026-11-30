import type { Email } from "postal-mime";
import { normalizeMessageId, type EmailIngestAttachment } from "@flow/core/email-intake";
import { id, ID_PREFIX } from "@flow/core/id";
import { errorMessage, type Actor } from "@flow/shared";
import type { Env } from "../env.js";
import { contentDisposition, mimeEssence, sanitizeFilename } from "../routes/attachments.js";
import { clip, MAX_ATTACHMENTS } from "./content.js";

/** Inline images the HTML references by `cid:` and smaller than this are signature logos, not files. */
export const INLINE_IMAGE_SKIP_BYTES = 15 * 1024;

const UPLOAD_CONCURRENCY = 4;
/** R2's `delete(keys[])` takes at most 1,000 keys per call. */
const R2_DELETE_MAX_KEYS = 1000;
const DEFAULT_MIME = "application/octet-stream";

const MIME_EXTENSIONS = new Map<string, string>([
  ["image/png", ".png"], ["image/jpeg", ".jpg"], ["image/gif", ".gif"], ["image/webp", ".webp"],
  ["image/heic", ".heic"], ["image/bmp", ".bmp"], ["image/tiff", ".tiff"], ["image/svg+xml", ".svg"],
  ["application/pdf", ".pdf"], ["text/plain", ".txt"], ["text/html", ".html"], ["text/csv", ".csv"],
  ["text/calendar", ".ics"], ["message/rfc822", ".eml"], ["application/zip", ".zip"],
  ["application/msword", ".doc"],
  ["application/vnd.openxmlformats-officedocument.wordprocessingml.document", ".docx"],
  ["application/vnd.ms-excel", ".xls"],
  ["application/vnd.openxmlformats-officedocument.spreadsheetml.sheet", ".xlsx"],
  ["application/vnd.openxmlformats-officedocument.presentationml.presentation", ".pptx"],
  ["audio/mpeg", ".mp3"], ["video/mp4", ".mp4"], ["video/quicktime", ".mov"],
]);

/**
 * A safe stored name: the sender's filename through the same sanitizer as
 * uploads, or `attachment-N.<ext>` when the part has no usable name (inline
 * images usually don't).
 */
export function attachmentFilename(raw: string | null | undefined, n: number, mimeType: string): string {
  const base = (raw ?? "").split(/[\\/]/).pop() ?? "";
  // At least one character that survives sanitizing and isn't just dots.
  if (/[^\s."\\\u0000-\u001f\u007f]/.test(base)) return sanitizeFilename(base);
  return `attachment-${n}${MIME_EXTENSIONS.get(mimeType) ?? ".bin"}`;
}

/**
 * The task id isn't known until the DO routes the message, so email uploads
 * live under their own namespace keyed by the message instead of `at/<taskId>/`.
 * Nothing reads the key's shape: every consumer uses the exact `r2Key` stored
 * on the attachment row.
 */
export function emailAttachmentKey(messageHash: string, attachmentId: string, filename: string): string {
  return `email/${messageHash}/${attachmentId}/${sanitizeFilename(filename)}`;
}

function contentBytes(content: ArrayBuffer | Uint8Array | string): Uint8Array {
  if (typeof content === "string") return new TextEncoder().encode(content);
  return content instanceof Uint8Array ? content : new Uint8Array(content);
}

export type PlannedUpload = EmailIngestAttachment & { bytes: Uint8Array };
type MailPart = Email["attachments"][number];

export interface AttachmentPlan {
  /** At most MAX_ATTACHMENTS, in message order. */
  uploads: PlannedUpload[];
  /** Real attachments over the cap; the task text says how many. */
  skipped: number;
  /** Small images the HTML shows by `cid:` (signature logos), dropped without a note. */
  inlineDropped: number;
}

/** Content-IDs the HTML references as `cid:` URLs, lowercased. */
function cidReferences(html: string): Set<string> {
  const refs = new Set<string>();
  for (const match of html.matchAll(/\bcid:([^\s"'<>)]+)/gi)) {
    let ref = match[1]!;
    try {
      ref = decodeURIComponent(ref);
    } catch {
      // A malformed escape: keep the reference as written.
    }
    refs.add(ref.toLowerCase());
  }
  return refs;
}

function isSignatureImage(part: MailPart, size: number, cids: ReadonlySet<string>): boolean {
  if (size >= INLINE_IMAGE_SKIP_BYTES || !part.mimeType.toLowerCase().startsWith("image/")) return false;
  const contentId = normalizeMessageId(part.contentId);
  return contentId !== null && cids.has(contentId.toLowerCase());
}

export function planAttachments(parsed: Pick<Email, "attachments" | "html">, messageHash: string): AttachmentPlan {
  const cids = cidReferences(clip(parsed.html).value);
  const wanted: { part: MailPart; bytes: Uint8Array }[] = [];
  let inlineDropped = 0;
  for (const part of parsed.attachments) {
    const bytes = contentBytes(part.content);
    if (bytes.byteLength === 0) continue;
    if (isSignatureImage(part, bytes.byteLength, cids)) inlineDropped++;
    else wanted.push({ part, bytes });
  }
  const uploads = wanted.slice(0, MAX_ATTACHMENTS).map(({ part, bytes }, i) => {
    const mimeType = mimeEssence(part.mimeType) ?? DEFAULT_MIME;
    const filename = attachmentFilename(part.filename, i + 1, mimeType);
    const attachmentId = id(ID_PREFIX.attachment);
    return {
      id: attachmentId,
      r2Key: emailAttachmentKey(messageHash, attachmentId, filename),
      filename,
      size: bytes.byteLength,
      mimeType,
      bytes,
    };
  });
  return { uploads, skipped: wanted.length - uploads.length, inlineDropped };
}

/**
 * Best effort, in batches R2 accepts: an object left behind is unreferenced
 * garbage, never a broken link. Logs ids and counts only, since keys and
 * filenames can name people.
 */
export async function deleteUploads(
  env: Env,
  uploads: readonly Pick<EmailIngestAttachment, "id" | "r2Key">[]
): Promise<void> {
  for (let start = 0; start < uploads.length; start += R2_DELETE_MAX_KEYS) {
    const batch = uploads.slice(start, start + R2_DELETE_MAX_KEYS);
    try {
      await env.ATTACHMENTS.delete(batch.map((u) => u.r2Key));
    } catch (err) {
      console.error(
        JSON.stringify({
          level: "warn",
          msg: "email intake: could not delete uploaded attachments",
          count: batch.length,
          attachmentIds: batch.map((u) => u.id),
          error: errorMessage(err),
        })
      );
    }
  }
}

/**
 * Write the planned attachments to R2 with the upload route's metadata
 * conventions, a few at a time. On the first failure no new upload starts;
 * every one that was attempted is deleted and the error rethrown.
 */
export async function uploadAttachments(env: Env, uploads: readonly PlannedUpload[], actor: Actor): Promise<void> {
  const state = { next: 0, failed: false, error: undefined as unknown };
  const lane = async (): Promise<void> => {
    while (!state.failed && state.next < uploads.length) {
      const p = uploads[state.next++]!;
      try {
        await env.ATTACHMENTS.put(p.r2Key, p.bytes, {
          httpMetadata: {
            contentType: p.mimeType,
            contentDisposition: contentDisposition(p.filename, p.mimeType),
          },
          customMetadata: { attachmentId: p.id, source: "email", uploadedBy: actor.userId },
        });
      } catch (err) {
        if (!state.failed) state.error = err;
        state.failed = true;
      }
    }
  };
  await Promise.all(Array.from({ length: Math.min(UPLOAD_CONCURRENCY, uploads.length) }, lane));
  if (state.failed) {
    await deleteUploads(env, uploads.slice(0, state.next));
    throw state.error;
  }
}
