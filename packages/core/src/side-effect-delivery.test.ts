import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { Action } from "@flow/shared";
import {
  SIDE_EFFECTS_BATCH_BYTES,
  SIDE_EFFECTS_MESSAGE_BYTES,
  TRUNCATION_MARKER,
  chunkSideEffects,
  fitSideEffect,
  sideEffectBytes,
} from "./side-effect-size.js";
import { OWNER, seedWorkspace } from "./testkit.js";

// ---------------------------------------------------------------------------
// Delivery-failure visibility (hardening-round-2):
//   1. flush() chunks SIDE_EFFECTS.sendBatch calls at 100 messages AND ~200KB
//      of UTF-8 JSON (Queues caps a call at 100 msgs/256KB), and fits every
//      message under the 128KB per-message cap first by truncating long
//      content strings, so neither limit makes sendBatch reject a whole chunk.
//      A payload that can't be fitted, or a chunk sendBatch still rejects,
//      gets an ok:false run-log row for each automation message in it.
//   2. recordDeliveryFailure appends an ok:false automation_runs row,
//      correcting the ok:true "queued" row the engine wrote at enqueue time.
//
// The queue mock enforces the real limits (strictSendBatch below) instead of
// accepting anything, so a chunking regression fails here rather than in prod.
// ---------------------------------------------------------------------------

/** Cloudflare Queues' real limits, as documented. */
const QUEUE_MESSAGE_LIMIT = 128 * 1024;
const QUEUE_BATCH_LIMIT = 256 * 1024;
const QUEUE_BATCH_MESSAGES = 100;

const HOOK_URL = "https://example.com/hook";
const BLAKE = "us_blake";

const utf8Bytes = (value: unknown): number =>
  new TextEncoder().encode(JSON.stringify(value)).byteLength;

/**
 * A sendBatch that rejects the whole call the way Queues does: any message
 * over 128KB, more than 100 messages, or more than 256KB in total. Bodies are
 * measured as UTF-8 JSON, which is what the default `json` content type sends.
 */
function strictSendBatch() {
  return vi.fn(async (batch: Array<{ body: unknown }>) => {
    if (batch.length > QUEUE_BATCH_MESSAGES) {
      throw new Error(`sendBatch: ${batch.length} messages exceeds ${QUEUE_BATCH_MESSAGES}`);
    }
    let total = 0;
    for (const { body } of batch) {
      const bytes = utf8Bytes(body);
      if (bytes > QUEUE_MESSAGE_LIMIT) {
        throw new Error(`sendBatch: a ${bytes}-byte message exceeds ${QUEUE_MESSAGE_LIMIT}`);
      }
      total += bytes;
    }
    if (total > QUEUE_BATCH_LIMIT) {
      throw new Error(`sendBatch: ${total} bytes exceeds ${QUEUE_BATCH_LIMIT}`);
    }
  });
}

const mute = (method: "error" | "warn") => vi.spyOn(console, method).mockImplementation(() => undefined);

afterEach(() => {
  vi.restoreAllMocks();
});

/** All copies are the same prefix of `original` plus the marker, never cut inside a surrogate pair. */
function expectTruncated(copies: string[], original: string): void {
  for (const copy of copies) {
    expect(copy.endsWith(TRUNCATION_MARKER)).toBe(true);
    const kept = copy.slice(0, -TRUNCATION_MARKER.length);
    expect(original.startsWith(kept)).toBe(true);
    expect(kept).not.toMatch(/[\uD800-\uDBFF]$/);
  }
  expect(new Set(copies).size).toBe(1);
}

function freshWorkspace(sendBatch = strictSendBatch()) {
  const pending: Promise<unknown>[] = [];
  const h = seedWorkspace({ sendBatch, pending, users: { [BLAKE]: "admin" } });
  const list = h.list(h.space("Space").id, "List");
  const scope = { kind: "list" as const, listId: list.id };
  /** Wait for every waitUntil'd sendBatch (and its failure handling). */
  const settle = async (): Promise<void> => {
    while (pending.length > 0) await Promise.all(pending.splice(0));
  };
  return { ...h, list, scope, settle };
}

describe("flush: chunked sendBatch", () => {
  it("never calls sendBatch for a turn with no side effects", async () => {
    const { list, task, sendBatch, settle } = freshWorkspace();
    task(list.id, "Quiet");
    await settle();
    expect(sendBatch).not.toHaveBeenCalled();
  });

  it("splits a turn that enqueues 250 side effects into 3 sendBatch calls", async () => {
    const { ws, list, scope, task, rule, sendBatch, settle } = freshWorkspace();
    rule({
      scope,
      trigger: { kind: "status_changed", to: ["In Progress"] },
      actions: [{ kind: "call_webhook", url: HOOK_URL, secret: null }],
    });
    const taskIds = Array.from({ length: 250 }, (_, i) => task(list.id, `Task ${i}`).id);
    sendBatch.mockClear();

    // Bypasses the route-level BulkUpdateInput.max(200) — the DO method
    // itself has no such cap, and the point here is one runTurn/flush cycle
    // enqueueing more than Queues' 100-message sendBatch limit.
    ws.bulkUpdate({ updates: taskIds.map((taskId) => ({ taskId, status: "In Progress" })) }, OWNER);
    await settle();

    expect(sendBatch.mock.calls.map(([batch]) => batch.length)).toEqual([100, 100, 50]);
    // The strict mock rejects anything the real queue would; none were.
    for (const result of sendBatch.mock.results) {
      await expect(result.value).resolves.toBeUndefined();
    }
  });
});

describe("flush: Queues' 128KB per-message cap", () => {
  // A Gleap-sized bug report: long, multi-line, quoted and not pure ASCII, so
  // UTF-16 length, UTF-8 bytes and JSON-escaped bytes all disagree.
  const gleapDescription = (minChars: number): string => {
    const line =
      'Steps: tap “Save” → spinner never stops; console: "TypeError: x is undefined" \\ 🐛\n';
    return line.repeat(Math.ceil(minChars / line.length));
  };

  /** A task with a webhook rule and an email rule on reassignment; `reassign` hands it to Blake. */
  async function assigneeChangeSetup({
    url = HOOK_URL,
    sendBatch,
  }: { url?: string; sendBatch?: ReturnType<typeof strictSendBatch> } = {}) {
    const h = freshWorkspace(sendBatch);
    const onReassign = (action: Action) =>
      h.rule({ scope: h.scope, trigger: { kind: "assignee_changed" }, actions: [action] });
    const webhookRule = onReassign({ kind: "call_webhook", url, secret: "s3cret" });
    const emailRule = onReassign({
      kind: "send_email",
      to: ["ops@example.com"],
      subject: "Reassigned: {{task.title}}",
      body: "{{task.title}} changed hands.",
    });
    const task = h.task(h.list.id, "Gleap #4521");
    await h.settle();
    h.sendBatch.mockClear();

    const reassign = async (description?: string) => {
      h.ws.updateTask({ taskId: task.id, assigneeId: BLAKE, description }, OWNER);
      await h.settle();
    };
    /** Rule ids of the one batch the reassignment sent, which the queue accepted. */
    const sentRuleIds = async () => {
      expect(h.sendBatch).toHaveBeenCalledTimes(1);
      await expect(h.sendBatch.mock.results[0]?.value).resolves.toBeUndefined();
      return h.sendBatch.mock.calls[0]![0].map((m) => (m.body as { ruleId: string }).ruleId).sort();
    };
    const deliveryFailures = () =>
      h
        .rows<{ rule_id: string; results: string }>(
          "SELECT rule_id, results FROM automation_runs WHERE trigger = 'delivery_failure'"
        )
        .map((r) => ({ ruleId: r.rule_id, results: JSON.parse(r.results) as unknown }));
    return { ...h, task, webhookRule, emailRule, reassign, sentRuleIds, deliveryFailures };
  }

  it("truncates a webhook that carries a ~36KB description 4 times, so the emails batched with it still go out", async () => {
    const s = await assigneeChangeSetup();
    const description = gleapDescription(36_000);
    // Four copies of this are well over 128KB, but far under the old 200KB
    // chunk budget, which is how it used to ride along with (and sink) the
    // notification emails in the same sendBatch.
    expect(4 * utf8Bytes(description)).toBeGreaterThan(QUEUE_MESSAGE_LIMIT);

    await s.reassign(description);

    // The rule webhook, the rule email and Blake's "assigned to you" email.
    expect(await s.sentRuleIds()).toEqual([s.webhookRule.id, s.emailRule.id, "notify:assigned_to_me"].sort());
    expect(s.queued("email").map((p) => p.ruleId).sort()).toEqual([s.emailRule.id, "notify:assigned_to_me"].sort());

    const [hook] = s.queued("webhook");
    if (!hook) throw new Error("expected the webhook message");
    expect(utf8Bytes(hook)).toBeLessThanOrEqual(SIDE_EFFECTS_MESSAGE_BYTES);
    // Routing is untouched; the envelope keeps every key receivers read.
    expect(hook).toMatchObject({ ruleId: s.webhookRule.id, url: HOOK_URL, secret: "s3cret", taskId: s.task.id });
    expect(Object.keys(hook.body).sort()).toEqual(["delta", "event", "payload", "task", "truncated", "workspace"]);
    expect(hook.body).toMatchObject({
      truncated: true,
      task: { id: s.task.id, title: "Gleap #4521" },
      payload: { name: "Gleap #4521" },
      delta: { data: { assigneeId: BLAKE } },
    });
    const envelope = hook.body as unknown as {
      delta: { data: { description: string } };
      task: { description: string };
      payload: { description: string; text_content: string };
    };
    expectTruncated(
      [
        envelope.delta.data.description,
        envelope.task.description,
        envelope.payload.description,
        envelope.payload.text_content,
      ],
      description
    );
    expect(envelope.task.description.length - TRUNCATION_MARKER.length).toBeGreaterThan(20_000);
    expect(s.deliveryFailures()).toEqual([]);
  });

  it("records an ok:false run for a payload that cannot fit even after truncation, and sends the rest", async () => {
    mute("error");
    // The url is routing, never truncated; a 130KB one can't be made to fit.
    const s = await assigneeChangeSetup({ url: `https://example.com/${"a".repeat(130 * 1024)}` });
    await s.reassign();

    expect(await s.sentRuleIds()).toEqual([s.emailRule.id, "notify:assigned_to_me"].sort());
    expect(s.deliveryFailures()).toEqual([
      {
        ruleId: s.webhookRule.id,
        results: [
          expect.objectContaining({
            action: "call_webhook",
            ok: false,
            detail: expect.stringMatching(/not sent: payload is \d+ bytes even after truncation/),
          }),
        ],
      },
    ]);
  });

  it("records ok:false runs for the automation messages in a chunk sendBatch rejects, not for notifications", async () => {
    mute("error");
    const s = await assigneeChangeSetup({
      sendBatch: strictSendBatch().mockRejectedValue(new Error("Queue sendBatch failed: 500")),
    });
    await s.reassign();

    const failures = s.deliveryFailures();
    // The notification has no rule to log against.
    expect(failures.map((f) => f.ruleId).sort()).toEqual([s.webhookRule.id, s.emailRule.id].sort());
    for (const { results } of failures) {
      expect(results).toEqual([
        expect.objectContaining({
          ok: false,
          detail: expect.stringContaining("queue rejected the batch (Queue sendBatch failed: 500)"),
        }),
      ]);
    }
  });
});

describe("chunkSideEffects: byte-aware chunking", () => {
  const email = (body: string, to: string[] = ["a@example.com"]) => ({
    kind: "email" as const,
    to,
    cc: [],
    bcc: [],
    subject: "s",
    body,
    ruleId: "ar_1",
    taskId: "tk_1",
  });

  /** Every chunk must be one call the real queue would accept. */
  async function expectQueueAccepts(chunks: unknown[][]): Promise<void> {
    const send = strictSendBatch();
    for (const chunk of chunks) {
      await expect(send(chunk.map((body) => ({ body })))).resolves.toBeUndefined();
    }
  }

  it("splits 250 small messages at the 100-message cap", async () => {
    const chunks = chunkSideEffects(Array.from({ length: 250 }, (_, i) => email(`m${i}`)));
    expect(chunks.map((c) => c.length)).toEqual([100, 100, 50]);
    await expectQueueAccepts(chunks);
  });

  it("budgets batches in UTF-8 bytes, not UTF-16 length", async () => {
    // 35k "é" is 35k UTF-16 units but 70k UTF-8 bytes: only 2 fit per 200KB
    // chunk. Measured by .length, 5 would have been packed into one 350KB call.
    const chunks = chunkSideEffects(Array.from({ length: 10 }, () => email("é".repeat(35_000))));
    expect(chunks.map((c) => c.length)).toEqual([2, 2, 2, 2, 2]);
    for (const chunk of chunks) {
      expect(chunk.reduce((n, m) => n + utf8Bytes(m), 0)).toBeLessThanOrEqual(SIDE_EFFECTS_BATCH_BYTES);
    }
    await expectQueueAccepts(chunks);
  });

  it("truncates an oversized email body to fit instead of attempting it whole", async () => {
    const warn = mute("warn");
    const oversize = email("x".repeat(200 * 1024));
    const chunks = chunkSideEffects([email("small-1"), oversize, email("small-2")]);
    const flat = chunks.flat();
    // Nothing dropped, order preserved, the big one shrunk to fit.
    expect(flat.map((m) => m.body.slice(0, 7))).toEqual(["small-1", "xxxxxxx", "small-2"]);
    const shrunk = flat[1]!;
    expect(shrunk).not.toBe(oversize);
    expect(shrunk.body.endsWith(TRUNCATION_MARKER)).toBe(true);
    expect(shrunk.to).toEqual(["a@example.com"]);
    expect(utf8Bytes(shrunk)).toBeLessThanOrEqual(SIDE_EFFECTS_MESSAGE_BYTES);
    expect(warn).toHaveBeenCalledTimes(1);
    await expectQueueAccepts(chunks);
  });

  it("leaves out a payload that can't be fitted and reports it to onUndeliverable", async () => {
    const error = mute("error");
    // Recipients are routing and never truncated: 6,000 of them can't fit.
    const unfittable = email("hi", Array.from({ length: 6_000 }, (_, i) => `person-${i}@example.com`));
    const onUndeliverable = vi.fn();
    const chunks = chunkSideEffects([email("small-1"), unfittable, email("small-2")], onUndeliverable);
    expect(chunks.flat().map((m) => m.body)).toEqual(["small-1", "small-2"]);
    expect(onUndeliverable).toHaveBeenCalledTimes(1);
    const [payload, bytes] = onUndeliverable.mock.calls[0]!;
    expect(payload).toBe(unfittable);
    expect(bytes).toBeGreaterThan(QUEUE_MESSAGE_LIMIT);
    expect(error).toHaveBeenCalledTimes(1);
    await expectQueueAccepts(chunks);
  });
});

describe("fitSideEffect", () => {
  // Every character class whose JSON cost differs: quotes and backslashes
  // (2 bytes), newlines/tabs (2), other control chars (6), 2- and 3-byte
  // UTF-8, and astral-plane emoji (4).
  const nasty = 'a"b\\c\nd\te\u0001fé→🐛 ';
  const webhook = (description: string) => ({
    kind: "webhook" as const,
    url: HOOK_URL,
    secret: "s3cret",
    ruleId: "ar_1",
    taskId: "tk_1",
    body: {
      event: "task.created",
      delta: {
        seq: 7,
        op: "create",
        entity: "task",
        id: "tk_1",
        data: { id: "tk_1", title: "Bug", description },
        actorUserId: "us_1",
        at: 1,
      },
      task: { id: "tk_1", title: "Bug", description, tags: ["gleap"] },
      payload: { id: "tk_1", name: "Bug", description, text_content: description },
      workspace: "flow.example.com",
    },
  });

  it("returns a payload under the budget unchanged", () => {
    const small = webhook("short");
    expect(fitSideEffect(small).payload).toBe(small);
    expect(small).toEqual(webhook("short"));
  });

  it("cuts every copy to one shared cap that fills the budget, and the result round-trips as JSON", () => {
    const description = nasty.repeat(Math.ceil(40_000 / nasty.length));
    const original = webhook(description);
    expect(sideEffectBytes(original)).toBeGreaterThan(QUEUE_MESSAGE_LIMIT);

    const { payload, bytes } = fitSideEffect(original);
    if (payload === null) throw new Error("expected the webhook to be fitted");
    expect(bytes).toBe(utf8Bytes(payload));
    expect(bytes).toBeLessThanOrEqual(SIDE_EFFECTS_MESSAGE_BYTES);
    // Not over-truncated: the shared cap leaves only char-boundary slack.
    expect(bytes).toBeGreaterThan(SIDE_EFFECTS_MESSAGE_BYTES - 64);
    expect(JSON.parse(JSON.stringify(payload))).toEqual(payload);

    const { delta, task, payload: legacy } = payload.body;
    expectTruncated([delta.data.description, task.description, legacy.description, legacy.text_content], description);
    // Short fields and routing survive intact; the original is not mutated.
    expect(payload).toMatchObject({
      url: HOOK_URL,
      secret: "s3cret",
      body: { truncated: true, task: { title: "Bug", tags: ["gleap"] } },
    });
    expect(original).toEqual(webhook(description));
  });
});

describe("recordDeliveryFailure", () => {
  let ws: ReturnType<typeof freshWorkspace>["ws"];

  beforeEach(() => {
    ({ ws } = freshWorkspace());
  });

  it.each([
    ["webhook", "call_webhook"],
    ["email", "send_email"],
  ] as const)("appends an ok:false automation_runs row for a failed %s, recorded as %s", (kind, action) => {
    const subject = { ruleId: "ar_1", taskId: "tk_1" };
    const detail = "https://example.com returned 410: gone";
    expect(ws.recordDeliveryFailure({ ...subject, kind, detail })).toEqual({ ok: true });
    expect(ws.listAutomationRuns(subject)).toEqual([
      expect.objectContaining({
        trigger: "delivery_failure",
        results: [{ action, ok: false, dryRun: false, detail }],
      }),
    ]);
  });

  it("never throws even if the underlying write fails", () => {
    const brokenSql = {
      exec: () => {
        throw new Error("SQLITE_BUSY");
      },
    } as unknown as SqlStorage;
    // @ts-expect-error -- reaching into a private field to simulate a storage
    // failure; the method must swallow it rather than crash the caller.
    ws.sql = brokenSql;
    expect(() =>
      ws.recordDeliveryFailure({ ruleId: "ar_3", taskId: "tk_3", kind: "webhook", detail: "x" })
    ).not.toThrow();
  });
});
