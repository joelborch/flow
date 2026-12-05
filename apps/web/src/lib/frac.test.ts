import { describe, expect, it } from "vitest";
import { append, between } from "./frac.js";

describe("between", () => {
  it("returns 0 when both neighbors are undefined", () => {
    expect(between(undefined, undefined)).toBe(0);
  });

  it("steps by 1 at either end of a column", () => {
    expect(between(undefined, 0)).toBe(-1);
    expect(between(undefined, 5)).toBe(4);
    expect(between(0, undefined)).toBe(1);
    expect(between(5, undefined)).toBe(6);
  });

  it("returns the midpoint between two neighbors", () => {
    expect(between(0, 1)).toBe(0.5);
    expect(between(1, 2)).toBe(1.5);
    expect(between(-2, 2)).toBe(0);
    expect(between(0.25, 0.75)).toBe(0.5);
  });

  it("returns null when after - before < 1e-6 and splits at or above 1e-6", () => {
    expect(between(0, 1e-6)).toBe(5e-7);
    expect(between(0, 2e-6)).toBe(1e-6);
    expect(between(0, 1e-6 - 1e-12)).toBeNull();
    expect(between(0, 5e-7)).toBeNull();
    expect(between(1, 1)).toBeNull();
    expect(between(2, 1)).toBeNull();
  });

  it("returns null after repeated midpoint inserts collapse the gap", () => {
    let before = 0;
    const after = 1;
    let inserts = 0;
    let next: number | null = between(before, after);

    while (next !== null && inserts < 100) {
      expect(next).toBeGreaterThan(before);
      expect(next).toBeLessThan(after);
      before = next;
      inserts++;
      next = between(before, after);
    }

    expect(next).toBeNull();
    expect(inserts).toBeGreaterThan(1);
    expect(inserts).toBeLessThan(100);
  });
});

describe("append", () => {
  it("returns 0 for an empty array", () => {
    expect(append([])).toBe(0);
  });

  it("steps by 1 past the maximum position even when input is unsorted", () => {
    expect(append([0, 1, 2])).toBe(3);
    expect(append([10, 2, 7, -1])).toBe(11);
    expect(append([-5, -2, -10])).toBe(-1);
    expect(append([0.5, 1.25, 0.75])).toBe(2.25);
  });

  it("does not mutate the input array", () => {
    const positions = [3, 1, 2];
    expect(append(positions)).toBe(4);
    expect(positions).toEqual([3, 1, 2]);
  });
});
