import { beforeEach, describe, expect, it, vi } from "vitest";
import type { EmailIntake, Role } from "@flow/shared";
import { emailIntakeRoutes } from "./email-intake.js";
import { apiClient, authOf, errorOf } from "./testkit.js";

// Real routes and the real workspace() error mapping, over a stubbed DO binding.

const intake: EmailIntake = {
  listId: "ls_acme",
  alias: "acme",
  allowedSenders: ["@example.com", "front.desk@example.org"],
  createdAt: 1_700_000_000_000,
  updatedAt: 1_700_000_000_000,
};

const PATH = "/api/lists/ls_acme/email-intake";
const input = { alias: "acme", allowedSenders: ["@example.com"] };
const stub = { listEmailIntakes: vi.fn(), setEmailIntake: vi.fn() };
const as = (role: Role, vars = {}) => apiClient(role, emailIntakeRoutes, stub, vars);
const DOMAIN = { EMAIL_INTAKE_DOMAIN: "tickets.example.com" };

beforeEach(() => {
  vi.resetAllMocks();
  stub.listEmailIntakes.mockResolvedValue([intake]);
  stub.setEmailIntake.mockResolvedValue(intake);
});

describe("email intake routes — admin gate", () => {
  it.each([
    ["GET", "/api/email-intakes", undefined],
    ["PUT", PATH, input],
    ["DELETE", PATH, undefined],
  ])("403s a member on %s %s", async (method, path, body) => {
    const res = await as("member", DOMAIN)(method, path, body);
    expect(res.status).toBe(403);
    expect(await errorOf(res)).toContain("owner or admin");
    expect(stub.listEmailIntakes).not.toHaveBeenCalled();
    expect(stub.setEmailIntake).not.toHaveBeenCalled();
  });
});

describe("GET /api/email-intakes", () => {
  it.each([
    ["the intake domain", "admin" as const, DOMAIN, "tickets.example.com"],
    ["a null domain when none is configured", "owner" as const, {}, null],
  ])("returns %s beside every intake", async (_what, role, vars, domain) => {
    const res = await as(role, vars)("GET", "/api/email-intakes");
    expect(res.status).toBe(200);
    expect(await res.json()).toEqual({ domain, intakes: [intake] });
  });
});

describe("PUT /api/lists/:listId/email-intake", () => {
  it("normalizes the input and passes the caller's actor", async () => {
    const res = await as("owner")("PUT", PATH, {
      alias: " Acme ",
      allowedSenders: ["@Example.com", " Front.Desk@example.org "],
    });
    expect(res.status).toBe(200);
    expect(await res.json()).toEqual({ intake });
    expect(stub.setEmailIntake).toHaveBeenCalledWith(
      "ls_acme",
      { alias: "acme", allowedSenders: ["@example.com", "front.desk@example.org"] },
      authOf("owner").actor
    );
  });

  it.each([
    [{ ...input, alias: "-acme" }, "alias: Alias must be 1–40 lowercase"],
    [{ ...input, allowedSenders: [] }, "allowedSenders: Add at least one allowed sender or domain."],
    [{ ...input, allowedSenders: ["not-an-address"] }, "Each allowed sender must be an address"],
    [{ allowedSenders: ["@example.com"] }, "alias:"],
  ])("422s an invalid body with the contract's message", async (body, message) => {
    const res = await as("admin")("PUT", PATH, body);
    expect(res.status).toBe(422);
    const error = await errorOf(res);
    expect(error).toContain("invalid request body");
    expect(error).toContain(message);
    expect(stub.setEmailIntake).not.toHaveBeenCalled();
  });

  it.each([
    ["a missing list to 404", "List ls_acme not found.", 404],
    ["a taken alias to 422", 'Alias "acme" is already used by list ls_other.', 422],
  ])("maps %s", async (_what, error, status) => {
    stub.setEmailIntake.mockRejectedValueOnce(new Error(error));
    const res = await as("admin")("PUT", PATH, input);
    expect(res.status).toBe(status);
    expect(await res.json()).toEqual({ error });
  });
});

describe("DELETE /api/lists/:listId/email-intake", () => {
  it("removes the intake through setEmailIntake(listId, null)", async () => {
    stub.setEmailIntake.mockResolvedValueOnce(null);
    const res = await as("admin")("DELETE", PATH);
    expect(res.status).toBe(200);
    expect(await res.json()).toEqual({ ok: true });
    expect(stub.setEmailIntake).toHaveBeenCalledWith("ls_acme", null, authOf("admin").actor);
  });
});
