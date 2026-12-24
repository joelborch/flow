import { describe, expect, it } from "vitest";
import { migratedDb } from "./testkit.js";
import { ASSIGNEE_HINT_LIMIT, type UserHint, requireAssignee, unknownAssigneeMessage } from "./users.js";

const USERS: UserHint[] = [
  { id: "us_alice", name: "Alice", deactivated: false },
  { id: "us_amy", name: "Amy", deactivated: false },
  { id: "us_gone", name: "Former Contractor", deactivated: true },
];

describe("unknownAssigneeMessage", () => {
  it("names the offending id and lists every valid one", () => {
    const msg = unknownAssigneeMessage("us_nope", USERS);
    expect(msg).toContain('Unknown assigneeId "us_nope"');
    expect(msg).toContain('us_alice ("Alice")');
    expect(msg).toContain('us_amy ("Amy")');
  });

  it("marks deactivated users as still assignable rather than hiding them", () => {
    const msg = unknownAssigneeMessage("us_nope", USERS);
    expect(msg).toContain('us_gone ("Former Contractor", deactivated)');
    expect(msg).toContain("Deactivated users are still assignable");
  });

  it("says so plainly when there are no users at all", () => {
    expect(unknownAssigneeMessage("us_nope", [])).toContain("has no users yet");
  });

  it("caps the enumeration and counts the remainder", () => {
    const many: UserHint[] = Array.from({ length: ASSIGNEE_HINT_LIMIT }, (_, i) => ({
      id: `us_${i}`,
      name: `User ${i}`,
    }));
    const msg = unknownAssigneeMessage("us_nope", many, 60);
    expect(msg).toContain(`and ${60 - ASSIGNEE_HINT_LIMIT} more`);
    expect(msg).not.toContain("us_40");
  });
});

describe("requireAssignee", () => {
  const { sql } = migratedDb();
  for (const { id, name, deactivated } of USERS) {
    sql.exec(
      "INSERT INTO users (id, email, name, role, deactivated, created_at) VALUES (?, ?, ?, 'member', ?, 0)",
      id,
      `${id}@example.com`,
      name,
      Number(deactivated)
    );
  }

  it("accepts an existing user", () => {
    expect(() => requireAssignee(sql, "us_alice")).not.toThrow();
  });

  it("accepts a deactivated user — imported history references them", () => {
    expect(() => requireAssignee(sql, "us_gone")).not.toThrow();
  });

  it("treats null and undefined as unassigned", () => {
    expect(() => requireAssignee(sql, null)).not.toThrow();
    expect(() => requireAssignee(sql, undefined)).not.toThrow();
  });

  it("rejects an id that matches no user, with the valid ids in the message", () => {
    expect(() => requireAssignee(sql, "us_ghost")).toThrow(/Unknown assigneeId "us_ghost"/);
    expect(() => requireAssignee(sql, "us_ghost")).toThrow(/us_alice \("Alice"\)/);
  });
});
