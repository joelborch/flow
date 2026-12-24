// Asana-style checklist: done/not-done plus optional
// assignee and due date. No statuses — that's the board's job, not a step's.
import { useRef, useState } from "preact/hooks";
import type { Subtask } from "@flow/shared";
import { LIMITS } from "@flow/shared/limits";
import {
  createSubtask, setSubtaskAssignee, setSubtaskNote, subtasks, toggleSubtask, users,
} from "../store/index.js";
import { userById } from "../shell/data.js";
import { cn, formatDue, isOverdue } from "../shell/format.js";
import { Avatar, NoteLines, PersonIcon, Plus, SectionLabel, UserSearchMenu } from "../shell/ui.js";
import { isSubmitChord, useAutogrow } from "./autogrow.js";

/** Inline plain-text editor for a step's note. Saves on blur or ⌘/Ctrl+Enter;
 *  an emptied-out note saves as null so the row goes back to quiet. */
function NoteEditor({ subtask, onClose }: { subtask: Subtask; onClose: () => void }) {
  const [draft, setDraft] = useState(subtask.note ?? "");
  const ref = useRef<HTMLTextAreaElement>(null);
  useAutogrow(ref, draft, 34, 180);

  const save = () => {
    void setSubtaskNote(subtask.id, draft.trim() || null);
    onClose();
  };

  return (
    <textarea
      ref={ref}
      autofocus
      value={draft}
      maxLength={LIMITS.subtaskNoteMax}
      placeholder="Add a note…"
      onInput={(e) => setDraft(e.currentTarget.value)}
      onBlur={save}
      onKeyDown={(e) => {
        if (isSubmitChord(e)) {
          e.preventDefault();
          save();
        } else if (e.key === "Escape") {
          e.preventDefault();
          e.stopPropagation();
          onClose();
        }
      }}
      class="w-full resize-none rounded-md bg-bg px-2 py-1.5 text-[16px] leading-relaxed text-text placeholder:text-faint focus:outline-none sm:text-[13px]"
    />
  );
}

function SubtaskAssignee({ subtask }: { subtask: Subtask }) {
  const assignee = userById(subtask.assigneeId);
  return (
    <UserSearchMenu
      label={assignee ? `Assigned to ${assignee.name}` : "Assign subtask"}
      align="right"
      users={users.value}
      selectedId={subtask.assigneeId}
      unassignedLabel="Unassigned"
      onSelect={(userId) => void setSubtaskAssignee(subtask.id, userId)}
      trigger={({ open }) =>
        assignee ? (
          <span class="flex shrink-0 items-center">
            <Avatar user={assignee} size="xs" />
          </span>
        ) : (
          // Invisible until the row is hovered (always visible on touch, where
          // there is no hover), so unassigned rows stay quiet.
          <span
            class={cn(
              "flex shrink-0 items-center rounded-md p-0.5 text-faint hover:text-muted",
              !open && "sm:opacity-0 sm:group-hover:opacity-100"
            )}
          >
            <PersonIcon class="h-3.5 w-3.5" />
          </span>
        )
      }
    />
  );
}

export function Subtasks({ taskId, fallback }: { taskId: string; fallback: Subtask[] }) {
  const [local, setLocal] = useState(fallback);
  const [draft, setDraft] = useState("");
  const [saving, setSaving] = useState(false);
  const [noteEditId, setNoteEditId] = useState<string | null>(null);
  // Synchronous re-entry guard. State alone can't prevent the double-fire:
  // Enter -> add() -> setSaving(true) -> re-render disables the focused input
  // -> the browser fires blur -> onBlur's stale closure still sees saving=false.
  const savingRef = useRef(false);

  // The store carries subtasks from the snapshot and the detail fetch, and keeps
  // them live through deltas. A resync drops the rows of a task outside the
  // snapshot (an archived one, say), so an open panel falls back to its own copy.
  const rows = subtasks.value.get(taskId) ?? local;
  const done = rows.filter((s) => s.done).length;
  const pct = rows.length === 0 ? 0 : Math.round((done / rows.length) * 100);

  const toggle = ({ id, done: wasDone }: Subtask) => {
    setLocal((prev) => prev.map((s) => (s.id === id ? { ...s, done: !wasDone } : s)));
    void toggleSubtask(id, !wasDone);
  };

  const add = async () => {
    const title = draft.trim();
    if (!title || savingRef.current) return;
    savingRef.current = true;
    setSaving(true);
    setDraft("");
    await createSubtask(taskId, title);
    savingRef.current = false;
    setSaving(false);
  };

  return (
    <section>
      <SectionLabel
        right={
          rows.length > 0 && (
            <span class="text-[12px] font-medium tabular-nums text-faint">
              {done}/{rows.length}
            </span>
          )
        }
      >
        Subtasks
      </SectionLabel>

      {rows.length > 0 && (
        <div class="mb-2 h-[3px] w-full overflow-hidden rounded-full bg-bg">
          <div
            class="h-full rounded-full bg-accent transition-[width] duration-300 ease-out"
            style={{ width: `${pct}%` }}
          />
        </div>
      )}

      <ul class="-mx-2">
        {rows.map((s) => {
          const editingNote = noteEditId === s.id;
          return (
            <li key={s.id} class="group rounded-lg px-2 py-2.5 hover:bg-raised sm:py-[7px]">
              <div class="flex items-center gap-2.5">
              <button
                type="button"
                role="checkbox"
                aria-checked={s.done}
                aria-label={s.done ? `Mark “${s.title}” not done` : `Mark “${s.title}” done`}
                onClick={() => toggle(s)}
                class={cn(
                  // The box stays 16px; the invisible ::after gives a finger a
                  // 40px target without moving anything around it.
                  "relative flex h-[16px] w-[16px] shrink-0 items-center justify-center rounded border transition-colors after:absolute after:-inset-3 after:content-[''] sm:after:hidden",
                  s.done
                    ? "border-accent bg-accent text-white"
                    : "border-line-strong hover:border-accent"
                )}
              >
                {s.done && (
                  <svg viewBox="0 0 16 16" class="h-2.5 w-2.5" fill="none" stroke="currentColor" stroke-width="2.5" stroke-linecap="round" stroke-linejoin="round">
                    <path d="M3.5 8.5 6.2 11.2 12.5 5" />
                  </svg>
                )}
              </button>

              <span
                class={cn(
                  "min-w-0 flex-1 truncate text-[14px]",
                  s.done ? "text-faint line-through decoration-line-strong" : "text-text"
                )}
                title={s.title}
              >
                {s.title}
              </span>

              {s.dueDate !== null && (
                <span
                  class={cn(
                    "shrink-0 rounded-md px-1.5 py-0.5 text-[12px] font-medium",
                    isOverdue(s.dueDate) && !s.done ? "bg-danger-soft text-danger" : "bg-bg text-muted"
                  )}
                >
                  {formatDue(s.dueDate)}
                </span>
              )}
              {!s.note && !editingNote && (
                // Same hover-quiet treatment as the unassigned avatar slot:
                // visible on touch, revealed on hover elsewhere.
                <button
                  type="button"
                  aria-label={`Add a note to “${s.title}”`}
                  onClick={() => setNoteEditId(s.id)}
                  class="flex shrink-0 items-center rounded-md p-0.5 text-faint hover:text-muted sm:opacity-0 sm:group-hover:opacity-100"
                >
                  <NoteLines class="h-3.5 w-3.5" />
                </button>
              )}
              <SubtaskAssignee subtask={s} />
              </div>

              {/* The note lives under the title, indented past the checkbox. */}
              {(editingNote || s.note) && (
                <div class="mt-1 pl-[26px] pr-1">
                  {editingNote ? (
                    <NoteEditor subtask={s} onClose={() => setNoteEditId(null)} />
                  ) : (
                    <button
                      type="button"
                      aria-label={`Edit the note on “${s.title}”`}
                      onClick={() => setNoteEditId(s.id)}
                      class="block w-full whitespace-pre-wrap break-words text-left text-[13px] leading-relaxed text-muted hover:text-text"
                    >
                      {s.note}
                    </button>
                  )}
                </div>
              )}
            </li>
          );
        })}
      </ul>

      <div class="mt-1 flex items-center gap-2 rounded-lg px-2 py-2 focus-within:bg-raised sm:py-1">
        <Plus class="h-3.5 w-3.5 text-faint" />
        <input
          value={draft}
          disabled={saving}
          placeholder="Add a subtask"
          onInput={(e) => setDraft(e.currentTarget.value)}
          onKeyDown={(e) => {
            if (e.key === "Enter") {
              e.preventDefault();
              void add();
            } else if (e.key === "Escape" && draft !== "") {
              e.preventDefault();
              e.stopPropagation();
              setDraft("");
            }
          }}
          onBlur={() => void add()}
          class="w-full bg-transparent text-[16px] text-text placeholder:text-faint focus:outline-none disabled:opacity-50 sm:text-[14px]"
        />
      </div>
    </section>
  );
}
