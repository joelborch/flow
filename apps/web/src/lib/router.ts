// History-based router. The whole app needs a handful of slots, so the route
// is parsed into them rather than matched against a pattern table:
//   /my-work                     My Work, the landing page
//   /my-work/t/:taskId           My Work with a task open
//   /s/:spaceId/l/:listId        board
//   /t/:taskId                   task deep link (the shell renders the panel)
//   /s/:spaceId/l/:listId/t/:taskId  both
import { computed, signal } from "@preact/signals";

export const MY_WORK_PATH = "/my-work";

function parse(path: string) {
  const seg = path.split("/").filter(Boolean);
  const after = (key: string): string | null => {
    const i = seg.indexOf(key);
    return i === -1 ? null : (seg[i + 1] ?? null);
  };
  return {
    spaceId: after("s"),
    listId: after("l"),
    taskId: after("t"),
    /** True on /my-work. It has its own path so a reload or a reopened tab stays on it. */
    myWork: seg[0] === "my-work",
    path,
  };
}

export const route = signal(parse(location.pathname));

export const routeListId = computed(() => route.value.listId);
export const routeTaskId = computed(() => route.value.taskId);

addEventListener("popstate", () => {
  route.value = parse(location.pathname);
});

export function navigate(path: string, opts?: { replace?: boolean }): void {
  if (path === route.value.path) return;
  // The route lives in the path; a query string (dev knobs, campaign tags) is
  // carried along rather than dropped on the first redirect.
  const url = path.includes("?") ? path : path + location.search;
  if (opts?.replace) history.replaceState(null, "", url);
  else history.pushState(null, "", url);
  route.value = parse(path);
}

export function listPath(spaceId: string, listId: string, taskId?: string | null): string {
  const base = `/s/${spaceId}/l/${listId}`;
  return taskId ? `${base}/t/${taskId}` : base;
}

/** Keeps the current board location, swapping the task deep-link segment. */
export function withTask(taskId: string | null): string {
  const { spaceId, listId, myWork } = route.value;
  if (myWork) return taskId ? `${MY_WORK_PATH}/t/${taskId}` : MY_WORK_PATH;
  if (spaceId && listId) return listPath(spaceId, listId, taskId);
  return taskId ? `/t/${taskId}` : "/";
}
