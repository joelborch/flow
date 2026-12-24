// The task panel's property editors. Every change goes
// straight through the store's optimistic updateTask; there is no local mirror
// of task fields, so a WS delta from anyone else lands here too.
import type { ComponentChildren, TargetedEvent, VNode } from "preact";
import { useRef, useState } from "preact/hooks";
import type { UpdateTaskInput } from "@flow/shared";
import { addTags, me, updateTask, users, type StoreTask } from "../store/index.js";
import { isClosed, statusesOf, statusOfTask, userById } from "../shell/data.js";
import { cn, formatDue, fromDateInput, isOverdue, toDateInput } from "../shell/format.js";
import { firstName, isSnoozed, snoozePreset, snoozeUntilLabel, visibleTags } from "../lib/fmt.js";
import { readStored, writeStored } from "../lib/storage.js";
import {
  Avatar, ChevronDown, ChevronRight, Chip, Menu, MenuItem, PRIORITIES, PRIORITY_COLOR,
  PRIORITY_LABEL, PriorityFlag, StatusDot, TagIcon, UserSearchMenu, X,
} from "../shell/ui.js";

const FIELD =
  "flex min-h-[36px] w-full items-center gap-2 rounded-lg px-2 py-1 text-[13px] text-text transition-colors hover:bg-bg sm:min-h-[30px]";
const EMPTY = "text-faint";

type FieldProps = { task: StoreTask };

export function edit(task: StoreTask, patch: Omit<UpdateTaskInput, "taskId">): void {
  void updateTask({ taskId: task.id, ...patch });
}

// --- shared pieces ---------------------------------------------------------

/** A menu row that closes its menu, then acts. */
export function MenuAction({ close, run, muted, children, ...row }: {
  close: () => void;
  run: () => void;
  /** For the row that takes a value away. */
  muted?: boolean;
  selected?: boolean;
  danger?: boolean;
  children: ComponentChildren;
}) {
  return (
    <MenuItem
      {...row}
      onClick={() => {
        close();
        run();
      }}
    >
      {muted ? <span class="text-muted">{children}</span> : children}
    </MenuItem>
  );
}

/** One value to pick, drawn the way the field itself draws it. */
function OptionRow({ icon, label, current, close, run }: {
  icon: VNode;
  label: string;
  current?: boolean;
  close: () => void;
  run: () => void;
}) {
  return (
    <button
      type="button"
      role="menuitem"
      onClick={() => {
        close();
        run();
      }}
      class="flex w-full items-center gap-2 rounded-lg px-2 py-2 text-left text-[13px] text-text hover:bg-bg sm:py-1.5"
    >
      {icon}
      <span class="min-w-0 flex-1 truncate">{label}</span>
      {current && <span class="text-[11px] font-medium text-faint">current</span>}
    </button>
  );
}

/** The ✕ beside a field that holds a value: always there on touch, on hover elsewhere. */
function ClearButton({ label, onClick }: { label: string; onClick: () => void }) {
  return (
    <button
      type="button"
      aria-label={label}
      onClick={onClick}
      class="ml-1 rounded p-2 text-faint opacity-100 transition-opacity hover:bg-bg hover:text-muted sm:p-1 sm:opacity-0 sm:group-hover:opacity-100"
    >
      <X class="h-3 w-3" />
    </button>
  );
}

/** Props for a text field that edits a draft of `saved` and commits it on blur or Enter. */
export function useDraft(saved: string, commit: (next: string) => void) {
  const [draft, setDraft] = useState(saved);
  const [focused, setFocused] = useState(false);
  // Someone else's edit should land here, but not while it is being typed into.
  if (!focused && saved !== draft) setDraft(saved);

  type TextField = HTMLInputElement | HTMLTextAreaElement;
  return {
    value: draft,
    onFocus: () => setFocused(true),
    onInput: (e: TargetedEvent<TextField>) => setDraft(e.currentTarget.value),
    onKeyDown: (e: TargetedEvent<TextField, KeyboardEvent>) => {
      if (e.key !== "Enter" && e.key !== "Escape") return;
      e.preventDefault();
      if (e.key === "Escape") {
        e.stopPropagation();
        setDraft(saved);
        setFocused(false);
      }
      e.currentTarget.blur();
    },
    onBlur: () => {
      setFocused(false);
      const next = draft.trim();
      if (next !== saved) commit(next);
    },
  };
}

// --- status ----------------------------------------------------------------

function StatusPicker({ task }: FieldProps) {
  const current = statusOfTask(task);
  return (
    <Menu
      label="Change status"
      width="w-56"
      trigger={() => (
        <span class={FIELD}>
          {current ? (
            <>
              <StatusDot color={current.color} />
              <span class="truncate font-medium" style={{ color: current.color }}>{current.name}</span>
            </>
          ) : (
            <span class={EMPTY}>No status</span>
          )}
        </span>
      )}
    >
      {(close) =>
        statusesOf(task.listId).map((s) => (
          <OptionRow
            key={s.id}
            icon={<StatusDot color={s.color} />}
            label={s.name}
            current={s.id === task.statusId}
            close={close}
            run={() => {
              if (s.id !== task.statusId) edit(task, { status: s.name });
            }}
          />
        ))
      }
    </Menu>
  );
}

// --- assignee --------------------------------------------------------------

function AssigneePicker({ task }: FieldProps) {
  const assignee = userById(task.assigneeId);
  return (
    <UserSearchMenu
      label="Change assignee"
      users={users.value}
      selectedId={task.assigneeId}
      unassignedLabel="Unassigned"
      onSelect={(assigneeId) => edit(task, { assigneeId })}
      trigger={() => (
        <span class={FIELD}>
          <Avatar user={assignee} size="sm" />
          <span class={cn("truncate", !assignee && EMPTY)}>{assignee?.name ?? "Unassigned"}</span>
        </span>
      )}
    />
  );
}

// --- turn (waitingOn): whose move it is, separate from who owns the task ----

function WaitingOnPicker({ task }: FieldProps) {
  const [note, setNote] = useState("");
  const current = userById(task.waitingOn);
  const owner = userById(task.assigneeId);
  // With no turn passed, the move is the owner's.
  const holderId = task.waitingOn ?? task.assigneeId;

  // One-click target: back to whoever assigned it, otherwise to the owner.
  // Never me, and never whoever already has the turn.
  const quickTarget = userById(
    [task.assignedBy, task.assigneeId].find((id) => id != null && id !== me.value?.id && id !== holderId)
  );

  const pass = (waitingOn: string) => {
    // The note rides with a real pass only; the server refuses one sent to
    // whoever already holds the turn.
    const turnNote = note.trim();
    setNote("");
    edit(task, { waitingOn, ...(turnNote !== "" && waitingOn !== task.waitingOn && { turnNote }) });
  };

  return (
    <div class="flex flex-wrap items-center gap-1">
      <UserSearchMenu
        label="Change whose turn it is"
        users={users.value}
        selectedId={task.waitingOn}
        selectedLabel="current"
        placeholder="Pass the turn to…"
        listClass="max-h-56 py-1"
        onSelect={(userId) => {
          if (userId !== null) pass(userId);
        }}
        trigger={() => (
          <span class={FIELD}>
            {current ? <Avatar user={current} size="sm" /> : null}
            <span class={cn("truncate", !current && EMPTY)}>
              {current ? current.name : owner ? `${firstName(owner)} (owner)` : "No one"}
            </span>
          </span>
        )}
        footer={(close) => (
          <>
            <div class="border-t border-line px-2 pt-2">
              <input
                value={note}
                maxLength={500}
                placeholder="Add a note (optional)"
                aria-label="Note to send with the pass"
                onInput={(e) => setNote(e.currentTarget.value)}
                class="w-full rounded-md border border-line bg-bg px-2 py-1.5 text-[16px] text-text placeholder:text-faint focus:border-line-strong focus:outline-none sm:text-[13px]"
              />
              <p class="px-0.5 pt-1 text-[11px] leading-snug text-faint">
                Type it first, then pick a person. They get it in their email.
              </p>
            </div>
            {task.waitingOn != null ? (
              <div class="mt-2 border-t border-line pt-1">
                <MenuAction muted close={close} run={() => edit(task, { waitingOn: null })}>
                  {owner ? "Hand back to the owner" : "Clear the turn"}
                </MenuAction>
              </div>
            ) : null}
          </>
        )}
      />
      {quickTarget && !quickTarget.deactivated ? (
        <button
          type="button"
          onClick={() => pass(quickTarget.id)}
          class="shrink-0 rounded-md px-2 py-1 text-[12px] font-medium text-accent transition-colors hover:bg-accent-soft"
          title={`Pass the turn to ${quickTarget.name}`}
        >
          Pass to {firstName(quickTarget)}
        </button>
      ) : null}
    </div>
  );
}

// --- due date --------------------------------------------------------------

/** Noon local, so a date never slips a day across a timezone boundary. */
function noonInDays(days: number): number {
  const d = new Date();
  d.setDate(d.getDate() + days);
  return d.setHours(12, 0, 0, 0);
}

function DuePicker({ task }: FieldProps) {
  // A date in the past is only "overdue" while the task is still open; a done
  // task with last week's due date is just done.
  const overdue = isOverdue(task.dueDate) && !isClosed(task);
  const setDue = (dueDate: number | null) => edit(task, { dueDate });

  // A menu like every other field: the common answers one click away, and the
  // date box inside it for the rest. (It used to be a hidden native input,
  // which behaved unlike its neighbours and ate four keyboard stops.)
  return (
    <div class="group relative flex items-center">
      <Menu
        label="Change due date"
        width="w-56"
        trigger={() => (
          <span class={cn(FIELD, "cursor-pointer")}>
            <span class={task.dueDate === null ? EMPTY : overdue ? "text-danger" : "text-text"}>
              {task.dueDate === null ? "No due date" : formatDue(task.dueDate)}
            </span>
            {overdue && <span class="text-[11px] font-medium text-danger">overdue</span>}
          </span>
        )}
      >
        {(close) => (
          <div>
            <MenuAction close={close} run={() => setDue(noonInDays(0))}>Today</MenuAction>
            <MenuAction close={close} run={() => setDue(noonInDays(1))}>Tomorrow</MenuAction>
            <MenuAction close={close} run={() => setDue(noonInDays(7))}>Next week</MenuAction>
            <div class="mt-1 border-t border-line px-2 pb-1 pt-2">
              <input
                type="date"
                aria-label="Due date"
                value={toDateInput(task.dueDate)}
                onChange={(e) => {
                  close();
                  setDue(fromDateInput(e.currentTarget.value));
                }}
                class="w-full rounded-lg border border-line bg-surface px-2 py-1 text-[16px] text-text focus:border-accent/50 focus:outline-none sm:text-[13px]"
              />
            </div>
            {task.dueDate !== null && (
              <div class="mt-1 border-t border-line pt-1">
                <MenuAction muted close={close} run={() => setDue(null)}>No due date</MenuAction>
              </div>
            )}
          </div>
        )}
      </Menu>

      {task.dueDate !== null && <ClearButton label="Clear due date" onClick={() => setDue(null)} />}
    </div>
  );
}

// --- snooze / waiting-on ---------------------------------------------------
// Snoozing hides the card from the board and drops the task to the bottom of My
// Work until its date passes or somebody comments on it. It never changes the
// status, so nothing about the pipeline is a lie while the task is parked.

function SnoozePicker({ task }: FieldProps) {
  const ref = useRef<HTMLInputElement>(null);
  const snoozed = isSnoozed(task.snoozedUntil);
  const snooze = (snoozedUntil: number | null) => edit(task, { snoozedUntil });

  // The native picker lives outside the menu, so it survives the
  // close; opening it on the next frame avoids racing the unmount.
  const pickDate = () =>
    requestAnimationFrame(() => {
      const el = ref.current;
      if (el?.showPicker) el.showPicker();
      else el?.focus();
    });

  return (
    <div class="group relative flex items-center">
      <Menu
        label="Snooze this task"
        width="w-56"
        trigger={() => (
          <span class={cn(FIELD, "cursor-pointer")}>
            <span class={snoozed ? "text-text" : EMPTY}>
              {snoozed ? snoozeUntilLabel(task.snoozedUntil!) : "Not snoozed"}
            </span>
          </span>
        )}
      >
        {(close) => (
          <div>
            <MenuAction close={close} run={() => snooze(snoozePreset("tomorrow"))}>Tomorrow</MenuAction>
            <MenuAction close={close} run={() => snooze(snoozePreset("week"))}>Next week</MenuAction>
            <MenuAction close={close} run={pickDate}>Pick a date…</MenuAction>
            {snoozed && (
              <>
                <div class="my-1 h-px bg-bg" />
                <MenuAction muted close={close} run={() => snooze(null)}>Wake now</MenuAction>
              </>
            )}
          </div>
        )}
      </Menu>

      {snoozed && <ClearButton label="Wake now" onClick={() => snooze(null)} />}

      <input
        ref={ref}
        type="date"
        aria-label="Snooze until"
        value={toDateInput(task.snoozedUntil)}
        onChange={(e) => snooze(fromDateInput(e.currentTarget.value))}
        class="absolute left-2 top-0 h-full w-px opacity-0"
      />
    </div>
  );
}

/**
 * The "blocked on…" note: what outside the team the task is stuck behind (a
 * client reply, an approval). Whose move it is inside the team is the Turn. Free text, saved on blur or Enter — it is a reminder
 * for a person, not a reference to one, so there is nothing to resolve.
 */
function BlockedNoteField({ task }: FieldProps) {
  const draft = useDraft(task.blockedNote ?? "", (next) => edit(task, { blockedNote: next || null }));
  return (
    <input
      {...draft}
      maxLength={200}
      placeholder="A client reply, an approval…"
      aria-label="Blocked on"
      class={cn(FIELD, "bg-transparent text-[16px] placeholder:text-faint focus:outline-none sm:text-[13px]")}
    />
  );
}

/**
 * The prominent state banner, shown above the properties while a task is
 * parked. The property row alone is too quiet for something that is actively
 * hiding this card from everyone's board.
 */
export function SnoozeBanner({ task }: FieldProps) {
  if (task.snoozedUntil === null || !isSnoozed(task.snoozedUntil)) return null;
  return (
    <div class="mt-3 flex flex-wrap items-center gap-x-2 gap-y-1 rounded-lg border border-line bg-raised px-3 py-2 text-[13px]">
      <span class="font-medium text-text">{snoozeUntilLabel(task.snoozedUntil)}</span>
      {task.blockedNote ? <span class="min-w-0 truncate text-muted">blocked on {task.blockedNote}</span> : null}
      <span class="text-faint">· hidden from the board</span>
      <button
        type="button"
        onClick={() => edit(task, { snoozedUntil: null })}
        class="ml-auto shrink-0 rounded-md border border-line bg-surface px-2 py-1 text-[12px] font-medium text-text hover:bg-bg"
      >
        Wake now
      </button>
    </div>
  );
}

// --- priority --------------------------------------------------------------

function PriorityPicker({ task }: FieldProps) {
  return (
    <Menu
      label="Change priority"
      width="w-44"
      trigger={() => (
        <span class={FIELD}>
          {task.priority ? (
            <>
              <PriorityFlag priority={task.priority} />
              <span style={{ color: PRIORITY_COLOR[task.priority] }} class="font-medium">
                {PRIORITY_LABEL[task.priority]}
              </span>
            </>
          ) : (
            <span class={EMPTY}>No priority</span>
          )}
        </span>
      )}
    >
      {(close) => (
        <div>
          {PRIORITIES.map((priority) => (
            <OptionRow
              key={priority}
              icon={<PriorityFlag priority={priority} />}
              label={PRIORITY_LABEL[priority]}
              close={close}
              run={() => edit(task, { priority })}
            />
          ))}
          <div class="my-1 h-px bg-bg" />
          <MenuAction
            muted
            selected={task.priority === null}
            close={close}
            run={() => edit(task, { priority: null })}
          >
            Clear priority
          </MenuAction>
        </div>
      )}
    </Menu>
  );
}

// --- tags ------------------------------------------------------------------

function TagEditor({ task }: FieldProps) {
  const [draft, setDraft] = useState("");
  const [adding, setAdding] = useState(false);
  const tags = visibleTags(task.tags);

  const commit = () => {
    setDraft("");
    addTags(task, draft);
  };
  const remove = (tag: string) => edit(task, { tags: task.tags.filter((t) => t !== tag) });

  return (
    <div class="flex flex-wrap items-center gap-1.5 px-2 py-1.5">
      {tags.map((tag) => (
        <Chip key={tag} tone="accent" onRemove={() => remove(tag)}>{tag}</Chip>
      ))}

      {adding || tags.length === 0 ? (
        <input
          autofocus={adding}
          value={draft}
          placeholder={tags.length === 0 ? "Add a tag" : "Tag"}
          onInput={(e) => setDraft(e.currentTarget.value)}
          onKeyDown={(e) => {
            const last = tags.at(-1);
            if (e.key === "Enter" || e.key === ",") {
              e.preventDefault();
              commit();
            } else if (e.key === "Backspace" && draft === "" && last) {
              e.preventDefault();
              remove(last);
            } else if (e.key === "Escape") {
              e.preventDefault();
              e.stopPropagation();
              setDraft("");
              setAdding(false);
            }
          }}
          onBlur={() => {
            commit();
            setAdding(false);
          }}
          class="min-w-[86px] flex-1 bg-transparent text-[16px] text-text placeholder:text-faint focus:outline-none sm:text-[13px]"
        />
      ) : (
        <button
          type="button"
          onClick={() => setAdding(true)}
          class="inline-flex items-center gap-1 rounded-md px-1.5 py-0.5 text-[12px] font-medium text-faint hover:bg-bg hover:text-muted"
        >
          <TagIcon class="h-3 w-3" />
          Add
        </button>
      )}
    </div>
  );
}

// --- the rows --------------------------------------------------------------

type Field = {
  label: string;
  Editor: (props: FieldProps) => VNode;
  empty?: (task: StoreTask) => boolean;
};

// The first four are what people set every day. The other four show when they
// hold a value, and the rest wait behind "More fields" so the panel opens on
// the task, not a form.
const FIELDS: Field[] = [
  { label: "Status", Editor: StatusPicker },
  { label: "Assignee", Editor: AssigneePicker },
  { label: "Turn", Editor: WaitingOnPicker },
  { label: "Due", Editor: DuePicker },
  { label: "Priority", Editor: PriorityPicker, empty: (task) => task.priority === null },
  { label: "Tags", Editor: TagEditor, empty: (task) => task.tags.length === 0 },
  { label: "Snooze", Editor: SnoozePicker, empty: (task) => task.snoozedUntil === null },
  { label: "Blocked on", Editor: BlockedNoteField, empty: (task) => task.blockedNote === null },
];

const MORE_FIELDS_KEY = "flow.panel.moreFields";

export function TaskProperties({ task }: FieldProps) {
  // Remembered per browser: someone who always wants every field sees them.
  const [moreFields, setMoreFields] = useState(() => readStored("localStorage", MORE_FIELDS_KEY) === "1");
  const shown = FIELDS.filter(({ empty }) => moreFields || !empty?.(task));

  return (
    <div class="mt-4 space-y-0.5">
      {/* The label gutter narrows on a phone rather than stacking: five stacked
          rows would push the description off the first screen. */}
      {shown.map(({ label, Editor }) => (
        <div key={label} class="flex items-start gap-2 py-0.5 sm:gap-3">
          <div class="flex w-[80px] shrink-0 items-center gap-1.5 pt-[9px] text-[13px] text-muted sm:w-[104px] sm:pt-[7px]">
            <span class="truncate">{label}</span>
          </div>
          <div class="-ml-2 min-w-0 flex-1">
            <Editor task={task} />
          </div>
        </div>
      ))}
      {(moreFields || shown.length < FIELDS.length) && (
        <button
          type="button"
          onClick={() => {
            writeStored("localStorage", MORE_FIELDS_KEY, moreFields ? "0" : "1");
            setMoreFields(!moreFields);
          }}
          aria-expanded={moreFields}
          class="mt-1 inline-flex items-center gap-1 rounded-md px-1 py-1 text-[12px] font-medium text-muted transition-colors hover:bg-bg hover:text-text"
        >
          {moreFields ? <ChevronDown class="h-3 w-3" /> : <ChevronRight class="h-3 w-3" />}
          {moreFields ? "Fewer fields" : "More fields"}
        </button>
      )}
    </div>
  );
}
