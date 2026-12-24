import { describe, expect, it } from "vitest";
import { buildVars, formatDueDate, render, renderTemplate, taskUrl } from "./template.js";
import { createdDelta, HOSTNAME, makeFacts, makeTask, taskDelta, viewOf } from "./testkit.js";

const BOB = { id: "us_bob", name: "Bob", email: "bob@example.com" };

describe("renderTemplate", () => {
  it("substitutes known keys and tolerates whitespace", () => {
    const vars = { "task.title": "Ship it" };
    expect(renderTemplate("{{task.title}}", vars)).toBe("Ship it");
    expect(renderTemplate("{{  task.title  }}", vars)).toBe("Ship it");
  });

  it("leaves unknown placeholders verbatim so typos are visible", () => {
    expect(renderTemplate("hi {{task.nope}}", { "task.title": "x" })).toBe("hi {{task.nope}}");
  });

  it("substitutes every occurrence", () => {
    expect(renderTemplate("{{a}}-{{a}}", { a: "1" })).toBe("1-1");
  });

  it("does not re-scan substituted values", () => {
    expect(renderTemplate("{{a}}", { a: "{{a}}" })).toBe("{{a}}");
  });

  it("passes non-template strings through untouched", () => {
    expect(renderTemplate("Publish", {})).toBe("Publish");
  });
});

describe("buildVars", () => {
  it("exposes the documented variable set", () => {
    const vars = buildVars(viewOf());
    expect(Object.keys(vars).sort()).toEqual([
      "list.name",
      "space.name",
      "task.assignee",
      "task.description",
      "task.dueDate",
      "task.status",
      "task.title",
      "task.url",
    ]);
  });

  it("renders the full documented template surface", () => {
    const facts = makeFacts({
      task: makeTask({
        id: "tk_abc",
        title: "Write the launch article",
        statusId: "st_review",
        dueDate: Date.UTC(2026, 6, 27, 15, 0, 0),
        description: "draft one",
      }),
      assignee: BOB,
    });
    const out = render(
      "{{task.title}} | {{task.status}} | {{task.url}} | {{task.assignee}} | " +
        "{{task.dueDate}} | {{task.description}} | {{list.name}} | {{space.name}}",
      viewOf(facts)
    );
    expect(out).toBe(
      "Write the launch article | IN REVIEW | https://flow.example.com/t/tk_abc | " +
        "Bob | 2026-07-27 | draft one | Content Cycle | Marketing"
    );
  });

  it("swaps {{task.assignee}} to the email address for recipient lists", () => {
    const view = viewOf(makeFacts({ assignee: BOB }));
    expect(render("{{task.assignee}}", view, "email")).toBe("bob@example.com");
    expect(render("{{task.assignee}}", view, "name")).toBe("Bob");
  });

  it("renders an unassigned task's assignee as empty", () => {
    expect(render("[{{task.assignee}}]", viewOf())).toBe("[]");
  });
});

describe("formatDueDate / taskUrl", () => {
  it("formats epoch ms as a UTC date and null as empty", () => {
    expect(formatDueDate(Date.UTC(2026, 0, 2))).toBe("2026-01-02");
    expect(formatDueDate(null)).toBe("");
  });

  it("builds /t/:id urls", () => {
    expect(taskUrl(HOSTNAME, "tk_9")).toBe("https://flow.example.com/t/tk_9");
  });
});

describe("buildTaskView derived fields", () => {
  it("derives added tags from the previous tag list, case-insensitively", () => {
    const facts = makeFacts({ task: makeTask({ tags: ["QA", "Urgent"] }) });
    const view = viewOf(facts, taskDelta({ tags: ["QA", "Urgent"] }, { tags: ["urgent"] }));
    expect(view.addedTags).toEqual(["QA"]);
  });

  it("treats every tag on a freshly created task as added", () => {
    const facts = makeFacts({ task: makeTask({ tags: ["qa"] }) });
    expect(viewOf(facts, createdDelta()).addedTags).toEqual(["qa"]);
  });

  it("resolves the previous status name from prev.statusId", () => {
    const facts = makeFacts({ task: makeTask({ statusId: "st_sent" }) });
    const view = viewOf(facts, taskDelta({ statusId: "st_sent" }, { statusId: "st_editing" }));
    expect(view.prevStatusName).toBe("EDITING");
    expect(view.statusName).toBe("SENT TO CLIENT");
  });
});
