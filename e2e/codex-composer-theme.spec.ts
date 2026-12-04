import { execFileSync } from "node:child_process";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test, expect, type Page } from "@playwright/test";
import { E2E_AUTH_PASSWORD, E2E_AUTH_USERNAME } from "./authFixture";

const socket = process.env.MUXDECK_PLAYWRIGHT_TMUX_SOCKET;
if (!socket?.startsWith("muxdeck-playwright-")) {
  throw new Error("Theme checks require the disposable Playwright socket");
}
const tmux = ["-L", socket];

// Codex caches these fills. Sent messages can use a different shade from the
// composer; both keep the same terminal bytes after a browser theme toggle.
const fixture = `import ctypes, os, select, signal, sys, termios, tty
kind, color, recording = sys.argv[1:]
indexed = color == '48;5;235'
history_color = '48;5;238' if indexed else '48;2;68;68;68'
history_text = '38;5;255' if indexed else '38;2;238;238;238'
draft_text = '38;5;233' if indexed else '38;2;18;18;18'
assert ctypes.CDLL(None).prctl(15, kind.encode(), 0, 0, 0) == 0
tty.setraw(sys.stdin.fileno())
dirty = True
submitted = False
def resize(*args):
    global dirty
    dirty = True
signal.signal(signal.SIGWINCH, resize)
with open(recording, 'wb', buffering=0) as captured:
    while True:
        if dirty:
            dirty = False
            cols, rows = os.get_terminal_size()
            top = max(12, rows - 6)
            output = '\\x1b[0m\\x1b[2J\\x1b[H'
            def row(y, text, background, foreground='39'):
                return f'\\x1b[{y};1H\\x1b[{foreground};{background}m' + text.ljust(cols) + '\\x1b[0m'
            output += row(2, '› HISTORICAL_PROMPT', history_color, history_text)
            output += row(3, '  HISTORICAL_CONTINUATION', history_color, history_text)
            output += row(4, 'COLORED_BLOCK', '48;2;120;20;40')
            output += row(5, 'NEUTRAL_OUTPUT', color, history_text)
            if submitted:
                output += row(7, '› SUBMITTED_PROMPT', history_color, history_text)
                output += row(8, '  SUBMITTED_CONTINUATION', history_color, history_text)
            output += row(top, '', color)
            output += row(top + 1, '› MUXDECK_THEME_DRAFT', color, draft_text)
            output += row(top + 2, '  second draft line', color, draft_text)
            output += row(top + 3, '', color)
            output += f'\\x1b[{top - 1};1H\\x1b[?25l' if submitted else f'\\x1b[{top + 2};20H\\x1b[?25h'
            sys.stdout.write(output)
            sys.stdout.flush()
        ready, _, _ = select.select([sys.stdin], [], [], .05)
        if ready:
            data = os.read(sys.stdin.fileno(), 4096)
            if not data: break
            captured.write(data)
            if b'\\r' in data:
                submitted = True
                dirty = True
`;

async function backgrounds(page: Page, text: string) {
  return page.locator(".xterm-rows > div").filter({ hasText: text }).evaluate((row) =>
    [...new Set(Array.from(row.children, (cell) => getComputedStyle(cell).backgroundColor)
      .filter((color) => color !== "rgba(0, 0, 0, 0)"))],
  );
}

function textContrast(page: Page, content: string) {
  return page.locator(".xterm-rows > div").filter({ hasText: content }).evaluate((row) => {
    const viewport = row.closest(".xterm-scrollable-element")!;
    const luminance = (color: string) => {
      const [r, g, b] = color.match(/\d+/g)!.map((channel) => Number(channel) / 255)
        .map((channel) => channel <= 0.04045 ? channel / 12.92 : ((channel + 0.055) / 1.055) ** 2.4);
      return 0.2126 * r + 0.7152 * g + 0.0722 * b;
    };
    const viewportBackground = getComputedStyle(viewport).backgroundColor;
    const ratios = Array.from(row.children).filter((cell) => cell.textContent?.trim()).map((cell) => {
      const style = getComputedStyle(cell);
      const foreground = luminance(style.color);
      const background = luminance(style.backgroundColor === "rgba(0, 0, 0, 0)"
        ? viewportBackground : style.backgroundColor);
      return (Math.max(foreground, background) + 0.05) / (Math.min(foreground, background) + 0.05);
    });
    return ratios.length ? Math.min(...ratios) : 0;
  });
}

for (const scenario of [
  { name: "indexed-dark", color: "48;5;235", start: "dark", width: 1366 },
  { name: "rgb-light", color: "48;2;240;240;235", start: "light", width: 390 },
] as const) {
  // Unit tests cover the full color mapping; these retain indexed/RGB rendering,
  // desktop/mobile wiring, both toggle directions, and the submission transition.
  test(`Codex input and sent messages follow theme: ${scenario.name}`, async ({ context, page }) => {
    const directory = mkdtempSync(join(tmpdir(), "muxdeck-composer-theme-"));
    const session = `muxdeck-theme-${process.pid}-${scenario.name}`;
    const script = join(directory, "fixture.py");
    const recording = join(directory, "input.bin");
    writeFileSync(script, fixture);
    execFileSync("tmux", [
      ...tmux, "new-session", "-d", "-s", session,
      "bash", "--noprofile", "--norc", "-c", 'exec -a codex python3 "$1" codex "$2" "$3"',
      "fixture", script, scenario.color, recording,
    ]);
    try {
      // Preserve truecolor cells through the disposable tmux attach client too.
      execFileSync("tmux", [...tmux, "set-option", "-as", "terminal-features", ",xterm-256color:RGB"]);
      expect((await context.request.post("/mux/api/auth/login", {
        data: { username: E2E_AUTH_USERNAME, password: E2E_AUTH_PASSWORD },
      })).ok()).toBe(true);
      await context.addInitScript((theme) => localStorage.setItem("muxdeck-theme", theme), scenario.start);
      await page.setViewportSize({ width: scenario.width, height: 900 });
      await page.goto(`/mux/session/${session}?tab=${session}`);
      await expect(page.locator(".console-shell")).toHaveAttribute("data-scroll-agent", "codex");
      await expect(page.locator(".connection-badge")).toContainText("Live");
      await expect(page.locator(".xterm-rows")).toContainText("MUXDECK_THEME_DRAFT");
      const codeColors = await backgrounds(page, "COLORED_BLOCK");
      const neutralColors = await backgrounds(page, "NEUTRAL_OUTPUT");
      const neutralOutput = page.locator(".xterm-rows > div").filter({ hasText: "NEUTRAL_OUTPUT" }).locator("span").first();
      const themedBackgrounds = async (theme: string, submitted: boolean) => {
        const fill = theme === "light" ? "rgb(240, 240, 235)" : "rgb(40, 42, 41)";
        for (const text of [
          "MUXDECK_THEME_DRAFT", "second draft line", "HISTORICAL_PROMPT", "HISTORICAL_CONTINUATION",
          ...(submitted ? ["SUBMITTED_PROMPT", "SUBMITTED_CONTINUATION"] : []),
        ]) {
          await expect.poll(() => backgrounds(page, text), { message: `${text} follows ${theme} theme` }).toEqual([fill]);
          await expect.poll(() => textContrast(page, text), { message: `${text} contrast in ${theme}` })
            .toBeGreaterThanOrEqual(4.5);
        }
        await expect.poll(() => backgrounds(page, "COLORED_BLOCK")).toEqual(codeColors);
        await expect.poll(() => backgrounds(page, "NEUTRAL_OUTPUT")).toEqual(neutralColors);
        await expect(neutralOutput).toHaveCSS("color", "rgb(238, 238, 238)");
      };
      for (const submitted of [false, true]) {
        if (submitted) {
          await page.locator(".xterm-helper-textarea").focus();
          await page.keyboard.press("Enter");
          await expect(page.locator(".xterm-rows")).toContainText("SUBMITTED_PROMPT");
        }
        await themedBackgrounds(scenario.start, submitted);
        const before = readFileSync(recording);
        for (const theme of [scenario.start === "dark" ? "light" : "dark", scenario.start]) {
          await page.getByTitle(`Switch to ${theme} theme`, { exact: true }).click();
          await expect(page.locator("html")).toHaveAttribute("data-theme", theme);
          await themedBackgrounds(theme, submitted);
          expect(readFileSync(recording)).toEqual(before);
        }
      }
      // A new terminal frame after resizing must retain the correction.
      await page.setViewportSize({ width: scenario.width + 20, height: 940 });
      await themedBackgrounds(scenario.start, true);
      await page.screenshot({ path: `artifacts/codex-theme-${scenario.name}.png`, animations: "disabled" });
    } finally {
      execFileSync("tmux", [...tmux, "kill-session", "-t", `=${session}`]);
      rmSync(directory, { recursive: true, force: true });
    }
  });
}

test("Copilot highlights user prompts and the composer in both themes", async ({ context, page }) => {
  const session = "muxdeck-theme-" + process.pid + "-copilot";
  const fixture = [
    "function draw() {",
    "  const { columns, rows } = process.stdout;",
    "  const rule = '─'.repeat(columns);",
    "  const framed = (text) => text.padEnd(columns - 1) + '┃';",
    "  const row = (y, text) => '\\x1b[' + y + ';1H' + text;",
    "  const sent = ' ❯ SENT_REQUEST'.padEnd(columns - 7) + '11:22 ┃';",
    "  process.stdout.write('\\x1b[0m\\x1b[2J\\x1b[H'",
    "    + row(2, sent)",
    "    + row(3, framed('   SENT_CONTINUATION'))",
    "    + row(4, framed(''))",
    "    + row(5, framed(' ● COPILOT_REPLY'))",
    "    + row(6, framed('   ❯ QUOTED_PROMPT'.padEnd(columns - 7) + '11:25 '))",
    "    + row(7, '\\x1b[3m' + framed(' ❯ INTERRUPTED_NOTICE') + '\\x1b[0m')",
    "    + row(rows - 4, '\\x1b[2m' + rule + '\\x1b[0m')",
    "    + row(rows - 3, '❯ EDITABLE_DRAFT')",
    "    + row(rows - 2, '  DRAFT_CONTINUATION')",
    "    + row(rows - 1, '\\x1b[2m' + rule + '\\x1b[0m')",
    "    + row(rows, '/ commands · ? help · tab next tab')",
    "    + '\\x1b[' + (rows - 2) + ';20H');",
    "}",
    "process.stdout.write('\\x1b[?1049h\\x1b]2;GitHub Copilot\\x07');",
    "process.stdout.on('resize', draw);",
    "process.stdin.resume();",
    "draw();",
  ].join("\n");
  execFileSync("tmux", [...tmux, "new-session", "-d", "-s", session, "node", "-e", fixture]);
  try {
    expect((await context.request.post("/mux/api/auth/login", {
      data: { username: E2E_AUTH_USERNAME, password: E2E_AUTH_PASSWORD },
    })).ok()).toBe(true);
    await context.addInitScript(() => localStorage.setItem("muxdeck-theme", "dark"));
    await page.setViewportSize({ width: 1366, height: 900 });
    let terminalConnections = 0;
    page.on("websocket", (socket) => {
      if (socket.url().includes("/ws/terminal")) terminalConnections += 1;
    });
    await page.goto("/mux/session/" + session + "?tab=" + session);
    await expect(page.locator(".console-shell")).toHaveAttribute("data-scroll-agent", "copilot");
    await expect(page.locator(".xterm-rows")).toContainText("EDITABLE_DRAFT");
    const highlighted = ["SENT_REQUEST", "SENT_CONTINUATION", "EDITABLE_DRAFT", "DRAFT_CONTINUATION"];
    const unhighlighted = ["COPILOT_REPLY", "QUOTED_PROMPT", "INTERRUPTED_NOTICE"];
    const check = async (fill: string) => {
      for (const text of highlighted) {
        await expect.poll(() => backgrounds(page, text), { message: text }).toEqual([fill]);
      }
      for (const text of unhighlighted) {
        await expect.poll(() => backgrounds(page, text), { message: text }).toEqual([]);
      }
    };
    await check("rgb(45, 47, 46)");
    await page.getByTitle("Switch to light theme", { exact: true }).click();
    await expect(page.locator("html")).toHaveAttribute("data-theme", "light");
    await check("rgb(233, 232, 227)");
    expect(terminalConnections).toBe(1);
  } finally {
    execFileSync("tmux", [...tmux, "kill-session", "-t", "=" + session]);
  }
});

test("OMP submitted prompts and draft stay readable across browser themes", async ({ context, page }) => {
  const session = `muxdeck-theme-${process.pid}-omp`;
  const fixture = [
    "import ctypes, os, sys, tty",
    "assert ctypes.CDLL(None).prctl(15, b'omp', 0, 0, 0) == 0",
    "tty.setraw(sys.stdin.fileno())",
    "width = os.get_terminal_size().columns - 1",
    "def bubble(bg, fg, *lines):",
    "    pad = ' ' * width",
    "    rows = [pad, *[(' ' + line).ljust(width) for line in lines], pad]",
    "    for row in rows:",
    "        sys.stdout.write(f'\\x1b[{bg};{fg}m{row}\\x1b[0m\\r\\n')",
    "bubble('48;5;233', '38;5;254', 'Submitted request', 'Continued on a second line')",
    "bubble('48;2;241;241;241', '38;2;0;0;0', 'Request from a light OMP theme')",
    "sys.stdout.write('\\x1b[48;5;233mFixed-color output\\x1b[0m\\r\\n')",
    "sys.stdout.flush()",
    "os.write(1, b'OMP_EDITOR_READY\\r\\n')",
    "while data := os.read(0, 4096):",
    "    os.write(1, b'\\x1b[38;5;16m' + data)",
  ].join("\n");
  execFileSync("tmux", [
    ...tmux, "new-session", "-d", "-s", session,
    "bash", "--noprofile", "--norc", "-c", 'exec -a omp python3 -c "$1"', "fixture", fixture,
  ]);
  try {
    execFileSync("tmux", [...tmux, "set-option", "-as", "terminal-features", ",xterm-256color:RGB"]);
    expect((await context.request.post("/mux/api/auth/login", {
      data: { username: E2E_AUTH_USERNAME, password: E2E_AUTH_PASSWORD },
    })).ok()).toBe(true);
    await context.addInitScript(() => localStorage.setItem("muxdeck-theme", "dark"));
    await page.setViewportSize({ width: 1366, height: 900 });
    let terminalConnections = 0;
    page.on("websocket", (socket) => {
      if (socket.url().includes("/ws/terminal")) terminalConnections += 1;
    });
    await page.goto(`/mux/session/${session}?tab=${session}`);
    await expect(page.locator(".console-shell")).toHaveAttribute("data-scroll-agent", "omp");
    await expect(page.locator(".xterm-rows")).toContainText("OMP_EDITOR_READY");
    await page.locator(".xterm-helper-textarea").focus();
    await page.keyboard.type("OMP_DRAFT");
    for (const [theme, fill] of [["dark", "rgb(59, 62, 60)"], ["light", "rgb(210, 210, 205)"]]) {
      if (theme === "light") {
        await page.getByTitle("Switch to light theme", { exact: true }).click();
      }
      await expect(page.locator("html")).toHaveAttribute("data-theme", theme);
      for (const line of ["Submitted request", "Continued on a second line", "Request from a light OMP theme"]) {
        await expect.poll(() => backgrounds(page, line), { message: line }).toEqual([fill]);
        await expect.poll(() => textContrast(page, line), { message: line }).toBeGreaterThanOrEqual(4.5);
      }
      await expect.poll(() => backgrounds(page, "Fixed-color output")).toEqual(["rgb(18, 18, 18)"]);
      await expect.poll(() => textContrast(page, "OMP_DRAFT")).toBeGreaterThanOrEqual(4.5);
      await page.screenshot({ path: `artifacts/omp-prompts-${theme}.png`, animations: "disabled" });
    }
    expect(terminalConnections).toBe(1);
  } finally {
    execFileSync("tmux", [...tmux, "kill-session", "-t", `=${session}`]);
  }
});
