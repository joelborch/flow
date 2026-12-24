// REST client. Every server call the web app makes goes through here, so the
// route contract with apps/api lives in exactly one place.
import type {
  ApiKey, Attachment, AutomationRule, AutomationRunLog, Comment, CreateListInput,
  CreateSpaceInput, CreateTaskInput, EmailIntake, List, MoveTaskInput, ReplyHandoffInput,
  SearchTasksInput, SearchTasksResult, SetEmailIntakeInput, Space, Subtask, Task, TaskDetail,
  UpdateSubtaskInput, UpdateTaskInput, UpsertAutomationInput, User,
} from "@flow/shared";
import { errorMessage as baseErrorMessage } from "@flow/shared/primitives";

import { clearCachedSession } from "./boot-cache.js";
import { DEMO, READ_ONLY_MESSAGE, demoRequest, demoSource } from "./demo.js";
import { setupNeeded, signInUnconfigured } from "./setup.js";
import { readStored, writeStored } from "./storage.js";

export class ApiError extends Error {
  constructor(
    readonly status: number,
    message: string
  ) {
    super(message);
    this.name = "ApiError";
  }
}

/**
 * What went wrong, in words, with what to do about it. A bare status line
 * ("502 Bad Gateway") tells the person nothing they can act on, so those are
 * replaced; a message the API wrote itself is kept, since it names the cause.
 */
export function errorMessage(err: unknown): string {
  if (err instanceof ApiError) {
    const bare = err.message.trim() === "" || /^\d{3}\b/.test(err.message.trim());
    if (err.status === 0) return "Can't reach Flow. Check your connection, then retry.";
    if (err.status === 401) return "Your session expired. Reload the page to sign in again.";
    if (err.status === 403 && bare) return "You don't have access to this. An owner or admin can change that.";
    if (err.status === 404 && bare) return "This couldn't be found. It may have been deleted.";
    if (err.status >= 500 && bare) return `Flow's server had a problem (${err.status}). Retry in a moment.`;
    return err.message;
  }
  return baseErrorMessage(err);
}

/** The `{ error }` / `{ message }` of a failed response, falling back to its text or status line. */
async function errorDetail(res: Response): Promise<string> {
  const text = await res.text().catch(() => "");
  if (!text) return `${res.status} ${res.statusText}`;
  try {
    const parsed = JSON.parse(text) as { error?: string; message?: string };
    return parsed.error ?? parsed.message ?? text.slice(0, 200);
  } catch {
    return text.slice(0, 200);
  }
}

const AUTH_RETRY_KEY = "flow.auth-retry";
const AUTH_RETRY_WINDOW_MS = 60_000;
let authRedirecting = false;

function recoverExpiredSession(): boolean {
  if (authRedirecting) return true;

  // Without storage there is no record of a retry, and this stays a single
  // redirect for this page.
  const retriedAt = Number(readStored("sessionStorage", AUTH_RETRY_KEY));
  if (Date.now() - retriedAt < AUTH_RETRY_WINDOW_MS) return false;

  clearCachedSession();
  writeStored("sessionStorage", AUTH_RETRY_KEY, String(Date.now()));

  authRedirecting = true;
  window.location.replace(path`/cdn-cgi/access/logout?returnTo=${window.location.href}`);
  return true;
}

/** A URL path whose interpolated ids and values are escaped. */
function path(parts: TemplateStringsArray, ...values: (string | number)[]): string {
  return String.raw({ raw: parts }, ...values.map(encodeURIComponent));
}

/** Fetch with the Access session. A server that never answered is status 0. */
async function send(url: string, init: RequestInit): Promise<Response> {
  try {
    return await fetch(url, { ...init, credentials: "same-origin" });
  } catch (err) {
    throw new ApiError(0, err instanceof Error ? err.message : "Network unreachable");
  }
}

async function request<T>(
  method: string,
  url: string,
  body?: unknown,
  /** Background fetches the user never asked for pass false, so a 401 there
   *  throws instead of bouncing the page through Access; the next real request
   *  still does the redirect. */
  { authRedirect = true }: { authRedirect?: boolean } = {}
): Promise<T> {
  if (DEMO) {
    const answer = demoRequest(method, url, demoSource());
    if (answer.answered) return answer.value as T;
    // 403, not a network 0: the store toasts the message for a 403, where a
    // 0 would read "no connection".
    throw new ApiError(403, READ_ONLY_MESSAGE);
  }
  const res = await send(url, {
    method,
    headers: body === undefined ? undefined : { "content-type": "application/json" },
    body: body === undefined ? undefined : JSON.stringify(body),
  });
  if (res.status === 401 && authRedirect) {
    // A fresh deploy with no sign-in configured: show the setup steps
    // rather than redirect to an Access login that isn't there.
    if (await signInUnconfigured()) {
      setupNeeded.value = true;
      throw new ApiError(401, "Sign-in isn't set up on this deployment yet");
    }
    if (recoverExpiredSession()) {
      throw new ApiError(401, "Session expired, redirecting to login");
    }
  }
  if (!res.ok) throw new ApiError(res.status, await errorDetail(res));
  // A successful request proves the session recovered.
  writeStored("sessionStorage", AUTH_RETRY_KEY, null);
  if (res.status === 204) return undefined as T;
  return (await res.json()) as T;
}

export type SubtaskPatch = Omit<UpdateSubtaskInput, "subtaskId">;
export type SpacePatch = { name?: string; color?: string | null; archived?: boolean; position?: number };
export type ListPatch = { name?: string; archived?: boolean; position?: number; spaceId?: string };

export const api = {
  // /api/me returns an envelope { user, via, apiKey } — unwrap to the User.
  me: () => request<{ user: User }>("GET", "/api/me").then((r) => r.user),

  createTask: (input: CreateTaskInput) => request<Task>("POST", "/api/tasks", input),
  updateTask: (input: UpdateTaskInput) => request<Task>("PATCH", path`/api/tasks/${input.taskId}`, input),
  moveTask: (input: MoveTaskInput) => request<Task>("POST", path`/api/tasks/${input.taskId}/move`, input),
  deleteTask: (taskId: string) => request<void>("DELETE", path`/api/tasks/${taskId}`),

  taskDetail: (taskId: string, opts?: { authRedirect: boolean }) =>
    request<TaskDetail>("GET", path`/api/tasks/${taskId}`, undefined, opts),

  createSubtask: (taskId: string, title: string) =>
    request<Subtask>("POST", path`/api/tasks/${taskId}/subtasks`, { taskId, title, assigneeId: null }),
  updateSubtask: (subtaskId: string, patch: SubtaskPatch) =>
    request<Subtask>("PATCH", path`/api/subtasks/${subtaskId}`, { subtaskId, ...patch }),

  addComment: (taskId: string, body: string) =>
    request<Comment>("POST", path`/api/tasks/${taskId}/comments`, { taskId, body }),

  // An agent handoff's reply and/or state move. `comment` is null when no
  // message was sent; both also arrive as WS deltas.
  replyHandoff: (taskId: string, input: Omit<ReplyHandoffInput, "taskId">) =>
    request<{ task: Task; comment: Comment | null }>("POST", path`/api/tasks/${taskId}/handoff`, {
      ...input,
      taskId,
    }),

  searchTasks: (input: SearchTasksInput) =>
    request<SearchTasksResult>("POST", "/api/tasks/search", input),

  // --- spaces & lists ------------------------------------------------------
  // POST returns the entity bare; PATCH /lists wraps it in an envelope that
  // also carries intake state, so unwrap here and keep the store on entities.
  createSpace: (input: CreateSpaceInput) => request<Space>("POST", "/api/spaces", input),
  updateSpace: (spaceId: string, patch: SpacePatch) =>
    request<Space>("PATCH", path`/api/spaces/${spaceId}`, patch),

  createList: (input: CreateListInput) => request<List>("POST", "/api/lists", input),
  // The PATCH response strips inboundToken outright (it is a credential), so the
  // caller merges the answer onto the list it already holds.
  updateList: (listId: string, patch: ListPatch) =>
    request<{ list: Omit<List, "inboundToken"> }>("PATCH", path`/api/lists/${listId}`, patch).then(
      (r) => r.list
    ),
};

/**
 * Attachments aren't in the store, so the panel uploads and downloads them
 * directly. Raw bytes: the route streams the body straight into R2 and requires
 * Content-Length, which the browser sets from the File.
 */
export async function uploadAttachment(taskId: string, file: File): Promise<Attachment> {
  const query = new URLSearchParams({ filename: file.name });
  const res = await send(`${path`/api/tasks/${taskId}/attachments`}?${query}`, {
    method: "POST",
    headers: { "Content-Type": file.type || "application/octet-stream" },
    body: file,
  });
  if (!res.ok) throw new ApiError(res.status, await errorDetail(res));
  return (await res.json()) as Attachment;
}

// --- settings surface --------------------------------------------------------
// Every shape mirrors what apps/api/src/routes actually returns; envelopes are
// unwrapped here so panels never see a wrapper key.

/** Public origin. Inbound and MCP snippets get pasted into other systems, so
 *  they must name the deployed host — and since this SPA is served from that
 *  host, `location.origin` IS the deployed host. `VITE_APP_ORIGIN` is the
 *  override for unusual setups (e.g. the UI proxied behind a different host
 *  than the API), and the localhost fallback only exists for non-DOM tooling. */
export const APP_ORIGIN: string =
  import.meta.env.VITE_APP_ORIGIN ??
  (typeof location !== "undefined" ? location.origin : "http://localhost:8787");

/** `GET /api/api-keys` drops the hash and hands back a short fingerprint. */
export type ApiKeySummary = Omit<ApiKey, "tokenHash"> & { tokenFingerprint: string };

/** `POST /api/api-keys`. `token` exists in this response and nowhere else. */
export type CreatedApiKey = {
  apiKey: Omit<ApiKey, "tokenHash">;
  token: string;
  impersonates: { id: string; email: string; name: string };
  warning: string;
};

/** Both run-log routes page newest-first with a keyset cursor. */
type RunsPage = { runs: AutomationRunLog[]; cursor: number | null };
type RuleRunsPage = RunsPage & { ruleId: string; ruleName: string };

/** `GET /api/lists/:id` — `inboundToken` comes back only for owner/admin. */
type ListDetail = {
  list: Omit<List, "inboundToken"> & { inboundToken?: string | null };
  inboundEnabled: boolean;
  tasks: Task[];
};

/** `PATCH /api/lists/:id`. The token/url pair appears only on a rotation. */
type ListPatchResult = {
  list: Omit<List, "inboundToken">;
  inboundEnabled: boolean;
  inboundToken?: string;
  inboundUrl?: string;
  warning?: string;
};

/** `GET /api/email-intakes`. `domain` is null until the server has an intake
 *  domain configured, in which case the aliases exist but receive nothing. */
type EmailIntakesResult = { domain: string | null; intakes: EmailIntake[] };

type SpaceMembers = { spaceId: string; userIds: string[] };

/** The inbound route accepts the token as a query param, which makes the whole
 *  webhook configuration a single pasteable URL. */
export function inboundUrl(listId: string, token: string, base = APP_ORIGIN): string {
  return base + path`/api/inbound/${listId}?token=${token}`;
}

export const settingsApi = {
  // --- automations ---------------------------------------------------------
  automationRuns: (limit = 20) =>
    request<RunsPage>("GET", path`/api/automation-runs?limit=${limit}`),

  ruleRuns: (ruleId: string, limit = 10) =>
    request<RuleRunsPage>("GET", path`/api/automations/${ruleId}/runs?limit=${limit}`),

  /**
   * The automation route is an upsert against UpsertAutomationInput, not a
   * partial patch — a body carrying only `enabled` fails validation. So the
   * whole rule goes back with the one field flipped.
   */
  setAutomationEnabled: (rule: AutomationRule, enabled: boolean) => {
    const body: UpsertAutomationInput = {
      name: rule.name,
      enabled,
      scope: rule.scope,
      trigger: rule.trigger,
      conditions: rule.conditions,
      actions: rule.actions,
    };
    return request<AutomationRule>("PATCH", path`/api/automations/${rule.id}`, body);
  },

  // --- api keys (owner/admin only) -----------------------------------------
  apiKeys: () =>
    request<{ apiKeys: ApiKeySummary[] }>("GET", "/api/api-keys").then((r) => r.apiKeys),

  createApiKey: (name: string, userId?: string) =>
    request<CreatedApiKey>("POST", "/api/api-keys", {
      name,
      ...(userId ? { userId } : {}),
    }),

  revokeApiKey: (apiKeyId: string) =>
    request<{ ok: boolean; revoked: string }>("DELETE", path`/api/api-keys/${apiKeyId}`),

  // --- inbound intake ------------------------------------------------------
  listDetail: (listId: string) =>
    request<ListDetail>("GET", path`/api/lists/${listId}`),

  /** `"rotate"` mints a fresh token and returns it once; `null` disables. */
  setListInbound: (listId: string, mode: "rotate" | null) =>
    request<ListPatchResult>("PATCH", path`/api/lists/${listId}`, {
      inboundToken: mode,
    }),

  // --- email intake (owner/admin only) -------------------------------------
  emailIntakes: () => request<EmailIntakesResult>("GET", "/api/email-intakes"),

  /** PUT creates or replaces: the alias and the whole sender list go together.
   *  Validation failures (alias format or clash, no senders) come back as 422. */
  setEmailIntake: (listId: string, input: SetEmailIntakeInput) =>
    request<{ intake: EmailIntake }>("PUT", path`/api/lists/${listId}/email-intake`, input).then(
      (r) => r.intake
    ),

  removeEmailIntake: (listId: string) =>
    request<{ ok: true }>("DELETE", path`/api/lists/${listId}/email-intake`),

  // --- space membership (owner/admin only) ----------------------------------
  spaceMembers: (spaceId: string) =>
    request<SpaceMembers>("GET", path`/api/spaces/${spaceId}/members`),

  /** PUT, not PATCH: `userIds` is the complete membership afterwards. */
  setSpaceMembers: (spaceId: string, userIds: string[]) =>
    request<SpaceMembers>("PUT", path`/api/spaces/${spaceId}/members`, { userIds }),

  setSpaceVisibility: (spaceId: string, visibility: "workspace" | "private") =>
    request<Space>("PATCH", path`/api/spaces/${spaceId}`, { visibility }),
};
