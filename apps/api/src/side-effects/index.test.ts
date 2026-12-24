import { afterEach, describe, expect, it, vi } from "vitest";
import type { SideEffectPayload } from "@flow/core/automation";
import type { WebhookPayload } from "@flow/shared";
import { isPlaceholderEmail } from "@flow/shared/placeholder-email";
import { fakeBatch, fakeMessage, liveEmailEnv, muteConsole, workspaceEnv } from "../routes/testkit.js";
import { EmailConfigError, assertLiveEmailSender } from "./email-config.js";
import { deliverEmail } from "./email-delivery.js";
import { markdownToHtml, renderEmailHtml } from "./email-html.js";
import { deliveryRetryDelay, handleDeadLetterBatch, handleSideEffectBatch, parsePayload } from "./index.js";
import { WebhookDeliveryError, deliverWebhook, isRetryableWebhookStatus } from "./webhook.js";

type EmailPayload = Extract<SideEffectPayload, { kind: "email" }>;

/** An older queue message: it did not carry cc or bcc. */
const emailMessage = {
  kind: "email" as const,
  to: ["to@example.com"],
  subject: "Subject",
  body: "Body",
  ruleId: "ar_1",
  taskId: "tk_1",
};
const emailPayload: EmailPayload = { ...emailMessage, cc: [], bcc: [] };

const webhookMessage = {
  kind: "webhook" as const,
  url: "https://example.com/hook",
  body: { event: "task.updated" } as unknown as WebhookPayload,
  ruleId: "ar_1",
  taskId: "tk_1",
};

/** Deliver one email for real and return the message the binding was given. */
async function sendLive(over: Partial<EmailPayload>, vars: Record<string, unknown> = {}) {
  const { env, send } = liveEmailEnv(vars);
  await deliverEmail({ ...emailPayload, ...over }, env);
  expect(send).toHaveBeenCalledTimes(1);
  return send.mock.calls[0]![0] as { text: string; html: string };
}

function stubFetch(status: number) {
  vi.stubGlobal("fetch", vi.fn().mockResolvedValue(new Response("body", { status })));
}

afterEach(() => {
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
});

describe("email side effects", () => {
  it("preserves to, cc, and bcc when parsing a queue message", () => {
    const payload = { ...emailPayload, cc: ["cc@example.com"], bcc: ["bcc@example.com"] };
    expect(parsePayload({ ...payload })).toEqual(payload);
  });

  it("accepts older queue messages that did not carry cc or bcc", () => {
    expect(parsePayload(emailMessage)).toEqual(emailPayload);
  });

  it("fails closed: a typo'd EMAIL_DRY_RUN value keeps dry-run on instead of sending", async () => {
    const { env, send } = liveEmailEnv({ EMAIL_DRY_RUN: "True" });
    await deliverEmail(emailPayload, env);
    expect(send).not.toHaveBeenCalled();
  });

  it("passes distinct recipient classes to the Cloudflare binding", async () => {
    const recipients = { to: ["to@example.com"], cc: ["cc@example.com"], bcc: ["bcc@example.com"] };
    expect(await sendLive(recipients)).toMatchObject(recipients);
  });

  it("trims whitespace-padded EMAIL_FROM so live sends match assertLiveEmailSender", async () => {
    const message = await sendLive({}, { EMAIL_FROM: "  flow@mail.acme-ops.com \n" });
    expect(message).toMatchObject({ from: { email: "flow@mail.acme-ops.com" } });
  });

  it("sends multipart: plain-text markdown plus the branded HTML shell", async () => {
    const body = "Task: **Fix the form**\n\nDescription:\nSee https://example.com/spec.";
    const message = await sendLive({ body }, { EMAIL_BRAND_NAME: "Acme Corp" });
    // Plain-text part is the untouched markdown body.
    expect(message.text).toBe(body);
    // HTML part: branded shell + rendered markdown + autolinked bare URL.
    expect(message.html).toContain("Acme Corp");
    expect(message.html).toContain("via Flow");
    expect(message.html).toContain("<strong>Fix the form</strong>");
    expect(message.html).toContain('<a href="https://example.com/spec"');
  });

  it("falls back to EMAIL_FROM_NAME, then \"Flow\", when no brand is configured", async () => {
    const { html } = await sendLive({});
    expect(html).toContain('style="font-size:16px;font-weight:600;color:#111827">Flow<');
  });

  it("gives automation emails an unlinked footer and no Flow URLs", async () => {
    const { html } = await sendLive({});
    expect(html).toContain("Sent via Flow");
    expect(html).not.toContain("flow.example.com");
  });

  it("gives internal notification emails a linked footer", async () => {
    const { html } = await sendLive({
      body: "**Alice** assigned you to **X**.\n\n[Open the task](https://flow.example.com/t/tk_9)",
      ruleId: "notify:assigned_to_me",
    });
    expect(html).toContain('href="https://flow.example.com"');
    expect(html).toContain("Sent by Flow");
    expect(html).toContain('<a href="https://flow.example.com/t/tk_9"');
  });

  it("tells placeholder senders from real ones", () => {
    for (const bad of [
      "flow@mail.example.com",
      "ops@example.com",
      "flow@yourdomain.com",
      "ops@mail.yourdomain.com",
      "flow@your-domain.com",
      "flow@localhost",
      "flow@sub.localhost",
      "flow@mail.local",
      "flow@acme.test",
      "flow@acme.invalid",
      "owner@placeholder.flow",
      "flow@mail",
      "flow@<your-domain>",
    ]) {
      expect(isPlaceholderEmail(bad), bad).toBe(true);
    }
    expect(isPlaceholderEmail("flow@mail.acme-ops.com")).toBe(false);
  });

  it("does nothing in dry-run, and never throws even without a real EMAIL_FROM", async () => {
    muteConsole("log");
    const { env, send } = liveEmailEnv({ EMAIL_DRY_RUN: "true", EMAIL_FROM: undefined });
    await expect(deliverEmail(emailPayload, env)).resolves.toBeUndefined();
    // Unset means dry-run too.
    const unset = { ...env, EMAIL_DRY_RUN: undefined, EMAIL_FROM: "flow@mail.example.com" };
    await expect(deliverEmail(emailPayload, unset)).resolves.toBeUndefined();
    expect(send).not.toHaveBeenCalled();
    expect(() => assertLiveEmailSender({ EMAIL_DRY_RUN: "true" })).not.toThrow();
  });

  it.each([
    undefined,
    "",
    "   ",
    "flow@mail.example.com",
    "ops@example.com",
    "flow@yourdomain.com",
    "flow@localhost",
    "flow@acme.test",
    "flow@<your-domain>",
  ])("refuses a live send when EMAIL_FROM is unset or a placeholder: %j", async (EMAIL_FROM) => {
    const { env, send } = liveEmailEnv({ EMAIL_FROM });
    await expect(deliverEmail(emailPayload, env)).rejects.toBeInstanceOf(EmailConfigError);
    expect(send).not.toHaveBeenCalled();
  });
});

describe("markdownToHtml", () => {
  it("escapes HTML in user content before any transform", () => {
    const html = markdownToHtml('<script>alert("x")</script> & <img src=x onerror=y>');
    expect(html).not.toContain("<script>");
    expect(html).not.toContain("<img");
    expect(html).toContain("&lt;script&gt;");
    expect(html).toContain("&amp;");
  });

  it.each([
    [
      "markdown links, bold, italics, and inline code",
      "See [the spec](https://example.com/a) in **bold** or *em* with `code`.",
      ['<a href="https://example.com/a"', ">the spec</a>", "<strong>bold</strong>", "<em>em</em>", ">code</code>"],
    ],
    [
      "bare URLs as links without trailing punctuation",
      "Go to https://example.com/page. Then stop.",
      ['<a href="https://example.com/page"', ">https://example.com/page</a>."],
    ],
    [
      "bullet and numbered lists and headings",
      "# Title\n\n- one\n- two\n\n1. first\n2. second",
      ["<h1", "<ul", "<li>one</li>", "<ol", "<li>second</li>"],
    ],
    [
      "> quoted lines as a blockquote (comment notifications)",
      "> first line\n> second line",
      ["<blockquote", "first line<br />second line"],
    ],
  ])("renders %s", (_what, markdown, fragments) => {
    const html = markdownToHtml(markdown);
    for (const fragment of fragments) expect(html).toContain(fragment);
  });

  it("does not double-link URLs inside markdown links", () => {
    const html = markdownToHtml("[label](https://example.com/x)");
    expect(html.match(/<a /g)).toHaveLength(1);
  });
});

describe("renderEmailHtml", () => {
  it("wraps content in the 600px shell with header and footer", () => {
    const html = renderEmailHtml("Hello.", {
      audience: "external",
      appHostname: "flow.example.com",
      brandName: "Acme Corp",
    });
    expect(html).toContain("max-width:600px");
    expect(html).toContain("Acme Corp");
    expect(html).toContain("via Flow");
    expect(html).toContain("Sent via Acme Corp");
    expect(html).not.toContain("href");
    expect(html).not.toContain("<img");
  });
});

describe("Gleap screenshot side effects", () => {
  it("recognizes a bounded screenshot reconciliation message", () => {
    const job = {
      kind: "gleap-screenshot",
      taskId: "tk_71",
      ticketId: "ticket-71",
      projectId: "project-delta",
      screenshotUrl: null,
    };
    expect(parsePayload({ ...job })).toEqual(job);
  });
});

// ---------------------------------------------------------------------------
// Retry classification, backoff, and delivery-failure write-back
// (hardening-round-2). handleSideEffectBatch/handleDeadLetterBatch call
// workspace(env), whose stub carries a `recordDeliveryFailure` mock.
// ---------------------------------------------------------------------------

function queueEnv(vars: Record<string, unknown> = {}) {
  const recordDeliveryFailure = vi.fn().mockResolvedValue({ ok: true });
  const env = workspaceEnv(
    { recordDeliveryFailure },
    { EMAIL_DRY_RUN: "true", APP_HOSTNAME: "flow.example.com", ...vars }
  );
  return { env, recordDeliveryFailure };
}

describe("isRetryableWebhookStatus", () => {
  it.each([
    [408, true],
    [429, true],
    [500, true],
    [502, true],
    [503, true],
    [400, false],
    [401, false],
    [403, false],
    [404, false],
    [410, false],
    [422, false],
  ])("%i: retryable %s", (status, retryable) => {
    expect(isRetryableWebhookStatus(status)).toBe(retryable);
  });
});

describe("deliveryRetryDelay", () => {
  it("doubles from 30s and caps at 1 hour", () => {
    expect([1, 2, 3, 4, 10].map(deliveryRetryDelay)).toEqual([30, 60, 120, 240, 3_600]);
  });
});

describe("deliverWebhook classification", () => {
  const payload = { ...webhookMessage, secret: null };

  it.each([
    [410, false],
    [429, true],
    [500, true],
  ])("rejects a %i with retryable %s", async (status, retryable) => {
    stubFetch(status);
    await expect(deliverWebhook(payload)).rejects.toMatchObject({ retryable, status });
  });

  it("marks a network failure as retryable with no status", async () => {
    vi.stubGlobal("fetch", vi.fn().mockRejectedValue(new Error("network down")));
    const err = await deliverWebhook(payload).catch((e: unknown) => e);
    expect(err).toBeInstanceOf(WebhookDeliveryError);
    expect((err as WebhookDeliveryError).retryable).toBe(true);
    expect((err as WebhookDeliveryError).status).toBeUndefined();
  });
});

describe("handleSideEffectBatch: retry vs. permanent failure", () => {
  it("acks a permanent webhook failure and records it, without retrying", async () => {
    stubFetch(422);
    const { env, recordDeliveryFailure } = queueEnv();
    const msg = fakeMessage(webhookMessage, 3);

    await handleSideEffectBatch(fakeBatch([msg]), env);

    expect(msg.ack).toHaveBeenCalledOnce();
    expect(msg.retry).not.toHaveBeenCalled();
    expect(recordDeliveryFailure).toHaveBeenCalledWith(
      expect.objectContaining({ ruleId: "ar_1", taskId: "tk_1", kind: "webhook" })
    );
  });

  // The email fails because it is live with a valid sender but no SEND_EMAIL binding.
  it.each([
    ["a transient webhook failure", webhookMessage, 2],
    ["an email failure", emailMessage, 4],
  ])("retries %s with backoff, without recording", async (_what, body, attempts) => {
    stubFetch(503);
    const { env, recordDeliveryFailure } = queueEnv({
      EMAIL_DRY_RUN: "false",
      EMAIL_FROM: "flow@mail.acme-ops.com",
    });
    const msg = fakeMessage(body, attempts);

    await handleSideEffectBatch(fakeBatch([msg]), env);

    expect(msg.ack).not.toHaveBeenCalled();
    expect(msg.retry).toHaveBeenCalledWith({ delaySeconds: deliveryRetryDelay(attempts) });
    expect(recordDeliveryFailure).not.toHaveBeenCalled();
  });

  it("refuses and records a live email when EMAIL_FROM is a placeholder, acking without breaking later batch items", async () => {
    const errorSpy = muteConsole("error");
    stubFetch(200);
    const { env, recordDeliveryFailure } = queueEnv({
      EMAIL_DRY_RUN: "false",
      EMAIL_FROM: "flow@mail.example.com",
    });
    const badEmail = fakeMessage({ ...emailMessage, ruleId: "ar_bad", taskId: "tk_bad" });
    const okWebhook = fakeMessage(webhookMessage);

    await handleSideEffectBatch(fakeBatch([badEmail, okWebhook]), env);

    expect(badEmail.ack).toHaveBeenCalledOnce();
    expect(badEmail.retry).not.toHaveBeenCalled();
    expect(okWebhook.ack).toHaveBeenCalledOnce();
    expect(errorSpy).toHaveBeenCalledWith(
      expect.stringContaining("side-effects: email failed"),
      expect.stringContaining("placeholder domain")
    );
    expect(recordDeliveryFailure).toHaveBeenCalledWith(
      expect.objectContaining({ ruleId: "ar_bad", taskId: "tk_bad", kind: "email" })
    );
  });
});

describe("handleDeadLetterBatch", () => {
  it("logs, records the failure, and always acks", async () => {
    const { env, recordDeliveryFailure } = queueEnv();
    const errorSpy = muteConsole("error");
    const msg = fakeMessage(webhookMessage, 5);

    await handleDeadLetterBatch(fakeBatch([msg], "flow-dlq"), env);

    expect(msg.ack).toHaveBeenCalledOnce();
    expect(recordDeliveryFailure).toHaveBeenCalledWith(
      expect.objectContaining({ ruleId: "ar_1", taskId: "tk_1", kind: "webhook" })
    );
    expect(errorSpy).toHaveBeenCalledWith(expect.stringContaining("flow.dlq"));
  });

  it("still acks and logs an unparseable message, without recording", async () => {
    const { env, recordDeliveryFailure } = queueEnv();
    muteConsole("error");
    const msg = fakeMessage({ garbage: true }, 5);

    await handleDeadLetterBatch(fakeBatch([msg], "flow-dlq"), env);

    expect(msg.ack).toHaveBeenCalledOnce();
    expect(recordDeliveryFailure).not.toHaveBeenCalled();
  });

  it("never throws even if the write-back RPC rejects", async () => {
    const { env, recordDeliveryFailure } = queueEnv();
    recordDeliveryFailure.mockRejectedValue(new Error("DO unreachable"));
    muteConsole("error");
    const msg = fakeMessage(emailMessage, 5);

    await expect(handleDeadLetterBatch(fakeBatch([msg], "flow-dlq"), env)).resolves.toBeUndefined();
    expect(msg.ack).toHaveBeenCalledOnce();
  });
});
