/**
 * Coding agents draw Markdown tables with line characters. These helpers read
 * such a drawing back from terminal cells and return Markdown rows.
 *
 * A row of cells has one entry per column; "" is the right half of a wide
 * character and " " is a blank column.
 */
export interface TableRow {
  /** Everything on the screen row, used to recognize the drawing. */
  full: readonly string[];
  /** The same row with unselected columns blank, used for the text. */
  picked: readonly string[];
}

interface Column { from: number; to: number; width: number }

interface Grid {
  columns: Column[];
  /** Screen rows that belong to one table row. */
  groups: TableRow[][];
  header: boolean;
  start: number;
  next: number;
}

export interface DrawnTable {
  lines: string[];
  /** Column where the drawing starts. */
  start: number;
  /** Index of the first row after the table. */
  next: number;
}

const BOX_TOP = /^┌[─┬]+┐$/;
const BOX_BOTTOM = /^└[─┴]+┘$/;
const BOX_RULE = /^(?:┌[─┬]+┐|├[─┼]+┤|└[─┴]+┘)$/;
const BOX_ROW = /^│.*│$/;
// Codex underlines each column separately and draws no vertical lines.
const COLUMN_RULE = /^[━─]{3,}(?: {2,}[━─]{3,})+$/;
// Antigravity separates columns but draws no outer border.
const OPEN_RULE = /^─+(?:┼─+)+$/;

const CJK = /[\u2e80-\u303f\u3040-\u30ff\u3400-\u4dbf\u4e00-\u9fff\uf900-\ufaff\uff00-\uffef]/;

/** Chinese and Japanese text wraps between any two characters, without a space. */
export function isCjk(character: string | undefined): boolean {
  return character !== undefined && CJK.test(character);
}

/**
 * Joins cells and trims the result. Copilot pads inline code with no-break
 * spaces; next to a space, an edge, or punctuation they are only padding.
 */
export function rowText(cells: readonly string[]): string {
  return cells.join("").trim()
    .replace(/([\s([{"'“‘])\u00a0+|\u00a0+(?=[\s)\]}"'”’.,;:!?])/g, "$1")
    .replaceAll("\u00a0", " ");
}

function columnsOf(cells: readonly string[], characters: string): number[] {
  return cells.flatMap((cell, column) => cell && characters.includes(cell) ? [column] : []);
}

const between = (edges: number[]): Column[] => edges.slice(1).map((to, index) => {
  const from = edges[index] + 1;
  return { from, to, width: to - from - 2 };
});

function boxedGrid(rows: readonly TableRow[], index: number, above: readonly (readonly string[])[]): Grid | null {
  let next = index;
  while (next < rows.length) {
    const text = rowText(rows[next].full);
    if (!BOX_RULE.test(text) && !BOX_ROW.test(text)) break;
    // A second table can follow without a blank row.
    if (next > index && BOX_TOP.test(text)) break;
    next += 1;
    if (BOX_BOTTOM.test(text)) break;
  }
  const block = rows.slice(index, next);
  if (!block.length) return null;

  const context = index === 0 ? above : [];
  const rule = [...block.map((row) => row.full), ...context].find((cells) => BOX_RULE.test(rowText(cells)));
  const edges = columnsOf(rule ?? [], "┌┬┐├┼┤└┴┘");
  // One column is a frame or part of a diagram, which keeps its drawing.
  if (edges.length < 3) return null;
  const aligned = block.every(({ full }) => {
    if (!BOX_RULE.test(rowText(full))) return edges.every((edge) => full[edge] === "│");
    const own = columnsOf(full, "┌┬┐├┼┤└┴┘");
    return own.length === edges.length && own.every((edge, position) => edge === edges[position]);
  });
  if (!aligned) return null;

  const groups: TableRow[][] = [[]];
  for (const row of block) {
    if (BOX_RULE.test(rowText(row.full))) groups.push([]);
    else groups[groups.length - 1].push(row);
  }
  return {
    columns: between(edges),
    groups: groups.filter((group) => group.length),
    header: BOX_TOP.test(rowText(block[0].full)) || Boolean(context[0] && BOX_TOP.test(rowText(context[0]))),
    start: edges[0],
    next,
  };
}

/** Tables that start with a header row and an underline instead of a border. */
function underlinedGrid(rows: readonly TableRow[], index: number, above: readonly (readonly string[])[]): Grid | null {
  const isRule = (cells: readonly string[]) => {
    const text = rowText(cells);
    return COLUMN_RULE.test(text) || OPEN_RULE.test(text);
  };
  // A long heading can use several rows before the line under it.
  let head = index;
  while (head < rows.length && head < index + 6 && rowText(rows[head].full) && !isRule(rows[head].full)) head += 1;
  const found = head < rows.length && isRule(rows[head].full);
  const context = index === 0 ? above.find(isRule) : undefined;
  const rule = found ? rows[head].full : context;
  if (!rule) return null;

  const open = OPEN_RULE.test(rowText(rule));
  const start = rule.findIndex((cell) => cell !== " ");
  let columns: Column[];
  if (open) {
    const edges = columnsOf(rule, "┼");
    if (!rows.slice(index, found ? head : index + 1)
      .every(({ full }) => edges.every((edge) => full[edge] === "│"))) return null;
    columns = between([start - 1, ...edges, columnsOf(rule, "─").at(-1)! + 1]);
  } else {
    const line = columnsOf(rule, "━─");
    const starts = line.filter((column) => !line.includes(column - 1));
    columns = starts.map((from, position) => ({
      from,
      to: starts[position + 1] ?? rule.length,
      width: line.filter((column) => column >= from && column < (starts[position + 1] ?? rule.length)).length - 2,
    }));
  }

  const header = found && head > index && (open || rowText(rule).includes("━"));
  const groups: TableRow[][] = found && head > index ? [rows.slice(index, head)] : [];
  const first = groups.length;
  let next = found ? head + 1 : index;
  let fresh = true;
  for (; next < rows.length && rowText(rows[next].full); next += 1) {
    const row = rows[next];
    if (isRule(row.full)) {
      fresh = true;
      continue;
    }
    if (open) {
      if (!columns.slice(1).every(({ from }) => row.full[from - 1] === "│")) break;
      // Without lines between rows, an empty first cell continues the row above.
      fresh = groups.length === first || Boolean(rowText(row.full.slice(columns[0].from, columns[0].to)));
    }
    if (fresh) groups.push([row]);
    else groups[groups.length - 1].push(row);
    fresh = false;
  }
  return { columns, groups, header, start, next };
}

function cellText(group: readonly TableRow[], { from, to, width }: Column): string {
  let text = "";
  for (const row of group) {
    const part = rowText(row.picked.slice(from, to));
    if (!part) continue;
    const word = /\S*$/.exec(text)![0].length + /^\S*/.exec(part)![0].length;
    // A word wider than its column is cut to fit it.
    const cut = (isCjk(text.at(-1)) && isCjk(part[0])) || word > width;
    text += text && !cut ? ` ${part}` : part;
  }
  return text.replaceAll("|", "\\|");
}

/** Reads the table drawn at `index`, or returns null when that row is something else. */
export function readTable(
  rows: readonly TableRow[],
  index: number,
  above: readonly (readonly string[])[] = [],
): DrawnTable | null {
  const grid = boxedGrid(rows, index, above) ?? underlinedGrid(rows, index, above);
  if (!grid) return null;
  const table = grid.groups
    .map((group) => grid.columns.map((column) => cellText(group, column)))
    .filter((cells) => cells.some(Boolean));
  const { start, next } = grid;
  if (table.length < 2) return { lines: table.map((cells) => cells.filter(Boolean).join(" | ")), start, next };
  const lines = table.map((cells) => `| ${cells.join(" | ")} |`);
  if (grid.header) lines.splice(1, 0, `|${" --- |".repeat(grid.columns.length)}`);
  return { lines, start, next };
}
