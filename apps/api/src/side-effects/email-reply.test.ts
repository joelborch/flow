import { afterEach, describe, expect, it, vi } from "vitest";
import type { SideEffectPayload } from "@flow/core/automation";
import { fakeBatch, fakeMessage, liveEmailEnv, muteConsole, workspaceEnv } from "../routes/testkit.js";
import { DEFAULT_EMAIL_FROM } from "./email-config.js";
import { deliverEmailReply } from "./email-delivery.js";
import { handleDeadLetterBatch, handleSideEffectBatch, parsePayload } from "./index.js";

// ---------------------------------------------------------------------------
// Emailed comments ("email-reply" queue messages): parsing, the send itself
// (sender, Reply-To back onto the intake, threading headers and their
// fallback), and the "sent"/"failed" report back to the card, which must never
// turn into a retry that would email the requester twice.
// ---------------------------------------------------------------------------

type Reply = Extract<SideEffectPayload, { kind: "email-reply" }>;

function reply(over: Partial<Reply> = {}): Reply {
  return {
    kind: "email-reply",
    to: "pat@clinic.example",
    alias: "support",
    subject: "Re: Printer jammed",
    body: "Done, here it is: https://example.com/page",
    inReplyTo: "second@clinic.example",
    references: ["first@clinic.example", "second@clinic.example"],
    taskId: "tk_1",
    commentId: "cm_1",
    ...over,
  };
}

const INTAKE_DOMAIN = { EMAIL_INTAKE_DOMAIN: "help.example.com" };

/** Deliver one reply with mail live, and return the binding's `send`. */
async function deliver(over: Partial<Reply> = {}, vars: Record<string, unknown> = {}) {
  const { env, send } = liveEmailEnv({ ...INTAKE_DOMAIN, ...vars });
  await deliverEmailReply(reply(over), env);
  return send;
}

/** Run one queued reply through a consumer whose workspace carries markEmailReply. */
async function consume(
  handler: typeof handleSideEffectBatch,
  { attempts = 1, vars = {}, markEmailReply = vi.fn().mockResolvedValue({ ok: true }) } = {}
) {
  const { env, send } = liveEmailEnv({ ...INTAKE_DOMAIN, ...vars });
  const stub = { markEmailReply, recordDeliveryFailure: vi.fn().mockResolvedValue({ ok: true }) };
  const msg = fakeMessage(reply(), attempts);
  await handler(fakeBatch([msg]), workspaceEnv(stub, { ...env }));
  return { msg, send, markEmailReply };
}

afterEach(() => {
  vi.restoreAllMocks();
});

describe("parsePayload: email-reply", () => {
  it("round-trips a queued reply", () => {
    expect(parsePayload(JSON.parse(JSON.stringify(reply())))).toEqual(reply());
  });

  it.each(["to", "alias", "commentId", "taskId"])("drops a message missing its %s", (missing) => {
    const { [missing]: _, ...body } = reply() as Record<string, unknown>;
    expect(parsePayload(body)).toBeNull();
  });
});

describe("deliverEmailReply", () => {
  it("sends the comment as the body, from the configured sender, with Reply-To on the intake and the thread's headers", async () => {
    const send = await deliver();
    expect(send).toHaveBeenCalledTimes(1);
    const message = send.mock.calls[0]![0];
    expect(message).toMatchObject({
      from: { email: "flow@mail.acme-ops.com", name: DEFAULT_EMAIL_FROM.name },
      to: "pat@clinic.example",
      replyTo: "support@help.example.com",
      subject: "Re: Printer jammed",
      text: "Done, here it is: https://example.com/page",
      headers: {
        "In-Reply-To": "<second@clinic.example>",
        References: "<first@clinic.example> <second@clinic.example>",
      },
    });
    expect(message.html).toContain("https://example.com/page");
    // External shell: nothing links back into Flow.
    expect(message.html).not.toContain("flow.example.com");
  });

  it("uses EMAIL_REQUESTER_FROM_NAME when configured while keeping EMAIL_FROM", async () => {
    const send = await deliver({}, { EMAIL_FROM_NAME: "Flow", EMAIL_REQUESTER_FROM_NAME: "Acme Support" });
    expect(send.mock.calls[0]![0]).toMatchObject({
      from: { email: "flow@mail.acme-ops.com", name: "Acme Support" },
    });
  });

  it("resends without the threading headers when the binding refuses them", async () => {
    const send = vi
      .fn()
      .mockRejectedValueOnce(Object.assign(new Error("bad header"), { code: "E_HEADER_NOT_ALLOWED" }))
      .mockResolvedValue(undefined);
    const warn = muteConsole("warn");
    await deliver({}, { SEND_EMAIL: { send } });
    expect(send).toHaveBeenCalledTimes(2);
    expect(send.mock.calls[1]![0]).not.toHaveProperty("headers");
    expect(warn).toHaveBeenCalled();
  });

  it("sends without headers when the ticket had no real Message-ID", async () => {
    const send = await deliver({ inReplyTo: null, references: [] });
    expect(send.mock.calls[0]![0]).not.toHaveProperty("headers");
  });

  it("throws rather than send a reply with nowhere to come back to", async () => {
    const { env, send } = liveEmailEnv();
    await expect(deliverEmailReply(reply(), env)).rejects.toThrow(/EMAIL_INTAKE_DOMAIN/);
    expect(send).not.toHaveBeenCalled();
  });

  it("only logs in dry run", async () => {
    const log = muteConsole("log");
    const send = await deliver({}, { EMAIL_DRY_RUN: "true" });
    expect(send).not.toHaveBeenCalled();
    expect(log.mock.calls[0]?.[0]).toContain("would send email reply");
  });
});

describe("handleSideEffectBatch: email-reply", () => {
  it("marks the comment sent once the mail service took it", async () => {
    const { msg, send, markEmailReply } = await consume(handleSideEffectBatch);
    expect(send).toHaveBeenCalledTimes(1);
    expect(markEmailReply).toHaveBeenCalledWith("cm_1", "sent");
    expect(msg.ack).toHaveBeenCalled();
    expect(msg.retry).not.toHaveBeenCalled();
  });

  it("acks even when the sent report fails, so the requester is never emailed twice", async () => {
    const error = muteConsole("error");
    const { msg, send } = await consume(handleSideEffectBatch, {
      markEmailReply: vi.fn().mockRejectedValue(new Error("DO unavailable")),
    });
    expect(send).toHaveBeenCalledTimes(1);
    expect(msg.ack).toHaveBeenCalled();
    expect(msg.retry).not.toHaveBeenCalled();
    expect(error).toHaveBeenCalled();
  });

  it("retries a failed send without reporting anything yet", async () => {
    muteConsole("error");
    const { msg, markEmailReply } = await consume(handleSideEffectBatch, {
      attempts: 2,
      vars: { SEND_EMAIL: { send: vi.fn().mockRejectedValue(new Error("E_RATE_LIMIT")) } },
    });
    expect(msg.retry).toHaveBeenCalledWith({ delaySeconds: 60 });
    expect(msg.ack).not.toHaveBeenCalled();
    expect(markEmailReply).not.toHaveBeenCalled();
  });

  it("refuses a live email-reply with a placeholder EMAIL_FROM, logs, marks failed, and acks", async () => {
    const error = muteConsole("error");
    const { msg, send, markEmailReply } = await consume(handleSideEffectBatch, {
      vars: { EMAIL_FROM: "flow@mail.example.com" },
    });
    expect(send).not.toHaveBeenCalled();
    expect(error).toHaveBeenCalledWith(
      expect.stringContaining("side-effects: email-reply failed"),
      expect.stringContaining("placeholder domain")
    );
    expect(markEmailReply).toHaveBeenCalledWith("cm_1", "failed");
    expect(msg.ack).toHaveBeenCalledOnce();
    expect(msg.retry).not.toHaveBeenCalled();
  });
});

describe("handleDeadLetterBatch: email-reply", () => {
  it("marks the comment failed once retries are exhausted", async () => {
    muteConsole("error");
    const { msg, markEmailReply } = await consume(handleDeadLetterBatch, { attempts: 6 });
    expect(markEmailReply).toHaveBeenCalledWith("cm_1", "failed");
    expect(msg.ack).toHaveBeenCalled();
  });
});
