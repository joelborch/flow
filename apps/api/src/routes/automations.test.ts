import { describe, expect, it } from "vitest";
import type { AutomationRunLog, Role } from "@flow/shared";
import { automationRoutes, RunsQuery, runsPage } from "./automations.js";
import { apiClient, errorOf } from "./testkit.js";

const run = (id: number): AutomationRunLog => ({
  id,
  ruleId: "ar_1",
  taskId: "tk_1",
  trigger: "status_changed",
  results: [{ action: "send_email", ok: true, dryRun: true, detail: "queued to a@b.c" }],
  depth: 0,
  at: 1_700_000_000_000,
});

describe("RunsQuery", () => {
  it.each([
    ["defaults to a 100-run page with no cursor", {}, { limit: 100 }],
    ["coerces limit and before from query strings", { limit: "25", before: "41823" }, { limit: 25, before: 41823 }],
    ["takes the largest limit", { limit: "500" }, { limit: 500 }],
    ["takes an optional taskId filter", { taskId: "tk_abc123" }, { limit: 100, taskId: "tk_abc123" }],
  ])("%s", (_what, query, parsed) => {
    expect(RunsQuery.parse(query)).toEqual(parsed);
  });

  // Refused rather than silently clamped.
  it.each([{ limit: "0" }, { limit: "501" }, { before: "abc" }, { before: "0" }])("rejects %j", (query) => {
    expect(RunsQuery.safeParse(query).success).toBe(false);
  });
});

describe("runsPage", () => {
  // The rows come back whole, per-action results included: dry runs are only visible here.
  it.each([
    ["hands back a cursor when the page came back full", [run(30), run(29), run(28)], 28],
    ["has no cursor on a short page — that is the end of the log", [run(30), run(29)], null],
    ["has no cursor on an empty page", [], null],
  ])("%s", (_what, runs, cursor) => {
    expect(runsPage(runs, 3)).toEqual({ runs, cursor });
  });
});

// ---------------------------------------------------------------------------
// Admin gate on the reads. Rule definitions carry webhook URLs and email
// targets and the run log spans every space, so the GETs are owner/admin-only
// like the writes always were. Real routes, stubbed DO binding.
// ---------------------------------------------------------------------------

const rule = { id: "ar_1", name: "Rule one" };
const get = (role: Role, path: string) =>
  apiClient(role, automationRoutes, {
    listAutomations: async () => [rule],
    listAutomationRuns: async () => [],
  })("GET", path);

describe("automation reads — admin gate", () => {
  const READS = [
    "/api/automations",
    "/api/automations/ar_1",
    "/api/automation-runs",
    "/api/automations/ar_1/runs",
  ];

  it.each(READS)("403s a member on GET %s", async (path) => {
    const res = await get("member", path);
    expect(res.status).toBe(403);
    expect(await errorOf(res)).toContain("owner or admin");
  });

  it.each(READS)("still serves an admin on GET %s", async (path) => {
    expect((await get("admin", path)).status).toBe(200);
  });

  it("still gives an owner the rule list itself", async () => {
    const res = await get("owner", "/api/automations");
    expect(res.status).toBe(200);
    expect(await res.json()).toEqual({ automations: [rule] });
  });
});
