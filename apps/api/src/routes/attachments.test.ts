import { describe, expect, it } from "vitest";
import type { Attachment } from "@flow/shared";
import { authOf, authedApp, workspaceEnv } from "./testkit.js";
import {
  ATTACHMENT_CSP,
  attachmentKey,
  attachmentRoutes,
  contentRangeHeader,
  isAllowedDriveLink,
  mimeEssence,
  parseRangeHeader,
  sanitizeFilename,
} from "./attachments.js";

const SIZE = 1000;

describe("parseRangeHeader", () => {
  const range = (offset: number, length: number) => ({ kind: "range", offset, length });
  const NONE = { kind: "none" };
  const UNSATISFIABLE = { kind: "unsatisfiable" };

  it.each([
    ["treats an absent header as no range", undefined, NONE],
    ["treats a null header as no range", null, NONE],
    ["treats an empty header as no range", "   ", NONE],
    ["parses a closed range inclusively", "bytes=0-99", range(0, 100)],
    ["parses a closed range from its offset", "bytes=100-199", range(100, 100)],
    ["parses an open-ended range as everything from the offset", "bytes=500-", range(500, 500)],
    ["parses a suffix range as the last N bytes", "bytes=-100", range(900, 100)],
    ["clamps a suffix larger than the object to the whole object", "bytes=-5000", range(0, SIZE)],
    ["clamps an end past the last byte rather than failing", "bytes=990-99999", range(990, 10)],
    ["calls a start at the end unsatisfiable", "bytes=1000-", UNSATISFIABLE],
    ["calls a start past the end unsatisfiable", "bytes=5000-6000", UNSATISFIABLE],
    ["calls an inverted range unsatisfiable", "bytes=500-100", UNSATISFIABLE],
    ["calls a zero suffix unsatisfiable", "bytes=-0", UNSATISFIABLE],
    ["serves the whole object for multi-range", "bytes=0-99,200-299", NONE],
    ["serves the whole object for unknown units", "items=0-99", NONE],
    ["serves the whole object for a range with no numbers", "bytes=-", NONE],
    ["tolerates whitespace and casing", "Bytes = 0 - 9", range(0, 10)],
  ])("%s", (_what, header, parsed) => {
    expect(parseRangeHeader(header, SIZE)).toEqual(parsed);
  });

  it.each(["bytes=0-10", "bytes=-10"])("has nothing satisfiable in a zero-byte object: %s", (header) => {
    expect(parseRangeHeader(header, 0)).toEqual(UNSATISFIABLE);
  });
});

describe("contentRangeHeader", () => {
  it.each([
    ["is null when R2 returned no range (a whole-object read)", undefined, null],
    ["builds an inclusive byte range from offset and length", { offset: 0, length: 100 }, "bytes 0-99/1000"],
    ["builds a range that starts mid-object", { offset: 100, length: 100 }, "bytes 100-199/1000"],
    ["fills in a missing length as everything after the offset", { offset: 500 }, "bytes 500-999/1000"],
    ["fills in a missing offset as the start of the object", { length: 10 }, "bytes 0-9/1000"],
    ["resolves a suffix range against the size", { suffix: 100 }, "bytes 900-999/1000"],
    ["clamps a suffix larger than the object", { suffix: 5000 }, "bytes 0-999/1000"],
  ])("%s", (_what, range, header) => {
    expect(contentRangeHeader(range, SIZE)).toBe(header);
  });

  it("round-trips a parsed range back to the header a 206 should carry", () => {
    const parsed = parseRangeHeader("bytes=250-749", SIZE);
    if (parsed.kind !== "range") throw new Error(`expected a range, got ${parsed.kind}`);
    expect(contentRangeHeader({ offset: parsed.offset, length: parsed.length }, SIZE)).toBe(
      "bytes 250-749/1000"
    );
  });
});

describe("sanitizeFilename", () => {
  it.each([
    ["strips path separators so a key cannot escape its prefix", "../../etc/passwd", "passwd"],
    ["strips Windows separators too", "C:\\Users\\alice\\report.pdf", "report.pdf"],
    ["falls back for an empty name", "", "upload.bin"],
    ["falls back for a traversal-only name", "..", "upload.bin"],
  ])("%s", (_what, filename, safe) => {
    expect(sanitizeFilename(filename)).toBe(safe);
  });

  it("is applied by attachmentKey", () => {
    expect(attachmentKey("tk_1", "at_1", "../evil.png")).toBe("at/tk_1/at_1/evil.png");
  });
});

describe("isAllowedDriveLink", () => {
  // Only HTTPS Google Drive links.
  it.each([
    ["https://drive.google.com/file/d/abc/view", true],
    ["http://drive.google.com/file/d/abc/view", false],
    ["https://drive.google.com.evil.test/file/d/abc/view", false],
    ["not a url", false],
  ])("%s: %s", (link, allowed) => {
    expect(isAllowedDriveLink(link)).toBe(allowed);
  });
});

describe("mimeEssence", () => {
  it.each([
    ["drops parameters and lowercases", "Text/HTML; charset=utf-8", "text/html"],
    ["keeps a structured suffix", "image/svg+xml", "image/svg+xml"],
    ["is null for a missing type", undefined, null],
    ["is null for an empty type", "", null],
    ["is null for anything that is not a type/subtype pair", "html", null],
    ["is null for a header-injection attempt", "text/html\r\nX-Evil: 1", null],
  ])("%s", (_what, mimeType, essence) => {
    expect(mimeEssence(mimeType)).toBe(essence);
  });
});

// Attachment bytes are user-controlled and served from the app's own origin,
// so an SVG or HTML upload opened by an admin would run script with the admin's
// session. These drive the real download route against a stubbed DO and R2.
describe("GET /api/attachments/:id — download headers", () => {
  const BYTES = new TextEncoder().encode("0123456789");

  const metaOf = (filename: string, mimeType: string): Attachment => ({
    id: "at_test",
    taskId: "tk_test",
    filename,
    r2Key: `at/tk_test/at_test/${filename}`,
    storageProvider: "r2",
    driveFileId: null,
    driveWebViewLink: null,
    driveDestination: null,
    migrationState: "r2",
    size: BYTES.byteLength,
    mimeType,
    uploadedBy: "us_member",
    createdAt: 1_700_000_000_000,
  });

  /**
   * A stored object as a pre-fix upload left it: `inline` disposition and the
   * uploader's type in httpMetadata, which writeHttpMetadata() copies out. Like
   * R2, it leaves the body out when `notModified` says a precondition failed.
   */
  function r2With(meta: Attachment, notModified: boolean) {
    return {
      get: async (_key: string, options?: { range?: { offset: number; length: number } }) => {
        const range = options?.range;
        const slice = range ? BYTES.slice(range.offset, range.offset + range.length) : BYTES;
        return {
          size: BYTES.byteLength,
          httpEtag: '"etag-1"',
          range,
          writeHttpMetadata(headers: Headers) {
            headers.set("Content-Type", meta.mimeType);
            headers.set("Content-Disposition", `inline; filename="${meta.filename}"`);
          },
          ...(notModified ? {} : { body: new Blob([slice]).stream() }),
        };
      },
    };
  }

  async function download(meta: Attachment, headers: Record<string, string> = {}) {
    const stub = {
      getAttachment: async () => meta,
      getTaskDetail: async () => ({ attachments: [meta] }),
    };
    const env = workspaceEnv(stub, { ATTACHMENTS: r2With(meta, "If-None-Match" in headers) });
    const app = authedApp(authOf("admin", "ui"), attachmentRoutes);
    return app.request(`/api/attachments/${meta.id}`, { headers }, env);
  }

  function expectLockedDown(res: Response) {
    expect(res.headers.get("X-Content-Type-Options")).toBe("nosniff");
    expect(res.headers.get("Content-Security-Policy")).toBe(ATTACHMENT_CSP);
    expect(ATTACHMENT_CSP).toContain("default-src 'none'");
    expect(ATTACHMENT_CSP).toMatch(/(^|; )sandbox($|;)/);
  }

  it.each([
    [
      "downloads an SVG rather than rendering it, overriding the stored inline",
      metaOf("evil.svg", "image/svg+xml"),
      "image/svg+xml",
      /^attachment; filename="evil\.svg"/,
    ],
    [
      "downloads an HTML file rather than rendering it",
      metaOf("evil.html", "text/html; charset=utf-8"),
      "text/html",
      /^attachment; /,
    ],
    [
      "still shows a PNG inline, with the same lockdown headers",
      metaOf("shot.png", "image/png"),
      "image/png",
      /^inline; filename="shot\.png"/,
    ],
    ["downloads a PDF", metaOf("report.pdf", "application/pdf"), "application/pdf", /^attachment; /],
    [
      "serves a malformed stored type as an opaque download",
      metaOf("x.bin", "not a mime type"),
      "application/octet-stream",
      /^attachment; /,
    ],
  ])("%s", async (_what, meta, contentType, disposition) => {
    const res = await download(meta);
    expect(res.status).toBe(200);
    expect(res.headers.get("Content-Type")).toBe(contentType);
    expect(res.headers.get("Content-Disposition")).toMatch(disposition);
    expectLockedDown(res);
    expect(await res.text()).toBe("0123456789");
  });

  it.each<[number, string, Record<string, string>, string | null, string | undefined]>([
    [206, "partial response", { Range: "bytes=0-3" }, "bytes 0-3/10", "attachment"],
    [304, "not modified", { "If-None-Match": '"etag-1"' }, null, "attachment"],
    [416, "unsatisfiable range", { Range: "bytes=500-" }, "bytes */10", undefined],
  ])("keeps the lockdown on a %i %s", async (status, _what, headers, contentRange, disposition) => {
    const res = await download(metaOf("evil.svg", "image/svg+xml"), headers);
    expect(res.status).toBe(status);
    expect(res.headers.get("Content-Range")).toBe(contentRange);
    expect(res.headers.get("Content-Disposition")?.split(";")[0]).toBe(disposition);
    expectLockedDown(res);
  });
});
