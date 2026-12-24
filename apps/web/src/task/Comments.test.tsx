// @vitest-environment happy-dom
import { act } from "preact/test-utils";
import { describe, expect, it, vi } from "vitest";
import type { Comment } from "@flow/shared";
import { BLAKE, mountEach, root, show } from "../shell/testkit.js";
import { users } from "../store/index.js";
import { CommentComposer, Comments } from "./Comments.js";

mountEach();

function comment(id: string, over: Partial<Comment> = {}): Comment {
  return {
    id,
    taskId: "tk_1",
    authorId: BLAKE.id,
    body: `Reply ${id}`,
    createdAt: Number(id.slice(3)),
    via: "ui",
    emailTo: null,
    emailStatus: null,
    ...over,
  };
}

describe("CommentComposer", () => {
  const textarea = () => root.querySelector("textarea")!;
  const type = (text: string) =>
    act(() => {
      textarea().value = text;
      textarea().dispatchEvent(new Event("input", { bubbles: true }));
    });

  async function send(text: string, onSend: (body: string) => Promise<boolean>): Promise<void> {
    show(<CommentComposer onSend={onSend} />);
    await type(text);
    await act(() => root.querySelector("button")!.click());
  }

  it("clears the draft once the comment posts", async () => {
    const onSend = vi.fn().mockResolvedValue(true);
    await send("Looks good", onSend);
    expect(onSend).toHaveBeenCalledWith("Looks good");
    expect(textarea().value).toBe("");
  });

  it("puts the draft back when the post fails", async () => {
    await send("Please re-run the proof  ", async () => false);
    expect(textarea().value).toBe("Please re-run the proof  ");
  });

  it("keeps a new draft typed while the failed post was in flight", async () => {
    let finish!: (ok: boolean) => void;
    await send("First thought", () => new Promise((r) => (finish = r)));
    expect(textarea().value).toBe("");
    await type("Second thought");
    await act(async () => finish(false));
    expect(textarea().value).toBe("Second thought");
  });
});

describe("Comments", () => {
  it("labels agent-written replies and leaves human ones alone", () => {
    users.value = [{ ...BLAKE, name: "Blake" }];
    // Comments loaded before `via` existed carry no field at all.
    const { via: _via, ...unrecorded } = comment("cm_5");
    const thread = [
      comment("cm_1", { via: "api" }),
      comment("cm_2", { via: "mcp" }),
      comment("cm_3", { via: "ui" }),
      comment("cm_4", { via: null }),
      unrecorded as Comment,
    ];
    show(<Comments comments={thread} />);

    const labelled = Array.from(root.querySelectorAll("li")).map((li) =>
      Array.from(li.querySelectorAll("span")).some((s) => s.textContent === "agent")
    );
    expect(labelled).toEqual([true, true, false, false, false]);
    expect(root.querySelector('[title="Written by Blake\'s agent"]')).not.toBeNull();
  });

  it.each([
    ["sending", "Sending to pat@clinic.example…"],
    ["sent", "Emailed to pat@clinic.example"],
    ["failed", "Email to pat@clinic.example failed"],
  ] as const)("says who a %s comment is emailed to", (emailStatus, text) => {
    show(<Comments comments={[comment("cm_9", { emailTo: "pat@clinic.example", emailStatus })]} />);
    expect(root.textContent).toContain(text);
  });

  it("says nothing about email on an internal comment", () => {
    show(<Comments comments={[comment("cm_9")]} />);
    expect(root.textContent).not.toMatch(/Emailed|Sending to|failed/);
  });
});
