// @vitest-environment happy-dom
import { act } from "preact/test-utils";
import { render } from "preact";
import { useRef } from "preact/hooks";
import { describe, expect, it } from "vitest";
import { mountEach, root, show } from "./testkit.js";
import { useDialogFocus } from "./ui.js";

mountEach();

/** A minimal dialog: two buttons, wired through the hook under test. */
function Dialog({ open = true }: { open?: boolean }) {
  const containerRef = useRef<HTMLDivElement>(null);
  useDialogFocus(containerRef, open);
  return (
    <div ref={containerRef} tabIndex={-1} role="dialog" aria-modal="true">
      <button type="button">first</button>
      <button type="button">last</button>
    </div>
  );
}

function dialogButton(label: "first" | "last"): HTMLButtonElement {
  return root.querySelector<HTMLButtonElement>(`button:${label}-child`)!;
}

/** The control that had focus before the dialog opened. */
function focusedTrigger(): HTMLButtonElement {
  const trigger = document.createElement("button");
  document.body.append(trigger);
  trigger.focus();
  expect(document.activeElement).toBe(trigger);
  return trigger;
}

describe("useDialogFocus", () => {
  it("moves focus into the container on open when nothing inside is already focused", () => {
    show(<Dialog />);
    expect(document.activeElement).toBe(dialogButton("first"));
  });

  it("leaves focus alone when the container already contains it (e.g. an autofocused input)", () => {
    act(() => {
      render(<Dialog />, root);
      // Before the hook's effect runs, the way NewListForm focuses its name field.
      dialogButton("last").focus();
    });
    expect(document.activeElement).toBe(dialogButton("last"));
  });

  it.each([
    { keys: "Tab", shiftKey: false, from: "last", to: "first" },
    { keys: "Shift+Tab", shiftKey: true, from: "first", to: "last" },
  ] as const)("traps $keys within the container", ({ shiftKey, from, to }) => {
    show(<Dialog />);
    expect(document.activeElement).toBe(dialogButton("first"));

    act(() => {
      dialogButton(from).focus();
      document.dispatchEvent(
        new KeyboardEvent("keydown", { key: "Tab", shiftKey, bubbles: true, cancelable: true })
      );
    });
    expect(document.activeElement).toBe(dialogButton(to));
  });

  it.each([
    ["on unmount", null],
    ["when `open` flips false without unmounting", <Dialog open={false} />],
  ])("restores focus to the previously focused element %s", (_when, closed) => {
    const trigger = focusedTrigger();
    show(<Dialog />);
    expect(document.activeElement).not.toBe(trigger);

    show(closed);
    expect(document.activeElement).toBe(trigger);
  });

  it("does nothing while closed", () => {
    const trigger = focusedTrigger();
    show(<Dialog open={false} />);
    expect(document.activeElement).toBe(trigger);
  });
});
