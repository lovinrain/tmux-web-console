/**
 * Typing into a terminal that shows tmux history.
 *
 * tmux takes letters typed there as copy-mode commands, so a message never
 * reaches the program, or only the part after its first "q" does. Such text
 * goes to the staged draft instead, and the view stays where it is.
 */

const BRACKETED_PASTE = /^\x1b\[200~([\s\S]*)\x1b\[201~$/;

/** The text in one piece of terminal input, or null if it is a key press. */
export function typedText(data: string): string | null {
  const pasted = BRACKETED_PASTE.exec(data)?.[1];
  if (pasted !== undefined) {
    return pasted.replace(/\r\n?/g, "\n").replace(/[\x00-\x08\x0b-\x1f\x7f]/g, "");
  }
  const text = data.replace(/\r\n?/g, "\n");
  return /[\x00-\x08\x0b-\x1f\x7f]/.test(text) || !/[^\n\t]/.test(text) ? null : text;
}

/**
 * Whether a key starts using tmux by hand, such as its prefix, a search or
 * Escape. Longer escape sequences are scrolling keys and terminal replies.
 */
export function isTmuxControlKey(data: string): boolean {
  return /^(?:[\x00-\x08\x0b\x0c\x0e-\x1a\x1c-\x1f]|\x1b[\s\S]?)$/.test(data);
}

/** What a text box would hold after this input, and the keys it has no use for. */
export function draftFromInput(input: readonly string[]): { text: string; keys: string[] } {
  let text = "";
  const keys: string[] = [];
  for (const data of input) {
    const typed = typedText(data);
    if (typed !== null) text += typed;
    else if (data === "\r") text += "\n";
    else if (data === "\x7f") text = Array.from(text).slice(0, -1).join("");
    else keys.push(data);
  }
  return { text, keys };
}

interface HistoryTypingOptions {
  /** Ask the server. `inHistory` is undefined if it could not tell. */
  request: (action: "settle" | "exit", done: (inHistory: boolean | undefined) => void) => void;
  /**
   * Add text to the staged draft, and move the keyboard focus there before
   * returning. `continuing` means earlier text of this visit is already there.
   * Returns false if the draft cannot take it.
   */
  stage: (text: string, continuing: boolean) => boolean;
  /** Send input to the terminal as usual. */
  send: (data: string) => void;
}

export class HistoryTyping {
  private inHistory = false;
  private staged = false;
  private held: string[] | null = null;

  constructor(private readonly options: HistoryTypingOptions) {}

  /** The last known state. It may be out of date, so text is still checked. */
  get mayBeInHistory(): boolean {
    return this.inHistory;
  }

  setInHistory(inHistory: boolean): void {
    this.inHistory = inHistory;
    if (!inHistory) this.staged = false;
  }

  /** Take input that tmux would swallow. Returns false for input to send as usual. */
  take(data: string): boolean {
    if (this.held) {
      this.held.push(data);
      return true;
    }
    if (!this.inHistory) return false;
    const text = typedText(data);
    // A space on its own still pages down, unless it continues staged text.
    if (text !== null && (this.staged || text.trim())) {
      this.held = [data];
      this.options.request("settle", (inHistory) => this.settle(inHistory));
      return true;
    }
    if (isTmuxControlKey(data)) this.setInHistory(false);
    return false;
  }

  private settle(inHistory: boolean | undefined): void {
    if (inHistory === false) {
      this.release();
      return;
    }
    const { text, keys } = draftFromInput(this.held ?? []);
    if (text && !this.options.stage(text, this.staged)) {
      // Nothing can hold the text, so return to the live terminal and type it.
      this.options.request("exit", () => this.release());
      return;
    }
    this.held = null;
    this.staged = true;
    for (const key of keys) if (!this.take(key)) this.options.send(key);
  }

  private release(): void {
    const input = this.held ?? [];
    this.held = null;
    this.setInHistory(false);
    for (const data of input) this.options.send(data);
  }
}
