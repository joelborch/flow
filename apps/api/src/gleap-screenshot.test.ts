import { beforeEach, describe, expect, it, vi } from "vitest";
import type { Env } from "./env.js";

const mocks = vi.hoisted(() => ({
  workspace: vi.fn(),
  resolveInboundActor: vi.fn(),
}));

vi.mock("./do.js", () => ({ workspace: mocks.workspace }));
vi.mock("./auth.js", () => ({ resolveInboundActor: mocks.resolveInboundActor }));

import { authOf } from "./routes/testkit.js";
import {
  assertAllowedGleapAssetUrl,
  GleapScreenshotJobSchema,
  gleapProjectToken,
  gleapRetryDelay,
  reconcileGleapScreenshot,
  type GleapScreenshotJob,
} from "./gleap-screenshot.js";

const job: GleapScreenshotJob = {
  kind: "gleap-screenshot",
  taskId: "tk_delta",
  ticketId: "ticket-71",
  projectId: "project-delta",
  screenshotUrl: "https://storage.gleap.io/screenshots/ticket-71.jpg",
};

describe("Gleap screenshot queue payload", () => {
  it("accepts a direct screenshot without a project id", () => {
    expect(GleapScreenshotJobSchema.parse({ ...job, projectId: "" })).toEqual({ ...job, projectId: "" });
  });

  it("requires a project id when the job must poll the ticket API", () => {
    expect(
      GleapScreenshotJobSchema.safeParse({ ...job, projectId: "", screenshotUrl: null }).success
    ).toBe(false);
  });

  it("uses bounded retry delays", () => {
    expect([1, 2, 3, 4, 99].map(gleapRetryDelay)).toEqual([10, 30, 60, 120, 300]);
  });
});

describe("Gleap project token selection", () => {
  const configured = JSON.stringify({
    "project-delta": "delta-token",
    "project-alpha": "alpha-token",
  });

  it.each([
    ["project-delta", "delta-token"],
    ["project-alpha", "alpha-token"],
    ["project-beta", null],
    ["project", null],
  ])("selects only the token for the exact project id: %s", (projectId, token) => {
    expect(gleapProjectToken(projectId, configured)).toBe(token);
  });

  it.each([undefined, "not-json", "[]", '{"project-delta":""}', '{"project-delta":"delta-token","other":7}'])(
    "fails closed for a missing, malformed, non-object, or invalid map: %s",
    (tokensJson) => {
      expect(gleapProjectToken("project-delta", tokensJson)).toBeNull();
    }
  );
});

describe("Gleap screenshot URL safety", () => {
  const hosts = [".gleap.io", "cdn.example.com"];

  it.each(["gleap.io", "storage.gleap.io", "cdn.example.com"])("allows exact and subdomain matches: %s", (host) => {
    expect(assertAllowedGleapAssetUrl(`https://${host}/x.jpg`, hosts).hostname).toBe(host);
  });

  it.each([
    ["insecure URLs", "http://storage.gleap.io/x.jpg", /must use HTTPS/],
    ["userinfo", "https://gleap.io@evil.example/x.jpg", /user information/],
    ["suffix tricks", "https://notgleap.io/x.jpg", /not allowlisted/],
    ["unknown hosts", "https://evil.example/x.jpg", /not allowlisted/],
  ])("rejects %s", (_what, url, reason) => {
    expect(() => assertAllowedGleapAssetUrl(url, hosts)).toThrow(reason);
  });
});

describe("Gleap screenshot reconciliation", () => {
  const put = vi.fn();
  const getTaskDetail = vi.fn();
  const createAttachment = vi.fn();
  const fetcher = vi.fn();
  const env = {
    ATTACHMENTS: { put, delete: vi.fn() },
    GLEAP_ATTACHMENT_HOSTS: ".gleap.io",
    GLEAP_PROJECT_TOKENS_JSON: '{"project-delta":"development-token"}',
  } as unknown as Env;
  /** A job that has to poll the ticket API for its screenshot. */
  const pollingJob = { ...job, screenshotUrl: null };

  const redirectTo = (location: string) => new Response(null, { status: 302, headers: { location } });
  const jpeg = () =>
    new Response(new Uint8Array([0xff, 0xd8, 0xff]), {
      headers: { "content-type": "image/jpeg", "content-length": "3" },
    });

  beforeEach(() => {
    vi.resetAllMocks();
    getTaskDetail.mockResolvedValue({ attachments: [] });
    createAttachment.mockImplementation((input: Record<string, unknown>) => ({
      ...input,
      storageProvider: "r2",
      driveFileId: null,
      driveWebViewLink: null,
      driveDestination: null,
      migrationState: "r2",
      uploadedBy: "us_gleap",
      createdAt: 1,
    }));
    mocks.workspace.mockReturnValue({ getTaskDetail, createAttachment });
    mocks.resolveInboundActor.mockResolvedValue(authOf("member", "webhook"));
    fetcher.mockImplementation(async () => jpeg());
  });

  it("stores a rendered screenshot as an R2 attachment", async () => {
    const result = await reconcileGleapScreenshot(job, env, fetcher);
    expect(result.status).toBe("attached");
    expect(fetcher).toHaveBeenCalledWith(
      job.screenshotUrl,
      expect.objectContaining({ redirect: "manual" })
    );
    expect(put).toHaveBeenCalledOnce();
    expect(createAttachment).toHaveBeenCalledWith(
      expect.objectContaining({
        taskId: "tk_delta",
        filename: "gleap-ticket-71.jpg",
        size: 3,
        mimeType: "image/jpeg",
      }),
      expect.objectContaining({ via: "webhook" })
    );
  });

  it("does not fetch or store the same screenshot twice", async () => {
    const first = await reconcileGleapScreenshot(job, env, fetcher);
    if (first.status !== "attached") throw new Error(`expected attached, got ${first.status}`);
    const { attachment } = first;
    getTaskDetail.mockResolvedValue({ attachments: [attachment] });

    const second = await reconcileGleapScreenshot(job, env, fetcher);
    expect(second).toEqual({ status: "already-attached", attachment });
    expect(fetcher).toHaveBeenCalledOnce();
    expect(put).toHaveBeenCalledOnce();
    expect(createAttachment).toHaveBeenCalledOnce();
  });

  it("polls Gleap and reports not-ready without touching attachment storage", async () => {
    fetcher.mockResolvedValueOnce(Response.json({ generatingScreenshot: true, screenshotUrl: "" }));

    await expect(reconcileGleapScreenshot(pollingJob, env, fetcher)).resolves.toEqual({ status: "not-ready" });
    expect(put).not.toHaveBeenCalled();
    expect(createAttachment).not.toHaveBeenCalled();
  });

  it("polls Gleap and attaches the image once rendering is complete", async () => {
    fetcher.mockResolvedValueOnce(
      Response.json({ generatingScreenshot: false, screenshotLive: true, screenshotUrl: job.screenshotUrl })
    );

    await expect(reconcileGleapScreenshot(pollingJob, env, fetcher)).resolves.toMatchObject({ status: "attached" });
    expect(fetcher).toHaveBeenNthCalledWith(
      1,
      "https://api.gleap.io/v3/tickets/ticket-71",
      expect.objectContaining({
        headers: { Authorization: "Bearer development-token", project: "project-delta" },
        redirect: "manual",
      })
    );
    expect(fetcher).toHaveBeenNthCalledWith(
      2,
      job.screenshotUrl,
      expect.objectContaining({ redirect: "manual" })
    );
  });

  it.each([
    ["a screenshot URL that redirects to an unknown host", job, "https://evil.example/stolen.jpg", /not allowlisted/],
    [
      "a redirect from the Gleap ticket API",
      pollingJob,
      "https://example.com/ticket-71",
      "Gleap ticket lookup redirected unexpectedly",
    ],
  ])("rejects %s instead of following it", async (_what, screenshotJob, location, error) => {
    fetcher.mockResolvedValueOnce(redirectTo(location));
    await expect(reconcileGleapScreenshot(screenshotJob, env, fetcher)).rejects.toThrow(error);
    expect(fetcher).toHaveBeenCalledOnce();
    expect(put).not.toHaveBeenCalled();
    expect(createAttachment).not.toHaveBeenCalled();
  });

  it("does not poll with a token belonging to another project", async () => {
    const otherProject = { ...env, GLEAP_PROJECT_TOKENS_JSON: '{"project-alpha":"alpha-token"}' };

    await expect(reconcileGleapScreenshot(pollingJob, otherProject, fetcher)).rejects.toThrow(
      /not configured for project project-delta/
    );
    expect(fetcher).not.toHaveBeenCalled();
    expect(put).not.toHaveBeenCalled();
  });
});
