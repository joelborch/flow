// The slide-over task detail. Fields read live from the
// store (so a delta from anyone else lands here); attachments are panel-local
// because the store doesn't carry them.
import { useEffect, useRef, useState } from "preact/hooks";
import type { Attachment, TaskDetail } from "@flow/shared";
import { addComment, comments as commentStore, deleteTask, fetchTaskDetail, type StoreTask } from "../store/index.js";
import { listById, spaceOfList, taskById } from "../shell/data.js";
import { formatDateTime } from "../shell/format.js";
import { panelFocus } from "../shell/nav.js";
import { uploadAttachment } from "../lib/api.js";
import { titleLink } from "../lib/title-link.js";
import { toast } from "../lib/toast.js";
import { Button, Dots, ExternalLink, Menu, MenuItem, X, useDialogFocus } from "../shell/ui.js";
import { edit, MenuAction, SnoozeBanner, TaskProperties, useDraft } from "./fields.js";
import { Description } from "./Description.js";
import { HandoffStrip } from "./HandoffStrip.js";
import { Subtasks } from "./Subtasks.js";
import { Comments, CommentComposer } from "./Comments.js";
import { Attachments } from "./Attachments.js";
import { useAutogrow } from "./autogrow.js";

/**
 * Actions on the task itself. Delete is permanent on the server (the task, its
 * subtasks, comments and attachments), so it takes a second, explicit click
 * and is the one change here with no Undo.
 */
function TaskMenu({ taskId, onDeleted }: { taskId: string; onDeleted: () => void }) {
  const [confirming, setConfirming] = useState(false);
  const copy = (text: string, done: string) => {
    void navigator.clipboard
      .writeText(text)
      .then(() => toast(done))
      .catch(() => toast("Couldn't copy — your browser blocked the clipboard", "error"));
  };
  return (
    <Menu
      label="Task actions"
      width="w-56"
      align="right"
      trigger={() => (
        <span class="flex rounded-lg p-2.5 text-faint transition-colors hover:bg-bg hover:text-text sm:p-1.5">
          <Dots />
        </span>
      )}
    >
      {(close) => (
        <div>
          <MenuAction close={close} run={() => copy(`${location.origin}/t/${taskId}`, "Link copied")}>
            Copy link
          </MenuAction>
          <MenuAction close={close} run={() => copy(taskId, "Task ID copied")}>
            Copy task ID
          </MenuAction>
          <div class="my-1 h-px bg-line" />
          {confirming ? (
            <MenuAction
              danger
              close={close}
              run={() => {
                setConfirming(false);
                onDeleted();
                void deleteTask(taskId).then(() => toast("Task deleted"));
              }}
            >
              Delete for good — no undo
            </MenuAction>
          ) : (
            <MenuItem danger onClick={() => setConfirming(true)}>
              Delete task…
            </MenuItem>
          )}
        </div>
      )}
    </Menu>
  );
}

function useAttachmentUpload(taskId: string) {
  const [attachments, setAttachments] = useState<Attachment[]>([]);
  const [uploading, setUploading] = useState<string[]>([]);
  const [uploadError, setUploadError] = useState<string | null>(null);

  const upload = async (files: File[]) => {
    if (files.length === 0) return;
    setUploadError(null);
    setUploading((prev) => [...prev, ...files.map((f) => f.name)]);
    for (const file of files) {
      try {
        const created = await uploadAttachment(taskId, file);
        setAttachments((prev) => (prev.some((a) => a.id === created.id) ? prev : [...prev, created]));
      } catch (e) {
        setUploadError(`${file.name}: ${(e as Error).message}`);
      }
      // One entry only: two files can share a name.
      setUploading((prev) => prev.filter((_, i) => i !== prev.indexOf(file.name)));
    }
  };

  return { attachments, setAttachments, uploading, uploadError, upload };
}

function TaskTitleEditor({ task }: { task: StoreTask }) {
  const ref = useRef<HTMLTextAreaElement>(null);
  const draft = useDraft(task.title, (title) => {
    if (title !== "") edit(task, { title });
  });
  useAutogrow(ref, draft.value, 32);

  return (
    <>
      <textarea
        ref={ref}
        rows={1}
        {...draft}
        aria-label="Task title"
        class="-mx-2 block w-[calc(100%+1rem)] resize-none overflow-hidden rounded-lg bg-transparent px-2 py-0.5 text-[19px] font-semibold leading-[1.3] tracking-[-0.018em] text-text transition-colors hover:bg-raised focus:bg-surface focus:outline-none focus:ring-2 focus:ring-accent/25 sm:text-[22px] sm:leading-[1.28] sm:tracking-[-0.021em]"
      />
      <TitleLinkRow title={task.title} />
    </>
  );
}

function TaskPanelEmptyBody({ loading, onRetry }: { loading: boolean; onRetry: () => void }) {
  return (
    <div class="px-4 py-8 sm:px-6">
      {loading ? (
        <div class="space-y-3">
          <div class="h-6 w-2/3 animate-pulse rounded bg-bg" />
          <div class="h-3 w-1/3 animate-pulse rounded bg-bg" />
          <div class="h-24 w-full animate-pulse rounded bg-bg" />
        </div>
      ) : (
        <>
          <p class="text-[14px] text-text">That task could not be loaded.</p>
          <div class="mt-3">
            <Button onClick={onRetry}>Try again</Button>
          </div>
        </>
      )}
    </div>
  );
}

/** Mounted fresh for each task (the shell keys it by id), so nothing here resets on a change of `taskId`. */
export function TaskPanel({ taskId, onClose }: { taskId: string; onClose: () => void }) {
  const [detail, setDetail] = useState<TaskDetail | null>(null);
  const [loading, setLoading] = useState(true);
  const { attachments, setAttachments, uploading, uploadError, upload } = useAttachmentUpload(taskId);
  const [dragging, setDragging] = useState(false);
  const dragDepth = useRef(0);
  const panelRef = useRef<HTMLDivElement>(null);
  useDialogFocus(panelRef);

  // --- load ---------------------------------------------------------------
  const load = async () => {
    setLoading(true);
    // fetchTaskDetail merges subtasks and comments into the store, so those
    // two stay live from here on; attachments are ours to hold.
    const loaded = await fetchTaskDetail(taskId);
    setDetail(loaded);
    setAttachments(loaded?.attachments ?? []);
    setLoading(false);
  };

  useEffect(() => {
    void load();
  }, []);

  // Escape closes. Menus and inline editors stop the key in the capture phase
  // first, so this only fires when nothing smaller is open.
  useEffect(() => {
    const onKey = (e: KeyboardEvent) => {
      if (e.key === "Escape") {
        e.preventDefault();
        onClose();
      }
    };
    document.addEventListener("keydown", onKey);
    return () => document.removeEventListener("keydown", onKey);
  }, [onClose]);

  // Freeze the page behind the panel.
  useEffect(() => {
    const prev = document.body.style.overflow;
    document.body.style.overflow = "hidden";
    return () => {
      document.body.style.overflow = prev;
    };
  }, []);

  // --- task source --------------------------------------------------------
  // Prefer the store's copy: it reflects optimistic edits and live deltas.
  const task = taskById(taskId) ?? detail?.task ?? null;
  const list = listById(task?.listId);
  const space = spaceOfList(task?.listId);
  const thread = commentStore.value.get(taskId) ?? detail?.comments ?? [];
  const focusRequest = panelFocus.value;
  const composerFocusNonce =
    focusRequest?.taskId === taskId && focusRequest.target === "comment" ? focusRequest.nonce : undefined;

  return (
    <div class="fixed inset-0 z-50 h-[100dvh]">
      <div
        class="absolute inset-0 bg-black/25 animate-[flow-fade-in_140ms_ease-out]"
        onClick={onClose}
        aria-hidden="true"
      />

      <div
        ref={panelRef}
        tabIndex={-1}
        role="dialog"
        aria-modal="true"
        data-quick-add-compatible
        aria-label={task ? task.title : "Task"}
        class="absolute right-0 top-0 flex h-full w-full max-w-[640px] flex-col border-l border-line bg-surface shadow-[-8px_0_40px_rgba(15,15,20,0.10)] animate-[flow-slide-in_170ms_cubic-bezier(0.32,0.72,0,1)]"
        onDragEnter={(e) => {
          e.preventDefault();
          dragDepth.current++;
          if (e.dataTransfer?.types.includes("Files")) setDragging(true);
        }}
        onDragOver={(e) => e.preventDefault()}
        onDragLeave={() => {
          dragDepth.current = Math.max(0, dragDepth.current - 1);
          if (dragDepth.current === 0) setDragging(false);
        }}
        onDrop={(e) => {
          e.preventDefault();
          dragDepth.current = 0;
          setDragging(false);
          void upload(Array.from(e.dataTransfer?.files ?? []));
        }}
      >
        {/* header */}
        <header class="flex h-[52px] shrink-0 items-center gap-2 border-b border-line px-3 sm:px-5">
          <div class="flex min-w-0 flex-1 items-center gap-1.5 text-[13px] text-muted">
            {space && <span class="truncate">{space.name}</span>}
            {space && list && <span class="text-faint">/</span>}
            {list && <span class="truncate text-text">{list.name}</span>}
          </div>
          {task ? <TaskMenu taskId={taskId} onDeleted={onClose} /> : null}
          <button
            type="button"
            onClick={onClose}
            aria-label="Close task"
            class="-mr-1 rounded-lg p-2.5 text-faint transition-colors hover:bg-bg hover:text-text sm:-mr-1.5 sm:p-1.5"
          >
            <X />
          </button>
        </header>

        {/* body */}
        <div class="scroll-y min-h-0 flex-1 overflow-y-auto">
          {!task ? (
            <TaskPanelEmptyBody loading={loading} onRetry={() => void load()} />
          ) : (
            <>
              <div class="px-4 pb-5 pt-4 sm:px-6 sm:pt-5">
                <TaskTitleEditor task={task} />
                <HandoffStrip task={task} />
                <SnoozeBanner task={task} />
                <TaskProperties task={task} />
              </div>

              <div class="space-y-6 border-t border-line px-4 py-5 sm:space-y-7 sm:px-6 sm:py-6">
                <Description task={task} />
                <Subtasks taskId={taskId} fallback={detail?.subtasks ?? []} />
                <Attachments
                  attachments={attachments}
                  uploading={uploading}
                  error={uploadError}
                  onPick={upload}
                />
              </div>

              <div class="border-t border-line px-4 py-5 sm:px-6 sm:py-6">
                <Comments comments={thread} />
                <p class="mt-6 text-[12px] text-faint">
                  Created {formatDateTime(task.createdAt)} · updated {formatDateTime(task.updatedAt)}
                </p>
              </div>
            </>
          )}
        </div>

        {task && <CommentComposer onSend={(body) => addComment(taskId, body)} focusNonce={composerFocusNonce} />}

        {dragging && (
          <div class="pointer-events-none absolute inset-3 z-10 flex items-center justify-center rounded-xl border-2 border-dashed border-accent/60 bg-accent/[0.06]">
            <span class="rounded-lg bg-surface px-3 py-1.5 text-[13px] font-medium text-accent shadow-sm">
              Drop to attach
            </span>
          </div>
        )}
      </div>
    </div>
  );
}

/** A title that is (or contains) a link gets a real, focusable way to open it. */
function TitleLinkRow({ title }: { title: string }) {
  const url = titleLink(title);
  if (!url) return null;
  return (
    <a
      href={url}
      target="_blank"
      rel="noopener noreferrer"
      class="mt-1 inline-flex max-w-full items-center gap-1.5 rounded text-[13px] text-muted transition-colors hover:text-accent"
    >
      <ExternalLink class="h-3.5 w-3.5" />
      <span class="truncate">Open {new URL(url).host}</span>
    </a>
  );
}
