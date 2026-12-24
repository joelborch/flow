import { DatabaseSync } from "node:sqlite";
import { type Mock, vi } from "vitest";
import {
  type Actor,
  CreateListInput,
  CreateSpaceInput,
  CreateTaskInput,
  type Delta,
  type Role,
  type ServerMsg,
  type UpsertAutomationInput,
} from "@flow/shared";
import type { SideEffectPayload } from "./automation/types.js";
import type { IngestEmailInput } from "./email-intake.js";
import { Workspace } from "./index.js";
import { MIGRATIONS, type MigrationTxn, applyMigrations, runMigrations } from "./schema.js";

/**
 * Node `node:sqlite` adapter implementing the worker `SqlStorage` contract
 * (including `RETURNING`, `raw()`, and `columnNames` for `runReadOnlyQuery`).
 */
export function sqliteStorage(db: DatabaseSync, log?: string[]): SqlStorage {
  const exec = (query: string, ...params: unknown[]): unknown => {
    log?.push(query);
    const returnsRows = /^\s*(SELECT|WITH)/i.test(query) || /RETURNING/i.test(query);
    if (!returnsRows) {
      const result = db.prepare(query).run(...(params as never[])) as { changes?: number | bigint };
      return {
        toArray: () => [],
        one: () => undefined,
        rowsWritten: Number(result.changes ?? 0),
        raw: () => [][Symbol.iterator](),
        columnNames: [],
      };
    }
    const rows = db.prepare(query).all(...(params as never[]));
    return {
      raw: () => {
        const arrays = db.prepare(query);
        arrays.setReturnArrays(true);
        return (arrays.all(...(params as never[])) as unknown as unknown[][])[Symbol.iterator]();
      },
      get columnNames() {
        return db.prepare(query).columns().map((c) => c.name);
      },
      toArray: () => rows,
      one: () => {
        if (rows.length !== 1) throw new Error(`expected 1 row, got ${rows.length}`);
        return rows[0];
      },
    };
  };
  return { exec } as unknown as SqlStorage;
}

/** Savepoint-backed `transactionSync` matching workerd's throws-roll-back contract. */
function savepointTxn(db: DatabaseSync): MigrationTxn & (<T>(fn: () => T) => T) {
  return <T,>(fn: () => T): T => {
    db.prepare("SAVEPOINT _txn").run();
    try {
      const result = fn();
      db.prepare("RELEASE _txn").run();
      return result;
    } catch (err) {
      db.prepare("ROLLBACK TO _txn").run();
      db.prepare("RELEASE _txn").run();
      throw err;
    }
  };
}

interface FakeCtxOptions {
  /** Collects everything handed to waitUntil. */
  pending?: Promise<unknown>[];
  /** Gets a "sync" for each storage.sync(). */
  events?: string[];
  deleteAll?: () => Promise<void>;
  deleteAlarm?: () => Promise<void>;
}

/** Minimal `DurableObjectState` stub over `DatabaseSync` for tests. */
function fakeCtx(db: DatabaseSync, opts: FakeCtxOptions = {}): DurableObjectState {
  const sockets: WebSocket[] = [];
  return {
    id: { toString: () => "do_test" },
    storage: {
      sql: sqliteStorage(db),
      getAlarm: async () => null,
      setAlarm: async () => undefined,
      deleteAll: opts.deleteAll,
      deleteAlarm: opts.deleteAlarm,
      sync: async () => {
        opts.events?.push("sync");
      },
      transactionSync: savepointTxn(db),
    },
    blockConcurrencyWhile: async <T,>(fn: () => Promise<T> | T): Promise<T> => fn(),
    waitUntil: (promise: Promise<unknown>) => {
      opts.pending?.push(promise);
    },
    getWebSockets: () => sockets,
    acceptWebSocket: (ws: WebSocket) => {
      sockets.push(ws);
    },
  } as unknown as DurableObjectState;
}

/** In-memory `R2Bucket` implementing `put`, `list`, and `delete` for backup/cleanup tests. */
export function fakeR2Bucket() {
  const objects = new Map<string, ArrayBuffer>();
  const bucket = {
    async put(key: string, value: ArrayBuffer) {
      objects.set(key, value);
    },
    async list(opts?: { prefix?: string; cursor?: string }) {
      const prefix = opts?.prefix ?? "";
      const keys = [...objects.keys()].filter((key) => key.startsWith(prefix)).sort();
      return { objects: keys.map((key) => ({ key })), truncated: false, cursor: undefined };
    },
    async delete(keys: string | string[]) {
      for (const k of Array.isArray(keys) ? keys : [keys]) objects.delete(k);
    },
  };
  return { bucket: bucket as unknown as R2Bucket, objects };
}

// ---------------------------------------------------------------------------
// The real Workspace class over an in-memory database. `cloudflare:workers` is
// stubbed for every test file in ./vitest-setup.ts.
// ---------------------------------------------------------------------------

type SendBatch = (batch: Array<{ body: unknown }>) => Promise<void>;

interface BootOptions extends FakeCtxOptions {
  /** Boot over existing storage, the way a workspace wakes after an eviction. */
  db?: DatabaseSync;
  env?: Record<string, unknown>;
  sendBatch?: Mock<SendBatch>;
}

/** A workspace holding only what its constructor seeds, plus readers over its storage and queue. */
export function bootWorkspace({
  db = new DatabaseSync(":memory:"),
  env,
  sendBatch = vi.fn<SendBatch>(async () => undefined),
  ...ctxOptions
}: BootOptions = {}) {
  const ctx = fakeCtx(db, ctxOptions);
  const ws = new Workspace(ctx, { SIDE_EFFECTS: { sendBatch }, ...env } as never);

  const rows = <R>(query: string, ...params: SqlStorageValue[]) => db.prepare(query).all(...params) as R[];
  const count = (table: string): number => rows<{ n: number }>(`SELECT COUNT(*) AS n FROM ${table}`)[0]!.n;
  const auditActions = (): string[] =>
    rows<{ action: string }>("SELECT action FROM audit ORDER BY id").map((r) => r.action);
  /** Everything of one kind sent to the side-effects queue so far, in order. */
  const queued = <K extends SideEffectPayload["kind"]>(kind: K) =>
    sendBatch.mock.calls
      .flatMap(([batch]) => batch.map((m) => m.body as SideEffectPayload))
      .filter((p): p is Extract<SideEffectPayload, { kind: K }> => p.kind === kind);

  return { ws, db, ctx, sendBatch, rows, count, auditActions, queued };
}

export const OWNER = "us_owner";

/**
 * bootWorkspace plus the owner, any other `users` by role, and builders that
 * act as the owner unless told otherwise. "us_alice" is Alice, alice@example.com.
 */
export function seedWorkspace({ users = {}, ...options }: BootOptions & { users?: Record<string, Role> } = {}) {
  const h = bootWorkspace(options);
  const { ws } = h;
  for (const [id, role] of Object.entries({ [OWNER]: "owner" as const, ...users })) {
    const name = id.slice("us_".length);
    ws.upsertUser({ id, email: `${name}@example.com`, name: name[0]!.toUpperCase() + name.slice(1), role }, OWNER);
  }

  /** Workspace-visible, although spaces are born private: most tests want everyone in. */
  const space = (name: string) => ws.createSpace(CreateSpaceInput.parse({ name, visibility: "workspace" }), OWNER);
  const list = (spaceId: string, name: string, statuses?: CreateListInput["statuses"]) =>
    ws.createList(CreateListInput.parse({ spaceId, name, statuses }), OWNER);
  const task = (listId: string, title: string, over: Partial<CreateTaskInput> = {}, by: string | Actor = OWNER) =>
    ws.createTask(CreateTaskInput.parse({ listId, title, ...over }), by);
  const makePrivate = (spaceId: string, userIds: string[]) => {
    ws.setSpaceVisibility({ spaceId, visibility: "private" }, OWNER);
    ws.setSpaceMembers({ spaceId, userIds }, OWNER);
  };
  const rule = (input: Pick<UpsertAutomationInput, "scope" | "trigger" | "actions"> & Partial<UpsertAutomationInput>) =>
    ws.upsertAutomation({ name: "test rule", enabled: true, conditions: [], ...input }, OWNER);

  return { ...h, space, list, task, makePrivate, rule };
}

/** Someone acting through `via`, with no API key or automation rule behind them. */
export const actorOf = (userId: string, via: Actor["via"], over: Partial<Actor> = {}): Actor => ({
  userId,
  via,
  apiKeyId: null,
  automationRuleId: null,
  ...over,
});

/** `ids(a)` equals `ids(b)` when both hold the same rows, in any order. */
export const ids = (rows: Array<{ id: string }>): string[] => rows.map((r) => r.id).sort();

/** Runs one scheduled job the way alarm() does. */
export const runJob = (ws: Workspace, kind: string, now = Date.now()) =>
  ws["runJob"]({ id: 1, run_at: now, kind, payload: null, every_ms: 86_400_000 }, now);

/** Builds well-formed, authenticated messages to "support" from pat@clinic.example, each with its own Message-ID. */
export function mailbox() {
  let n = 0;
  return (over: Partial<IngestEmailInput> = {}): IngestEmailInput => {
    n += 1;
    return {
      alias: "support",
      sender: "pat@clinic.example",
      authenticated: true,
      messageId: `m${n}@clinic.example`,
      referenceIds: [],
      task: { title: `Ticket ${n}`, description: `Body ${n}` },
      commentBody: `Reply ${n}`,
      attachments: [],
      ...over,
    };
  };
}

// ---------------------------------------------------------------------------
// WebSockets
// ---------------------------------------------------------------------------

export interface FakeSocket {
  ws: WebSocket;
  frames: ServerMsg[];
  closes: Array<{ code: number; reason: string }>;
}

/** A hibernated-socket stand-in: an identity, a transcript of frames, and its closes. */
export function fakeSocket(userId: string): FakeSocket {
  const frames: ServerMsg[] = [];
  const closes: FakeSocket["closes"] = [];
  const ws = {
    deserializeAttachment: () => ({ userId }),
    serializeAttachment: () => undefined,
    send: (payload: string) => {
      frames.push(JSON.parse(payload) as ServerMsg);
    },
    close: (code: number, reason: string) => {
      closes.push({ code, reason });
    },
  } as unknown as WebSocket;
  return { ws, frames, closes };
}

/** Every delta a socket was sent, live or replayed. */
export const deltasOf = ({ frames }: FakeSocket): Delta[] =>
  frames.flatMap((f) => (f.type === "deltas" ? f.deltas : []));

/** A client (re)connecting with the last seq it holds; the frames are the answer it got. */
export async function hello(ws: Workspace, userId: string, sinceSeq: number | null): Promise<FakeSocket> {
  const socket = fakeSocket(userId);
  await ws.webSocketMessage(socket.ws, JSON.stringify({ type: "hello", sinceSeq }));
  return socket;
}

// ---------------------------------------------------------------------------
// Migrations
// ---------------------------------------------------------------------------

/** Storage with no Workspace on top, for the schema and SQL-level tests. */
export function memoryDb(log?: string[]) {
  const db = new DatabaseSync(":memory:");
  return { db, sql: sqliteStorage(db, log), txn: savepointTxn(db) };
}

/** Storage with every real migration applied. */
export function migratedDb(log?: string[]) {
  const h = memoryDb(log);
  runMigrations(h.sql, h.txn);
  return h;
}

/** Storage as a workspace deployed just before migration `id` left it, and the ids still to apply. */
export function dbBefore(id: string) {
  const h = memoryDb();
  const index = MIGRATIONS.findIndex((m) => m.id === id);
  if (index < 1) throw new Error(`${id} missing from MIGRATIONS`);
  h.sql.exec("CREATE TABLE IF NOT EXISTS _migrations (id TEXT PRIMARY KEY, applied_at INTEGER NOT NULL)");
  applyMigrations(h.sql, MIGRATIONS.slice(0, index), h.txn);
  return { ...h, remaining: MIGRATIONS.slice(index).map((m) => m.id) };
}
