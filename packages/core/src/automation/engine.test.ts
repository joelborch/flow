import { describe, expect, it } from "vitest";
import { type Action, AUTOMATION_MAX_DEPTH, type AutomationRule, WebhookPayload } from "@flow/shared";
import { evaluateAutomations, isDepthExceeded, loadEnabledRules } from "./engine.js";
import { createdDelta, makeCtx, makeFacts, makeRule, makeTask, subtaskDelta, taskDelta } from "./testkit.js";

type CtxOptions = NonNullable<Parameters<typeof makeCtx>[0]>;

/** Runs one turn with `rules` in place (by default a task creation) and hands back what it left behind. */
function evaluate(
  rules: Partial<AutomationRule>[],
  { delta = createdDelta(), ...opts }: Omit<CtxOptions, "rules"> & { delta?: ReturnType<typeof taskDelta> } = {}
) {
  const ctx = makeCtx({ rules: rules.map(makeRule), ...opts });
  evaluateAutomations(ctx, delta);
  return ctx;
}

const appliedKinds = (ctx: ReturnType<typeof makeCtx>) => ctx.applied.map((a) => a.action.kind);

const BOB = { id: "us_bob", name: "Bob", email: "bob@example.com" };

describe("loadEnabledRules", () => {
  it("returns only enabled rules and skips malformed json", () => {
    const ctx = makeCtx({
      rules: [
        makeRule({ id: "ar_on", enabled: true }),
        makeRule({ id: "ar_off", enabled: false }),
        // A rule missing `actions` — must be dropped, not thrown on.
        makeRule({ id: "ar_bad", actions: [] }),
      ],
    });
    expect(loadEnabledRules(ctx.sql).map((r) => r.id)).toEqual(["ar_on"]);
  });

  it("returns nothing rather than throwing when the table is unreadable", () => {
    const { sql } = makeCtx({ rules: [makeRule()] });
    sql.exec("DROP TABLE automation_rules");
    expect(loadEnabledRules(sql)).toEqual([]);
  });
});

describe("depth cap", () => {
  it("isDepthExceeded trips exactly at AUTOMATION_MAX_DEPTH", () => {
    expect(AUTOMATION_MAX_DEPTH).toBe(5);
    expect(isDepthExceeded(AUTOMATION_MAX_DEPTH - 1)).toBe(false);
    expect(isDepthExceeded(AUTOMATION_MAX_DEPTH)).toBe(true);
    expect(isDepthExceeded(AUTOMATION_MAX_DEPTH + 1)).toBe(true);
  });

  it("passes depth + 1 into applyAction so nested turns count", () => {
    const action: Action = { kind: "set_status", statusName: "APPROVED" };
    const ctx = evaluate([{ actions: [action] }], { depth: 2 });
    expect(ctx.applied).toEqual([{ action, taskId: "tk_1", depth: 3, ruleId: "ar_1" }]);
  });

  it("passes the firing rule's id so the DO can attribute the audit row", () => {
    expect(evaluate([{ id: "ar_publish" }]).applied[0]?.ruleId).toBe("ar_publish");
  });

  it("tags each action with its own rule when two rules match one delta", () => {
    const ctx = evaluate([
      { id: "ar_one", actions: [{ kind: "add_tags", tags: ["one"] }] },
      { id: "ar_two", actions: [{ kind: "add_tags", tags: ["two"] }] },
    ]);
    expect(ctx.applied.map((a) => a.ruleId)).toEqual(["ar_one", "ar_two"]);
  });

  it("runs the last allowed hop at depth 4", () => {
    const ctx = evaluate([{}], { depth: AUTOMATION_MAX_DEPTH - 1 });
    expect(ctx.applied).toHaveLength(1);
    expect(ctx.runs[0]?.results).toEqual([
      { action: "add_tags", ok: true, dryRun: false, detail: "tags += touched" },
    ]);
  });

  it("hard stops at the cap, applying nothing but still logging a run", () => {
    const actions: Action[] = [
      { kind: "add_tags", tags: ["touched"] },
      { kind: "call_webhook", url: "https://example.com/hook", secret: null },
    ];
    const ctx = evaluate([{ actions }], { depth: AUTOMATION_MAX_DEPTH });

    expect(ctx.applied).toEqual([]);
    expect(ctx.queued).toEqual([]);
    expect(ctx.runs).toHaveLength(1);
    expect(ctx.runs[0]).toMatchObject({
      depth: AUTOMATION_MAX_DEPTH,
      results: [
        {
          action: "*",
          ok: false,
          detail: "automation depth cap (5) reached at depth 5; 2 action(s) skipped",
        },
      ],
    });
  });
});

describe("evaluateAutomations", () => {
  it.each<[string, Partial<AutomationRule>]>([
    ["is scoped to another list", { scope: { kind: "list", listId: "ls_other" } }],
    ["has a failing condition", { conditions: [{ kind: "status_is", names: ["IN REVIEW"] }] }],
  ])("skips a rule that %s and logs nothing for it", (_case, rule) => {
    const ctx = evaluate([rule]);
    expect(ctx.runs).toEqual([]);
    expect(ctx.applied).toEqual([]);
  });

  it("runs actions in declared order", () => {
    const ctx = evaluate([
      {
        actions: [
          { kind: "set_status", statusName: "APPROVED" },
          { kind: "create_subtask", title: "publish {{task.title}}", assigneeId: "us_bob", dueInDays: null },
          { kind: "add_tags", tags: ["done"] },
        ],
      },
    ]);
    expect(appliedKinds(ctx)).toEqual(["set_status", "create_subtask", "add_tags"]);
  });

  it("renders create_subtask titles before handing them to the DO", () => {
    const action: Action = { kind: "create_subtask", title: "{{task.title}}", assigneeId: null, dueInDays: null };
    const ctx = evaluate([{ trigger: { kind: "tag_added", tags: ["assign"] }, actions: [action] }], {
      facts: makeFacts({ task: makeTask({ title: "Redo the hero image", tags: ["assign"] }) }),
      delta: taskDelta({ tags: ["assign"] }, { tags: [] }),
    });
    expect(ctx.applied[0]?.action).toEqual({ ...action, title: "Redo the hero image" });
  });

  it("renders create_task fields before handing the cross-list create to the DO", () => {
    const action: Action = {
      kind: "create_task",
      listId: "ls_verification",
      title: "{{task.title}}",
      description: "{{task.description}}",
      statusName: "TO DO",
      assigneeId: null,
      priority: null,
      dueInDays: null,
      tags: [],
    };
    const rendered = { title: "Refresh the pricing page", description: "Replace the old rate card" };
    const ctx = evaluate([{ actions: [action] }], { facts: makeFacts({ task: makeTask(rendered) }) });
    expect(ctx.applied[0]?.action).toEqual({ ...action, ...rendered });
  });

  it.each<Action>([
    { kind: "remove_tags", tags: ["from-content-pipeline"] },
    {
      kind: "create_next_recurring_task",
      recurrence: { kind: "monthly", interval: 3 },
      timeZone: "America/New_York",
      identityTag: "todoist-source-quarterly",
      statusName: "To Do",
    },
  ])("hands $kind to the DO unchanged", (action) => {
    expect(evaluate([{ actions: [action] }]).applied[0]?.action).toEqual(action);
  });

  it("enqueues a signed webhook envelope rather than calling out inline", () => {
    const task = makeTask({
      title: "Proofread the draft article",
      description: "Review https://docs.google.com/document/d/example/edit",
      tags: ["qa"],
      priority: "high",
      dueDate: 1_700_086_400_000,
      clickupId: "86legacy",
    });
    const ctx = evaluate(
      [
        {
          trigger: { kind: "tag_added", tags: ["qa"] },
          actions: [{ kind: "call_webhook", url: "https://hooks.example.com/api/hook", secret: "s3cret" }],
        },
      ],
      { facts: makeFacts({ task, assignee: BOB }), delta: taskDelta({ tags: ["qa"] }, { tags: [] }) }
    );

    expect(ctx.applied).toEqual([]);
    expect(ctx.queued).toHaveLength(1);
    const payload = ctx.queued[0];
    if (payload?.kind !== "webhook") throw new Error("expected webhook");
    expect(payload.url).toBe("https://hooks.example.com/api/hook");
    expect(payload.secret).toBe("s3cret");
    expect(payload.body).toMatchObject({
      event: "task.tag_added",
      task,
      payload: expect.objectContaining({
        id: "tk_1",
        flow_id: "tk_1",
        clickup_id: "86legacy",
        name: "Proofread the draft article",
        title: "Proofread the draft article",
        description: "Review https://docs.google.com/document/d/example/edit",
        text_content: "Review https://docs.google.com/document/d/example/edit",
        status: { status: "To Do" },
        list: { id: "ls_1", name: "Content Cycle" },
        space: { id: "sp_1", name: "Marketing" },
        assignees: [{ id: "us_bob", username: "Bob", email: "bob@example.com" }],
        priority: { priority: "high" },
        due_date: "1700086400000",
        tags: [{ name: "qa" }],
        url: "https://flow.example.com/t/tk_1",
      }),
      workspace: "flow.example.com",
    });
    expect(WebhookPayload.safeParse(payload.body).success).toBe(true);
    // Automation-only extras must not leak onto the wire.
    expect(payload.body.delta).not.toHaveProperty("prev");
    expect(payload.body.delta).not.toHaveProperty("taskId");
  });

  it("renders email templates and flags dry-run in the run log", () => {
    const ctx = evaluate(
      [
        {
          actions: [
            {
              kind: "send_email",
              to: ["{{task.assignee}}", "ops@example.com"],
              cc: ["reviewer@example.com"],
              bcc: ["audit@example.com"],
              subject: "[{{space.name}}] {{task.title}}",
              body: "See {{task.url}}",
            },
          ],
        },
      ],
      { facts: makeFacts({ task: makeTask({ title: "Publish" }), assignee: BOB }) }
    );
    expect(ctx.queued).toEqual([
      {
        kind: "email",
        to: ["bob@example.com", "ops@example.com"],
        cc: ["reviewer@example.com"],
        bcc: ["audit@example.com"],
        subject: "[Marketing] Publish",
        body: "See https://flow.example.com/t/tk_1",
        ruleId: "ar_1",
        taskId: "tk_1",
      },
    ]);
    expect(ctx.runs[0]?.results[0]?.dryRun).toBe(true);
  });

  it("drops unresolvable recipients and fails the action when none remain", () => {
    const ctx = evaluate(
      [{ actions: [{ kind: "send_email", to: ["{{task.assignee}}"], subject: "s", body: "b" }] }],
      { emailDryRun: false }
    );
    expect(ctx.queued).toEqual([]);
    expect(ctx.runs[0]?.results).toEqual([
      { action: "send_email", ok: false, dryRun: false, detail: "no resolvable recipients" },
    ]);
  });

  it("records a failing action without aborting the rest of the rule", () => {
    const actions: Action[] = [
      { kind: "set_status", statusName: "boom" },
      { kind: "add_tags", tags: ["still-ran"] },
    ];
    const ctx = makeCtx({ rules: [makeRule({ actions })] });
    ctx.applyAction = (action, taskId, depth) => {
      if (action.kind === "set_status") throw new Error("unknown status");
      ctx.applied.push({ action, taskId, depth });
    };
    evaluateAutomations(ctx, createdDelta());

    expect(ctx.runs[0]?.results).toMatchObject([
      { action: "set_status", ok: false, detail: "unknown status" },
      { action: "add_tags", ok: true },
    ]);
    expect(appliedKinds(ctx)).toEqual(["add_tags"]);
  });

  it("fires an all_subtasks_done + status_is rule (the review-complete case)", () => {
    const ctx = evaluate(
      [
        {
          trigger: { kind: "all_subtasks_done" },
          conditions: [{ kind: "status_is", names: ["IN REVIEW"] }],
          actions: [
            { kind: "set_status", statusName: "APPROVED" },
            { kind: "create_subtask", title: "publish the launch article", assigneeId: "us_bob", dueInDays: null },
          ],
        },
      ],
      {
        facts: makeFacts({ task: makeTask({ statusId: "st_review" }), subtaskTotal: 2, subtaskDone: 2 }),
        delta: subtaskDelta(),
      }
    );
    expect(appliedKinds(ctx)).toEqual(["set_status", "create_subtask"]);
    expect(ctx.runs[0]?.trigger).toBe("task.all_subtasks_done");
  });

  it("never throws when the task has vanished mid-turn", () => {
    const ctx = makeCtx({ rules: [makeRule()] });
    ctx.loadTaskFacts = () => null;
    expect(() => evaluateAutomations(ctx, createdDelta())).not.toThrow();
    expect(ctx.runs).toEqual([]);
  });
});
