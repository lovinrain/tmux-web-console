import { execFileSync } from "node:child_process";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { expect, test, type Page } from "@playwright/test";
import { E2E_AUTH_PASSWORD, E2E_AUTH_USERNAME } from "./authFixture";

const socket = process.env.MUXDECK_PLAYWRIGHT_TMUX_SOCKET;
if (!socket?.startsWith("muxdeck-playwright-")) throw new Error("Held-view tests require a disposable tmux socket");
const tmux = ["-L", socket];
const directory = mkdtempSync(join(tmpdir(), "muxdeck-playwright-held-view-"));
const source = "muxdeck-held-view-" + process.pid;
const other = source + "-other";
const reading = source + "-reading";
const history = source + "-history";
const url = (name: string) => "/mux/session/" + name + "?tab=" + source + "&tab=" + other;
const messages = (name: string) => readFileSync(join(directory, name + ".jsonl"), "utf8").split("\n").filter(Boolean)
  .map((line) => JSON.parse(line) as string);

async function login(page: Page) {
  expect((await page.context().request.post("/mux/api/auth/login", {
    data: { username: E2E_AUTH_USERNAME, password: E2E_AUTH_PASSWORD },
  })).ok()).toBe(true);
}

/** Checks every painted frame, because a jump and back can be over in an instant. */
async function watchConversation(page: Page) {
  await page.evaluate(() => {
    const conversation = () => [...document.querySelectorAll(".xterm-rows > div")]
      // tmux shows its position in history in the first row.
      .map((row) => (row.textContent ?? "").replace(/\u00a0/g, " ").replace(/\s*(\[\d+\/\d+\])?\s*$/, ""))
      .filter((row) => /^ {2}|^(History|Answer) /.test(row)).join("\n");
    const watch = { before: conversation(), frames: 0, moved: 0, stop: false };
    (window as unknown as { watch: typeof watch }).watch = watch;
    const look = () => {
      watch.frames += 1;
      if (conversation() !== watch.before) watch.moved += 1;
      if (!watch.stop) requestAnimationFrame(look);
    };
    requestAnimationFrame(look);
  });
  return () => page.evaluate(() => {
    const { watch } = window as unknown as { watch: { frames: number; moved: number; stop: boolean } };
    watch.stop = true;
    return { frames: watch.frames, moved: watch.moved };
  });
}

test.beforeAll(() => {
  const script = join(directory, "grok_fixture.py");
  writeFileSync(script, `import ctypes
import os
import re
import sys
import time
import tty
assert ctypes.CDLL(None).prctl(15, b"grok", 0, 0, 0) == 0
def render(text, working=False):
    title = "⠸ - Waiting for response… - grok" if working else "Reading fixture - grok"
    activity = "⠸ Waiting for response… 2s      5m ⇣192k [stop]" if working else "◆ Finished the task"
    footer = "Shift+Tab:mode │ Ctrl+c:cancel │ Ctrl+.:shortcuts" if working else "Space:prompt │ Enter:open │ Ctrl+e:expand thinking │ Ctrl+.:shortcuts"
    # Every message replaces the text on screen, as a jump to new output does.
    details = "".join(f"{text}, detail {number}\\n" for number in range(9))
    screen = "READING ANCHOR — original paragraph\\n" + text + "\\n" + details + activity + "\\n╭───────────────────────────────────────────────────╮\\n│ ❯ Build anything                                  │\\n╰──── Grok 4.7 Fast (xhigh) · always-approve ─────────╯\\n" + footer
    # A full screen of its own, which this stand-in cannot scroll.
    sys.stdout.write("\\033[?1049h\\033]2;" + title + "\\007\\033[2J\\033[H" + screen.replace("\\n", "\\r\\n"))
    sys.stdout.flush()
tty.setraw(0)
render("No question received yet")
pending = ""
while data := os.read(0, 65536):
    pending += data.decode()
    while "\\r" in pending:
        line, pending = pending.split("\\r", 1)
        question = re.sub(r"\\x1b\\[[0-?]*[ -/]*[@-~]", "", line).strip()
        if not question: continue
        render("RECEIVED " + question, True)
        time.sleep(2.5)
        render("RESULT " + question)
`);
  execFileSync("tmux", [...tmux, "new-session", "-d", "-s", source, "-x", "120", "-y", "30",
    "bash", "--noprofile", "--norc", "-c", 'exec -a grok python3 "$@"', "grok", script]);
  execFileSync("tmux", [...tmux, "new-session", "-d", "-s", other, "sh", "-c", "printf 'OTHER SESSION\\n'; exec cat"]);
  writeFileSync(join(directory, "reading.jsonl"), "");
  execFileSync("tmux", [...tmux, "new-session", "-d", "-s", reading, "-x", "120", "-y", "30",
    "bash", "--noprofile", "--norc", "-c", 'exec -a claude python3 "$@"', "claude",
    resolve("tests/fullscreen_agent.py"), join(directory, "reading.jsonl")]);
  // Antigravity prints to the normal screen, so its past output is in tmux history.
  writeFileSync(join(directory, "history.jsonl"), "");
  execFileSync("tmux", [...tmux, "new-session", "-d", "-s", history, "-x", "120", "-y", "30",
    "bash", "--noprofile", "--norc", "-c", 'exec -a agy python3 -c "$1" "$2"', "fixture", `import json, os, sys, tty
tty.setraw(0)
for row in range(200): os.write(1, f"History {row}\\r\\n".encode())
os.write(1, b"\\x1b[?2004hAGY_READY")
while data := os.read(0, 4096):
    with open(sys.argv[1], "a") as log: log.write(json.dumps(data.decode()) + "\\n")
    for row in range(60): os.write(1, f"\\r\\nAnswer {row}".encode())
`, join(directory, "history.jsonl")]);
});

test.afterAll(() => {
  for (const name of [source, other, reading, history]) {
    try { execFileSync("tmux", [...tmux, "kill-session", "-t", "=" + name], { stdio: "ignore" }); }
    catch { /* Only this test's disposable sessions. */ }
  }
  rmSync(directory, { recursive: true, force: true });
});

test("sending can leave a live, scrollable terminal where the user is reading", async ({ page }) => {
  test.setTimeout(60_000);
  page.setDefaultTimeout(10_000);
  await page.setViewportSize({ width: 1440, height: 1000 });
  await login(page);
  await page.goto("/mux/session/" + reading + "?tab=" + reading + "&tab=" + history);
  await expect(page.locator(".connection-badge")).toContainText("Live");
  await expect(page.locator(".console-shell")).toHaveAttribute("data-scroll-agent", "claude");
  const screen = page.locator(".xterm-rows");
  await expect(screen).toContainText("Ask anything");
  const firstRow = async () => (await screen.innerText()).match(/Line (\d+)/)?.[1];
  const keys = page.getByRole("group", { name: "Terminal input shortcuts" });
  const press = (name: string) => keys.getByRole("button", { name, exact: true }).click();
  const composer = page.getByRole("textbox", { name: "Staged input", exact: true });
  const held = page.getByRole("region", { name: "Held terminal view", exact: true });
  const scrollFrom = async (button: string, place: string | undefined) => {
    await press(button);
    await expect.poll(firstRow).not.toBe(place);
    return firstRow();
  };

  let place = await scrollFrom("PgUp", await firstRow());
  place = await scrollFrom("PgUp", place);
  await composer.fill("question while reading\nwith a second line");
  let stop = await watchConversation(page);
  await page.getByRole("button", { name: "Send & keep view", exact: true }).click();
  await expect(composer).toHaveValue("");
  await expect.poll(() => messages("reading")).toEqual(["question while reading\nwith a second line"]);
  await expect(screen).toContainText("working");
  await page.waitForTimeout(700);
  const kept = await stop();
  expect(kept.moved).toBe(0);
  expect(kept.frames).toBeGreaterThan(20);
  await expect(held).toHaveCount(0);
  await expect(page.getByText("Keeping your place…")).toHaveCount(0);

  // The terminal is live: it scrolls on from there and takes typing.
  expect(Number(await scrollFrom("PgUp", place))).toBeLessThan(Number(place));
  await press("PgDn");
  await expect.poll(firstRow).toBe(place);
  await page.locator(".terminal-host").first().click();
  await page.keyboard.type("typed");
  await expect(screen).toContainText("> typed");
  expect(await firstRow()).toBe(place);
  for (let letter = 0; letter < 5; letter += 1) await page.keyboard.press("Backspace");
  await press("Focus live terminal input");
  await expect(screen).toContainText(/Row 39 about/);

  // tmux history holds the latest output as well, where nothing was scrolled.
  await page.getByRole("tab", { name: new RegExp(history) }).click();
  await expect(screen).toContainText("AGY_READY");
  const pane = execFileSync("tmux", [...tmux, "list-panes", "-t", "=" + history, "-F", "#{pane_id}"], { encoding: "utf8" }).trim();
  const mode = () => execFileSync("tmux", [...tmux, "display-message", "-p", "-t", pane, "#{pane_mode}:#{scroll_position}"],
    { encoding: "utf8" }).trim();
  await composer.fill("first line\nsecond line");
  stop = await watchConversation(page);
  await page.getByRole("button", { name: "Send & keep view", exact: true }).click();
  await expect.poll(() => messages("history")).toEqual(["\x1b[200~first line\rsecond line\x1b[201~\r"]);
  await expect(page.getByText("Your place in the terminal is kept", { exact: false })).toBeVisible();
  // Coming back from another window must not release it.
  await page.evaluate(() => window.dispatchEvent(new Event("focus")));
  await page.waitForTimeout(400);
  expect((await stop()).moved).toBe(0);
  expect(mode()).toBe("copy-mode:0");
  await expect(held).toHaveCount(0);
  await press("Tmux Page Up");
  await expect.poll(mode).toMatch(/^copy-mode:[1-9]/);
  await press("Focus live terminal input");
  await expect.poll(mode).toBe(":");
  await expect(screen).toContainText("Answer 59");
});

test("a program that cannot be scrolled back is covered by a picture while everything else keeps working", async ({ page, context }, info) => {
  test.setTimeout(90_000);
  page.setDefaultTimeout(12_000);
  await page.setViewportSize({ width: 1440, height: 1000 });
  await login(page);
  await context.addInitScript(() => localStorage.setItem("muxdeck-desktop-tab-orientation", "vertical"));
  await page.goto(url(source));
  await expect(page.locator(".connection-badge")).toContainText("Live");
  await expect(page.locator(".xterm-rows")).toContainText("READING ANCHOR");
  const composer = page.getByRole("textbox", { name: "Staged input", exact: true });
  const held = page.getByRole("region", { name: "Held terminal view", exact: true });
  await composer.fill("normal question");
  await page.getByRole("button", { name: "Send + Enter", exact: true }).click();
  await expect(page.locator(".xterm-rows")).toContainText("RESULT normal question");
  await expect(held).toHaveCount(0);

  const twin = await context.newPage();
  await twin.setViewportSize({ width: 1440, height: 1000 });
  await twin.goto(url(source));
  await expect(twin.locator(".xterm-rows")).toContainText("RESULT normal question");
  const imageStorageBefore = await (await context.request.get("/mux/api/note-captures/storage")).json();
  expect(typeof imageStorageBefore.summary.usedBytes).toBe("number");
  await composer.fill("question while reading");
  await page.getByRole("button", { name: "Send & keep view", exact: true }).click();
  await expect(held).toBeVisible();
  const image = held.getByRole("img");
  const originalUrl = await image.getAttribute("src");
  expect(originalUrl).toMatch(/^blob:/);
  const pixels = () => image.evaluate(async (element) => {
    const bytes = await (await fetch((element as HTMLImageElement).src)).arrayBuffer();
    return Array.from(new Uint8Array(await crypto.subtle.digest("SHA-256", bytes))).join(",");
  });
  const frozenHash = await pixels();
  await expect(held.getByRole("status")).toContainText("Working");
  await expect(twin.locator(".xterm-rows")).toContainText("RESULT question while reading");
  await expect(held.getByRole("status")).toContainText("Ready");
  await expect(twin.getByRole("region", { name: "Held terminal view" })).toHaveCount(0);
  expect(await pixels()).toBe(frozenHash);
  await expect(page.locator(".held-terminal-live")).toHaveAttribute("inert", "");
  // Frozen content cannot silently type into the live agent.
  await image.click();
  await page.keyboard.type("DO_NOT_SEND_FROM_SNAPSHOT");
  await composer.fill("another question");
  await page.getByRole("button", { name: "Send + Enter", exact: true }).click();
  await expect(twin.locator(".xterm-rows")).toContainText("RESULT another question");
  expect(await image.getAttribute("src")).toBe(originalUrl);
  expect(await pixels()).toBe(frozenHash);
  const attention = async () => {
    const inventory = await (await context.request.get("/mux/api/sessions")).json();
    return inventory.sessions.find((item: { name: string }) => item.name === source).readyAttention;
  };
  await expect.poll(async () => { const row = await attention(); return row.latestReadyEvent > row.lastCheckedEvent; }).toBe(true);
  await page.screenshot({ path: info.outputPath("held-view-dark.png") });
  await held.getByRole("button", { name: "Back to live" }).click();
  await expect(held).toHaveCount(0);
  await expect.poll(async () => { const row = await attention(); return row.latestReadyEvent === row.lastCheckedEvent; }).toBe(true);
  await expect(page.locator(".xterm-rows")).toContainText("RESULT another question");
  expect(await page.evaluate(async (value) => { try { await fetch(value!); return true; } catch { return false; } }, originalUrl)).toBe(false);

  // Focus uses the same draft/submission path through its floating input.
  await page.getByRole("button", { name: "Enter desktop terminal focus", exact: true }).click();
  await page.getByRole("button", { name: "Show floating staged input", exact: true }).click();
  const floating = page.locator(".floating-staged-input-panel");
  await floating.getByRole("textbox", { name: "Floating staged input", exact: true }).fill("focus question");
  await floating.getByRole("button", { name: "Send & keep view" }).click();
  await expect(held).toBeVisible();
  await expect(twin.locator(".xterm-rows")).toContainText("RESULT focus question");
  await expect(floating.getByRole("textbox")).toHaveValue("");
  await page.evaluate(() => window.dispatchEvent(new Event("muxdeck:toggle-theme")));
  await page.screenshot({ path: info.outputPath("held-view-focus-light.png") });
  await held.getByRole("button", { name: "Back to live" }).click();
  await expect(held).toHaveCount(0);
  await floating.getByRole("textbox").fill("keep while switching");
  await floating.getByRole("button", { name: "Send & keep view" }).click();
  await expect(held).toBeVisible();
  await floating.getByRole("button", { name: "Close floating staged input" }).click();
  await page.getByRole("button", { name: "Exit desktop terminal focus", exact: true }).click();
  await page.getByRole("tab", { name: new RegExp(other) }).click();
  await expect(held).toHaveCount(0);
  await expect(page.locator(".xterm-rows")).toContainText("OTHER SESSION");
  const imageStorageAfter = await (await context.request.get("/mux/api/note-captures/storage")).json();
  expect(imageStorageAfter.summary.usedBytes).toBe(imageStorageBefore.summary.usedBytes);
  await twin.close();
});
