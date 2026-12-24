import { Hono } from "hono";
import { ListHandoffsInput, ReplyHandoffInput, RequestHandoffInput } from "@flow/shared";
import { requireAuth } from "../auth.js";
import { workspace } from "../do.js";
import type { AppEnv } from "../env.js";
import { idParam, parseOrThrow, readInput } from "../errors.js";
import { csvParam, definedOnly, numberParam } from "./query-params.js";

/**
 * Agent handoffs: one person's agent files a request for a teammate's agent.
 * A handoff is an ordinary task (assigned to the recipient, tagged "handoff")
 * plus a `handoff` object, and replies are ordinary comments.
 *
 * Open to every member. Who may move a handoff to which state is the DO's call,
 * not this file's: the recipient may set any state, the requester may only
 * decline (or hand a needs_input handoff back by replying), owners and admins
 * may do anything. The DO's refusal reaches the caller as its own sentence.
 */
export const handoffRoutes = new Hono<AppEnv>();

/**
 * `?direction=incoming|outgoing&states=a,b&limit=n` -> `ListHandoffsInput`.
 * `states` may be repeated or comma-separated, and `state` is accepted for it,
 * since an unknown param is silently ignored and would otherwise quietly fall
 * back to the open states.
 */
export function listHandoffsInputFromQuery(url: URL): unknown {
  const q = url.searchParams;
  return definedOnly({
    direction: q.get("direction")?.trim() || undefined,
    states: csvParam(q, "states", "state"),
    limit: numberParam(q, "limit"),
  });
}

handoffRoutes.post("/handoffs", async (c) => {
  const auth = requireAuth(c);
  const input = await readInput(c, RequestHandoffInput);
  const task = await workspace(c.env).requestHandoff(input, auth.actor);
  return c.json({ task }, 201);
});

handoffRoutes.get("/handoffs", async (c) => {
  const auth = requireAuth(c);
  const input = parseOrThrow(
    ListHandoffsInput,
    listHandoffsInputFromQuery(new URL(c.req.url)),
    "handoff query params"
  );
  return c.json({ tasks: await workspace(c.env).listHandoffs(input, auth.actor) });
});

handoffRoutes.post("/tasks/:taskId/handoff", async (c) => {
  const auth = requireAuth(c);
  const taskId = idParam(c, "taskId");
  const input = await readInput(c, ReplyHandoffInput, { taskId });
  return c.json(await workspace(c.env).replyHandoff(input, auth.actor));
});
