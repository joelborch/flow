import { describe, expect, it } from "vitest";
import { z } from "zod";
import {
  BulkCreateTasksArgs,
  CommentOnTaskArgs,
  CreateSubtasksArgs,
  CreateTaskArgs,
  GetAuditLogArgs,
  GetTaskArgs,
  GetWorkspaceMapArgs,
  ListHandoffsArgs,
  ListMyWorkArgs,
  MoveTaskArgs,
  ReplyHandoffArgs,
  RequestHandoffArgs,
  SearchTasksArgs,
  ToggleSubtaskArgs,
  UpdateTaskArgs,
  UpsertAutomationArgs,
} from "./schemas.js";

const task = { listId: "ls_bugs", title: "Fix it" };
const handoff = { listId: "ls_bugs", toUserId: "us_sam", title: "Pull March sessions", ask: "By page." };
const rule = {
  name: "Notify on urgent bugs",
  scope: { kind: "list", listId: "ls_bugs" },
  trigger: { kind: "status_changed", to: ["Triage"] },
  actions: [{ kind: "add_tags", tags: ["triaged"] }],
};
const repeated = (length: number, item: unknown) => Array.from({ length }, () => item);

describe("defaults", () => {
  it.each<[string, z.ZodType, unknown, unknown]>([
    [
      "flow_get_workspace_map needs no arguments and skips the tag scan unless asked",
      GetWorkspaceMapArgs,
      {},
      { includeTags: false, includeArchived: false, format: "concise" },
    ],
    [
      "flow_create_task defaults the description and leaves status unset for the list's open status",
      CreateTaskArgs,
      task,
      { ...task, description: "" },
    ],
    ["flow_update_task requires a taskId and nothing else", UpdateTaskArgs, { taskId: "tk_1" }, { taskId: "tk_1" }],
    ["flow_move_task requires a taskId and nothing else", MoveTaskArgs, { taskId: "tk_1" }, { taskId: "tk_1" }],
    [
      "flow_search_tasks is entirely optional and defaults to 50 concise open tasks",
      SearchTasksArgs,
      {},
      { includeClosed: false, limit: 50, format: "concise" },
    ],
    [
      "flow_list_my_work defaults to the caller's open work, one concise page of 50",
      ListMyWorkArgs,
      {},
      { scope: "assigned", includeClosed: false, limit: 50, format: "concise" },
    ],
    [
      "flow_upsert_automation ships rules disabled with no conditions unless told otherwise",
      UpsertAutomationArgs,
      rule,
      { ...rule, enabled: false, conditions: [] },
    ],
    ["flow_get_audit_log defaults to the 50 newest entries", GetAuditLogArgs, {}, { limit: 50 }],
    [
      "flow_list_handoffs defaults to incoming, 50 rows, concise, and leaves states to the DO",
      ListHandoffsArgs,
      {},
      { direction: "incoming", limit: 50, format: "concise" },
    ],
  ])("%s", (_what, schema, input, parsed) => {
    // Strict, so a key present but undefined counts as a difference.
    expect(schema.parse(input)).toStrictEqual(parsed);
  });
});

describe("accepted input comes through unchanged", () => {
  it.each<[string, z.ZodType, Record<string, unknown>]>([
    // Any string: the DO is what validates it against the list.
    ["a status NAME, not an id", CreateTaskArgs, { ...task, status: "In Progress" }],
    ["an explicit null priority", CreateTaskArgs, { ...task, priority: null }],
    [
      "inline subtasks",
      CreateTaskArgs,
      { ...task, subtasks: [{ title: "Reproduce" }, { title: "Patch", assigneeId: "us_alice" }] },
    ],
    // Absent means leave it alone, which the defaults above cover.
    ["null to clear a field", UpdateTaskArgs, { taskId: "tk_1", assigneeId: null, dueDate: null }],
    ["a fractional move position", MoveTaskArgs, { taskId: "tk_1", position: 1.5 }],
    ["status as an array of NAMES", SearchTasksArgs, { status: ["Triage", "In Progress"] }],
    ["a my-work cursor, like every other pageable tool", ListMyWorkArgs, { cursor: "tk_1|1780000000000" }],
    ["a one-task bulk create", BulkCreateTasksArgs, { tasks: [{ ...task, description: "" }] }],
    ["a one-subtask batch", CreateSubtasksArgs, { taskId: "tk_1", subtasks: [{ title: "Reproduce" }] }],
    ["an explicit done", ToggleSubtaskArgs, { subtaskId: "sb_1", done: true }],
    ["a comment", CommentOnTaskArgs, { taskId: "tk_1", body: "on it" }],
    [
      "statuses by name in automation actions",
      UpsertAutomationArgs,
      { ...rule, actions: [{ kind: "set_status", statusName: "Shipped" }] },
    ],
    ["an audit cursor", GetAuditLogArgs, { cursor: 41823 }],
    ["the legacy audit before", GetAuditLogArgs, { before: 41823 }],
    [
      "a handoff's epoch-ms dueDate, return format and context task ids",
      RequestHandoffArgs,
      { ...handoff, dueDate: 1_780_000_000_000, returnFormat: "a table", contextTaskIds: ["tk_1"] },
    ],
    ["a handoff state", ListHandoffsArgs, { states: ["needs_input"] }],
    ["a handoff reply with a message", ReplyHandoffArgs, { taskId: "tk_1", message: "On it" }],
    ["a handoff reply with a state", ReplyHandoffArgs, { taskId: "tk_1", state: "working" }],
    ["a handoff reply with both", ReplyHandoffArgs, { taskId: "tk_1", message: "Done", state: "done" }],
  ])("%s", (_what, schema, input) => {
    expect(schema.parse(input)).toMatchObject(input);
  });

  it("subtasks carry no status — the field is not in the schema", () => {
    const parsed = CreateSubtasksArgs.parse({
      taskId: "tk_1",
      subtasks: [{ title: "x", status: "Triage" } as never],
    });
    expect(parsed.subtasks[0]).not.toHaveProperty("status");
  });
});

describe("rejected input", () => {
  it.each<[string, z.ZodType, unknown, Array<string | number>, string?]>([
    ["a task with no listId", CreateTaskArgs, { title: "Fix it" }, ["listId"]],
    ["a task with an empty title", CreateTaskArgs, { ...task, title: "" }, ["title"]],
    ["an unknown priority", CreateTaskArgs, { ...task, priority: "P0" }, ["priority"]],
    // Timestamps are epoch ms.
    ["a non-integer dueDate", CreateTaskArgs, { ...task, dueDate: 1.5 }, ["dueDate"]],
    ["a negative dueDate", CreateTaskArgs, { ...task, dueDate: -1 }, ["dueDate"]],
    ["a dueDate string", CreateTaskArgs, { ...task, dueDate: "2026-03-10" }, ["dueDate"]],
    ["an update with no taskId", UpdateTaskArgs, {}, ["taskId"]],
    ["status as a bare string", SearchTasksArgs, { status: "Triage" }, ["status"]],
    ["a search limit over 200", SearchTasksArgs, { limit: 201 }, ["limit"]],
    ["a search limit of 0", SearchTasksArgs, { limit: 0 }, ["limit"]],
    ["an empty bulk create", BulkCreateTasksArgs, { tasks: [] }, ["tasks"]],
    ["a bulk create over 200", BulkCreateTasksArgs, { tasks: repeated(201, task) }, ["tasks"]],
    [
      "a whole batch when one entry is invalid",
      BulkCreateTasksArgs,
      { tasks: [task, { title: "no list" }] },
      ["tasks", 1, "listId"],
    ],
    ["subtasks with no parent", CreateSubtasksArgs, { subtasks: [{ title: "x" }] }, ["taskId"]],
    ["an empty subtask batch", CreateSubtasksArgs, { taskId: "tk_1", subtasks: [] }, ["subtasks"]],
    [
      "over a hundred subtasks",
      CreateSubtasksArgs,
      { taskId: "tk_1", subtasks: repeated(101, { title: "x" }) },
      ["subtasks"],
    ],
    ["a toggle without an explicit done", ToggleSubtaskArgs, { subtaskId: "sb_1" }, ["done"]],
    ["an empty comment", CommentOnTaskArgs, { taskId: "tk_1", body: "" }, ["body"]],
    ["get_task with no taskId", GetTaskArgs, {}, ["taskId"]],
    ["a taskId under 4 characters", GetTaskArgs, { taskId: "tk" }, ["taskId"]],
    ["a rule with no actions", UpsertAutomationArgs, { ...rule, actions: [] }, ["actions"]],
    [
      "an unknown trigger kind",
      UpsertAutomationArgs,
      { ...rule, trigger: { kind: "task_deleted" } },
      ["trigger", "kind"],
    ],
    [
      "an action missing its fields",
      UpsertAutomationArgs,
      { ...rule, actions: [{ kind: "set_status" }] },
      ["actions", 0, "statusName"],
    ],
    ["an audit limit over 500", GetAuditLogArgs, { limit: 501 }, ["limit"]],
    ["a handoff with no list", RequestHandoffArgs, { ...handoff, listId: undefined }, ["listId"]],
    ["a handoff with no recipient", RequestHandoffArgs, { ...handoff, toUserId: undefined }, ["toUserId"]],
    ["a handoff with no title", RequestHandoffArgs, { ...handoff, title: undefined }, ["title"]],
    ["a handoff with no ask", RequestHandoffArgs, { ...handoff, ask: undefined }, ["ask"]],
    ["a handoff with an empty ask", RequestHandoffArgs, { ...handoff, ask: "" }, ["ask"], "Describe what you need."],
    ["a handoff with a non-integer dueDate", RequestHandoffArgs, { ...handoff, dueDate: 1.5 }, ["dueDate"]],
    ["an unknown handoff state filter", ListHandoffsArgs, { states: ["blocked"] }, ["states", 0]],
    ["an empty handoff state filter", ListHandoffsArgs, { states: [] }, ["states"]],
    ["a handoff limit over 100", ListHandoffsArgs, { limit: 101 }, ["limit"]],
    ["an unknown handoff direction", ListHandoffsArgs, { direction: "sideways" }, ["direction"]],
    ["a handoff reply with an empty message", ReplyHandoffArgs, { taskId: "tk_1", message: "" }, ["message"]],
    ["a handoff reply with an unknown state", ReplyHandoffArgs, { taskId: "tk_1", state: "blocked" }, ["state"]],
  ])("%s", (_what, schema, input, path, message) => {
    const issue = schema.safeParse(input).error?.issues[0];
    expect(issue?.path).toEqual(path);
    if (message !== undefined) expect(issue?.message).toBe(message);
  });

  it("refuses a bare handoff reply, which only the whole schema can say — the registered shape cannot", () => {
    const bare = ReplyHandoffArgs.safeParse({ taskId: "tk_1" });
    expect(bare.success).toBe(false);
    expect(bare.error?.issues[0]?.message).toBe("Send a message, a new state, or both.");
    // What registerTool sees: the shape alone lets it through, hence the
    // re-parse inside the tool.
    expect(z.object(ReplyHandoffArgs.shape).safeParse({ taskId: "tk_1" }).success).toBe(true);
  });
});
