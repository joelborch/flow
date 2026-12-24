// The handoff from the inline <head> script in index.html.
//
// That script opens the WebSocket and sends `hello` before this bundle has been
// fetched, which takes the connection setup (DNS, TLS, the upgrade round trip)
// and the server's snapshot build off the critical path entirely. It parks the
// socket, everything it has received, and whether it managed to send hello, on
// `window.__flowWS`; store/ws.ts adopts that instead of opening a second one.
//
// KEEP THIS SHAPE IN STEP WITH THE INLINE SCRIPT IN index.html.

type EarlyWS = {
  socket: WebSocket;
  /** Frames received before a consumer was attached, oldest first. */
  frames: string[];
  /** True once the early `hello` went out, so ws.ts knows not to repeat it. */
  helloSent: boolean;
  /** Set by ws.ts on adopt; from then on frames go straight through. */
  onframe: ((data: string) => void) | null;
};

/**
 * The early socket, if the inline script ran and its socket is still usable.
 * One handoff only: a later call — a reconnect, or the visibility handler
 * firing while this socket is still CONNECTING — finds nothing, so it opens a
 * socket of its own instead of adopting this one a second time.
 */
export function takeEarlySocket(): EarlyWS | undefined {
  const page = globalThis as { __flowWS?: EarlyWS };
  const early = page.__flowWS;
  const state = early?.socket?.readyState;
  if (state !== WebSocket.OPEN && state !== WebSocket.CONNECTING) return undefined;
  delete page.__flowWS;
  return early;
}
