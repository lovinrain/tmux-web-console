import type { AgentType } from "./types";

/** Width of every screen below. */
export const SCREEN_COLUMNS = 72;

/**
 * One answer on each agent's screen. Cursor and Antigravity are drawn by hand
 * from their measured layouts; the others are output of the real programs for
 * the same Markdown. See docs/NOTE_CAPTURES.md for the versions.
 */
export const AGENT_SCREENS: Record<AgentType, string> = {
  claude: `
● The parser stopped one row early, so the last selected row never
  reached the note and the reader had to add it by hand.

  - Read every row in readRows
  - Keep a bullet that is long enough to wrap onto a second row of a
    narrow window
    - A nested bullet keeps its own indentation when it wraps as well

  ▎ Quoted text keeps its mark on each row, even after it wraps around
  ▎ the edge of the window.

  for (const row of rows) {
    note.push(row.trimEnd());
  }

  ┌────────┬─────────────────────────────────────────────────────────┐
  │ Option │                         Meaning                         │
  ├────────┼─────────────────────────────────────────────────────────┤
  │ --all  │ Every row on the screen, including rows above the first │
  │        │  one you can see                                        │
  ├────────┼─────────────────────────────────────────────────────────┤
  │ --last │ One row                                                 │
  └────────┴─────────────────────────────────────────────────────────┘

  Run npm test next. The final sentence is here.

✻ Cooked for 0s · done 2:14 AM`,
  codex: `
• The parser stopped one row early, so the last selected row never
  reached the note and the reader had to add it by hand.

  • Read every row in readRows

  • Keep a bullet that is long enough to wrap onto a second row of a
    narrow window
      • A nested bullet keeps its own indentation when it wraps as well

  > Quoted text keeps its mark on each row, even after it wraps around
  > the edge of the window.

  for (const row of rows) {
    note.push(row.trimEnd());
  }

   Option    Meaning
  ━━━━━━━━  ━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━
   --all     Every row on the screen, including rows above the first
             one you can see
  ────────  ────────────────────────────────────────────────────────────
   --last    One row

  Run npm test next. The final sentence is here.

  Worked for <1s • 02:14`,
  copilot: `
 The parser stopped one row early, so the last selected row never
 reached the note and the reader had to add it by hand.

 • Read every row in \u00a0readRows\u00a0
 • Keep a bullet that is long enough to wrap onto a second row of a
   narrow window
   • A nested bullet keeps its own indentation when it wraps as well

 │ Quoted text keeps its mark on each row, even after it wraps around
 │ the edge of the window.

 for (const row of rows) {
   note.push(row.trimEnd());
 }

 ┌────────┬─────────────────────────────────────────────────────────┐
 │ Option │ Meaning                                                 │
 ├────────┼─────────────────────────────────────────────────────────┤
 │ --all  │ Every row on the screen, including rows above the first │
 │        │ one you can see                                         │
 ├────────┼─────────────────────────────────────────────────────────┤
 │ --last │ One row                                                 │
 └────────┴─────────────────────────────────────────────────────────┘

 Run \u00a0npm test\u00a0 next. The final sentence is here.`,
  cursor: `
  The parser stopped one row early, so the last selected row never
  reached the note and the reader had to add it by hand.

  • Read every row in readRows
  • Keep a bullet that is long enough to wrap onto a second row of
    a narrow window
    • A nested bullet keeps its own indentation when it wraps as
      well

  │ Quoted text keeps its mark on each row, even after it wraps
    around the edge of the window.

  for (const row of rows) {
    note.push(row.trimEnd());
  }

  ┌────────┬──────────────────────────────────────────────────────┐
  │ Option │ Meaning                                              │
  ├────────┼──────────────────────────────────────────────────────┤
  │ --all  │ Every row on the screen, including rows above the    │
  │        │ first one you can see                                │
  ├────────┼──────────────────────────────────────────────────────┤
  │ --last │ One row                                              │
  └────────┴──────────────────────────────────────────────────────┘

  Run npm test next. The final sentence is here.`,
  grok: `
     The parser stopped one row early, so the last           2:14 AM
     selected row never reached the note and the reader
     had to add it by hand.

     • Read every row in readRows
     • Keep a bullet that is long enough to wrap onto a
     second row of a narrow window
       • A nested bullet keeps its own indentation when it
     wraps as well

     │ Quoted text keeps its mark on each row, even after
     │ it wraps around the edge of the window.
     ◇ quote   [Copy]

     for (const row of rows) {
       note.push(row.trimEnd());
     }
     ◇ ts   [Copy]

     ┌────────┬──────────────────────────────────────────┐
     │ Option │ Meaning                                  │
     ├────────┼──────────────────────────────────────────┤
     │ --all  │ Every row on the screen, including rows  │
     │        │ above the first one you can see          │
     ├────────┼──────────────────────────────────────────┤
     │ --last │ One row                                  │
     └────────┴──────────────────────────────────────────┘
     ◇ table   [Copy TSV]   [Copy CSV]   [Copy HTML]

     Run npm test next. The final sentence is here.

     Worked for 0.1s`,
  "dsh-tui": `
  ● The parser stopped one row early, so the last selected row never
    reached the note and the reader had to add it by hand.

    - Read every row in readRows
    - Keep a bullet that is long enough to wrap onto a second row of a
      narrow window
      - A nested bullet keeps its own indentation when it wraps as
        well

    ▎ Quoted text keeps its mark on each row, even after it wraps
    ▎ around the edge of the window.

    ┌─ ts ────────────────────────────────────────────────────────────
    │ for (const row of rows) {
    │   note.push(row.trimEnd());
    │ }


    ┌────────┬─────────────────────────────────────────────────────┐
    │ Option │                       Meaning                       │
    ├────────┼─────────────────────────────────────────────────────┤
    │ --all  │ Every row on the screen, including rows above the   │
    │        │ first one you can see                               │
    ├────────┼─────────────────────────────────────────────────────┤
    │ --last │ One row                                             │
    └────────┴─────────────────────────────────────────────────────┘

    Run npm test next. The final sentence is here.`,
  pi: `
 The parser stopped one row early, so the last selected row never
 reached the note and the reader had to add it by hand.

 - Read every row in readRows
 - Keep a bullet that is long enough to wrap onto a second row of a
   narrow window
     - A nested bullet keeps its own indentation when it wraps as well

 │ Quoted text keeps its mark on each row, even after it wraps around
 │ the edge of the window.

 \`\`\`ts
   for (const row of rows) {
     note.push(row.trimEnd());
   }
 \`\`\`

 ┌────────┬───────────────────────────────────────────────────────────┐
 │ Option │ Meaning                                                   │
 ├────────┼───────────────────────────────────────────────────────────┤
 │ --all  │ Every row on the screen, including rows above the first   │
 │        │ one you can see                                           │
 ├────────┼───────────────────────────────────────────────────────────┤
 │ --last │ One row                                                   │
 └────────┴───────────────────────────────────────────────────────────┘

 Run npm test next. The final sentence is here.`,
  omp: `
 The parser stopped one row early, so the last selected row never
 reached the note and the reader had to add it by hand.

 - Read every row in readRows
 - Keep a bullet that is long enough to wrap onto a second row of a
   narrow window
   - A nested bullet keeps its own indentation when it wraps as well

 │ Quoted text keeps its mark on each row, even after it wraps around
 │ the edge of the window.

\`\`\`ts
for (const row of rows) {
  note.push(row.trimEnd());
}
\`\`\`

 ┌────────┬───────────────────────────────────────────────────────────┐
 │ Option │ Meaning                                                   │
 ├────────┼───────────────────────────────────────────────────────────┤
 │ --all  │ Every row on the screen, including rows above the first   │
 │        │ one you can see                                           │
 ├────────┼───────────────────────────────────────────────────────────┤
 │ --last │ One row                                                   │
 └────────┴───────────────────────────────────────────────────────────┘

 Run npm test next. The final sentence is here.
 \uf017 50ms · 55 tok this turn`,
  opencode: `
     The parser stopped one row early, so the last selected row never
     reached the note and the reader had to add it by hand.

     - Read every row in readRows
     - Keep a bullet that is long enough to wrap onto a second row of
       a narrow window
       - A nested bullet keeps its own indentation when it wraps as
         well

     │ Quoted text keeps its mark on each row, even after it wraps
     │ around the edge of the window.

     for (const row of rows) {
       note.push(row.trimEnd());
     }

     ┌────────┬──────────────────────────────────────────────────────┐
     │ Option │ Meaning                                              │
     ├────────┼──────────────────────────────────────────────────────┤
     │ --all  │ Every row on the screen, including rows above the    │
     │        │ first one you can see                                │
     ├────────┼──────────────────────────────────────────────────────┤
     │ --last │ One row                                              │
     └────────┴──────────────────────────────────────────────────────┘

     Run npm test next. The final sentence is here.

     Build · Mock · 54ms · 6250.0 tok/s`,
  agy: `
▸ Thought for 2s, 118 tokens

  The parser stopped one row early, so the last selected row never
  reached the note and the reader had to add it by hand.

  • Read every row in readRows
  • Keep a bullet that is long enough to wrap onto a second row of a
  narrow window
      • A nested bullet keeps its own indentation when it wraps as
      well

  for (const row of rows) {
    note.push(row.trimEnd());
  }

   Option │ Meaning
  ────────┼──────────────────────────────────────────────────────────
   --all  │ Every row on the screen, including rows above the first
          │ one you can see
   --last │ One row

  Run npm test next. The final sentence is here.`,
};
