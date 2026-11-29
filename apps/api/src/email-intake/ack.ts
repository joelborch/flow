import { isEmailDryRun, type Env } from "../env.js";
import { sendWithHeaders, threadingHeaders } from "../email-thread.js";
import { assertLiveEmailSender, renderEmailHtml } from "../side-effects/index.js";

/** Fixed, so nothing the sender wrote is ever reflected back out in our name. */
export const ACK_SUBJECT = "We received your request";

/** Generic on purpose: nothing from the message (subject, body, names) goes back out. */
export function acknowledgementMarkdown(): string {
  return [
    "Thanks for your email. We received it and opened a ticket.",
    "",
    "To add details or attachments, just reply to this email.",
  ].join("\n");
}

export interface Acknowledgement {
  /** The send without custom headers; the fallback when they are refused. */
  base: EmailMessageBuilder;
  headers: Record<string, string>;
  /** The markdown body, for the dry-run log. */
  markdown: string;
}

export function buildAcknowledgement(input: {
  sender: string;
  intakeAddress: string;
  messageId: string;
  parentIds: readonly string[];
  appHostname: string;
  /** emailFrom(env): EMAIL_FROM / EMAIL_FROM_NAME. */
  from: { email: string; name: string };
  /** emailBrandName(env), for the shell's wordmark. */
  brandName: string;
}): Acknowledgement {
  const markdown = acknowledgementMarkdown();
  const threading = threadingHeaders(input.messageId, input.parentIds);
  return {
    base: {
      from: input.from,
      to: input.sender,
      // The intake address, so the client's reply lands back on the ticket.
      replyTo: input.intakeAddress,
      subject: ACK_SUBJECT,
      text: markdown,
      // External shell: clients can't sign in to Flow, so nothing links to it.
      html: renderEmailHtml(markdown, {
        audience: "external",
        appHostname: input.appHostname,
        brandName: input.brandName,
      }),
    },
    // RFC 3834: an automatic response says so, which keeps vacation
    // responders from answering it.
    headers: { ...threading, "Auto-Submitted": "auto-replied" },
    markdown,
  };
}

/** "Name <address>" for the dry-run log, whichever form the builder holds. */
function senderLabel(from: EmailMessageBuilder["from"]): string {
  return typeof from === "string" ? from : `${from.name ?? ""} <${from.email}>`.trim();
}

/** Send through SEND_EMAIL, retrying once without custom headers if the binding refuses them. */
export async function sendAcknowledgement(env: Env, ack: Acknowledgement, taskId: string): Promise<void> {
  if (isEmailDryRun(env)) {
    console.log(
      "[EMAIL_DRY_RUN] would send email intake acknowledgement:\n" +
        `  from:     ${senderLabel(ack.base.from)}\n` +
        `  to:       ${String(ack.base.to)}\n` +
        `  reply-to: ${String(ack.base.replyTo)}\n` +
        `  subject:  ${ack.base.subject}\n` +
        `  headers:  ${JSON.stringify(ack.headers)}\n` +
        `  task:     ${taskId}\n` +
        `  body (markdown):\n${ack.markdown}\n` +
        `  body (html):\n${ack.base.html ?? ""}`
    );
    return;
  }
  assertLiveEmailSender(env);
  const binding = env.SEND_EMAIL;
  if (!binding) {
    throw new Error('EMAIL_DRY_RUN is off but the SEND_EMAIL binding is missing from wrangler.jsonc');
  }
  await sendWithHeaders(binding, ack.base, ack.headers, (code) => {
    console.warn(
      JSON.stringify({
        level: "warn",
        msg: "email intake ack: threading headers were refused; resending without them",
        taskId,
        code,
      })
    );
  });
}
