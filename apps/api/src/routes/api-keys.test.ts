import { describe, expect, it } from "vitest";
import { isAdminRole } from "../auth.js";
import {
  createKeyDenial,
  revokeKeyDenial,
  visibleApiKeys,
  type KeyViewer,
} from "./api-keys.js";

const owner: KeyViewer = { id: "us_owner", role: "owner" };
const admin: KeyViewer = { id: "us_admin", role: "admin" };
const member: KeyViewer = { id: "us_mem", role: "member" };

const ownersKey = { id: "ak_1", userId: "us_owner" };
const membersKey = { id: "ak_2", userId: "us_mem" };
const othersKey = { id: "ak_3", userId: "us_other" };
const ALL = [ownersKey, membersKey, othersKey];

describe("isAdminRole", () => {
  it.each([
    ["owner", true],
    ["admin", true],
    ["member", false],
  ] as const)("%s: %s", (role, isAdmin) => {
    expect(isAdminRole(role)).toBe(isAdmin);
  });
});

describe("GET /api/api-keys — visibleApiKeys", () => {
  it.each<[string, KeyViewer, typeof ALL]>([
    ["a member only the keys that impersonate them", member, [membersKey]],
    ["another member only theirs", { id: "us_other", role: "member" }, [othersKey]],
    ["a member with no keys an empty list rather than everyone's", { id: "us_new", role: "member" }, []],
    ["an owner every key, including other people's", owner, ALL],
    ["an admin every key, including other people's", admin, ALL],
  ])("gives %s", (_what, viewer, keys) => {
    expect(visibleApiKeys(ALL, viewer)).toEqual(keys);
  });

  it("is a copy, so the caller cannot mutate the DO's array", () => {
    visibleApiKeys(ALL, owner).pop();
    expect(ALL).toHaveLength(3);
  });
});

describe("POST /api/api-keys — createKeyDenial", () => {
  it.each([
    ["a member mint a key that acts as themselves", member, member.id],
    ["an owner mint a key for anyone", owner, member.id],
    ["an admin mint a key for anyone", admin, "us_other"],
    ["an admin mint a key for themselves", admin, admin.id],
  ])("lets %s", (_what, viewer, userId) => {
    expect(createKeyDenial(viewer, userId)).toBeNull();
  });

  it("refuses a member minting a key that impersonates somebody else", () => {
    const denial = createKeyDenial(member, "us_other");
    expect(denial).toContain("owner or admin");
    expect(denial).toContain("act as yourself");
  });
});

describe("DELETE /api/api-keys/:id — revokeKeyDenial", () => {
  it.each([
    ["a member revoke their own key", member, membersKey],
    ["an owner revoke any key", owner, othersKey],
    ["an admin revoke any key", admin, membersKey],
  ])("lets %s", (_what, viewer, key) => {
    expect(revokeKeyDenial(viewer, key)).toBeNull();
  });

  it("refuses a member revoking a key that impersonates somebody else", () => {
    expect(revokeKeyDenial(member, othersKey)).toContain("only its owner");
  });
});
