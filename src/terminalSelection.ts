import { useSyncExternalStore } from "react";

/** Text selected in a terminal, cleaned for a note. Every new selection is a new object. */
export interface TerminalSelection {
  readonly text: string;
  /** Session that the text came from. A utility shell has none with a note of its own. */
  readonly session?: string;
}

const selections = new Map<object, TerminalSelection>();
const listeners = new Set<() => void>();
let latest: TerminalSelection | null = null;

/** Records what is selected in one terminal, or "" when nothing is. */
export function publishTerminalSelection(terminal: object, text: string, session?: string) {
  if ((selections.get(terminal)?.text ?? "") === text) return;
  selections.delete(terminal);
  if (text) selections.set(terminal, { text, session });
  latest = [...selections.values()].at(-1) ?? null;
  listeners.forEach((listener) => listener());
}

function subscribe(listener: () => void) {
  listeners.add(listener);
  return () => {
    listeners.delete(listener);
  };
}

/** The newest selection in any terminal on the page. */
export function useTerminalSelection(): TerminalSelection | null {
  return useSyncExternalStore(subscribe, () => latest);
}
