import { Hono, type Context } from "hono";
import { z } from "zod";
import { Id, UpsertAutomationInput, type AutomationRule, type AutomationRunLog } from "@flow/shared";
import { requireAdmin } from "../auth.js";
import { workspace } from "../do.js";
import type { AppEnv } from "../env.js";
import { idParam, notFound, parseOrThrow, readInput } from "../errors.js";
import { suppliedParams } from "./query-params.js";

export const automationRoutes = new Hono<AppEnv>();

/**
 * Shared query shape for both run-log routes. `before` is the previous page's
 * `cursor` — a keyset over the run id rather than an offset, so runs landing
 * mid-pagination cannot make a page skip or repeat rows.
 */
export const RunsQuery = z.object({
  taskId: Id.optional(),
  before: z.coerce.number().int().positive().optional(),
  limit: z.coerce.number().int().min(1).max(500).default(100),
});

function runsQuery(c: Context<AppEnv>): z.infer<typeof RunsQuery> {
  return parseOrThrow(RunsQuery, suppliedParams(c), "automation runs query params");
}

async function findRule(c: Context<AppEnv>, ruleId: string): Promise<AutomationRule> {
  const rule = (await workspace(c.env).listAutomations()).find((r) => r.id === ruleId);
  if (!rule) throw notFound(`no automation rule ${ruleId}`);
  return rule;
}

/**
 * A full page means there is probably more; the cursor is the smallest id on
 * it. Null means the caller has reached the end of the log.
 */
export function runsPage(runs: AutomationRunLog[], limit: number): {
  runs: AutomationRunLog[];
  cursor: number | null;
} {
  const last = runs[runs.length - 1];
  return { runs, cursor: runs.length === limit && last ? last.id : null };
}

// Reads are admin-gated like the writes: rule definitions and run logs span
// the whole workspace (webhook URLs, email targets, activity in spaces a
// member cannot see), so they are not member-level reading.
automationRoutes.get("/automations", async (c) => {
  requireAdmin(c);
  return c.json({ automations: await workspace(c.env).listAutomations() });
});

automationRoutes.get("/automations/:ruleId", async (c) => {
  requireAdmin(c);
  return c.json(await findRule(c, idParam(c, "ruleId")));
});

/**
 * Recent firings across every rule, newest first. This is the "what have the
 * automations been doing?" view — each entry carries one result per action
 * (`ok`, `dryRun`, `detail`), which is the only place a dry-run email or a
 * failed webhook is visible at all.
 */
automationRoutes.get("/automation-runs", async (c) => {
  requireAdmin(c);
  const q = runsQuery(c);
  return c.json(runsPage(await workspace(c.env).listAutomationRuns(q), q.limit));
});

/** The same log, narrowed to one rule. 404s if the rule does not exist. */
automationRoutes.get("/automations/:ruleId/runs", async (c) => {
  requireAdmin(c);
  const ruleId = idParam(c, "ruleId");
  const q = runsQuery(c);
  const rule = await findRule(c, ruleId);
  const runs = await workspace(c.env).listAutomationRuns({ ruleId, ...q });
  return c.json({ ruleId, ruleName: rule.name, ...runsPage(runs, q.limit) });
});

/** Create. Rules ship disabled unless the body says otherwise. */
automationRoutes.post("/automations", async (c) => {
  const auth = requireAdmin(c);
  const input = await readInput(c, UpsertAutomationInput);
  return c.json(await workspace(c.env).upsertAutomation(input, auth.actor), 201);
});

/** Upsert against a known id. The path id always wins over the body's. */
automationRoutes.patch("/automations/:ruleId", async (c) => {
  const auth = requireAdmin(c);
  const ruleId = idParam(c, "ruleId");
  const input = await readInput(c, UpsertAutomationInput, { id: ruleId });
  return c.json(await workspace(c.env).upsertAutomation(input, auth.actor));
});

automationRoutes.delete("/automations/:ruleId", async (c) => {
  const auth = requireAdmin(c);
  const ruleId = idParam(c, "ruleId");
  await workspace(c.env).deleteAutomation(ruleId, auth.actor);
  return c.json({ ok: true, deleted: ruleId });
});
