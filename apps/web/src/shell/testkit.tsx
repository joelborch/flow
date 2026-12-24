// Shared by the shell and settings tests: a mount point and workspace fixtures.
import { render, type ComponentChild } from "preact";
import { act } from "preact/test-utils";
import { afterEach, beforeEach } from "vitest";
import type { List, Space, Subtask, User } from "@flow/shared";
import { flush, lists, me, resetIndexes, spaces, users, type StoreTask } from "../store/state.js";

/** Where `show` renders: a fresh element for each test once `mountEach` is on. */
export let root: HTMLDivElement;

/** Gives every test in the file its own `root`, then unmounts and empties the store. */
export function mountEach(): void {
  beforeEach(() => {
    root = document.createElement("div");
    document.body.append(root);
  });
  afterEach(() => {
    show(null);
    document.body.innerHTML = "";
    resetStore();
  });
}

export function show(node: ComponentChild): void {
  act(() => render(node, root));
}

export function resetStore(): void {
  resetIndexes();
  flush();
  spaces.value = [];
  lists.value = [];
  users.value = [];
  me.value = null;
}

export function fakeUser(id: string, name: string, role: User["role"]): User {
  return { id, email: `${id.slice(3)}@example.com`, name, role, deactivated: false, createdAt: 0 };
}

export const AVERY = fakeUser("us_avery", "Avery Stone", "owner");
export const BLAKE = fakeUser("us_blake", "Blake Rivers", "member");

export function fakeSpace(over: Partial<Space> = {}): Space {
  return {
    id: "sp_1",
    name: "Operations",
    color: null,
    position: 0,
    archived: false,
    visibility: "workspace",
    createdAt: 0,
    ...over,
  };
}

export function fakeList(over: Partial<List> = {}): List {
  return {
    id: "ls_1",
    spaceId: "sp_1",
    name: "Inbox",
    position: 0,
    archived: false,
    inboundToken: null,
    createdAt: 0,
    statuses: [
      { id: "st_open", name: "To Do", color: "#999", type: "open", position: 0 },
      { id: "st_done", name: "Done", color: "#0a0", type: "closed", position: 1 },
    ],
    ...over,
  };
}

/** An open task on `fakeList`, handed by Avery to Blake. */
export function fakeTask(over: Partial<StoreTask> & Pick<StoreTask, "id" | "title">): StoreTask {
  return {
    listId: "ls_1",
    statusId: "st_open",
    assigneeId: BLAKE.id,
    assignedBy: AVERY.id,
    assignedAt: 0,
    waitingOn: null,
    priority: null,
    dueDate: null,
    snoozedUntil: null,
    blockedNote: null,
    tags: [],
    position: 0,
    createdAt: 0,
    updatedAt: 0,
    handoff: null,
    ...over,
  };
}

/** An undone subtask, handed by Avery to Blake. */
export function fakeSubtask(over: Partial<Subtask> & Pick<Subtask, "id" | "taskId" | "title">): Subtask {
  return {
    done: false,
    assigneeId: BLAKE.id,
    assignedBy: AVERY.id,
    assignedAt: 0,
    dueDate: null,
    note: null,
    position: 0,
    createdAt: 0,
    ...over,
  };
}
