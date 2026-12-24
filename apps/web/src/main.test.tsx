// @vitest-environment happy-dom
import { act } from "preact/test-utils";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { dismissToast, toast, toasts } from "./lib/toast.js";
import { Toasts } from "./main.js";
import { mountEach, root, show } from "./shell/testkit.js";

beforeEach(() => {
  vi.useFakeTimers();
  toasts.value = [];
});

afterEach(() => {
  toasts.value = [];
  vi.useRealTimers();
});

mountEach();

describe("Toasts", () => {
  it("mounts a polite status live region even when empty, and announces active toasts inside it", () => {
    show(<Toasts />);

    const region = root.querySelector('[role="status"]');
    expect(region).not.toBeNull();
    expect(region?.getAttribute("aria-live")).toBe("polite");
    expect(region?.textContent).toBe("");

    let id = 0;
    act(() => {
      id = toast("Task saved");
    });

    expect(region?.textContent).toContain("Task saved");

    act(() => dismissToast(id));

    expect(root.querySelector('[role="status"]')?.getAttribute("aria-live")).toBe("polite");
    expect(region?.textContent).toBe("");
  });
});
