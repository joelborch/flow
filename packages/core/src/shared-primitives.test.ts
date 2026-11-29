import { describe, expect, it } from "vitest";
import {
  errorMessage,
  findOpenStatus,
  isRecord,
  isSnoozed,
  type Status,
} from "@flow/shared";

describe("@flow/shared primitives", () => {
  it("isRecord accepts plain objects and rejects null, arrays, and primitives", () => {
    expect(isRecord({})).toBe(true);
    expect(isRecord({ a: 1 })).toBe(true);
    expect(isRecord(null)).toBe(false);
    expect(isRecord(undefined)).toBe(false);
    expect(isRecord([])).toBe(false);
    expect(isRecord("str")).toBe(false);
    expect(isRecord(42)).toBe(false);
  });

  it("errorMessage preserves Error.message and stringifies non-Error values", () => {
    expect(errorMessage(new Error("boom"))).toBe("boom");
    expect(errorMessage("plain failure")).toBe("plain failure");
    expect(errorMessage(404)).toBe("404");
  });

  it("isSnoozed enforces exclusive future boundary", () => {
    expect(isSnoozed(null, 1_000)).toBe(false);
    expect(isSnoozed(999, 1_000)).toBe(false);
    expect(isSnoozed(1_000, 1_000)).toBe(false);
    expect(isSnoozed(1_001, 1_000)).toBe(true);
  });

  it("findOpenStatus picks the first open status by position or falls back to position order", () => {
    const unsorted: Status[] = [
      { id: "st_closed", name: "Done", color: "#22c55e", type: "closed", position: 2 },
      { id: "st_custom", name: "Triage", color: "#3b82f6", type: "custom", position: 0 },
      { id: "st_open", name: "Open", color: "#8b8f9a", type: "open", position: 1 },
    ];
    expect(findOpenStatus(unsorted)?.id).toBe("st_open");

    const noOpen: Status[] = [
      { id: "st_b", name: "B", color: "#000", type: "custom", position: 2 },
      { id: "st_a", name: "A", color: "#000", type: "custom", position: 1 },
    ];
    expect(findOpenStatus(noOpen)?.id).toBe("st_a");
    expect(findOpenStatus([])).toBeUndefined();
  });
});
