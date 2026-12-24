// DEV-only fallback data. When the WebSocket cannot be reached and we are
// running under `vite dev`, the store hydrates this so the board is workable in
// isolation. `?tasks=500` scales it up for drag-performance checks.
import type {
  BoardSnapshot, List, Priority, SnapshotTask, Space, Status, Subtask, User,
} from "@flow/shared";

const DAY = 86_400_000;

function mulberry(seed: number): () => number {
  let a = seed;
  return () => {
    a |= 0;
    a = (a + 0x6d2b79f5) | 0;
    let t = Math.imul(a ^ (a >>> 15), 1 | a);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

type StatusSpec = Pick<Status, "name" | "color" | "type">;

const WITH_REVIEW: StatusSpec[] = [
  { name: "Backlog", color: "#8b8b9a", type: "open" },
  { name: "In progress", color: "#5b5bd6", type: "custom" },
  { name: "In review", color: "#c98a1e", type: "custom" },
  { name: "Done", color: "#3f9e6a", type: "closed" },
];

const SIMPLE: StatusSpec[] = [
  { name: "To do", color: "#8b8b9a", type: "open" },
  { name: "Doing", color: "#5b5bd6", type: "custom" },
  { name: "Done", color: "#3f9e6a", type: "closed" },
];

const TITLES = [
  "Rewrite the onboarding email sequence",
  "Audit contractor invoices for March",
  "Fix the pricing page CLS",
  "Move the bug-report intake to the new webhook",
  "Draft the Q3 content calendar",
  "Invoice approval takes four clicks too many",
  "Case study page needs a Spanish version",
  "Staging deploys keep failing mid-build",
  "Consolidate the two email vendors",
  "New contractor onboarding packet",
  "Website contact form spam is up",
  "Set up automatic overdue-invoice reminders",
  "Standing-desk replacement quote",
  "Migrate the old automations",
  "Weekly analytics report is off by one day",
  "Train the team on the new CRM",
];

const STEPS = ["Draft it", "Review with the team", "Make the change", "Check it in staging", "Close the loop"];

const TAGS = ["ops", "design", "billing", "marketing", "urgent-fix", "vendor", "compliance"];
const PRIORITIES: Array<Priority | null> = ["urgent", "high", "normal", "low", null, null];

export function devSnapshot(taskCount = devTaskCount()): BoardSnapshot {
  const rnd = mulberry(4711);
  const pick = <T>(items: readonly T[]): T => items[Math.floor(rnd() * items.length)]!;
  const now = Date.now();

  const user = (id: string, email: string, name: string, role: User["role"], days: number): User => ({
    id, email, name, role, deactivated: false, createdAt: now - days * DAY,
  });
  const users = [
    user("us_alice", "alice@example.com", "Alice Chen", "owner", 400),
    user("us_mara", "mara@example.com", "Mara Whitfield", "admin", 300),
    user("us_dev", "devon@example.com", "Devon Cruz", "member", 200),
    user("us_ana", "ana@example.com", "Ana Prieto", "member", 120),
  ];

  const spaces: Space[] = [
    { id: "sp_ops", name: "Operations", color: "#5b5bd6", position: 0, archived: false, visibility: "workspace", createdAt: now - 365 * DAY },
    { id: "sp_growth", name: "Growth", color: "#3f9e6a", position: 1, archived: false, visibility: "workspace", createdAt: now - 300 * DAY },
  ];

  const lists: List[] = [
    { key: "intake", spaceId: "sp_ops", name: "Client intake", statuses: WITH_REVIEW },
    { key: "billing", spaceId: "sp_ops", name: "Billing cleanup", statuses: SIMPLE },
    { key: "site", spaceId: "sp_growth", name: "Website", statuses: WITH_REVIEW },
  ].map(({ key, spaceId, name, statuses }, position) => ({
    id: `ls_${key}`,
    spaceId,
    name,
    position,
    archived: false,
    statuses: statuses.map((s, i) => ({ ...s, id: `st_${key}_${i}`, position: i })),
    inboundToken: null,
    createdAt: now - 200 * DAY,
  }));

  const tasks: SnapshotTask[] = [];
  const subtasks: Subtask[] = [];
  const perList = Math.max(1, Math.round(taskCount / lists.length));

  for (const list of lists) {
    for (let i = 0; i < perList; i++) {
      // The seeded board depends on the order these are drawn in.
      const status = pick(list.statuses);
      const id = `tk_${list.id.slice(3)}${i}`;
      const hasDue = rnd() > 0.35;
      const tagCount = Math.floor(rnd() * 2.6);
      // Roughly one card in eight is parked, so the board's "N snoozed" note
      // and the Show snoozed toggle have something to show under vite dev.
      const snoozed = status.type !== "closed" && rnd() > 0.87;
      const title = pick(TITLES) + (i > TITLES.length ? ` (${i})` : "");
      const assigneeId = rnd() > 0.25 ? pick(users).id : null;
      // Every third card someone else holds was handed out by the demo owner,
      // so My Work's "Assigned out" rail has something to show.
      const delegated = assigneeId !== null && assigneeId !== "us_alice" && i % 3 === 0;
      tasks.push({
        id,
        listId: list.id,
        title,
        statusId: status.id,
        assigneeId,
        assignedBy: delegated ? "us_alice" : null,
        assignedAt: delegated ? now - ((i % 5) + 1) * DAY : null,
        waitingOn: null,
        priority: pick(PRIORITIES),
        dueDate: hasDue ? now + Math.round((rnd() * 20 - 6)) * DAY : null,
        snoozedUntil: snoozed ? now + Math.round(1 + rnd() * 9) * DAY : null,
        blockedNote: snoozed && rnd() > 0.5 ? "the vendor's revised quote" : null,
        tags: [...new Set(Array.from({ length: tagCount }, () => pick(TAGS)))],
        position: i,
        createdAt: now - Math.round(rnd() * 60 * DAY),
        updatedAt: now - Math.round(rnd() * 5 * DAY),
        hasDescription: false,
        handoff: null,
      });

      const subCount = rnd() > 0.55 ? 2 + Math.floor(rnd() * 4) : 0;
      for (let s = 0; s < subCount; s++) {
        // Some steps carry an assignee and a due date so My Work's subtask
        // rows have something to show under vite dev.
        const owned = rnd() > 0.6;
        subtasks.push({
          id: `sb_${id}_${s}`,
          taskId: id,
          title: STEPS[s]!,
          done: rnd() > 0.5,
          assigneeId: owned ? pick(users).id : null,
          assignedBy: null,
          assignedAt: null,
          dueDate: owned && rnd() > 0.4 ? now + Math.round((rnd() * 14 - 4)) * DAY : null,
          note: rnd() > 0.7 ? "Use the March numbers, not April — see the shared sheet." : null,
          position: s,
          createdAt: now - DAY,
        });
      }
    }
  }

  stageExamples(lists, tasks, now);
  return { seq: 0, spaces, lists, tasks, subtasks, users, automationRules: [] };
}

/** Guarantee the states the random pass may have dealt to nobody. */
function stageExamples(lists: List[], tasks: SnapshotTask[], now: number): void {
  // The random pass snoozes whoever it lands on, which may be nobody the
  // signed-in dev user owns — and then My Work's Snoozed bucket never appears.
  // Park one of the demo owner's tasks outright so that view is always exercisable.
  const mine = tasks.find((t) => t.assigneeId === "us_alice" && t.snoozedUntil === null);
  if (mine) {
    mine.snoozedUntil = now + 4 * DAY;
    mine.blockedNote = "waiting on design sign-off";
  }

  const closed = new Set(lists.flatMap((l) => l.statuses).filter((s) => s.type === "closed").map((s) => s.id));
  const active = tasks.filter((t) => t.snoozedUntil === null && !closed.has(t.statusId));
  const [ask, ...alices] = active.filter((t) => t.assigneeId === "us_alice");

  // Likewise one open agent handoff, Mara's agent asking Alice's, so the
  // panel's handoff strip and its state menu have something to show.
  if (ask) {
    const context = tasks.find((t) => t !== ask && t.listId === ask.listId);
    ask.tags = [...ask.tags, "handoff"];
    ask.dueDate = now + 2 * DAY;
    ask.waitingOn = "us_alice";
    ask.handoff = {
      requestedBy: "us_mara",
      state: "working",
      returnFormat: "A table of page, sessions and change date",
      contextTaskIds: context ? [context.id] : [],
      stateChangedAt: now - DAY,
    };
  }

  // And a few passed turns, so My Work's "With others" card, the board's turn
  // pill and the panel's Turn row are all exercisable: two of Alice's tasks
  // waiting on teammates, and two of theirs passed to her.
  if (alices[0]) alices[0].waitingOn = "us_ana";
  if (alices[1]) alices[1].waitingOn = "us_mara";
  for (const t of active.filter((t) => t.assigneeId !== null && t.assigneeId !== "us_alice").slice(0, 2)) {
    t.waitingOn = "us_alice";
  }
}

function devTaskCount(): number {
  const n = Number.parseInt(new URLSearchParams(location.search).get("tasks") ?? "", 10);
  return n > 0 ? Math.min(n, 5000) : 48;
}
