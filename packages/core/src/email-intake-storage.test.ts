import { describe, expect, it } from "vitest";
import type { Actor, List } from "@flow/shared";
import {
  EMAIL_INTAKE_HOURLY_LIMIT,
  EMAIL_INTAKE_LIST_HOURLY_LIMIT,
  type EmailIngestAttachment,
  type IngestEmailInput,
} from "./email-intake.js";
import { OWNER, actorOf, deltasOf, fakeSocket, mailbox, seedWorkspace } from "./testkit.js";

// ---------------------------------------------------------------------------
// Email intake against the real Workspace class: owner/admin configuration,
// the read-only pre-check, and ingestEmail's one-turn routing — a new ticket,
// a threaded reply that lands as a comment without touching status, dedupe and
// threading keyed by list rather than alias, unverified senders, every refusal
// (unknown or archived alias, disallowed sender, duplicate, both rate limits),
// the permanent errors the Worker rejects instead of retrying — plus
// deleteList releasing a list's alias.
// ---------------------------------------------------------------------------

const ADMIN = "us_admin";
const MEMBER = "us_member";
/** What the Worker's email() handler passes: a real user, via the webhook path. */
const MAIL = actorOf(OWNER, "webhook");
/** An inbound actor without access to private spaces it isn't a member of. */
const MEMBER_MAIL = actorOf(MEMBER, "webhook");

const CLINIC = ["@clinic.example"];

const attachment = (id: string): EmailIngestAttachment => ({
  id,
  r2Key: `attachments/${id}/photo.png`,
  filename: "photo.png",
  size: 10,
  mimeType: "image/png",
});

/** Two lists with intakes "support" and "billing", a third list with none. */
function seeded() {
  const h = seedWorkspace({ users: { [ADMIN]: "admin", [MEMBER]: "member" } });
  const { ws, count } = h;
  const space = h.space("Ops");
  const support = h.list(space.id, "Support");
  const billing = h.list(space.id, "Billing");
  const plain = h.list(space.id, "Plain");
  const setIntake = (list: List, alias: string, by = OWNER) =>
    ws.setEmailIntake(list.id, { alias, allowedSenders: CLINIC }, by);
  setIntake(support, "support");
  setIntake(billing, "billing");

  const mail = mailbox();
  const ingest = (over: Partial<IngestEmailInput> = {}, by: Actor = MAIL) => ws.ingestEmail(mail(over), by);
  /** Ingests a message that must open a new ticket. */
  const open = (over: Partial<IngestEmailInput> = {}) => {
    const result = ingest(over);
    if (result.status !== "created") throw new Error(`expected created, got ${result.status}`);
    return result;
  };
  /** The pre-check for a new message from pat@clinic.example to "support", with overrides. */
  const check = (over: Partial<Parameters<typeof ws.checkEmailIntake>[0]> = {}) =>
    ws.checkEmailIntake({ alias: "support", sender: "pat@clinic.example", messageId: "a@b", ...over });
  const aliases = () => ws.listEmailIntakes().map((i) => i.alias);
  const intakeOf = (list: List) => ws.listEmailIntakes().find((i) => i.listId === list.id);
  /** Row counts of everything an ingest may write, so a refusal can prove it wrote nothing. */
  const written = () => ({
    tasks: count("tasks"),
    comments: count("comments"),
    attachments: count("attachments"),
    emailMessages: count("email_messages"),
    changes: count("changes"),
    audit: count("audit"),
  });
  const tagsOf = (taskId: string) => ws.getTaskDetail(taskId).task.tags;

  return {
    ...h, space, support, billing, plain, setIntake,
    mail, ingest, open, check, aliases, intakeOf, written, tagsOf,
  };
}

describe("setEmailIntake", () => {
  it("creates an intake, normalizing the alias and de-duplicating senders", () => {
    const { ws, plain, intakeOf, auditActions } = seeded();
    const intake = ws.setEmailIntake(
      plain.id,
      { alias: "  Front-Desk ", allowedSenders: ["Pat@Clinic.example", "pat@clinic.example", "@Clinic.example"] },
      ADMIN
    );
    expect(intake).toMatchObject({
      listId: plain.id,
      alias: "front-desk",
      allowedSenders: ["pat@clinic.example", "@clinic.example"],
    });
    expect(intakeOf(plain)).toEqual(intake);
    expect(auditActions()).toContain("list.email_intake.set");
  });

  it("lists every intake ordered by alias", () => {
    expect(seeded().aliases()).toEqual(["billing", "support"]);
  });

  it("replaces in place: same createdAt, new alias, and the old alias stops resolving", () => {
    const { ws, support, intakeOf, check } = seeded();
    const before = intakeOf(support);
    const after = ws.setEmailIntake(support.id, { alias: "help", allowedSenders: ["sam@clinic.example"] }, OWNER);
    expect(after).toMatchObject({ alias: "help", allowedSenders: ["sam@clinic.example"] });
    expect(after?.createdAt).toBe(before?.createdAt);
    expect(ws.listEmailIntakes().filter((i) => i.listId === support.id)).toHaveLength(1);
    expect(check({ sender: "sam@clinic.example" })).toEqual({ status: "unknown_alias" });
  });

  it("null removes the intake, and removing a missing one is a quiet no-op", () => {
    const { ws, support, plain, aliases, auditActions } = seeded();
    expect(ws.setEmailIntake(support.id, null, OWNER)).toBeNull();
    expect(aliases()).toEqual(["billing"]);
    expect(auditActions()).toContain("list.email_intake.remove");

    const audits = auditActions().length;
    expect(ws.setEmailIntake(plain.id, null, OWNER)).toBeNull();
    expect(auditActions()).toHaveLength(audits);
  });

  it("is refused for a member, even though the route also gates it", () => {
    const { ws, plain, setIntake } = seeded();
    expect(() => setIntake(plain, "front", MEMBER)).toThrow(/requires the owner or admin role/);
    expect(() => ws.setEmailIntake(plain.id, null, MEMBER)).toThrow(/owner or admin/);
    expect(ws.listEmailIntakes()).toHaveLength(2);
  });

  it("refuses an alias another list holds, naming that list (a 422, not a 404)", () => {
    const { plain, support, setIntake, intakeOf } = seeded();
    const claim = () => setIntake(plain, "Support");
    expect(claim).toThrow(`list ${support.id} ("Support")`);
    expect(claim).not.toThrow(/not found/i);
    expect(intakeOf(plain)).toBeUndefined();
  });

  it("throws the list not-found error for an unknown list", () => {
    const { plain, setIntake } = seeded();
    expect(() => setIntake({ ...plain, id: "ls_missing" }, "x")).toThrow(/List ls_missing not found/);
  });

  it("re-validates input the route would have rejected", () => {
    const { ws, plain, setIntake } = seeded();
    expect(() => setIntake(plain, "-bad-")).toThrow(/Alias must be/);
    expect(() => ws.setEmailIntake(plain.id, { alias: "ok", allowedSenders: [] }, OWNER)).toThrow(
      /at least one allowed sender/
    );
  });
});

describe("checkEmailIntake", () => {
  it("ok carries the intake's list, matching case- and bracket-insensitively", () => {
    const { check, support } = seeded();
    expect(check({ alias: "SUPPORT", sender: "Pat@Clinic.example", messageId: "<a@b>" })).toEqual({
      status: "ok",
      listId: support.id,
    });
  });

  it("unknown_alias for an alias no list has", () => {
    expect(seeded().check({ alias: "nobody" })).toEqual({ status: "unknown_alias" });
  });

  it("unknown_alias when the intake's list is archived", () => {
    const { ws, support, check } = seeded();
    ws.updateList({ listId: support.id, archived: true }, OWNER);
    expect(check()).toEqual({ status: "unknown_alias" });
  });

  it("sender_not_allowed outside the allowlist", () => {
    expect(seeded().check({ sender: "pat@gmail.com" })).toEqual({ status: "sender_not_allowed" });
  });

  it("duplicate names the task an already-ingested message produced", () => {
    const { open, check } = seeded();
    const { taskId } = open({ messageId: "dup@clinic.example" });
    expect(check({ messageId: "<dup@clinic.example>" })).toEqual({ status: "duplicate", taskId });
  });

  it("rate_limited once the sender has filed the hourly limit", () => {
    const { ingest, check } = seeded();
    for (let i = 0; i < EMAIL_INTAKE_HOURLY_LIMIT; i++) ingest();
    expect(check()).toEqual({ status: "rate_limited" });
  });

  it("duplicate is per list: the same Message-ID is new to another intake", () => {
    const { ingest, check, billing } = seeded();
    ingest({ messageId: "both@clinic.example" });
    expect(check({ alias: "billing", messageId: "both@clinic.example" })).toEqual({
      status: "ok",
      listId: billing.id,
    });
  });

  it("rate_limited once the list has received its hourly limit from any mix of senders", () => {
    const { ingest, check, billing } = seeded();
    for (let i = 0; i < EMAIL_INTAKE_LIST_HOURLY_LIMIT; i++) ingest({ sender: `s${i}@clinic.example` });
    expect(check({ sender: "fresh@clinic.example" })).toEqual({ status: "rate_limited" });
    expect(check({ alias: "billing", sender: "fresh@clinic.example" })).toEqual({ status: "ok", listId: billing.id });
  });

  it("writes nothing", () => {
    const { check, written } = seeded();
    const before = written();
    check();
    expect(written()).toEqual(before);
  });
});

describe("ingestEmail", () => {
  it("opens an unassigned, open-status task tagged 'email' in the intake's list, with attachments", () => {
    const { ws, ctx, rows, support, open, auditActions } = seeded();
    const socket = fakeSocket(OWNER);
    ctx.acceptWebSocket(socket.ws);
    const task = { title: "Printer jammed", description: "From: pat@clinic.example\n\nHelp" };
    const { taskId, listId } = open({
      messageId: "<first@clinic.example>",
      task,
      attachments: [attachment("at_email_1")],
    });
    expect(listId).toBe(support.id);
    expect(ws.getTaskDetail(taskId).task).toMatchObject({
      ...task,
      listId: support.id,
      statusId: support.statuses.find((s) => s.type === "open")!.id,
      tags: ["email"],
      assigneeId: null,
      closedAt: null,
    });
    expect(ws.listAttachments(taskId)).toEqual([expect.objectContaining(attachment("at_email_1"))]);

    expect(rows("SELECT * FROM email_messages")).toEqual([
      expect.objectContaining({
        message_id: "first@clinic.example",
        list_id: support.id,
        alias: "support",
        task_id: taskId,
        comment_id: null,
        sender: "pat@clinic.example",
      }),
    ]);
    expect(auditActions()).toEqual(expect.arrayContaining(["task.create", "attachment.create", "email.ingest"]));
    // An ordinary turn: the task and attachment deltas reached the socket.
    expect(deltasOf(socket).map((d) => `${d.entity}:${d.op}`)).toEqual(
      expect.arrayContaining(["task:create", "attachment:create"])
    );
  });

  it("a redelivered Message-ID is a duplicate: no second task, comment or attachment", () => {
    const { mail, open, ingest, written } = seeded();
    const message = mail({ attachments: [attachment("at_dup")] });
    const { taskId } = open(message);
    const before = written();
    expect(before).toMatchObject({ tasks: 1, comments: 0, attachments: 1, emailMessages: 1 });

    // Same id, fresh attachment ids (a Worker retry re-mints them) and brackets.
    const again = ingest({
      ...message,
      messageId: `<${message.messageId}>`,
      attachments: [attachment("at_dup_2")],
    });
    expect(again).toEqual({ status: "duplicate", taskId });
    expect(written()).toEqual(before);
  });

  it("threads a reply into a comment on the earlier ticket without reopening it", () => {
    const { ws, rows, open, ingest } = seeded();
    const { taskId, listId } = open({ messageId: "orig@clinic.example" });
    ws.updateTask({ taskId, status: "Done" }, OWNER);
    const { statusId, closedAt } = ws.getTaskDetail(taskId).task;
    expect(closedAt).not.toBeNull();

    const reply = ingest({
      messageId: "reply@clinic.example",
      // In-Reply-To/References order: an unknown id first, then the original.
      referenceIds: ["someone-else@gmail.com", "<orig@clinic.example>"],
      commentBody: "Still broken",
      attachments: [attachment("at_reply")],
    });
    expect(reply).toMatchObject({ status: "commented", taskId, listId });
    if (reply.status !== "commented") throw new Error("unreachable");

    expect(ws.getTaskDetail(taskId).task).toMatchObject({ statusId, closedAt });
    expect(ws.listComments(taskId)).toEqual([
      expect.objectContaining({ id: reply.commentId, body: "Still broken", authorId: OWNER }),
    ]);
    expect(ws.listAttachments(taskId).map((a) => a.id)).toEqual(["at_reply"]);
    expect(rows("SELECT comment_id FROM email_messages WHERE message_id = 'reply@clinic.example'")).toEqual([
      { comment_id: reply.commentId },
    ]);
    // The reply itself can be replied to: threading follows the reply's own id too.
    expect(ingest({ referenceIds: ["reply@clinic.example"] })).toMatchObject({ status: "commented", taskId });
  });

  it("never threads across aliases: a reply sent to another intake opens a ticket there", () => {
    const { ws, billing, open } = seeded();
    const first = open({ messageId: "orig@clinic.example" });
    const crossed = open({ alias: "billing", referenceIds: ["orig@clinic.example"] });
    expect(crossed.listId).toBe(billing.id);
    expect(crossed.taskId).not.toBe(first.taskId);
    expect(ws.listComments(first.taskId)).toEqual([]);
  });

  it("falls back to a new ticket when the referenced task was deleted", () => {
    const { ws, support, open } = seeded();
    const first = open({ messageId: "orig@clinic.example" });
    ws.deleteTask(first.taskId, OWNER);

    const reply = open({ referenceIds: ["orig@clinic.example"] });
    expect(reply.listId).toBe(support.id);
    expect(reply.taskId).not.toBe(first.taskId);
  });

  it("rate-limits a sender's 21st message within the hour, and only that sender", () => {
    const { db, open, ingest, written } = seeded();
    for (let i = 0; i < EMAIL_INTAKE_HOURLY_LIMIT; i++) open();
    const before = written();
    expect(ingest()).toEqual({ status: "rate_limited" });
    expect(written()).toEqual(before);
    // Another sender on the same domain has their own budget.
    open({ sender: "sam@clinic.example" });

    // Once the earlier messages age out of the window, pat may write again.
    db.prepare("UPDATE email_messages SET received_at = received_at - 3600001").run();
    open();
  });

  it("refuses an unknown alias, an archived list and a disallowed sender, writing nothing", () => {
    const { ws, billing, ingest, written } = seeded();
    ws.updateList({ listId: billing.id, archived: true }, OWNER);
    const before = written();

    expect(ingest({ alias: "nobody" })).toEqual({ status: "unknown_alias" });
    expect(ingest({ alias: "billing" })).toEqual({ status: "unknown_alias" });
    expect(ingest({ sender: "pat@gmail.com" })).toEqual({ status: "sender_not_allowed" });

    expect(written()).toEqual(before);
  });

  it("one Message-ID sent to two intakes files once in each, and redelivery to either is a duplicate", () => {
    const { rows, support, billing, open, ingest, count } = seeded();
    const toSupport = open({ messageId: "<both@clinic.example>" });
    const toBilling = open({ alias: "billing", messageId: "both@clinic.example" });
    expect(toSupport.listId).toBe(support.id);
    expect(toBilling.listId).toBe(billing.id);
    expect(toBilling.taskId).not.toBe(toSupport.taskId);

    expect(ingest({ messageId: "both@clinic.example" })).toEqual({ status: "duplicate", taskId: toSupport.taskId });
    expect(ingest({ alias: "billing", messageId: "both@clinic.example" })).toEqual({
      status: "duplicate",
      taskId: toBilling.taskId,
    });
    expect(count("tasks")).toBe(2);
    const filed = rows<{ list_id: string }>(
      "SELECT list_id FROM email_messages WHERE message_id = 'both@clinic.example'"
    );
    expect(filed.map((r) => r.list_id).sort()).toEqual([support.id, billing.id].sort());
  });

  it("threads by list, not alias: a reassigned alias never reaches the old list's tickets", () => {
    const { ws, support, plain, setIntake, open, ingest } = seeded();
    const { taskId } = open({ messageId: "orig@clinic.example" });

    // The alias moves to another client's list.
    ws.setEmailIntake(support.id, null, OWNER);
    setIntake(plain, "support");
    expect(open({ referenceIds: ["orig@clinic.example"] }).listId).toBe(plain.id);
    expect(ws.listComments(taskId)).toEqual([]);

    // The original list, under a new alias, still threads its own tickets.
    setIntake(support, "help");
    const renamed = ingest({ alias: "help", referenceIds: ["orig@clinic.example"] });
    expect(renamed).toMatchObject({ status: "commented", taskId, listId: support.id });
  });

  it("caps a list at its hourly limit across senders, independently of other lists", () => {
    const { db, open, ingest, written } = seeded();
    for (let i = 0; i < EMAIL_INTAKE_LIST_HOURLY_LIMIT; i++) open({ sender: `s${i}@clinic.example` });
    const before = written();
    expect(ingest({ sender: "s-new@clinic.example" })).toEqual({ status: "rate_limited" });
    expect(written()).toEqual(before);
    open({ alias: "billing", sender: "s-new@clinic.example" });

    db.prepare("UPDATE email_messages SET received_at = received_at - 3600001").run();
    open({ sender: "s-new@clinic.example" });
  });

  it("treats a caller that leaves the authenticated flag out as unverified, never as trusted", () => {
    const { open, tagsOf } = seeded();
    expect(tagsOf(open({ authenticated: undefined }).taskId)).toEqual(["email", "unverified"]);
  });

  it("tags a new task from an unauthenticated sender 'unverified', and still threads its replies", () => {
    const { rows, open, ingest, tagsOf } = seeded();
    const spoofed = open({ messageId: "spoof@clinic.example", authenticated: false });
    expect(tagsOf(spoofed.taskId)).toEqual(["email", "unverified"]);
    const verified = open({ messageId: "real@clinic.example" });
    expect(tagsOf(verified.taskId)).toEqual(["email"]);

    // An unauthenticated reply lands as a comment and leaves the tags alone.
    expect(ingest({ authenticated: false, referenceIds: ["spoof@clinic.example"] })).toMatchObject({
      status: "commented",
      taskId: spoofed.taskId,
    });
    expect(ingest({ authenticated: false, referenceIds: ["real@clinic.example"] })).toMatchObject({
      status: "commented",
      taskId: verified.taskId,
    });
    expect(tagsOf(verified.taskId)).toEqual(["email"]);

    const audits = rows<{ diff: string }>("SELECT diff FROM audit WHERE action = 'email.ingest' ORDER BY id");
    expect(audits.map((r) => (JSON.parse(r.diff) as { authenticated: boolean }).authenticated)).toEqual([
      false,
      true,
      false,
      false,
    ]);
  });

  it("looks at only the first 20 reference ids", () => {
    const { support, open, ingest } = seeded();
    const { taskId } = open({ messageId: "orig@clinic.example" });
    const originalAfter = (noise: number) => ({
      referenceIds: [...Array.from({ length: noise }, (_, i) => `noise${i}@elsewhere.com`), "orig@clinic.example"],
    });
    expect(ingest(originalAfter(20))).toMatchObject({ status: "created", listId: support.id });
    expect(ingest(originalAfter(19))).toMatchObject({ status: "commented", taskId });
  });

  it("throws a permanent error when the inbound actor can't write to the intake's list", () => {
    const { ws, space, ingest, written } = seeded();
    ws.setSpaceVisibility({ spaceId: space.id, visibility: "private" }, OWNER);
    const before = written();
    expect(() => ingest({}, MEMBER_MAIL)).toThrow(
      /^Email intake permanent failure: the inbound actor may not write to list ls_\S+\. Space \S+ is private/
    );
    expect(written()).toEqual(before);
  });

  it("throws a permanent error when the inbound actor can't write to the threaded task", () => {
    const { ws, space, open, ingest, written } = seeded();
    const { taskId } = open({ messageId: "orig@clinic.example" });
    ws.setSpaceVisibility({ spaceId: space.id, visibility: "private" }, OWNER);
    const before = written();
    expect(() => ingest({ referenceIds: ["orig@clinic.example"] }, MEMBER_MAIL)).toThrow(
      new RegExp(`^Email intake permanent failure: the inbound actor may not write to task ${taskId}\\.`)
    );
    expect(written()).toEqual(before);
  });

  it("refuses a message with no Message-ID, since it could never be deduped", () => {
    const { ingest, count } = seeded();
    expect(() => ingest({ messageId: " <> " })).toThrow(/^Email intake permanent failure: .*Message-ID/);
    expect(count("tasks")).toBe(0);
  });

  it("refuses a reused attachment id before writing the task", () => {
    const { ingest, written } = seeded();
    ingest({ attachments: [attachment("at_same")] });
    const before = written();
    expect(() => ingest({ attachments: [attachment("at_same")] })).toThrow(
      /^Email intake permanent failure: attachment id at_same is already in use/
    );
    expect(() => ingest({ attachments: [attachment("at_twice"), attachment("at_twice")] })).toThrow(
      /^Email intake permanent failure: attachment id at_twice is already in use/
    );
    expect(written()).toEqual(before);
  });
});

describe("deleteList", () => {
  it("removes the list's intake in the same turn, freeing the alias", () => {
    const { ws, plain, setIntake, aliases, check } = seeded();
    setIntake(plain, "front");
    ws.deleteList(plain.id, OWNER);

    expect(aliases()).toEqual(["billing", "support"]);
    expect(check({ alias: "front" })).toEqual({ status: "unknown_alias" });
  });
});
