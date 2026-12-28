import { useEffect, useId, useLayoutEffect, useRef, useState } from "react";
import { CheckIcon, ChevronRightIcon, HistoryIcon, MoveIcon, TrashIcon } from "../icons";
import "./SessionHistoryControls.css";

export function SessionHistoryButton({
  direction,
  target,
  onNavigate,
  className,
  ariaLabel,
}: {
  direction: "back" | "forward";
  target?: string | null;
  onNavigate?: (direction: "back" | "forward") => void;
  className: string;
  ariaLabel?: string;
}) {
  const back = direction === "back";
  return (
    <button
      type="button"
      className={className}
      data-direction={direction}
      aria-label={ariaLabel ?? (back ? "Back to previous session" : "Forward to next session")}
      title={target
        ? `${back ? "Back" : "Forward"} to ${target}`
        : back ? "No previous session" : "No next session"}
      disabled={!target || !onNavigate}
      onMouseDown={(event) => event.preventDefault()}
      onClick={() => onNavigate?.(direction)}
    >
      <ChevronRightIcon />
    </button>
  );
}

export function SessionHistoryControls({
  back,
  forward,
  onNavigate,
}: {
  back?: string | null;
  forward?: string | null;
  onNavigate?: (direction: "back" | "forward") => void;
}) {
  return (
    <div className="session-picker-history-controls" role="group" aria-label="Session visit history">
      <SessionHistoryButton direction="back" target={back} onNavigate={onNavigate}
        className="icon-button session-picker-history-button" ariaLabel="Back" />
      <SessionHistoryButton direction="forward" target={forward} onNavigate={onNavigate}
        className="icon-button session-picker-history-button" ariaLabel="Forward" />
    </div>
  );
}

export interface RecentSessionPickerProps {
  sessions: readonly { name: string; title?: string | null }[];
  activeSession: string;
  onSelect: (name: string) => void;
  onReorder: (name: string, targetName: string) => void;
  onRemove: (name: string) => void;
}

interface RecentSessionDrag {
  pointerId: number;
  startY: number;
  x: number;
  y: number;
}

export function RecentSessionPicker({
  sessions, activeSession, onSelect, onReorder, onRemove, className,
}: RecentSessionPickerProps & { className: string }) {
  const id = useId();
  const popover = useRef<HTMLDivElement>(null);
  const list = useRef<HTMLOListElement>(null);
  const pointer = useRef<RecentSessionDrag | null>(null);
  const [draggingName, setDraggingName] = useState<string | null>(null);
  const [dropTarget, setDropTarget] = useState<string | null>(null);
  const [announcement, setAnnouncement] = useState("");
  const focusAfterEdit = useRef<{ name?: string; control: "select" | "reorder" } | null>(null);

  const rowAt = (x: number, y: number) => {
    const row = list.current?.ownerDocument.elementFromPoint(x, y)?.closest<HTMLElement>("li[data-session-name]");
    return row && row.parentElement === list.current ? row.dataset.sessionName ?? null : null;
  };
  const clearDrag = () => {
    pointer.current = null;
    setDraggingName(null);
    setDropTarget(null);
  };

  useEffect(() => {
    if (!draggingName) return;
    let frame: number;
    const trackDrag = () => {
      const current = pointer.current;
      const panel = popover.current;
      if (!current || !panel) return;
      const { x, y } = current;
      const bounds = panel.getBoundingClientRect();
      if (x >= bounds.left && x <= bounds.right && y >= bounds.top && y <= bounds.bottom) {
        if (y < bounds.top + 24) panel.scrollTop -= 8;
        if (y > bounds.bottom - 24) panel.scrollTop += 8;
      }
      setDropTarget(rowAt(x, y));
      frame = window.requestAnimationFrame(trackDrag);
    };
    frame = window.requestAnimationFrame(trackDrag);
    return () => window.cancelAnimationFrame(frame);
  }, [draggingName]);

  useLayoutEffect(() => {
    const intent = focusAfterEdit.current;
    if (!intent) return;
    focusAfterEdit.current = null;
    const index = sessions.findIndex(({ name }) => name === intent.name);
    const control = list.current?.children[index]?.querySelector<HTMLButtonElement>(`.recent-session-${intent.control}`);
    (control ?? popover.current)?.focus();
  }, [sessions]);

  const moveSession = (name: string, targetName: string) => {
    const targetIndex = sessions.findIndex((entry) => entry.name === targetName);
    const session = sessions.find((entry) => entry.name === name);
    if (!session || targetIndex < 0 || name === targetName) return;
    focusAfterEdit.current = { name, control: "reorder" };
    onReorder(name, targetName);
    setAnnouncement(`${session.title || name} moved to position ${targetIndex + 1} of ${sessions.length}.`);
  };

  const draggingIndex = sessions.findIndex(({ name }) => name === draggingName);
  return (
    <>
      <button type="button" className={className} popoverTarget={id}
        aria-label="Recent sessions" aria-haspopup="dialog" title="Recently accessed sessions">
        <HistoryIcon />
      </button>
      <div ref={popover} id={id} className="recent-session-picker" role="dialog" popover="auto"
        aria-labelledby={`${id}-title`} tabIndex={-1}
        onToggle={(event) => {
          if (event.newState === "open") {
            const panel = event.currentTarget;
            (panel.querySelector<HTMLElement>('[aria-current="true"]')
              ?? panel.querySelector<HTMLElement>(".recent-session-select") ?? panel).focus();
          } else {
            clearDrag();
            setAnnouncement("");
          }
        }}>
        <h2 id={`${id}-title`}>Recent sessions</h2>
        {sessions.length === 0 && <p className="recent-session-empty">No recent sessions</p>}
        <ol ref={list}>
          {sessions.map(({ name, title }, index) => (
            <li key={name} data-session-name={name} data-dragging={name === draggingName || undefined}
              data-drop={draggingIndex >= 0 && name !== draggingName && name === dropTarget
                ? (index < draggingIndex ? "before" : "after") : undefined}>
              <button type="button" className="recent-session-select" popoverTarget={id} popoverTargetAction="hide"
                aria-current={name === activeSession ? "true" : undefined}
                onClick={() => onSelect(name)}>
                <span>
                  <strong title={title || name}>{title || name}</strong>
                  {title && title !== name && <small title={name}>{name}</small>}
                </span>
                {name === activeSession && <CheckIcon />}
              </button>
              <button type="button" className="recent-session-reorder" disabled={sessions.length < 2}
                aria-label={`Reorder ${name}`} aria-keyshortcuts="ArrowUp ArrowDown"
                title="Drag to reorder or use the up and down arrow keys"
                onPointerDown={(event) => {
                  if (event.button !== 0 || pointer.current) return;
                  event.currentTarget.setPointerCapture(event.pointerId);
                  pointer.current = { pointerId: event.pointerId, startY: event.clientY, x: event.clientX, y: event.clientY };
                }}
                onPointerMove={(event) => {
                  const current = pointer.current;
                  if (current?.pointerId !== event.pointerId) return;
                  current.x = event.clientX;
                  current.y = event.clientY;
                  if (Math.abs(current.y - current.startY) >= 4) setDraggingName(name);
                }}
                onPointerUp={(event) => {
                  const current = pointer.current;
                  if (current?.pointerId !== event.pointerId) return;
                  const target = Math.abs(event.clientY - current.startY) >= 4 ? rowAt(event.clientX, event.clientY) : null;
                  clearDrag();
                  if (target) moveSession(name, target);
                }}
                onLostPointerCapture={clearDrag}
                onKeyDown={(event) => {
                  if (event.key === "Escape" && pointer.current) {
                    event.preventDefault();
                    clearDrag();
                  }
                  if (event.key !== "ArrowUp" && event.key !== "ArrowDown") return;
                  event.preventDefault();
                  const target = sessions[index + (event.key === "ArrowUp" ? -1 : 1)];
                  if (target) moveSession(name, target.name);
                }}>
                <MoveIcon />
              </button>
              <button type="button" className="recent-session-remove"
                aria-label={`Remove ${name} from recent sessions`} title="Remove from recent sessions"
                onClick={() => {
                  const neighbor = sessions[index + 1] ?? sessions[index - 1];
                  focusAfterEdit.current = { name: neighbor?.name, control: "select" };
                  onRemove(name);
                  setAnnouncement(`${title || name} removed from recent sessions.`);
                }}>
                <TrashIcon />
              </button>
            </li>
          ))}
        </ol>
        <p className="session-sr-only" role="status">{announcement}</p>
      </div>
    </>
  );
}
