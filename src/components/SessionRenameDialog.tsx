import { useEffect, useId, useRef, useState, type FormEvent } from "react";
import { acquireBodyScrollLock } from "../bodyScrollLock";
import { CloseIcon } from "../icons";
import { displayTitleError, sessionRenameError } from "../sessionRenameValidation";

interface SessionRenameDialogProps {
  sessionName: string;
  customTitle?: string | null;
  onClose: () => void;
  onRename: (name: string) => Promise<void>;
  onSaveTitle?: (title: string) => Promise<void>;
}

export function SessionRenameDialog({
  sessionName,
  customTitle,
  onClose,
  onRename,
  onSaveTitle,
}: SessionRenameDialogProps) {
  const id = useId();
  const dialogRef = useRef<HTMLFormElement>(null);
  const inputRef = useRef<HTMLInputElement>(null);
  const titleInputRef = useRef<HTMLInputElement>(null);
  const restoreFocusRef = useRef<HTMLElement | null>(
    document.activeElement instanceof HTMLElement ? document.activeElement : null,
  );
  const savingRef = useRef(false);
  const [draft, setDraft] = useState(sessionName);
  const [titleDraft, setTitleDraft] = useState(customTitle ?? "");
  const [savedTitle, setSavedTitle] = useState(customTitle ?? "");
  const [saving, setSaving] = useState(false);
  const [error, setError] = useState<{ field: "name" | "title"; message: string } | null>(null);
  const nameChanged = draft !== sessionName;
  const title = titleDraft.trim();
  const titleChanged = Boolean(onSaveTitle) && title !== savedTitle;
  const nameError = nameChanged ? sessionRenameError(draft) : null;
  const titleError = titleChanged ? displayTitleError(title) : null;
  const canSave = (nameChanged || titleChanged) && !nameError && !titleError && !saving;

  useEffect(() => {
    const releaseBodyScroll = acquireBodyScrollLock();
    const containFocus = (event: FocusEvent) => {
      const dialog = dialogRef.current;
      if (!dialog || !(event.target instanceof Node) || dialog.contains(event.target)) return;
      if (inputRef.current && !inputRef.current.disabled) inputRef.current.focus();
      else dialog.focus();
    };
    document.addEventListener("focusin", containFocus);
    inputRef.current?.focus();

    return () => {
      document.removeEventListener("focusin", containFocus);
      releaseBodyScroll();
      if (restoreFocusRef.current?.isConnected) restoreFocusRef.current.focus();
    };
  }, []);

  useEffect(() => {
    const handleKeyDown = (event: KeyboardEvent) => {
      if (event.key === "Escape") {
        event.preventDefault();
        event.stopPropagation();
        if (!saving) onClose();
        return;
      }
      if (event.key !== "Tab" || !dialogRef.current) return;

      const focusable = Array.from(dialogRef.current.querySelectorAll<HTMLElement>(
        "button:not([disabled]), input:not([disabled]), [href], "
          + "[tabindex]:not([tabindex='-1'])",
      )).filter((element) => !element.hasAttribute("hidden"));
      if (focusable.length === 0) {
        event.preventDefault();
        dialogRef.current.focus();
        return;
      }

      const first = focusable[0];
      const last = focusable[focusable.length - 1];
      if (!dialogRef.current.contains(document.activeElement)) {
        event.preventDefault();
        (event.shiftKey ? last : first).focus();
      } else if (event.shiftKey && document.activeElement === first) {
        event.preventDefault();
        last.focus();
      } else if (!event.shiftKey && document.activeElement === last) {
        event.preventDefault();
        first.focus();
      }
    };

    window.addEventListener("keydown", handleKeyDown, true);
    return () => window.removeEventListener("keydown", handleKeyDown, true);
  }, [onClose, saving]);

  useEffect(() => {
    if (saving) dialogRef.current?.focus();
    else if (error) (error.field === "name" ? inputRef : titleInputRef).current?.focus();
  }, [error, saving]);

  const submit = async (event: FormEvent) => {
    event.preventDefault();
    if (!canSave || savingRef.current) return;
    savingRef.current = true;
    setSaving(true);
    setError(null);
    let field: "name" | "title" = "title";
    let titleSaved = false;
    try {
      if (titleChanged && onSaveTitle) {
        // The native rename migrates title metadata to the new name.
        await onSaveTitle(title);
        setSavedTitle(title);
        titleSaved = true;
      }
      field = "name";
      if (nameChanged) await onRename(draft);
      else onClose();
    } catch (cause) {
      const message = cause instanceof Error ? cause.message : field === "name"
        ? "Unable to rename the tmux session"
        : "Unable to save the Muxdeck title";
      setError({ field, message: titleSaved ? `Muxdeck title saved. ${message}` : message });
    } finally {
      savingRef.current = false;
      setSaving(false);
    }
  };

  return (
    <div className="title-backdrop" role="presentation" onMouseDown={() => !saving && onClose()}>
      <form
        ref={dialogRef}
        className="title-sheet"
        role="dialog"
        aria-modal="true"
        aria-labelledby={`${id}-heading`}
        aria-busy={saving}
        tabIndex={-1}
        onSubmit={(event) => void submit(event)}
        onKeyDown={(event) => event.stopPropagation()}
        onKeyUp={(event) => event.stopPropagation()}
        onMouseDown={(event) => event.stopPropagation()}
      >
        <header>
          <h2 id={`${id}-heading`}>Rename tmux session</h2>
          <button
            type="button"
            className="icon-button"
            onClick={onClose}
            disabled={saving}
            aria-label="Close tmux rename"
          >
            <CloseIcon />
          </button>
        </header>
        <div className="title-form-body session-rename-fields">
          <label htmlFor={`${id}-name`}>Native tmux name</label>
          <input
            ref={inputRef}
            id={`${id}-name`}
            autoFocus
            maxLength={256}
            value={draft}
            disabled={saving}
            onChange={(event) => {
              setDraft(event.target.value);
              setError(null);
            }}
            aria-describedby={`${id}-name-hint`}
            aria-invalid={Boolean(nameError || error?.field === "name")}
          />
          <p id={`${id}-name-hint`}>
            Renaming updates workspace tabs and the session URL. Spaces at the start or end are kept.
          </p>
          {nameError && <p className="title-error" role="alert">{nameError}</p>}
          {onSaveTitle && <>
            <label htmlFor={`${id}-title`}>Muxdeck title</label>
            <input
              ref={titleInputRef}
              id={`${id}-title`}
              maxLength={80}
              value={titleDraft}
              disabled={saving}
              onChange={(event) => {
                setTitleDraft(event.target.value);
                setError(null);
              }}
              aria-describedby={`${id}-title-hint`}
              aria-invalid={Boolean(titleError || error?.field === "title")}
            />
            <p id={`${id}-title-hint`}>Optional display title. Clear the field to remove it.</p>
            {titleError && <p className="title-error" role="alert">{titleError}</p>}
          </>}
          {error && <p className="title-error" role="alert">{error.message}</p>}
        </div>
        <div className="title-actions">
          <button type="button" className="secondary-button" onClick={onClose} disabled={saving}>
            Cancel
          </button>
          <button type="submit" className="primary-button" disabled={!canSave}>
            {titleChanged ? (saving ? "Saving..." : "Save changes") : (saving ? "Renaming..." : "Rename session")}
          </button>
        </div>
      </form>
    </div>
  );
}
