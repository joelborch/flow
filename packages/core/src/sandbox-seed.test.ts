import { describe, expect, it, vi } from "vitest";
import { SANDBOX_MEMBER_ID, SANDBOX_WRITES_PER_MINUTE, SandboxBusy, SandboxWriteBudget } from "./sandbox-seed.js";
import { bootWorkspace, seedWorkspace } from "./testkit.js";

// The public sandbox's starting workspace and the three DO behaviours only the
// sandbox uses: direct seeding, no recurring jobs, and wipeSandbox.

const bootSandbox = () => bootWorkspace({ env: { SANDBOX: "true" } });

describe("seedSandbox", () => {
  it("seeds cleanly, and a second seeding of the same workspace adds no duplicates", () => {
    const { ws, count } = bootSandbox();
    const counts = () => ["users", "spaces", "lists", "tasks", "subtasks", "comments"].map(count);

    expect(ws.seedSandbox(1_700_000_000_000)).toEqual({ ok: true });
    const seeded = counts();
    expect(count("tasks")).toBeGreaterThan(10);

    expect(ws.seedSandbox(1_700_000_000_000)).toEqual({ ok: true });
    expect(counts()).toEqual(seeded);
  });

  it("renames the placeholder owner instead of adding a second one, and refuses outside the sandbox", () => {
    const { ws } = bootSandbox();
    const owners = () => ws.listUsers().filter((u) => u.role === "owner");
    const [placeholder] = owners();
    ws.seedSandbox();
    expect(owners()).toEqual([{ ...placeholder, name: "Avery Chen", email: "avery@example.com" }]);

    expect(() => bootWorkspace().ws.seedSandbox()).toThrow(/only runs on the sandbox/);
  });

  it("gives the sandbox member the shared spaces and never the private one", () => {
    const { ws } = bootSandbox();
    ws.seedSandbox();
    const snap = ws.getSnapshot(SANDBOX_MEMBER_ID);
    expect(snap.spaces.map((s) => s.name).sort()).toEqual(["Marketing", "Operations"]);
    expect(JSON.stringify(snap)).not.toContain("hiring plan");
    expect(snap.tasks.some((t) => t.assigneeId === SANDBOX_MEMBER_ID)).toBe(true);
  });
});

describe("sandbox mode in the DO", () => {
  it("schedules no recurring jobs, where a normal workspace does", () => {
    expect(bootSandbox().count("scheduled_jobs")).toBe(0);
    expect(bootWorkspace().count("scheduled_jobs")).toBeGreaterThan(0);
  });

  it("wipeSandbox deletes the alarm and every row, and refuses outside the sandbox", async () => {
    const deleteAll = vi.fn(async () => undefined);
    const deleteAlarm = vi.fn(async () => undefined);
    await expect(bootWorkspace({ deleteAll, deleteAlarm }).ws.wipeSandbox()).rejects.toThrow(
      /only runs on the sandbox/
    );
    expect(deleteAll).not.toHaveBeenCalled();

    await bootWorkspace({ deleteAll, deleteAlarm, env: { SANDBOX: "true" } }).ws.wipeSandbox();
    expect(deleteAlarm).toHaveBeenCalledTimes(1);
    expect(deleteAll).toHaveBeenCalledTimes(1);
  });
});

describe("the sandbox's shared write budget", () => {
  it("allows the budget per rolling minute, then says how long to wait", () => {
    let now = 1_000_000;
    const budget = new SandboxWriteBudget(2, () => now);
    budget.take();
    budget.take();
    expect(() => budget.take()).toThrow(SandboxBusy);
    expect(() => budget.take()).toThrow(/^too many changes in the sandbox: everyone shares 2 a minute; try again in 60s$/);
    now += 60_001;
    budget.take();
  });

  it("refuses the write past the budget in a sandbox DO, without writing it, and never limits a normal one", () => {
    const { ws, count } = bootSandbox();
    // Direct seeding bypasses mutation turns, so the whole budget is left for visitors.
    ws.seedSandbox();
    const create = () =>
      ws.createTask({ listId: "ls_sb_content", title: "extra", description: "" }, SANDBOX_MEMBER_ID);
    for (let i = 0; i < SANDBOX_WRITES_PER_MINUTE; i++) create();
    const before = count("tasks");
    expect(create).toThrow(/^too many changes in the sandbox/);
    expect(count("tasks")).toBe(before);

    const normal = seedWorkspace({ users: { [SANDBOX_MEMBER_ID]: "member" } });
    const list = normal.list(normal.space("Work").id, "Tasks");
    for (let i = 0; i <= SANDBOX_WRITES_PER_MINUTE + 5; i++) normal.task(list.id, "extra", {}, SANDBOX_MEMBER_ID);
  });
});
