// WebSocket transport. One socket, hello/snapshot/deltas, exponential-backoff
// reconnect. The board never refetches: a gap the server cannot replay comes
// back as `resync`, which we answer by reconnecting from seq null.
//
// The first socket of a page load is usually not opened here at all — the inline
// script in index.html opens it and sends `hello` while the bundle is still
// downloading, and we adopt it below.
import type { ClientMsg, ServerMsg } from "@flow/shared";
import { api } from "../lib/api.js";
import { reconcileBootUser } from "../lib/boot-cache.js";
import { DEMO, setDemoSource } from "../lib/demo.js";
import { setupNeeded } from "../lib/setup.js";
import { devSnapshot } from "../lib/dev-snapshot.js";
import { takeEarlySocket } from "../lib/early-ws.js";
import { toast } from "../lib/toast.js";
import { applyDeltas, hydrate, invalidateBootCache, scheduleBootCacheFlush } from "./apply.js";
import { connected, hydrated, lastSeq, me, setSeq, subtasks, taskIndex, users } from "./state.js";

const PING_MS = 25_000;
const MAX_BACKOFF_MS = 20_000;

let socket: WebSocket | null = null;
let pingTimer: ReturnType<typeof setInterval> | undefined;
let retryTimer: ReturnType<typeof setTimeout> | undefined;
let attempt = 0;
/** Resolves connect(); every outcome after the first is a no-op. */
let settle: (() => void) | undefined;
let connecting: Promise<void> | null = null;

function send(msg: ClientMsg): void {
  if (socket?.readyState === WebSocket.OPEN) socket.send(JSON.stringify(msg));
}

/** DEV convenience: a workable board when no Worker is running. */
function devFallback(): void {
  if (!import.meta.env.DEV || hydrated.value) return;
  hydrate(devSnapshot());
  me.value ??= users.value[0] ?? null;
  toast("Offline — showing sample data", "info", 4000);
}

function scheduleReconnect(): void {
  // No sign-in on this deploy yet (lib/setup.ts): every attempt would fail.
  if (setupNeeded.value) return;
  const delay = Math.min(MAX_BACKOFF_MS, 400 * 2 ** attempt) * (0.7 + Math.random() * 0.6);
  attempt++;
  retryTimer = setTimeout(open, delay);
}

function handle(msg: ServerMsg): void {
  switch (msg.type) {
    case "snapshot":
      hydrate(msg.snapshot);
      return;
    case "deltas":
      // A replay only makes sense on top of entities we hold. If the boot cache
      // was rejected after the early script already asked for one, drop it and
      // wait for the snapshot the corrective hello asked for.
      if (hydrated.value) applyDeltas(msg.deltas);
      return;
    case "resync":
      setSeq(null);
      hydrated.value = false;
      // The stored board is exactly the state the server just refused to replay
      // from, so it must not seed the next load either.
      invalidateBootCache();
      socket?.close();
  }
}

function onMessageData(data: unknown): void {
  if (typeof data !== "string") return;
  try {
    handle(JSON.parse(data) as ServerMsg);
  } catch {
    /* ignore malformed frames rather than tearing down the socket */
  }
}

function onOpen(helloAlreadySent: boolean): void {
  attempt = 0;
  connected.value = true;
  // Only replay from a seq we still hold entities for; a page that could not
  // restore its cache has an empty index and must ask for a full snapshot.
  //
  // The early script sends its own optimistic hello from the cached seq. When
  // that guess turns out wrong — a bumped schema stamp, a corrupt record — we
  // are not hydrated here, and one corrective hello asks for the snapshot the
  // server would otherwise not have sent.
  if (!helloAlreadySent || !hydrated.value) {
    send({ type: "hello", sinceSeq: hydrated.value ? lastSeq.value : null });
  }
  pingTimer = setInterval(() => send({ type: "ping" }), PING_MS);
  settle?.();
}

function onClose(): void {
  connected.value = false;
  clearInterval(pingTimer);
  socket = null;
  devFallback();
  settle?.();
  scheduleReconnect();
}

/** Take over the socket index.html opened, if it is still usable, or open one. */
function open(): void {
  const early = takeEarlySocket();
  let ws: WebSocket;
  try {
    ws = early?.socket ?? new WebSocket(`${location.protocol === "https:" ? "wss:" : "ws:"}//${location.host}/ws`);
  } catch {
    onClose();
    return;
  }
  socket = ws;

  const ready = (): void => {
    onOpen(early?.helloSent ?? false);
    if (!early) return;
    // Buffered frames first, through the normal handler and in order, then take
    // over the pipe. Both steps run in one synchronous block, so no frame can
    // slip past in between.
    for (const frame of early.frames.splice(0)) onMessageData(frame);
    early.onframe = onMessageData;
  };

  // No `error` listener: `close` always follows.
  ws.addEventListener("close", onClose);
  if (!early) ws.addEventListener("message", (ev) => onMessageData(ev.data));
  if (ws.readyState === WebSocket.OPEN) ready();
  else ws.addEventListener("open", ready);
}

/**
 * Open the live connection. Resolves on the first outcome (connected, or failed
 * and fell back) so the caller can render immediately either way.
 */
export function connect(): Promise<void> {
  // bootDemo() already did everything a connection would.
  if (DEMO) return Promise.resolve();
  if (connecting) return connecting;
  connecting = new Promise<void>((resolve) => {
    settle = resolve;
    open();
  });
  void api
    .me()
    .then((user) => {
      // A cached board belongs to whoever was signed in when it was written.
      // If that is no longer this person, reconcileBootUser wipes and reloads.
      if (reconcileBootUser(user)) return;
      me.value = user;
      // The identity is what the boot cache is keyed on, so a board hydrated
      // before /api/me answered can only be persisted now.
      scheduleBootCacheFlush();
    })
    .catch(() => {
      if (import.meta.env.DEV) me.value ??= users.value[0] ?? null;
    });
  document.addEventListener("visibilitychange", () => {
    if (document.visibilityState !== "visible" || connected.value) return;
    attempt = 0;
    clearTimeout(retryTimer);
    open();
  });
  return connecting;
}

/**
 * Demo build: no Worker, no socket. main.tsx calls this before the first
 * render, so even a deep-linked task panel's first detail read finds the
 * board: always a fresh sample board (a boot cache from an earlier visit
 * would have stale dates), the first user signed in, and reads answered from
 * the board through lib/demo.ts.
 */
export function bootDemo(): void {
  hydrate(devSnapshot());
  setDemoSource({
    task: (taskId) => taskIndex.get(taskId),
    subtasks: (taskId) => subtasks.value.get(taskId) ?? [],
    users: () => users.value,
  });
  me.value = users.value[0] ?? null;
  connected.value = true;
}
