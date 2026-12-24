import type { List, Space, User } from "@flow/shared";
import { describe, expect, it } from "vitest";
import {
  canUseQuickAdd,
  recognizeDueDate,
  resolveQuickAddDestination,
  shouldOpenQuickAdd,
} from "./quick-add.js";
import { AVERY, BLAKE, fakeList, fakeSpace } from "./testkit.js";

const reference = new Date(2026, 7, 12, 9, 30);

function localNoon(year: number, month: number, day: number): number {
  return new Date(year, month - 1, day, 12, 0, 0, 0).getTime();
}

describe("recognizeDueDate", () => {
  it.each([
    ["TOM", 13],
    ["tom", 13],
    ["tomorrow", 13],
    ["in 3 days", 15],
    ["in three days", 15],
    ["Monday", 17],
    ["Aug 20", 20],
    ["8/20", 20],
    ["2026-08-20", 20],
  ])("parses the date-only suffix %s", (text, day) => {
    expect(recognizeDueDate(`Call the dentist ${text}`, reference)).toEqual({
      title: "Call the dentist",
      text,
      dueDate: localNoon(2026, 8, day),
    });
  });

  it.each([
    "Call Tom",
    "Call May",
    "Tomorrowland research",
    "Monday planning notes for the team",
    "Call the dentist tomorrow at 3pm",
    "Call the dentist every Monday",
    "Call the dentist each Friday",
  ])("does not consume ambiguous, non-suffix, timed, or recurring text: %s", (input) => {
    expect(recognizeDueDate(input, reference)).toBeNull();
  });

  it("keeps a dismissed match as ordinary title text until the input changes", () => {
    const input = "Call the dentist tomorrow";
    expect(recognizeDueDate(input, reference, input)).toBeNull();
    expect(recognizeDueDate(`${input}!`, reference, input)).toBeNull();
    expect(recognizeDueDate("Call the dentist Friday", reference, input)?.text).toBe("Friday");
  });

  it("exposes an empty title when the input contains only a date", () => {
    expect(recognizeDueDate("tomorrow", reference)?.title).toBe("");
  });

  it("uses calendar arithmetic and local noon across a DST boundary", () => {
    const beforeSpringForward = new Date(2026, 2, 7, 9);
    const result = recognizeDueDate("File report in 2 days", beforeSpringForward);
    expect(result?.dueDate).toBe(localNoon(2026, 3, 9));
    const due = new Date(result!.dueDate);
    expect(due.getHours()).toBe(12);
    expect(due.getDate()).toBe(9);
  });
});

const admin: User = { ...AVERY, role: "admin" };

describe("canUseQuickAdd", () => {
  it("is true only for the owner role", () => {
    expect(canUseQuickAdd(AVERY)).toBe(true);
    expect(canUseQuickAdd(BLAKE)).toBe(false);
    expect(canUseQuickAdd(admin)).toBe(false);
    expect(canUseQuickAdd(null)).toBe(false);
    expect(canUseQuickAdd(undefined)).toBe(false);
  });
});

describe("resolveQuickAddDestination", () => {
  const space = fakeSpace({ name: "Personal", visibility: "private" });
  const list = fakeList();

  it.each(["Inbox", "Work Inbox"])("returns the owner's private Personal / %s target", (name) => {
    expect(resolveQuickAddDestination(AVERY, [space], [{ ...list, name }])).toEqual({
      listId: list.id,
      status: "To Do",
      assigneeId: AVERY.id,
      label: `Personal / ${name}`,
    });
  });

  it.each<[string, User | null | undefined, Space[], List[]]>([
    ["the user is a member", BLAKE, [space], [list]],
    ["the user is an admin", admin, [space], [list]],
    ["the user is null", null, [space], [list]],
    ["the user is undefined", undefined, [space], [list]],
    ["there is no Personal space", AVERY, [], [list]],
    ["the Personal space is archived", AVERY, [{ ...space, archived: true }], [list]],
    ["the Personal space is not private", AVERY, [{ ...space, visibility: "workspace" }], [list]],
    ["there is no Inbox list", AVERY, [space], []],
    ["the Inbox moved to another space", AVERY, [space], [{ ...list, spaceId: "sp_other" }]],
    ["the Inbox is archived", AVERY, [space], [{ ...list, archived: true }]],
    ["the Inbox lacks To Do", AVERY, [space], [{ ...list, statuses: list.statuses.slice(1) }]],
  ])("fails closed when %s", (_why, user, spaces, lists) => {
    expect(resolveQuickAddDestination(user, spaces, lists)).toBeNull();
  });
});

describe("shouldOpenQuickAdd", () => {
  const input = { tagName: "INPUT", isContentEditable: false } as HTMLElement;
  const editor = { tagName: "DIV", isContentEditable: true } as HTMLElement;

  it.each([
    { when: "for an unmodified, non-repeated Q outside a field or modal", opens: true },
    { when: "with Cmd held", event: { metaKey: true }, opens: false },
    { when: "with Shift held", event: { shiftKey: true }, opens: false },
    { when: "on a key repeat", event: { repeat: true }, opens: false },
    { when: "for another key", event: { key: "n" }, opens: false },
    { when: "behind a blocking dialog", modalOpen: true, opens: false },
    { when: "for a keystroke aimed at a field", event: { target: input }, opens: false },
    { when: "while an editor has focus", focused: editor, opens: false },
  ])("answers $opens $when", ({ event, focused = null, modalOpen = false, opens }) => {
    const key = {
      key: "q",
      metaKey: false,
      ctrlKey: false,
      altKey: false,
      shiftKey: false,
      repeat: false,
      target: null,
      ...event,
    };
    expect(shouldOpenQuickAdd(key, focused, modalOpen)).toBe(opens);
  });
});
