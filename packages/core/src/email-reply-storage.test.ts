import { describe, expect, it } from "vitest";
import { type Actor, CreateCommentInput } from "@flow/shared";
import type { IngestEmailInput } from "./email-intake.js";
import { OWNER, actorOf, deltasOf, fakeSocket, mailbox, seedWorkspace } from "./testkit.js";

// ---------------------------------------------------------------------------
// Email replies against the real Workspace class: a person in the app (or an
// allowed api key) emails a comment back to the requester of an emailed
// ticket, verified or not. Covers what the comment records and what gets
// queued (recipient, Reply-To alias, the "Re:" subject, the thread's
// Message-IDs), TaskDetail.emailReplyTo, every refusal (a key nobody allowed,
// MCP, replies off, a task that never came in by email, a removed alias), the
// key permission itself, and markEmailReply's one-way status moves.
// ---------------------------------------------------------------------------

/** What the Worker's email() handler passes. */
const MAIL = actorOf(OWNER, "webhook");
/** A person signed in to the web app. */
const PERSON = actorOf(OWNER, "ui");
const viaKey = (apiKeyId: string, via: "api" | "mcp" = "api") => actorOf(OWNER, via, { apiKeyId });

const MEMBER = "us_member";
const PAT = "pat@clinic.example";

function seeded(env: { EMAIL_INTAKE_REPLY?: string } = { EMAIL_INTAKE_REPLY: "true" }) {
  const h = seedWorkspace({ env, users: { [MEMBER]: "member" } });
  const { ws } = h;
  const support = h.list(h.space("Ops").id, "Support");
  ws.setEmailIntake(support.id, { alias: "support", allowedSenders: ["@clinic.example"] }, OWNER);

  const mail = mailbox();
  /** A ticket opened by `mail(over)`; returns its task id. */
  const ticket = (over: Partial<IngestEmailInput> = {}): string => {
    const result = ws.ingestEmail(mail(over), MAIL);
    if (result.status !== "created") throw new Error(`expected a new ticket, got ${result.status}`);
    return result.taskId;
  };
  const comment = (input: CreateCommentInput, by: Actor = PERSON) =>
    ws.createComment(CreateCommentInput.parse(input), by);
  /** A comment emailed to the ticket's requester. */
  const reply = (taskId: string, by?: Actor, body = "Done") => comment({ taskId, body, emailToRequester: true }, by);
  const replies = () => h.queued("email-reply");

  let keys = 0;
  /** A key acting as the owner; `allowed` turns on canEmailRequesters the way the app does. */
  const key = (allowed: boolean) => {
    const created = ws.createApiKey({ name: "cli", userId: OWNER, tokenHash: `hash_${++keys}` }, OWNER);
    if (allowed) ws.setApiKeyEmailRequesters(created.id, true, PERSON);
    return created;
  };
  /** Whether the key may email requesters, as the settings page lists it. */
  const listedAsAllowed = (keyId: string) => ws.listApiKeys().find((k) => k.id === keyId)?.canEmailRequesters;

  return { ...h, support, mail, ticket, comment, reply, replies, key, listedAsAllowed };
}

describe("createComment with emailToRequester", () => {
  it("records the recipient on the comment and queues the reply in the requester's thread", () => {
    const { ws, ticket, mail, reply, replies, auditActions } = seeded();
    const taskId = ticket({
      messageId: "first@clinic.example",
      task: { title: "Re: Printer jammed", description: "Help" },
    });
    // A follow-up in the same thread, so the reply answers the newest message.
    ws.ingestEmail(mail({ messageId: "second@clinic.example", referenceIds: ["first@clinic.example"] }), MAIL);

    const body = "Done, here it is: https://example.com/page";
    const created = reply(taskId, PERSON, body);
    expect(created).toMatchObject({ emailTo: PAT, emailStatus: "sending", via: "ui" });
    expect(ws.getTaskDetail(taskId).comments.find((c) => c.id === created.id)).toMatchObject({
      emailTo: PAT,
      emailStatus: "sending",
    });

    expect(replies()).toEqual([
      {
        kind: "email-reply",
        to: PAT,
        alias: "support",
        subject: "Re: Printer jammed",
        body,
        inReplyTo: "second@clinic.example",
        references: ["first@clinic.example", "second@clinic.example"],
        taskId,
        commentId: created.id,
      },
    ]);
    expect(auditActions()).toContain("comment.email_reply");
  });

  it("leaves an ordinary comment internal: nothing recorded, nothing queued", () => {
    const { ticket, replies, comment } = seeded();
    const input = { taskId: ticket(), body: "Internal note" };
    for (const flag of [{}, { emailToRequester: false }]) {
      expect(comment({ ...input, ...flag })).toMatchObject({ emailTo: null, emailStatus: null });
    }
    expect(replies()).toEqual([]);
  });

  it("threads onto nothing when the ticket had no real Message-ID", () => {
    const { ticket, reply, replies } = seeded();
    reply(ticket({ messageId: "sha256:abc123" }));
    expect(replies()[0]).toMatchObject({ inReplyTo: null, references: [] });
  });

  it("is sent with an api key an owner allowed, but never through MCP or a revoked key", () => {
    const { ws, ticket, reply, replies, key } = seeded();
    const taskId = ticket();
    const allowed = key(true);

    const sent = reply(taskId, viaKey(allowed.id));
    expect(sent).toMatchObject({ emailTo: PAT, emailStatus: "sending", via: "api" });
    expect(replies()).toHaveLength(1);

    expect(() => reply(taskId, viaKey(allowed.id, "mcp"))).toThrow(/allowed to email requesters/);
    ws.revokeApiKey(allowed.id, OWNER);
    expect(() => reply(taskId, viaKey(allowed.id))).toThrow(/allowed to email requesters/);
    expect(replies()).toHaveLength(1);
  });

  it("is refused for an api key and for MCP, before anything is written", () => {
    const { ticket, reply, replies, count } = seeded();
    const taskId = ticket();
    for (const via of ["api", "mcp"] as const) {
      expect(() => reply(taskId, viaKey("ak_1", via))).toThrow(/allowed to email requesters/);
    }
    expect(count("comments")).toBe(0);
    expect(replies()).toEqual([]);
  });

  it("is refused while replies are turned off", () => {
    const { ticket, reply, count } = seeded({});
    const taskId = ticket();
    expect(() => reply(taskId)).toThrow(/turned off/);
    expect(count("comments")).toBe(0);
  });

  it("answers an unverified sender too, at the address the ticket came from", () => {
    const { ticket, reply, replies } = seeded();
    const created = reply(ticket({ authenticated: false, sender: "dana@clinic.example" }));
    expect(created).toMatchObject({ emailTo: "dana@clinic.example", emailStatus: "sending" });
    expect(replies()).toEqual([expect.objectContaining({ to: "dana@clinic.example", commentId: created.id })]);
  });

  it("is refused for a task that never came in by email, and after its intake alias is removed", () => {
    const { ws, ticket, support, task, reply, count } = seeded();
    const typed = task(support.id, "Typed in", {}, PERSON);
    expect(() => reply(typed.id)).toThrow(/no email sender to reply to/);

    const orphaned = ticket();
    ws.setEmailIntake(support.id, null, OWNER);
    expect(() => reply(orphaned)).toThrow(/no email sender to reply to/);
    expect(count("comments")).toBe(0);
  });
});

describe("TaskDetail.emailReplyTo", () => {
  it("names the requester, verified or not, and is null for a task that can't be answered", () => {
    const { ws, ticket, support, task } = seeded();
    const verified = ticket({ task: { title: "Fwd: Hours", description: "x" } });
    const unverified = ticket({ authenticated: false, task: { title: "Hours", description: "x" } });
    for (const taskId of [verified, unverified]) {
      expect(ws.getTaskDetail(taskId)).toMatchObject({ emailReplyTo: PAT, emailReplySubject: "Re: Hours" });
    }
    const typed = task(support.id, "Typed in", {}, PERSON);
    expect(ws.getTaskDetail(typed.id)).toMatchObject({ emailReplyTo: null, emailReplySubject: null });
  });

  it("is null while replies are turned off", () => {
    const { ws, ticket } = seeded({ EMAIL_INTAKE_REPLY: "false" });
    expect(ws.getTaskDetail(ticket()).emailReplyTo).toBeNull();
  });
});

describe("markEmailReply", () => {
  it("moves a sending comment to sent once, broadcasting the update", () => {
    const { ws, ctx, ticket, reply, auditActions } = seeded();
    const taskId = ticket();
    const { id } = reply(taskId);
    const socket = fakeSocket(OWNER);
    ctx.acceptWebSocket(socket.ws);

    expect(ws.markEmailReply(id, "sent")).toEqual({ ok: true });
    expect(ws.getTaskDetail(taskId).comments[0]).toMatchObject({ emailStatus: "sent" });
    expect(deltasOf(socket)).toEqual([
      expect.objectContaining({
        entity: "comment",
        op: "update",
        id,
        data: expect.objectContaining({ taskId, emailStatus: "sent", emailTo: PAT }),
      }),
    ]);
    expect(auditActions()).toContain("comment.email_status");

    // Settled: a late "failed" or a repeat can't move it again.
    expect(ws.markEmailReply(id, "failed")).toEqual({ ok: false });
    expect(ws.markEmailReply(id, "sent")).toEqual({ ok: false });
    expect(ws.getTaskDetail(taskId).comments[0]?.emailStatus).toBe("sent");
  });

  it("records a failure, and ignores internal and unknown comments", () => {
    const { ws, ticket, comment, reply } = seeded();
    const taskId = ticket();
    const emailed = reply(taskId);
    const internal = comment({ taskId, body: "Note" });

    expect(ws.markEmailReply(emailed.id, "failed")).toEqual({ ok: true });
    expect(ws.markEmailReply(internal.id, "sent")).toEqual({ ok: false });
    expect(ws.markEmailReply("cm_missing", "sent")).toEqual({ ok: false });
    const byId = new Map(ws.getTaskDetail(taskId).comments.map((c) => [c.id, c]));
    expect(byId.get(emailed.id)?.emailStatus).toBe("failed");
    expect(byId.get(internal.id)).toMatchObject({ emailTo: null, emailStatus: null });
  });
});

describe("setApiKeyEmailRequesters", () => {
  it("lets an owner allow and stop a key, and lists the setting", () => {
    const { ws, key, listedAsAllowed, auditActions } = seeded();
    const { id, canEmailRequesters } = key(false);
    expect(canEmailRequesters).toBe(false);

    for (const allowed of [true, false]) {
      expect(ws.setApiKeyEmailRequesters(id, allowed, PERSON).canEmailRequesters).toBe(allowed);
      expect(listedAsAllowed(id)).toBe(allowed);
    }
    expect(auditActions().filter((a) => a === "api_key.email_requesters")).toHaveLength(2);
  });

  it("works from an owner's api key, but never over MCP", () => {
    const { ws, key, listedAsAllowed } = seeded();
    const { id } = key(false);
    expect(ws.setApiKeyEmailRequesters(id, true, viaKey(id)).canEmailRequesters).toBe(true);
    expect(() => ws.setApiKeyEmailRequesters(id, false, viaKey(id, "mcp"))).toThrow(/over MCP/);
    expect(listedAsAllowed(id)).toBe(true);
  });

  it("can't be granted by a member, or to a revoked or unknown key", () => {
    const { ws, key, listedAsAllowed } = seeded();
    const { id } = key(false);

    expect(() => ws.setApiKeyEmailRequesters(id, true, actorOf(MEMBER, "ui"))).toThrow(/owner or admin/);
    expect(() => ws.setApiKeyEmailRequesters("ak_missing", true, PERSON)).toThrow(/not found/);
    ws.revokeApiKey(id, OWNER);
    expect(() => ws.setApiKeyEmailRequesters(id, true, PERSON)).toThrow(/revoked/);
    expect(listedAsAllowed(id)).toBe(false);
  });
});
