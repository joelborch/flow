/// <reference types="@cloudflare/workers-types" />
//
// Queue consumer for outbound side effects. The DO enqueues SideEffectPayload
// messages (see @flow/core/automation), and the inbound route reuses the same
// queue for delayed Gleap screenshot reconciliation. This is the only place
// that talks to those external delivery surfaces.

import { z } from "zod";
import type { SideEffectPayload } from "@flow/core/automation";
import { errorMessage, type WebhookPayload } from "@flow/shared";
import {
  GleapScreenshotJobSchema,
  gleapRetryDelay,
  reconcileGleapScreenshot,
  type GleapScreenshotJob,
} from "../gleap-screenshot.js";
import { workspace } from "../do.js";
import type { Env } from "../env.js";
import {
  assertLiveEmailSender,
  DEFAULT_EMAIL_FROM,
  emailBrandName,
  EmailConfigError,
  emailFrom,
  isPlaceholderEmail,
  requesterFromName,
  type SideEffectEnv,
} from "./email-config.js";
import { deliverEmail, deliverEmailReply } from "./email-delivery.js";
import { markdownToHtml, renderEmailHtml, type EmailShellOptions } from "./email-html.js";
import {
  deliverWebhook,
  hmacSha256Hex,
  isRetryableWebhookStatus,
  SIGNATURE_HEADER,
  WEBHOOK_TIMEOUT_MS,
  WebhookDeliveryError,
} from "./webhook.js";

export {
  assertLiveEmailSender,
  DEFAULT_EMAIL_FROM,
  deliverEmail,
  deliverEmailReply,
  deliverWebhook,
  emailBrandName,
  EmailConfigError,
  emailFrom,
  hmacSha256Hex,
  isPlaceholderEmail,
  isRetryableWebhookStatus,
  markdownToHtml,
  renderEmailHtml,
  requesterFromName,
  SIGNATURE_HEADER,
  WEBHOOK_TIMEOUT_MS,
  WebhookDeliveryError,
  type EmailShellOptions,
  type SideEffectEnv,
};

type QueuePayload = SideEffectPayload | GleapScreenshotJob;

async function dispatchMessage(msg: Message, payload: QueuePayload, env: Env): Promise<void> {
  if (payload.kind === "gleap-screenshot") {
    const result = await reconcileGleapScreenshot(payload, env);
    if (result.status === "not-ready") {
      msg.retry({ delaySeconds: gleapRetryDelay(msg.attempts) });
      return;
    }
    if (result.status === "unavailable") {
      console.warn(
        JSON.stringify({
          level: "warn",
          msg: "Gleap screenshot unavailable",
          taskId: payload.taskId,
          ticketId: payload.ticketId,
        })
      );
    }
    msg.ack();
    return;
  }

  if (payload.kind === "webhook") await deliverWebhook(payload);
  else if (payload.kind === "email-reply") {
    await deliverEmailReply(payload, env);
    // After the send, guarded: a retry from here would email them twice.
    await reportEmailReply(env, payload.commentId, "sent");
  } else await deliverEmail(payload, env);
  msg.ack();
}

function failureRuleLabel(payload: QueuePayload): string {
  if (payload.kind === "gleap-screenshot") return "";
  if (payload.kind === "email-reply") return ` comment=${payload.commentId}`;
  return ` rule=${payload.ruleId}`;
}

async function handleFailure(msg: Message, payload: QueuePayload, env: Env, err: unknown): Promise<void> {
  console.error(
    `side-effects: ${payload.kind} failed (attempt ${msg.attempts})${failureRuleLabel(payload)} task=${payload.taskId}`,
    err instanceof Error ? err.message : err
  );

  if (payload.kind === "gleap-screenshot") {
    msg.retry({ delaySeconds: gleapRetryDelay(msg.attempts) });
    return;
  }

  if (err instanceof EmailConfigError) {
    if (payload.kind === "email-reply") await reportEmailReply(env, payload.commentId, "failed");
    else if (payload.kind === "email") await recordPermanentFailure(env, payload, err);
    msg.ack();
    return;
  }

  if (payload.kind === "webhook" && err instanceof WebhookDeliveryError && !err.retryable) {
    await recordPermanentFailure(env, payload, err);
    msg.ack();
    return;
  }

  msg.retry({ delaySeconds: deliveryRetryDelay(msg.attempts) });
}

export async function handleSideEffectBatch(batch: MessageBatch, env: Env): Promise<void> {
  for (const msg of batch.messages) {
    const payload = parsePayload(msg.body);
    if (payload === null) {
      // An unparseable message will never become parseable — don't burn retries.
      console.error("side-effects: dropping unrecognized message", msg.id, msg.body);
      msg.ack();
      continue;
    }
    try {
      await dispatchMessage(msg, payload, env);
    } catch (err) {
      await handleFailure(msg, payload, env, err);
    }
  }
}

/**
 * Dead-lettered messages that survived all 5 `flow-side-effects` retries.
 * Logs a structured line, corrects the run log, and always acks.
 */
export async function handleDeadLetterBatch(batch: MessageBatch, env: Env): Promise<void> {
  for (const msg of batch.messages) {
    const payload = parsePayload(msg.body);
    const deliverable =
      payload !== null && (payload.kind === "webhook" || payload.kind === "email")
        ? payload
        : null;
    const reply = payload !== null && payload.kind === "email-reply" ? payload : null;
    console.error(
      JSON.stringify({
        level: "error",
        msg: "flow.dlq",
        kind: payload?.kind ?? "unknown",
        ruleId: deliverable?.ruleId,
        commentId: reply?.commentId,
        taskId: payload?.taskId,
        attempts: msg.attempts,
      })
    );
    if (reply !== null) await reportEmailReply(env, reply.commentId, "failed");
    if (deliverable !== null) {
      await recordPermanentFailure(
        env,
        deliverable,
        new Error(`dead-lettered after ${msg.attempts} attempts`)
      );
    }
    msg.ack();
  }
}

/** Guarded write-back so a DO failure never crashes a queue consumer. */
async function recordPermanentFailure(
  env: Env,
  payload: Extract<SideEffectPayload, { kind: "webhook" | "email" }>,
  err: unknown
): Promise<void> {
  try {
    await workspace(env).recordDeliveryFailure({
      ruleId: payload.ruleId,
      taskId: payload.taskId,
      kind: payload.kind,
      detail: errorMessage(err),
    });
  } catch (writeErr) {
    console.error(
      "side-effects: recordDeliveryFailure failed",
      writeErr instanceof Error ? writeErr.message : writeErr
    );
  }
}

/** Guarded like recordPermanentFailure: the card's email status is a report, never a reason to retry. */
async function reportEmailReply(env: Env, commentId: string, status: "sent" | "failed"): Promise<void> {
  try {
    await workspace(env).markEmailReply(commentId, status);
  } catch (err) {
    console.error(
      JSON.stringify({
        level: "error",
        msg: "side-effects: markEmailReply failed",
        commentId,
        status,
        error: errorMessage(err),
      })
    );
  }
}

/**
 * Exponential backoff for webhook and email retries: 30s * 2^(attempts-1),
 * capped at 1 hour (`msg.attempts` is 1 on first attempt).
 */
export function deliveryRetryDelay(attempts: number): number {
  const exponent = Math.max(0, attempts - 1);
  return Math.min(30 * 2 ** exponent, 3_600);
}

// --- payload validation -----------------------------------------------------

const strOrEmpty = z.unknown().optional().transform((v) => (typeof v === "string" ? v : ""));
const strArray = z
  .unknown()
  .optional()
  .transform((v) => (Array.isArray(v) ? v.filter((x): x is string => typeof x === "string") : []));

const WebhookPayloadSchema = z.object({
  kind: z.literal("webhook"),
  url: z.string().min(1),
  secret: z
    .unknown()
    .optional()
    .transform((v) => (typeof v === "string" && v.length > 0 ? v : null)),
  body: z.custom<WebhookPayload>((v) => typeof v === "object" && v !== null),
  ruleId: strOrEmpty,
  taskId: strOrEmpty,
});

const EmailReplyPayloadSchema = z.object({
  kind: z.literal("email-reply"),
  to: z.string().min(1),
  alias: z.string().min(1),
  subject: strOrEmpty,
  body: strOrEmpty,
  inReplyTo: z
    .unknown()
    .optional()
    .transform((v) => (typeof v === "string" ? v : null)),
  references: strArray,
  taskId: z.string().min(1),
  commentId: z.string().min(1),
});

const EmailPayloadSchema = z.object({
  kind: z.literal("email"),
  to: strArray.refine((v) => v.length > 0),
  cc: strArray,
  bcc: strArray,
  subject: strOrEmpty,
  body: strOrEmpty,
  ruleId: strOrEmpty,
  taskId: strOrEmpty,
});

const QueuePayloadSchema = z.union([
  GleapScreenshotJobSchema,
  WebhookPayloadSchema,
  EmailReplyPayloadSchema,
  EmailPayloadSchema,
]);

export function parsePayload(body: unknown): QueuePayload | null {
  const parsed = QueuePayloadSchema.safeParse(body);
  return parsed.success ? parsed.data : null;
}
