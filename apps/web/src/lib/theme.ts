// Appearance preference: System / Light / Dark.
//
// The palette itself lives in styles.css. The contract between the two is one
// attribute on <html>:
//
//   data-theme absent      — follow the OS (`prefers-color-scheme`)
//   data-theme="dark"      — dark, whatever the OS says
//   data-theme="light"     — light, whatever the OS says
//
// index.html sets the attribute from localStorage before the first paint, so a
// dark-mode reload never flashes white. This module is the same logic in the
// app, plus a signal so the toggle and the settings strip stay in sync.
import { computed, signal } from "@preact/signals";
import { readStored, writeStored } from "./storage.js";

type ThemePref = "system" | "light" | "dark";

const THEME_KEY = "flow.theme";
export const THEME_PREFS: ThemePref[] = ["system", "light", "dark"];

export const THEME_LABEL: Record<ThemePref, string> = {
  system: "System",
  light: "Light",
  dark: "Dark",
};

/** The OS preference, kept live so "System" relabels when the OS flips. */
const osQuery = matchMedia("(prefers-color-scheme: dark)");
const osDark = signal(osQuery.matches);
osQuery.addEventListener("change", () => {
  osDark.value = osQuery.matches;
});

export const themePref = signal<ThemePref>(
  THEME_PREFS.find((pref) => pref === readStored("localStorage", THEME_KEY)) ?? "system"
);

/** What is actually on screen right now. */
export const isDark = computed(() =>
  themePref.value === "system" ? osDark.value : themePref.value === "dark"
);

/** Assert the preference on <html>, in case the inline script was skipped. */
export function initTheme(): void {
  const pref = themePref.value;
  const root = document.documentElement;
  if (pref === "system") root.removeAttribute("data-theme");
  else root.setAttribute("data-theme", pref);
}

export function setTheme(pref: ThemePref): void {
  themePref.value = pref;
  initTheme();
  writeStored("localStorage", THEME_KEY, pref === "system" ? null : pref);
}

/**
 * The palette's one-key affordance. It commits an explicit choice rather than
 * bouncing back to "system", because a toggle that sometimes lands on "follow
 * the OS" flips to the wrong colour half the time.
 */
export function toggleDark(): void {
  setTheme(isDark.value ? "light" : "dark");
}
