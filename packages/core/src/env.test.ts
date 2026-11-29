import { describe, expect, it } from "vitest";
import { appHostname, isEmailDryRun, isEmailIntakeReplyEnabled, isSandbox } from "./env.js";

describe("runtime environment predicates (fail-closed defaults)", () => {
  it("isEmailDryRun stays true unless strictly 'false'", () => {
    expect(isEmailDryRun({})).toBe(true);
    expect(isEmailDryRun({ EMAIL_DRY_RUN: "true" })).toBe(true);
    expect(isEmailDryRun({ EMAIL_DRY_RUN: "FALSE" })).toBe(true);
    expect(isEmailDryRun({ EMAIL_DRY_RUN: "0" })).toBe(true);
    expect(isEmailDryRun({ EMAIL_DRY_RUN: "false" })).toBe(false);
  });

  it("isSandbox and isEmailIntakeReplyEnabled require exact 'true'", () => {
    expect(isSandbox({})).toBe(false);
    expect(isSandbox({ SANDBOX: "TRUE" })).toBe(false);
    expect(isSandbox({ SANDBOX: "true" })).toBe(true);

    expect(isEmailIntakeReplyEnabled({})).toBe(false);
    expect(isEmailIntakeReplyEnabled({ EMAIL_INTAKE_REPLY: "1" })).toBe(false);
    expect(isEmailIntakeReplyEnabled({ EMAIL_INTAKE_REPLY: "true" })).toBe(true);
  });

  it("appHostname preserves exact env value when non-empty and falls back when empty", () => {
    expect(appHostname({})).toBe("localhost");
    expect(appHostname({ APP_HOSTNAME: "" })).toBe("localhost");
    expect(appHostname({ APP_HOSTNAME: "" }, "")).toBe("");
    expect(appHostname({ APP_HOSTNAME: "   " })).toBe("   ");
    expect(appHostname({ APP_HOSTNAME: "flow.example.com" })).toBe("flow.example.com");
  });
});
