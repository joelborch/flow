// Textareas that grow with their content — nobody
// should have to drag a scrollbar inside a description field.
import { useLayoutEffect } from "preact/hooks";
import type { RefObject } from "preact";

export function useAutogrow(
  ref: RefObject<HTMLTextAreaElement | null>,
  value: string,
  min: number,
  max = Infinity
): void {
  useLayoutEffect(() => {
    const el = ref.current!;
    el.style.height = "auto";
    el.style.height = `${Math.min(Math.max(el.scrollHeight, min), max)}px`;
    el.style.overflowY = el.scrollHeight > max ? "auto" : "hidden";
  }, [value]);
}

/** True for ⌘/Ctrl + Enter — the submit chord across the app. */
export function isSubmitChord(e: KeyboardEvent): boolean {
  return e.key === "Enter" && (e.metaKey || e.ctrlKey);
}
