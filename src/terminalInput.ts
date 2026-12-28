export type TerminalSubmissionTerminator = "none" | "enter" | "tab";

// tmux re-encodes these xterm key sequences for the foreground application.
export const END_SEQUENCE = "\x1b[F";
export const CTRL_END_SEQUENCE = "\x1b[1;5F";
export const CLEAR_TERMINAL_INPUT_SEQUENCE = "\x01\x0b";
