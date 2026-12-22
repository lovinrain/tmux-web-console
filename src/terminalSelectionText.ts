import type { IBufferCell, IBufferLine, IBufferRange, Terminal } from "@xterm/xterm";
import type { SessionKind } from "./sessionDashboardModel";
import { isCjk, readTable, rowText, type TableRow } from "./terminalTables";

/**
 * Turns a terminal selection into text for a note.
 *
 * A coding agent paints its answer: it wraps every paragraph itself, indents
 * it, and puts bullets, bars, clocks, buttons, and side panels on the same
 * rows. This module reads the selected rows from the screen, drops what the
 * agent added, and puts wrapped lines back together. Shells and unknown
 * programs keep their own lines.
 */
export type SelectionTerminal = Pick<
  Terminal,
  "buffer" | "cols" | "rows" | "getSelection" | "getSelectionPosition"
>;

interface AgentLayout {
  /** Column where answers start. */
  left: number;
  /** Columns that stay free at the right edge when the agent wraps a row. */
  right: number;
  /** Marks before messages stand at `left` and not in front of it. */
  inlineMarks?: boolean;
  /** More free columns at the right edge beside a bar, as in a boxed prompt. */
  boxed?: number;
  /** More free columns at the right edge of list items and quotes. */
  hanging?: number;
  /** More free columns at the right edge of a prompt that was sent. */
  prompt?: number;
  /** Every row of a message wraps where its first row does. */
  steady?: boolean;
  /** Characters the agent may wrap after without a space. */
  breaks?: string;
  /** Column of code between visible ``` fences, when it is not `left`. */
  code?: number;
  /** Code stands beside a line, under a corner with the language's name. */
  rail?: boolean;
  /** A clock on message rows: free columns after it and blank columns before it. */
  clock?: { right: number; gap: number };
  /** The agent puts blank rows between bullets. */
  looseBullets?: boolean;
  /** Buttons, timings, and scroll hints that fill a whole row. */
  chrome?: RegExp;
}

// Measured from each CLI's own screens; docs/NOTE_CAPTURES.md lists versions.
const LAYOUTS: Partial<Record<SessionKind, AgentLayout>> = {
  claude: {
    left: 2, right: 0,
    chrome: /^[✻✳✶✽✢·*] (?:\S+ for (?:\d+[dhms] ?)+(?:· .+)?|\S+… \(.+\))$/,
  },
  codex: { left: 2, right: 0, breaks: "-/", looseBullets: true, chrome: /^(?:[▸▾─]+ )?Worked for <?\d[\w ]*(?:• [\d:]+(?: [AP]M)?)?[ ─]*$/ },
  copilot: { left: 1, right: 2, inlineMarks: true, steady: true, clock: { right: 2, gap: 1 } },
  cursor: { left: 2, right: 4, hanging: 2, steady: true },
  grok: {
    left: 5, right: 14, inlineMarks: true, breaks: "-/", clock: { right: 4, gap: 4 },
    chrome: /^(?:◇ .+\[Copy[^\]]*\]|Worked for (?:[\d.]+(?:ms|[smh]) ?)+)$/,
  },
  opencode: {
    left: 5, right: 2, boxed: 2, breaks: "-/\\.,:;!?()[]{}",
    chrome: /^(?:▣ +)?\S+ · .+ · [\d.]+(?:ms|[smh])(?: [\d.]+s)?(?: · [\d.]+ tok\/s)?$/,
  },
  pi: { left: 1, right: 1, code: 3, chrome: /^Took [\d.]+m?s$/ },
  omp: { left: 1, right: 1, code: 0, chrome: /^(?:\S )?[\d.]+m?s\b.* tok this turn$/ },
  agy: { left: 2, right: 3, breaks: "-", chrome: /^[▸▾] Thought for .+$/ },
  "dsh-tui": { left: 4, right: 2, prompt: 3, steady: true, rail: true, chrome: /^⚓ .+\(ctrl\+o to expand\)$/ },
};

const FRAME = "│┌┐└┘├┤╭╮╰╯";
const BAR = "┃╹▌▎▏";
const SCROLLBAR = "┃█▀▄▌▐▴▾▲▼─━";
const RULE = /^(?:[╭╰┌└├]?[─━═╌┄]{3,}[╮╯┐┘┤]?|[▀▄]{3,})$/;
const TITLED_RULE = /^─{2,}\s+(\S.*?)\s+─+$/;
const RAIL_TITLE = /^┌─ (\S+)(?: ─*┐?)?$/;
const CLOCK = /\d{1,2}:\d{2}(?: [AP]M)?$/;
/** tmux writes its scroll position over the end of the top row. */
const SCROLL_POSITION = /\[\d+\/\d+\]$/;
const MESSAGE_MARK = /^[●○◆◇◈⏺❯›▸▾⚓✻✳✶✽✢»](?:\s+|$)/;
const OUTER_MARK = /^[•>](?:\s+|$)/;
const OUTPUT_MARK = /^⎿(?:\s+|$)/;
const LIST_MARK = /^(?:[-*+•◦▪▫‣$☐☑☒◻◼✔✓✗✘]|\d{1,3}[.)]|[a-z][.)]|[ivx]{2,5}[.)])\s+/;
const QUOTE_MARK = /^[│▎▌┃▍>](?:\s+|$)/;
const TREE = /^(?:│\s*)*[├└]─/;
/** A row of a box, whose first line is not a quote's bar. */
const BOX_SIDE = /^(?:│\s*)+[^│\s][^│]*│/;
const DRAWING = /[\u2500-\u259f]/;
const CODE = /[{}|\\]|&&|\s=\s|=>|::|->|(?:^|\s)--?[A-Za-z]/;
const PLAIN_WORD = /^["'“‘([]*\p{L}[\p{L}'’-]*[.,;:!?)\]"'”’]*$/u;

interface ScreenRow extends TableRow {
  start: number;
  end: number;
  /** Column where the agent had to wrap this row. */
  limit: number;
  /** Column where text starts, inside a frame if there is one. */
  left: number;
  from: number;
  to: number;
  /** Terminal cells before decoration was removed. */
  raw: readonly string[];
  /** The terminal, not the agent, wrapped the row above into this one. */
  joined: boolean;
}

interface Line {
  indent: number;
  quote: string;
  text: string;
  bullet?: boolean;
  /** The selection starts inside this line, so its indentation is unknown. */
  partial?: boolean;
  /** Screen position of the last row, for lines that the next row may continue. */
  flow?: {
    start: number;
    end: number;
    limit: number;
    /** Column of the line's bullet or number, or its own start. */
    anchor: number;
    /** Width of the last word, including parts on rows above. */
    tail: number;
    row: string;
    marked: boolean;
  };
}

function readCells(line: IBufferLine | undefined, cols: number, cell: IBufferCell): string[] {
  return Array.from({ length: cols }, (_, column) => {
    const current = line?.getCell(column, cell);
    if (!current) return " ";
    return current.getWidth() === 0 ? "" : current.getChars() || " ";
  });
}

function extent(cells: readonly string[]): [start: number, end: number] {
  let start = 0;
  let end = cells.length;
  while (start < end && cells[start] === " ") start += 1;
  while (end > start && cells[end - 1] === " ") end -= 1;
  return [start, end];
}

function clear(cells: string[], from: number, to: number) {
  for (let column = Math.max(0, from); column < Math.min(to, cells.length); column += 1) cells[column] = " ";
}

/** Columns of the agent's conversation, without a side panel docked beside it. */
function conversationPane(terminal: SelectionTerminal, kind: SessionKind): [from: number, to: number] {
  const { cols, rows } = terminal;
  const buffer = terminal.buffer.active;
  const screen = Array.from({ length: rows }, (_, row) => buffer.getLine(buffer.baseY + row));
  const share = (matches: (line: IBufferLine) => boolean) =>
    screen.filter((line) => line && matches(line)).length / rows;
  if (kind === "copilot") {
    // The session list sits left of a divider that runs down the whole screen.
    for (let column = 12; column < cols * 0.6; column += 1) {
      if (share((line) => line.getCell(column)?.getChars() === "│") >= 0.9) return [column + 1, cols];
    }
  }
  if (kind === "opencode" && cols > 100) {
    const edge = cols - 42;
    const background = (line: IBufferLine, column: number) => {
      const cell = line.getCell(column);
      return `${cell?.getBgColorMode()}:${cell?.getBgColor()}`;
    };
    if (share((line) => background(line, edge) !== background(line, edge - 1)
      && background(line, edge) === background(line, cols - 1)) > 0.8) return [0, edge];
  }
  return [0, cols];
}

/** Removes what an agent paints around its text and records where the row wraps. */
function undecorate(raw: string[], layout: AgentLayout): Pick<ScreenRow, "full" | "start" | "end" | "limit" | "left"> {
  const cells = [...raw];
  const { length } = cells;
  let limit = length - layout.right;
  let left = layout.left;
  // A frame has two sides. One thin line alone can be a branch of a file tree.
  const framed = cells.slice(0, left).some((cell) => cell && FRAME.includes(cell))
    && cells.slice(limit).some((cell) => cell && FRAME.includes(cell));
  const decoration = framed ? FRAME + BAR : BAR;
  for (let column = 0; column < length; column += 1) {
    if (column === layout.left) column = length - layout.right;
    if (!cells[column] || !decoration.includes(cells[column])) continue;
    if (column < layout.left) {
      left = Math.max(left, column + 2);
      limit = length - layout.right - (layout.boxed ?? 0);
    }
    cells[column] = " ";
  }
  // A scrollbar or timeline is at most two columns wide and stands alone.
  let bar = length;
  while (bar > length - 3 && cells[bar - 1] !== " " && SCROLLBAR.includes(cells[bar - 1])) bar -= 1;
  if (bar < length && bar >= length - 2 && cells[bar - 1] === " ") clear(cells, bar, length);

  let [start, end] = extent(cells);
  if (layout.clock && end === length - layout.clock.right) {
    const text = cells.slice(start, end).join("");
    const clock = CLOCK.exec(text);
    if (clock && (end > limit || text.startsWith("❯"))) {
      const from = end - clock[0].length;
      if (from === start || cells.slice(from - layout.clock.gap, from).every((cell) => cell === " ")) {
        clear(cells, from, end);
        limit = from - layout.clock.gap;
        [start, end] = extent(cells);
      }
    }
  }
  return { full: cells, start, end, limit, left };
}

/** Decides how the text around a wrap was joined: by a space, or not at all. */
function glue(before: string, after: string, breaks: string): "" | " " {
  const last = before.at(-1) ?? "";
  if (isCjk(last) && isCjk(after[0])) return "";
  if (breaks.includes(")") && /^[)\]},.;:!?]/.test(after)) return "";
  if (!last || !breaks.includes(last)) return " ";
  const word = /\S+$/.exec(before)![0];
  const code = /[\\/_(){}[\]=<>@]|\w\.\w/.test(word);
  switch (last) {
    case "-":
      if (word === "-") return /^[A-Za-z]{1,2}(?![A-Za-z])/.test(after) ? "" : " ";
      return /^(?:and|or)\b/.test(after) ? " " : "";
    case "/":
    case "\\":
      return word === last ? " " : "";
    case "(":
    case "[":
      return "";
    case "{":
      // `{ value }` keeps its inner spaces and `{value}` has none.
      return word === "{" && !/^[^}]*\S\}/.test(after) ? " " : "";
    case ".":
      if (/^(?:e\.g|i\.e|etc|vs|cf)\.$/i.test(word)) return " ";
      return /^[a-z]/.test(after) || code || (/\d\.$/.test(word) && /^\d/.test(after)) ? "" : " ";
    case ":":
      return after.startsWith("//") || (code && /^\d/.test(after)) ? "" : " ";
    default:
      return " ";
  }
}

/**
 * Text between a line and the row below it when the agent wrapped one into the
 * other. Returns null when the row starts a line of its own.
 */
function seam(line: Line, row: ScreenRow, start: number, breaks: string | undefined, base: number): "" | " " | null {
  const { flow } = line;
  if (!flow) return null;
  // Some agents continue code and bullets at the left edge or under the bullet.
  const outdented = start < flow.start && (start === base || start === flow.anchor);
  if (start !== flow.start && !outdented) return null;

  const text = row.full.slice(start, row.end);
  const space = text.indexOf(" ");
  const word = space < 0 ? text.length : space;
  // A word longer than a whole row is cut exactly at the edge.
  if (flow.end >= flow.limit - Number(isCjk(text[0])) && flow.tail + word > flow.limit - start) return "";

  const joint = glue(line.text, text.join(""), breaks ?? "");
  let unit = word;
  if (breaks !== undefined) {
    if (isCjk(text[0])) unit = Math.min(unit, 4);
    // Links move to the next row whole; other words can be split.
    const part = text.findIndex((cell, column) => cell === " "
      || (cell !== "" && breaks.includes(cell) && (cell !== "-" || /\w/.test(text[column - 1] ?? ""))));
    if (part >= 0 && !/^\w+:\/\//.test(text.join(""))) unit = Math.min(unit, part + 1);
  }
  // The row had room for the next word, so the line really ended there.
  if (flow.end + joint.length + unit <= flow.limit - 1) return null;
  // Rows of one word each, such as paths, are a list.
  if (joint && space < 0 && !flow.row.includes(" ")) return null;
  if (/[;{]$/.test(flow.row) && !outdented) return null;
  // A long word leaves a wide gap, which ordinary short lines have as well.
  // Then only prose, command options, and cut strings or calls count, not
  // other code or lists of paths.
  const unsure = joint && (flow.limit - flow.end > 8 || (flow.start > base && !outdented && !flow.marked));
  const wrapped = isProse(flow.row) || /^--?[A-Za-z]/.test(text.join("")) || isOpen(line.text, outdented);
  return unsure && !wrapped ? null : joint;
}

/** Whether a line stops inside a string or, above a row further left, inside brackets. */
function isOpen(line: string, outdented: boolean): boolean {
  const count = (characters: RegExp) => line.match(characters)?.length ?? 0;
  return count(/"/g) % 2 === 1 || (outdented && count(/[([]/g) > count(/[)\]]/g));
}

function isProse(row: string): boolean {
  if (CODE.test(row)) return false;
  const words = row.trim().split(/\s+/);
  const plain = words.filter((word) => PLAIN_WORD.test(word) || [...word].some(isCjk));
  return plain.length * 2 >= words.length && (plain.length > 2 || [...row].filter(isCjk).length > 2);
}

/** Writes lines out with their shared indentation and outer blank lines removed. */
function compose(lines: readonly Line[], keepBlankLines: boolean): string {
  const indents = lines.filter((line) => line.text && !line.partial).map((line) => line.indent);
  const shared = indents.length ? Math.min(...indents) : 0;
  const text = lines.map(({ indent, partial, quote, text: content }) => {
    const spaces = content && !partial ? " ".repeat(indent - shared) : "";
    return `${spaces}${partial ? "" : quote}${content}`.trimEnd();
  }).join("\n").replace(/^\n+|\n+$/g, "");
  return keepBlankLines ? text : text.replace(/\n{3,}/g, "\n\n");
}

/** Keeps a program's own lines; the terminal's own wraps are already joined. */
function plainText(rows: readonly ScreenRow[]): string {
  const lines: Line[] = [];
  for (const row of rows) {
    const from = Math.max(row.from, row.start);
    const text = row.full.slice(from, Math.min(row.to, row.end)).join("").replaceAll("\u00a0", " ");
    const above = lines.at(-1);
    if (row.joined && above) above.text += text;
    else lines.push({ indent: row.start, quote: "", text, partial: row.from > row.start });
  }
  return compose(lines.map((line) => ({ ...line, text: line.text.trimEnd() })), true);
}

function answerText(rows: readonly ScreenRow[], above: readonly (readonly string[])[], layout: AgentLayout): string {
  const lines: Line[] = [];
  const fenceLine = (language = "") => ({ indent: 0, quote: "", text: `\`\`\`${language}` });
  /** Column where code starts, while inside a code block. */
  let fence: number | null = null;
  /** Column of the line beside a code block, and whether its title is selected. */
  let rail: { column: number; titled: boolean } | null = null;
  // Text after a prompt mark lines up with the mark's text, not with answers.
  let hang = 0;

  for (let index = 0; index < rows.length;) {
    if (rail && rows[index].full[rail.column] !== "│") {
      if (rail.titled) lines.push(fenceLine());
      const closed = rows[index].full[rail.column] === "└";
      rail = null;
      fence = null;
      if (closed) {
        index += 1;
        continue;
      }
    }
    const table = fence === null ? readTable(rows, index, above) : null;
    if (table) {
      const indent = Math.max(0, table.start - layout.left);
      lines.push(...table.lines.map((text) => ({ indent, quote: "", text })));
      index = table.next;
      continue;
    }

    const row = rows[index];
    index += 1;
    const { full } = row;
    let { start, end, limit } = row;
    if (layout.rail && !rail && start === layout.left) {
      const title = RAIL_TITLE.exec(rowText(full));
      if (title || full[start] === "│") {
        rail = { column: start, titled: Boolean(title) };
        fence = start + 2;
      }
      if (title) {
        lines.push(fenceLine(title[1] === "code" ? "" : title[1]));
        continue;
      }
    }
    if (rail) {
      // One style also draws a line at the end of the row.
      if (end - 1 > rail.column && full[end - 1] === "│") limit = end -= 1;
      while (end > rail.column + 1 && full[end - 1] === " ") end -= 1;
      start = Math.min(end, rail.column + 1);
      while (start < end && full[start] === " ") start += 1;
    }
    if (start === end) {
      lines.push({ indent: 0, quote: "", text: "" });
      continue;
    }
    if (Math.min(row.to, end) <= Math.max(row.from, start)) continue;

    const rest = () => full.slice(start, end).join("");
    const advance = (mark: RegExpExecArray) => {
      const length = [...mark[0]].length;
      start = Math.min(end, start + length);
    };
    if (layout.chrome?.test(rowText(full))) continue;
    // An arrow in the middle of the pane means that there is more to scroll.
    if (/^[▲▼]$/.test(rest()) && Math.abs(start * 2 - full.length) <= 2) continue;

    const corner = row.raw.slice(0, start).filter((cell) => cell !== " ").at(-1);
    const title = TITLED_RULE.exec(rest());
    const spansPane = start < layout.left && end - start > full.length * 0.8;
    if (title && corner && "╭┌├╰└".includes(corner)) {
      if ("╭┌├".includes(corner)) lines.push({ indent: 0, quote: "", text: title[1] });
      continue;
    }
    if (spansPane && (title || RULE.test(rest()))) continue;
    if (/^[─━═╌┄]{3,}$/.test(rest())) {
      lines.push({ indent: 0, quote: "", text: "---" });
      continue;
    }

    if (/^```/.test(rest())) {
      lines.push({ indent: 0, quote: "", text: rowText(full.slice(start, end)) });
      fence = fence === null ? layout.code ?? start : null;
      continue;
    }

    let quote = "";
    let marked = false;
    let bullet = false;
    let mark = "";
    let anchor = start;
    if (fence === null) {
      const outer = start < layout.left;
      const message = OUTPUT_MARK.exec(rest())
        ?? (outer || (layout.inlineMarks && start === layout.left) ? MESSAGE_MARK.exec(rest()) : null)
        ?? (outer ? OUTER_MARK.exec(rest()) : null);
      if (message) {
        advance(message);
        marked = true;
        hang = Math.max(0, start - layout.left);
        if (message[0].startsWith("❯")) limit -= layout.prompt ?? 0;
        anchor = Math.max(anchor, layout.left);
        if (start === end) continue;
      } else if (start < layout.left + hang) {
        hang = 0;
      }
      const connector = rest() === "│" && !lines.at(-1)?.quote;
      while (start >= layout.left && start < end && !connector && !TREE.test(rest()) && !BOX_SIDE.test(rest())) {
        const bar = QUOTE_MARK.exec(rest());
        if (!bar) break;
        if (!quote) anchor = message ? anchor : start;
        advance(bar);
        quote += "> ";
      }
      const item = LIST_MARK.exec(rest());
      if (item) {
        if (!quote && !message) anchor = start;
        bullet = /^[^\da-z]/i.test(item[0]);
        mark = `${item[0].trim().replace(/^[•◦▪▫‣]/, "-")} `;
        advance(item);
        marked = true;
      }
    }

    const from = Math.max(row.from, start);
    const text = rowText(full.slice(from, Math.min(row.to, end)));
    const base = fence === null ? row.left : rail ? fence : Math.min(layout.left, fence);
    if (mark || quote) limit -= layout.hanging ?? 0;
    const previous = lines.at(-1);
    // A quote's bar can stand on its first row only.
    const follows = previous && (previous.quote === quote || (!quote && previous.flow?.start === start));
    const joint = row.joined ? "" : previous && follows && !mark && !(marked && !quote)
      ? seam(previous, row, start, layout.breaks, base)
      : null;
    const cells = full.slice(start, end);
    const lastWord = cells.length - 1 - cells.lastIndexOf(" ");
    const flow = DRAWING.test(text) ? undefined : {
      start: joint !== null && previous?.flow ? previous.flow.start : start,
      anchor: joint !== null && previous?.flow ? previous.flow.anchor : Math.min(anchor, start),
      end,
      limit: joint !== null && layout.steady ? Math.min(limit, previous?.flow?.limit ?? limit) : limit,
      tail: lastWord + (joint === "" && lastWord === cells.length ? previous?.flow?.tail ?? 0 : 0),
      row: cells.join(""),
      marked: joint !== null && previous?.flow ? previous.flow.marked : marked || quote !== "",
    };
    if (joint !== null && previous) {
      previous.text += text ? joint + text : "";
      previous.flow = flow;
      continue;
    }

    // Starting a drag on the first letter of a list item still means the item.
    const partial = row.from > start;
    const several = index < rows.length;
    const whole = !partial && (several || row.from <= anchor);
    lines.push({
      indent: Math.max(0, fence === null ? (mark || quote ? anchor : start) - row.left - hang : start - fence),
      quote: whole || several ? quote : "",
      text: `${whole ? mark : ""}${text}`,
      bullet,
      partial,
      flow,
    });
  }

  if (rail?.titled) lines.push(fenceLine());

  if (layout.looseBullets) {
    for (let index = lines.length - 2; index > 0; index -= 1) {
      if (!lines[index].text && lines[index - 1].bullet && lines[index + 1].bullet) lines.splice(index, 1);
    }
  }
  return compose(lines, false);
}

/** True when the selection is ordinary text and not a block cut out of several rows. */
function isLinear(terminal: SelectionTerminal, { start, end }: IBufferRange, selection: string): boolean {
  let text = "";
  for (let row = start.y; row <= end.y; row += 1) {
    const line = terminal.buffer.active.getLine(row);
    if (!line) return false;
    if (row > start.y && !line.isWrapped) text += "\n";
    text += line.translateToString(true, row === start.y ? start.x : 0, row === end.y ? end.x : line.length);
  }
  return text.replaceAll("\u00a0", " ") === selection.replaceAll("\r\n", "\n");
}

function tidy(selection: string): string {
  const rows = selection.split(/\r?\n/).map((row) => [...row.trimEnd()]);
  return compose(rows.map((cells) => {
    const [start, end] = extent(cells);
    return { indent: start, quote: "", text: cells.slice(start, end).join("") };
  }), true);
}

/** Returns the terminal's selection as clean text, or "" when nothing useful is selected. */
export function selectionNoteText(terminal: SelectionTerminal, kind?: SessionKind): string {
  const selection = terminal.getSelection();
  if (!selection.trim()) return "";
  const range = terminal.getSelectionPosition();
  if (!range || !isLinear(terminal, range, selection)) return tidy(selection);

  const buffer = terminal.buffer.active;
  const layout = kind ? LAYOUTS[kind] : undefined;
  const [left, right] = layout && kind ? conversationPane(terminal, kind) : [0, terminal.cols];
  const cell = buffer.getNullCell();
  const readRow = (y: number) => {
    const raw = readCells(buffer.getLine(y), terminal.cols, cell);
    if (y === buffer.baseY && raw.at(-1) === "]") {
      const position = SCROLL_POSITION.exec(raw.join(""));
      if (position) clear(raw, raw.length - position[0].length, raw.length);
    }
    return raw.slice(left, right);
  };
  const rows: ScreenRow[] = [];
  for (let y = range.start.y; y <= range.end.y; y += 1) {
    const raw = readRow(y);
    const from = Math.max(0, (y === range.start.y ? range.start.x : 0) - left);
    const to = Math.min(raw.length, (y === range.end.y ? range.end.x : terminal.cols) - left);
    const [start, end] = extent(raw);
    const row = layout ? undecorate(raw, layout)
      : { full: raw, start, end, limit: raw.length, left: 0 };
    const picked = row.full.map((value, column) => column >= from && column < to ? value : " ");
    rows.push({ ...row, raw, from, to, picked, joined: y > range.start.y && Boolean(buffer.getLine(y)?.isWrapped) });
  }
  if (!layout) return plainText(rows);

  // The start of a table can be above the selection.
  const above: (readonly string[])[] = [];
  for (let y = range.start.y - 1; y >= 0 && above.length < 80; y -= 1) {
    const { full, start, end } = undecorate(readRow(y), layout);
    if (start === end) break;
    above.push(full);
  }
  // A selection of nothing but buttons or a side panel is still a selection.
  return answerText(rows, above, layout) || tidy(selection);
}
