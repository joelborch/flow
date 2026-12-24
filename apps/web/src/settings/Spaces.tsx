// Spaces tab — owner/admin only.
//
// Every space is private or workspace-visible (SpaceVisibility). Flipping it
// is a separate, audited DO mutation from a plain rename/archive, and changing
// membership on a private space is a full-replace PUT, not a per-checkbox
// PATCH — so both actions here are deliberate, explicit steps rather than
// something that fires on every click. Owners and admins always see every
// space regardless of membership (`canSeeSpace`), so they are never shown as
// checkboxes here unless a membership row already exists for them.
import { useState } from "preact/hooks";
import type { Space } from "@flow/shared";
import { settingsApi } from "../lib/api.js";
import { toast } from "../lib/toast.js";
import { orderedSpaces } from "../shell/data.js";
import { spaces, users } from "../store/index.js";
import {
  AsyncBody, Button, Confirm, Empty, ExpandButton, Panel, Switch, Tag, saveOptimistically, useAsync, useSubmit,
} from "./ui.js";

/** Full-replace membership editor for one private space. Loads the current
 *  member list on first expand, then edits locally until Save — no per-click
 *  network round trip, matching the server's full-replace PUT semantics. */
function MembersEditor({ space }: { space: Space }) {
  const result = useAsync(() => settingsApi.spaceMembers(space.id), [space.id]);
  const [selected, setSelected] = useState<Set<string> | null>(null);
  const [saving, submit] = useSubmit();

  // Seed local selection from the server the first time it lands; after that,
  // the checkboxes are the source of truth until Save (or a fresh load).
  const loaded = new Set(result.data?.userIds);
  const current = selected ?? loaded;
  const dirty = current.size !== loaded.size || [...current].some((id) => !loaded.has(id));

  const candidates = users.value
    .filter((u) => !u.deactivated && (u.role === "member" || current.has(u.id)))
    .sort((a, b) => a.name.localeCompare(b.name));

  function toggle(userId: string, checked: boolean): void {
    const next = new Set(current);
    if (checked) next.add(userId);
    else next.delete(userId);
    setSelected(next);
  }

  function save(): void {
    void submit(
      async () => {
        const saved = await settingsApi.setSpaceMembers(space.id, [...current]);
        setSelected(new Set(saved.userIds));
        toast(`Saved members for ${space.name}.`, "info");
      },
      (why) => toast(`Couldn't save members for ${space.name} — ${why}`, "error")
    );
  }

  return (
    <div class="border-t border-line bg-raised/40 px-4 py-3">
      <p class="mb-2 text-[12px] text-faint">
        Owners and admins always have access and are not listed below. Everyone
        else needs to be checked here to see this space.
      </p>
      <AsyncBody result={result}>
        {() => (
          <>
            {candidates.length === 0 ? (
              <p class="text-[13px] text-faint">No eligible members to add.</p>
            ) : (
              <ul class="space-y-1">
                {candidates.map((u) => (
                  <li key={u.id}>
                    <label class="flex cursor-pointer items-center gap-2 rounded-md px-1.5 py-1 text-[13px] text-text hover:bg-bg">
                      <input
                        type="checkbox"
                        checked={current.has(u.id)}
                        onChange={(e) => toggle(u.id, (e.currentTarget as HTMLInputElement).checked)}
                      />
                      <span class="min-w-0 flex-1 truncate">{u.name}</span>
                      {u.role !== "member" && <Tag tone="accent">{u.role}</Tag>}
                    </label>
                  </li>
                ))}
              </ul>
            )}
            <div class="mt-3 flex items-center gap-2">
              <Button tone="primary" size="xs" disabled={!dirty || saving} onClick={save}>
                {saving ? "Saving…" : "Save"}
              </Button>
              {dirty && <span class="text-[12px] text-faint">Unsaved changes.</span>}
            </div>
          </>
        )}
      </AsyncBody>
    </div>
  );
}

function SpaceRow({ space }: { space: Space }) {
  const [expanded, setExpanded] = useState(false);
  const [confirming, setConfirming] = useState(false);
  const [busy, submit] = useSubmit();
  const isPrivate = space.visibility === "private";

  function flip(): void {
    const visibility = isPrivate ? "workspace" : "private";
    void submit(
      async () => {
        await saveOptimistically(spaces, space.id, { visibility }, () =>
          settingsApi.setSpaceVisibility(space.id, visibility)
        );
        if (visibility === "private") setExpanded(true);
      },
      (why) => toast(`Couldn't change ${space.name}'s visibility — ${why}`, "error")
    );
  }

  return (
    <div class="border-b border-line last:border-b-0">
      <div class="flex items-center gap-3 px-4 py-2.5">
        {isPrivate ? (
          <ExpandButton name={space.name} expanded={expanded} onToggle={() => setExpanded((v) => !v)} />
        ) : (
          <span class="w-[18px] shrink-0" />
        )}

        <span class="min-w-0 flex-1 truncate text-[13px] text-text">
          {space.name}
          {space.archived && (
            <span class="ml-2 align-middle">
              <Tag>archived</Tag>
            </span>
          )}
        </span>

        <span class="flex shrink-0 items-center gap-2">
          <span class="text-[12px] text-muted">{isPrivate ? "Private" : "Workspace"}</span>
          <Switch
            checked={isPrivate}
            busy={busy}
            label={`Make ${space.name} ${isPrivate ? "workspace-visible" : "private"}`}
            onChange={() => setConfirming(true)}
          />
        </span>
      </div>

      {confirming && (
        <div class="px-4 pb-2.5">
          <Confirm
            message={
              isPrivate
                ? `Make "${space.name}" visible to the whole workspace? Its membership list stops mattering — everyone will see it.`
                : `Make "${space.name}" private? Only owners, admins and its members will see it — everyone else loses access immediately.`
            }
            confirmLabel={isPrivate ? "Make workspace-visible" : "Make private"}
            tone={isPrivate ? "primary" : "danger"}
            onConfirm={flip}
            onClose={() => setConfirming(false)}
          />
        </div>
      )}

      {expanded && isPrivate && <MembersEditor space={space} />}
    </div>
  );
}

export function SpacesTab() {
  const rows = orderedSpaces(true);

  return (
    <Panel
      title="Spaces"
      description="Private is the default for new spaces. A private space (and everything under it) is visible only to owners, admins and the members listed here."
    >
      {rows.length === 0 && <Empty>No spaces yet.</Empty>}
      {rows.map((space) => (
        <SpaceRow key={space.id} space={space} />
      ))}
    </Panel>
  );
}
