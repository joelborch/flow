import { Hono } from "hono";
import { z } from "zod";
import { CreateListInput, Id, type List } from "@flow/shared";
import { isAdminRole, requireAdmin, requireAuth } from "../auth.js";
import { workspace, type WorkspaceApi } from "../do.js";
import type { AppEnv } from "../env.js";
import { idParam, notFound, readInput } from "../errors.js";

export const listRoutes = new Hono<AppEnv>();

const UpdateListBody = z.object({
  name: z.string().min(1).optional(),
  position: z.number().optional(),
  archived: z.boolean().optional(),
  /** Move the list to another space. */
  spaceId: Id.optional(),
  /**
   * Inbound intake control. `"rotate"` has the DO mint a fresh token, returned
   * once in this response; `null` disables intake; omitted leaves it alone.
   * The token is generated inside the DO so the plaintext exists in exactly one
   * place and is written in the same turn that records it.
   */
  inboundToken: z.union([z.literal("rotate"), z.null()]).optional(),
});

/**
 * The DO already nulls inboundToken on every snapshot list; dropping the key
 * outright keeps the response free of a credential-named field.
 */
export function withoutInboundToken({ inboundToken: _, ...list }: List): Omit<List, "inboundToken"> {
  return list;
}

/**
 * The list's intake token, null when intake is off. Snapshots never carry it,
 * so this is the dedicated secret read.
 */
async function readInboundToken(ws: WorkspaceApi, listId: string): Promise<string | null> {
  return (await ws.getListWithSecrets(listId))?.inboundToken ?? null;
}

listRoutes.get("/lists", async (c) => {
  const auth = requireAuth(c);
  const spaceId = c.req.query("spaceId");
  // Filtered snapshot: lists in private spaces the caller is not a member of
  // never appear, so no extra check is needed here.
  const snapshot = await workspace(c.env).getSnapshot(auth.user.id);
  const lists = spaceId ? snapshot.lists.filter((l) => l.spaceId === spaceId) : snapshot.lists;
  return c.json({ lists: lists.map(withoutInboundToken) });
});

listRoutes.get("/lists/:listId", async (c) => {
  const auth = requireAuth(c);
  const listId = idParam(c, "listId");
  const ws = workspace(c.env);
  const snapshot = await ws.getSnapshot(auth.user.id);
  const list = snapshot.lists.find((l) => l.id === listId);
  if (!list) throw notFound(`no list ${listId}`);

  const inboundToken = await readInboundToken(ws, listId);
  const safe = withoutInboundToken(list);
  return c.json({
    // The plaintext token is for admins only.
    list: isAdminRole(auth.user.role) ? { ...safe, inboundToken } : safe,
    inboundEnabled: inboundToken !== null,
    tasks: snapshot.tasks.filter((t) => t.listId === listId),
  });
});

listRoutes.post("/lists", async (c) => {
  const auth = requireAdmin(c);
  const input = await readInput(c, CreateListInput);
  const list = await workspace(c.env).createList(input, auth.actor);
  // A fresh list has no intake token; say so explicitly rather than letting the
  // field's absence be read as "unknown".
  return c.json({ ...list, inboundToken: null }, 201);
});

listRoutes.patch("/lists/:listId", async (c) => {
  const auth = requireAdmin(c);
  const listId = idParam(c, "listId");
  const { inboundToken, ...patch } = await readInput(c, UpdateListBody);
  const ws = workspace(c.env);

  // Intake is a separate DO mutation from the list's own fields, because it
  // mints a credential and audits differently.
  let minted: string | null = null;
  if (inboundToken !== undefined) {
    const enabled = inboundToken === "rotate";
    minted = (await ws.setListInboundToken({ listId, enabled }, auth.actor)).inboundToken;
  }

  const list =
    Object.keys(patch).length > 0
      ? await ws.updateList({ listId, ...patch }, auth.actor)
      : (await ws.getSnapshot(auth.user.id)).lists.find((l) => l.id === listId);
  if (!list) throw notFound(`no list ${listId}`);

  // Intake state comes from what this request just did, or from the secret
  // read when it left intake alone.
  const current = inboundToken !== undefined ? minted : await readInboundToken(ws, listId);
  return c.json({
    list: withoutInboundToken(list),
    inboundEnabled: current !== null,
    // Shown exactly once, on rotation, so it can be pasted into Gleap.
    ...(minted !== null
      ? {
          inboundToken: minted,
          inboundUrl: `https://${c.env.APP_HOSTNAME}/api/inbound/${listId}`,
          warning: "This inbound token is shown only once.",
        }
      : {}),
  });
});

listRoutes.delete("/lists/:listId", async (c) => {
  const auth = requireAdmin(c);
  const listId = idParam(c, "listId");
  await workspace(c.env).deleteList(listId, auth.actor);
  return c.json({ ok: true, deleted: listId });
});
