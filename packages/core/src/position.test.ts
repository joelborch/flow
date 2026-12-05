import { describe, expect, it } from "vitest";
import { POSITION_STEP, between, needsRebalance } from "./position.js";

describe("between", () => {
  it("starts at POSITION_STEP when neither neighbor exists", () => {
    expect(POSITION_STEP).toBe(1024);
    expect(between(null, null)).toBe(POSITION_STEP);
  });

  it("steps POSITION_STEP below next when inserting at the start", () => {
    expect(between(null, 2048)).toBe(1024);
    expect(between(null, 1024)).toBe(0);
    expect(between(null, 500)).toBe(-524);
  });

  it("steps POSITION_STEP above prev when inserting at the end", () => {
    expect(between(1024, null)).toBe(2048);
    expect(between(0, null)).toBe(1024);
    expect(between(-500, null)).toBe(524);
  });

  it("returns the midpoint when both neighbors exist", () => {
    expect(between(0, 1024)).toBe(512);
    expect(between(1024, 2048)).toBe(1536);
    expect(between(1, 2)).toBe(1.5);
    expect(between(-100, 100)).toBe(0);
  });

  it("still returns a numeric midpoint below 1e-6 rather than null", () => {
    expect(between(0, 1e-7)).toBe(5e-8);
  });
});

describe("needsRebalance", () => {
  it("returns false when either neighbor is null", () => {
    expect(needsRebalance(null, null)).toBe(false);
    expect(needsRebalance(null, 0)).toBe(false);
    expect(needsRebalance(0, null)).toBe(false);
    expect(needsRebalance(null, 1e-9)).toBe(false);
    expect(needsRebalance(1e-9, null)).toBe(false);
  });

  it("uses a strict < 1e-6 gap threshold", () => {
    expect(needsRebalance(0, 1e-6)).toBe(false);
    expect(needsRebalance(0, 1e-6 + 1e-12)).toBe(false);
    expect(needsRebalance(0, 2e-6)).toBe(false);
    expect(needsRebalance(1024, 2048)).toBe(false);

    expect(needsRebalance(0, 1e-6 - 1e-12)).toBe(true);
    expect(needsRebalance(0, 5e-7)).toBe(true);
    expect(needsRebalance(1, 1 + 5e-7)).toBe(true);
    expect(needsRebalance(5, 5)).toBe(true);
  });

  it("checks absolute distance regardless of argument order", () => {
    expect(needsRebalance(1e-6, 0)).toBe(false);
    expect(needsRebalance(5e-7, 0)).toBe(true);
  });

  it("triggers after repeated midpoint inserts between the same two neighbors", () => {
    let prev = POSITION_STEP;
    const next = POSITION_STEP * 2;
    let inserts = 0;

    while (!needsRebalance(prev, next) && inserts < 100) {
      const mid = between(prev, next);
      expect(mid).toBeGreaterThan(prev);
      expect(mid).toBeLessThan(next);
      prev = mid;
      inserts++;
    }

    expect(inserts).toBeGreaterThan(1);
    expect(inserts).toBeLessThan(100);
    expect(needsRebalance(prev, next)).toBe(true);
  });
});
