import { execFileSync } from "node:child_process";
import { expect, test } from "@playwright/test";
import { E2E_AUTH_PASSWORD, E2E_AUTH_USERNAME } from "./authFixture";

const socket = process.env.MUXDECK_PLAYWRIGHT_TMUX_SOCKET;
if (!socket?.startsWith("muxdeck-playwright-")) throw new Error("Selection tests require a disposable tmux socket");
const tmux = ["-L", socket];

const COPILOT_NOTE = [
  "The parser stopped one row early, so the last selected row never reached the note and the reader had to add it by hand after every single copy from this terminal, on every screen of the answer and in each of the notes.",
  "",
  "- Keep a bullet that is long enough to wrap onto a second row of the window, because the agent indents the rest of it below the text of the bullet and repeats its own scrollbar at the end of every row.",
  "",
  "Run npm test next.",
].join("\n");

// Draws the answer as Copilot does: wrapped to the pane, indented, padded code, and a scrollbar.
const COPILOT_PROGRAM = `
const answer = ${JSON.stringify(COPILOT_NOTE.replace("- Keep", "• Keep").replace("npm test", "\u00a0npm test\u00a0").split("\n"))};
const render = () => {
  const width = process.stdout.columns - 3;
  const rows = answer.flatMap((text) => {
    const hang = text.startsWith("• ") ? "  " : "";
    const lines = [""];
    for (const word of text.split(" ")) {
      const line = lines.at(-1);
      if (line.trim() && line.length + 1 + word.length > width) lines.push(hang + word);
      else lines[lines.length - 1] = line ? line + " " + word : word;
    }
    return lines;
  });
  process.stdout.write("\\x1b[2J\\x1b[H\\x1b[?1003h" + rows.map((row) => (" " + row).padEnd(width + 2) + "┃").join("\\r\\n"));
};
process.stdout.write("\\x1b]2;GitHub Copilot\\x07");
process.stdout.on("resize", render);
process.stdin.resume();
render();`;

const programs = [
  { name: "an agent that reads the mouse", command: ["node", "-e", COPILOT_PROGRAM], kind: "copilot",
    first: "The parser stopped", last: "npm test", note: COPILOT_NOTE },
  { name: "a program that does not read the mouse", command: ["sh", "-c", "printf 'first line of output\\nsecond line of output\\n'; exec cat"],
    first: "first line", last: "second line", note: "first line of output\nsecond line of output" },
];

for (const [index, program] of programs.entries()) {
  test(`Copy mode sends clean text into a note from ${program.name}`, async ({ page }) => {
    const session = `selection-note-${process.pid}-${index}`;
    const note = `/mux/api/sessions/${session}/note`;
    const savedNote = async () => (await (await page.request.get(note)).json()).note;
    execFileSync("tmux", [...tmux, "new-session", "-d", "-s", session, "-x", "120", "-y", "30", ...program.command]);
    try {
      expect((await page.request.post("/mux/api/auth/login", {
        data: { username: E2E_AUTH_USERNAME, password: E2E_AUTH_PASSWORD },
      })).ok()).toBe(true);
      expect((await page.request.put(note, { data: { note: "Earlier note" } })).ok()).toBe(true);
      await page.setViewportSize({ width: 1280, height: 900 });
      await page.goto(`/mux/session/${session}?tab=${session}`);
      const rows = page.locator(".terminal-host .xterm-rows > div");
      await expect(rows.filter({ hasText: program.last })).toBeVisible();
      if (program.kind) await expect(page.locator(".console-shell")).toHaveAttribute("data-scroll-agent", program.kind);
      await page.keyboard.press("Control+Shift+C");
      await expect(page.locator(".terminal-stage")).toHaveAttribute("data-copy-mode", "true");

      const from = (await rows.filter({ hasText: program.first }).boundingBox())!;
      const to = (await rows.filter({ hasText: program.last }).boundingBox())!;
      await page.mouse.move(from.x + 2, from.y + from.height / 2);
      await page.mouse.down();
      await page.mouse.move(to.x + to.width - 2, to.y + to.height / 2, { steps: 6 });
      await page.mouse.up();
      await page.getByRole("button", { name: "Add selection to session note" }).click();
      await expect(page.getByRole("button", { name: "Selection added to session note" })).toBeVisible();
      expect(await savedNote()).toBe(`Earlier note\n\n${program.note}`);

      await page.locator(".selection-note-toast").getByRole("button", { name: "Undo" }).click();
      await expect(page.getByRole("button", { name: "Add selection to session note" })).toBeVisible();
      expect(await savedNote()).toBe("Earlier note");
    } finally {
      execFileSync("tmux", [...tmux, "kill-session", "-t", `=${session}`]);
    }
  });
}
