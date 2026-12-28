import { useEffect, useLayoutEffect, useRef, useState, type ReactNode } from "react";
import { CheckIcon, CloseIcon, EditIcon, WindowCopyIcon } from "../icons";

type CopyField = "name" | "title";
type CopyResult = { field: CopyField; status: "done" | "manual" };

export function ConsoleSessionTitle({ name, title, onRename, navigation, directory, children }: {
  name: string;
  title: string | null;
  onRename?: () => void;
  navigation?: ReactNode;
  directory: ReactNode;
  children?: ReactNode;
}) {
  const displayTitle = title || name;
  const [copied, setCopied] = useState<CopyResult | null>(null);
  const copyRequestRef = useRef(0);
  const nameButtonRef = useRef<HTMLButtonElement>(null);
  const titleButtonRef = useRef<HTMLButtonElement>(null);
  const manualRef = useRef<HTMLInputElement>(null);

  // Invalidate old requests before the new title can receive a copy click.
  useLayoutEffect(() => {
    setCopied(null);
    return () => { copyRequestRef.current += 1; };
  }, [name, title]);

  useEffect(() => {
    if (copied?.status === "manual") {
      manualRef.current?.focus();
      manualRef.current?.select();
    }
    if (copied?.status !== "done") return;
    const timer = window.setTimeout(() => setCopied(null), 2000);
    return () => window.clearTimeout(timer);
  }, [copied]);

  const copy = async (field: CopyField, value: string) => {
    const request = ++copyRequestRef.current;
    let status: CopyResult["status"];
    try {
      const button = field === "title" ? titleButtonRef.current : nameButtonRef.current;
      const clipboard = button?.ownerDocument.defaultView?.navigator.clipboard;
      if (!clipboard?.writeText) throw new Error("Clipboard unavailable");
      await clipboard.writeText(value);
      status = "done";
    } catch { status = "manual"; }
    if (copyRequestRef.current === request) setCopied({ field, status });
  };
  const closeManualCopy = () => {
    setCopied(null);
    (copied?.field === "title" ? titleButtonRef : nameButtonRef).current?.focus();
  };

  const copyButton = (field: CopyField, value: string) => {
    const done = copied?.field === field && copied.status === "done";
    const label = `Copy session ${field}`;
    const confirmation = `Session ${field} copied`;
    return <>
      <button ref={field === "title" ? titleButtonRef : nameButtonRef} type="button"
        className="console-session-history-button console-session-copy-button"
        aria-label={label}
        title={done ? confirmation : label}
        data-copied={done ? "true" : undefined}
        onMouseDown={(event) => event.preventDefault()} onClick={() => void copy(field, value)}>
        {done ? <CheckIcon /> : <WindowCopyIcon />}
      </button>
      {done && <span className="session-sr-only" role="status">{confirmation}</span>}
    </>;
  };

  return <>
    <div className="console-title-line">
      {navigation}
      <h1 title={displayTitle} aria-label={onRename ? displayTitle : undefined}>
        {onRename ? (
          <button
            type="button"
            className="console-session-rename"
            aria-label={`${displayTitle}, edit session name and title`}
            aria-haspopup="dialog"
            title={`${displayTitle} · Edit tmux name and Muxdeck title`}
            onClick={onRename}
          >
            <span>{displayTitle}</span>
            <EditIcon />
          </button>
        ) : displayTitle}
      </h1>
      {title ? copyButton("title", title) : copyButton("name", name)}
      {children}
    </div>
    <div className="console-session-details">
      {title && <div className="console-session-name">
        <span title={name}>{name}</span>
        {copyButton("name", name)}
      </div>}
      {directory}
    </div>
    {copied?.status === "manual" && <div className="console-session-manual-copy">
      <span>Clipboard unavailable. Select and copy the session {copied.field}.</span>
      <div>
        <input ref={manualRef} value={copied.field === "title" ? title || "" : name}
          readOnly aria-label={`Session ${copied.field} to copy`}
          onFocus={(event) => event.currentTarget.select()}
          onKeyDown={(event) => {
            if (event.key === "Escape") {
              event.preventDefault(); event.stopPropagation(); closeManualCopy();
            }
          }} />
        <button type="button" className="console-session-history-button"
          aria-label={`Close manual ${copied.field} copy`} onClick={closeManualCopy}><CloseIcon /></button>
      </div>
    </div>}
  </>;
}
