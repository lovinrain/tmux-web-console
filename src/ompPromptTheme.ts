import type { IBufferCell, Terminal } from "@xterm/xterm";
import {
  attachTerminalRowTheme,
  highlightSpans,
  shadeTerminalBackground,
  type TerminalThemeRow,
} from "./terminalRowTheme";
import type { TerminalThemeMode } from "./terminalTheme";

// OMP's submitted-message fills in truecolor and xterm's 256-color palette.
const RGB_FILLS = new Set([0x121212, 0x221d1a, 0xf1f1f1]);
const INDEXED_FILLS = new Set([233, 234, 255]);

function isPromptFill(cell: IBufferCell): boolean {
  const color = cell.getBgColor();
  return cell.isBgRGB() ? RGB_FILLS.has(color) : cell.isBgPalette() && INDEXED_FILLS.has(color);
}

function promptRows(terminal: Terminal): TerminalThemeRow[] {
  const buffer = terminal.buffer.active;
  const end = Math.min(buffer.length, buffer.viewportY + terminal.rows);
  const rows: TerminalThemeRow[] = [];

  for (let y = buffer.viewportY; y < end; y += 1) {
    const line = buffer.getLine(y);
    const first = line?.getCell(0);
    // OMP pads submitted prompts on both sides. Match the fill across the
    // padded row so isolated uses of the same colors keep their original style.
    if (!line || !first || first.isInverse() || first.getChars().trim() || !isPromptFill(first)) continue;
    const mode = first.getBgColorMode();
    const color = first.getBgColor();
    const sameFill = (cell: IBufferCell) => cell.getBgColorMode() === mode && cell.getBgColor() === color;

    let right = Math.min(terminal.cols, line.length) - 1;
    let last = line.getCell(right);
    while (right > 0 && last?.isBgDefault() && !last.getChars().trim()) {
      last = line.getCell(--right);
    }
    if (right < 7 || !last || last.getChars().trim() || !sameFill(last)) continue;
    rows.push({ y, spans: highlightSpans(line, 0, right + 1, sameFill) });
  }
  return rows;
}

export function attachOmpPromptTheme(
  terminal: Terminal,
  theme: TerminalThemeMode,
  terminalBackground?: string,
) {
  return attachTerminalRowTheme(terminal, {
    rows: promptRows,
    background: (mode, background) => shadeTerminalBackground(mode, background, mode === "dark" ? 0.20 : 0.16),
  }, theme, terminalBackground);
}
