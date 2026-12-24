// @vitest-environment happy-dom
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { Settings } from "./index.js";
import { activeTab } from "./route.js";
import { me } from "../store/index.js";
import { AVERY, BLAKE, mountEach, root, show } from "../shell/testkit.js";

mountEach();

beforeEach(() => {
  vi.stubGlobal("fetch", vi.fn(async () => Response.json({ apiKeys: [] })));
  // Start each test on a tab every role can see, so the fallback logic in
  // Settings/Tabs doesn't mask what we're testing.
  activeTab.value = "api-keys";
});

afterEach(() => {
  vi.unstubAllGlobals();
});

function tabLabels(): (string | null)[] {
  // Every tab button (active or not) carries this base class, per Tabs() below.
  return Array.from(root.querySelectorAll(".border-b-2")).map((el) => el.textContent);
}

describe("Settings tabs", () => {
  it("hides the Spaces (and Automations) tabs from a member", () => {
    me.value = BLAKE;
    show(<Settings />);
    expect(tabLabels()).toEqual(["General", "API keys", "Inbound"]);
  });

  it("shows the Spaces tab to an owner/admin", () => {
    me.value = AVERY;
    show(<Settings />);
    expect(tabLabels()).toContain("Spaces");
  });

  it("bounces a member's stale activeTab off Spaces onto the first visible tab", () => {
    me.value = BLAKE;
    activeTab.value = "spaces";
    show(<Settings />);
    // The Spaces panel (owner/admin only content) must not have rendered.
    expect(root.textContent).not.toContain("Private is the default for new spaces");
  });
});
