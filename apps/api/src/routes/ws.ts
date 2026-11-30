/// <reference types="@cloudflare/workers-types" />
import type { Context } from "hono";
import { resolveAuth } from "../auth.js";
import { workspaceStub } from "../do.js";
import { appHostname, WS_USER_HEADER, type AppEnv } from "../env.js";
import { badRequest, forbidden } from "../errors.js";

/**
 * GET /ws — authenticate, then hand the upgrade straight to the DO.
 *
 * The Worker does not terminate the socket: the DO owns the connection so it can
 * use WebSocket hibernation and broadcast deltas without a hop. All the Worker
 * contributes is identity, passed as the `X-Flow-User-Id` header, which the DO
 * reads in its fetch handler. The header is safe to trust because the Worker is
 * the only path to the DO and it strips any client-supplied copy first.
 */
export async function handleWebSocketUpgrade(c: Context<AppEnv>): Promise<Response> {
  if (c.req.header("Upgrade")?.toLowerCase() !== "websocket") {
    throw badRequest("GET /ws expects an `Upgrade: websocket` request");
  }

  const auth = await resolveAuth(c);

  const origin = c.req.header("Origin");
  if (origin) {
    let originUrl: URL;
    try {
      originUrl = new URL(origin);
    } catch {
      throw forbidden("invalid websocket origin header");
    }
    const host = originUrl.hostname.toLowerCase();
    // Same-origin, judged against the host this request actually arrived on
    // rather than a fixed localhost allowlist. In dev the Vite proxy forwards to
    // localhost:8787, so a localhost origin matches; on the deployed Worker the
    // request host is the real hostname, so a page served from the victim's own
    // localhost — the one way a browser can produce that Origin — no longer
    // gets a socket.
    const selfHost = new URL(c.req.url).hostname.toLowerCase();
    const allowedHost = appHostname(c.env, "").toLowerCase();
    const isAllowed = (allowedHost !== "" && host === allowedHost) || host === selfHost;
    if (!isAllowed) {
      throw forbidden(`cross-origin websocket connection rejected from ${origin}`);
    }
  }

  const headers = new Headers(c.req.raw.headers);
  // Never let a client inject its own identity.
  headers.delete(WS_USER_HEADER);
  headers.set(WS_USER_HEADER, auth.user.id);
  headers.set("X-Flow-Actor-Via", auth.actor.via);
  if (auth.apiKey) headers.set("X-Flow-Api-Key-Id", auth.apiKey.id);

  // `new Request(original, { headers })` keeps the method, the upgrade intent and
  // the webSocket handshake bits intact.
  return workspaceStub(c.env).fetch(new Request(c.req.raw, { headers }));
}
