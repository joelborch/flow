import { Hono, type Context } from "hono";
import { z } from "zod";
import {
  BulkUpdateInput,
  CreateCommentInput,
  CreateSubtaskInput,
  CreateTaskInput,
  Id,
  MoveTaskInput,
  SearchTasksInput,
  subtaskNote,
  UpdateSubtaskInput,
  UpdateTaskInput,
} from "@flow/shared";
import { requireAuth } from "../auth.js";
import { createTasksInOrder, workspace } from "../do.js";
import type { AppEnv } from "../env.js";
import { badRequest, forbidden, idParam, parseOrThrow, readInput, readJson } from "../errors.js";
import { deleteDetachedObjects } from "./attachments.js";
import { csvParam, definedOnly, numberParam } from "./query-params.js";

export const taskRoutes = new Hono<AppEnv>();

// ---------------------------------------------------------------------------
// Search. Accepted as query params (agent- and curl-friendly) or as a POST body
// for the long filters.
// ---------------------------------------------------------------------------

function searchInputFromQuery(q: URLSearchParams): unknown {
  const str = (key: string): string | undefined => q.get(key) ?? undefined;
  const includeClosed = str("includeClosed");
  return definedOnly({
    query: str("query") ?? str("q"),
    listId: str("listId"),
    spaceId: str("spaceId"),
    status: csvParam(q, "status"),
    assigneeId: str("assigneeId"),
    turnOf: str("turnOf"),
    tags: csvParam(q, "tags"),
    includeClosed: includeClosed === undefined ? undefined : !["false", "0"].includes(includeClosed),
    dueBefore: numberParam(q, "dueBefore"),
    dueAfter: numberParam(q, "dueAfter"),
    updatedAfter: numberParam(q, "updatedAfter"),
    limit: numberParam(q, "limit"),
    cursor: str("cursor"),
  });
}

const searchByQuery = (what: string) => async (c: Context<AppEnv>) => {
  const auth = requireAuth(c);
  const input = parseOrThrow(
    SearchTasksInput,
    searchInputFromQuery(new URL(c.req.url).searchParams),
    what
  );
  return c.json(await workspace(c.env).searchTasks(input, auth.actor));
};

taskRoutes.get("/tasks/search", searchByQuery("search query params"));

taskRoutes.post("/tasks/search", async (c) => {
  const auth = requireAuth(c);
  const input = await readInput(c, SearchTasksInput);
  return c.json(await workspace(c.env).searchTasks(input, auth.actor));
});

// ---------------------------------------------------------------------------
// Bulk. Registered before /tasks/:taskId so "bulk" is never read as an id.
// ---------------------------------------------------------------------------

taskRoutes.patch("/tasks/bulk", async (c) => {
  const auth = requireAuth(c);
  const input = await readInput(c, BulkUpdateInput);
  return c.json(await workspace(c.env).bulkUpdate(input, auth.actor));
});

taskRoutes.post("/tasks/bulk", async (c) => {
  const auth = requireAuth(c);
  const body = await readInput(c, z.object({ tasks: z.array(CreateTaskInput).min(1).max(200) }));
  const results = await createTasksInOrder(workspace(c.env), body.tasks, auth.actor);
  return c.json({ results }, 201);
});

/** Most ids one POST /api/tasks/details call reads. */
export const TASK_DETAILS_MAX = 200;

// Bulk read of GET /api/tasks/:taskId. The monthly backup used to fetch every
// task one at a time (thousands of requests in a minute); this reads a whole
// search page in one DO turn, with the same per-space visibility.
taskRoutes.post("/tasks/details", async (c) => {
  const auth = requireAuth(c);
  const body = await readInput(
    c,
    z.object({ taskIds: z.array(Id).min(1).max(TASK_DETAILS_MAX) })
  );
  const taskIds = [...new Set(body.taskIds)];
  return c.json(await workspace(c.env).getTaskDetails(taskIds, auth.user.id));
});

// ---------------------------------------------------------------------------
// Task CRUD
// ---------------------------------------------------------------------------

/** Filtered list read; a thin wrapper over search for the common cases. */
taskRoutes.get("/tasks", searchByQuery("query params"));

taskRoutes.get("/tasks/:taskId", async (c) => {
  const auth = requireAuth(c);
  const taskId = idParam(c, "taskId");
  return c.json(await workspace(c.env).getTaskDetail(taskId, auth.user.id));
});

taskRoutes.post("/tasks", async (c) => {
  const auth = requireAuth(c);
  const input = await readInput(c, CreateTaskInput);
  return c.json(await workspace(c.env).createTask(input, auth.actor), 201);
});

taskRoutes.patch("/tasks/:taskId", async (c) => {
  const auth = requireAuth(c);
  const taskId = idParam(c, "taskId");
  const input = await readInput(c, UpdateTaskInput, { taskId });
  return c.json(await workspace(c.env).updateTask(input, auth.actor));
});

taskRoutes.post("/tasks/:taskId/move", async (c) => {
  const auth = requireAuth(c);
  const taskId = idParam(c, "taskId");
  const input = await readInput(c, MoveTaskInput, { taskId });
  return c.json(await workspace(c.env).moveTask(input, auth.actor));
});

taskRoutes.delete("/tasks/:taskId", async (c) => {
  const auth = requireAuth(c);
  const taskId = idParam(c, "taskId");
  const { r2Keys } = await workspace(c.env).deleteTask(taskId, auth.actor);
  if (r2Keys.length > 0) {
    deleteDetachedObjects(
      c,
      { r2Keys },
      "orphaned R2 objects after task delete; backup job sweep will retry"
    );
  }
  return c.json({ ok: true, deleted: taskId });
});

// ---------------------------------------------------------------------------
// Subtasks — done/not-done only, no status pipeline (Asana-style).
// ---------------------------------------------------------------------------

const SubtaskBatchBody = z.object({
  subtasks: z
    .array(
      z.object({
        title: z.string().min(1),
        assigneeId: Id.nullable().optional(),
        dueDate: z.number().int().nonnegative().nullable().optional(),
        note: subtaskNote().nullable().optional(),
      })
    )
    .min(1)
    .max(100),
});

taskRoutes.post("/tasks/:taskId/subtasks", async (c) => {
  const auth = requireAuth(c);
  const taskId = idParam(c, "taskId");
  const body = await readJson(c);
  const raw = typeof body === "object" && body !== null ? (body as Record<string, unknown>) : {};

  // Accept one subtask or a batch — agents overwhelmingly want the batch form.
  const ws = workspace(c.env);
  if (Array.isArray(raw["subtasks"])) {
    const input = parseOrThrow(SubtaskBatchBody, raw);
    const subtasks = [];
    for (const sub of input.subtasks) {
      subtasks.push(await ws.createSubtask({ taskId, ...sub }, auth.actor));
    }
    return c.json({ subtasks }, 201);
  }

  const input = parseOrThrow(CreateSubtaskInput, { ...raw, taskId });
  return c.json(await ws.createSubtask(input, auth.actor), 201);
});

taskRoutes.patch("/subtasks/:subtaskId", async (c) => {
  const auth = requireAuth(c);
  const subtaskId = idParam(c, "subtaskId");
  const { done, ...fields } = await readInput(c, UpdateSubtaskInput, { subtaskId });
  const hasFieldEdit = Object.keys(fields).length > 1; // subtaskId is always there
  if (!hasFieldEdit && done === undefined) {
    throw badRequest(
      "PATCH /subtasks/:id needs at least one of title, assigneeId, dueDate, note, done"
    );
  }
  const ws = workspace(c.env);
  let result;
  if (hasFieldEdit) result = await ws.updateSubtask(fields, auth.actor);
  if (done !== undefined) result = await ws.toggleSubtask({ subtaskId, done }, auth.actor);
  return c.json(result);
});

taskRoutes.delete("/subtasks/:subtaskId", async (c) => {
  const auth = requireAuth(c);
  const subtaskId = idParam(c, "subtaskId");
  await workspace(c.env).deleteSubtask(subtaskId, auth.actor);
  return c.json({ ok: true, deleted: subtaskId });
});

// ---------------------------------------------------------------------------
// Comments
// ---------------------------------------------------------------------------

taskRoutes.get("/tasks/:taskId/comments", async (c) => {
  const auth = requireAuth(c);
  const taskId = idParam(c, "taskId");
  const { comments } = await workspace(c.env).getTaskDetail(taskId, auth.user.id);
  return c.json({ comments });
});

taskRoutes.post("/tasks/:taskId/comments", async (c) => {
  const auth = requireAuth(c);
  const taskId = idParam(c, "taskId");
  const input = await readInput(c, CreateCommentInput, { taskId });
  // The DO refuses this too; saying it here makes the status a plain 403.
  const mayEmail =
    auth.actor.via === "ui" || (auth.actor.via === "api" && auth.apiKey?.canEmailRequesters === true);
  if (input.emailToRequester === true && !mayEmail) {
    throw forbidden(
      "Email replies need an API key allowed to email requesters (PATCH /api/api-keys/:id), and never go over MCP."
    );
  }
  return c.json(await workspace(c.env).createComment(input, auth.actor), 201);
});

taskRoutes.delete("/comments/:commentId", async (c) => {
  const auth = requireAuth(c);
  const commentId = idParam(c, "commentId");
  await workspace(c.env).deleteComment(commentId, auth.actor);
  return c.json({ ok: true, deleted: commentId });
});
