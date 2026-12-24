import { Hono } from "hono";
import {
  NotificationPrefPatch,
  type NotificationPref,
  type NotificationSettings,
  type User,
} from "@flow/shared";
import { requireAuth } from "../auth.js";
import { workspace } from "../do.js";
import type { AppEnv } from "../env.js";
import { parseOrThrow, readJson } from "../errors.js";

export const meRoutes = new Hono<AppEnv>();

/** Who am I, and how did I get here. Agents use this to confirm impersonation. */
meRoutes.get("/me", (c) => {
  const auth = requireAuth(c);
  return c.json({
    user: auth.user,
    via: auth.actor.via,
    apiKey: auth.apiKey ? { id: auth.apiKey.id, name: auth.apiKey.name } : null,
  });
});

/** The whole board in one shot. WS clients get this via the DO instead. */
meRoutes.get("/snapshot", async (c) => {
  const auth = requireAuth(c);
  // Filtered to what this caller may see: private spaces they are not a member
  // of, and every list, task and subtask under them, are simply not here.
  return c.json(await workspace(c.env).getSnapshot(auth.user.id));
});

/** Workspace members, for assignee pickers. */
meRoutes.get("/users", async (c) => {
  requireAuth(c);
  return c.json({ users: await workspace(c.env).listUsers() });
});

/**
 * Notification preferences are strictly self-service: both routes act on the
 * calling user's own prefs, never another user's. There is deliberately no
 * userId in the path — the identity comes from the authenticated caller.
 */
const settingsFor = (user: User, prefs: NotificationPref): NotificationSettings => ({
  userId: user.id,
  email: user.email || null,
  prefs,
});

/** The prefs the caller has set (or the defaults), plus their derived email. */
meRoutes.get("/notifications/prefs", async (c) => {
  const { user } = requireAuth(c);
  return c.json(settingsFor(user, await workspace(c.env).getNotificationPrefs(user.id)));
});

/** Patch any subset of the booleans; the response is the full merged set. */
meRoutes.put("/notifications/prefs", async (c) => {
  const { user } = requireAuth(c);
  const patch = parseOrThrow(NotificationPrefPatch, await readJson(c), "notification prefs");
  return c.json(settingsFor(user, await workspace(c.env).setNotificationPrefs(user.id, patch)));
});
