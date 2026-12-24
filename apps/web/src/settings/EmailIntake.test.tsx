// @vitest-environment happy-dom
import { act } from "preact/test-utils";
import type { EmailIntake, User } from "@flow/shared";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { Settings } from "./index.js";
import { parseSenders } from "./EmailIntake.js";
import { activeTab } from "./route.js";
import { lists, me, spaces } from "../store/index.js";
import { AVERY, BLAKE, fakeList, fakeSpace, mountEach, root, show } from "../shell/testkit.js";

const DOMAIN = "tickets.example.com";

const ACME: EmailIntake = {
  listId: "li_acme",
  alias: "acme",
  allowedSenders: ["dr@clinic.example", "@lab.example"],
  createdAt: 1,
  updatedAt: 1,
};

type Handler = (body: unknown) => Response;
type Call = { method: string; url: string; body: unknown };

let calls: Call[];

/** Routes by "METHOD /path". Anything unlisted gets sane defaults so the
 *  webhook panel beside the intake section loads quietly. */
function mockApi(overrides: Record<string, Handler> = {}): void {
  calls = [];
  vi.stubGlobal(
    "fetch",
    vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = String(input);
      const method = init?.method ?? "GET";
      const body = init?.body ? (JSON.parse(String(init.body)) as unknown) : undefined;
      calls.push({ method, url, body });
      const key = `${method} ${url}`;
      const handler = overrides[key];
      if (handler) return handler(body);
      if (key === "GET /api/email-intakes") return Response.json({ domain: DOMAIN, intakes: [ACME] });
      if (method === "GET" && url.startsWith("/api/lists/")) {
        return Response.json({ list: {}, inboundEnabled: false, tasks: [] });
      }
      return Response.json({ error: `unmocked ${key}` }, { status: 404 });
    })
  );
}

/** Echoes a PUT body back as the saved intake, the way the API answers. */
function echoPut(listId: string): Handler {
  return (body) => {
    const input = body as { alias: string; allowedSenders: string[] };
    return Response.json({ intake: { listId, ...input, createdAt: 2, updatedAt: 2 } });
  };
}

async function settle(): Promise<void> {
  for (let i = 0; i < 3; i++) {
    await act(async () => {
      await new Promise((resolve) => setTimeout(resolve, 0));
    });
  }
}

async function renderInbound(user: User): Promise<void> {
  me.value = user;
  activeTab.value = "inbound";
  show(<Settings />);
  await settle();
}

/** Accessible name: aria-label when present, otherwise the visible text. */
function button(name: string): HTMLButtonElement {
  const match = Array.from(root.querySelectorAll("button")).find(
    (b) => (b.getAttribute("aria-label") ?? b.textContent?.trim()) === name
  );
  if (!match) throw new Error(`No button named "${name}"`);
  return match;
}

function field<T extends HTMLElement>(selector: string): T {
  const el = root.querySelector<T>(selector);
  if (!el) throw new Error(`No element matching ${selector}`);
  return el;
}

function typeInto(el: HTMLInputElement | HTMLTextAreaElement, value: string): void {
  act(() => {
    el.value = value;
    el.dispatchEvent(new Event("input", { bubbles: true }));
  });
}

async function click(el: HTMLElement): Promise<void> {
  act(() => {
    el.click();
  });
  await settle();
}

function putCalls(): Call[] {
  return calls.filter((c) => c.method === "PUT");
}

/** Opens the add form and fills it in for Front desk, the one list on offer. */
async function fillAddForm(alias: string, senders: string): Promise<void> {
  await click(button("Add address"));
  const select = field<HTMLSelectElement>("form select");
  // Acme already has an address; Retired is archived; Buried sits in an
  // archived space. Front desk is the only real choice.
  const offered = Array.from(select.options, (o) => o.value).filter((v) => v !== "");
  expect(offered).toEqual(["li_front"]);

  act(() => {
    select.value = "li_front";
    select.dispatchEvent(new Event("change", { bubbles: true }));
  });
  typeInto(field<HTMLInputElement>('form input[aria-label="Alias"]'), alias);
  typeInto(field<HTMLTextAreaElement>("form textarea"), senders);
}

mountEach();

beforeEach(() => {
  spaces.value = [
    fakeSpace({ id: "sp_clinic", name: "Clinical" }),
    fakeSpace({ id: "sp_old", name: "Old stuff", position: 1, archived: true }),
  ];
  lists.value = [
    fakeList({ id: "li_acme", spaceId: "sp_clinic", name: "Acme" }),
    fakeList({ id: "li_front", spaceId: "sp_clinic", name: "Front desk", position: 1 }),
    fakeList({ id: "li_retired", spaceId: "sp_clinic", name: "Retired", position: 2, archived: true }),
    fakeList({ id: "li_buried", spaceId: "sp_old", name: "Buried" }),
  ];
});

afterEach(() => {
  vi.unstubAllGlobals();
});

describe("parseSenders", () => {
  it("trims each line and drops blank ones", () => {
    expect(parseSenders("  a@x.com \r\n\n   \n@y.com\n")).toEqual(["a@x.com", "@y.com"]);
  });
});

describe("Email intake settings", () => {
  it("lists each intake with its list, full address and allowed senders", async () => {
    mockApi();
    await renderInbound(AVERY);

    const text = root.textContent ?? "";
    expect(text).toContain("Email intake");
    expect(text).toContain("Clinical / Acme");
    expect(text).toContain("acme@tickets.example.com");
    expect(text).toContain("dr@clinic.example");
    expect(text).toContain("@lab.example");
    expect(button("Copy acme@tickets.example.com")).toBeTruthy();
  });

  it("shows the bare alias and a note when no intake domain is configured", async () => {
    mockApi({ "GET /api/email-intakes": () => Response.json({ domain: null, intakes: [ACME] }) });
    await renderInbound(AVERY);

    const text = root.textContent ?? "";
    expect(text).toContain("intake domain isn't configured");
    expect(text).toContain("acme");
    expect(text).not.toContain("acme@");
    expect(() => button("Copy acme@tickets.example.com")).toThrow();
  });

  it("shows the load error with a retry", async () => {
    mockApi({ "GET /api/email-intakes": () => Response.json({ error: "Workspace unavailable" }, { status: 500 }) });
    await renderInbound(AVERY);

    expect(root.textContent).toContain("Workspace unavailable");
    expect(button("Retry")).toBeTruthy();
  });

  it("adds an intake with a trimmed payload, offering only eligible lists", async () => {
    mockApi({ "PUT /api/lists/li_front/email-intake": echoPut("li_front") });
    await renderInbound(AVERY);
    await fillAddForm("  front-desk  ", "  pat@clinic.example \n\n   @clinic.org\n  ");
    await click(button("Save"));

    expect(putCalls()).toEqual([
      {
        method: "PUT",
        url: "/api/lists/li_front/email-intake",
        body: { alias: "front-desk", allowedSenders: ["pat@clinic.example", "@clinic.org"] },
      },
    ]);
    expect(root.textContent).toContain("Clinical / Front desk");
    expect(root.textContent).toContain("front-desk@tickets.example.com");
    expect(root.querySelector("form")).toBeNull();
  });

  it("edits an intake with a trimmed payload", async () => {
    mockApi({ "PUT /api/lists/li_acme/email-intake": echoPut("li_acme") });
    await renderInbound(AVERY);
    await click(button("Edit the email intake for Clinical / Acme"));

    expect(field<HTMLInputElement>('form input[aria-label="Alias"]').value).toBe("acme");
    const senders = field<HTMLTextAreaElement>("form textarea");
    expect(senders.value).toBe("dr@clinic.example\n@lab.example");

    typeInto(senders, "dr@clinic.example\n  \n @lab.example \nnew@clinic.example  ");
    await click(button("Save"));

    expect(putCalls()).toEqual([
      {
        method: "PUT",
        url: "/api/lists/li_acme/email-intake",
        body: { alias: "acme", allowedSenders: ["dr@clinic.example", "@lab.example", "new@clinic.example"] },
      },
    ]);
    expect(root.textContent).toContain("new@clinic.example");
    expect(root.querySelector("form")).toBeNull();
  });

  it("shows the server's 422 message inline and keeps the form open", async () => {
    const message = "That alias is already used by another list.";
    mockApi({ "PUT /api/lists/li_front/email-intake": () => Response.json({ error: message }, { status: 422 }) });
    await renderInbound(AVERY);
    await fillAddForm("acme", "pat@clinic.example");
    await click(button("Save"));

    expect(putCalls()).toHaveLength(1);
    expect(root.querySelector('[role="alert"]')?.textContent).toBe(message);
    expect(root.querySelector("form textarea")).not.toBeNull();
  });

  it("removes an intake only after the confirm step", async () => {
    mockApi({ "DELETE /api/lists/li_acme/email-intake": () => Response.json({ ok: true }) });
    await renderInbound(AVERY);

    await click(button("Remove the email intake for Clinical / Acme"));
    expect(calls.some((c) => c.method === "DELETE")).toBe(false);
    expect(root.textContent).toContain("Remove acme@tickets.example.com?");

    await click(button("Remove"));
    expect(calls.filter((c) => c.method === "DELETE").map((c) => c.url)).toEqual([
      "/api/lists/li_acme/email-intake",
    ]);
    expect(root.textContent).not.toContain("acme@tickets.example.com");
    expect(root.textContent).toContain("No list has an email address yet.");
  });

  it("is neither shown to nor fetched for a member", async () => {
    mockApi();
    await renderInbound(BLAKE);

    // The webhook panel still renders for them; only the intake section is gone.
    expect(root.textContent).toContain("This is how outside systems file work into Flow");
    expect(root.textContent).not.toContain("Email intake");
    expect(calls.some((c) => c.url.includes("email-intake"))).toBe(false);
  });
});
