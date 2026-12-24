// Pure trigger/condition/scope logic — no I/O, no
// SQL, no Workers runtime. Everything here is directly unit-testable.

import type { AutomationRule, Condition, Trigger } from "@flow/shared";
import type { AutomationDelta, TaskFacts, TaskView } from "./types.js";

const lower = (s: string) => s.trim().toLowerCase();

/**
 * Sentinel key the due-date sweep in ./schedule.ts puts on its synthetic,
 * never-persisted deltas to say "this isn't a real mutation, it's a scheduled
 * trigger".
 */
export const SYNTHETIC_TRIGGER_KEY = "__flowTrigger";

function eqCI(a: string | null | undefined, b: string | null | undefined): boolean {
  if (a === null || a === undefined || b === null || b === undefined) return false;
  return lower(a) === lower(b);
}

function includesCI(haystack: readonly string[], needle: string | null): boolean {
  return haystack.some((h) => eqCI(h, needle));
}

/** A rule that names no statuses accepts any; otherwise one of them must match. */
function accepts(names: readonly string[] | undefined, statusName: string | null): boolean {
  return !names?.length || includesCI(names, statusName);
}

/** Task id a delta is about, or null when it isn't about a task at all. */
export function deltaTaskId(delta: AutomationDelta): string | null {
  if (delta.entity === "task") return delta.id;
  return delta.taskId ?? null;
}

const stringsIn = (value: unknown[]): string[] => value.filter((v): v is string => typeof v === "string");

/**
 * Fold TaskFacts + the delta into the flat view used by matching, conditions
 * and templates.
 */
export function buildTaskView(
  facts: TaskFacts,
  delta: AutomationDelta,
  appHostname: string,
  statusNameById: (statusId: string) => string | null
): TaskView {
  const data = delta.data ?? {};
  const prev = delta.prev ?? {};
  const { statusId, assigneeId, tags } = prev;

  let addedTags: string[] = [];
  if ("tags" in data) {
    const next = Array.isArray(data["tags"]) ? stringsIn(data["tags"]) : facts.task.tags;
    const before = new Set(Array.isArray(tags) ? stringsIn(tags).map(lower) : []);
    addedTags = next.filter((t) => !before.has(lower(t)));
  } else if (delta.entity === "task" && delta.op === "create") {
    addedTags = [...facts.task.tags];
  }

  return {
    ...facts,
    prevStatusName: "statusId" in data && typeof statusId === "string" ? statusNameById(statusId) : null,
    prevAssigneeId: typeof assigneeId === "string" ? assigneeId : null,
    addedTags,
    appHostname,
  };
}

/** Does the rule's scope cover this task's list/space? */
export function ruleAppliesToScope(rule: AutomationRule, view: TaskView): boolean {
  if (rule.scope.kind === "list") return rule.scope.listId === view.list.id;
  return rule.scope.spaceId === view.space.id;
}

/**
 * Trigger matching. `due_date_approaching` never matches a delta — it is fired
 * exclusively by the alarm sweep in ./schedule.ts.
 */
export function matchesTrigger(
  trigger: Trigger,
  delta: AutomationDelta,
  view: TaskView
): boolean {
  const data = delta.data ?? {};
  const change = `${delta.entity}.${delta.op}`;
  switch (trigger.kind) {
    case "task_created":
      return change === "task.create";

    case "status_changed":
      return (
        change === "task.update" &&
        "statusId" in data &&
        delta.prev?.["statusId"] !== view.task.statusId &&
        // Status ids are per-list, so a cross-list move from "Done" in one list
        // to "Done" in another changes the id but not the status. Statuses are
        // referenced by name everywhere else, so the same name means no change —
        // otherwise `to: ["Done"]` and recurring rules re-fire on every move.
        !eqCI(view.prevStatusName, view.statusName) &&
        accepts(trigger.from, view.prevStatusName) &&
        accepts(trigger.to, view.statusName)
      );

    case "tag_added":
      return (
        (change === "task.create" || change === "task.update") &&
        view.addedTags.some((t) => includesCI(trigger.tags, t))
      );

    case "assignee_changed": {
      const next = view.task.assigneeId;
      return (
        change === "task.update" &&
        "assigneeId" in data &&
        (view.prevAssigneeId === null || view.prevAssigneeId !== next) &&
        (trigger.toUserId === undefined || trigger.toUserId === next)
      );
    }

    case "all_subtasks_done":
      // Only a subtask-level change can complete the checklist; requiring that
      // keeps unrelated task edits from re-firing the rule forever.
      return (
        (change === "subtask.update" || change === "subtask.delete") &&
        view.subtaskTotal > 0 &&
        view.subtaskDone >= view.subtaskTotal
      );

    case "due_date_approaching":
      // Never fires off a real mutation — a deadline getting closer changes
      // nothing. Only a synthetic delta from the alarm carries it, and the
      // window (daysBefore) must be the one the scheduler selected.
      return data[SYNTHETIC_TRIGGER_KEY] === trigger.kind && data["daysBefore"] === trigger.daysBefore;
  }
}

/** All conditions must hold (AND). An empty list always holds. */
export function evaluateConditions(conditions: readonly Condition[], view: TaskView): boolean {
  return conditions.every((c) => evaluateCondition(c, view));
}

function evaluateCondition(condition: Condition, view: TaskView): boolean {
  switch (condition.kind) {
    case "status_is":
      return includesCI(condition.names, view.statusName);
    case "has_tag":
      return condition.tags.some((tag) => includesCI(view.task.tags, tag));
    case "assignee_is": {
      const a = view.task.assigneeId;
      return a !== null && condition.userIds.includes(a);
    }
    case "priority_is": {
      const p = view.task.priority;
      return p !== null && condition.priorities.includes(p);
    }
  }
}

/** Webhook envelope `event` string for a trigger. */
export function eventNameForTrigger(trigger: Trigger): string {
  return trigger.kind === "task_created" ? "task.created" : `task.${trigger.kind}`;
}
