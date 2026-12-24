import {
  AUTOMATION_MAX_DEPTH,
  type Action,
  type Actor,
  type AutomationRule,
  type AutomationRunLog,
  type Task,
  type UpsertAutomationInput,
} from "@flow/shared";
import { evaluateAutomations } from "./automation/engine.js";
import { dueDateWithCutoff, nextRecurringDue } from "./automation/recurrence.js";
import type { AutomationContext, SideEffectPayload, TaskFacts } from "./automation/types.js";
import {
  DAY_MS,
  RULE_COLUMNS,
  TASK_COLUMNS,
  type WorkspaceHost,
  findTask,
  listRow,
  normalizeTags,
  requireListRow,
  requireSpace,
  requireTask,
  userById,
} from "./db-helpers.js";
import { appHostname, isEmailDryRun } from "./env.js";
import { id } from "./id.js";
import { type RuleRow, toRule, toTask } from "./rows.js";
import { Where, column, findAll, scalar } from "./sql.js";
import { getStatus } from "./statuses.js";
import { applySubtaskCreate, applyTaskCreate, applyTaskMove, applyTaskUpdate } from "./task-mutations.js";
import { type Turn, toActor } from "./turn.js";

export function automationContext(host: WorkspaceHost, t: Turn, depth: number): AutomationContext {
  const { sql, env } = host;
  return {
    sql,
    now: t.now,
    // Same fallback as sendNotification: APP_HOSTNAME is required config,
    // "localhost" is a neutral stand-in that can never leak traffic.
    appHostname: appHostname(env),
    depth,
    emailDryRun: isEmailDryRun(env),
    loadTaskFacts: (taskId: string) => loadTaskFacts(sql, taskId),
    statusNameById: (statusId: string) => getStatus(sql, statusId)?.name ?? null,
    applyAction: (action: Action, taskId: string, d: number, ruleId?: string) =>
      applyAction(host, t, action, taskId, d, ruleId),
    enqueueSideEffect: (payload: SideEffectPayload) => t.enqueue(payload),
  };
}

/** Everything the engine needs about one task, resolved by name not id. */
export function loadTaskFacts(sql: SqlStorage, taskId: string): TaskFacts | null {
  const task = findTask(sql, taskId);
  const list = task && listRow(sql, task.listId);
  if (!task || !list) return null;
  const assignee = task.assigneeId === null ? null : userById(sql, task.assigneeId);
  const counts = sql
    .exec<{ total: number; done: number }>(
      "SELECT COUNT(*) AS total, COALESCE(SUM(done), 0) AS done FROM subtasks WHERE task_id = ?",
      taskId
    )
    .one();

  return {
    task,
    statusName: getStatus(sql, task.statusId)?.name ?? "",
    list: { id: list.id, name: list.name, spaceId: list.space_id },
    space: { id: list.space_id, name: column(sql, "SELECT name FROM spaces WHERE id = ?", list.space_id)[0] ?? "" },
    assignee: assignee && { id: assignee.id, name: assignee.name, email: assignee.email },
    subtaskTotal: counts.total,
    subtaskDone: counts.done,
  };
}

function addRuleTags(host: WorkspaceHost, t: Turn, taskId: string, added: readonly string[]): void {
  const current = requireTask(host.sql, taskId).tags;
  const held = new Set(current.map((tag) => tag.toLowerCase()));
  const fresh = normalizeTags(added).filter((tag) => !held.has(tag.toLowerCase()));
  if (fresh.length > 0) {
    applyTaskUpdate(host, t, { taskId, tags: [...current, ...fresh] }, "automation.add_tags");
  }
}

function removeRuleTags(host: WorkspaceHost, t: Turn, taskId: string, tags: readonly string[]): void {
  const current = requireTask(host.sql, taskId).tags;
  const removed = new Set(tags.map((tag) => tag.trim().toLowerCase()));
  const filtered = current.filter((tag) => !removed.has(tag.toLowerCase()));
  if (filtered.length !== current.length) {
    applyTaskUpdate(host, t, { taskId, tags: filtered }, "automation.remove_tags");
  }
}

function applyRecurringTaskCreate(
  host: WorkspaceHost,
  t: Turn,
  taskId: string,
  action: Extract<Action, { kind: "create_next_recurring_task" }>
): void {
  const { sql } = host;
  const source = requireTask(sql, taskId);
  if (source.dueDate === null) {
    throw new Error(`Recurring task ${taskId} has no due date.`);
  }
  const idLower = action.identityTag.toLowerCase();
  const hasIdentityTag = (task: Task): boolean => task.tags.some((tag) => tag.toLowerCase() === idLower);
  if (!hasIdentityTag(source)) {
    throw new Error(`Recurring task ${taskId} is missing identity tag ${action.identityTag}.`);
  }
  const dueDate = nextRecurringDue(source.dueDate, action.recurrence, action.timeZone);
  const duplicate = findAll(
    sql,
    toTask,
    `SELECT ${TASK_COLUMNS} FROM tasks WHERE list_id = ? AND due_date = ?`,
    source.listId,
    dueDate
  ).some(hasIdentityTag);
  if (duplicate) return;

  applyTaskCreate(host, t, {
    listId: source.listId,
    title: source.title,
    description: source.description,
    ...(action.statusName === null ? {} : { status: action.statusName }),
    assigneeId: source.assigneeId,
    priority: source.priority,
    dueDate,
    tags: source.tags,
  });
}

/** Due `days` after this turn; an action that sets no due date gives none. */
const dueInDays = (t: Turn, days: number | null | undefined): number | null =>
  days == null ? null : t.now + days * DAY_MS;

function dispatchAction(host: WorkspaceHost, t: Turn, action: Action, taskId: string): void {
  switch (action.kind) {
    case "set_status":
      applyTaskUpdate(host, t, { taskId, status: action.statusName }, "automation.set_status");
      break;
    case "set_assignee":
      applyTaskUpdate(host, t, { taskId, assigneeId: action.userId }, "automation.set_assignee");
      break;
    case "set_priority":
      applyTaskUpdate(host, t, { taskId, priority: action.priority }, "automation.set_priority");
      break;
    case "set_due_date": {
      const dueDate = dueDateWithCutoff(t.now, action.cutoffHour, action.timeZone, action.businessDays);
      applyTaskUpdate(host, t, { taskId, dueDate }, "automation.set_due_date");
      break;
    }
    case "add_tags":
      addRuleTags(host, t, taskId, action.tags);
      break;
    case "remove_tags":
      removeRuleTags(host, t, taskId, action.tags);
      break;
    case "create_next_recurring_task":
      applyRecurringTaskCreate(host, t, taskId, action);
      break;
    case "create_task":
      applyTaskCreate(host, t, {
        listId: action.listId,
        title: action.title,
        description: action.description,
        ...(action.statusName === null ? {} : { status: action.statusName }),
        assigneeId: action.assigneeId,
        priority: action.priority,
        dueDate: dueInDays(t, action.dueInDays),
        tags: action.tags,
      });
      break;
    case "create_subtask":
      applySubtaskCreate(host, t, {
        taskId,
        title: action.title,
        assigneeId: action.assigneeId,
        dueDate: dueInDays(t, action.dueInDays),
      });
      break;
    case "move_to_list":
      applyTaskMove(host, t, { taskId, listId: action.listId }, "automation.move_to_list");
      break;
    case "call_webhook":
    case "send_email":
      // Outbound I/O never happens inline; the engine enqueues these
      // directly, so reaching here means a rule was mis-routed.
      console.error("applyAction received an outbound action", action.kind);
      break;
  }
}

/**
 * Re-entry point for automation actions. Mutations land in the SAME turn as
 * the trigger, so the client receives one coherent batch of deltas, and the
 * deltas they produce are stamped with `depth` — which is how the cap holds.
 *
 * `depth` is the engine's `ctx.depth + 1`: the depth at which this action
 * executes. Outbound actions (call_webhook, send_email) never arrive here —
 * the engine queues those itself.
 *
 * Template strings (`{{task.title}}` etc.) are the engine's responsibility:
 * whatever text arrives on a create_task/create_subtask action is used
 * verbatim.
 */
export function applyAction(
  host: WorkspaceHost,
  t: Turn,
  action: Action,
  taskId: string,
  depth: number,
  ruleId?: string
): void {
  if (depth > AUTOMATION_MAX_DEPTH) {
    throw new Error(
      `Automation depth cap of ${AUTOMATION_MAX_DEPTH} reached for task ${taskId}; ` +
        `action not applied (likely a rule loop).`
    );
  }
  const outer = t.depth;
  const outerRule = t.automationRuleId;
  t.depth = depth;
  // Everything audited between here and the `finally` was decided by this
  // rule, so it is attributed to the automation rather than to t.actor's
  // plain API call. Saved and restored because rules nest.
  t.automationRuleId = ruleId ?? outerRule;
  try {
    dispatchAction(host, t, action, taskId);
  } finally {
    t.depth = outer;
    t.automationRuleId = outerRule;
  }
}

/**
 * Feed every delta produced in this turn to the automation engine, including
 * deltas the automations themselves produced (depth-stamped, capped at
 * AUTOMATION_MAX_DEPTH). A rule that throws never fails the user's mutation.
 */
export function drainAutomations(host: WorkspaceHost, t: Turn): void {
  const HARD_CAP = 5_000;
  // `t.entries` grows while this runs: a for...of over it reaches those too.
  let evaluated = 0;
  for (const { delta, depth } of t.entries) {
    if (++evaluated > HARD_CAP) {
      console.error("automation fan-out cap reached; stopping evaluation for this turn");
      break;
    }
    try {
      // Deltas at or past the depth cap are still handed over: the engine
      // recognises the depth itself and writes a clean "depth cap"
      // automation_runs entry instead of silently dropping the chain. It takes
      // no actions, so the loop still terminates.
      evaluateAutomations(automationContext(host, t, depth), delta);
    } catch (err) {
      console.error("automation evaluation failed", delta.entity, delta.id, err);
    }
  }
}

/**
 * Automation run log, newest first.
 *
 * `before` is a keyset cursor (the previous page's smallest `id`), matching
 * how getAuditLog pages: an offset would skip or repeat rows as new runs land
 * between requests.
 */
export function listAutomationRuns(
  sql: SqlStorage,
  filter: { ruleId?: string; taskId?: string; before?: number; limit?: number } = {}
): AutomationRunLog[] {
  const where = new Where();
  where.addIf("rule_id = ?", filter.ruleId);
  where.addIf("task_id = ?", filter.taskId);
  where.addIf("id < ?", filter.before);
  const limit = Math.min(Math.max(filter.limit ?? 100, 1), 500);
  return findAll(
    sql,
    (r: { id: number; rule_id: string; task_id: string; trigger: string; results: string; depth: number; at: number }) => ({
      id: r.id,
      ruleId: r.rule_id,
      taskId: r.task_id,
      trigger: r.trigger,
      results: JSON.parse(r.results) as AutomationRunLog["results"],
      depth: r.depth,
      at: r.at,
    }),
    `SELECT id, rule_id, task_id, trigger, results, depth, at FROM automation_runs
     ${where} ORDER BY id DESC LIMIT ?`,
    ...where.params,
    limit
  );
}

export function upsertAutomation(
  host: WorkspaceHost,
  input: UpsertAutomationInput,
  actor: string | Actor
): AutomationRule {
  return host.runTurn(toActor(actor), (t) => {
    const { sql } = host;
    const { scope } = input;
    if (scope.kind === "list") requireListRow(sql, scope.listId);
    else requireSpace(sql, scope.spaceId);

    const isUpdate =
      input.id !== undefined && scalar(sql, "SELECT COUNT(*) FROM automation_rules WHERE id = ?", input.id) > 0;
    // An id nobody holds is not adopted: the rule is created under a fresh one.
    const ruleId = isUpdate ? input.id! : id("ar_");
    const rule = toRule(
      sql
        .exec<RuleRow>(
          `INSERT INTO automation_rules
             (id, name, enabled, scope, scope_kind, scope_id, trigger, trigger_kind,
              conditions, actions, created_at, updated_at)
           VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
           ON CONFLICT(id) DO UPDATE SET name = excluded.name, enabled = excluded.enabled,
             scope = excluded.scope, scope_kind = excluded.scope_kind, scope_id = excluded.scope_id,
             trigger = excluded.trigger, trigger_kind = excluded.trigger_kind,
             conditions = excluded.conditions, actions = excluded.actions, updated_at = excluded.updated_at
           RETURNING ${RULE_COLUMNS}`,
          ruleId,
          input.name,
          Number(input.enabled),
          JSON.stringify(scope),
          scope.kind,
          scope.kind === "list" ? scope.listId : scope.spaceId,
          JSON.stringify(input.trigger),
          input.trigger.kind,
          JSON.stringify(input.conditions),
          JSON.stringify(input.actions),
          t.now,
          t.now
        )
        .one()
    );
    t.emit(isUpdate ? "update" : "create", "automation_rule", rule.id, rule);
    t.audit(isUpdate ? "automation.update" : "automation.create", rule.id, { name: rule.name });
    return rule;
  });
}

export function deleteAutomation(
  host: WorkspaceHost,
  ruleId: string,
  actor: string | Actor
): { ok: true } {
  return host.runTurn(toActor(actor), (t) => {
    const name = column(host.sql, "SELECT name FROM automation_rules WHERE id = ?", ruleId)[0];
    if (name === undefined) throw new Error(`Automation rule ${ruleId} not found.`);
    host.sql.exec("DELETE FROM automation_rules WHERE id = ?", ruleId);
    t.emit("delete", "automation_rule", ruleId, null);
    t.audit("automation.delete", ruleId, { name });
    return { ok: true };
  });
}
