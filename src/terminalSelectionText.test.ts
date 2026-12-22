import { describe, expect, it, vi } from "vitest";
import { AGENT_SCREENS, SCREEN_COLUMNS } from "./terminalSelectionText.fixtures";
import { selectionNoteText, type SelectionTerminal } from "./terminalSelectionText";
import type { SessionKind } from "./sessionDashboardModel";
import { AGENT_TYPES, type AgentType } from "./types";

// xterm measures colors on a canvas when it loads, which jsdom does not have.
vi.hoisted(() => {
  HTMLCanvasElement.prototype.getContext = () => null;
});
const { Terminal } = await import("@xterm/xterm");

const NOTE = `The parser stopped one row early, so the last selected row never reached the note and the reader had to add it by hand.

- Read every row in readRows
- Keep a bullet that is long enough to wrap onto a second row of a narrow window
  - A nested bullet keeps its own indentation when it wraps as well

> Quoted text keeps its mark on each row, even after it wraps around the edge of the window.

for (const row of rows) {
  note.push(row.trimEnd());
}

| Option | Meaning |
| --- | --- |
| --all | Every row on the screen, including rows above the first one you can see |
| --last | One row |

Run npm test next. The final sentence is here.`;

interface Point { x: number; y: number }
interface Choice {
  /** Text at the start of the selection; the top left corner by default. */
  from?: string;
  /** Text at the end of the selection; the last row by default. */
  to?: string;
  /** Alt-drag selects a block of columns. */
  block?: boolean;
}

async function open(screen: string, cols = SCREEN_COLUMNS) {
  const text = screen.replace(/^\n/, "");
  const width = (row: string) => row.replace(/\x1b\[[\d;]*m/g, "").length;
  const rows = text.split("\n").reduce((sum, row) => sum + Math.max(1, Math.ceil(width(row) / cols)), 0);
  const terminal = new Terminal({ cols, rows, scrollback: 0 });
  await new Promise<void>((done) => terminal.write(text.replaceAll("\n", "\r\n"), done));
  return terminal;
}

/** xterm selects only after it has been drawn, so this repeats how it reads a selection. */
async function select(screen: string, { from, to, block = false }: Choice = {}, cols = SCREEN_COLUMNS): Promise<SelectionTerminal> {
  const terminal = await open(screen, cols);
  const buffer = terminal.buffer.active;
  const find = (text: string, end: boolean): Point => {
    for (let y = 0; y < terminal.rows; y += 1) {
      const x = buffer.getLine(y)!.translateToString(false).indexOf(text);
      if (x >= 0) return { x: end ? x + text.length : x, y };
    }
    throw new Error(`${text} is not on the screen`);
  };
  const start = from === undefined ? { x: 0, y: 0 } : find(from, false);
  const end = to === undefined ? { x: cols, y: terminal.rows - 1 } : find(to, true);
  let selection = "";
  for (let y = start.y; y <= end.y; y += 1) {
    const line = buffer.getLine(y)!;
    if (y > start.y && (block || !line.isWrapped)) selection += "\n";
    selection += line.translateToString(true, block || y === start.y ? start.x : 0, block || y === end.y ? end.x : cols);
  }
  return {
    buffer: terminal.buffer,
    cols,
    rows: terminal.rows,
    getSelection: () => selection.replaceAll("\u00a0", " "),
    getSelectionPosition: () => ({ start, end }),
  };
}

async function note(kind: SessionKind | undefined, screen: string, choice?: Choice, cols?: number) {
  return selectionNoteText(await select(screen, choice, cols), kind);
}

/** Puts a character in the last column of some rows, as a scrollbar does. */
const withScrollbar = (screen: string, bar: string) => screen.split("\n")
  .map((row, index) => index % 3 ? row.padEnd(SCREEN_COLUMNS - 1) + bar : row)
  .join("\n");

const indented = (screen: string, prefix: string) => screen.replace(/^\n/, "").split("\n")
  .map((row) => prefix + row).join("\n");

describe("an answer on an agent's screen", () => {
  it.each(AGENT_TYPES)("becomes the same note from %s", async (kind) => {
    let expected = NOTE;
    // These agents show where a code block starts and ends.
    if (kind === "pi" || kind === "omp" || kind === "dsh-tui") {
      expected = expected.replace("for (", "```ts\nfor (").replace("\n}\n", "\n}\n```\n");
    }
    // And these indent nested bullets further.
    if (kind === "codex" || kind === "pi" || kind === "agy") expected = expected.replace("  - A nested", "    - A nested");
    if (kind === "agy") expected = expected.replace(/> Quoted.*\n\n/, "");
    expect(await note(kind, AGENT_SCREENS[kind])).toBe(expected);
  });

  it("loses scrollbars, frames, and buttons", async () => {
    expect(await note("copilot", withScrollbar(AGENT_SCREENS.copilot, "┃"))).toBe(NOTE);
    const arrow = "▲".padStart(SCREEN_COLUMNS / 2 + 1);
    expect(await note("grok", `${arrow}${withScrollbar(AGENT_SCREENS.grok, "█")}`)).toBe(NOTE);
    // Grok frames the message that has the focus.
    const framed = AGENT_SCREENS.grok.replace(/^\n/, "").split("\n")
      .map((row) => ` │${row.slice(2).padEnd(SCREEN_COLUMNS - 5)}│`);
    const edge = (left: string, right: string) => ` ${left}${"─".repeat(SCREEN_COLUMNS - 5)}${right}`;
    expect(await note("grok", [edge("┌", "┐"), ...framed, edge("└", "┘")].join("\n"))).toBe(NOTE);
  });

  it("loses Copilot's session list, which sits beside the answer", async () => {
    const divider = `${"  ● Another session".padEnd(28)}│`;
    const screen = indented(AGENT_SCREENS.copilot, divider);
    expect(await note("copilot", screen, {}, SCREEN_COLUMNS + divider.length)).toBe(NOTE);
  });

  it("loses OpenCode's side panel, which has its own background", async () => {
    const width = 100;
    const cols = width + 42;
    const rows = ["     The answer fills the main column up to the panel, and the panel's text never", "     gets into it."];
    const screen = rows.concat(Array<string>(8).fill(""))
      .map((row, index) => `${row.padEnd(width)}\x1b[48;5;236m${`  Context ${index}`.padEnd(42)}\x1b[0m`)
      .join("\n");
    expect(await note("opencode", screen, {}, cols)).toBe(rows.map((row) => row.trim()).join("\n"));
    expect(await note("opencode", screen, { to: "Context 1" }, cols)).toBe(rows.map((row) => row.trim()).join("\n"));
  });
});

describe("a prompt on an agent's screen", () => {
  const PROMPT = "Please check why the last row of a selection is missing and add a test for it.";

  it.each<[AgentType, string]>([
    ["claude", `
❯ Please check why the last row of a selection is missing and add a test
  for it.`],
    ["codex", `
› Please check why the last row of a selection is missing and add a test
  for it.`],
    // The clock keeps its columns free on every row of the prompt.
    ["copilot", `
 ❯ Please check why the last row of a selection is missing and   02:14
   add a test for it.`],
    ["grok", `
     ❯ Please check why the last row of a selection is       2:14 AM
       missing and add a test for it.`],
    ["opencode", `
  ┃
  ┃  Please check why the last row of a selection is missing and add
  ┃  a test for it.
  ┃`],
    ["agy", `
> Please check why the last row of a selection is missing and add a
  test for it.`],
    ["dsh-tui", `
  ❯ Please check why the last row of a selection is missing and
    add a test for it.`],
  ])("loses the marks and the clock in %s", async (kind, screen) => {
    expect(await note(kind, screen)).toBe(PROMPT);
  });
});

describe("rows that belong together", () => {
  it("joins Chinese and Japanese text without a space", async () => {
    const screen = `
● 这是一个很长的中文段落，用来检查终端在没有空格的文字里如何换行，以及合
  并之后是否还能保持原来的样子。`;
    expect(await note("claude", screen)).toBe(
      "这是一个很长的中文段落，用来检查终端在没有空格的文字里如何换行，以及合并之后是否还能保持原来的样子。",
    );
  });

  it("joins words that were cut at the edge or after a hyphen or slash", async () => {
    const hash = "0123456789abcdef".repeat(6);
    expect(await note("claude", `\n  ${hash.slice(0, 70)}\n  ${hash.slice(70)} is the digest.`)).toBe(`${hash} is the digest.`);
    const screen = `
  This row ends inside a compound because the agent wraps after a well-
  known hyphen, and this one inside the path src/components/workspaces/
  WorkspaceSettings.tsx, which stays one word.`;
    expect(await note("codex", screen)).toBe(
      "This row ends inside a compound because the agent wraps after a well-known hyphen, and this one inside the path src/components/workspaces/WorkspaceSettings.tsx, which stays one word.",
    );
  });

  it("joins a long command and a string that was cut", async () => {
    const screen = `
  npm run build -- --mode production --outDir /tmp/build-output
  --emptyOutDir --sourcemap

      print(f"the value of the item is {item.name} and the other is
  {item.other_value_with_a_long_name}")`;
    expect(await note("claude", screen)).toBe(`npm run build -- --mode production --outDir /tmp/build-output --emptyOutDir --sourcemap

    print(f"the value of the item is {item.name} and the other is {item.other_value_with_a_long_name}")`);
  });
});

describe("rows that stay apart", () => {
  it.each([
    ["paths", `
src/parser/readRows.ts
src/components/settings/panels/AppearancePanel.tsx
src/components/settings/panels/KeyboardShortcutsPanel.tsx
docs/architecture/terminal/selection-and-clipboard.md`],
    ["a file tree", `
src
├── parser
│   ├── readRows.ts
│   └── index.ts
└── main.ts`],
    ["code", `
const cleaned = rows.map((row) => row.trimEnd()).filter(Boolean);
export const formattedSelectionForTheNotebook = cleaned.join("\\n");
if (rows.length) {
  console.log(\`cleaned \${rows.length} rows from the selection\`);
}`],
    ["a diagram", `
┌──────────┐      ┌──────────┐
│ terminal │ ───▶ │   note   │
└──────────┘      └──────────┘
      │
      ▼
┌──────────┐
│  server  │
└──────────┘`],
  ])("keeps %s as drawn", async (_name, text) => {
    const expected = text.slice(1);
    for (const [kind, column] of [["claude", 2], ["codex", 2], ["grok", 5], ["copilot", 1], ["cursor", 2]] as const) {
      expect(await note(kind, indented(text, " ".repeat(column)), {}, 100)).toBe(expected);
    }
  });
});

describe("a part of an answer", () => {
  it("is only the selected words", async () => {
    expect(await note("claude", AGENT_SCREENS.claude, { from: "last selected", to: "selected row" })).toBe("last selected row");
    expect(await note("copilot", AGENT_SCREENS.copilot, { from: "long enough", to: "narrow" }))
      .toBe("long enough to wrap onto a second row of a narrow");
    expect(await note("codex", AGENT_SCREENS.codex, { from: "keeps its mark", to: "the edge" }))
      .toBe("keeps its mark on each row, even after it wraps around the edge");
  });

  it("keeps a list mark when the selection starts at the item's text", async () => {
    expect(await note("grok", AGENT_SCREENS.grok, { from: "Read every", to: "narrow window" })).toBe(
      "- Read every row in readRows\n- Keep a bullet that is long enough to wrap onto a second row of a narrow window",
    );
    expect(await note("grok", AGENT_SCREENS.grok, { from: "Read every", to: "readRows" })).toBe("Read every row in readRows");
  });

  it("reads table cells that start below the heading", async () => {
    expect(await note("opencode", AGENT_SCREENS.opencode, { from: "│ --all", to: "One row" })).toBe(
      "| --all | Every row on the screen, including rows above the first one you can see |\n| --last | One row |",
    );
    expect(await note("codex", AGENT_SCREENS.codex, { from: " --last", to: "One row" })).toBe("--last | One row");
  });

  it("is code without the line that DSH draws beside it", async () => {
    expect(await note("dsh-tui", AGENT_SCREENS["dsh-tui"], { from: "│   note", to: "│ }" })).toBe("  note.push(row.trimEnd());\n}");
  });

  it("is nothing for blank rows and the plain text for a row of buttons", async () => {
    expect(await note("claude", "\n  \n  \n  ")).toBe("");
    expect(await note("grok", AGENT_SCREENS.grok, { from: "◇ quote", to: "[Copy]" })).toContain("quote   [Copy]");
  });
});

describe("other selections", () => {
  it("keeps the lines of a shell and joins what the terminal wrapped", async () => {
    const path = "/srv/project/releases/2026-12-22/frontend/assets/index-with-a-long-name.js";
    expect(await note("shells", `$ ls\n  one   two\n${path}\ndone`, {}, 40)).toBe(`$ ls\n  one   two\n${path}\ndone`);
    expect(await note(undefined, "    total 8\n      drwx a", {}, 40)).toBe("total 8\n  drwx a");
  });

  it("loses the position that tmux draws over the top row", async () => {
    const [first, ...rest] = AGENT_SCREENS.claude.replace(/^\n/, "").split("\n");
    const scrolled = ["", ...rest].join("\n").replace("", " ".repeat(SCREEN_COLUMNS - 8) + "[12/345]");
    expect(await note("claude", scrolled)).toBe(NOTE.replace(/^.*?never /, ""));
    expect(await note("shells", `${"ready".padEnd(SCREEN_COLUMNS - 7)}[0/902]\n$ `)).toBe("ready\n$");
    expect(first).toContain("The parser");
  });

  it("lines up the output of a tool and keeps marks that belong to the answer", async () => {
    const screen = `
● Bash(ls)
  ⎿  total 8
     notes.md
     … +2 lines (ctrl+o to expand)

  ● first
  ● second`;
    expect(await note("claude", screen)).toBe("Bash(ls)\ntotal 8\nnotes.md\n… +2 lines (ctrl+o to expand)\n\n● first\n● second");
  });

  it("keeps a block of columns as it is", async () => {
    const screen = "\n  alpha   1.0   yes\n  beta   22.5   no\n  gamma   3.1   yes";
    expect(await note("claude", screen, { from: " 1.0", to: "  3.1", block: true })).toBe(" 1.0\n22.5\n 3.1");
  });
});
