import type { AgentScrollMode } from "../agentScrollPreferences";
import { ContractIcon, KeyboardIcon } from "../icons";
import { ScrollButton } from "./ScrollButton";
import { ScrollControlIcon } from "./ScrollControlIcon";
import "./MobileTerminalFocus.css";

const SCROLL_CONTROLS = [
  { step: "page", direction: "up", label: "Page Up" },
  { step: "page", direction: "down", label: "Page Down" },
  { step: "line", direction: "up", label: "Line Up" },
  { step: "line", direction: "down", label: "Line Down" },
] as const;

interface MobileTerminalFocusControlsProps {
  terminalControlId: string;
  shortcutsControlId: string;
  shortcutsOpen: boolean;
  scrollMode: AgentScrollMode;
  scrollEnabled: boolean;
  scrollLinePending: boolean;
  scrollRepeatContext: string;
  onScrollPage: (direction: "up" | "down") => boolean;
  onScrollLine: (direction: "up" | "down") => Promise<boolean>;
  onToggleShortcuts: () => void;
  onInput: () => void;
  onExit: () => void;
}

export function MobileTerminalFocusControls({
  terminalControlId,
  shortcutsControlId,
  shortcutsOpen,
  scrollMode,
  scrollEnabled,
  scrollLinePending,
  scrollRepeatContext,
  onScrollPage,
  onScrollLine,
  onToggleShortcuts,
  onInput,
  onExit,
}: MobileTerminalFocusControlsProps) {
  return (
    <div className="mobile-terminal-focus-actions" role="group" aria-label="Mobile terminal focus controls">
      <div className="mobile-terminal-focus-modes">
        <button type="button" aria-label="Open staged input" onClick={onInput}>
          <KeyboardIcon /><span>Input</span>
        </button>
        <button type="button"
          aria-label={shortcutsOpen ? "Hide mobile terminal buttons" : "Show mobile terminal buttons"}
          aria-controls={shortcutsControlId}
          aria-expanded={shortcutsOpen}
          onMouseDown={(event) => event.preventDefault()}
          onClick={onToggleShortcuts}
        >
          <KeyboardIcon /><span>Buttons</span>
        </button>
        <button type="button" aria-label="Exit mobile terminal focus"
          aria-controls={terminalControlId}
          onMouseDown={(event) => event.preventDefault()}
          onClick={onExit}
        >
          <ContractIcon /><span>Exit</span>
        </button>
      </div>
      <div className="mobile-terminal-focus-scroll" role="group" aria-label="Terminal scroll controls">
        {SCROLL_CONTROLS.map(({ step, direction, label }) => (
          <ScrollButton
            key={label}
            aria-label={label}
            aria-controls={terminalControlId}
            title={step === "line" && scrollMode === "application"
              ? `Scroll ${direction} by one application wheel step`
              : label}
            repeat={step === "line" ? "continuous" : true}
            repeatContext={scrollRepeatContext}
            disabled={!scrollEnabled}
            busy={step === "line" && scrollLinePending}
            onActivate={() => step === "page" ? onScrollPage(direction) : onScrollLine(direction)}
          >
            <ScrollControlIcon mode={scrollMode} step={step} direction={direction} />
          </ScrollButton>
        ))}
      </div>
    </div>
  );
}
