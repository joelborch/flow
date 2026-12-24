import { beforeEach, describe, expect, it } from "vitest";
import { OWNER, fakeR2Bucket, runJob, seedWorkspace } from "./testkit.js";

// ---------------------------------------------------------------------------
// deleteTask drops `attachments` rows, which are the only record of an
// attachment's R2 key. Before those rows disappear, the r2_keys must land in
// `pending_object_deletes` so a follow-up (the route's waitUntil, or the
// backup job's sweep) can actually remove the R2 objects instead of leaking
// them. R2 is a tiny in-memory stand-in.
// ---------------------------------------------------------------------------

describe("attachment cleanup on task delete", () => {
  const KEY_A = "at/1/a.txt";
  const KEY_B = "at/2/b.txt";
  let h: ReturnType<typeof seedWorkspace>;
  let objects: ReturnType<typeof fakeR2Bucket>["objects"];
  let taskId: string;

  beforeEach(() => {
    const r2 = fakeR2Bucket();
    objects = r2.objects;
    h = seedWorkspace({ env: { ATTACHMENTS: r2.bucket } });
    taskId = h.task(h.list(h.space("Space A").id, "List A").id, "Task A").id;
  });

  function attach(r2Key: string) {
    objects.set(r2Key, new ArrayBuffer(0));
    return h.ws.createAttachment({ taskId, filename: "a.txt", r2Key, size: 10, mimeType: "text/plain" }, OWNER);
  }
  const pending = () =>
    h.rows<{ r2_key: string }>("SELECT r2_key FROM pending_object_deletes ORDER BY r2_key").map((r) => r.r2_key);

  it("records the r2_keys of a deleted task's attachments in pending_object_deletes and returns them", () => {
    attach(KEY_A);
    attach(KEY_B);
    expect(h.ws.listAttachments(taskId)).toHaveLength(2);

    const result = h.ws.deleteTask(taskId, OWNER);

    expect(result.ok).toBe(true);
    expect(result.r2Keys.sort()).toEqual([KEY_A, KEY_B]);
    // The attachments rows are gone, but the keys survive in pending_object_deletes.
    expect(h.count("attachments")).toBe(0);
    expect(pending()).toEqual([KEY_A, KEY_B]);
    // The R2 objects themselves are untouched by deleteTask — that's the
    // caller's job (route waitUntil or the backup sweep).
    expect([...objects.keys()]).toEqual([KEY_A, KEY_B]);
  });

  it("deleting a task with no attachments records nothing", () => {
    expect(h.ws.deleteTask(taskId, OWNER).r2Keys).toEqual([]);
    expect(pending()).toEqual([]);
  });

  it("clearPendingObjectDeletes drops the given rows", () => {
    attach(KEY_A);
    attach(KEY_B);
    h.ws.deleteTask(taskId, OWNER);

    expect(h.ws.clearPendingObjectDeletes([KEY_A])).toEqual({ ok: true, cleared: 1 });
    expect(pending()).toEqual([KEY_B]);
  });

  it("the backup job's sweep deletes swept keys from R2 and clears their pending rows", async () => {
    attach(KEY_A);
    attach(KEY_B);
    h.ws.deleteTask(taskId, OWNER);
    expect([...objects.keys()]).toEqual([KEY_A, KEY_B]);

    const result = await runJob(h.ws, "backup", Date.UTC(2026, 0, 16, 6));

    expect(result.sweptDeletes).toBe(2);
    // Only the backup the job itself wrote is left.
    expect([...objects.keys()]).toEqual(["backups/2026-01-16.ndjson.gz"]);
    expect(pending()).toEqual([]);
  });

  // Single-attachment delete used to return the r2Key WITHOUT parking it, so
  // a Worker eviction between the response and the waitUntil's R2 delete
  // orphaned the object with no sweep fallback. It now mirrors deleteTask.
  it("deleteAttachment parks its r2Key in pending_object_deletes, cleared by the RPC", () => {
    const attachment = attach(KEY_A);

    expect(h.ws.deleteAttachment(attachment.id, OWNER)).toEqual({ ok: true, r2Key: KEY_A });
    expect(h.ws.listAttachments(taskId)).toHaveLength(0);
    expect(pending()).toEqual([KEY_A]);
    // The object itself is the route's job, not the DO's.
    expect(objects.has(KEY_A)).toBe(true);

    // The route clears the row after a successful R2 delete.
    expect(h.ws.clearPendingObjectDeletes([KEY_A])).toEqual({ ok: true, cleared: 1 });
    expect(pending()).toEqual([]);
  });
});
