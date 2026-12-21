import { execFileSync, spawnSync } from "node:child_process";
import { mkdirSync, writeFileSync } from "node:fs";
import { test, expect } from "@playwright/test";
import { E2E_AUTH_PASSWORD, E2E_AUTH_USERNAME } from "./authFixture";

const socket = process.env.MUXDECK_PLAYWRIGHT_TMUX_SOCKET;
if (!socket?.startsWith("muxdeck-playwright-")) {
  throw new Error("Terminal redraw checks require the disposable Playwright socket");
}
const tmux = ["-L", socket];

const fixture = String.raw`import ctypes
import signal
import sys
import time

assert ctypes.CDLL(None).prctl(15, b"agy", 0, 0, 0) == 0
needs_redraw = False

def resize(*_):
    global needs_redraw
    needs_redraw = True

def draw(text):
    sys.stdout.write("\x1b[2J\x1b[H" + text)
    sys.stdout.flush()

signal.signal(signal.SIGWINCH, resize)
draw("AGY_BEFORE_RESIZE")
while True:
    if needs_redraw:
        needs_redraw = False
        draw("AGY_REDRAW_IN_PROGRESS")
        time.sleep(0.13)
        draw("AGY_SETTLED_PROMPT")
    time.sleep(0.01)
`;

test("switching to Antigravity shows the settled terminal prompt", async ({ context, page }, testInfo) => {
  const shell = `redraw-shell-${process.pid}`;
  const agent = `redraw-agy-${process.pid}`;
  const script = testInfo.outputPath("agy-fixture.py");
  mkdirSync(testInfo.outputDir, { recursive: true });
  writeFileSync(script, fixture);

  try {
    execFileSync("tmux", [...tmux, "new-session", "-d", "-s", shell, "sleep", "60"]);
    const pane = execFileSync("tmux", [
      ...tmux, "new-session", "-d", "-P", "-F", "#{pane_id}", "-s", agent, "-x", "70", "-y", "20",
      "bash", "--noprofile", "--norc", "-c", 'exec -a agy python3 "$1"', "fixture", script,
    ], { encoding: "utf8" }).trim();
    await expect.poll(() => execFileSync("tmux", [
      ...tmux, "capture-pane", "-p", "-t", pane,
    ], { encoding: "utf8" })).toContain("AGY_BEFORE_RESIZE");
    expect((await context.request.post("/mux/api/auth/login", {
      data: { username: E2E_AUTH_USERNAME, password: E2E_AUTH_PASSWORD },
    })).ok()).toBe(true);

    await page.setViewportSize({ width: 1440, height: 900 });
    await page.goto(`/mux/session/${shell}?tab=${shell}&tab=${agent}`);
    await expect(page.locator(".connection-badge")).toContainText("Live");

    const observation = await page.evaluateHandle((name) => {
      const observed = { intermediateRendered: false, intermediateVisible: false };
      const sample = () => {
        const terminal = document.querySelector(`[aria-label="${name} live terminal"] .xterm`);
        if (terminal) {
          const visible = getComputedStyle(terminal).opacity !== "0";
          const text = terminal.querySelector(".xterm-rows")?.textContent ?? "";
          if (text.includes("AGY_REDRAW_IN_PROGRESS")) {
            observed.intermediateRendered = true;
            observed.intermediateVisible ||= visible;
          }
          if (visible && text.includes("AGY_SETTLED_PROMPT")) return;
        }
        requestAnimationFrame(sample);
      };
      requestAnimationFrame(sample);
      return observed;
    }, agent);
    await page.locator(`[data-workspace-session-name="${agent}"]`).getByRole("tab").click();
    await expect(page.locator(".console-shell")).toHaveAttribute("data-scroll-agent", "agy");
    const terminal = page.getByRole("tabpanel", { name: `${agent} live terminal` }).locator(".xterm");
    await expect(terminal.locator(".xterm-rows")).toContainText("AGY_SETTLED_PROMPT");
    await expect(terminal).toHaveCSS("opacity", "1");
    expect(await observation.jsonValue()).toEqual({
      intermediateRendered: true,
      intermediateVisible: false,
    });
  } finally {
    for (const name of [agent, shell]) {
      spawnSync("tmux", [...tmux, "kill-session", "-t", `=${name}`]);
    }
  }
});
