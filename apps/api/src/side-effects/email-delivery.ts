/// <reference types="@cloudflare/workers-types" />
import { appHostname, isEmailDryRun } from "@flow/core/env";
import type { SideEffectPayload } from "@flow/core/automation";
import { sendWithHeaders, threadingHeaders } from "../email-thread.js";
import {
  assertLiveEmailSender,
  emailBrandName,
  emailFrom,
  requesterFromName,
  type SideEffectEnv,
} from "./email-config.js";
import { renderEmailHtml } from "./email-html.js";

export async function deliverEmail(
  payload: Extract<SideEffectPayload, { kind: "email" }>,
  env: SideEffectEnv
): Promise<void> {
  // Notifications (ruleId "notify:*") go to workspace members who can open
  // task links; automation emails go to external recipients, so their shell
  // must not link back into Flow at all.
  const audience = payload.ruleId.startsWith("notify:") ? "internal" : "external";
  const from = emailFrom(env);
  const html = renderEmailHtml(payload.body, {
    audience,
    appHostname: appHostname(env),
    brandName: emailBrandName(env),
  });

  // Fail closed: only an exact "false" enables real sending.
  if (isEmailDryRun(env)) {
    console.log(
      "[EMAIL_DRY_RUN] would send:\n" +
        `  from:    ${from.name} <${from.email}>\n` +
        `  to:      ${payload.to.join(", ")}\n` +
        `  cc:      ${payload.cc.join(", ")}\n` +
        `  bcc:     ${payload.bcc.join(", ")}\n` +
        `  subject: ${payload.subject}\n` +
        `  rule:    ${payload.ruleId}  task: ${payload.taskId}\n` +
        `  body (markdown):\n${payload.body}\n` +
        `  body (html):\n${html}`
    );
    return;
  }

  assertLiveEmailSender(env);
  const binding = env.SEND_EMAIL;
  if (!binding) {
    throw new Error(
      'EMAIL_DRY_RUN is off but the SEND_EMAIL binding is missing — add "send_email": [{ "name": "SEND_EMAIL" }] to wrangler.jsonc'
    );
  }

  await binding.send({
    from,
    to: payload.to,
    ...(payload.cc.length > 0 ? { cc: payload.cc } : {}),
    ...(payload.bcc.length > 0 ? { bcc: payload.bcc } : {}),
    subject: payload.subject,
    text: payload.body,
    html,
  });
}

/**
 * A comment a person chose to email back to the ticket's requester. It goes
 * out like the intake acknowledgement (same sender, Reply-To the intake
 * address so their answer lands back on the ticket, in their thread), with
 * the comment's own words as the body, so the card shows exactly what they got.
 */
export async function deliverEmailReply(
  payload: Extract<SideEffectPayload, { kind: "email-reply" }>,
  env: SideEffectEnv
): Promise<void> {
  const domain = env.EMAIL_INTAKE_DOMAIN;
  if (!domain) throw new Error("EMAIL_INTAKE_DOMAIN is not set, so a reply would have no address to come back to");
  const replyTo = `${payload.alias}@${domain}`;
  const baseFrom = emailFrom(env);
  const from = { email: baseFrom.email, name: requesterFromName(env) };
  const html = renderEmailHtml(payload.body, {
    audience: "external",
    appHostname: appHostname(env, "flow.example.com"),
    brandName: emailBrandName(env),
  });
  const headers =
    payload.inReplyTo === null
      ? null
      : threadingHeaders(
          payload.inReplyTo,
          payload.references.filter((id) => id !== payload.inReplyTo)
        );

  if (isEmailDryRun(env)) {
    console.log(
      "[EMAIL_DRY_RUN] would send email reply:\n" +
        `  from:     ${from.name} <${from.email}>\n` +
        `  to:       ${payload.to}\n` +
        `  reply-to: ${replyTo}\n` +
        `  subject:  ${payload.subject}\n` +
        `  headers:  ${JSON.stringify(headers)}\n` +
        `  task: ${payload.taskId}  comment: ${payload.commentId}\n` +
        `  body (markdown):\n${payload.body}`
    );
    return;
  }

  assertLiveEmailSender(env);
  const binding = env.SEND_EMAIL;
  if (!binding) {
    throw new Error('EMAIL_DRY_RUN is off but the SEND_EMAIL binding is missing from wrangler.jsonc');
  }
  const base: EmailMessageBuilder = {
    from,
    to: payload.to,
    replyTo,
    subject: payload.subject,
    text: payload.body,
    html,
  };
  if (headers === null) {
    await binding.send(base);
    return;
  }
  await sendWithHeaders(binding, base, headers, (code) => {
    console.warn(
      JSON.stringify({
        level: "warn",
        msg: "email reply: threading headers were refused; resending without them",
        taskId: payload.taskId,
        commentId: payload.commentId,
        code,
      })
    );
  });
}
