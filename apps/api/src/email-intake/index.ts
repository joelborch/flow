/// <reference types="@cloudflare/workers-types" />
import PostalMime, { type Email } from "postal-mime";
import {
  EMAIL_INGEST_PERMANENT_ERROR,
  SYNTHETIC_ID_PREFIX,
  messageIdsIn,
  normalizeMessageId,
  type EmailIntakeCheck,
  type IngestEmailInput,
  type IngestEmailResult,
} from "@flow/core/email-intake";
import { errorMessage, type Actor } from "@flow/shared";
import { findOwnerActor } from "../auth.js";
import { workspace } from "../do.js";
import { isEmailIntakeAckEnabled, type Env } from "../env.js";
import { errorCode } from "../email-thread.js";
import { sha256Hex } from "../tokens.js";
import { sendAcknowledgement } from "./ack.js";
import { deleteUploads, planAttachments, uploadAttachments, type AttachmentPlan } from "./attachments.js";
import { AUTH_RESULTS_HEADERS, authenticationLog, classifyMail, localPart, senderAuthentication } from "./auth-results.js";
import { bodyText, formatCommentBody, formatDescription, formatSender, stripQuotedReply, titleFromSubject, type MessageNotes } from "./content.js";

/**
 * SMTP reject reasons. The sending server turns these into a bounce for the
 * sender. An unknown alias and a refused sender read the same, so bounces
 * can't be used to find out which aliases exist.
 */
const NOT_APPROVED = "This address only accepts mail from approved senders.";
export const REJECT_REASONS = {
  unknown_alias: NOT_APPROVED,
  sender_not_allowed: NOT_APPROVED,
  rate_limited: "Too many messages to this address in the last hour; this message was not accepted.",
} as const;

/** The DO refused the message in a way no retry can fix (see EMAIL_INGEST_PERMANENT_ERROR). */
export const PERMANENT_REJECT = "This message could not be filed. Please contact us another way.";

const UNREADABLE_REJECT = "This message could not be read. Please send it again as a regular email.";

/** In-Reply-To plus References ids passed to the DO, earliest first. */
export const MAX_REFERENCE_IDS = 20;

/** A legitimate message is a handful of parts; postal-mime's default allows 10,000. */
const PARSE_OPTIONS = { maxPartCount: 200 } as const;

/** An envelope address, bare and lowercased; "" for the null sender ("<>") bounces use. */
export function normalizeSender(envelopeFrom: string): string {
  return envelopeFrom.trim().replace(/^<|>$/g, "").trim().toLowerCase();
}

/** "Acme+urgent@tickets.example.com" → "acme". */
export function parseAlias(envelopeTo: string): string {
  return localPart(normalizeSender(envelopeTo)).split("+", 1)[0]!.trim();
}

type Refusal = Exclude<EmailIntakeCheck, { status: "ok" }>["status"];

/** Reject (or, for a duplicate, quietly accept) per the DO's verdict. */
function refuse(message: ForwardableEmailMessage, status: Refusal): void {
  if (status !== "duplicate") message.setReject(REJECT_REASONS[status]);
}

function logOutcome(fields: Record<string, unknown>): void {
  console.log(JSON.stringify({ level: "info", msg: "email intake", ...fields }));
}

/**
 * The dedupe key for mail without a Message-ID: headers the sender wrote,
 * which every redelivery repeats, plus the size. Never the raw bytes, which
 * carry per-delivery trace headers.
 */
export async function fallbackMessageId(headers: Headers, rawSize: number): Promise<string> {
  const stable = ["From", "Date", "Subject", "To"].map((name) => headers.get(name) ?? "");
  return `${SYNTHETIC_ID_PREFIX}${await sha256Hex(JSON.stringify([...stable, rawSize]))}`;
}

/**
 * In-Reply-To first, then References, deduped and capped: the ids the DO
 * matches a reply against. References lists the thread root first, so the cap
 * keeps the direct parent and the oldest ancestors.
 */
export function referenceIds(headers: Headers): string[] {
  return [
    ...new Set([...messageIdsIn(headers.get("In-Reply-To")), ...messageIdsIn(headers.get("References"))]),
  ].slice(0, MAX_REFERENCE_IDS);
}

/** The thread the original belongs to, root first: References, else In-Reply-To. */
function threadParentIds(headers: Headers): string[] {
  const references = messageIdsIn(headers.get("References"));
  return references.length > 0 ? references : messageIdsIn(headers.get("In-Reply-To"));
}

function buildIngestInput(
  base: Pick<IngestEmailInput, "alias" | "sender" | "messageId" | "authenticated">,
  headers: Headers,
  parsed: Email,
  plan: AttachmentPlan
): IngestEmailInput {
  // A From header that is a group rather than one address has no name to use.
  const name = parsed.from?.address === undefined ? undefined : parsed.from.name;
  const from = formatSender(name, base.sender);
  const body = bodyText(parsed);
  const notes: MessageNotes = { authenticated: base.authenticated, skippedAttachments: plan.skipped };
  const attachments = plan.uploads.map(({ bytes: _bytes, ...attachment }) => attachment);
  return {
    ...base,
    referenceIds: referenceIds(headers),
    task: { title: titleFromSubject(parsed.subject), description: formatDescription(from, body, notes) },
    commentBody: formatCommentBody(from, stripQuotedReply(body), attachments.length, notes),
    attachments,
  };
}

/** The DO's "no retry can fix this" refusals. Substring, since the DO proxy may wrap the message. */
export function isPermanentIngestError(err: unknown): boolean {
  return errorMessage(err).includes(EMAIL_INGEST_PERMANENT_ERROR);
}

type IngestOutcome =
  | IngestEmailResult
  | { status: "permanent"; error: string }
  | { status: "filed_before_error"; taskId: string };

/**
 * ingestEmail threw. A permanent refusal wrote nothing: drop the uploads and
 * reject. Anything else may be a transport failure after the turn committed,
 * so ask the DO: a duplicate means the message is filed and the uploads are
 * attached to it. Otherwise drop them and rethrow, so the sending server
 * retries; the dedupe record makes that safe. If the check fails too, nothing
 * says whether the uploads are referenced, so they stay (garbage at worst,
 * never a broken link) and the original error is rethrown.
 */
async function recoverFromIngestError(env: Env, input: IngestEmailInput, err: unknown): Promise<IngestOutcome> {
  if (isPermanentIngestError(err)) {
    await deleteUploads(env, input.attachments);
    return { status: "permanent", error: errorMessage(err) };
  }
  const { alias, sender, messageId } = input;
  let check: EmailIntakeCheck;
  try {
    check = await workspace(env).checkEmailIntake({ alias, sender, messageId });
  } catch {
    console.error(
      JSON.stringify({
        level: "warn",
        msg: "email intake: ingest failed and its outcome is unknown; keeping uploads",
        alias,
        attachments: input.attachments.length,
        attachmentIds: input.attachments.map((a) => a.id),
      })
    );
    throw err;
  }
  if (check.status === "duplicate") return { status: "filed_before_error", taskId: check.taskId };
  await deleteUploads(env, input.attachments);
  throw err;
}

/** Ingest, cleaning up the uploads whenever they didn't end up on a task. */
async function ingest(env: Env, input: IngestEmailInput, actor: Actor): Promise<IngestOutcome> {
  let result: IngestEmailResult;
  try {
    result = await workspace(env).ingestEmail(input, actor);
  } catch (err) {
    return recoverFromIngestError(env, input, err);
  }
  if (result.status !== "created" && result.status !== "commented") await deleteUploads(env, input.attachments);
  return result;
}

/**
 * The Worker's `email()` handler. Cheap checks first: nothing is read,
 * parsed or uploaded until the DO has said this alias exists, this sender may
 * use it, they are under the hourly limits, and the message is new.
 */
export async function handleEmail(
  message: ForwardableEmailMessage,
  env: Env,
  ctx: ExecutionContext
): Promise<void> {
  const alias = parseAlias(message.to);
  const sender = normalizeSender(message.from);
  const kind = classifyMail(sender, message.headers);
  if (kind === "bounce" || kind === "auto_reply") {
    logOutcome({ alias, status: "dropped", kind });
    return;
  }

  const messageId =
    normalizeMessageId(message.headers.get("Message-ID")) ??
    (await fallbackMessageId(message.headers, message.rawSize));

  const check = await workspace(env).checkEmailIntake({ alias, sender, messageId });
  if (check.status !== "ok") {
    refuse(message, check.status);
    logOutcome({ alias, status: check.status, stage: "check" });
    return;
  }

  let parsed: Email;
  try {
    parsed = await PostalMime.parse(await new Response(message.raw).arrayBuffer(), PARSE_OPTIONS);
  } catch (err) {
    message.setReject(UNREADABLE_REJECT);
    logOutcome({ alias, status: "unparseable", error: errorMessage(err) });
    return;
  }

  const auth = senderAuthentication(parsed.headers, sender);
  console.log(
    JSON.stringify({
      level: "info",
      msg: "email intake auth",
      alias,
      authenticated: auth.authenticated,
      via: auth.via,
      ...authenticationLog(parsed.headers),
      inHeadersObject: AUTH_RESULTS_HEADERS.filter((name) => message.headers.has(name)),
    })
  );

  // The owner can write every space; an api key's user might not.
  const owner = await findOwnerActor(env);
  if (owner === null) {
    throw new Error("email intake has no identity to act as: OWNER_EMAIL names no workspace user");
  }
  const { actor } = owner;

  const plan = planAttachments(parsed, (await sha256Hex(messageId)).slice(0, 16));
  await uploadAttachments(env, plan.uploads, actor);
  const input = buildIngestInput(
    { alias, sender, messageId, authenticated: auth.authenticated },
    message.headers,
    parsed,
    plan
  );
  const counts = {
    attachments: input.attachments.length,
    attachmentIds: input.attachments.map((a) => a.id),
    skippedAttachments: plan.skipped,
    inlineImagesDropped: plan.inlineDropped,
  };
  const result = await ingest(env, input, actor);
  if (result.status === "permanent") {
    message.setReject(PERMANENT_REJECT);
    logOutcome({ alias, status: "rejected", stage: "ingest", error: result.error, ...counts });
    return;
  }
  if (result.status === "filed_before_error") {
    logOutcome({ alias, status: "duplicate", stage: "ingest_error", taskId: result.taskId, ...counts });
    return;
  }
  if (result.status !== "created" && result.status !== "commented") {
    refuse(message, result.status);
    logOutcome({ alias, status: result.status, stage: "ingest", ...counts });
    return;
  }

  const acknowledge =
    result.status === "created" && kind === "personal" && auth.authenticated && isEmailIntakeAckEnabled(env);
  logOutcome({
    alias,
    status: result.status,
    taskId: result.taskId,
    listId: result.listId,
    authenticated: auth.authenticated,
    ...counts,
    acknowledge,
  });
  if (!acknowledge) return;
  const { taskId } = result;
  const parentIds = threadParentIds(message.headers);
  ctx.waitUntil(
    sendAcknowledgement(env, { sender, intakeAddress: message.to, messageId, parentIds, taskId }).catch(
      (err: unknown) => {
        console.error(
          JSON.stringify({
            level: "error",
            msg: "email intake ack failed",
            alias,
            taskId,
            code: errorCode(err) || undefined,
            error: errorMessage(err),
          })
        );
      }
    )
  );
}
