// Test-only fixtures/fakes, never imported by runtime code.

import type { Action, AutomationRule, Task } from "@flow/shared";
import { migratedDb } from "../testkit.js";
import { buildTaskView } from "./match.js";
import type {
  ActionResult,
  AutomationDelta,
  AutomationScheduleContext,
  SideEffectPayload,
  TaskFacts,
  TaskView,
} from "./types.js";

export const HOSTNAME = "flow.example.com";

const STATUS_NAMES: Record<string, string> = {
  st_todo: "To Do",
  st_editing: "EDITING",
  st_sent: "SENT TO CLIENT",
  st_review: "IN REVIEW",
  st_publish: "APPROVED",
  st_ready: "DONE",
};

export function makeTask(overrides: Partial<Task> = {}): Task {
  return {
    id: "tk_1",
    listId: "ls_1",
    title: "Write the launch article",
    description: "Body **copy** here",
    statusId: "st_todo",
    assigneeId: null,
    assignedBy: null,
    assignedAt: null,
    waitingOn: null,
    priority: null,
    dueDate: null,
    startDate: null,
    snoozedUntil: null,
    blockedNote: null,
    tags: [],
    position: 1,
    createdBy: "us_alice",
    createdAt: 1_700_000_000_000,
    updatedAt: 1_700_000_000_000,
    closedAt: null,
    clickupId: null,
    handoff: null,
    ...overrides,
  };
}

export function makeFacts(overrides: Partial<TaskFacts> = {}): TaskFacts {
  const task = overrides.task ?? makeTask();
  return {
    task,
    statusName: STATUS_NAMES[task.statusId] ?? "To Do",
    list: { id: task.listId, name: "Content Cycle", spaceId: "sp_1" },
    space: { id: "sp_1", name: "Marketing" },
    assignee: null,
    subtaskTotal: 0,
    subtaskDone: 0,
    ...overrides,
  };
}

export function taskDelta(
  data: Record<string, unknown> | null,
  prev: Record<string, unknown> | null = null,
  op: AutomationDelta["op"] = "update"
): AutomationDelta {
  return {
    seq: 1,
    op,
    entity: "task",
    id: "tk_1",
    data,
    prev,
    actorUserId: "us_alice",
    at: 1_700_000_100_000,
  };
}

export const createdDelta = (): AutomationDelta => taskDelta(null, null, "create");

export function subtaskDelta(taskId = "tk_1"): AutomationDelta {
  return {
    seq: 2,
    op: "update",
    entity: "subtask",
    id: "sb_1",
    data: { done: true },
    prev: { done: false },
    taskId,
    actorUserId: "us_alice",
    at: 1_700_000_100_000,
  };
}

/** The view a rule sees of `facts` when `delta` arrives. */
export const viewOf = (facts = makeFacts(), delta = taskDelta(null), names = STATUS_NAMES): TaskView =>
  buildTaskView(facts, delta, HOSTNAME, (id) => names[id] ?? null);

export function makeRule(overrides: Partial<AutomationRule> = {}): AutomationRule {
  return {
    id: "ar_1",
    name: "test rule",
    enabled: true,
    scope: { kind: "list", listId: "ls_1" },
    trigger: { kind: "task_created" },
    conditions: [],
    actions: [{ kind: "add_tags", tags: ["touched"] }],
    createdAt: 1_700_000_000_000,
    updatedAt: 1_700_000_000_000,
    ...overrides,
  };
}

interface FakeCtx extends AutomationScheduleContext {
  applied: { action: Action; taskId: string; depth: number; ruleId?: string }[];
  queued: SideEffectPayload[];
  /** The automation_runs log, oldest first. */
  readonly runs: { ruleId: string; taskId: string; trigger: string; results: ActionResult[]; depth: number }[];
}

/**
 * An AutomationContext over the real schema on an in-memory database: `rules`
 * are rows, the run log and due-date guards are real tables, and what would go
 * back through the DO is collected instead.
 */
export function makeCtx({
  rules = [],
  facts = makeFacts(),
  depth = 0,
  emailDryRun,
  dueTaskIds = [],
}: {
  rules?: AutomationRule[];
  facts?: TaskFacts;
  depth?: number;
  emailDryRun?: boolean;
  dueTaskIds?: string[];
} = {}): FakeCtx {
  const { db, sql } = migratedDb();
  for (const { id, name, enabled, scope, trigger, conditions, actions, createdAt, updatedAt } of rules) {
    sql.exec(
      `INSERT INTO automation_rules
         (id, name, enabled, scope, scope_kind, scope_id, trigger, trigger_kind,
          conditions, actions, created_at, updated_at)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      id,
      name,
      Number(enabled),
      JSON.stringify(scope),
      scope.kind,
      scope.kind === "list" ? scope.listId : scope.spaceId,
      JSON.stringify(trigger),
      trigger.kind,
      JSON.stringify(conditions),
      JSON.stringify(actions),
      createdAt,
      updatedAt
    );
  }

  const applied: FakeCtx["applied"] = [];
  const queued: SideEffectPayload[] = [];
  return {
    sql,
    now: 1_700_000_100_000,
    appHostname: HOSTNAME,
    depth,
    emailDryRun,
    loadTaskFacts: () => facts,
    statusNameById: (id) => STATUS_NAMES[id] ?? null,
    applyAction: (action, taskId, depth, ruleId) => applied.push({ action, taskId, depth, ruleId }),
    enqueueSideEffect: (payload) => queued.push(payload),
    listTaskIdsDueBetween: () => dueTaskIds,
    applied,
    queued,
    get runs() {
      return db
        .prepare(`SELECT rule_id AS ruleId, task_id AS taskId, "trigger", results, depth FROM automation_runs ORDER BY id`)
        .all()
        .map((run) => ({ ...run, results: JSON.parse(String(run["results"])) })) as FakeCtx["runs"];
    },
  };
}
