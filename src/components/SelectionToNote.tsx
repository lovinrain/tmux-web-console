import { useEffect, useState } from "react";
import { createPortal } from "react-dom";
import { CheckIcon, PlusIcon } from "../icons";
import "./NoteCaptures.css";
import "./SelectionToNote.css";

export type SelectionNoteScope = "common" | "workspace" | "session";
export type SelectionNoteStatus = "adding" | "added";

const NOTICE_TIME_MS = 9000;
const PREVIEW_LINES = 12;

function preview(text: string): string {
  const lines = text.split("\n");
  const shown = lines.slice(0, PREVIEW_LINES).map((line) => line.length > 120 ? `${line.slice(0, 119)}…` : line);
  return (lines.length > PREVIEW_LINES ? [...shown, "…"] : shown).join("\n");
}

/** Sends the terminal's selection into the note card that it covers. */
export function AddSelectionButton({ scope, noteName, text, status, onAdd }: {
  scope: SelectionNoteScope;
  noteName: string;
  text: string;
  status?: SelectionNoteStatus;
  onAdd: () => void;
}) {
  const label = status === "added"
    ? `Selection added to ${noteName}`
    : `Add selection to ${noteName}`;
  return (
    <button
      type="button"
      className={["selection-note-button", scope, status ?? ""].filter(Boolean).join(" ")}
      aria-label={label}
      aria-disabled={status !== undefined}
      aria-busy={status === "adding"}
      title={`${label}\n\n${preview(text)}`}
      // The terminal keeps its focus and its selection.
      onMouseDown={(event) => event.preventDefault()}
      onClick={() => {
        if (!status) onAdd();
      }}
    >
      {status === "added" ? <CheckIcon /> : <PlusIcon />}
    </button>
  );
}

export interface SelectionNotice {
  noteName: string;
  /** Named when the note has several pages. */
  pageName?: string;
  error?: string;
}

/** Says where the selection went and offers to open the note or take it back. */
export function SelectionNoteToast({ notice, onOpen, onUndo, onDismiss }: {
  notice: SelectionNotice;
  onOpen?: () => void;
  onUndo?: () => void;
  onDismiss: () => void;
}) {
  const [held, setHeld] = useState(false);
  useEffect(() => {
    if (held) return;
    const timer = window.setTimeout(onDismiss, NOTICE_TIME_MS);
    return () => window.clearTimeout(timer);
  }, [held, notice, onDismiss]);

  return createPortal(
    <aside
      className="note-capture-toast selection-note-toast"
      role={notice.error ? "alert" : "status"}
      onMouseDown={(event) => event.preventDefault()}
      onMouseEnter={() => setHeld(true)}
      onMouseLeave={() => setHeld(false)}
      onFocus={() => setHeld(true)}
      onBlur={() => setHeld(false)}
    >
      <span className={notice.error ? "note-capture-error" : undefined}>
        {notice.error ?? `Added to ${notice.noteName}${notice.pageName ? ` · ${notice.pageName}` : ""}`}
      </span>
      {onOpen && <button type="button" onClick={onOpen}>Open note</button>}
      {onUndo && <button type="button" onClick={onUndo}>Undo</button>}
      <button type="button" aria-label="Dismiss note message" onClick={onDismiss}>×</button>
    </aside>,
    document.body,
  );
}
