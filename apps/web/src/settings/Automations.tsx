// Automations tab: what exists, what it does, what it
// has been doing, and the one control worth exposing — the enable switch.
//
// There is deliberately no authoring UI. Rules are a nested discriminated union
// that agents and the API create; a form for them would be a worse editor than
// `flow_upsert_automation` and a permanent maintenance cost. What a human needs
// here is to see the inventory, read a rule in plain English, check the run log,
// and turn one off in a hurry.
import type { AutomationRule, AutomationRunLog } from "@flow/shared";
import { useState } from "preact/hooks";
import { settingsApi } from "../lib/api.js";
import { toast } from "../lib/toast.js";
import { taskById } from "../shell/data.js";
import { cn, plural, relativeTime } from "../shell/format.js";
import { openTask } from "../shell/nav.js";
import { automationRules } from "../store/index.js";
import { closeSettings } from "./route.js";
import {
  actionChip, actionKindLabel, actionSummary, conditionSummary, scopeSummary, triggerSummary,
} from "./summary.js";
import {
  AsyncBody, Button, Confirm, Empty, ExpandButton, Panel, Switch, Tag, saveOptimistically, useAsync, useSubmit,
} from "./ui.js";

/** A run row names a task; clicking it should land on the board with the panel
 *  open, so settings closes first and the deep link is written after. The log
 *  outlives the things it mentions, so a task that has since been deleted reads
 *  as deleted rather than as an opaque id wearing a link's clothes. */
function TaskLink({ taskId }: { taskId: string }) {
  const task = taskById(taskId);
  if (!task) {
    return (
      <span class="min-w-0 truncate text-[13px] text-faint italic" title={taskId}>
        deleted task
      </span>
    );
  }
  return (
    <button
      type="button"
      onClick={() => {
        closeSettings();
        openTask(taskId);
      }}
      class="min-w-0 truncate text-left text-[13px] text-accent underline-offset-2 hover:underline"
    >
      {task.title}
    </button>
  );
}

/** One action outcome. A dry run is the only place a suppressed email shows up
 *  at all, so it gets its own amber chip rather than reading as a success. */
function ResultChip({ result }: { result: AutomationRunLog["results"][number] }) {
  const label = actionKindLabel(result.action);
  if (result.dryRun) {
    return (
      <Tag tone="warn" title={result.detail ?? undefined}>
        {label} · dry run
      </Tag>
    );
  }
  return (
    <Tag tone={result.ok ? "ok" : "danger"} title={result.detail ?? undefined}>
      {result.ok ? label : `${label} · failed`}
    </Tag>
  );
}

function RunRow({ run, ruleName }: { run: AutomationRunLog; ruleName?: string }) {
  return (
    <div class="flex flex-wrap items-baseline gap-x-2.5 gap-y-1 px-4 py-2 text-[13px]">
      <span class="w-[74px] shrink-0 text-[12px] tabular-nums text-faint">
        {relativeTime(run.at)}
      </span>
      {ruleName ? (
        <span class="shrink-0 font-medium text-text">{ruleName}</span>
      ) : (
        <span class="shrink-0 text-faint italic" title={run.ruleId}>
          deleted rule
        </span>
      )}
      <TaskLink taskId={run.taskId} />
      <span class="shrink-0 text-[12px] text-faint">{actionKindLabel(run.trigger)}</span>
      {run.depth > 0 && <Tag title="Fired by another automation">depth {run.depth}</Tag>}
      <span class="flex flex-wrap items-center gap-1">
        {run.results.map((r, i) => (
          <ResultChip key={i} result={r} />
        ))}
      </span>
    </div>
  );
}

/** A run log once it has loaded, or `empty` when nothing has fired. */
function RunList({
  runs,
  empty,
  ruleName,
}: {
  runs: AutomationRunLog[];
  empty: string;
  ruleName?: (ruleId: string) => string | undefined;
}) {
  if (runs.length === 0) return <Empty>{empty}</Empty>;
  return (
    <div class="divide-y divide-line">
      {runs.map((run) => (
        <RunRow key={run.id} run={run} ruleName={ruleName?.(run.ruleId)} />
      ))}
    </div>
  );
}

/** Newest firings across every rule — the "are the automations behaving?" view. */
function RecentActivity() {
  const result = useAsync(() => settingsApi.automationRuns(20), []);

  return (
    <Panel
      title="Recent activity"
      description="The last 20 firings across every rule. A failed action never fails the mutation that triggered it, so this log is the only place it shows up."
      right={
        <Button size="xs" onClick={result.reload}>
          Refresh
        </Button>
      }
    >
      <AsyncBody result={result}>
        {({ runs }) => (
          <RunList
            runs={runs}
            empty="No automation has fired yet."
            ruleName={(id) => automationRules.value.find((rule) => rule.id === id)?.name}
          />
        )}
      </AsyncBody>
    </Panel>
  );
}

/** The expanded body of one rule: the readable breakdown plus its last 10 runs. */
function RuleDetail({ rule }: { rule: AutomationRule }) {
  const result = useAsync(() => settingsApi.ruleRuns(rule.id, 10), [rule.id]);

  return (
    <div class="border-t border-line bg-raised/60 px-4 py-3">
      <div class="grid gap-4 md:grid-cols-2">
        <div>
          <h4 class="mb-1.5 text-[11px] font-semibold uppercase tracking-[0.07em] text-faint">
            When
          </h4>
          <p class="text-[13px] text-text">{triggerSummary(rule.trigger)}</p>

          <h4 class="mb-1.5 mt-3 text-[11px] font-semibold uppercase tracking-[0.07em] text-faint">
            And all of
          </h4>
          {rule.conditions.length === 0 ? (
            <p class="text-[13px] text-faint">No conditions — every trigger match runs it.</p>
          ) : (
            <ul class="space-y-0.5">
              {rule.conditions.map((c, i) => (
                <li key={i} class="text-[13px] text-text">
                  {conditionSummary(c)}
                </li>
              ))}
            </ul>
          )}
        </div>

        <div>
          <h4 class="mb-1.5 text-[11px] font-semibold uppercase tracking-[0.07em] text-faint">
            Then, in order
          </h4>
          <ol class="space-y-1">
            {rule.actions.map((a, i) => (
              <li key={i} class="flex gap-2 text-[13px] text-text">
                <span class="w-3 shrink-0 text-right tabular-nums text-faint">{i + 1}</span>
                <span class="min-w-0">{actionSummary(a)}</span>
              </li>
            ))}
          </ol>
          <p class="mt-3 text-[12px] text-faint">
            Scope: {scopeSummary(rule)} · Rule {rule.id} · updated{" "}
            {relativeTime(rule.updatedAt)}
          </p>
        </div>
      </div>

      <h4 class="mb-1 mt-4 text-[11px] font-semibold uppercase tracking-[0.07em] text-faint">
        Last 10 runs
      </h4>
      <div class="-mx-4 border-t border-line">
        <AsyncBody result={result}>
          {({ runs }) => <RunList runs={runs} empty="This rule has never fired." />}
        </AsyncBody>
      </div>
    </div>
  );
}

function RuleRow({
  rule,
  expanded,
  onToggleExpand,
}: {
  rule: AutomationRule;
  expanded: boolean;
  onToggleExpand: () => void;
}) {
  const [confirming, setConfirming] = useState(false);
  const [busy, submit] = useSubmit();

  // Optimistic: the switch answers immediately, and the DO's own delta (or a
  // rollback on failure) is what finally settles the value.
  function apply(enabled: boolean): void {
    void submit(
      () =>
        saveOptimistically(automationRules, rule.id, { enabled }, () =>
          settingsApi.setAutomationEnabled(rule, enabled)
        ),
      (why) => toast(`Could not ${enabled ? "enable" : "disable"} "${rule.name}": ${why}`, "error")
    );
  }

  return (
    <div class={cn("border-b border-line last:border-b-0", expanded && "bg-raised/40")}>
      <div class="flex items-start gap-3 px-4 py-2.5">
        <ExpandButton name={rule.name} expanded={expanded} onToggle={onToggleExpand} class="mt-0.5" />

        <div class="min-w-0 flex-1">
          <button
            type="button"
            onClick={onToggleExpand}
            class="block max-w-full truncate text-left text-[13px] font-medium text-text"
          >
            {rule.name}
          </button>
          <p class="mt-0.5 truncate text-[12px] text-muted">
            {triggerSummary(rule.trigger)}
            {rule.conditions.length > 0 && (
              <span class="text-faint"> · {plural(rule.conditions.length, "condition")}</span>
            )}
          </p>
          <div class="mt-1.5 flex flex-wrap items-center gap-1">
            {rule.actions.map((a, i) => (
              <Tag key={i} tone="accent">
                {actionChip(a)}
              </Tag>
            ))}
          </div>
        </div>

        <span class="hidden w-[160px] shrink-0 truncate text-[12px] text-muted sm:block">
          {scopeSummary(rule)}
        </span>

        <span class="flex shrink-0 items-center gap-2">
          <span class={rule.enabled ? "text-[12px] text-ok" : "text-[12px] text-faint"}>
            {rule.enabled ? "On" : "Off"}
          </span>
          <Switch
            checked={rule.enabled}
            busy={busy}
            label={`${rule.enabled ? "Disable" : "Enable"} ${rule.name}`}
            onChange={(next) => {
              // Turning a rule off is safe and immediate. Turning one on points
              // it at live tasks, so it asks first.
              setConfirming(next);
              if (!next) apply(false);
            }}
          />
        </span>
      </div>

      {confirming && (
        <div class="px-4 pb-2.5">
          <Confirm
            message={`Enable "${rule.name}"? This rule will act on real tasks.`}
            confirmLabel="Enable"
            onConfirm={() => apply(true)}
            onClose={() => setConfirming(false)}
          />
        </div>
      )}

      {expanded && <RuleDetail rule={rule} />}
    </div>
  );
}

export function AutomationsTab() {
  const rules = automationRules.value;
  const [expanded, setExpanded] = useState<string | null>(null);

  return (
    <div class="space-y-4">
      <RecentActivity />

      <Panel
        title={`Rules (${rules.length})`}
        description="Rules are created and edited by agents and the API. Here you can read them and switch them on or off."
      >
        {rules.length === 0 ? (
          <Empty>No automation rules yet.</Empty>
        ) : (
          rules.map((rule) => (
            <RuleRow
              key={rule.id}
              rule={rule}
              expanded={expanded === rule.id}
              onToggleExpand={() => setExpanded(expanded === rule.id ? null : rule.id)}
            />
          ))
        )}
      </Panel>
    </div>
  );
}
