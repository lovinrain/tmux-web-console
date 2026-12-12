import { useId } from "react";
import { CheckIcon, ChevronRightIcon, HistoryIcon } from "../icons";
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
}

export function RecentSessionPicker({
  sessions, activeSession, onSelect, className,
}: RecentSessionPickerProps & { className: string }) {
  const id = useId();
  return (
    <>
      <button type="button" className={className} popoverTarget={id}
        aria-label="Recent sessions" aria-haspopup="dialog" title="Recently accessed sessions"
        disabled={sessions.length === 0}>
        <HistoryIcon />
      </button>
      <div id={id} className="recent-session-picker" role="dialog" popover="auto"
        aria-labelledby={`${id}-title`}
        onToggle={(event) => {
          if (event.newState === "open") event.currentTarget.querySelector("button")?.focus();
        }}>
        <h2 id={`${id}-title`}>Recent sessions</h2>
        <ol>
          {sessions.map(({ name, title }) => (
            <li key={name}>
              <button type="button" popoverTarget={id} popoverTargetAction="hide"
                aria-current={name === activeSession ? "true" : undefined}
                onClick={() => onSelect(name)}>
                <span>
                  <strong title={title || name}>{title || name}</strong>
                  {title && title !== name && <small title={name}>{name}</small>}
                </span>
                {name === activeSession && <CheckIcon />}
              </button>
            </li>
          ))}
        </ol>
      </div>
    </>
  );
}
