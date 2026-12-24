import { describe, expect, it } from "vitest";
import { defaultNotificationPrefs, mergeNotificationPrefs } from "@flow/shared";
import {
  type NotificationInput,
  type NotifyKind,
  PREF_KEY,
  notificationTag,
  recipientsFor,
  renderNotification,
} from "./notifications.js";

const ACTOR = "us_actor";
const ALICE = "us_alice";
const BOB = "us_bob";
/** Its own people never matter to an assignment: only who it landed on does. */
const BOBS_TASK = { assigneeId: BOB, createdBy: BOB };

// ---------------------------------------------------------------------------
// Recipient resolution — the actor is never notified about their own action.
// ---------------------------------------------------------------------------

describe("recipientsFor", () => {
  it.each([
    ["notifies the new assignee only", ALICE, [ALICE]],
    ["does not notify me when I assign a task to myself", ACTOR, []],
    ["notifies nobody when a task is unassigned", null, []],
  ])("assigned: %s", (_case, newAssignee, recipients) => {
    expect(recipientsFor("assigned", BOBS_TASK, ACTOR, newAssignee)).toEqual(recipients);
  });

  it.each<[string, NotifyKind, string | null, string, string[]]>([
    ["drops the actor when they are the assignee", "comment", ACTOR, BOB, [BOB]],
    ["drops the actor when they are the creator", "comment", ALICE, ACTOR, [ALICE]],
    ["dedupes when the assignee is also the creator", "comment", ALICE, ALICE, [ALICE]],
    ["skips a null assignee", "comment", null, BOB, [BOB]],
    ["notifies nobody when the actor is the only stakeholder", "comment", ACTOR, ACTOR, []],
    ["reaches both stakeholders, assignee before creator", "comment", ALICE, BOB, [ALICE, BOB]],
    ["reaches the same stakeholders for a status change", "status", ALICE, ACTOR, [ALICE]],
  ])("comment / status: %s", (_case, kind, assigneeId, createdBy, recipients) => {
    expect(recipientsFor(kind, { assigneeId, createdBy }, ACTOR)).toEqual(recipients);
  });
});

// ---------------------------------------------------------------------------
// Default prefs — everything on except status changes.
// ---------------------------------------------------------------------------

describe("default notification prefs", () => {
  it("defaults every event on except status changes", () => {
    expect(defaultNotificationPrefs()).toEqual({
      assigned_to_me: true,
      comment_on_my_task: true,
      status_change_on_my_task: false,
      mention: true,
    });
  });

  it("keeps status_change off by default under the pref key the DO gates on", () => {
    expect(defaultNotificationPrefs()[PREF_KEY.status]).toBe(false);
  });

  it("returns a fresh object each call (no shared mutable state)", () => {
    const a = defaultNotificationPrefs();
    a.assigned_to_me = false;
    expect(defaultNotificationPrefs().assigned_to_me).toBe(true);
  });

  it("maps each notification kind to its gating pref", () => {
    expect(PREF_KEY).toEqual({
      assigned: "assigned_to_me",
      turn: "assigned_to_me",
      comment: "comment_on_my_task",
      status: "status_change_on_my_task",
    });
  });
});

describe("mergeNotificationPrefs", () => {
  it("falls back to defaults for a missing/invalid stored value", () => {
    expect(mergeNotificationPrefs(undefined)).toEqual(defaultNotificationPrefs());
    expect(mergeNotificationPrefs(null)).toEqual(defaultNotificationPrefs());
    expect(mergeNotificationPrefs("nope")).toEqual(defaultNotificationPrefs());
  });

  it("applies a partial patch on top of the defaults", () => {
    expect(mergeNotificationPrefs({ status_change_on_my_task: true })).toEqual({
      assigned_to_me: true,
      comment_on_my_task: true,
      status_change_on_my_task: true,
      mention: true,
    });
  });

  it("ignores unknown keys and non-boolean values", () => {
    expect(mergeNotificationPrefs({ assigned_to_me: "yes", bogus: true })).toEqual(
      defaultNotificationPrefs()
    );
  });
});

// ---------------------------------------------------------------------------
// Templates.
// ---------------------------------------------------------------------------

describe("templates", () => {
  it.each<[NotifyKind, Partial<NotificationInput>, string, string[]]>([
    ["assigned", {}, "You were assigned: Ship the thing", ["**Alice** assigned you to **Ship the thing**."]],
    [
      "comment",
      { actorName: "Bob", commentBody: "Looks good\nto me" },
      "New comment on Ship the thing",
      ["**Bob** commented on **Ship the thing**:", "> Looks good\n> to me"],
    ],
    [
      "status",
      { statusName: "In Progress" },
      "Ship the thing moved to In Progress",
      ["**Alice** moved **Ship the thing** to **In Progress**."],
    ],
  ])("renders the %s email", (kind, over, subject, paragraphs) => {
    const taskUrl = "https://flow.example.com/t/tk_123";
    expect(renderNotification(kind, { taskTitle: "Ship the thing", taskUrl, actorName: "Alice", ...over })).toEqual({
      subject,
      body: [...paragraphs, `[Open the task](${taskUrl})`].join("\n\n"),
    });
  });
});

describe("notificationTag", () => {
  it("names the event for the queue payload / dry-run log", () => {
    expect(notificationTag("assigned")).toBe("notify:assigned_to_me");
    expect(notificationTag("turn")).toBe("notify:turn_passed_to_me");
    expect(notificationTag("comment")).toBe("notify:comment_on_my_task");
    expect(notificationTag("status")).toBe("notify:status_change_on_my_task");
  });
});
