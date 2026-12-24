import { useEffect, useImperativeHandle, useRef } from "preact/hooks";
import type { Ref } from "preact";
import { Editor } from "@tiptap/core";
import StarterKit from "@tiptap/starter-kit";
import Placeholder from "@tiptap/extension-placeholder";
import TaskList from "@tiptap/extension-task-list";
import TaskItem from "@tiptap/extension-task-item";
import { Table } from "@tiptap/extension-table";
import { TableRow } from "@tiptap/extension-table-row";
import { TableCell } from "@tiptap/extension-table-cell";
import { TableHeader } from "@tiptap/extension-table-header";
import { Image } from "@tiptap/extension-image";
import { Markdown } from "tiptap-markdown";
import { isSubmitChord } from "./autogrow.js";

export type TipTapEditorHandle = { save: () => void };

export function TipTapEditor({
  initialValue,
  onSave,
  onCancel,
  editorHandleRef,
}: {
  initialValue: string;
  onSave: (markdown: string) => void;
  onCancel: () => void;
  editorHandleRef: Ref<TipTapEditorHandle>;
}) {
  const containerRef = useRef<HTMLDivElement>(null);
  const editorRef = useRef<Editor | null>(null);
  const dirtyRef = useRef(false);
  // The editor is built once, so its handlers reach the latest callbacks here.
  const callbacks = useRef({ onSave, onCancel });
  callbacks.current = { onSave, onCancel };

  /** Save what was typed; an untouched description closes without a write. */
  const commit = () => {
    const storage = editorRef.current?.storage as { markdown?: { getMarkdown(): string } } | undefined;
    const markdown = dirtyRef.current ? storage?.markdown?.getMarkdown() : undefined;
    if (markdown === undefined) callbacks.current.onCancel();
    else callbacks.current.onSave(markdown);
  };

  useImperativeHandle(editorHandleRef, () => ({ save: commit }), []);

  useEffect(() => {
    const editor = new Editor({
      element: containerRef.current!,
      autofocus: "end",
      extensions: [
        StarterKit.configure({
          heading: {
            levels: [1, 2, 3, 4, 5, 6],
          },
        }),
        Table.configure({
          resizable: false,
        }),
        TableRow,
        TableHeader,
        TableCell,
        Image.configure({
          inline: true,
          allowBase64: false,
        }),
        TaskList,
        TaskItem.configure({
          nested: true,
        }),
        Placeholder.configure({
          placeholder: "Write it in markdown — headings, lists, code, links.",
        }),
        Markdown.configure({
          html: false,
          tightLists: true,
          bulletListMarker: "-",
          linkify: true,
          transformPastedText: true,
          transformCopiedText: true,
        }),
      ],
      content: initialValue,
      onUpdate: () => {
        dirtyRef.current = true;
      },
      editorProps: {
        attributes: {
          class: "tiptap focus:outline-none",
        },
        handleKeyDown: (_view, event) => {
          const submit = isSubmitChord(event);
          if (!submit && event.key !== "Escape") return false;
          event.preventDefault();
          event.stopPropagation();
          if (submit) commit();
          else callbacks.current.onCancel();
          return true;
        },
      },
      onBlur: commit,
    });

    editorRef.current = editor;

    return () => {
      editor.destroy();
      editorRef.current = null;
    };
  }, []);

  return (
    <div
      class="min-h-[180px] w-full rounded-xl border border-accent/40 bg-surface px-3.5 py-3 text-text ring-2 ring-accent/10 sm:px-4 sm:py-3.5"
      onMouseDown={(e) => {
        // Prevent clicking whitespace or padding around text from blurring and unmounting before focus
        if ((e.target as Element).closest(".tiptap")) return;
        e.preventDefault();
        if (editorRef.current?.isFocused === false) editorRef.current.commands.focus();
      }}
    >
      <div ref={containerRef} />
    </div>
  );
}
