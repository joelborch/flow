// Turning the automation contract into English.
//
// Rules are authored by agents and by the API, never in this UI, so the whole
// job here is legibility: someone glancing at the table should be able to say
// "that one moves QA bugs to the on-call owner" without reading JSON.
//
// Names come from the store's lookup maps, so call these during render: the
// signal reads register as dependencies there.
import type { Action, AutomationRule, Condition, Trigger } from "@flow/shared";
import { listById, spaceById, userById } from "../shell/data.js";
import { plural } from "../shell/format.js";

function userName(id: string): string {
  return userById(id)?.name ?? id;
}

function listName(id: string): string {
  return listById(id)?.name ?? id;
}

function quoteList(values: readonly string[]): string {
  return values.map((v) => `'${v}'`).join(", ");
}

/** "Status → 'needs review'", "Tag added: qa". */
export function triggerSummary(trigger: Trigger): string {
  switch (trigger.kind) {
    case "task_created":
      return "Task created";
    case "status_changed": {
      const from = trigger.from?.length ? quoteList(trigger.from) : null;
      const to = trigger.to?.length ? quoteList(trigger.to) : null;
      if (from && to) return `Status ${from} → ${to}`;
      if (to) return `Status → ${to}`;
      if (from) return `Status leaves ${from}`;
      return "Status changed";
    }
    case "tag_added":
      return `Tag added: ${trigger.tags.join(", ")}`;
    case "assignee_changed":
      return trigger.toUserId
        ? `Assignee → ${userName(trigger.toUserId)}`
        : "Assignee changed";
    case "all_subtasks_done":
      return "All subtasks done";
    case "due_date_approaching":
      return trigger.daysBefore === 0
        ? "Due today"
        : `Due in ${plural(trigger.daysBefore, "day")}`;
  }
}

export function conditionSummary(condition: Condition): string {
  switch (condition.kind) {
    case "status_is":
      return `Status is ${quoteList(condition.names)}`;
    case "has_tag":
      return `Has tag ${quoteList(condition.tags)}`;
    case "assignee_is":
      return `Assignee is ${condition.userIds.map(userName).join(", ")}`;
    case "priority_is":
      return `Priority is ${condition.priorities.join(", ")}`;
  }
}

/** Short enough for a chip in the table row. */
export function actionChip(action: Action): string {
  switch (action.kind) {
    case "set_status":
      return `→ ${action.statusName}`;
    case "set_assignee":
      return action.userId ? `assign ${userName(action.userId)}` : "unassign";
    case "set_priority":
      return action.priority ? `priority ${action.priority}` : "clear priority";
    case "set_due_date":
      return `due by ${action.cutoffHour}:00 cutoff`;
    case "add_tags":
      return `+${action.tags.join(" +")}`;
    case "remove_tags":
      return `−${action.tags.join(" −")}`;
    case "create_next_recurring_task":
      return `next ${action.recurrence.kind}`;
    case "create_task":
      return `task → ${listName(action.listId)}`;
    case "create_subtask":
      return "subtask";
    case "move_to_list":
      return `move → ${listName(action.listId)}`;
    case "call_webhook":
      return "webhook";
    case "send_email":
      return "email";
  }
}

/** The full sentence, for the expanded breakdown. */
export function actionSummary(action: Action): string {
  switch (action.kind) {
    case "set_status":
      return `Set status to '${action.statusName}'`;
    case "set_assignee":
      return action.userId ? `Assign to ${userName(action.userId)}` : "Clear the assignee";
    case "set_priority":
      return action.priority ? `Set priority to ${action.priority}` : "Clear the priority";
    case "set_due_date": {
      const next = action.businessDays ? "the next business day" : "the next day";
      return `Set the due date to the same day if it arrives before ${hourLabel(action.cutoffHour)} (${action.timeZone}), otherwise ${next}`;
    }
    case "add_tags":
      return `Add tags ${quoteList(action.tags)}`;
    case "remove_tags":
      return `Remove tags ${quoteList(action.tags)}`;
    case "create_next_recurring_task": {
      const interval = "interval" in action.recurrence ? action.recurrence.interval : 1;
      const unit = action.recurrence.kind.replace(/ly$/, "");
      const cadence = interval === 1 ? action.recurrence.kind : `every ${interval} ${unit}s`;
      return `Create the next ${cadence} occurrence from the current due date`;
    }
    case "create_task": {
      const status = action.statusName ? ` with status '${action.statusName}'` : "";
      return `Create task '${action.title}' in ${listName(action.listId)}${status}`;
    }
    case "create_subtask": {
      const who = action.assigneeId ? `, assigned to ${userName(action.assigneeId)}` : "";
      const when = action.dueInDays === null ? "" : `, due in ${plural(action.dueInDays, "day")}`;
      return `Create subtask '${action.title}'${who}${when}`;
    }
    case "move_to_list":
      return `Move the task to ${listName(action.listId)}`;
    case "call_webhook":
      return `POST the event envelope to ${hostOf(action.url)}${action.secret ? " (HMAC signed)" : ""}`;
    case "send_email":
      return `Email ${[...action.to, ...(action.cc ?? []), ...(action.bcc ?? [])].join(", ")} — "${action.subject}"`;
  }
}

function hostOf(url: string): string {
  try {
    return new URL(url).host;
  } catch {
    return url;
  }
}

/** "Client intake" for a list rule, "Operations (whole space)" for a space one. */
export function scopeSummary(rule: AutomationRule): string {
  return rule.scope.kind === "list"
    ? listName(rule.scope.listId)
    : `${spaceById(rule.scope.spaceId)?.name ?? rule.scope.spaceId} — whole space`;
}

/** The action kind as it appears in a run-log row, humanised. */
export function actionKindLabel(kind: string): string {
  if (kind === "*") return "rule";
  return kind.replace(/_/g, " ");
}

/** 10 -> "10 a.m.", 0 -> "midnight", 12 -> "noon", 15 -> "3 p.m." */
function hourLabel(hour: number): string {
  if (hour === 0) return "midnight";
  if (hour === 12) return "noon";
  return hour < 12 ? `${hour} a.m.` : `${hour - 12} p.m.`;
}
