import { describe, expect, it } from "vitest";
import type { Role, SpaceVisibility } from "@flow/shared";
import { toSpaceVisibility } from "./rows.js";
import { actorOf, migratedDb } from "./testkit.js";
import {
  automationRulesForSnapshot,
  canSeeSpace,
  deltaVisibleTo,
  isPrivilegedDeltaEntity,
  isPrivilegedRole,
  isSystemActor,
  privateSpaceError,
  visibleSpaceIds,
} from "./visibility.js";

describe("canSeeSpace", () => {
  it.each<[string, Role | null, SpaceVisibility, boolean, boolean]>([
    ["shows every workspace-visible space to a plain member", "member", "workspace", false, true],
    ["hides a private space from a member who is not in it", "member", "private", false, false],
    ["shows a private space to a member who is in it", "member", "private", true, true],
    ["ignores membership on a workspace-visible space", "member", "workspace", true, true],
    ["shows every private space to an owner", "owner", "private", false, true],
    ["shows every private space to an admin", "admin", "private", false, true],
    // A stale WebSocket attachment or a deleted actor must not inherit the
    // admin's see-everything, and must not lose the public spaces either.
    ["hides a private space from an unknown user", null, "private", false, false],
    ["shows a workspace-visible space to an unknown user", null, "workspace", false, true],
  ])("%s", (_case, role, visibility, isMember, visible) => {
    expect(canSeeSpace(role, { visibility, isMember })).toBe(visible);
  });
});

describe("isPrivilegedRole", () => {
  it("is exactly owner and admin", () => {
    expect(isPrivilegedRole("owner")).toBe(true);
    expect(isPrivilegedRole("admin")).toBe(true);
    expect(isPrivilegedRole("member")).toBe(false);
    expect(isPrivilegedRole(null)).toBe(false);
    expect(isPrivilegedRole(undefined)).toBe(false);
  });
});

describe("isSystemActor", () => {
  it("exempts automations and imports, which the workspace itself decided on", () => {
    expect(isSystemActor(actorOf("us_alice", "automation"))).toBe(true);
    expect(isSystemActor(actorOf("us_alice", "import"))).toBe(true);
  });

  it("does not exempt a person, whatever they came in through", () => {
    for (const via of ["ui", "api", "mcp", "webhook"] as const) {
      expect(isSystemActor(actorOf("us_alice", via))).toBe(false);
    }
  });
});

describe("privateSpaceError", () => {
  it("names the space and the way out", () => {
    expect(privateSpaceError("sp_abc")).toBe(
      "Space sp_abc is private; ask an owner/admin for access."
    );
  });

  it("does not read as a missing space", () => {
    // statusForDoError in apps/api keys 404 off "not found"; this must not be
    // one, and a person must not go hunting for an id that does exist.
    expect(privateSpaceError("sp_abc")).not.toMatch(/not found/i);
  });
});

describe("toSpaceVisibility", () => {
  it("maps the two real values", () => {
    expect(toSpaceVisibility("private")).toBe("private");
    expect(toSpaceVisibility("workspace")).toBe("workspace");
  });

  it("fails open for anything unrecognised, so a space never vanishes", () => {
    expect(toSpaceVisibility(null)).toBe("workspace");
    expect(toSpaceVisibility("")).toBe("workspace");
    expect(toSpaceVisibility("PRIVATE")).toBe("workspace");
  });
});

describe("visibleSpaceIds", () => {
  const { db, sql } = migratedDb();
  db.exec(`
    INSERT INTO users (id, email, name, role, created_at) VALUES
      ('us_alice', 'alice@example.com', 'Alice', 'owner', 0), ('us_bob', 'bob@example.com', 'Bob', 'admin', 0),
      ('us_amy', 'amy@example.com', 'Amy', 'member', 0), ('us_sam', 'sam@example.com', 'Sam', 'member', 0);
    INSERT INTO spaces (id, name, visibility, position, created_at) VALUES
      ('sp_public', 'Public', 'workspace', 1, 0), ('sp_legacy', 'Legacy', '', 2, 0),
      ('sp_secret', 'Secret', 'private', 3, 0);
    INSERT INTO space_members (space_id, user_id, created_at) VALUES ('sp_secret', 'us_amy', 0);
  `);

  it("returns null for owners and admins — the 'no filtering' signal", () => {
    expect(visibleSpaceIds(sql, "us_alice")).toBeNull();
    expect(visibleSpaceIds(sql, "us_bob")).toBeNull();
  });

  it.each([
    [
      "gives a member the public spaces plus the private ones they are in",
      "us_amy",
      ["sp_public", "sp_legacy", "sp_secret"],
    ],
    ["omits a private space a member is not in", "us_sam", ["sp_public", "sp_legacy"]],
    ["gives an unknown user id the public spaces only, never everything", "us_ghost", ["sp_public", "sp_legacy"]],
  ])("%s", (_case, userId, spaceIds) => {
    expect(visibleSpaceIds(sql, userId)).toEqual(new Set(spaceIds));
  });
});

// ---------------------------------------------------------------------------
// Automation rules are owner/admin-only: absent from a member's snapshot and
// filtered off member WebSocket connections on both the live-broadcast and
// replay paths, which share deltaVisibleTo.
// ---------------------------------------------------------------------------

describe("isPrivilegedDeltaEntity", () => {
  it("is exactly automation_rule", () => {
    expect(isPrivilegedDeltaEntity("automation_rule")).toBe(true);
    for (const entity of ["space", "list", "task", "subtask", "comment", "attachment", "user"]) {
      expect(isPrivilegedDeltaEntity(entity)).toBe(false);
    }
  });
});

describe("deltaVisibleTo", () => {
  const memberVisible = new Set(["sp_public"]);

  it("admits everything for the null (owner/admin) signal", () => {
    expect(deltaVisibleTo("automation_rule", null, null)).toBe(true);
    expect(deltaVisibleTo("task", "sp_secret", null)).toBe(true);
  });

  it("never hands a member an automation_rule delta, private spaces or not", () => {
    expect(deltaVisibleTo("automation_rule", null, memberVisible)).toBe(false);
    expect(deltaVisibleTo("automation_rule", null, new Set())).toBe(false);
  });

  it("keeps the space filter for members: visible space yes, hidden space no", () => {
    expect(deltaVisibleTo("task", "sp_public", memberVisible)).toBe(true);
    expect(deltaVisibleTo("task", "sp_secret", memberVisible)).toBe(false);
  });

  it("still sends space-less user deltas to everyone", () => {
    expect(deltaVisibleTo("user", null, memberVisible)).toBe(true);
  });
});

describe("automationRulesForSnapshot", () => {
  const rules = [{ id: "ar_1" }, { id: "ar_2" }];

  it("gives a privileged or internal snapshot the real rules", () => {
    expect(automationRulesForSnapshot(null, () => rules)).toEqual(rules);
  });

  it("gives a member an empty array, and never even lists the rules", () => {
    let listed = false;
    const out = automationRulesForSnapshot(new Set(["sp_public"]), () => {
      listed = true;
      return rules;
    });
    expect(out).toEqual([]);
    expect(listed).toBe(false);
  });
});
