import type { Actor, ApiKey, List, Space, SpaceVisibility, User } from "@flow/shared";
import {
  API_KEY_COLUMNS,
  type CreateApiKeyInput,
  type ParsedListInput,
  type ParsedSpaceInput,
  type UpsertUserInput,
  type WorkspaceHost,
  addSpaceMember,
  assertSpaceWritable,
  emailIntakeForList,
  ownerId,
  prevOf,
  requireListRow,
  requirePrivileged,
  requireSpace,
  userById,
} from "./db-helpers.js";
import { isSandbox } from "./env.js";
import { id, token } from "./id.js";
import { nextListPosition, nextSpacePosition } from "./position.js";
import { getUserByEmail } from "./reads.js";
import { type ApiKeyRow, toApiKey, toList } from "./rows.js";
import { seedSandboxWorkspace } from "./sandbox-seed.js";
import { PLACEHOLDER_EMAIL_DOMAIN } from "./schema.js";
import { RowPatch, column, firstRow, scalar } from "./sql.js";
import { insertStatuses, listStatuses, normalizeStatusSpecs } from "./statuses.js";
import { bumpResyncFloor } from "./sync-floor.js";
import { type Turn, diffOf, toActor } from "./turn.js";
import { isPrivilegedRole, listSpaceMemberIds, roleOf } from "./visibility.js";
import { broadcastWs, closeSocket, resyncFor, sendWs, socketsFor } from "./ws.js";

// =========================================================================
// Spaces & lists
// =========================================================================

export function createSpace(host: WorkspaceHost, input: ParsedSpaceInput, actor: string | Actor): Space {
  return host.runTurn(toActor(actor), (t) => {
    const { sql } = host;
    const space: Space = {
      id: id("sp_"),
      name: input.name,
      color: input.color ?? null,
      position: nextSpacePosition(sql),
      archived: false,
      // Spaces are born private (private is the norm for this workspace);
      // a caller may opt into workspace-wide visibility explicitly, and
      // flipping visibility afterwards is a separate, audited mutation
      // (`setSpaceVisibility`).
      visibility: input.visibility,
      createdAt: t.now,
    };
    sql.exec(
      `INSERT INTO spaces (id, name, color, position, archived, visibility, created_at, created_by)
       VALUES (?, ?, ?, ?, 0, ?, ?, ?)`,
      space.id,
      space.name,
      space.color,
      space.position,
      space.visibility,
      space.createdAt,
      t.actor.userId
    );
    // A private space needs at least one member, and the person who just
    // built it is the honest answer — mirrors setSpaceVisibility's flip to
    // private, including for an admin/owner creator, so membership stays
    // consistent regardless of who made the space private.
    if (space.visibility === "private") {
      addSpaceMember(sql, space.id, t.actor.userId, t.now);
    }
    t.emit("create", "space", space.id, space);
    t.audit("space.create", space.id, { name: space.name, visibility: space.visibility });
    return space;
  });
}

export function updateSpace(
  host: WorkspaceHost,
  input: { spaceId: string; name?: string; color?: string | null; archived?: boolean; position?: number },
  actor: string | Actor
): Space {
  return host.runTurn(toActor(actor), (t) => {
    const { sql } = host;
    const before = requireSpace(sql, input.spaceId);
    const p = new RowPatch();
    p.setIf(input.name, before.name, "name");
    p.setIf(input.color, before.color, "color");
    p.setIf(input.archived, before.archived, "archived");
    p.setIf(input.position, before.position, "position");
    if (p.isEmpty) return before;
    p.update(sql, "spaces", before.id);
    const after = requireSpace(sql, before.id);
    const patch = diffOf(before, after, ["name", "color", "archived", "position"]);
    t.emit("update", "space", after.id, patch);
    t.audit("space.update", after.id, patch);
    return after;
  });
}

/**
 * Flip visibility between workspace and private; going private ensures at
 * least one member (creator, or acting admin if created_by is null) and
 * triggers client resync.
 */
export function setSpaceVisibility(
  host: WorkspaceHost,
  input: { spaceId: string; visibility: SpaceVisibility },
  actor: string | Actor
): Space {
  const result = host.runTurn(toActor(actor), (t) => {
    const { sql } = host;
    requirePrivileged(sql, t.actor, "Changing a space's visibility");
    const before = requireSpace(sql, input.spaceId);
    if (before.visibility === input.visibility) return { space: before, changed: false };

    sql.exec("UPDATE spaces SET visibility = ? WHERE id = ?", input.visibility, input.spaceId);

    if (input.visibility === "private") {
      const createdBy = column<string | null>(sql, "SELECT created_by FROM spaces WHERE id = ?", input.spaceId)[0];
      addSpaceMember(sql, input.spaceId, createdBy ?? t.actor.userId, t.now);
    }

    const after = requireSpace(sql, input.spaceId);
    t.emit("update", "space", after.id, { visibility: after.visibility });
    t.audit("space.set_visibility", after.id, { visibility: after.visibility });
    return { space: after, changed: true };
  });

  if (result.changed) {
    // The visibility delta replays, but the subtree a member gained or lost
    // does not — so replay from any earlier seq is invalid for them.
    bumpResyncFloor(host.sql, host.maxSeq());
    // Everyone who is not an owner/admin may have gained or lost a subtree.
    resyncFor(host, () => true);
  }
  return result.space;
}

/**
 * Replace a space's member list. `userIds` is the complete set afterwards, so
 * the caller never has to diff — the UI always knows the whole list.
 *
 * Unknown user ids are rejected rather than silently dropped: a typo'd id
 * would otherwise look like a granted permission that never works.
 */
export function setSpaceMembers(
  host: WorkspaceHost,
  input: { spaceId: string; userIds: string[] },
  actor: string | Actor
): { spaceId: string; userIds: string[] } {
  const result = host.runTurn(toActor(actor), (t) => {
    const { sql } = host;
    requirePrivileged(sql, t.actor, "Changing a space's members");
    const space = requireSpace(sql, input.spaceId);

    const wanted = [...new Set(input.userIds)];
    const unknown = wanted.find((userId) => userById(sql, userId) === null);
    if (unknown !== undefined) throw new Error(`Cannot add unknown user ${unknown} to space ${space.id}.`);

    const before = listSpaceMemberIds(sql, space.id);
    sql.exec("DELETE FROM space_members WHERE space_id = ?", space.id);
    for (const userId of wanted) addSpaceMember(sql, space.id, userId, t.now);

    const changedUsers = new Set([
      ...before.filter((userId) => !wanted.includes(userId)),
      ...wanted.filter((userId) => !before.includes(userId)),
    ]);

    // Membership is not board content: it is audited, but there is no member
    // delta to broadcast — the affected clients resync instead.
    t.audit("space.set_members", space.id, { userIds: wanted });
    return { spaceId: space.id, userIds: wanted, changedUsers, private: space.visibility === "private" };
  });

  // Only a private space's membership changes what anyone can see.
  if (result.private && result.changedUsers.size > 0) {
    // Membership writes no delta at all, so an affected user reconnecting
    // later with an old sinceSeq must get a snapshot, not a replay.
    bumpResyncFloor(host.sql, host.maxSeq());
    resyncFor(host, (userId) => result.changedUsers.has(userId));
  }
  return { spaceId: result.spaceId, userIds: result.userIds };
}

export function deleteSpace(host: WorkspaceHost, spaceId: string, actor: string | Actor): { ok: true } {
  return host.runTurn(toActor(actor), (t) => {
    const { sql } = host;
    const before = requireSpace(sql, spaceId);
    const n = scalar(sql, "SELECT COUNT(*) FROM lists WHERE space_id = ?", spaceId);
    if (n > 0) {
      throw new Error(
        `Space ${spaceId} ("${before.name}") still has ${n} list(s). ` +
          `Delete or move them first, or archive the space instead (updateSpace with archived: true).`
      );
    }
    sql.exec("DELETE FROM space_members WHERE space_id = ?", spaceId);
    sql.exec("DELETE FROM spaces WHERE id = ?", spaceId);
    t.emit("delete", "space", spaceId, null, { spaceId });
    t.audit("space.delete", spaceId, { name: before.name });
    return { ok: true };
  });
}

export function createList(host: WorkspaceHost, input: ParsedListInput, actor: string | Actor): List {
  return host.runTurn(toActor(actor), (t) => {
    const { sql } = host;
    assertSpaceWritable(sql, t.actor, input.spaceId);
    requireSpace(sql, input.spaceId);
    const specs = normalizeStatusSpecs(input.statuses);
    const listId = id("ls_");
    sql.exec(
      `INSERT INTO lists (id, space_id, name, position, archived, inbound_token, created_at)
       VALUES (?, ?, ?, ?, 0, NULL, ?)`,
      listId,
      input.spaceId,
      input.name,
      nextListPosition(sql, input.spaceId),
      t.now
    );
    const list = toList(requireListRow(sql, listId), insertStatuses(sql, listId, specs));
    t.emit("create", "list", listId, list);
    t.audit("list.create", listId, { spaceId: list.spaceId, name: list.name });
    return list;
  });
}

export function updateList(
  host: WorkspaceHost,
  input: { listId: string; name?: string; archived?: boolean; position?: number; spaceId?: string },
  actor: string | Actor
): List {
  return host.runTurn(toActor(actor), (t) => {
    const { sql } = host;
    const row = requireListRow(sql, input.listId);
    assertSpaceWritable(sql, t.actor, row.space_id);
    if (input.spaceId !== undefined) assertSpaceWritable(sql, t.actor, input.spaceId);
    const before = toList(row, listStatuses(sql, row.id));
    const p = new RowPatch();
    p.setIf(input.name, before.name, "name");
    p.setIf(input.archived, before.archived, "archived");
    p.setIf(input.position, before.position, "position");
    if (input.spaceId !== undefined && input.spaceId !== before.spaceId) {
      requireSpace(sql, input.spaceId);
      p.set("space_id", input.spaceId);
    }
    if (p.isEmpty) return before;
    p.update(sql, "lists", before.id);
    const after = toList(requireListRow(sql, before.id), before.statuses);
    const patch = diffOf(before, after, ["name", "archived", "position", "spaceId"]);
    // `prev.spaceId` is how resyncForSpaceMoves spots a cross-space move: the
    // list and every task under it just changed visibility for someone.
    t.emit("update", "list", after.id, patch, { prev: prevOf(before, patch) });
    t.audit("list.update", after.id, patch);
    return after;
  });
}

/** Issue (or rotate) the bearer token for the list's inbound webhook. */
export function setListInboundToken(
  host: WorkspaceHost,
  input: { listId: string; enabled: boolean },
  actor: string | Actor
): { listId: string; inboundToken: string | null } {
  return host.runTurn(toActor(actor), (t) => {
    const { sql } = host;
    const row = requireListRow(sql, input.listId);
    assertSpaceWritable(sql, t.actor, row.space_id);
    const inboundToken = input.enabled ? token() : null;
    sql.exec("UPDATE lists SET inbound_token = ? WHERE id = ?", inboundToken, row.id);
    // The delta goes to every connected member, so it carries `null` — the
    // same value the snapshot carries. Only this method's return value (which
    // the admin-only PATCH route shows once) has the plaintext.
    t.emit("update", "list", row.id, { inboundToken: null });
    t.audit("list.set_inbound_token", row.id, { enabled: input.enabled });
    return { listId: row.id, inboundToken };
  });
}

export function deleteList(host: WorkspaceHost, listId: string, actor: string | Actor): { ok: true } {
  return host.runTurn(toActor(actor), (t) => {
    const { sql } = host;
    const row = requireListRow(sql, listId);
    assertSpaceWritable(sql, t.actor, row.space_id);
    const n = scalar(sql, "SELECT COUNT(*) FROM tasks WHERE list_id = ?", listId);
    if (n > 0) {
      throw new Error(
        `List ${listId} ("${row.name}") still has ${n} task(s). Move or delete them first, ` +
          `or archive the list instead (updateList with archived: true).`
      );
    }
    // An alias outliving its list would keep accepting mail for nowhere, and
    // keep the alias from being reused, so the intake goes in the same turn.
    const intake = emailIntakeForList(sql, listId);
    sql.exec("DELETE FROM email_intakes WHERE list_id = ?", listId);
    sql.exec("DELETE FROM statuses WHERE list_id = ?", listId);
    sql.exec("DELETE FROM lists WHERE id = ?", listId);
    t.emit("delete", "list", listId, null, { spaceId: row.space_id });
    t.audit("list.delete", listId, {
      name: row.name,
      ...(intake === null ? {} : { emailIntakeAlias: intake.alias }),
    });
    return { ok: true };
  });
}

// =========================================================================
// Users, API keys, automation rules
// =========================================================================

/**
 * First-login bootstrap: lets OWNER_EMAIL claim the seeded owner@placeholder.flow row.
 */
export function claimOwner(host: WorkspaceHost, email: string): User | null {
  const trimmed = email.trim();
  if (trimmed === "") return null;
  const existing = getUserByEmail(host.sql, trimmed);
  if (existing) return existing;
  const placeholder = getUserByEmail(host.sql, `owner@${PLACEHOLDER_EMAIL_DOMAIN}`);
  if (!placeholder || placeholder.role !== "owner" || placeholder.deactivated) return null;
  return upsertUser(host, { id: placeholder.id, email: trimmed }, placeholder.id);
}

/** Upsert by id when given, otherwise by email (case-insensitive). */
export function upsertUser(host: WorkspaceHost, input: UpsertUserInput, actor: string | Actor): User {
  const { before, after } = host.runTurn(toActor(actor), (t) => applyUserUpsert(host.sql, t, input));
  if (before === null) return after;
  // Crossing member <-> owner/admin changes everything this user may see,
  // automation rules included. The user delta cannot express that, so replay
  // from any earlier seq is invalid and their open sockets resync.
  if (isPrivilegedRole(before.role) !== isPrivilegedRole(after.role)) {
    bumpResyncFloor(host.sql, host.maxSeq());
    if (!after.deactivated) {
      for (const ws of socketsFor(host.ctx, after.id)) sendWs(ws, { type: "resync" });
    }
  }
  // The Worker refuses a deactivated user at upgrade, but a socket that is
  // already open would otherwise keep streaming deltas indefinitely.
  if (after.deactivated) {
    for (const ws of socketsFor(host.ctx, after.id)) closeSocket(ws, 1008, "user deactivated");
  }
  return after;
}

const isPlaceholderEmail = (email: string): boolean => email.endsWith(`@${PLACEHOLDER_EMAIL_DOMAIN}`);

function insertNewUser(sql: SqlStorage, t: Turn, email: string, input: UpsertUserInput): User {
  const user: User = {
    id: input.id ?? id("us_"),
    email,
    name: input.name ?? email,
    role: input.role ?? "member",
    deactivated: input.deactivated ?? false,
    createdAt: t.now,
  };
  sql.exec(
    `INSERT INTO users (id, email, name, role, deactivated, created_at, needs_email_update)
     VALUES (?, ?, ?, ?, ?, ?, ?)`,
    user.id,
    user.email,
    user.name,
    user.role,
    Number(user.deactivated),
    user.createdAt,
    Number(isPlaceholderEmail(email))
  );
  t.emit("create", "user", user.id, user);
  t.audit("user.create", user.id, { email: user.email, role: user.role });
  return user;
}

function updateExistingUser(sql: SqlStorage, t: Turn, before: User, email: string, input: UpsertUserInput): User {
  const p = new RowPatch();
  if (email !== "" && email.toLowerCase() !== before.email.toLowerCase()) {
    p.set("email", email);
    p.set("needs_email_update", isPlaceholderEmail(email));
  }
  p.setIf(input.name, before.name, "name");
  p.setIf(input.role, before.role, "role");
  p.setIf(input.deactivated, before.deactivated, "deactivated");
  if (p.isEmpty) return before;

  p.update(sql, "users", before.id);
  const after = userById(sql, before.id)!;
  const patch = diffOf(before, after, ["email", "name", "role", "deactivated"]);
  t.emit("update", "user", after.id, patch);
  t.audit("user.update", after.id, patch);
  return after;
}

/** `before` is null for a newly created user, and equals `after` on a no-op. */
function applyUserUpsert(
  sql: SqlStorage,
  t: Turn,
  input: UpsertUserInput
): { before: User | null; after: User } {
  const email = input.email.trim();
  const before = input.id === undefined ? getUserByEmail(sql, email) : userById(sql, input.id);
  const after =
    before === null ? insertNewUser(sql, t, email, input) : updateExistingUser(sql, t, before, email, input);
  return { before, after };
}

/** The key's row, or the error every key mutation gives for an unknown id. */
function requireApiKeyRow(sql: SqlStorage, keyId: string): ApiKeyRow {
  const row = firstRow<ApiKeyRow>(sql, `SELECT ${API_KEY_COLUMNS} FROM api_keys WHERE id = ?`, keyId);
  if (!row) throw new Error(`API key ${keyId} not found.`);
  return row;
}

export function createApiKey(
  host: WorkspaceHost,
  input: CreateApiKeyInput,
  actor: string | Actor
): ApiKey {
  return host.runTurn(toActor(actor), (t) => {
    const { sql } = host;
    if (userById(sql, input.userId) === null) {
      throw new Error(`Cannot create an API key for unknown user ${input.userId}.`);
    }
    const key: ApiKey = {
      id: id("ak_"),
      userId: input.userId,
      name: input.name,
      tokenHash: input.tokenHash,
      createdAt: t.now,
      lastUsedAt: null,
      revokedAt: null,
      canEmailRequesters: false,
    };
    sql.exec(
      `INSERT INTO api_keys (id, user_id, name, token_hash, created_at, last_used_at, revoked_at)
       VALUES (?, ?, ?, ?, ?, NULL, NULL)`,
      key.id,
      key.userId,
      key.name,
      key.tokenHash,
      key.createdAt
    );
    // API keys are not board state: audited, but no delta / broadcast.
    t.audit("api_key.create", key.id, { userId: key.userId, name: key.name });
    return key;
  });
}

export function revokeApiKey(host: WorkspaceHost, keyId: string, actor: string | Actor): { ok: true } {
  return host.runTurn(toActor(actor), (t) => {
    const { sql } = host;
    requireApiKeyRow(sql, keyId);
    sql.exec("UPDATE api_keys SET revoked_at = ? WHERE id = ?", t.now, keyId);
    t.audit("api_key.revoke", keyId, null);
    return { ok: true };
  });
}

/**
 * Allow or stop one key emailing a ticket's requester (see requireEmailReply).
 * Owner or admin, from the app or an api key (there is no switch in the web
 * app); never over MCP. Audited either way.
 */
export function setApiKeyEmailRequesters(
  host: WorkspaceHost,
  keyId: string,
  allowed: boolean,
  actor: string | Actor
): ApiKey {
  return host.runTurn(toActor(actor), (t) => {
    const { sql } = host;
    if (t.actor.via !== "ui" && t.actor.via !== "api") {
      throw new Error("Whether a key may email requesters can't be changed over MCP.");
    }
    if (!isPrivilegedRole(roleOf(sql, t.actor.userId))) {
      throw new Error("Only a workspace owner or admin can change whether a key may email requesters.");
    }
    const row = requireApiKeyRow(sql, keyId);
    if (row.revoked_at !== null) throw new Error(`API key ${keyId} is revoked.`);
    const can_email_requesters = Number(allowed);
    sql.exec("UPDATE api_keys SET can_email_requesters = ? WHERE id = ?", can_email_requesters, keyId);
    // Like create and revoke: audited, not board state, so no delta.
    t.audit("api_key.email_requesters", keyId, { allowed });
    return toApiKey({ ...row, can_email_requesters });
  });
}

export async function wipeSandbox(host: WorkspaceHost): Promise<{ ok: true }> {
  if (!isSandbox(host.env)) {
    throw new Error('wipeSandbox only runs on the sandbox Worker (SANDBOX="true").');
  }
  await host.ctx.storage.deleteAlarm();
  await host.ctx.storage.deleteAll();
  return { ok: true };
}

export function seedSandbox(host: WorkspaceHost, now: number = Date.now()): { ok: true } {
  if (!isSandbox(host.env)) {
    throw new Error('seedSandbox only runs on the sandbox Worker (SANDBOX="true").');
  }
  const owner = ownerId(host.sql);
  if (owner === null) throw new Error("sandbox workspace has no owner to seed as");
  seedSandboxWorkspace(host.sql, owner, now);
  bumpResyncFloor(host.sql, host.maxSeq());
  broadcastWs(host.ctx, { type: "resync" });
  return { ok: true };
}
