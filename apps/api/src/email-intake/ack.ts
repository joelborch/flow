import { isEmailDryRun, type Env } from "../env.js";
import { sendToRequester, threadingHeaders } from "../email-thread.js";
import { emailBrandName, requesterFrom } from "../side-effects/email-config.js";
import { renderEmailHtml } from "../side-effects/email-html.js";

/** Fixed, so nothing the sender wrote is ever reflected back out in our name. */
export const ACK_SUBJECT = "We received your request";

/** Generic on purpose: nothing from the message (subject, body, names) goes back out. */
const ACK_MARKDOWN = [
  "Thanks for your email. We received it and opened a ticket.",
  "",
  "To add details or attachments, just reply to this email.",
].join("\n");

/** Send through SEND_EMAIL, retrying once without custom headers if the binding refuses them. */
export async function sendAcknowledgement(
  env: Env,
  mail: {
    sender: string;
    /** The Reply-To, so the client's reply lands back on the ticket. */
    intakeAddress: string;
    messageId: string;
    parentIds: readonly string[];
    taskId: string;
  }
): Promise<void> {
  const from = requesterFrom(env);
  // External shell: clients can't sign in to Flow, so nothing links to it.
  const html = renderEmailHtml(ACK_MARKDOWN, {
    audience: "external",
    appHostname: env.APP_HOSTNAME,
    brandName: emailBrandName(env),
  });
  // RFC 3834: an automatic response says so, which keeps vacation
  // responders from answering it.
  const headers = {
    ...threadingHeaders(mail.messageId, mail.parentIds),
    "Auto-Submitted": "auto-replied",
  };

  if (isEmailDryRun(env)) {
    console.log(
      "[EMAIL_DRY_RUN] would send email intake acknowledgement:\n" +
        `  from:     ${`${from.name} <${from.email}>`.trim()}\n` +
        `  to:       ${mail.sender}\n` +
        `  reply-to: ${mail.intakeAddress}\n` +
        `  subject:  ${ACK_SUBJECT}\n` +
        `  headers:  ${JSON.stringify(headers)}\n` +
        `  task:     ${mail.taskId}\n` +
        `  body (markdown):\n${ACK_MARKDOWN}\n` +
        `  body (html):\n${html}`
    );
    return;
  }
  await sendToRequester(
    env,
    {
      from,
      to: mail.sender,
      replyTo: mail.intakeAddress,
      subject: ACK_SUBJECT,
      text: ACK_MARKDOWN,
      html,
    },
    headers,
    "email intake ack",
    { taskId: mail.taskId }
  );
}
