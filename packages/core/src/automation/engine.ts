// The automation engine. Called by the workspace DO from inside every committed
// mutation turn, once per appended delta:
//
//   evaluateAutomations({ sql, now, appHostname, depth, ...accessors }, delta)
//
// Flow: load enabled rules scoped to the task's list or space -> match the
// trigger against the delta -> evaluate conditions (AND) -> run actions in
// order. In-workspace actions re-enter the DO through ctx.applyAction at
// depth + 1; outbound actions render their templates and get queued. Every
// firing writes one automation_runs row.

import { AUTOMATION_MAX_DEPTH, AutomationRule, type Action, type Delta, errorMessage } from "@flow/shared";
import { RULE_COLUMNS } from "../db-helpers.js";
import { type RuleRow, parseJson } from "../rows.js";
import { findAll } from "../sql.js";
import { toWireDelta } from "../turn.js";
import {
  buildTaskView,
  deltaTaskId,
  evaluateConditions,
  eventNameForTrigger,
  matchesTrigger,
  ruleAppliesToScope,
} from "./match.js";
import { render, taskUrl } from "./template.js";
import type { ActionResult, AutomationContext, AutomationDelta, TaskView } from "./types.js";

/** True when we've hit the automation-triggering-automation ceiling. */
export function isDepthExceeded(depth: number): boolean {
  return depth >= AUTOMATION_MAX_DEPTH;
}

/**
 * All enabled rules, oldest first (rule order is action order when two rules
 * match the same delta). A malformed row is skipped, never repaired.
 */
export function loadEnabledRules(sql: SqlStorage): AutomationRule[] {
  return readRuleObjects(sql).flatMap((candidate) => {
    const parsed = AutomationRule.safeParse(candidate);
    if (parsed.success) return [parsed.data];
    console.error("automation: skipping malformed rule", parsed.error.message);
    return [];
  });
}

function readRuleObjects(sql: SqlStorage): unknown[] {
  const json = (text: string): unknown => parseJson<unknown>(text, undefined);
  try {
    return findAll(
      sql,
      (r: RuleRow) => ({
        id: r.id,
        name: r.name,
        enabled: r.enabled !== 0,
        scope: json(r.scope),
        trigger: json(r.trigger),
        conditions: json(r.conditions) ?? [],
        actions: json(r.actions) ?? [],
        createdAt: r.created_at,
        updatedAt: r.updated_at,
      }),
      `SELECT ${RULE_COLUMNS} FROM automation_rules WHERE enabled = 1 ORDER BY created_at`
    );
  } catch (err) {
    console.error("automation: cannot read automation_rules", err);
    return [];
  }
}

/** Called by the DO inside every committed mutation turn. */
export function evaluateAutomations(ctx: AutomationContext, delta: Delta): void {
  try {
    evaluateAutomationsInner(ctx, delta as AutomationDelta);
  } catch (err) {
    // An automation must never take down the mutation that triggered it.
    console.error("automation: evaluate failed", err);
  }
}

function evaluateAutomationsInner(ctx: AutomationContext, delta: AutomationDelta): void {
  const taskId = deltaTaskId(delta);
  if (taskId === null) return;

  const rules = loadEnabledRules(ctx.sql);
  if (rules.length === 0) return;

  const facts = ctx.loadTaskFacts(taskId);
  if (facts === null) return;

  const view = buildTaskView(facts, delta, ctx.appHostname, (id) => ctx.statusNameById(id));

  for (const rule of rules) {
    if (!ruleAppliesToScope(rule, view)) continue;
    if (!matchesTrigger(rule.trigger, delta, view)) continue;
    if (!evaluateConditions(rule.conditions, view)) continue;
    runRule(ctx, rule, view, delta);
  }
}

/**
 * Execute one already-matched rule. Shared by the delta path and the alarm
 * sweep in ./schedule.ts.
 */
export function runRule(
  ctx: AutomationContext,
  rule: AutomationRule,
  view: TaskView,
  delta: AutomationDelta
): void {
  const triggerName = eventNameForTrigger(rule.trigger);
  const results = isDepthExceeded(ctx.depth)
    ? [
        failed(
          "*",
          `automation depth cap (${AUTOMATION_MAX_DEPTH}) reached at depth ${ctx.depth}; ` +
            `${rule.actions.length} action(s) skipped`
        ),
      ]
    : rule.actions.map((action) => runAction(ctx, rule, view, delta, action, triggerName));
  writeRunLog(ctx, rule.id, view.task.id, triggerName, results);
}

const failed = (action: string, detail: string): ActionResult => ({ action, ok: false, dryRun: false, detail });

function runAction(
  ctx: AutomationContext,
  rule: AutomationRule,
  view: TaskView,
  delta: AutomationDelta,
  action: Action,
  triggerName: string
): ActionResult {
  const { task } = view;
  try {
    if (action.kind === "call_webhook") {
      ctx.enqueueSideEffect({
        kind: "webhook",
        url: action.url,
        secret: action.secret,
        body: {
          event: triggerName,
          delta: toWireDelta(delta),
          task,
          payload: toLegacyWebhookTaskPayload(view),
          workspace: view.appHostname,
        },
        ruleId: rule.id,
        taskId: task.id,
      });
      const detail = `queued POST ${action.url}${action.secret ? " (signed)" : ""}`;
      return { action: action.kind, ok: true, dryRun: false, detail };
    }

    if (action.kind === "send_email") {
      const recipients = (templates: readonly string[] = []) =>
        templates.map((addr) => render(addr, view, "email").trim()).filter((addr) => addr.includes("@"));
      const to = recipients(action.to);
      if (to.length === 0) return failed(action.kind, "no resolvable recipients");
      ctx.enqueueSideEffect({
        kind: "email",
        to,
        cc: recipients(action.cc),
        bcc: recipients(action.bcc),
        subject: render(action.subject, view),
        body: render(action.body, view),
        ruleId: rule.id,
        taskId: task.id,
      });
      const dryRun = ctx.emailDryRun !== false;
      const detail = `queued to ${to.join(", ")}${dryRun ? " (EMAIL_DRY_RUN)" : ""}`;
      return { action: action.kind, ok: true, dryRun, detail };
    }

    const prepared = { ...action };
    if ("title" in prepared) prepared.title = render(prepared.title, view);
    if ("description" in prepared) prepared.description = render(prepared.description, view);
    // The rule id goes with the action so the DO can attribute the audit row
    // to this rule rather than to whoever tripped the trigger.
    ctx.applyAction(prepared, task.id, ctx.depth + 1, rule.id);
    return { action: action.kind, ok: true, dryRun: false, detail: describe(prepared) };
  } catch (err) {
    return failed(action.kind, errorMessage(err));
  }
}

/**
 * Keep old ClickUp-oriented receivers working while they migrate to Flow's
 * native `task` field. Dates are strings because ClickUp's API serialized
 * millisecond timestamps that way.
 */
function toLegacyWebhookTaskPayload({ task, statusName, list, space, assignee, appHostname }: TaskView) {
  const millis = (value: number | null) => (value === null ? null : String(value));
  return {
    id: task.id,
    flow_id: task.id,
    clickup_id: task.clickupId,
    name: task.title,
    title: task.title,
    description: task.description,
    text_content: task.description,
    status: { status: statusName },
    list: { id: list.id, name: list.name },
    space: { id: space.id, name: space.name },
    assignees: assignee === null ? [] : [{ id: assignee.id, username: assignee.name, email: assignee.email }],
    priority: task.priority === null ? null : { priority: task.priority },
    due_date: millis(task.dueDate),
    start_date: millis(task.startDate),
    date_created: String(task.createdAt),
    date_updated: String(task.updatedAt),
    date_closed: millis(task.closedAt),
    tags: task.tags.map((name) => ({ name })),
    url: taskUrl(appHostname, task.id),
  };
}

function describe(action: Action): string {
  switch (action.kind) {
    case "set_status":
      return `status -> ${action.statusName}`;
    case "set_assignee":
      return `assignee -> ${action.userId ?? "unassigned"}`;
    case "set_priority":
      return `priority -> ${action.priority ?? "none"}`;
    case "set_due_date":
      return `due -> same day before ${action.cutoffHour}:00, else next${action.businessDays ? " business" : ""} day (${action.timeZone})`;
    case "add_tags":
      return `tags += ${action.tags.join(", ")}`;
    case "remove_tags":
      return `tags -= ${action.tags.join(", ")}`;
    case "create_next_recurring_task":
      return `next ${action.recurrence.kind} occurrence`;
    case "create_task":
      return `task "${action.title}" -> ${action.listId}`;
    case "create_subtask":
      return `subtask "${action.title}"`;
    case "move_to_list":
      return `move -> ${action.listId}`;
    default:
      return action.kind;
  }
}

function writeRunLog(
  ctx: AutomationContext,
  ruleId: string,
  taskId: string,
  trigger: string,
  results: ActionResult[]
): void {
  try {
    ctx.sql.exec(
      `INSERT INTO automation_runs (rule_id, task_id, trigger, results, depth, at)
       VALUES (?, ?, ?, ?, ?, ?)`,
      ruleId,
      taskId,
      trigger,
      JSON.stringify(results),
      ctx.depth,
      ctx.now
    );
  } catch (err) {
    console.error("automation: cannot write automation_runs", err);
  }
}
