// Everything assigned to me across every list, grouped
// by when it's due — the view that answers "what am I doing today".
import { useEffect, useState } from "preact/hooks";
import type { User } from "@flow/shared";
import { daysUntil, firstName, isSnoozed, snoozeLabel, snoozeUntilLabel } from "../lib/fmt.js";
import { titleLink } from "../lib/title-link.js";
import type { StoreTask } from "../store/index.js";
import { me, toggleSubtask } from "../store/index.js";
import {
  asSubtaskItem,
  asTaskItem,
  assignedOutBy,
  breadcrumb,
  byUrgency,
  listById,
  myOpenSubtasks,
  myOpenTasks,
  statusOfTask,
  userById,
  waitingOnOthersTasks,
  workOf,
  type OpenSubtask,
  type WorkItem,
} from "./data.js";
import { cn, formatDue, isOverdue, plural } from "./format.js";
import { openTask } from "./nav.js";
import { canUseQuickAdd, isTypingElement, openQuickAdd } from "./quick-add.js";
import { Avatar, Chevron, NoteLines, PriorityFlag, StatusDot, TitleLinkIcon, PILL_SM, PILL_TONE } from "./ui.js";

/** Due-date groups in reading order. An item lands in the first one whose
 *  `upTo` (days from today) reaches its due date; undated counts as Infinity. */
const BUCKETS = [
  { label: "Overdue", tone: "text-danger", upTo: -1 },
  { label: "Today", tone: "text-accent", upTo: 0 },
  { label: "Tomorrow", tone: "text-faint", upTo: 1 },
  { label: "This week", tone: "text-faint", upTo: 7 },
  { label: "Later", tone: "text-faint", upTo: Number.MAX_VALUE },
  { label: "No due date", tone: "text-faint", upTo: Infinity },
];

function bucketOf(item: WorkItem) {
  const { dueDate } = workOf(item);
  const days = dueDate === null ? Infinity : daysUntil(dueDate);
  return BUCKETS.find((bucket) => days <= bucket.upTo);
}

function bucketize(items: WorkItem[]) {
  const placed = items.map(bucketOf);
  return BUCKETS.map((bucket) => ({
    ...bucket,
    items: items.filter((_, i) => placed[i] === bucket),
  })).filter((bucket) => bucket.items.length > 0);
}

/** The task a row opens: the item itself, or the parent of a subtask. */
function taskOf(item: WorkItem): StoreTask {
  return item.kind === "task" ? item.task : item.parent;
}

/** A subtask follows its parent's snooze: the parent was deferred as a whole,
 *  steps included. */
function isParked(item: WorkItem): boolean {
  return isSnoozed(taskOf(item).snoozedUntil);
}

/** When a row is due. A parked task reports its wake date instead: the due
 *  date is not the next thing that happens to it. */
function DueLabel({
  due,
  snoozedUntil,
  title,
  class: cls,
}: {
  due: number | null;
  snoozedUntil: number | null;
  title?: string;
  class: string;
}) {
  const wakes = isSnoozed(snoozedUntil) ? snoozedUntil : null;
  const tone =
    wakes !== null || due === null
      ? "text-faint"
      : isOverdue(due)
        ? "font-medium text-danger"
        : "text-muted";
  return (
    <span class={cn(cls, tone)} title={title}>
      {wakes !== null ? snoozeLabel(wakes) : due === null ? "—" : formatDue(due)}
    </span>
  );
}

const ROW_DUE = "w-[62px] shrink-0 text-right text-[12px] tabular-nums sm:w-[74px]";

function TaskRow({ task, meId }: { task: StoreTask; meId?: string }) {
  const status = statusOfTask(task);
  const link = titleLink(task.title);
  const fromOther = meId !== undefined && task.assigneeId !== meId;
  const owner = fromOther ? userById(task.assigneeId) : undefined;

  return (
    <li>
      <button
        type="button"
        onClick={() => openTask(task.id)}
        data-mw-row
        class="group flex w-full items-center gap-2.5 border-b border-line px-2 py-2.5 text-left transition-colors last:border-b-0 hover:bg-raised focus-visible:bg-raised sm:gap-3"
      >
        {status ? <StatusDot color={status.color} /> : <span class="h-2.5 w-2.5" />}

        {/* The title gets three shares of the free space to the breadcrumb's
            one, and the breadcrumb is the only one allowed to shrink below its
            content — so a narrow window eats "Space / List" long before it
            starts clipping the thing the row is actually about. */}
        <span class="min-w-0 flex-[3_1_0%] truncate text-[14px] text-text group-hover:text-text">
          {task.title}
        </span>
        {link ? <TitleLinkIcon url={link} /> : null}

        {task.priority && <PriorityFlag priority={task.priority} class="shrink-0" />}

        {fromOther ? (
          <span
            class={cn(PILL_SM, PILL_TONE.accent)}
            title={owner ? `${owner.name}'s task — your turn` : "Unassigned — your turn"}
          >
            {/* The words carry it on a phone; the avatar joins from sm up. */}
            {owner ? <span class="hidden sm:inline-flex"><Avatar user={owner} size="xs" /></span> : null}
            <span class="max-w-[88px] truncate">
              {owner ? `for ${firstName(owner)}` : "Your turn"}
            </span>
          </span>
        ) : null}

        <span
          class="hidden min-w-0 max-w-[280px] flex-[0_1_auto] truncate text-right text-[12px] text-faint md:block"
          title={breadcrumb(task.listId) || "—"}
        >
          {listById(task.listId)?.name ?? "—"}
        </span>

        <DueLabel
          due={task.dueDate}
          snoozedUntil={task.snoozedUntil}
          class={ROW_DUE}
          title={
            task.snoozedUntil !== null && isSnoozed(task.snoozedUntil)
              ? `${snoozeUntilLabel(task.snoozedUntil)}${task.blockedNote ? ` — blocked on ${task.blockedNote}` : ""}`
              : undefined
          }
        />
      </button>
    </li>
  );
}

/** A subtask of mine: a real checkbox that completes it in place, then the
 *  rest of the row opens the parent task where the full checklist lives. */
function SubtaskRow({ subtask, parent }: OpenSubtask) {
  return (
    <li class="group flex items-center gap-2.5 border-b border-line px-2 transition-colors last:border-b-0 hover:bg-raised sm:gap-3">
      <button
        type="button"
        role="checkbox"
        aria-checked={false}
        aria-label={`Mark "${subtask.title}" done`}
        onClick={() => void toggleSubtask(subtask.id, true)}
        class="relative flex h-[15px] w-[15px] shrink-0 items-center justify-center rounded border border-line transition-colors hover:border-accent after:absolute after:-inset-[15px] after:content-[''] sm:after:hidden"
      />

      <button
        type="button"
        onClick={() => openTask(parent.id)}
        data-mw-row
        class="flex min-w-0 flex-1 items-center gap-2.5 py-2.5 text-left sm:gap-3"
      >
        <span class="min-w-0 flex-[3_1_0%]" title={subtask.note ?? undefined}>
          <span class="block truncate text-[14px] text-text">
            {subtask.title}
            {subtask.note && (
              <NoteLines class="ml-1.5 inline-block h-3 w-3 align-[-1px] text-faint" />
            )}
          </span>
          {/* Below md the parent column is gone, and a bare "Step 2" says
              nothing, so the parent rides on a second line instead. */}
          <span class="block truncate text-[12px] text-faint md:hidden">{parent.title}</span>
        </span>

        {/* The parent task is the context that matters for a step; the full
            Space / List path still lives in the tooltip. */}
        <span
          class="hidden min-w-0 max-w-[280px] flex-[0_1_auto] truncate text-right text-[12px] text-faint md:block"
          title={`${breadcrumb(parent.listId) || "—"} / ${parent.title}`}
        >
          {parent.title}
        </span>

        <DueLabel due={subtask.dueDate} snoozedUntil={null} class={ROW_DUE} />
      </button>
    </li>
  );
}

const ASSIGNED_OUT_PREVIEW = 5;

/** What the row says under the title: who has it, then where it lives. */
function delegatedMeta(item: WorkItem, assignee: User | undefined, ballHolder: User | undefined): string {
  const name = assignee?.name ?? "Unassigned";
  if (item.kind === "subtask") return name;
  const { waitingOn, assigneeId } = item.task;
  return waitingOn && waitingOn !== assigneeId && ballHolder ? `${name} → ${firstName(ballHolder)}` : name;
}

function AssignedOutRow({ item, theirTurn }: { item: WorkItem; theirTurn: boolean }) {
  const { title, assigneeId, dueDate } = workOf(item);
  const task = taskOf(item);
  const assignee = userById(assigneeId);
  const ballHolder =
    item.kind === "task" && task.waitingOn ? userById(task.waitingOn) : assignee;
  const meta = [
    theirTurn ? (ballHolder?.name ?? "Someone") : delegatedMeta(item, assignee, ballHolder),
    listById(task.listId)?.name,
    item.kind === "subtask" && task.title,
  ];

  return (
    <li>
      <button
        type="button"
        onClick={() => openTask(task.id)}
        title={theirTurn && ballHolder ? `Your task — ${ballHolder.name}'s turn` : undefined}
        class="group flex w-full items-start gap-2.5 border-b border-line px-3 py-3 text-left transition-colors last:border-b-0 hover:bg-raised"
      >
        <Avatar user={ballHolder} size="sm" />
        <span class="min-w-0 flex-1">
          <span class="line-clamp-2 text-[13px] leading-[1.35] text-text">{title}</span>
          <span class="mt-1 block truncate text-[11px] text-faint">{meta.filter(Boolean).join(" · ")}</span>
        </span>
        <DueLabel
          due={dueDate}
          snoozedUntil={task.snoozedUntil}
          class="mt-0.5 max-w-[64px] shrink-0 text-right text-[11px] tabular-nums"
        />
      </button>
    </li>
  );
}

function AssignedOutGroup({
  label,
  count,
  items,
  theirTurn = false,
  class: cls,
}: {
  label: string;
  count: number;
  items: WorkItem[];
  theirTurn?: boolean;
  class?: string;
}) {
  if (items.length === 0) return null;
  return (
    <div class={cls}>
      <div class="flex items-baseline gap-1.5 px-3 pt-3 pb-1">
        <h4 class="text-[11px] font-semibold uppercase tracking-[0.07em] text-faint">{label}</h4>
        <span class="text-[11px] tabular-nums text-faint">{count}</span>
      </div>
      <ul>
        {items.map((item) => (
          <AssignedOutRow key={workOf(item).id} item={item} theirTurn={theirTurn} />
        ))}
      </ul>
    </div>
  );
}

function AssignedOutCard({ delegated, waitingOn }: { delegated: WorkItem[]; waitingOn: StoreTask[] }) {
  const [open, setOpen] = useState(false);
  const [showAll, setShowAll] = useState(false);
  const snoozedLast = (items: WorkItem[]) =>
    [...items].sort((a, b) => Number(isParked(a)) - Number(isParked(b)));
  const allItems = [...snoozedLast(delegated), ...snoozedLast(waitingOn.map(asTaskItem))];
  const total = allItems.length;
  const visible = showAll ? allItems : allItems.slice(0, ASSIGNED_OUT_PREVIEW);

  const deadlines = allItems.flatMap((item) => {
    const { dueDate } = workOf(item);
    return dueDate === null || isParked(item) ? [] : [daysUntil(dueDate)];
  });
  const overdue = deadlines.filter((days) => days < 0).length;
  const dueToday = deadlines.filter((days) => days === 0).length;
  const summary = total === 0
    ? "Nothing waiting on anyone else"
    : [overdue > 0 ? `${overdue} overdue` : null, dueToday > 0 ? `${dueToday} today` : null]
        .filter(Boolean)
        .join(" · ") || "No immediate deadlines";

  return (
    <section aria-label="With others" class="overflow-hidden rounded-xl border border-line bg-surface">
      <button
        type="button"
        onClick={() => setOpen((value) => !value)}
        aria-expanded={open}
        class={cn(
          "flex w-full items-center gap-3 px-4 py-3.5 text-left transition-colors hover:bg-raised",
          open && "border-b border-line"
        )}
      >
        <span class="min-w-0 flex-1">
          <span class="block text-[13px] font-semibold text-text">With others</span>
          <span class="mt-0.5 block text-[12px] text-muted">{summary}</span>
        </span>
        <span class="rounded-full bg-accent-soft px-2.5 py-1 text-[11px] font-semibold tabular-nums text-accent">
          {total}
        </span>
        <Chevron open={open} class="h-3.5 w-3.5 text-faint" />
      </button>

      {open && total === 0 && (
        <p class="px-4 py-5 text-center text-[12px] text-faint">Nothing is waiting on anyone else.</p>
      )}
      {open && (
        <>
          <AssignedOutGroup
            label="Delegated"
            count={delegated.length}
            items={visible.slice(0, delegated.length)}
          />
          <AssignedOutGroup
            label="Their turn"
            count={waitingOn.length}
            items={visible.slice(delegated.length)}
            theirTurn
            class={delegated.length > 0 ? "border-t border-line" : undefined}
          />
        </>
      )}
      {open && total > ASSIGNED_OUT_PREVIEW && (
        <button
          type="button"
          onClick={() => setShowAll((value) => !value)}
          class="w-full border-t border-line px-4 py-2.5 text-center text-[12px] font-medium text-accent transition-colors hover:bg-raised"
        >
          {showAll ? "Show less" : `View all ${total}`}
        </button>
      )}
    </section>
  );
}

/** The snoozed pile at the bottom: present, countable, collapsed by default. */
function SnoozedBucket({ tasks, meId }: { tasks: StoreTask[]; meId?: string }) {
  const [open, setOpen] = useState(false);
  if (tasks.length === 0) return null;

  return (
    <section>
      <button
        type="button"
        onClick={() => setOpen((v) => !v)}
        aria-expanded={open}
        class="mb-1 flex w-full items-center gap-1.5 px-2 text-left"
      >
        <Chevron open={open} class="h-3 w-3 text-faint" />
        <h3 class="text-[11px] font-semibold uppercase tracking-[0.07em] text-faint">Snoozed</h3>
        <span class="text-[11px] tabular-nums text-faint">{tasks.length}</span>
      </button>
      {open ? (
        <ul class="rounded-xl border border-line bg-surface px-1 opacity-70">
          {tasks.map((t) => <TaskRow key={t.id} task={t} meId={meId} />)}
        </ul>
      ) : null}
    </section>
  );
}

/** Rows of the main list in reading order: J/K and the arrows walk these. */
function myWorkRows(): HTMLElement[] {
  return Array.from(document.querySelectorAll<HTMLElement>("[data-mw-row]"));
}

/**
 * My Work's keyboard: J/K (or the arrows) move through the rows, Enter opens
 * the focused one (rows are buttons, so that part is native), and N starts a
 * new task through quick add where this account has it.
 */
export function myWorkKey(ev: KeyboardEvent, rows: HTMLElement[], active: Element | null): "next" | "prev" | "new" | null {
  if (ev.metaKey || ev.ctrlKey || ev.altKey) return null;
  const key = ev.key.length === 1 ? ev.key.toLowerCase() : ev.key;
  if (key === "n") return "new";
  if (rows.length === 0) return null;
  if (key === "j" || key === "ArrowDown") return "next";
  if (key === "k" || key === "ArrowUp") return active && rows.includes(active as HTMLElement) ? "prev" : "next";
  return null;
}

/** The line under the greeting. Counts everything assigned, snoozed included, so
 *  it never contradicts the sidebar's badge; the snoozed share is called out
 *  separately because it is not work for today. */
function openWorkSummary(tasks: StoreTask[], subtasks: OpenSubtask[], snoozed: number): string {
  if (tasks.length + subtasks.length === 0) return "Nothing is assigned to you right now.";
  const listIds = new Set([...tasks, ...subtasks.map((s) => s.parent)].map((t) => t.listId));
  const counts = [
    tasks.length > 0 && plural(tasks.length, "open task"),
    subtasks.length > 0 && plural(subtasks.length, "subtask"),
  ];
  return `${counts.filter(Boolean).join(" and ")} across ${plural(listIds.size, "list")}${snoozed > 0 ? `, ${snoozed} snoozed` : ""}.`;
}

export function MyWork() {
  const user = me.value;
  useEffect(() => {
    const onKey = (ev: KeyboardEvent) => {
      if (isTypingElement(ev.target) || document.querySelector('[role="dialog"][aria-modal="true"]')) return;
      const rows = myWorkRows();
      const action = myWorkKey(ev, rows, document.activeElement);
      if (action === null) return;
      if (action === "new") {
        // Quick add files into a personal inbox only some accounts have.
        if (!canUseQuickAdd(me.value)) return;
        ev.preventDefault();
        openQuickAdd();
        return;
      }
      ev.preventDefault();
      const at = rows.indexOf(document.activeElement as HTMLElement);
      const next = action === "next" ? Math.min(at + 1, rows.length - 1) : Math.max(at - 1, 0);
      rows[next]?.focus();
      rows[next]?.scrollIntoView({ block: "nearest" });
    };
    window.addEventListener("keydown", onKey);
    return () => window.removeEventListener("keydown", onKey);
  }, []);
  const all = myOpenTasks(user?.id);
  const allSubtasks = myOpenSubtasks(user?.id);
  const snoozedTasks = all.filter((t) => isSnoozed(t.snoozedUntil));
  // A snoozed task is not what you are doing today, so it leaves its due-date
  // bucket entirely rather than sitting in Overdue accusing you of something
  // you already decided to defer.
  const buckets = bucketize(
    [...all.map(asTaskItem), ...allSubtasks.map(asSubtaskItem)]
      .filter((item) => !isParked(item))
      .sort((a, b) => byUrgency(workOf(a), workOf(b)))
  );
  const delegated = assignedOutBy(user?.id);
  const waitingOn = waitingOnOthersTasks(user?.id);

  return (
    <div class="mx-auto max-w-[1240px] px-3 py-6 sm:px-6 sm:py-8">
      <div class="grid items-start gap-y-6 xl:grid-cols-[minmax(0,860px)_320px] xl:gap-x-7">
        <header class="min-w-0 xl:col-start-1 xl:row-start-1">
          <h2 class="text-[20px] font-semibold tracking-[-0.02em] text-text">
            {user ? `Hi ${firstName(user)}` : "My Work"}
          </h2>
          <p class="mt-1 text-[13px] text-muted">
            {openWorkSummary(all, allSubtasks, snoozedTasks.length)}
          </p>
        </header>

        <main class="min-w-0 xl:col-start-1 xl:row-start-2">
          {buckets.length === 0 && snoozedTasks.length === 0 ? (
            <div class="rounded-xl border border-dashed border-line px-6 py-10 text-center">
              <p class="text-[14px] text-muted">Pick a list in the sidebar to see the board and assign yourself work.</p>
            </div>
          ) : (
            <div class="space-y-7">
              {buckets.map((b) => (
                <section key={b.label}>
                  <div class="mb-1 flex items-baseline gap-2 px-2">
                    <h3 class={cn("text-[11px] font-semibold uppercase tracking-[0.07em]", b.tone)}>
                      {b.label}
                    </h3>
                    <span class="text-[11px] tabular-nums text-faint">{b.items.length}</span>
                  </div>
                  <ul class="rounded-xl border border-line bg-surface px-1">
                    {b.items.map((item) =>
                      item.kind === "task" ? (
                        <TaskRow key={item.task.id} task={item.task} meId={user?.id} />
                      ) : (
                        <SubtaskRow key={item.subtask.id} subtask={item.subtask} parent={item.parent} />
                      )
                    )}
                  </ul>
                </section>
              ))}

              <SnoozedBucket tasks={snoozedTasks} meId={user?.id} />
            </div>
          )}
        </main>

        {/* Below xl the card stacks under your own work: what is yours comes first. */}
        <div class="xl:hidden">
          <AssignedOutCard delegated={delegated} waitingOn={waitingOn} />
        </div>

        <aside class="sticky top-[72px] hidden max-h-[calc(100vh-88px)] overflow-y-auto xl:col-start-2 xl:row-start-1 xl:row-span-2 xl:block">
          <AssignedOutCard delegated={delegated} waitingOn={waitingOn} />
        </aside>
      </div>
    </div>
  );
}
