import { execFileSync } from "node:child_process";
import {
  chmodSync,
  closeSync,
  copyFileSync,
  existsSync,
  mkdirSync,
  openSync,
  readFileSync,
  rmSync,
  statSync,
  writeFileSync,
  writeSync,
} from "node:fs";
import {
  test,
  expect,
  type APIRequestContext,
  type Locator,
  type Page,
} from "@playwright/test";
import { E2E_AUTH_PASSWORD, E2E_AUTH_USERNAME } from "./authFixture";

const sessionName = `muxdeck-browser-${process.pid}`;
const alternateSessionName = `${sessionName}-alternate`;
const socketName = process.env.MUXDECK_PLAYWRIGHT_TMUX_SOCKET || "muxdeck-playwright-test";
const tmux = ["-L", socketName];
const titlesFile = process.env.MUXDECK_PLAYWRIGHT_TITLES_FILE;
const messagesFile = process.env.MUXDECK_PLAYWRIGHT_MESSAGES_FILE;
const snippetsFile = process.env.MUXDECK_PLAYWRIGHT_SNIPPETS_FILE;
const workspacesFile = process.env.MUXDECK_PLAYWRIGHT_WORKSPACES_FILE;
const shortcutsFile = process.env.MUXDECK_PLAYWRIGHT_SHORTCUTS_FILE;
const sessionRegistryFile = process.env.MUXDECK_PLAYWRIGHT_SESSION_REGISTRY_FILE;
const authFile = process.env.MUXDECK_PLAYWRIGHT_AUTH_FILE;
const uploadsDirectory = process.env.MUXDECK_PLAYWRIGHT_UPLOADS_DIR;
const originalQueuedCommand = "printf 'MEMO_QUEUE_ORIGINAL\\n'";
const editedQueuedCommand = "printf 'MEMO_QUEUE_EDITED\\n'";
const CSS_PIXEL_TOLERANCE = 0.01;
const E2E_ORIGIN = "http://127.0.0.1:7684";
let paneId = "";

async function authenticatePage(page: Page): Promise<void> {
  await page.goto(`${E2E_ORIGIN}/mux/login`);
  await page.getByLabel("Username").fill(E2E_AUTH_USERNAME);
  await page.getByLabel("Password").fill(E2E_AUTH_PASSWORD);
  await page.getByRole("button", { name: "Unlock Muxdeck" }).click();
  await expect(page).toHaveURL(/\/mux\/$/);
  await page.evaluate(() => document.fonts.ready);
}

async function authenticateRequest(request: APIRequestContext): Promise<void> {
  const response = await request.post("/mux/api/auth/login", {
    data: {
      username: E2E_AUTH_USERNAME,
      password: E2E_AUTH_PASSWORD,
    },
  });
  expect(response.ok()).toBe(true);
}

async function trackTerminalInputFrames(page: Page, events = ["keydown"]): Promise<() => Promise<number>> {
  await page.evaluate((eventTypes) => {
    const terminalFramesSentDuringInput: string[] = [];
    let handlingInputEvent = false;
    const nativeSend = WebSocket.prototype.send;
    for (const type of eventTypes) {
      window.addEventListener(type, () => {
        handlingInputEvent = true;
        window.queueMicrotask(() => {
          handlingInputEvent = false;
        });
      }, { capture: true });
    }
    WebSocket.prototype.send = function send(data) {
      let isResize = false;
      if (typeof data === "string") {
        try {
          isResize = JSON.parse(data).type === "resize";
        } catch {
          // A non-JSON string is terminal input.
        }
      }
      if (handlingInputEvent && this.url.includes("/ws/terminal") && !isResize) {
        terminalFramesSentDuringInput.push(this.url);
      }
      return nativeSend.call(this, data);
    };
    Object.defineProperty(window, "__muxdeckDesktopFocusTerminalFrames", {
      value: terminalFramesSentDuringInput,
    });
  }, events);
  return () => page.evaluate(() => (
    window as Window & { __muxdeckDesktopFocusTerminalFrames: string[] }
  ).__muxdeckDesktopFocusTerminalFrames.length);
}

async function expectRoute(
  page: Page,
  pathname: string,
  tabs: string[],
  query: Record<string, string> = {},
): Promise<void> {
  const queryKeys = Object.keys(query);
  await expect.poll(() => {
    const url = new URL(page.url());
    return {
      pathname: url.pathname,
      tabs: url.searchParams.getAll("tab"),
      query: Object.fromEntries(queryKeys.map((key) => [key, url.searchParams.get(key)])),
    };
  }).toEqual({ pathname, tabs, query });
}

function workspaceTmuxIdentity(name: string): string {
  return execFileSync(
    "tmux",
    [
      ...tmux,
      "list-panes",
      "-t",
      `=${name}`,
      "-F",
      "#{session_name}=#{session_id}:#{pane_id}:#{pane_pid}:#{pane_dead}",
    ],
    { encoding: "utf8" },
  ).trim();
}

function workspaceTmuxSnapshot(name: string): string {
  const panes = execFileSync(
    "tmux",
    [
      ...tmux,
      "list-panes",
      "-t",
      `=${name}`,
      "-F",
      "#{pane_id}:#{window_width}x#{window_height}:#{pane_width}x#{pane_height}",
    ],
    { encoding: "utf8" },
  ).trim();
  const content = panes.split("\n").map((pane) => {
    const paneId = pane.split(":", 1)[0];
    return execFileSync(
      "tmux",
      [...tmux, "capture-pane", "-p", "-t", paneId],
      { encoding: "utf8" },
    );
  }).join("\n--- pane ---\n");
  return `${workspaceTmuxIdentity(name)}\n${panes}\n${content}`;
}

function workspaceTmuxContentSnapshot(name: string): string {
  const paneIds = execFileSync(
    "tmux",
    [...tmux, "list-panes", "-t", `=${name}`, "-F", "#{pane_id}"],
    { encoding: "utf8" },
  ).trim().split("\n");
  const content = paneIds.map((currentPaneId) => execFileSync(
    "tmux",
    [...tmux, "capture-pane", "-J", "-p", "-S", "-", "-t", currentPaneId],
    { encoding: "utf8" },
  ).trimEnd()).join("\n--- pane ---\n");
  return `${workspaceTmuxIdentity(name)}\n${content}`;
}

function workspacePaneHeight(name: string): number {
  const height = execFileSync(
    "tmux",
    [...tmux, "list-panes", "-t", `=${name}`, "-F", "#{pane_height}"],
    { encoding: "utf8" },
  ).trim().split("\n", 1)[0];
  return Number(height);
}

function workspacePaneWidth(name: string): number {
  const width = execFileSync(
    "tmux",
    [...tmux, "list-panes", "-t", `=${name}`, "-F", "#{pane_width}"],
    { encoding: "utf8" },
  ).trim().split("\n", 1)[0];
  return Number(width);
}

if (
  !titlesFile
  || !messagesFile
  || !snippetsFile
  || !workspacesFile
  || !shortcutsFile
  || !sessionRegistryFile
  || !authFile
  || !uploadsDirectory
) {
  throw new Error("Playwright state paths were not configured");
}

test.beforeAll(() => {
  rmSync(titlesFile, { force: true });
  rmSync(messagesFile, { force: true });
  rmSync(snippetsFile, { force: true });
  rmSync(workspacesFile, { force: true });
  rmSync(shortcutsFile, { force: true });
  rmSync(uploadsDirectory, { recursive: true, force: true });
  try {
    execFileSync("tmux", [...tmux, "kill-server"], { stdio: "ignore" });
  } catch {
    // A clean test run has no isolated server yet.
  }
  execFileSync("tmux", [...tmux, "new-session", "-d", "-s", sessionName, "bash", "--noprofile", "--norc"]);
  paneId = execFileSync("tmux", [...tmux, "list-panes", "-t", `=${sessionName}`, "-F", "#{pane_id}"], { encoding: "utf8" }).trim();
  mkdirSync("artifacts", { recursive: true });
});

test.beforeEach(async ({ page, request }) => {
  await authenticatePage(page);
  await authenticateRequest(request);
});

test.afterAll(() => {
  try {
    execFileSync("tmux", [...tmux, "kill-server"], { stdio: "ignore" });
  } catch {
    // The test session may already be gone after a failed attach.
  }
  rmSync(titlesFile, { force: true });
  rmSync(messagesFile, { force: true });
  rmSync(snippetsFile, { force: true });
  rmSync(workspacesFile, { force: true });
  rmSync(shortcutsFile, { force: true });
  // The Playwright web server owns this open database across worker restarts.
  rmSync(authFile, { force: true });
  rmSync(uploadsDirectory, { recursive: true, force: true });
});

test("remembered login is shared across tabs and remains revocable", async ({ browser }) => {
  const context = await browser.newContext({ baseURL: "http://127.0.0.1:7684" });
  const page = await context.newPage();
  let terminalSocketClosed = false;
  page.on("websocket", (socket) => {
    socket.on("close", () => {
      terminalSocketClosed = true;
    });
  });
  try {
    await page.goto(`/mux/session/${encodeURIComponent(sessionName)}?tab=${encodeURIComponent(sessionName)}`);
    await expect(page).toHaveURL(/\/mux\/login\?next=/);
    await expect(page.getByText("shared across tabs")).toBeVisible();

    await page.getByLabel("Username").fill(E2E_AUTH_USERNAME);
    await page.getByLabel("Password").fill(E2E_AUTH_PASSWORD);
    await page.getByRole("button", { name: "Unlock Muxdeck" }).click();
    await expect(page).toHaveURL(new RegExp(`/mux/session/${sessionName}`));

    const [cookie] = await context.cookies("http://127.0.0.1:7684/mux/");
    expect(cookie.name).toBe("muxdeck_device");
    expect(cookie.httpOnly).toBe(true);
    expect(cookie.sameSite).toBe("Strict");
    expect(cookie.expires).toBeGreaterThan(Date.now() / 1000 + 300 * 24 * 60 * 60);

    const secondTab = await context.newPage();
    await secondTab.goto("/mux/account");
    await expect(secondTab).toHaveURL(/\/mux\/account$/);
    await expect(secondTab.getByRole("heading", { name: "Remembered browsers." })).toBeVisible();
    await expect(secondTab.getByText("(this browser)", { exact: true })).toBeVisible();

    await secondTab.getByRole("button", { name: "Log out this browser" }).click();
    await expect(secondTab).toHaveURL(/\/mux\/login$/);
    await expect.poll(() => terminalSocketClosed, { timeout: 3_000 }).toBe(true);
    await page.reload();
    await expect(page).toHaveURL(/\/mux\/login\?next=/);
  } finally {
    await context.close();
  }
});

test("desktop dashboard renders a three-column session grid", async ({ page }) => {
  await page.setViewportSize({ width: 1440, height: 900 });
  await page.goto("/mux/");
  await expect(page.getByRole("heading", { name: "Muxdeck", exact: true })).toBeVisible();
  await expect(page.locator(".session-card").first()).toBeVisible();
  await expect(page.getByText(/1 sessions \/ live/i)).toBeVisible();
  const activeSessionGrid = page.locator(
    ".session-section:not(.ignored-section) .session-grid",
  ).first();
  const columns = await activeSessionGrid.evaluate((element) => {
    return getComputedStyle(element).gridTemplateColumns.split(" ").length;
  });
  expect(columns).toBe(3);
  expect(await page.evaluate(() => document.documentElement.scrollWidth <= window.innerWidth)).toBe(true);
  await page.screenshot({ path: "artifacts/dashboard-desktop.png" });

  const desktopThemeToggle = page.getByRole("button", { name: "Light theme" });
  await desktopThemeToggle.click();
  await page.mouse.move(0, 0);
  await expect(page.locator("html")).toHaveAttribute("data-theme", "light");
  await expect(desktopThemeToggle).toHaveCSS("background-color", "rgb(230, 239, 215)");
  await expect(page.locator(".session-card").first()).toHaveCSS(
    "background-color",
    "rgba(255, 253, 248, 0.94)",
  );
  expect(await page.evaluate(() => document.documentElement.scrollWidth <= window.innerWidth)).toBe(true);
  await page.screenshot({ path: "artifacts/dashboard-desktop-light.png" });

  await page.setViewportSize({ width: 1100, height: 900 });
  const mediumColumns = await activeSessionGrid.evaluate((element) => (
    getComputedStyle(element).gridTemplateColumns.split(" ").length
  ));
  expect(mediumColumns).toBe(2);
  expect(await page.evaluate(() => document.documentElement.scrollWidth <= window.innerWidth))
    .toBe(true);

  await page.setViewportSize({ width: 768, height: 900 });
  const tabletColumns = await activeSessionGrid.evaluate((element) => (
    getComputedStyle(element).gridTemplateColumns.split(" ").length
  ));
  expect(tabletColumns).toBe(1);
  expect(await page.evaluate(() => document.documentElement.scrollWidth <= window.innerWidth))
    .toBe(true);
});

test("dashboard recognizes the official npm Copilot launcher process shape", async ({ page }) => {
  const copilotSession = `${sessionName}-copilot-wrapper`;
  execFileSync("tmux", [
    ...tmux,
    "new-session",
    "-d",
    "-s",
    copilotSession,
    "node",
    "-e",
    'process.stdout.write("\\u25c9 Working \\u00b7 697 B esc interrupt\\n");'
      + 'require("node:child_process").spawnSync("/bin/sleep", ["120"], {stdio: "inherit"})',
  ]);
  const copilotPane = execFileSync(
    "tmux",
    [...tmux, "list-panes", "-t", `=${copilotSession}`, "-F", "#{pane_id}"],
    { encoding: "utf8" },
  ).trim();
  execFileSync("tmux", [
    ...tmux,
    "select-pane",
    "-t",
    copilotPane,
    "-T",
    "Review status detection - GitHub Copilot",
  ]);

  try {
    await page.setViewportSize({ width: 390, height: 844 });
    await page.goto("/mux/?kind=copilot");

    const openCopilot = page.getByRole("button", { name: `Open ${copilotSession}` });
    await expect(openCopilot).toBeVisible();
    const card = openCopilot.locator("xpath=ancestor::article[contains(@class, 'session-card')]");
    await expect(card.locator(".agent-badge")).toHaveText("Copilot");
    await expect(card.locator(".state-badge")).toContainText("Working");
    await expect(card.locator(".state-badge"))
      .toHaveAttribute("title", "Copilot is running a turn");
    expect(await page.evaluate(() => document.documentElement.scrollWidth <= window.innerWidth))
      .toBe(true);

    await page.getByRole("button", { name: "agents", exact: true }).click();
    await expect(openCopilot).toBeVisible();
  } finally {
    try {
      execFileSync("tmux", [...tmux, "kill-session", "-t", `=${copilotSession}`], {
        stdio: "ignore",
      });
    } catch {
      // Cleanup stays scoped to the test's disposable tmux server.
    }
  }
});

test("mobile End terminates only the confirmed tmux session and selects its neighbor", async ({ page }) => {
  const targetSession = `${sessionName}-terminate-target`;
  const survivorSession = `${sessionName}-terminate-survivor`;
  for (const name of [targetSession, survivorSession]) {
    execFileSync("tmux", [
      ...tmux,
      "new-session",
      "-d",
      "-s",
      name,
      "bash",
      "--noprofile",
      "--norc",
    ]);
  }
  const survivorIdentity = workspaceTmuxIdentity(survivorSession);

  try {
    await page.setViewportSize({ width: 320, height: 568 });
    await page.goto(
      `/mux/session/${encodeURIComponent(targetSession)}`
      + `?tab=${encodeURIComponent(survivorSession)}`
      + `&tab=${encodeURIComponent(targetSession)}`,
    );
    await expect(page.locator(".connection-badge")).toContainText("Live", { timeout: 10_000 });

    const terminalControls = page.getByRole("navigation", { name: "Terminal view controls" });
    const endSession = terminalControls.getByRole("button", {
      name: "Terminate tmux session",
    });
    await expect(endSession).toBeVisible();
    await endSession.scrollIntoViewIfNeeded();
    await expect(endSession).toBeInViewport();
    const endBox = await endSession.boundingBox();
    expect(endBox?.width).toBeGreaterThanOrEqual(44);
    expect(endBox?.height).toBeGreaterThanOrEqual(44);
    await endSession.click();

    const confirmation = page.getByRole("alertdialog", {
      name: "Terminate tmux session?",
    });
    await expect(confirmation).toBeVisible();
    await expect(confirmation).toContainText(targetSession);
    await expect(confirmation).toContainText("every pane");
    await expect(confirmation.getByRole("button", { name: "Cancel" })).toBeFocused();
    await expect(confirmation.getByRole("button", {
      name: "Terminate session",
    })).toBeInViewport();
    expect(await page.evaluate(() => document.documentElement.scrollWidth <= window.innerWidth))
      .toBe(true);

    await confirmation.getByRole("button", { name: "Terminate session" }).click();

    await expectRoute(
      page,
      `/mux/session/${survivorSession}`,
      [survivorSession],
    );
    await expect(page.locator(".connection-badge")).toContainText("Live", { timeout: 10_000 });
    await expect.poll(() => {
      try {
        execFileSync("tmux", [...tmux, "has-session", "-t", `=${targetSession}`], {
          stdio: "ignore",
        });
        return true;
      } catch {
        return false;
      }
    }).toBe(false);
    expect(workspaceTmuxIdentity(survivorSession)).toBe(survivorIdentity);
  } finally {
    for (const name of [targetSession, survivorSession]) {
      try {
        execFileSync("tmux", [...tmux, "kill-session", "-t", `=${name}`], {
          stdio: "ignore",
        });
      } catch {
        // Cleanup stays scoped to sessions created on the disposable socket.
      }
    }
  }
});

test("light theme persists across dashboard, snippets, overlays, and console", async ({ page }) => {
  await page.setViewportSize({ width: 390, height: 844 });
  await page.goto("/mux/");
  await expect(page.locator(".session-card").first()).toBeVisible();

  const themeToggle = page.getByRole("button", { name: "Light theme" });
  await expect(themeToggle).toHaveAttribute("aria-pressed", "false");
  await expect(themeToggle).not.toHaveAttribute("aria-keyshortcuts");
  const darkToggleBox = await themeToggle.boundingBox();
  expect(darkToggleBox?.width).toBeGreaterThanOrEqual(40);
  expect(darkToggleBox?.height).toBeGreaterThanOrEqual(40);
  await themeToggle.click();
  await expect(themeToggle).toHaveAttribute("aria-pressed", "true");
  const lightToggleBox = await themeToggle.boundingBox();
  expect(lightToggleBox?.width).toBe(darkToggleBox?.width);
  expect(lightToggleBox?.height).toBe(darkToggleBox?.height);
  await expect(page.locator("html")).toHaveAttribute("data-theme", "light");
  await expect(page.locator('meta[name="theme-color"]')).toHaveAttribute("content", "#f4f0e7");
  expect(await page.evaluate(() => window.localStorage.getItem("muxdeck-theme"))).toBe("light");
  expect(await page.evaluate(() => document.documentElement.scrollWidth <= window.innerWidth)).toBe(true);
  await page.screenshot({ path: "artifacts/dashboard-mobile-light.png", fullPage: true });

  await page.getByRole("button", { name: "Snippets", exact: true }).click();
  await expect(page).toHaveURL("/mux/snippets");
  await expect(page.getByRole("button", { name: "Light theme" })).toHaveAttribute("aria-pressed", "true");
  const libraryControls = page.getByLabel("Snippet library controls");
  await libraryControls.getByRole("button", { name: "New folder", exact: true }).click();
  await expect(page.getByRole("dialog", { name: "New folder" })).toBeVisible();
  await expect(page.locator(".snippet-editor-sheet")).toHaveCSS("opacity", "1");
  await expect(page.locator(".snippet-editor-backdrop")).toHaveCSS("opacity", "1");
  expect(await page.evaluate(() => document.documentElement.scrollWidth <= window.innerWidth)).toBe(true);
  await page.screenshot({ path: "artifacts/snippet-editor-mobile-light.png" });
  await page.getByRole("button", { name: "Close snippet editor" }).click();

  await page.getByRole("button", { name: "Sessions", exact: true }).click();
  await page.getByRole("button", { name: `Open ${sessionName}` }).click();
  await expect(page.locator(".connection-badge")).toContainText("Live", { timeout: 10_000 });
  await expect(page.getByRole("button", { name: "Light theme" })).toHaveAttribute("aria-pressed", "true");
  await expect(page.locator(".terminal-stage")).toHaveCSS("background-color", "rgb(251, 250, 245)");
  expect(await page.evaluate(() => document.documentElement.scrollWidth <= window.innerWidth)).toBe(true);
  await page.screenshot({ path: "artifacts/console-mobile-light.png" });

  await page.getByRole("button", { name: "Pane scrollback" }).click();
  await expect(page.getByRole("heading", { name: "Scrollback" })).toBeVisible();
  await expect(page.locator(".history-panel")).toHaveCSS("opacity", "1");
  await expect(page.locator(".history-panel")).toHaveCSS("width", "390px");
  await expect(page.locator(".history-resize-handle")).toBeHidden();
  await expect(page.locator(".history-resize-handle")).toHaveAttribute("tabindex", "-1");
  await expect(page.locator(".history-backdrop")).toHaveCSS("opacity", "1");
  await expect(page.getByRole("button", { name: "Light theme" })).toHaveAttribute("aria-pressed", "true");
  await page.screenshot({ path: "artifacts/history-mobile-light.png" });
  await page.getByRole("button", { name: "Close history" }).click();

  await page.reload({ waitUntil: "domcontentloaded" });
  await expect(page.locator("html")).toHaveAttribute("data-theme", "light");
  await expect(page.locator('meta[name="theme-color"]')).toHaveAttribute("content", "#f4f0e7");
  await expect(page.getByRole("button", { name: "Light theme" })).toHaveAttribute("aria-pressed", "true");
  await page.getByRole("button", { name: "Light theme" }).click();
  await expect(page.locator("html")).toHaveAttribute("data-theme", "dark");
  await expect(page.locator('meta[name="theme-color"]')).toHaveAttribute("content", "#151914");
  expect(await page.evaluate(() => window.localStorage.getItem("muxdeck-theme"))).toBe("dark");
});

test("Grok completion without shortcut hints shows ready and unread until opened", async ({ page, request }) => {
  const grokSession = `${sessionName}-grok-attention`;
  const fakeGrokDir = `/tmp/${grokSession}-bin`;
  const fakeGrok = `${fakeGrokDir}/grok`;
  const outputPipe = `${fakeGrokDir}/output`;
  let writer: number | undefined;
  const composer = "  ╭─────────────────────────╮\r\n  │ ❯                      │\r\n  ╰─────────── grok-4.5 ────╯\r\n";
  const status = async () => {
    const response = await request.get("/mux/api/sessions");
    expect(response.ok()).toBe(true);
    const sessions = (await response.json()).sessions as Array<{
      name: string; agentState: string;
      readyAttention: { latestReadyEvent: number; lastCheckedEvent: number };
    }>;
    return sessions.find((session) => session.name === grokSession);
  };

  try {
    mkdirSync(fakeGrokDir, { recursive: true });
    copyFileSync("/bin/cat", fakeGrok);
    chmodSync(fakeGrok, 0o700);
    execFileSync("mkfifo", [outputPipe]);
    execFileSync("tmux", [...tmux, "new-session", "-d", "-s", grokSession, fakeGrok, outputPipe]);
    writer = openSync(outputPipe, "w");
    writeSync(writer, `\x1b[2J\x1b[H\x1b]0;⠸ - Test notification - grok\x07${composer}  Ctrl+c:cancel\r\n`);
    await expect.poll(async () => (await status())?.agentState).toBe("working");

    await page.setViewportSize({ width: 1440, height: 900 });
    await page.goto(`/mux/session/${sessionName}?tab=${sessionName}&tab=${grokSession}`);
    await page.getByRole("button", { name: "Vertical session tabs" }).click();
    const tab = page.getByRole("tab", { name: new RegExp(`^${grokSession},`) });
    const row = tab.locator("..");
    await expect(tab.locator(".workspace-state-dot.working")).toBeVisible();
    await expect(row).not.toHaveAttribute("data-ready-unchecked");

    // A real Grok 1.0.62 composer can omit both shortcut hints when idle.
    writeSync(writer, `\x1b[2J\x1b[H\x1b]0;Test notification - grok\x07${composer}\r\n  Grok Build  1.0.62\r\n`);
    await expect(tab.locator(".workspace-state-dot.waiting_human")).toBeVisible();
    await expect(row).toHaveAttribute("data-ready-unchecked", "true");
    const attention = (await status())!.readyAttention;
    expect(attention.latestReadyEvent).toBeGreaterThan(attention.lastCheckedEvent);

    for (const theme of ["dark", "light"] as const) {
      if (theme === "light") await page.getByRole("button", { name: "Light theme", exact: true }).click();
      const colors = await tab.evaluate((element) => {
        const dot = element.querySelector(".workspace-state-dot")!;
        const title = element.querySelector(".workspace-tab-title")!;
        const probe = document.createElement("span");
        probe.style.backgroundColor = "var(--amber)";
        element.append(probe);
        const expected = getComputedStyle(probe).backgroundColor;
        probe.remove();
        const titleStyle = getComputedStyle(title);
        return {
          dot: getComputedStyle(dot).backgroundColor, expected,
          title: titleStyle.color, border: titleStyle.borderColor,
          borderWidth: titleStyle.borderTopWidth, weight: titleStyle.fontWeight,
        };
      });
      expect(colors.dot).toBe(colors.expected);
      expect(colors.borderWidth).toBe("1px");
      expect(colors.border).toBe(colors.title);
      expect(colors.weight).toBe("700");
      await page.screenshot({ path: `artifacts/grok-completion-${theme}.png` });
    }

    await tab.click();
    await expect(row).not.toHaveAttribute("data-ready-unchecked");
    await expect.poll(async () => (await status())?.readyAttention.lastCheckedEvent)
      .toBe(attention.latestReadyEvent);
    await page.reload({ waitUntil: "domcontentloaded" });
    await expect(tab.locator(".workspace-state-dot.waiting_human")).toBeVisible();
    await expect(row).not.toHaveAttribute("data-ready-unchecked");
  } finally {
    if (writer !== undefined) closeSync(writer);
    try {
      execFileSync("tmux", [...tmux, "kill-session", "-t", `=${grokSession}`], { stdio: "ignore" });
    } catch { /* The disposable cat process can exit when its pipe closes. */ }
    rmSync(fakeGrokDir, { force: true, recursive: true });
  }
});

test("Grok theme matching stages a reviewed command before writing to tmux", async ({ page }) => {
  const grokSession = `${sessionName}-grok-theme`;
  const fakeGrokDir = `/tmp/${grokSession}-bin`;
  const fakeGrok = `${fakeGrokDir}/grok`;
  mkdirSync(fakeGrokDir, { recursive: true });
  copyFileSync("/bin/cat", fakeGrok);
  chmodSync(fakeGrok, 0o700);
  execFileSync("tmux", [
    ...tmux,
    "new-session",
    "-d",
    "-s",
    grokSession,
    fakeGrok,
  ]);

  try {
    await page.setViewportSize({ width: 390, height: 844 });
    await page.goto(`/mux/session/${encodeURIComponent(grokSession)}`);
    await expect(page.locator(".connection-badge")).toContainText("Live", {
      timeout: 10_000,
    });
    const terminalBefore = workspaceTmuxContentSnapshot(grokSession);

    await page.getByRole("button", { name: "Light theme" }).click();
    await expect(page.locator("html")).toHaveAttribute("data-theme", "light");
    expect(workspaceTmuxContentSnapshot(grokSession)).toBe(terminalBefore);

    await page.getByRole("button", {
      name: "Stage grokday theme command for Grok",
    }).click();
    await expect(page.getByRole("textbox", { name: "Staged input" }))
      .toHaveValue("/theme grokday");
    await expect(page.getByRole("main")).toHaveAttribute("data-mobile-focus", "input");
    expect(workspaceTmuxContentSnapshot(grokSession)).toBe(terminalBefore);

    await page.getByRole("button", { name: "Send + Enter" }).click();
    await expect.poll(() => workspaceTmuxContentSnapshot(grokSession))
      .toContain("/theme grokday");
  } finally {
    try {
      execFileSync("tmux", [...tmux, "kill-session", "-t", `=${grokSession}`], {
        stdio: "ignore",
      });
    } catch {
      // Cleanup stays scoped to the disposable Playwright tmux server.
    }
    rmSync(fakeGrokDir, { force: true, recursive: true });
  }
});

test("shareable dashboard URL restores ordered sorting and fits narrow screens", async ({ page }) => {
  await page.setViewportSize({ width: 700, height: 900 });
  await page.goto("/mux/?view=list&group=state&sort=state-change,tmux-name");
  await expect(page.locator(".session-card").first()).toBeVisible();
  await expect(page.getByRole("button", { name: "List", exact: true })).toHaveAttribute("aria-pressed", "true");
  await expect(page.getByRole("button", { name: "Group State / attention" })).toHaveAttribute("aria-pressed", "true");
  await expect(page.locator(".sort-priority-chip")).toHaveText([
    /01State changednewest first/,
    /02Tmux nameA-Z/,
  ]);
  const narrowThemeToggle = page.getByRole("button", { name: "Light theme" });
  await expect(narrowThemeToggle).toBeVisible();
  const narrowThemeToggleBox = await narrowThemeToggle.boundingBox();
  expect(narrowThemeToggleBox?.width).toBe(40);
  expect(narrowThemeToggleBox?.height).toBeGreaterThanOrEqual(40);
  await expect(page.locator(".dashboard-header-tools .server-pulse")).toBeHidden();
  await page.reload();
  await expect(page.locator(".sort-priority-chip")).toHaveText([
    /01State changednewest first/,
    /02Tmux nameA-Z/,
  ]);

  const rowMain = page.locator(".session-row .session-card-main").first();
  await expect(rowMain).toBeVisible();
  expect(await rowMain.evaluate((element) => element.scrollWidth <= element.clientWidth)).toBe(true);
  expect(await page.evaluate(() => document.documentElement.scrollWidth <= window.innerWidth)).toBe(true);

  await expect(page.locator(".state-group-header").getByRole("heading", { name: "Other" })).toBeVisible();
  await page.getByRole("button", { name: "Group State / attention" }).click();
  await expect(page).toHaveURL(/\/mux\/\?view=list&sort=state-change,tmux-name$/);
  await expect(page.locator(".state-change-time")).toContainText("state");

  await page.getByRole("combobox", { name: "Add sort criterion" }).selectOption("title");
  await expect(page).toHaveURL(/sort=state-change,tmux-name,title$/);
  await page.getByRole("button", { name: "Move Title earlier" }).click();
  await expect(page).toHaveURL(/sort=state-change,title,tmux-name$/);
  await page.getByRole("button", { name: "Remove State changed sort" }).click();
  await expect(page.locator(".sort-priority-chip")).toHaveText([
    /01TitleA-Z/,
    /02Tmux nameA-Z/,
  ]);
  await expect(page).toHaveURL(/sort=title,tmux-name$/);

  await page.setViewportSize({ width: 320, height: 900 });
  expect(await page.evaluate(() => document.documentElement.scrollWidth <= window.innerWidth)).toBe(true);
  const sortBuilderFits = await page.locator(".sort-builder").evaluate((element) => {
    return element.scrollWidth <= element.clientWidth;
  });
  expect(sortBuilderFits).toBe(true);
});

test("session tags persist, search, group, include, and reverse-filter through the URL", async ({
  page,
  request,
}) => {
  const reviewSession = `${sessionName}-tag-review`;
  execFileSync("tmux", [
    ...tmux,
    "new-session",
    "-d",
    "-s",
    reviewSession,
    "bash",
    "--noprofile",
    "--norc",
  ]);
  const primaryBefore = workspaceTmuxContentSnapshot(sessionName);
  const reviewBefore = workspaceTmuxContentSnapshot(reviewSession);

  try {
    const reviewTags = await request.put("/mux/api/session-tags", {
      data: { session: reviewSession, tags: ["review"] },
    });
    expect(reviewTags.ok()).toBe(true);

    await page.setViewportSize({ width: 390, height: 844 });
    await page.goto("/mux/");
    await expect(page.getByRole("button", {
      name: `Open ${sessionName}`,
      exact: true,
    })).toBeVisible();
    await page.getByRole("button", {
      name: `Edit title and tags for ${sessionName}`,
      exact: true,
    }).click();
    const detailsDialog = page.getByRole("dialog", { name: "Edit title and tags" });
    await detailsDialog.getByText("Work", { exact: true }).click();
    await detailsDialog.getByText("Urgent", { exact: true }).click();
    await page.getByRole("button", { name: "Save details" }).click();
    await expect(page.getByRole("dialog", { name: "Edit title and tags" })).toBeHidden();
    const primaryCard = page.getByRole("button", {
      name: `Open ${sessionName}`,
      exact: true,
    });
    await expect(primaryCard.locator(".session-tag-list")).toContainText("Work");
    await expect(primaryCard.locator(".session-tag-list")).toContainText("Urgent");

    await page.reload();
    await expect(primaryCard.locator(".session-tag-list")).toContainText("Work");
    await page.getByRole("button", { name: /^Add Work include filter,/ }).click();
    await expect(page).toHaveURL("/mux/?tag=work");
    await expect(primaryCard).toBeVisible();
    await expect(page.getByRole("button", {
      name: `Open ${reviewSession}`,
      exact: true,
    })).toBeHidden();

    const excludeMode = page.getByRole("button", { name: "Exclude matches" });
    const excludeBox = await excludeMode.boundingBox();
    expect(excludeBox?.height).toBeGreaterThanOrEqual(44 - CSS_PIXEL_TOLERANCE);
    await excludeMode.click();
    await expect(page).toHaveURL("/mux/?not-tag=work");
    await expect(primaryCard).toBeHidden();
    const reviewCard = page.getByRole("button", {
      name: `Open ${reviewSession}`,
      exact: true,
    });
    await expect(reviewCard).toBeVisible();

    await reviewCard.click();
    await expectRoute(page, `/mux/session/${reviewSession}`, [reviewSession], {
      "not-tag": "work",
    });
    await page.goBack();
    await expectRoute(page, "/mux/", [reviewSession], { "not-tag": "work" });
    await expect(reviewCard).toBeVisible();
    await page.goForward();
    await expectRoute(page, `/mux/session/${reviewSession}`, [reviewSession], {
      "not-tag": "work",
    });
    await page.goBack();
    await expectRoute(page, "/mux/", [reviewSession], { "not-tag": "work" });

    await page.getByRole("button", { name: "Clear tag filters" }).click();
    await page.getByLabel("Find a session").fill("urgent");
    await expect(page).toHaveURL("/mux/?q=urgent&tab=" + encodeURIComponent(reviewSession));
    await expect(primaryCard).toBeVisible();
    await expect(reviewCard).toBeHidden();
    await page.getByRole("button", { name: "Clear search" }).click();
    await page.getByRole("button", { name: "Group Tags / labels" }).click();
    await expect(page.getByRole("heading", { name: "Work", exact: true })).toBeVisible();
    await expect(page.getByRole("heading", { name: "Review", exact: true })).toBeVisible();
    await expect(page.getByRole("heading", { name: "Urgent", exact: true })).toBeVisible();
    await expect(page.getByRole("button", {
      name: `Open ${sessionName}`,
      exact: true,
    })).toHaveCount(2);

    await page.setViewportSize({ width: 320, height: 844 });
    expect(await page.evaluate(() => document.documentElement.scrollWidth <= window.innerWidth))
      .toBe(true);
    expect(workspaceTmuxContentSnapshot(sessionName)).toBe(primaryBefore);
    expect(workspaceTmuxContentSnapshot(reviewSession)).toBe(reviewBefore);
  } finally {
    for (const name of [sessionName, reviewSession]) {
      await request.put("/mux/api/session-tags", {
        data: { session: name, tags: [] },
      }).catch(() => undefined);
    }
    try {
      execFileSync("tmux", [...tmux, "kill-session", "-t", `=${reviewSession}`], {
        stdio: "ignore",
      });
    } catch {
      // Cleanup stays scoped to the test's disposable tmux server.
    }
  }
});

test("dashboard query survives new-window and same-window console navigation", async ({ page }) => {
  const dashboardUrl = `/mux/?q=${encodeURIComponent(sessionName)}&kind=shells&state=other&view=list&group=state&sort=state,tmux-name`;
  const dashboardQuery = {
    q: sessionName,
    kind: "shells",
    state: "other",
    view: "list",
    group: "state",
    sort: "state,tmux-name",
  };
  await page.goto(dashboardUrl);
  await expect(page.getByRole("button", {
    name: `Open ${sessionName}`,
    exact: true,
  })).toBeVisible();
  await expect(page.getByLabel("Find a session")).toHaveValue(sessionName);
  await expect(page.getByRole("button", { name: "shells", exact: true })).toHaveAttribute("aria-pressed", "true");
  await expect(page.getByRole("button", { name: /Other/ })).toHaveAttribute("aria-pressed", "true");

  const newWindowLink = page.getByRole("link", {
    name: `Open ${sessionName} in new window`,
    exact: true,
  });
  await expect(newWindowLink).toHaveAttribute("target", "_blank");
  const [newWindow] = await Promise.all([
    page.waitForEvent("popup"),
    newWindowLink.click(),
  ]);
  await expectRoute(
    newWindow,
    `/mux/session/${sessionName}`,
    [sessionName],
    dashboardQuery,
  );
  await expect(newWindow.getByRole("button", { name: "Back to sessions" })).toBeVisible();
  await expect(page).toHaveURL(dashboardUrl);
  await newWindow.close();

  await page.getByRole("button", { name: `Open ${sessionName}`, exact: true }).click();
  await expectRoute(page, `/mux/session/${sessionName}`, [sessionName], dashboardQuery);
  await page.goBack();
  await expectRoute(page, "/mux/", [sessionName], dashboardQuery);
  await expect(page.getByLabel("Find a session")).toHaveValue(sessionName);
  await page.goForward();
  await expect(page.getByRole("button", { name: "Back to sessions" })).toBeVisible();
  await expectRoute(page, `/mux/session/${sessionName}`, [sessionName], dashboardQuery);
  await page.getByRole("button", { name: "Back to sessions" }).click();
  await expectRoute(page, "/mux/", [sessionName], dashboardQuery);

  await page.goto(`/mux/session/${sessionName}?kind=shells&view=list&sort=title,tmux-name`);
  await expectRoute(page, `/mux/session/${sessionName}`, [sessionName], {
    kind: "shells",
    view: "list",
    sort: "title,tmux-name",
  });
  await page.getByRole("button", { name: "Back to sessions" }).click();
  await expectRoute(page, "/mux/", [sessionName], {
    kind: "shells",
    view: "list",
    sort: "title,tmux-name",
  });
  await expect(page.getByRole("button", { name: "List", exact: true })).toHaveAttribute("aria-pressed", "true");
});

test("new session creation preserves SPA tabs and isolates a new browser window", async ({ page }) => {
  test.setTimeout(60_000);
  const createdSessions: string[] = [];
  let popup: Page | null = null;
  const dashboardQuery = { kind: "shells", view: "list" };
  const requestedSessionName = `${sessionName}-named-#{pid}`;
  const workspaceRoot = `/tmp/${sessionName}-new-session-workspace`;
  const workingDirectory = `${workspaceRoot}/acme/backend`;
  mkdirSync(workingDirectory, { recursive: true });

  const createdSessionName = async (target: Page): Promise<string> => {
    await expect.poll(() => new URL(target.url()).pathname).toMatch(/^\/mux\/session\/[^/]+$/);
    return decodeURIComponent(new URL(target.url()).pathname.replace("/mux/session/", ""));
  };

  try {
    await page.setViewportSize({ width: 390, height: 844 });
    await page.goto("/mux/?kind=shells&view=list");
    await expect(page.getByRole("button", { name: `Open ${sessionName}`, exact: true })).toBeVisible();

    const primaryAction = page.getByRole("button", { name: "New session", exact: true });
    const windowAction = page.getByRole("link", { name: "Open new session in new window" });
    for (const action of [primaryAction, windowAction]) {
      const box = await action.boundingBox();
      expect(box?.height).toBeGreaterThanOrEqual(48);
    }
    expect(await page.evaluate(() => document.documentElement.scrollWidth <= window.innerWidth))
      .toBe(true);

    // Seed this browser page with one real quick tab before opening the synthetic creation tab.
    await page.getByRole("button", { name: `Open ${sessionName}`, exact: true }).click();
    await expect(page.locator(".connection-badge")).toContainText("Live", { timeout: 10_000 });
    await page.getByRole("button", { name: "Back to sessions" }).click();
    await expectRoute(page, "/mux/", [sessionName], dashboardQuery);

    const isolatedHref = new URL(
      await page.getByRole("link", { name: "Open new session in new window" }).getAttribute("href")
        || "",
      page.url(),
    );
    expect(isolatedHref.pathname).toBe("/mux/sessions/new");
    expect(isolatedHref.searchParams.getAll("tab")).toEqual([]);

    await page.getByRole("button", { name: "New session", exact: true }).click();
    await expectRoute(page, "/mux/sessions/new", [sessionName], dashboardQuery);
    const creationTab = page.getByRole("tab", { name: "New session, not created yet" });
    await expect(creationTab).toHaveAttribute("aria-selected", "true");
    await expect(page.getByRole("heading", { name: "Start a new session." })).toBeFocused();
    await expect(page.locator(".new-session-card")).toHaveCSS("opacity", "1");
    const nameInput = page.getByRole("textbox", { name: /tmux session name/i });
    const directoryInput = page.getByRole("textbox", { name: /starting directory/i });
    await expect(nameInput).toHaveAttribute("maxlength", "256");
    await expect(directoryInput).toHaveValue("");
    const discoveredWorkspace = page.getByRole("button", {
      name: `Use workspace ${process.cwd()}`,
      exact: true,
    });
    await expect(discoveredWorkspace).toBeVisible();
    await expect(discoveredWorkspace).toContainText("LIVE NOW");
    await discoveredWorkspace.click();
    await expect(directoryInput).toHaveValue(process.cwd());
    await page.getByRole("button", { name: "Use home" }).click();
    expect(await page.evaluate(() => document.documentElement.scrollWidth <= window.innerWidth))
      .toBe(true);
    await page.screenshot({ path: "artifacts/new-session-mobile.png", fullPage: true });
    await page.setViewportSize({ width: 320, height: 844 });
    expect(await page.evaluate(() => document.documentElement.scrollWidth <= window.innerWidth))
      .toBe(true);
    for (const action of ["Create session", "Cancel"]) {
      const box = await page.getByRole("button", { name: action }).boundingBox();
      expect(box?.height).toBeGreaterThanOrEqual(48);
    }
    await page.setViewportSize({ width: 390, height: 844 });

    await directoryInput.fill("/tmp");
    await page.getByRole("button", { name: "Save path" }).click();
    await expect(page.getByRole("button", { name: "Use workspace /tmp", exact: true }))
      .toBeVisible();
    await page.getByRole("button", {
      name: "Remove workspace /tmp from suggestions",
    }).click();
    await expect(page.getByRole("button", { name: "Use workspace /tmp", exact: true }))
      .toHaveCount(0);

    await directoryInput.fill(workingDirectory);
    await page.getByRole("button", { name: "Save path" }).click();
    const savedWorkspace = page.getByRole("button", {
      name: `Use workspace ${workingDirectory}`,
      exact: true,
    });
    await expect(savedWorkspace).toHaveAttribute("aria-pressed", "true");
    await page.getByRole("button", { name: "Use home" }).click();
    await expect(directoryInput).toHaveValue("");
    await savedWorkspace.click();
    await expect(directoryInput).toHaveValue(workingDirectory);

    await nameInput.fill(requestedSessionName);
    await page.getByRole("button", { name: "Create session" }).click();
    const createdInSpa = await createdSessionName(page);
    expect(createdInSpa).toBe(requestedSessionName);
    createdSessions.push(createdInSpa);
    await expectRoute(
      page,
      `/mux/session/${encodeURIComponent(createdInSpa)}`,
      [sessionName, createdInSpa],
      dashboardQuery,
    );
    await expect(page.locator(".connection-badge")).toContainText("Live", { timeout: 10_000 });
    const createdPath = execFileSync(
      "tmux",
      [
        ...tmux,
        "list-panes",
        "-t",
        `=${createdInSpa}`,
        "-F",
        "#{pane_current_path}",
      ],
      { encoding: "utf8" },
    ).trim();
    expect(createdPath).toBe(workingDirectory);

    await page.setViewportSize({ width: 1440, height: 900 });
    const quickActions = page.getByRole("group", { name: "New session actions" });
    const quickSession = quickActions.getByRole("button", {
      name: "Quick new temporary session",
    });
    await expect(quickSession).toHaveAttribute(
      "title", "Quick temporary session from workspace memory (Ctrl+Shift+Z, then K)",
    );
    await page.keyboard.press("Control+Shift+Z");
    await expect(page.getByRole("dialog", { name: "Keyboard shortcuts" })).toBeVisible();
    await page.keyboard.press("k");
    await expect.poll(() => (
      decodeURIComponent(new URL(page.url()).pathname.replace("/mux/session/", ""))
    )).toMatch(/^backend--acme--[0-9a-f]{8}$/);
    const createdQuick = await createdSessionName(page);
    expect(createdQuick).toMatch(/^backend--acme--[0-9a-f]{8}$/);
    createdSessions.push(createdQuick);
    await expectRoute(
      page,
      `/mux/session/${encodeURIComponent(createdQuick)}`,
      [sessionName, createdInSpa, createdQuick],
      dashboardQuery,
    );
    const quickPath = execFileSync(
      "tmux",
      [
        ...tmux,
        "list-panes",
        "-t",
        `=${createdQuick}`,
        "-F",
        "#{pane_current_path}",
      ],
      { encoding: "utf8" },
    ).trim();
    expect(quickPath).toBe(workingDirectory);

    await page.getByRole("button", { name: "Back to sessions" }).click();
    await expectRoute(
      page,
      "/mux/",
      [sessionName, createdInSpa, createdQuick],
      dashboardQuery,
    );

    const [openedPopup] = await Promise.all([
      page.waitForEvent("popup"),
      page.getByRole("link", { name: "Open new session in new window" }).click(),
    ]);
    popup = openedPopup;
    await expectRoute(openedPopup, "/mux/sessions/new", [], dashboardQuery);
    await expect(openedPopup.getByRole("button", {
      name: `Use workspace ${workingDirectory}`,
      exact: true,
    })).toBeVisible();
    await expectRoute(
      page,
      "/mux/",
      [sessionName, createdInSpa, createdQuick],
      dashboardQuery,
    );

    await openedPopup.getByRole("button", {
      name: `Use workspace ${workingDirectory}`,
      exact: true,
    }).click();
    await openedPopup.getByRole("button", { name: "Create session" }).click();
    const createdInWindow = await createdSessionName(openedPopup);
    expect(createdInWindow).toMatch(/^backend--acme--[0-9a-f]{8}$/);
    expect(createdInWindow).not.toBe(createdQuick);
    createdSessions.push(createdInWindow);
    await expectRoute(
      openedPopup,
      `/mux/session/${encodeURIComponent(createdInWindow)}`,
      [createdInWindow],
      dashboardQuery,
    );
    await expect(openedPopup.locator(".connection-badge")).toContainText("Live", { timeout: 10_000 });
    await expectRoute(
      page,
      "/mux/",
      [sessionName, createdInSpa, createdQuick],
      dashboardQuery,
    );
  } finally {
    if (popup && !popup.isClosed()) await popup.close();
    for (const createdSession of createdSessions) {
      try {
        execFileSync("tmux", [...tmux, "kill-session", "-t", `=${createdSession}`], {
          stdio: "ignore",
        });
      } catch {
        // Cleanup stays scoped to sessions created on this test's disposable socket.
      }
    }
    rmSync(workspaceRoot, { recursive: true, force: true });
  }
});

test("desktop Copy sibling creates the next numbered session in the active directory", async ({ page }) => {
  const sourceSession = `${sessionName}-copy-source`;
  const tailSession = `${sourceSession}-tail`;
  const collisionSessions = [`${sourceSession}_1`, `${sourceSession}_2`];
  const copiedSession = `${sourceSession}_3`;
  const workingDirectory = `/tmp/${sourceSession}-cwd`;
  const createdSessions = [sourceSession, tailSession, ...collisionSessions, copiedSession];
  mkdirSync(workingDirectory, { recursive: true });

  try {
    execFileSync("tmux", [
      ...tmux,
      "new-session",
      "-d",
      "-s",
      sourceSession,
      "-c",
      workingDirectory,
      "bash",
      "--noprofile",
      "--norc",
    ]);
    for (const name of collisionSessions) {
      execFileSync("tmux", [
        ...tmux,
        "new-session",
        "-d",
        "-s",
        name,
        "bash",
        "--noprofile",
        "--norc",
      ]);
    }
    execFileSync("tmux", [
      ...tmux,
      "new-session",
      "-d",
      "-s",
      tailSession,
      "bash",
      "--noprofile",
      "--norc",
    ]);

    await page.setViewportSize({ width: 390, height: 844 });
    await page.goto(
      `/mux/session/${encodeURIComponent(sourceSession)}`
      + `?tab=${encodeURIComponent(sourceSession)}`
      + `&tab=${encodeURIComponent(tailSession)}`,
    );
    await expect(page.locator(".connection-badge")).toContainText("Live", {
      timeout: 10_000,
    });
    const copyNew = page.getByRole("button", { name: "Copy sibling session", exact: true });
    await expect(copyNew).toBeHidden();
    await page.keyboard.press("Control+Shift+M");
    await expectRoute(
      page,
      `/mux/session/${sourceSession}`,
      [sourceSession, tailSession],
    );
    await page.keyboard.press("Control+Shift+B");
    await expectRoute(
      page,
      `/mux/session/${sourceSession}`,
      [sourceSession, tailSession],
    );
    expect(() => execFileSync(
      "tmux",
      [...tmux, "has-session", "-t", `=${copiedSession}`],
      { stdio: "ignore" },
    )).toThrow();

    await page.setViewportSize({ width: 1440, height: 900 });
    await expect(copyNew).toBeVisible();
    await expect(copyNew).toHaveAttribute("aria-keyshortcuts", "Control+Shift+M");
    await copyNew.click();

    await expectRoute(
      page,
      `/mux/session/${copiedSession}`,
      [sourceSession, copiedSession, tailSession],
    );
    await expect(page.locator(".connection-badge")).toContainText("Live", {
      timeout: 10_000,
    });
    await expect(page.getByRole("tab", { name: new RegExp(copiedSession) }))
      .toHaveAttribute("aria-selected", "true");
    const copiedPath = execFileSync(
      "tmux",
      [
        ...tmux,
        "list-panes",
        "-t",
        `=${copiedSession}`,
        "-F",
        "#{pane_current_path}",
      ],
      { encoding: "utf8" },
    ).trim();
    expect(copiedPath).toBe(workingDirectory);
  } finally {
    for (const name of createdSessions) {
      try {
        execFileSync("tmux", [...tmux, "kill-session", "-t", `=${name}`], {
          stdio: "ignore",
        });
      } catch {
        // Cleanup stays scoped to sessions created on this disposable socket.
      }
    }
    rmSync(workingDirectory, { recursive: true, force: true });
  }
});

test("tab bar opens and cancels New session without a dashboard round trip", async ({ page }) => {
  await page.setViewportSize({ width: 1280, height: 800 });
  await page.goto(
    `/mux/session/${encodeURIComponent(sessionName)}?kind=shells&tab=${encodeURIComponent(sessionName)}`,
  );
  await expect(page.locator(".connection-badge")).toContainText("Live", { timeout: 10_000 });
  await expectRoute(page, `/mux/session/${sessionName}`, [sessionName], { kind: "shells" });

  const historyLength = await page.evaluate(() => window.history.length);
  const newSessionButton = page.getByRole("button", { name: "New session", exact: true });
  await expect(newSessionButton).toBeVisible();
  await expect(newSessionButton).toBeEnabled();
  await expect(newSessionButton).toHaveAttribute("aria-keyshortcuts", "Control+Shift+B");
  await page.keyboard.press("Control+Shift+B");

  await expectRoute(page, "/mux/sessions/new", [sessionName], { kind: "shells" });
  await expect(newSessionButton).toBeDisabled();
  expect(await page.evaluate(() => window.history.length)).toBe(historyLength);

  await page.getByRole("button", { name: "Cancel" }).click();
  await expectRoute(page, `/mux/session/${sessionName}`, [sessionName], { kind: "shells" });
  expect(await page.evaluate(() => window.history.length)).toBe(historyLength);
  await expect(page.getByRole("tab", { name: new RegExp(sessionName) })).toBeFocused();

  await newSessionButton.click();
  await page.getByRole("button", { name: "Close New session tab" }).click();
  await expectRoute(page, `/mux/session/${sessionName}`, [sessionName], { kind: "shells" });
  await expect(page.getByRole("tab", { name: new RegExp(sessionName) })).toBeFocused();
});

test("desktop scrollback width is adjustable for the current browser tab", async ({ page }, testInfo) => {
  await page.setViewportSize({ width: 1440, height: 900 });
  await page.goto(`/mux/session/${sessionName}`);
  await expect(page.getByRole("button", { name: "Pane scrollback" })).toBeEnabled();
  await page.getByRole("button", { name: "Pane scrollback" }).click();

  const panel = page.locator(".history-panel");
  const resizeHandle = page.getByRole("separator", {
    name: "Resize scrollback panel",
  });
  await expect(panel).toHaveCSS("width", "680px");
  await expect(resizeHandle).toHaveAttribute("aria-valuenow", "680");

  for (const percent of [50, 75, 100]) {
    const preset = page.getByRole("button", { name: `${percent}% width`, exact: true });
    await preset.click();
    await expect(panel).toHaveCSS("width", `${1440 * percent / 100}px`);
    await expect(preset).toHaveAttribute("aria-pressed", "true");
  }
  expect((await panel.boundingBox())?.x).toBe(0);
  await page.screenshot({ path: testInfo.outputPath("history-full-width-dark.png"), animations: "disabled" });
  await page.evaluate(() => window.dispatchEvent(new Event("muxdeck:toggle-theme")));
  await page.getByRole("button", { name: "50% width", exact: true }).click();
  await expect(panel).toHaveCSS("width", "720px");
  await page.screenshot({ path: testInfo.outputPath("history-half-width-light.png"), animations: "disabled" });
  await page.evaluate(() => window.dispatchEvent(new Event("muxdeck:toggle-theme")));
  await page.getByRole("button", { name: "Restore previous width", exact: true }).click();
  await expect(panel).toHaveCSS("width", "680px");

  const handleBox = await resizeHandle.boundingBox();
  if (!handleBox) throw new Error("Scrollback resize handle has no bounding box");
  expect(handleBox.width).toBeGreaterThanOrEqual(44);
  await resizeHandle.hover({
    position: { x: handleBox.width / 2, y: handleBox.height / 2 },
  });
  const activeHandleBox = await resizeHandle.boundingBox();
  if (!activeHandleBox) throw new Error("Scrollback resize handle moved out of view");
  const startX = activeHandleBox.x + activeHandleBox.width / 2;
  const startY = activeHandleBox.y + activeHandleBox.height / 2;
  await page.mouse.move(startX, startY);
  await page.mouse.down();
  await expect(page.locator("html")).toHaveClass(/history-resizing/);
  await page.mouse.move(startX - 140, startY, { steps: 4 });
  await page.mouse.up();
  await expect(page.locator("html")).not.toHaveClass(/history-resizing/);
  await expect(panel).toHaveCSS("width", "820px");
  await expect(resizeHandle).toHaveAttribute("aria-valuenow", "820");

  await resizeHandle.press("Shift+ArrowRight");
  await expect(panel).toHaveCSS("width", "756px");
  await page.screenshot({ path: "artifacts/history-desktop-resized.png" });
  await page.getByRole("button", { name: "Close history" }).click();
  await page.getByRole("button", { name: "Pane scrollback" }).click();
  await expect(panel).toHaveCSS("width", "756px");

  await page.getByRole("button", { name: "Close history" }).click();
  await page.getByRole("button", { name: "Back to sessions" }).click();
  await page.getByRole("button", { name: `Open ${sessionName}`, exact: true }).click();
  await page.getByRole("button", { name: "Pane scrollback" }).click();
  await expect(panel).toHaveCSS("width", "756px");
  expect(await page.evaluate(() => document.documentElement.scrollWidth <= window.innerWidth)).toBe(true);

  await page.getByRole("button", { name: "Close history" }).click();
  await page.reload({ waitUntil: "domcontentloaded" });
  await expect(page.getByRole("button", { name: "Pane scrollback" })).toBeEnabled();
  await page.getByRole("button", { name: "Pane scrollback" }).click();
  await expect(panel).toHaveCSS("width", "680px");
  await page.setViewportSize({ width: 700, height: 900 });
  await page.getByRole("button", { name: "50% width", exact: true }).click();
  await expect(panel).toHaveCSS("width", "360px");
  await expect(page.getByRole("button", { name: "Close history" })).toBeInViewport();
  expect(await panel.evaluate((element) => element.scrollWidth <= element.clientWidth)).toBe(true);
  await page.setViewportSize({ width: 390, height: 844 });
  await expect(panel).toHaveCSS("width", "390px");
  await expect(page.getByRole("group", { name: "History window width" })).toHaveCount(0);
  await page.keyboard.press("Escape");
  await expect(panel).toHaveCount(0);
});

for (const viewport of [{ width: 1440, height: 900 }, { width: 390, height: 844 }]) {
  test(`scrollback automatically loads older lines without moving the reader at ${viewport.width}px`, async ({ page }, testInfo) => {
    if (!socketName.startsWith("muxdeck-playwright-")) throw new Error("History paging requires the disposable Playwright socket");
    const name = `${sessionName}-history-paging-${viewport.width}`;
    execFileSync("tmux", [...tmux, "new-session", "-d", "-s", name, "bash", "--noprofile", "--norc"]);
    const historyPaneId = execFileSync("tmux", [...tmux, "list-panes", "-t", `=${name}`, "-F", "#{pane_id}"], { encoding: "utf8" }).trim();
    let releaseOlder!: () => void;
    const firstOlderPage = new Promise<void>((resolve) => { releaseOlder = resolve; });
    const olderRequests: string[] = [];
    const inputFrames: string[] = [];
    page.on("websocket", (socket) => {
      if (!socket.url().includes("/ws/terminal")) return;
      socket.on("framesent", ({ payload }) => {
        if (typeof payload === "string") {
          try { if (JSON.parse(payload).type === "resize") return; } catch { /* Raw input remains an input frame. */ }
        }
        inputFrames.push(String(payload));
      });
    });
    try {
      execFileSync("tmux", [...tmux, "send-keys", "-t", historyPaneId,
        "for muxdeck_history_row in {1..620}; do printf 'AUTO_HISTORY_%04d\\n' \"$muxdeck_history_row\"; done", "Enter"]);
      await expect.poll(() => execFileSync("tmux", [...tmux, "capture-pane", "-p", "-t", historyPaneId], { encoding: "utf8" }))
        .toContain("AUTO_HISTORY_0620");
      const paneMode = () => execFileSync("tmux", [...tmux, "display-message", "-p", "-t", historyPaneId, "#{pane_mode}:#{pane_pid}"], { encoding: "utf8" }).trim();
      const originalMode = paneMode();
      await page.route("**/api/history/*", async (route) => {
        olderRequests.push(route.request().url());
        if (olderRequests.length === 1) await firstOlderPage;
        await route.continue();
      });
      await page.setViewportSize(viewport);
      await page.goto(`/mux/session/${name}?tab=${name}`);
      await page.evaluate(() => document.fonts.ready);
      await page.getByRole("button", { name: "Pane scrollback", exact: true }).click();
      const history = page.getByRole("region", { name: "Captured terminal history" });
      const output = history.locator("pre");
      await expect(output).toContainText("AUTO_HISTORY_0620");
      await expect(output).not.toContainText("AUTO_HISTORY_0001");
      expect(olderRequests).toHaveLength(0);
      const framesBeforePaging = [...inputFrames];
      const anchor = (await output.textContent())!.split("\n")[0];
      await history.evaluate((element) => { element.scrollTop = 100; });
      await expect.poll(() => olderRequests.length).toBe(1);
      await expect(history.getByRole("status")).toHaveText("Loading older lines…");
      // Movement while the request is pending should also survive prepending.
      await history.evaluate((element) => { element.scrollTop = 80; });
      const anchorBefore = await output.evaluate((element) => element.getBoundingClientRect().top);
      releaseOlder();
      await expect.poll(async () => (await output.textContent())!.split("\n").length).toBeGreaterThan(250);
      const anchorAfter = await output.evaluate((element, text) => {
        const lines = element.textContent!.split("\n");
        const bounds = element.getBoundingClientRect();
        return bounds.top + lines.indexOf(text) * bounds.height / lines.length;
      }, anchor);
      expect(Math.abs(anchorAfter - anchorBefore)).toBeLessThan(1);
      expect(olderRequests).toHaveLength(1);

      await history.evaluate((element) => { element.scrollTop = 0; });
      await expect(history.getByRole("status")).toHaveText("Beginning of captured history");
      await expect(output).toContainText("AUTO_HISTORY_0001");
      expect(olderRequests).toHaveLength(2);
      expect(new Set(olderRequests).size).toBe(2);
      await history.evaluate((element) => { element.scrollTop = 0; element.dispatchEvent(new Event("scroll")); });
      await expect(history.getByRole("button", { name: "Load older lines", exact: true })).toHaveCount(0);
      expect(olderRequests).toHaveLength(2);
      expect(inputFrames).toEqual(framesBeforePaging);
      expect(paneMode()).toBe(originalMode);
      await page.screenshot({ path: testInfo.outputPath(`history-auto-load-${viewport.width}.png`), animations: "disabled" });
    } finally {
      releaseOlder();
      execFileSync("tmux", [...tmux, "kill-session", "-t", `=${name}`]);
    }
  });
}

test("terminal HTTP links require Ctrl-click and do not send a mouse frame", async ({ page }) => {
  test.setTimeout(45_000);
  const uri = "https://example.test/muxdeck-link-check";
  await page.setViewportSize({ width: 1440, height: 900 });
  await page.goto(`/mux/session/${sessionName}?tab=${encodeURIComponent(sessionName)}`);
  await expect(page.locator(".connection-badge")).toContainText("Live", {
    timeout: 10_000,
  });
  await page.evaluate(() => {
    const terminalFrames: number[][] = [];
    const openedLinks: unknown[][] = [];
    const nativeSend = WebSocket.prototype.send;
    WebSocket.prototype.send = function send(data) {
      if (this.url.includes("/ws/terminal")) {
        if (data instanceof ArrayBuffer) {
          terminalFrames.push([...new Uint8Array(data)]);
        } else if (ArrayBuffer.isView(data)) {
          terminalFrames.push([
            ...new Uint8Array(data.buffer, data.byteOffset, data.byteLength),
          ]);
        }
      }
      return nativeSend.call(this, data);
    };
    window.open = ((...args: unknown[]) => {
      openedLinks.push(args);
      return null;
    }) as typeof window.open;
    Object.defineProperties(window, {
      __muxdeckLinkTerminalFrames: { value: terminalFrames },
      __muxdeckOpenedTerminalLinks: { value: openedLinks },
    });
  });

  try {
    execFileSync("tmux", [
      ...tmux,
      "send-keys",
      "-t",
      paneId,
      "-l",
      `printf '\\033[2J\\033[H\\033[?1000h%s\\n' '${uri}'`,
    ]);
    execFileSync("tmux", [...tmux, "send-keys", "-t", paneId, "Enter"]);
    await expect.poll(() => workspaceTmuxContentSnapshot(sessionName)).toContain(uri);

    const terminalScreen = page.locator(".terminal-host .xterm-screen");
    const screenBox = await terminalScreen.boundingBox();
    expect(screenBox).not.toBeNull();
    const cellWidth = screenBox!.width / workspacePaneWidth(sessionName);
    const cellHeight = screenBox!.height / workspacePaneHeight(sessionName);
    const linkX = screenBox!.x + (cellWidth * 12);
    const linkY = screenBox!.y + (cellHeight / 2);
    await page.mouse.move(linkX, linkY);
    await expect(page.locator(".terminal-host .xterm")).toHaveAttribute(
      "title",
      `Ctrl+click to open ${uri}`,
    );

    await page.keyboard.down("Control");
    const framesBeforeClick = await page.evaluate(() => (
      window as Window & { __muxdeckLinkTerminalFrames: number[][] }
    ).__muxdeckLinkTerminalFrames.length);
    await page.mouse.click(linkX, linkY);
    await expect.poll(() => page.evaluate(() => (
      window as Window & { __muxdeckOpenedTerminalLinks: unknown[][] }
    ).__muxdeckOpenedTerminalLinks)).toEqual([
      [uri, "_blank", "noopener,noreferrer"],
    ]);
    const framesAfterClick = await page.evaluate(() => (
      window as Window & { __muxdeckLinkTerminalFrames: number[][] }
    ).__muxdeckLinkTerminalFrames);
    expect(framesAfterClick.slice(framesBeforeClick)).toEqual([]);
    await page.keyboard.up("Control");
    await expect(page).toHaveURL(
      `/mux/session/${sessionName}?tab=${encodeURIComponent(sessionName)}`,
    );
  } finally {
    execFileSync("tmux", [...tmux, "send-keys", "-t", paneId, "C-c"]);
    execFileSync("tmux", [
      ...tmux,
      "send-keys",
      "-t",
      paneId,
      "-l",
      "printf '\\033[?1000l'",
    ]);
    execFileSync("tmux", [...tmux, "send-keys", "-t", paneId, "Enter"]);
  }
});

test("terminal file paths require Ctrl-click and open in the file manager", async ({ page }) => {
  test.setTimeout(45_000);
  const relativePath = "artifacts/terminal-linked-file.txt";
  const relativeImagePath = "artifacts/terminal-linked-image.png";
  const panePath = execFileSync(
    "tmux",
    [...tmux, "display-message", "-p", "-t", paneId, "#{pane_current_path}"],
    { encoding: "utf8" },
  ).trim();
  const absolutePath = `${panePath}/${relativePath}`;
  const absoluteImagePath = `${panePath}/${relativeImagePath}`;
  const fileContent = "opened from a terminal file link\n";
  writeFileSync(absolutePath, fileContent, "utf8");
  copyFileSync("docs/images/muxdeck-dashboard.png", absoluteImagePath);

  await page.setViewportSize({ width: 1440, height: 900 });
  await page.goto(`/mux/session/${sessionName}?tab=${encodeURIComponent(sessionName)}`);
  await expect(page.locator(".connection-badge")).toContainText("Live", {
    timeout: 10_000,
  });
  await page.evaluate(() => {
    const terminalFrames: number[][] = [];
    const nativeSend = WebSocket.prototype.send;
    WebSocket.prototype.send = function send(data) {
      if (this.url.includes("/ws/terminal")) {
        if (data instanceof ArrayBuffer) {
          terminalFrames.push([...new Uint8Array(data)]);
        } else if (ArrayBuffer.isView(data)) {
          terminalFrames.push([
            ...new Uint8Array(data.buffer, data.byteOffset, data.byteLength),
          ]);
        }
      }
      return nativeSend.call(this, data);
    };
    Object.defineProperty(window, "__muxdeckFileLinkTerminalFrames", {
      value: terminalFrames,
    });
  });

  try {
    execFileSync("tmux", [
      ...tmux,
      "send-keys",
      "-t",
      paneId,
      "-l",
      `printf '\\033[2J\\033[H\\033[?1000h%s\\n%s\\n' '${relativePath}' '${relativeImagePath}'`,
    ]);
    execFileSync("tmux", [...tmux, "send-keys", "-t", paneId, "Enter"]);
    await expect.poll(() => workspaceTmuxContentSnapshot(sessionName)).toContain(relativePath);
    await expect.poll(() => workspaceTmuxContentSnapshot(sessionName))
      .toContain(relativeImagePath);

    const terminalScreen = page.locator(".terminal-host .xterm-screen");
    const screenBox = await terminalScreen.boundingBox();
    expect(screenBox).not.toBeNull();
    const cellWidth = screenBox!.width / workspacePaneWidth(sessionName);
    const cellHeight = screenBox!.height / workspacePaneHeight(sessionName);
    const linkX = screenBox!.x + (cellWidth * 5);
    const linkY = screenBox!.y + (cellHeight / 2);
    await page.mouse.move(linkX, linkY);
    await expect(page.locator(".terminal-host .xterm")).toHaveAttribute(
      "title",
      `Ctrl+click to preview ${relativePath}`,
    );

    await page.mouse.click(linkX, linkY);
    await expect(page.getByRole("dialog", { name: "Files" })).toBeHidden();

    // With terminal mouse reporting enabled, that intentional plain click
    // reaches readline. Cancel it so the shell input buffer stays disposable;
    // both fixture paths remain painted in the first two rows.
    execFileSync("tmux", [...tmux, "send-keys", "-t", paneId, "C-c"]);
    await page.mouse.move(screenBox!.x + screenBox!.width - 8, linkY);
    await page.mouse.move(linkX, linkY);

    await page.keyboard.down("Control");
    const framesBeforeClick = await page.evaluate(() => (
      window as Window & { __muxdeckFileLinkTerminalFrames: number[][] }
    ).__muxdeckFileLinkTerminalFrames.length);
    await page.mouse.click(linkX, linkY);
    await page.keyboard.up("Control");

    const browser = page.getByRole("dialog", { name: "Files" });
    await expect(browser).toBeVisible();
    await expect(browser.getByText(fileContent.trim())).toBeVisible();
    await expect(browser.getByLabel("File or directory path"))
      .toHaveValue(panePath + "/artifacts");
    const framesAfterClick = await page.evaluate(() => (
      window as Window & { __muxdeckFileLinkTerminalFrames: number[][] }
    ).__muxdeckFileLinkTerminalFrames);
    expect(framesAfterClick.slice(framesBeforeClick)).toEqual([]);

    await browser.getByRole("button", { name: "Close file browser" }).click();
    const imageLinkY = linkY + cellHeight;
    await page.mouse.move(screenBox!.x + screenBox!.width - 8, imageLinkY);
    await page.mouse.move(linkX, imageLinkY);
    await expect(page.locator(".terminal-host .xterm")).toHaveAttribute(
      "title",
      `Ctrl+click to preview ${relativeImagePath}`,
    );
    await page.keyboard.down("Control");
    await page.mouse.click(linkX, imageLinkY);
    await page.keyboard.up("Control");
    await expect(page.getByRole("img", {
      name: "Preview of terminal-linked-image.png",
    })).toBeVisible();
  } finally {
    execFileSync("tmux", [...tmux, "send-keys", "-t", paneId, "C-c"]);
    execFileSync("tmux", [
      ...tmux,
      "send-keys",
      "-t",
      paneId,
      "-l",
      "printf '\\033[?1000l'",
    ]);
    execFileSync("tmux", [...tmux, "send-keys", "-t", paneId, "Enter"]);
    rmSync(absolutePath, { force: true });
    rmSync(absoluteImagePath, { force: true });
  }
});

test("desktop file attachments stage or paste host-readable paths", async ({
  page,
}) => {
  test.setTimeout(45_000);
  const attachmentBytes = Buffer.from("compile ok\nwarning: sample context\n", "utf8");
  const terminalAttachmentBytes = Buffer.from('{"task":"inspect terminal drop"}\n', "utf8");
  await page.setViewportSize({ width: 1440, height: 900 });
  await page.goto(`/mux/session/${sessionName}?tab=${encodeURIComponent(sessionName)}`);
  await expect(page.locator(".connection-badge")).toContainText("Live", {
    timeout: 10_000,
  });

  const attach = page.getByRole("button", { name: "Attach files to staged input" });
  const stagedInput = page.getByRole("textbox", { name: "Staged input" });
  const command = "printf 'FILE_UPLOAD_E2E=%s\\n' ";
  await expect(attach).toBeVisible();
  await stagedInput.fill(command);
  await page.locator('.composer-heading-tools input[type="file"]').setInputFiles({
    name: "build.log",
    mimeType: "text/plain",
    buffer: attachmentBytes,
  });

  const pathButton = page.getByRole("button", {
    name: "Copy server path for build.log",
  });
  await expect(pathButton).toBeVisible();
  const uploadedPath = await pathButton.getAttribute("title");
  expect(uploadedPath).not.toBeNull();
  expect(uploadedPath).toContain(`${uploadsDirectory}/`);
  expect(uploadedPath).toMatch(/build\.log$/);
  await expect(stagedInput).toHaveValue(`${command}${uploadedPath}`);
  expect(existsSync(uploadedPath!)).toBe(true);
  expect(readFileSync(uploadedPath!)).toEqual(attachmentBytes);
  await expect(page.locator(".composer-attachment-status")).toContainText(
    "File path staged at the cursor",
  );
  await page.screenshot({ path: "artifacts/desktop-file-attachment.png" });

  await page.getByRole("button", { name: "Send + Enter" }).click();
  await expect(stagedInput).toHaveValue("");
  await expect.poll(() => workspaceTmuxContentSnapshot(sessionName)).toContain(
    `FILE_UPLOAD_E2E=${uploadedPath}`,
  );

  const terminal = page.getByRole("tabpanel", { name: `${sessionName} live terminal` });
  const terminalDropTransfer = await page.evaluateHandle(({ attachmentBase64 }) => {
    const bytes = Uint8Array.from(atob(attachmentBase64), (character) => character.charCodeAt(0));
    const transfer = new DataTransfer();
    transfer.items.add(new File([bytes], "context.json", { type: "application/json" }));
    return transfer;
  }, { attachmentBase64: terminalAttachmentBytes.toString("base64") });
  await terminal.dispatchEvent("dragenter", { dataTransfer: terminalDropTransfer });
  await expect(page.getByText("Drop files into terminal input")).toBeVisible();
  await page.screenshot({ path: "artifacts/desktop-terminal-file-drop.png" });
  await terminal.dispatchEvent("drop", { dataTransfer: terminalDropTransfer });

  await expect(page.getByText("File path pasted", { exact: true })).toBeVisible();
  await expect(page.getByText("Inserted at the live terminal cursor without Enter."))
    .toBeVisible();
  const terminalPathButton = page.getByRole("button", {
    name: "Copy uploaded file path",
  });
  const terminalPath = await terminalPathButton.getAttribute("title");
  expect(terminalPath).not.toBeNull();
  expect(terminalPath).toContain(`${uploadsDirectory}/`);
  expect(terminalPath).toMatch(/context\.json$/);
  expect(existsSync(terminalPath!)).toBe(true);
  expect(readFileSync(terminalPath!)).toEqual(terminalAttachmentBytes);
  await expect.poll(() => workspaceTmuxContentSnapshot(sessionName)).toContain(terminalPath!);
  expect(workspaceTmuxContentSnapshot(sessionName)).not.toContain("Permission denied");
  await page.screenshot({ path: "artifacts/desktop-terminal-file-pasted.png" });
  await page.locator(".terminal-host .xterm-helper-textarea").press("Control+C");

  await page.setViewportSize({ width: 390, height: 844 });
  await page.getByRole("navigation", { name: "Mobile console focus" })
    .getByRole("button", { name: "Input", exact: true }).click();
  await expect(attach).toBeVisible();
  await expect(page.locator(".terminal-attachment-feedback")).toBeHidden();
});

test("file browser background foreground preserves editor and scroll without reloading", async ({ page }) => {
  const cwd = execFileSync("tmux", [...tmux, "display-message", "-p", "-t", paneId, "#{pane_current_path}"], { encoding: "utf8" }).trim();
  const fixtureName = `muxdeck-background-files-${process.pid}`;
  const directory = `${cwd}/${fixtureName}`;
  mkdirSync(directory);
  for (let index = 0; index < 45; index += 1) writeFileSync(`${directory}/note-${String(index).padStart(2, "0")}.txt`, "original\n".repeat(100));
  try {
    await page.setViewportSize({ width: 1440, height: 900 });
    await page.goto(`/mux/session/${sessionName}?tab=${sessionName}`);
    await page.getByRole("button", { name: `Browse files in ${cwd}` }).click();
    const panel = page.getByRole("dialog", { name: "Files" });
    await panel.getByRole("button", { name: `Folder ${fixtureName}` }).click();
    await panel.getByRole("button", { name: "File note-30.txt", exact: true }).click();
    await panel.getByRole("button", { name: "Edit note-30.txt" }).click();
    const editor = panel.getByLabel("Contents of note-30.txt");
    await editor.fill("unsaved change\n".repeat(100));
    await panel.getByLabel("Filter files").fill("note-");
    await panel.getByLabel("Select note-30.txt", { exact: true }).check();
    await editor.evaluate((node) => { node.scrollTop = 200; });
    await panel.locator(".session-files-list").evaluate((node) => { node.scrollTop = 700; });
    const before = await panel.evaluate((node) => ({
      list: node.querySelector(".session-files-list")!.scrollTop,
      editor: node.querySelector("textarea")!.scrollTop,
      width: node.getBoundingClientRect().width,
    }));
    let reads = 0;
    page.on("request", (request) => { if (request.url().includes("/files") && request.method() === "GET") reads += 1; });
    await panel.getByRole("button", { name: "Background", exact: true }).click();
    await expect(panel).toHaveCount(0);
    await page.keyboard.press("Escape");
    await page.getByRole("button", { name: "Foreground Files", exact: true }).click();
    await expect(editor).toHaveValue("unsaved change\n".repeat(100));
    await expect(panel.getByLabel("File or directory path")).toHaveValue(directory);
    await expect(panel.getByLabel("Select note-30.txt", { exact: true })).toBeChecked();
    expect(await panel.evaluate((node) => ({
      list: node.querySelector(".session-files-list")!.scrollTop,
      editor: node.querySelector("textarea")!.scrollTop,
      width: node.getBoundingClientRect().width,
    }))).toEqual(before);
    expect(reads).toBe(0);
    expect(readFileSync(`${directory}/note-30.txt`, "utf8")).toBe("original\n".repeat(100));
    await panel.getByRole("button", { name: "Background", exact: true }).click();
    await page.keyboard.press("Control+Shift+F");
    await page.getByRole("group", { name: "Desktop terminal focus controls" }).getByRole("button", { name: "Foreground Files", exact: true }).click();
    await expect(editor).toHaveValue("unsaved change\n".repeat(100));
    await page.screenshot({ path: "artifacts/file-browser-foreground.png" });
  } finally {
    rmSync(directory, { recursive: true, force: true });
  }
});

test("file history shows all paths and an ordered CWD subset", async ({ page }) => {
  const cwd = execFileSync("tmux", [...tmux, "display-message", "-p", "-t", paneId, "#{pane_current_path}"], { encoding: "utf8" }).trim();
  const id = execFileSync("tmux", [...tmux, "display-message", "-p", "-t", paneId, "#{session_id}"], { encoding: "utf8" }).trim();
  await page.setViewportSize({ width: 1440, height: 900 });
  await page.goto(`/mux/session/${sessionName}?tab=${sessionName}`);
  await page.evaluate(({ cwd, id, name }) => {
    const paths = [`${cwd}-sibling/docs`, `${cwd}/src`, "/another-project", `${cwd}/docs`];
    localStorage.setItem("muxdeck.session-files-recents.v1", JSON.stringify({
      version: 1, sessions: { [id]: {
        sessionName: name, updatedAt: Date.now(),
        entries: paths.map((path, i) => ({ kind: "directory", absolutePath: path,
          name: path.split("/").at(-1), visitedAt: Date.now() - i * 1000 })),
      } },
    }));
  }, { cwd, id, name: sessionName });
  await page.getByRole("button", { name: `Browse files in ${cwd}` }).click();
  const panel = page.getByRole("dialog", { name: "Files" });
  await panel.getByRole("button", { name: "Open session file history" }).click();
  const all = panel.getByRole("region", { name: "All recent paths" });
  const scoped = panel.getByRole("region", { name: "Under current CWD" });
  await expect(all.getByRole("button", { name: /^Open recent/ })).toHaveCount(5);
  await expect(scoped.getByRole("button", { name: /^Open recent/ })).toHaveCount(3);
  expect(await scoped.locator(".session-file-recent-open").evaluateAll((buttons) => buttons.map((button) => button.getAttribute("title"))))
    .toEqual([cwd, `${cwd}/src`, `${cwd}/docs`]);
  await page.screenshot({ path: "artifacts/file-recents-cwd.png" });
  await scoped.getByRole("button", { name: `Forget recent path ${cwd}/src` }).click();
  await expect(all.getByRole("button", { name: /^Open recent/ })).toHaveCount(4);
  await expect(scoped.getByRole("button", { name: /^Open recent/ })).toHaveCount(2);
});

test("desktop CWD browser previews text and images and stages pane-scoped files", async ({ page }) => {
  test.setTimeout(45_000);
  const panePath = execFileSync(
    "tmux",
    [...tmux, "display-message", "-p", "-t", paneId, "#{pane_current_path}"],
    { encoding: "utf8" },
  ).trim();
  const fixtureName = `muxdeck-file-browser-${process.pid}`;
  const fixtureDirectory = `${panePath}/${fixtureName}`;
  const fixtureFile = `${fixtureDirectory}/read me.txt`;
  const fixtureImageName = "workspace preview.png";
  const fixtureImage = `${fixtureDirectory}/${fixtureImageName}`;
  const fixtureContent = "FILE_BROWSER_E2E\nsecond line\n";
  mkdirSync(fixtureDirectory, { recursive: true });
  writeFileSync(fixtureFile, fixtureContent, "utf8");
  copyFileSync("docs/images/muxdeck-dashboard.png", fixtureImage);

  try {
    await page.setViewportSize({ width: 1440, height: 900 });
    const clipboardRequests: URL[] = [];
    const clipboardUrl = "https://la.99818888.xyz/c/123";
    await page.route(/\/api\/sessions\/[^/]+\/files\/clipboard(?:\?|$)/, async (route) => {
      expect(route.request().method()).toBe("POST");
      clipboardRequests.push(new URL(route.request().url()));
      await route.fulfill({ status: 201, json: { url: clipboardUrl, name: "read me.txt", size: Buffer.byteLength(fixtureContent) } });
    });
    await page.goto(`/mux/session/${sessionName}?tab=${encodeURIComponent(sessionName)}`);
    await expect(page.locator(".connection-badge")).toContainText("Live", {
      timeout: 10_000,
    });
    const terminalBefore = workspaceTmuxContentSnapshot(sessionName);
    const cwd = page.getByRole("button", { name: `Browse files in ${panePath}` });
    await expect(cwd).toBeEnabled();
    await cwd.click();

    const browser = page.getByRole("dialog", { name: "Files" });
    await expect(browser).toBeVisible();
    await browser.getByRole("button", { name: `Folder ${fixtureName}` }).click();
    const address = browser.getByLabel("File or directory path");
    await browser.getByRole("button", { name: "Copy full path for read me.txt" }).click();
    await expect(address).toHaveValue(fixtureFile);
    await expect(browser.getByRole("button", { name: "File read me.txt" })).toBeVisible();

    await browser.getByRole("button", {
      name: "Copy relative path for read me.txt",
    }).click();
    await expect(address).toHaveValue(`${fixtureName}/read me.txt`);
    await expect(browser.getByRole("button", { name: "File read me.txt" })).toBeVisible();

    await browser.getByRole("button", { name: "File read me.txt" }).click();
    const textPreview = browser.locator(".session-file-preview pre");
    await expect(textPreview).toHaveText(fixtureContent);
    await expect(textPreview).toHaveCSS("white-space", "pre-wrap");
    await expect(textPreview).toHaveCSS("overflow-wrap", "anywhere");
    await expect(browser.locator(".session-file-path-actions code")).toHaveText(fixtureFile);
    expect(workspaceTmuxContentSnapshot(sessionName)).toBe(terminalBefore);
    expect(clipboardRequests).toHaveLength(0);
    const clipboardUpload = browser.getByRole("button", { name: "Upload selected file to Clipboard" });
    await clipboardUpload.click();
    const clipboardResult = browser.getByRole("group", { name: "Uploaded Clipboard file" });
    await expect(clipboardResult.getByRole("link", { name: clipboardUrl })).toHaveAttribute("href", clipboardUrl);
    await expect(clipboardResult.getByRole("button", { name: "Copy uploaded Clipboard link" })).toBeVisible();
    expect(clipboardRequests).toHaveLength(1);
    expect(clipboardRequests[0].pathname).toBe(`/mux/api/sessions/${sessionName}/files/clipboard`);
    expect(Object.fromEntries(clipboardRequests[0].searchParams)).toEqual({
      sessionId: expect.stringMatching(/^\$\d+$/),
      paneId,
      path: `${fixtureName}/read me.txt`,
      root: panePath,
    });
    await expect(page.getByRole("textbox", { name: "Staged input" })).toHaveValue("");
    expect(readFileSync(fixtureFile, "utf8")).toBe(fixtureContent);
    expect(workspaceTmuxContentSnapshot(sessionName)).toBe(terminalBefore);

    const header = browser.locator(".session-files-header");
    const panelBeforeMove = await browser.boundingBox();
    const headerBox = await header.boundingBox();
    expect(panelBeforeMove).not.toBeNull();
    expect(headerBox).not.toBeNull();
    await page.mouse.move(headerBox!.x + 90, headerBox!.y + 20);
    await page.mouse.down();
    await page.mouse.move(headerBox!.x - 30, headerBox!.y + 70, { steps: 4 });
    await page.mouse.up();
    const panelAfterMove = await browser.boundingBox();
    expect(panelAfterMove).not.toBeNull();
    expect(panelAfterMove!.x).not.toBe(panelBeforeMove!.x);

    const resizeHandle = browser.getByRole("button", {
      name: "Resize file browser window",
    });
    const resizeBox = await resizeHandle.boundingBox();
    expect(resizeBox).not.toBeNull();
    await page.mouse.move(resizeBox!.x + resizeBox!.width / 2, resizeBox!.y + resizeBox!.height / 2);
    await page.mouse.down();
    await page.mouse.move(resizeBox!.x + 100, resizeBox!.y + 75, { steps: 5 });
    await page.mouse.up();
    const panelAfterResize = await browser.boundingBox();
    expect(panelAfterResize).not.toBeNull();
    expect(panelAfterResize!.width).toBeGreaterThan(panelAfterMove!.width + 60);
    expect(panelAfterResize!.height).toBeGreaterThan(panelAfterMove!.height + 40);

    const leftResizeHandle = browser.getByRole("button", {
      name: "Resize file browser from left edge",
    });
    const leftResizeBox = await leftResizeHandle.boundingBox();
    expect(leftResizeBox).not.toBeNull();
    const rightBeforeLeftResize = panelAfterResize!.x + panelAfterResize!.width;
    await page.mouse.move(
      leftResizeBox!.x + leftResizeBox!.width / 2,
      leftResizeBox!.y + leftResizeBox!.height / 2,
    );
    await page.mouse.down();
    await page.mouse.move(
      leftResizeBox!.x - 70,
      leftResizeBox!.y + leftResizeBox!.height / 2,
      { steps: 5 },
    );
    await page.mouse.up();
    const panelAfterLeftResize = await browser.boundingBox();
    expect(panelAfterLeftResize).not.toBeNull();
    expect(panelAfterLeftResize!.x).toBeLessThan(panelAfterResize!.x - 50);
    expect(panelAfterLeftResize!.width).toBeGreaterThan(panelAfterResize!.width + 50);
    expect(panelAfterLeftResize!.height).toBeCloseTo(panelAfterResize!.height, 0);
    expect(panelAfterLeftResize!.x + panelAfterLeftResize!.width)
      .toBeCloseTo(rightBeforeLeftResize, 0);

    const bottomLeftResizeHandle = browser.getByRole("button", {
      name: "Resize file browser from bottom-left corner",
    });
    const bottomLeftResizeBox = await bottomLeftResizeHandle.boundingBox();
    expect(bottomLeftResizeBox).not.toBeNull();
    await page.mouse.move(
      bottomLeftResizeBox!.x + bottomLeftResizeBox!.width / 2,
      bottomLeftResizeBox!.y + bottomLeftResizeBox!.height / 2,
    );
    await page.mouse.down();
    await page.mouse.move(
      bottomLeftResizeBox!.x - 45,
      bottomLeftResizeBox!.y + 35,
      { steps: 5 },
    );
    await page.mouse.up();
    const panelAfterBottomLeftResize = await browser.boundingBox();
    expect(panelAfterBottomLeftResize).not.toBeNull();
    expect(panelAfterBottomLeftResize!.width)
      .toBeGreaterThan(panelAfterLeftResize!.width + 30);
    expect(panelAfterBottomLeftResize!.height)
      .toBeGreaterThan(panelAfterLeftResize!.height + 20);
    expect(panelAfterBottomLeftResize!.x + panelAfterBottomLeftResize!.width)
      .toBeCloseTo(rightBeforeLeftResize, 0);

    const fileList = browser.locator(".session-files-list");
    const previewPane = browser.locator(".session-file-preview");
    const splitter = browser.getByRole("separator", {
      name: "Resize file list and preview",
    });
    const listBeforeSplit = await fileList.boundingBox();
    const previewBeforeSplit = await previewPane.boundingBox();
    const splitterBox = await splitter.boundingBox();
    expect(listBeforeSplit).not.toBeNull();
    expect(previewBeforeSplit).not.toBeNull();
    expect(splitterBox).not.toBeNull();
    await page.mouse.move(
      splitterBox!.x + splitterBox!.width / 2,
      splitterBox!.y + splitterBox!.height / 2,
    );
    await page.mouse.down();
    await page.mouse.move(splitterBox!.x + 80, splitterBox!.y + splitterBox!.height / 2, {
      steps: 5,
    });
    await page.mouse.up();
    const listAfterSplit = await fileList.boundingBox();
    const previewAfterSplit = await previewPane.boundingBox();
    expect(listAfterSplit).not.toBeNull();
    expect(previewAfterSplit).not.toBeNull();
    expect(listAfterSplit!.width).toBeGreaterThan(listBeforeSplit!.width + 50);
    expect(previewAfterSplit!.width).toBeLessThan(previewBeforeSplit!.width - 50);
    await expect(splitter).toHaveAttribute("aria-valuenow", /4[5-9]/);

    await browser.getByRole("button", {
      name: "Insert server path into staged input",
    }).click();
    const stagedInput = page.getByRole("textbox", { name: "Staged input" });
    await expect(stagedInput).toHaveValue(`'${fixtureFile}'`);
    expect(workspaceTmuxContentSnapshot(sessionName)).toBe(terminalBefore);
    await page.screenshot({ path: "artifacts/desktop-cwd-file-browser.png" });
    await stagedInput.fill("");

    await resizeHandle.press("Home");
    const compactPanel = await browser.boundingBox();
    expect(compactPanel).not.toBeNull();
    expect(compactPanel!.width).toBeCloseTo(340, 0);
    expect(compactPanel!.height).toBeCloseTo(260, 0);
    await expect(splitter).toBeVisible();
    await expect(browser.getByRole("button", { name: "File read me.txt" })).toBeVisible();
    await clipboardUpload.scrollIntoViewIfNeeded();
    const compactUploadBox = await clipboardUpload.boundingBox();
    expect(compactUploadBox).not.toBeNull();
    expect(compactUploadBox!.x + compactUploadBox!.width).toBeLessThanOrEqual(compactPanel!.x + compactPanel!.width);
    await page.screenshot({ path: "artifacts/desktop-cwd-file-browser-compact.png" });
    await resizeHandle.press("Enter");
    const resetPanel = await browser.boundingBox();
    expect(resetPanel).not.toBeNull();
    expect(resetPanel!.width).toBeCloseTo(760, 0);
    expect(resetPanel!.height).toBeCloseTo(560, 0);

    await browser.getByRole("button", { name: `File ${fixtureImageName}` }).click();
    await expect(clipboardResult).toBeHidden();
    const imagePreview = browser.getByRole("img", {
      name: `Preview of ${fixtureImageName}`,
    });
    await expect(imagePreview).toBeVisible();
    await expect.poll(() => imagePreview.evaluate((image: HTMLImageElement) => (
      image.naturalWidth
    ))).toBeGreaterThan(0);
    await expect(browser.getByRole("link", {
      name: `Open ${fixtureImageName} full size`,
    })).toBeVisible();
    expect(workspaceTmuxContentSnapshot(sessionName)).toBe(terminalBefore);
    await page.screenshot({ path: "artifacts/desktop-cwd-image-preview.png" });

    const pickerBytes = Buffer.from("\x00MUXDECK_BROWSER_UPLOAD\n", "binary");
    const pickerName = "browser upload.bin";
    const pickerPath = `${fixtureDirectory}/${pickerName}`;
    await browser.locator(".session-files-upload-input").setInputFiles({
      name: pickerName,
      mimeType: "application/octet-stream",
      buffer: pickerBytes,
    });
    const pickerRow = browser.getByRole("button", { name: `File ${pickerName}` });
    await expect(pickerRow).toHaveAttribute("aria-pressed", "true");
    await expect(browser.getByText("Binary file", { exact: true })).toBeVisible();
    expect(readFileSync(pickerPath)).toEqual(pickerBytes);
    expect(statSync(pickerPath).mode & 0o777).toBe(0o600);

    const downloadPromise = page.waitForEvent("download");
    await browser.getByRole("link", { name: "Download selected file" }).click();
    const download = await downloadPromise;
    expect(download.suggestedFilename()).toBe(pickerName);
    const downloadedPath = await download.path();
    expect(downloadedPath).not.toBeNull();
    expect(readFileSync(downloadedPath!)).toEqual(pickerBytes);

    const droppedBytes = Buffer.from("dropped through the CWD browser\n", "utf8");
    const dropTransfer = await page.evaluateHandle(({ fileBase64 }) => {
      const bytes = Uint8Array.from(atob(fileBase64), (character) => character.charCodeAt(0));
      const transfer = new DataTransfer();
      transfer.items.add(new File([bytes], "dropped.txt", { type: "text/plain" }));
      return transfer;
    }, { fileBase64: droppedBytes.toString("base64") });
    await browser.dispatchEvent("dragenter", { dataTransfer: dropTransfer });
    await expect(browser.getByText("Drop to upload")).toBeVisible();
    await page.screenshot({ path: "artifacts/desktop-cwd-file-drop.png" });
    await browser.dispatchEvent("drop", { dataTransfer: dropTransfer });
    await expect(browser.getByRole("button", { name: "File dropped.txt" }))
      .toHaveAttribute("aria-pressed", "true");
    expect(readFileSync(`${fixtureDirectory}/dropped.txt`)).toEqual(droppedBytes);
    expect(workspaceTmuxContentSnapshot(sessionName)).toBe(terminalBefore);
    await page.screenshot({ path: "artifacts/desktop-cwd-file-transfer.png" });

    await browser.getByRole("button", { name: "Close file browser" }).click();
    await page.setViewportSize({ width: 390, height: 844 });
    await expect(page.locator(".console-cwd-button")).toBeDisabled();
    await expect(page.locator(".console-cwd-button")).toHaveAttribute(
      "aria-label",
      `Pane working directory: ${panePath}`,
    );
    await expect(browser).toBeHidden();
  } finally {
    rmSync(fixtureDirectory, { recursive: true, force: true });
  }
});

test("desktop CWD browser creates, renames, edits, and bulk deletes real files", async ({
  page,
}) => {
  test.setTimeout(60_000);
  const panePath = execFileSync(
    "tmux",
    [...tmux, "display-message", "-p", "-t", paneId, "#{pane_current_path}"],
    { encoding: "utf8" },
  ).trim();
  const fixtureName = `muxdeck-file-manager-${process.pid}`;
  const fixtureDirectory = `${panePath}/${fixtureName}`;
  mkdirSync(fixtureDirectory, { recursive: true });
  writeFileSync(`${fixtureDirectory}/notes.txt`, "first line\n", "utf8");
  writeFileSync(`${fixtureDirectory}/scratch a.txt`, "a\n", "utf8");
  writeFileSync(`${fixtureDirectory}/scratch b.txt`, "b\n", "utf8");

  try {
    await page.setViewportSize({ width: 1440, height: 900 });
    await page.goto(`/mux/session/${sessionName}?tab=${encodeURIComponent(sessionName)}`);
    await expect(page.locator(".connection-badge")).toContainText("Live", {
      timeout: 10_000,
    });
    const terminalBefore = workspaceTmuxContentSnapshot(sessionName);
    await page.getByRole("button", { name: `Browse files in ${panePath}` }).click();
    const browser = page.getByRole("dialog", { name: "Files" });
    await expect(browser).toBeVisible();
    await browser.getByRole("button", { name: `Folder ${fixtureName}` }).click();
    await expect(browser.getByRole("button", { name: "File notes.txt" })).toBeVisible();

    // Create a folder and an empty file in the shown directory.
    await browser.getByRole("button", { name: "Create a folder here" }).click();
    await browser.getByLabel("New folder name").fill("archive");
    await browser.getByRole("button", { name: "Create", exact: true }).click();
    await expect(browser.getByRole("button", { name: "Folder archive" })).toBeVisible();
    expect(statSync(`${fixtureDirectory}/archive`).isDirectory()).toBe(true);
    expect(statSync(`${fixtureDirectory}/archive`).mode & 0o777).toBe(0o700);

    await browser.getByRole("button", { name: "Create an empty file here" }).click();
    await browser.getByLabel("New file name").fill("todo.md");
    await browser.getByRole("button", { name: "Create", exact: true }).click();
    await expect(browser.getByRole("button", { name: "File todo.md" })).toBeVisible();
    expect(readFileSync(`${fixtureDirectory}/todo.md`, "utf8")).toBe("");
    expect(statSync(`${fixtureDirectory}/todo.md`).mode & 0o777).toBe(0o600);

    // Rename an existing file through the row action.
    await browser.getByRole("button", { name: "Rename notes.txt" }).click();
    await browser.getByLabel("New name for notes.txt").fill("renamed notes.txt");
    await browser.getByRole("button", { name: "Rename", exact: true }).click();
    await expect(browser.getByRole("button", { name: "File renamed notes.txt" }))
      .toBeVisible();
    expect(existsSync(`${fixtureDirectory}/notes.txt`)).toBe(false);
    expect(readFileSync(`${fixtureDirectory}/renamed notes.txt`, "utf8"))
      .toBe("first line\n");

    // Edit that file in place and save it.
    await browser.getByRole("button", { name: "File renamed notes.txt" }).click();
    await browser.getByRole("button", { name: "Edit renamed notes.txt" }).click();
    const editor = browser.getByLabel("Contents of renamed notes.txt");
    await expect(editor).toHaveValue("first line\n");
    await editor.fill("edited from the browser\n");
    await page.screenshot({ path: "artifacts/desktop-cwd-file-editor.png" });
    await browser.getByRole("button", { name: "Save", exact: true }).click();
    await expect(browser.getByText(/Saved renamed notes.txt/)).toBeVisible();
    expect(readFileSync(`${fixtureDirectory}/renamed notes.txt`, "utf8"))
      .toBe("edited from the browser\n");

    // Move a file into the new folder and confirm it left the current one.
    await browser.getByRole("button", { name: "Move todo.md" }).click();
    await browser.getByLabel("Destination folder for todo.md")
      .fill(`${fixtureName}/archive`);
    await browser.getByRole("button", { name: "Move", exact: true }).click();
    await expect(browser.getByRole("button", { name: "File todo.md" })).toBeHidden();
    expect(existsSync(`${fixtureDirectory}/archive/todo.md`)).toBe(true);

    // A folder with contents needs a second, explicit recursive confirmation.
    await browser.getByRole("button", { name: "Delete archive" }).click();
    await expect(browser.getByText(/Permanently delete archive/)).toBeVisible();
    await browser.getByRole("button", { name: "Delete permanently" }).click();
    await expect(browser.getByText(/Delete it and everything inside/)).toBeVisible();
    expect(existsSync(`${fixtureDirectory}/archive/todo.md`)).toBe(true);
    await page.screenshot({ path: "artifacts/desktop-cwd-recursive-delete.png" });
    await browser.getByRole("button", { name: "Delete everything" }).click();
    await expect(browser.getByRole("button", { name: "Folder archive" })).toBeHidden();
    expect(existsSync(`${fixtureDirectory}/archive`)).toBe(false);

    // Bulk-select the two scratch files and delete them in one action.
    await browser.getByRole("checkbox", { name: "Select scratch a.txt" }).check();
    await browser.getByRole("checkbox", { name: "Select scratch b.txt" }).check();
    await expect(browser.getByText("2 selected")).toBeVisible();
    await page.screenshot({ path: "artifacts/desktop-cwd-bulk-selection.png" });
    await browser.getByRole("button", { name: "Delete selected" }).click();
    await browser.getByRole("button", { name: "Delete permanently" }).click();
    await expect(browser.getByText("Deleted 2 items.")).toBeVisible();
    expect(existsSync(`${fixtureDirectory}/scratch a.txt`)).toBe(false);
    expect(existsSync(`${fixtureDirectory}/scratch b.txt`)).toBe(false);

    // None of this may reach the terminal.
    expect(workspaceTmuxContentSnapshot(sessionName)).toBe(terminalBefore);
    await browser.getByRole("button", { name: "Close file browser" }).click();
  } finally {
    rmSync(fixtureDirectory, { recursive: true, force: true });
  }
});

test("desktop CWD browser navigates above the pane directory and by absolute path", async ({
  page,
}) => {
  test.setTimeout(60_000);
  const panePath = execFileSync(
    "tmux",
    [...tmux, "display-message", "-p", "-t", paneId, "#{pane_current_path}"],
    { encoding: "utf8" },
  ).trim();
  const parentPath = panePath.replace(/\/[^/]+$/, "") || "/";
  const parentName = parentPath.split("/").filter(Boolean).pop() ?? "/";
  const elsewhere = `/tmp/muxdeck-nav-${process.pid}`;
  mkdirSync(`${elsewhere}/child`, { recursive: true });
  writeFileSync(`${elsewhere}/note.txt`, "outside the pane tree\n", "utf8");

  try {
    await page.setViewportSize({ width: 1440, height: 900 });
    await page.goto(`/mux/session/${sessionName}?tab=${encodeURIComponent(sessionName)}`);
    await expect(page.locator(".connection-badge")).toContainText("Live", {
      timeout: 10_000,
    });
    await page.getByRole("button", { name: `Browse files in ${panePath}` }).click();
    const browser = page.getByRole("dialog", { name: "Files" });
    await expect(browser).toBeVisible();
    await expect(browser.getByLabel("File or directory path")).toHaveValue(panePath);

    // Step above the pane working directory, which used to be the hard root.
    await browser.getByRole("button", { name: "Go to parent directory" }).click();
    await expect(browser.getByLabel("File or directory path")).toHaveValue(parentPath);
    // Scoped to the breadcrumb: entries in the parent directory can share its name.
    await expect(
      browser.locator(".session-files-breadcrumbs").getByRole("button", { name: parentName }),
    ).toBeVisible();
    await page.screenshot({ path: "artifacts/desktop-cwd-above-pane.png" });

    // Jump straight to an unrelated absolute path.
    await browser.getByLabel("File or directory path").fill(elsewhere);
    await browser.getByRole("button", { name: "Go", exact: true }).click();
    await expect(browser.getByRole("button", { name: "File note.txt" })).toBeVisible();
    await expect(browser.getByRole("button", { name: "Folder child" })).toBeVisible();
    await page.screenshot({ path: "artifacts/desktop-cwd-address-bar.png" });

    // Relative copy is anchored to the pane cwd, not the folder now being
    // browsed. Outside that tree it deliberately hands over the full path.
    await browser.getByRole("button", {
      name: "Copy relative path for note.txt",
    }).click();
    await expect(browser.getByLabel("File or directory path"))
      .toHaveValue(`${elsewhere}/note.txt`);
    await expect(browser.getByText(/Outside pane cwd; full path/)).toBeVisible();
    await expect(browser.getByRole("button", { name: "File note.txt" })).toBeVisible();

    await browser.getByRole("button", { name: "Copy full path for note.txt" }).click();
    await expect(browser.getByLabel("File or directory path"))
      .toHaveValue(`${elsewhere}/note.txt`);
    await expect(browser.getByRole("button", { name: "File note.txt" })).toBeVisible();

    // The same address accepts a file and opens its preview directly.
    await browser.getByLabel("File or directory path").fill(`${elsewhere}/note.txt`);
    await browser.getByRole("button", { name: "Go", exact: true }).click();
    await expect(browser.locator(".session-file-preview pre"))
      .toHaveText("outside the pane tree\n");
    await expect(browser.getByText("Opened note.txt")).toBeVisible();

    // Operations follow the browsed root, not the pane directory.
    await browser.getByRole("button", { name: "Create a folder here" }).click();
    await browser.getByLabel("New folder name").fill("made-here");
    await browser.getByRole("button", { name: "Create", exact: true }).click();
    await expect(browser.getByRole("button", { name: "Folder made-here" })).toBeVisible();
    expect(existsSync(`${elsewhere}/made-here`)).toBe(true);
    expect(existsSync(`${panePath}/made-here`)).toBe(false);

    await browser.getByRole("button", { name: "File note.txt" }).click();

    // And back to where the pane actually is.
    await browser.getByRole("button", { name: "Pane cwd" }).click();
    await expect(browser.getByLabel("File or directory path")).toHaveValue(panePath);
    await expect(
      browser.locator(".session-files-breadcrumbs").getByRole("button", { name: "cwd" }),
    ).toBeVisible();
    await browser.getByRole("button", { name: "Close file browser" }).click();
  } finally {
    rmSync(elsewhere, { recursive: true, force: true });
  }
});

test("desktop CWD browser hands over the path when there is no clipboard", async ({
  page,
}) => {
  test.setTimeout(45_000);
  const panePath = execFileSync(
    "tmux",
    [...tmux, "display-message", "-p", "-t", paneId, "#{pane_current_path}"],
    { encoding: "utf8" },
  ).trim();

  // A console reached over plain HTTP is not a secure context, so the async
  // clipboard is absent. Playwright serves over loopback, which is secure, so
  // the condition has to be recreated.
  await page.addInitScript(() => {
    Object.defineProperty(navigator, "clipboard", { value: undefined });
  });
  await page.setViewportSize({ width: 1440, height: 900 });
  await page.goto(`/mux/session/${sessionName}?tab=${encodeURIComponent(sessionName)}`);
  await expect(page.locator(".connection-badge")).toContainText("Live", {
    timeout: 10_000,
  });
  await page.getByRole("button", { name: `Browse files in ${panePath}` }).click();
  const browser = page.getByRole("dialog", { name: "Files" });
  await expect(browser).toBeVisible();

  await browser.getByLabel("File or directory path").fill("/not-opened");
  await browser.getByRole("button", { name: "Copy server path" }).click();

  await expect(browser.getByLabel("File or directory path")).toHaveValue(panePath);
  const field = browser.getByLabel("Path, selected for copying");
  await expect(field).toHaveValue(panePath);
  await expect(field).toBeFocused();
  // The whole path must be readable, not truncated behind an ellipsis.
  expect(await field.inputValue()).toBe(panePath);
  await page.screenshot({ path: "artifacts/desktop-cwd-manual-copy.png" });

  await browser.getByRole("button", { name: "Dismiss the path to copy" }).click();
  await expect(field).toBeHidden();
  await browser.getByRole("button", { name: "Close file browser" }).click();
});

test("Ctrl+End sends one key on desktop and mobile while preserving draft and focus", async ({ page }) => {
  const readerSession = `${sessionName}-ctrl-end`;
  const readerFile = `/tmp/${readerSession}-reader.py`;
  const keyLog = `/tmp/${readerSession}-keys.bin`;
  writeFileSync(readerFile, [
    "import os, sys, tty",
    "with open(sys.argv[1], 'wb', buffering=0) as log:",
    "    tty.setraw(0)",
    "    print('CTRL_END_READY', flush=True)",
    "    while True:",
    "        log.write(os.read(0, 4096))",
    "",
  ].join("\n"));
  const receivedKeys = () => existsSync(keyLog) ? readFileSync(keyLog, "utf8") : "";
  try {
    execFileSync("tmux", [...tmux, "new-session", "-d", "-s", readerSession,
      "python3", "-u", readerFile, keyLog]);
    await expect.poll(() => workspaceTmuxContentSnapshot(readerSession)).toContain("CTRL_END_READY");
    await page.setViewportSize({ width: 1440, height: 900 });
    await page.goto(`/mux/session/${readerSession}?tab=${encodeURIComponent(readerSession)}`);
    await expect(page.locator(".connection-badge")).toContainText("Live", { timeout: 10_000 });
    const stagedInput = page.getByRole("textbox", { name: "Staged input", includeHidden: true });
    const draft = "keep this draft while returning to the latest output";
    await stagedInput.fill(draft);

    const desktopCtrlEnd = page.getByRole("group", { name: "Application scrolling" })
      .getByRole("button", { name: "Ctrl+End - jump to latest output" });
    await expect(desktopCtrlEnd).toBeVisible();
    await expect(desktopCtrlEnd).toHaveText("Ctrl+End");
    await desktopCtrlEnd.click();
    await expect.poll(receivedKeys).toBe("\x1b[1;5F");
    await expect(stagedInput).toBeFocused();
    await expect(stagedInput).toHaveValue(draft);
    await page.screenshot({ path: "artifacts/ctrl-end-desktop.png", fullPage: true });

    await page.setViewportSize({ width: 390, height: 844 });
    await page.getByRole("navigation", { name: "Mobile console focus" })
      .getByRole("button", { name: "Terminal", exact: true }).click();
    const terminalInput = page.locator(".terminal-host .xterm-helper-textarea");
    await terminalInput.focus();
    const mobileCtrlEnd = page.getByRole("navigation", { name: "Terminal view controls" })
      .getByRole("button", { name: "Ctrl+End - jump to latest output" });
    await mobileCtrlEnd.scrollIntoViewIfNeeded();
    await expect(mobileCtrlEnd).toBeVisible();
    const box = (await mobileCtrlEnd.boundingBox())!;
    expect(box.width).toBeGreaterThanOrEqual(44);
    expect(box.height).toBeGreaterThanOrEqual(44);
    await mobileCtrlEnd.click();
    await expect.poll(receivedKeys).toBe("\x1b[1;5F\x1b[1;5F");
    await expect(terminalInput).toBeFocused();
    await expect(stagedInput).toHaveValue(draft);
    await page.screenshot({ path: "artifacts/ctrl-end-mobile.png", fullPage: true });
  } finally {
    execFileSync("tmux", [...tmux, "kill-session", "-t", `=${readerSession}`]);
    rmSync(readerFile, { force: true });
    rmSync(keyLog, { force: true });
  }
});

test("desktop Copy mode uses the browser clipboard while a TUI owns the mouse", async ({
  context,
  page,
}) => {
  test.setTimeout(45_000);
  await context.grantPermissions(["clipboard-read", "clipboard-write"], {
    origin: "http://127.0.0.1:7684",
  });
  await page.setViewportSize({ width: 1440, height: 900 });
  await page.goto(`/mux/session/${sessionName}?tab=${encodeURIComponent(sessionName)}`);
  await expect(page.locator(".connection-badge")).toContainText("Live", {
    timeout: 10_000,
  });

  await page.evaluate(() => {
    const terminalFrames: number[][] = [];
    const nativeSend = WebSocket.prototype.send;
    WebSocket.prototype.send = function send(data) {
      if (this.url.includes("/ws/terminal")) {
        if (data instanceof ArrayBuffer) {
          terminalFrames.push([...new Uint8Array(data)]);
        } else if (ArrayBuffer.isView(data)) {
          terminalFrames.push([
            ...new Uint8Array(data.buffer, data.byteOffset, data.byteLength),
          ]);
        }
      }
      return nativeSend.call(this, data);
    };
    Object.defineProperty(window, "__muxdeckCopyModeTerminalFrames", {
      value: terminalFrames,
    });
  });
  const terminalFrameCount = () => page.evaluate(() => (
    window as Window & { __muxdeckCopyModeTerminalFrames: number[][] }
  ).__muxdeckCopyModeTerminalFrames.length);
  const copyText = "MUXDECK_BROWSER_COPY_TARGET";
  const pasteText = "MUXDECK_BROWSER_PASTE_TARGET";

  try {
    execFileSync("tmux", [
      ...tmux,
      "send-keys",
      "-t",
      paneId,
      "-l",
      `printf '\\033[2J\\033[H\\033[?1003h%s\\n' '${copyText}'`,
    ]);
    execFileSync("tmux", [...tmux, "send-keys", "-t", paneId, "Enter"]);
    await expect.poll(() => workspaceTmuxContentSnapshot(sessionName))
      .toContain(copyText);

    const shell = page.locator(".console-shell");
    const copyMode = page.getByRole("button", { name: "Browser terminal copy mode" });
    const terminalScreen = page.locator(".terminal-host .xterm-screen");
    await expect(copyMode).toBeVisible();
    await expect(copyMode).toHaveAttribute("aria-pressed", "false");
    await copyMode.click();
    await expect(copyMode).toHaveAttribute("aria-pressed", "true");
    await expect(shell).toHaveAttribute("data-desktop-copy-mode", "true");
    await expect(page.locator(".terminal-stage")).toHaveAttribute("data-copy-mode", "true");

    const screenBox = await terminalScreen.boundingBox();
    expect(screenBox).not.toBeNull();
    const cellHeight = screenBox!.height / workspacePaneHeight(sessionName);
    const frameCountBeforeSelection = await terminalFrameCount();
    await page.mouse.move(screenBox!.x + 2, screenBox!.y + (cellHeight / 2));
    await page.mouse.down();
    await page.mouse.move(
      screenBox!.x + screenBox!.width - 4,
      screenBox!.y + (cellHeight / 2),
      { steps: 8 },
    );
    await page.mouse.up();
    await page.keyboard.press("Control+C");

    await expect.poll(() => page.evaluate(() => navigator.clipboard.readText()))
      .toContain(copyText);
    expect(await terminalFrameCount()).toBe(frameCountBeforeSelection);

    await page.evaluate((text) => navigator.clipboard.writeText(text), pasteText);
    await page.keyboard.press("Control+V");
    await expect.poll(() => workspaceTmuxContentSnapshot(sessionName))
      .toContain(pasteText);

    await page.setViewportSize({ width: 390, height: 844 });
    await expect(copyMode).toBeHidden();
    await expect(shell).toHaveAttribute("data-desktop-copy-mode", "false");
    await expect(page.locator(".terminal-stage")).toHaveAttribute("data-copy-mode", "false");
  } finally {
    execFileSync("tmux", [...tmux, "send-keys", "-t", paneId, "C-c"]);
    execFileSync("tmux", [
      ...tmux,
      "send-keys",
      "-t",
      paneId,
      "-l",
      "printf '\\033[?1003l'",
    ]);
    execFileSync("tmux", [...tmux, "send-keys", "-t", paneId, "Enter"]);
  }
});

test("desktop Copy mode removes Copilot's right frame from the clipboard", async ({ context, page }) => {
  const copilotSession = sessionName + "-copilot-copy";
  const answer = ["● • fusion", "   • gemini-4-hydrogen", "   • echo a | b ┃"];
  const fixture = [
    "const answer = " + JSON.stringify(answer) + ";",
    "const render = () => {",
    "  const frame = answer.map((line) => line.padEnd(process.stdout.columns - 1) + '┃');",
    "  process.stdout.write('\\x1b[2J\\x1b[H\\x1b[?1003h' + frame.join('\\r\\n'));",
    "};",
    "process.stdout.write('\\x1b]2;GitHub Copilot\\x07');",
    "process.stdout.on('resize', render);",
    "process.stdin.resume();",
    "render();",
  ].join("\n");
  execFileSync("tmux", [...tmux, "new-session", "-d", "-s", copilotSession, "node", "-e", fixture]);
  try {
    await context.grantPermissions(["clipboard-read", "clipboard-write"], { origin: E2E_ORIGIN });
    await page.setViewportSize({ width: 1440, height: 900 });
    await page.goto("/mux/session/" + copilotSession + "?tab=" + copilotSession);
    await expect(page.locator(".console-shell")).toHaveAttribute("data-scroll-agent", "copilot");
    const terminalScreen = page.locator(".terminal-host .xterm-screen");
    await expect(terminalScreen).toContainText("gemini-4-hydrogen");
    await page.getByRole("button", { name: "Browser terminal copy mode" }).click();

    const box = (await terminalScreen.boundingBox())!;
    const cellHeight = box.height / workspacePaneHeight(copilotSession);
    await page.mouse.move(box.x + 2, box.y + cellHeight / 2);
    await page.mouse.down();
    await page.mouse.move(box.x + box.width - 1, box.y + cellHeight * 2.5, { steps: 8 });
    await page.mouse.up();
    await page.keyboard.press("Control+C");

    await expect.poll(() => page.evaluate(() => navigator.clipboard.readText())).toBe(answer.join("\n"));
  } finally {
    execFileSync("tmux", [...tmux, "kill-session", "-t", "=" + copilotSession]);
  }
});

test("desktop Copy mode copies Antigravity text and scrolls its tmux history", async ({ context, page }) => {
  const agySession = sessionName + "-agy-copy";
  const paragraph = "AGY_COPY_START The terminal draws this paragraph on multiple rows. "
    + "When copying the answer into a browser editor, it should keep all the words together "
    + "and join the lines that were wrapped to fit the pane without adding extra indentation. AGY_COPY_END";
  const fixture = [
    "process.title = 'agy';",
    "const paragraph = " + JSON.stringify(paragraph) + ";",
    "const render = () => {",
    "  const width = process.stdout.columns - 5;",
    "  const lines = [''];",
    "  for (const word of paragraph.split(' ')) {",
    "    const line = lines.at(-1);",
    "    if (line && line.length + word.length + 1 > width) lines.push(word);",
    "    else lines[lines.length - 1] = line ? line + ' ' + word : word;",
    "  }",
    "  process.stdout.write('\\x1b[H' + lines.map(line => '\\x1b[2K  ' + line).join('\\r\\n') + '\\x1b[J');",
    "};",
    "process.stdout.write('\\x1b]2;Antigravity\\x07');",
    "process.stdout.write(Array.from({ length: 100 }, (_, i) => 'AGY_HISTORY_' + i + '\\r\\n').join(''));",
    "process.stdout.on('resize', render);",
    "process.stdin.setRawMode(true);",
    "process.stdin.resume();",
    "render();",
  ].join("\n");
  const agyPane = execFileSync("tmux", [
    ...tmux, "new-session", "-d", "-P", "-F", "#{pane_id}", "-s", agySession, "node", "-e", fixture,
  ], { encoding: "utf8" }).trim();
  const view = () => execFileSync("tmux", [
    ...tmux, "display-message", "-p", "-t", agyPane, "#{pane_mode}:#{scroll_position}",
  ], { encoding: "utf8" }).trim();
  try {
    const interactionFrames: string[] = [];
    page.on("websocket", (socket) => {
      if (!socket.url().includes("/ws/terminal")) return;
      socket.on("framesent", ({ payload }) => {
        if (!Buffer.isBuffer(payload)) return;
        const input = payload.toString("latin1");
        if (input === "\x03" || input.startsWith("\x1b[<") || input.startsWith("\x1b[M")) {
          interactionFrames.push(input);
        }
      });
    });
    const readClipboard = () => page.evaluate(() => navigator.clipboard.readText());
    await context.grantPermissions(["clipboard-read", "clipboard-write"], { origin: E2E_ORIGIN });
    await page.setViewportSize({ width: 1440, height: 900 });
    await page.goto("/mux/session/" + agySession + "?tab=" + agySession);
    await expect(page.locator(".console-shell")).toHaveAttribute("data-scroll-agent", "agy");

    const rows = page.locator(".terminal-host .xterm-rows > div");
    const start = rows.filter({ hasText: "AGY_COPY_START" });
    const end = rows.filter({ hasText: "AGY_COPY_END" });
    await expect(start).toBeVisible();
    await expect(end).toBeVisible();
    const copyMode = page.getByRole("button", { name: "Browser terminal copy mode" });
    await copyMode.click();
    await expect(copyMode).toHaveAttribute("aria-pressed", "true");

    const from = (await start.boundingBox())!;
    const to = (await end.boundingBox())!;
    await page.mouse.move(from.x + 2, from.y + from.height / 2);
    await page.mouse.down();
    await page.mouse.move(to.x + to.width - 2, to.y + to.height / 2, { steps: 6 });
    await page.mouse.up();
    await page.keyboard.press("ControlOrMeta+C");
    await expect.poll(readClipboard).toBe(paragraph);

    expect(view()).toBe(":");
    await page.mouse.wheel(0, -120);
    await expect.poll(view).toBe("copy-mode:1");
    await expect(copyMode).toHaveAttribute("aria-pressed", "true");

    const earlierRow = rows.filter({ hasText: "AGY_HISTORY_" }).first();
    await expect(earlierRow).toBeVisible();
    const earlierText = (await earlierRow.textContent())!.match(/AGY_HISTORY_\d+/)![0];
    const box = (await earlierRow.boundingBox())!;
    await page.mouse.dblclick(box.x + 30, box.y + box.height / 2);
    await page.keyboard.press("ControlOrMeta+C");
    await expect.poll(readClipboard).toBe(earlierText);

    await page.mouse.wheel(0, 120);
    await expect.poll(view).toBe(":");
    await expect(end).toBeVisible();
    expect(interactionFrames).toEqual([]);
  } finally {
    execFileSync("tmux", [...tmux, "kill-session", "-t", "=" + agySession]);
  }
});

test("saved workspace name can be edited in the top-left toolbar with session tabs hidden", async ({
  page,
  request,
}, testInfo) => {
  const workspaceName = "Release coordination room with a deliberately long workspace name";
  const renamedWorkspaceName = "Release review room";
  const response = await request.post("/mux/api/workspaces", {
    data: { name: workspaceName, tabs: [sessionName], groups: [], activeSession: sessionName },
  });
  expect(response.ok()).toBe(true);
  const { workspace } = await response.json();
  const workspaceIdentity = page.getByRole("group", { name: "Current workspace" });
  const consoleBars = page.getByRole("group", { name: "Console bars" });

  try {
    await page.goto(`/mux/session/${sessionName}?workspace=${encodeURIComponent(workspace.id)}`);
    await expect(workspaceIdentity).toHaveText(workspaceName);
    await expect(workspaceIdentity).toHaveAttribute("title", workspaceName);
    for (const width of [1440, 672]) {
      await page.setViewportSize({ width, height: 900 });
      await expect(workspaceIdentity).toBeInViewport();
      const bounds = (await workspaceIdentity.boundingBox())!;
      expect(bounds.x).toBeLessThanOrEqual(12);
      expect(bounds.y).toBeLessThanOrEqual(16);
      expect(bounds.width).toBeLessThanOrEqual(230);
      await expect(workspaceIdentity.locator("strong")).toHaveCSS("text-overflow", "ellipsis");
    }
    await page.setViewportSize({ width: 1440, height: 900 });
    await consoleBars.getByRole("button", { name: "Vertical session tabs" }).click();
    await consoleBars.getByRole("button", { name: "Session tabs", exact: true }).click();
    await expect(page.getByRole("navigation", { name: "Session workspace" })).toBeHidden();
    await expect(workspaceIdentity).toBeVisible();

    const rename = workspaceIdentity.getByRole("button", { name: `Rename workspace ${workspaceName}` });
    await rename.focus();
    await rename.press("Enter");
    const dialog = page.getByRole("dialog", { name: "Rename workspace" });
    const name = dialog.getByRole("textbox", { name: "New workspace name" });
    await expect(name).toBeFocused();
    await expect(name).toHaveValue(workspaceName);
    await name.press("Escape");
    await expect(dialog).toBeHidden();
    await expect(rename).toBeFocused();

    await rename.click();
    await name.fill(renamedWorkspaceName);
    await name.press("Enter");
    await expect(dialog).toBeHidden();
    await expect(workspaceIdentity).toHaveText(renamedWorkspaceName);
    await expect(page).toHaveTitle(/^Release review room - /);
    expect(new URL(page.url()).searchParams.get("workspace")).toBe(workspace.id);
    await page.reload();
    await expect(workspaceIdentity).toHaveText(renamedWorkspaceName);
    await page.screenshot({ path: testInfo.outputPath("saved-workspace-top-left.png") });

    await page.goto(`/mux/session/${sessionName}?tab=${encodeURIComponent(sessionName)}`);
    await expect(workspaceIdentity).toHaveText("Temporary workspace");
    await expect(workspaceIdentity.getByRole("button", { name: /Rename workspace/ })).toHaveCount(0);
    await expect(workspaceIdentity).toBeInViewport();
    await page.screenshot({ path: testInfo.outputPath("temporary-workspace-top-left.png") });
  } finally {
    await request.delete(`/mux/api/workspaces/${encodeURIComponent(workspace.id)}`);
  }
});

test("desktop header hides and restores while preserving the live terminal and mobile navigation", async ({
  page,
}, testInfo) => {
  let terminalSocketCount = 0;
  page.on("websocket", (socket) => {
    if (socket.url().includes("/ws/terminal")) terminalSocketCount += 1;
  });
  await page.setViewportSize({ width: 1440, height: 900 });
  await page.goto(`/mux/session/${sessionName}?tab=${encodeURIComponent(sessionName)}`);
  await expect(page.locator(".connection-badge")).toContainText("Live");
  const header = page.locator("#muxdeck-console-header");
  const toolbar = page.getByRole("group", { name: "Console bars" });
  const toggle = toolbar.getByRole("button", { name: "Console header", exact: true });
  const hide = header.getByRole("button", { name: "Hide console header", exact: true });
  const terminal = page.locator(".terminal-host .xterm");
  const originalTerminal = await terminal.elementHandle();
  const draft = page.getByRole("textbox", { name: "Staged input", exact: true });
  await draft.fill("Keep this draft when the header is hidden");
  const inputFrameCount = await trackTerminalInputFrames(page, ["click", "keydown"]);

  for (const orientation of ["horizontal", "vertical"]) {
    if (orientation === "vertical") {
      await toolbar.getByRole("button", { name: "Vertical session tabs" }).click();
    }
    const before = (await terminal.boundingBox())!;
    const headerHeight = (await header.boundingBox())!.height;
    await hide.click();
    await expect(header).toBeHidden();
    await expect(toggle).toHaveAttribute("aria-pressed", "false");
    await expect(toolbar).toBeVisible();
    await expect(draft).toHaveValue("Keep this draft when the header is hidden");
    await expect.poll(async () => (await terminal.boundingBox())!.height)
      .toBeGreaterThanOrEqual(before.height + headerHeight - 1);
    await page.screenshot({ path: testInfo.outputPath(`header-hidden-${orientation}.png`) });

    if (orientation === "horizontal") {
      await toolbar.getByRole("button", { name: "Enter desktop terminal focus" }).click();
      await page.getByRole("button", { name: "Exit desktop terminal focus" }).click();
      await expect(header).toBeHidden();
    }
    await toggle.click();
    await expect(header).toBeVisible();
    await expect(toggle).toHaveAttribute("aria-pressed", "true");
  }

  const inputToggle = toolbar.getByRole("button", { name: "Staged input", exact: true });
  const runVisibilityCommand = async () => {
    await page.keyboard.press("Control+Shift+H");
    const palette = page.getByRole("dialog", { name: "Run a command" });
    const commandSearch = palette.getByRole("combobox", { name: "Search commands" });
    await commandSearch.fill("hid");
    await expect(palette.getByRole("option", { selected: true })).toContainText(
      "Toggle staged input and header buttons",
    );
    await commandSearch.press("Enter");
  };
  await runVisibilityCommand();
  await expect(header).toBeHidden();
  await expect(page.locator(".staged-composer")).toBeHidden();
  await expect(toggle).toHaveAttribute("aria-pressed", "false");
  await expect(inputToggle).toHaveAttribute("aria-pressed", "false");
  await expect(page.getByRole("tablist", { name: "Session workspace tabs" })).toBeVisible();

  await runVisibilityCommand();
  await expect(header).toBeVisible();
  await expect(draft).toHaveValue("Keep this draft when the header is hidden");

  await inputToggle.click();
  await expect(toggle).toHaveAttribute("aria-pressed", "true");
  await expect(inputToggle).toHaveAttribute("aria-pressed", "false");
  await page.keyboard.press("Control+Shift+Z");
  await page.keyboard.press("v");
  await expect(toggle).toHaveAttribute("aria-pressed", "false");
  await expect(inputToggle).toHaveAttribute("aria-pressed", "false");
  await page.keyboard.press("Control+Shift+Z");
  await page.keyboard.press("v");
  await expect(header).toBeVisible();
  await expect(draft).toHaveValue("Keep this draft when the header is hidden");

  await header.getByRole("button", { name: "Light theme", exact: true }).click();
  await page.setViewportSize({ width: 672, height: 900 });
  await expect(hide).toBeInViewport();
  await page.screenshot({ path: testInfo.outputPath("header-hide-control-light.png") });
  await header.getByRole("button", { name: /Show all console controls/ }).click();
  await expect(page.getByRole("group", { name: "All console controls" })).toBeVisible();
  await hide.click();
  await expect(header).toBeHidden();
  await expect(page.getByRole("group", { name: "All console controls" })).toHaveCount(0);
  await page.setViewportSize({ width: 390, height: 844 });
  await expect(header).toBeVisible();
  await expect(page.getByRole("button", { name: "Hide console header" })).toHaveCount(0);
  await expect(page.getByRole("navigation", { name: "Mobile console focus" })).toBeVisible();
  await page.setViewportSize({ width: 1440, height: 900 });
  await expect(header).toBeHidden();
  await toggle.click();
  await expect(header).toBeVisible();
  expect(await terminal.evaluate((element, original) => element === original, originalTerminal)).toBe(true);
  expect(terminalSocketCount).toBe(1);
  expect(await inputFrameCount()).toBe(0);
});

test("desktop terminal focus fills the viewport without replacing the live session", async ({
  page,
}, testInfo) => {
  test.setTimeout(45_000);
  let terminalSocketCount = 0;
  page.on("websocket", (socket) => {
    if (socket.url().includes("/ws/terminal")) terminalSocketCount += 1;
  });

  await page.setViewportSize({ width: 1440, height: 900 });
  await page.goto(`/mux/session/${sessionName}?tab=${encodeURIComponent(sessionName)}`);
  await expect(page.locator(".connection-badge")).toContainText("Live", {
    timeout: 10_000,
  });
  await expect.poll(() => terminalSocketCount).toBe(1);

  const header = page.locator(".console-header");
  await expect(header).toHaveCSS("display", "grid");
  for (const width of [1440, 2048]) {
    await page.setViewportSize({ width, height: 900 });
    expect((await header.boundingBox())!.height).toBeLessThanOrEqual(width >= 2000 ? 64 : 104);
    const controls = header.locator(".console-actions");
    for (const control of await controls.locator("button, a").all()) {
      await expect(control).toHaveAccessibleName(/.+/);
      await expect(control).toHaveAttribute("title", /.+/);
      await expect(control.locator("svg").first()).toBeVisible();
      expect((await control.boundingBox())!.height).toBe(32);
    }
    await expect(header.getByRole("button", { name: /^Work links/ })).toBeInViewport();
    await expect(header.getByRole("button", { name: "Choose themes", exact: true })).toBeInViewport();
    await page.screenshot({ path: testInfo.outputPath(`compact-console-header-${width}-dark.png`) });
  }
  await header.getByRole("button", { name: "Light theme", exact: true }).click();
  await expect(header.getByRole("button", { name: "Pane scrollback", exact: true }))
    .toHaveCSS("background-color", "rgb(255, 253, 248)");
  await page.screenshot({ path: testInfo.outputPath("compact-console-header-light.png") });
  await header.getByRole("button", { name: "Light theme", exact: true }).click();
  await page.setViewportSize({ width: 1440, height: 900 });

  const terminalKeydownFrameCount = await trackTerminalInputFrames(page);

  const shell = page.locator(".console-shell");
  const terminalStage = page.locator(".terminal-stage");
  const terminalElement = page.locator(".terminal-host .xterm");
  const stagedInput = page.getByRole("textbox", { name: "Staged input" });
  const consoleBars = page.getByRole("group", { name: "Console bars" });
  const terminalShortcuts = page.getByRole("group", { name: "Terminal input shortcuts" });
  const enterFocus = consoleBars.getByRole("button", {
    name: "Enter desktop terminal focus",
  });
  await expect(enterFocus).toBeVisible();
  await expect(enterFocus).toHaveAttribute("aria-keyshortcuts", "Control+Shift+F");
  await expect(terminalShortcuts.getByRole("button", {
    name: "Enter desktop terminal focus",
  })).toHaveCount(0);
  await stagedInput.fill("desktop focus keeps this draft");

  const standardStageHeight = (await terminalStage.boundingBox())!.height;
  const standardPaneHeight = workspacePaneHeight(sessionName);
  const sessionIdentity = workspaceTmuxIdentity(sessionName);
  const socketCountBeforeFocus = terminalSocketCount;
  const urlBeforeFocus = page.url();
  const historyLengthBeforeFocus = await page.evaluate(() => window.history.length);
  await terminalElement.evaluate((element) => {
    Object.defineProperty(window, "__muxdeckDesktopFocusTerminal", { value: element });
  });

  const keydownFrameCountBeforeFocus = await terminalKeydownFrameCount();
  await page.keyboard.press("Control+Shift+F");
  await expect(shell).toHaveAttribute("data-desktop-focus", "true");
  await expect(page.locator(".xterm-helper-textarea")).toBeFocused();
  expect(await terminalKeydownFrameCount()).toBe(keydownFrameCountBeforeFocus);
  const exitFocus = page.getByRole("button", {
    name: "Exit desktop terminal focus",
  });
  const focusControls = page.getByRole("group", {
    name: "Desktop terminal focus controls",
  });
  const focusRedraw = focusControls.getByRole("button", {
    name: "Redraw terminal display",
  });
  const focusInput = focusControls.getByRole("button", {
    name: "Show floating staged input",
  });
  const focusShortcuts = focusControls.locator(".desktop-terminal-focus-shortcuts");
  await expect(focusControls.getByRole("button", { name: "Switch workspace session" }))
    .toBeInViewport();
  await expect(focusRedraw).toBeVisible();
  await expect(focusRedraw).toBeInViewport();
  await expect(focusInput).toBeVisible();
  await expect(focusInput).toHaveAttribute("aria-keyshortcuts", "Control+Shift+Y");
  await expect(focusShortcuts).toHaveAccessibleName("Show all buttons");
  await expect(focusShortcuts).toHaveAttribute("aria-expanded", "false");
  await expect(focusShortcuts).toHaveAttribute(
    "aria-controls",
    "muxdeck-active-console-floating-buttons",
  );
  await expect(exitFocus).toBeVisible();
  await expect(exitFocus).toBeInViewport();
  await expect(exitFocus).toHaveAttribute("aria-pressed", "true");
  await expect(exitFocus).toHaveAttribute("aria-keyshortcuts", "Control+Shift+F");
  const exitBox = await exitFocus.boundingBox();
  expect(exitBox).not.toBeNull();
  expect(exitBox!.width).toBeGreaterThanOrEqual(64);
  expect(exitBox!.height).toBeGreaterThanOrEqual(36);
  await focusRedraw.click();
  await expect(shell).toHaveAttribute("data-desktop-focus", "true");
  await expect(page.locator(".xterm-helper-textarea")).toBeFocused();
  expect(terminalSocketCount).toBe(socketCountBeforeFocus);
  expect(workspaceTmuxIdentity(sessionName)).toBe(sessionIdentity);
  await expect(page.locator(".console-bar-toolbar")).toBeHidden();
  await expect(page.locator(".console-header")).toBeHidden();
  await expect(page.locator(".console-session-navigation")).toBeHidden();
  await expect(page.locator(".terminal-coordinate")).toBeHidden();
  await expect(page.locator(".input-dock")).toBeHidden();
  await expect(page.locator(".terminal-view-controls")).toBeHidden();

  const shortcutDock = page.locator(".input-dock");
  const shortcutStrip = page.getByRole("group", { name: "Terminal input shortcuts" });
  await expect(shortcutDock).toHaveAttribute("id", "muxdeck-active-console-floating-buttons");
  await focusShortcuts.click();
  await expect(shell).toHaveAttribute("data-desktop-focus-shortcuts", "true");
  await expect(focusShortcuts).toHaveAccessibleName("Hide all buttons");
  await expect(focusShortcuts).toHaveAttribute("aria-expanded", "true");
  await expect(shortcutDock).toBeVisible();
  await expect(shortcutDock).toHaveCSS("position", "absolute");
  const moveShortcutPanel = shortcutDock.getByRole("button", {
    name: "Collapse floating button panel",
  });
  await expect(moveShortcutPanel).toBeVisible();
  await expect(moveShortcutPanel).toHaveCSS("cursor", "grab");
  await expect(shortcutStrip.getByRole("button", { name: "Raw terminal keyboard" }))
    .toBeVisible();
  await expect(shortcutStrip.getByRole("button", { name: "Edit title and tags" }))
    .toBeVisible();
  await expect(shortcutStrip.getByRole("button", { name: "Open snippets" }))
    .toBeVisible();
  await expect(shortcutStrip.getByRole("button", { name: "Paste to draft" }))
    .toBeInViewport();
  const floatingPanelGeometry = await page.evaluate(() => {
    const panel = document.querySelector<HTMLElement>(".input-dock")!
      .getBoundingClientRect();
    const stage = document.querySelector<HTMLElement>(".terminal-stage")!
      .getBoundingClientRect();
    return {
      panel: [panel.left, panel.top, panel.right, panel.bottom],
      stage: [stage.left, stage.top, stage.right, stage.bottom],
      viewport: [window.innerWidth, window.innerHeight],
    };
  });
  expect(floatingPanelGeometry.panel[0]).toBeGreaterThan(0);
  expect(floatingPanelGeometry.panel[1]).toBeGreaterThan(0);
  expect(floatingPanelGeometry.panel[2]).toBeLessThan(floatingPanelGeometry.viewport[0]);
  expect(floatingPanelGeometry.panel[3]).toBeLessThan(floatingPanelGeometry.viewport[1]);
  expect(floatingPanelGeometry.stage).toEqual([0, 0, 1440, 900]);

  const initialPanelBox = await shortcutDock.boundingBox();
  const moveHandleBox = await moveShortcutPanel.boundingBox();
  expect(initialPanelBox).not.toBeNull();
  expect(moveHandleBox).not.toBeNull();
  await page.mouse.move(
    moveHandleBox!.x + (moveHandleBox!.width / 2),
    moveHandleBox!.y + (moveHandleBox!.height / 2),
  );
  await page.mouse.down();
  await page.mouse.move(
    Math.max(1, moveHandleBox!.x - 100),
    moveHandleBox!.y - 160,
    { steps: 8 },
  );
  await page.mouse.up();
  await expect(page.locator("html")).not.toHaveClass(/desktop-focus-shortcuts-moving/);
  await expect.poll(async () => (await shortcutDock.boundingBox())!.x)
    .toBeLessThan(initialPanelBox!.x);
  const movedPanelBox = (await shortcutDock.boundingBox())!;
  expect(movedPanelBox.x).toBeGreaterThanOrEqual(11);
  expect(movedPanelBox.y).toBeGreaterThanOrEqual(11);
  expect(movedPanelBox.x + movedPanelBox.width).toBeLessThanOrEqual(1429);
  expect(movedPanelBox.y + movedPanelBox.height).toBeLessThanOrEqual(889);
  expect((await terminalStage.boundingBox())!.height).toBe(900);

  await moveShortcutPanel.focus();
  const xBeforeKeyboardMove = Number(await shell.evaluate((element) => (
    element.style.getPropertyValue("--desktop-focus-shortcuts-x").replace("px", "")
  )));
  await page.keyboard.press("ArrowRight");
  await expect.poll(() => shell.evaluate((element) => Number(
    element.style.getPropertyValue("--desktop-focus-shortcuts-x").replace("px", ""),
  ))).toBe(xBeforeKeyboardMove + 16);
  await page.keyboard.press("Enter");
  await expect.poll(() => shell.evaluate((element) => [
    element.style.getPropertyValue("--desktop-focus-shortcuts-x"),
    element.style.getPropertyValue("--desktop-focus-shortcuts-y"),
  ])).toEqual(["0px", "0px"]);
  await expect.poll(async () => (await shortcutDock.boundingBox())!.x)
    .toBeCloseTo(initialPanelBox!.x, 0);
  await expect.poll(async () => (await shortcutDock.boundingBox())!.y)
    .toBeCloseTo(initialPanelBox!.y, 0);

  const expandShortcutPanel = shortcutDock.getByRole("button", { name: "Expand floating button panel" });
  await moveShortcutPanel.click({ position: { x: 18, y: 17 } });
  await expect(expandShortcutPanel).toHaveAttribute("aria-expanded", "false");
  await expect(shortcutDock.getByRole("button")).toHaveCount(1);
  await expect(shortcutStrip).toBeHidden();
  const compactBox = (await shortcutDock.boundingBox())!;
  expect(compactBox.width).toBeLessThanOrEqual(40);
  expect(compactBox.height).toBeLessThanOrEqual(40);
  expect(compactBox.x).toBeCloseTo(initialPanelBox!.x, 0);
  expect(compactBox.y + compactBox.height).toBeCloseTo(initialPanelBox!.y + initialPanelBox!.height, 0);

  const compactCenter = { x: compactBox.x + compactBox.width / 2, y: compactBox.y + compactBox.height / 2 };
  await page.mouse.move(compactCenter.x, compactCenter.y);
  await page.mouse.down();
  await page.mouse.move(compactCenter.x + 64, compactCenter.y - 70, { steps: 6 });
  await page.mouse.up();
  await expect.poll(async () => (await expandShortcutPanel.boundingBox())!.y)
    .toBeLessThan(compactBox.y - 60);
  await expandShortcutPanel.click();
  await expect(shortcutStrip).toBeVisible();
  await moveShortcutPanel.press("Space");
  await expect(expandShortcutPanel).toBeFocused();
  await expandShortcutPanel.press("Space");
  await expect(shortcutStrip).toBeVisible();
  expect(await terminalStage.boundingBox()).toEqual({ x: 0, y: 0, width: 1440, height: 900 });

  const moreKeys = shortcutStrip.locator(".other-keys-toggle");
  await moreKeys.click();
  const otherKeys = page.getByRole("group", { name: "Other keys" });
  await expect(otherKeys).toBeVisible();
  await expect(otherKeys.getByRole("button", { name: "Right" })).toBeInViewport();
  await expect(otherKeys.getByRole("button", { name: "End - move to end of line" }))
    .toBeInViewport();
  await moreKeys.click();
  await expect(otherKeys).toBeHidden();

  await focusShortcuts.click();
  await expect(shell).toHaveAttribute("data-desktop-focus-shortcuts", "false");
  await expect(focusShortcuts).toHaveAccessibleName("Show all buttons");
  await expect(shortcutDock).toBeHidden();
  await expect(page.locator(".xterm-helper-textarea")).toBeFocused();

  expect((await terminalStage.boundingBox())!.height).toBeGreaterThan(standardStageHeight);
  await expect.poll(() => workspacePaneHeight(sessionName)).toBeGreaterThan(standardPaneHeight);
  const focusedPaneHeight = workspacePaneHeight(sessionName);
  const focusedGeometry = await page.evaluate(() => {
    const rect = (selector: string) => document.querySelector<HTMLElement>(selector)!
      .getBoundingClientRect();
    const shellRect = rect(".console-shell");
    const viewRect = rect(".terminal-view");
    const stageRect = rect(".terminal-stage");
    const hostRect = rect(".terminal-host");
    return {
      shell: [shellRect.left, shellRect.top, shellRect.right, shellRect.bottom],
      view: [viewRect.left, viewRect.top, viewRect.right, viewRect.bottom],
      stage: [stageRect.left, stageRect.top, stageRect.right, stageRect.bottom],
      host: [hostRect.left, hostRect.top, hostRect.right, hostRect.bottom],
      stagePadding: getComputedStyle(document.querySelector(".terminal-stage")!).padding,
      hostPadding: getComputedStyle(document.querySelector(".terminal-host")!).padding,
      viewport: [0, 0, window.innerWidth, window.innerHeight],
      overflowFree: document.documentElement.scrollWidth <= window.innerWidth
        && document.documentElement.scrollHeight <= window.innerHeight,
    };
  });
  expect(focusedGeometry).toEqual({
    shell: [0, 0, 1440, 900],
    view: [0, 0, 1440, 900],
    stage: [0, 0, 1440, 900],
    host: [0, 0, 1440, 900],
    stagePadding: "0px",
    hostPadding: "0px",
    viewport: [0, 0, 1440, 900],
    overflowFree: true,
  });
  expect(await terminalElement.evaluate((element) => (
    element === (window as Window & { __muxdeckDesktopFocusTerminal: Element })
      .__muxdeckDesktopFocusTerminal
  ))).toBe(true);
  expect(terminalSocketCount).toBe(socketCountBeforeFocus);
  expect(workspaceTmuxIdentity(sessionName)).toBe(sessionIdentity);
  expect(page.url()).toBe(urlBeforeFocus);
  expect(await page.evaluate(() => window.history.length)).toBe(historyLengthBeforeFocus);
  await page.screenshot({ path: "artifacts/terminal-desktop-focus.png" });

  await exitFocus.click();
  await expect(shell).toHaveAttribute("data-desktop-focus", "false");
  await expect(page.locator(".xterm-helper-textarea")).toBeFocused();
  await expect(enterFocus).toBeVisible();
  await expect(page.locator(".console-header")).toBeVisible();
  await expect(stagedInput).toHaveValue("desktop focus keeps this draft");
  await expect.poll(() => workspacePaneHeight(sessionName)).toBeLessThan(focusedPaneHeight);
  expect(await terminalElement.evaluate((element) => (
    element === (window as Window & { __muxdeckDesktopFocusTerminal: Element })
      .__muxdeckDesktopFocusTerminal
  ))).toBe(true);
  expect(terminalSocketCount).toBe(socketCountBeforeFocus);
  expect(workspaceTmuxIdentity(sessionName)).toBe(sessionIdentity);
  expect(page.url()).toBe(urlBeforeFocus);
  expect(await page.evaluate(() => window.history.length)).toBe(historyLengthBeforeFocus);

  const keydownFrameCountBeforeReenter = await terminalKeydownFrameCount();
  await page.keyboard.press("Control+Shift+F");
  await expect(shell).toHaveAttribute("data-desktop-focus", "true");
  await expect(page.locator(".xterm-helper-textarea")).toBeFocused();
  expect(await terminalKeydownFrameCount()).toBe(keydownFrameCountBeforeReenter);
  const keydownFrameCountBeforeExit = await terminalKeydownFrameCount();
  await page.keyboard.press("Control+Shift+F");
  await expect(shell).toHaveAttribute("data-desktop-focus", "false");
  await expect(page.locator(".xterm-helper-textarea")).toBeFocused();
  expect(await terminalKeydownFrameCount()).toBe(keydownFrameCountBeforeExit);

  await enterFocus.click();
  await expect(shell).toHaveAttribute("data-desktop-focus", "true");
  await page.setViewportSize({ width: 390, height: 700 });
  await expect(shell).toHaveAttribute("data-desktop-focus", "false");
  await expect(exitFocus).toBeHidden();
  await expect(page.getByRole("navigation", { name: "Mobile console focus" })).toBeVisible();
  expect(terminalSocketCount).toBe(socketCountBeforeFocus);
  expect(workspaceTmuxIdentity(sessionName)).toBe(sessionIdentity);
  expect(page.url()).toBe(urlBeforeFocus);
});

test("mobile Focus floats shortcut buttons without changing desktop focus", async ({ browser }, testInfo) => {
  test.setTimeout(45_000);
  const mobileContext = await browser.newContext({
    viewport: { width: 390, height: 844 }, isMobile: true, hasTouch: true,
  });
  const mobilePage = await mobileContext.newPage();
  let terminalSocketCount = 0;
  mobilePage.on("websocket", (socket) => {
    if (socket.url().includes("/ws/terminal")) terminalSocketCount += 1;
  });
  try {
    await authenticatePage(mobilePage);
    await mobilePage.goto(`/mux/session/${sessionName}?tab=${encodeURIComponent(sessionName)}`);
    await expect(mobilePage.locator(".connection-badge")).toContainText("Live");
    const identity = workspaceTmuxIdentity(sessionName);
    const inputFrames = await trackTerminalInputFrames(mobilePage,
      ["keydown", "pointerdown", "pointermove", "pointerup", "click"]);
    const shell = mobilePage.locator(".console-shell");
    const navigation = mobilePage.getByRole("navigation", { name: "Mobile console focus" });
    const focus = navigation.getByRole("button", { name: "Enter mobile focus" });
    const panel = mobilePage.locator(".input-dock");
    const controls = mobilePage.getByRole("group", { name: "Mobile terminal focus controls" });
    const terminalStage = mobilePage.locator(".terminal-stage");
    const terminalElement = mobilePage.locator(".terminal-host .xterm");
    await terminalElement.evaluate((element) => {
      Object.defineProperty(window, "__mobileFocusTerminal", { value: element });
    });
    await navigation.getByRole("button", { name: "Input", exact: true }).click();
    const draft = mobilePage.getByRole("textbox", { name: "Staged input" });
    await draft.fill("Keep this mobile Focus draft");
    const url = mobilePage.url();
    const socketCount = terminalSocketCount;
    await focus.click();

    await expect(shell).toHaveAttribute("data-mobile-terminal-focus", "true");
    await expect(shell).toHaveAttribute("data-desktop-focus", "false");
    await expect(navigation).toBeHidden();
    await expect(mobilePage.locator(".console-header")).toBeHidden();
    await expect(mobilePage.locator(".terminal-view-controls")).toBeHidden();
    await expect(draft).toBeHidden();
    await expect(controls).toBeVisible();
    await expect(panel).toHaveCSS("position", "absolute");
    await expect(panel).toBeInViewport();
    const tabButton = panel.getByRole("button", { name: "Tab", exact: true });
    await expect(tabButton).toBeVisible();
    const fullTerminal = (await terminalStage.boundingBox())!;
    const shellBox = (await shell.boundingBox())!;
    expect(Math.abs(fullTerminal.width - shellBox.width)).toBeLessThanOrEqual(1);
    expect(Math.abs(fullTerminal.height - shellBox.height)).toBeLessThanOrEqual(1);
    expect(Math.abs(fullTerminal.y - shellBox.y)).toBeLessThanOrEqual(1);

    const cdp = await mobileContext.newCDPSession(mobilePage);
    const dragHandleUp = async (handle: Locator, distance: number) => {
      const box = (await handle.boundingBox())!;
      const point = { x: box.x + box.width / 2, y: box.y + box.height / 2 };
      await cdp.send("Input.dispatchTouchEvent", { type: "touchStart", touchPoints: [point] });
      await cdp.send("Input.dispatchTouchEvent", {
        type: "touchMove", touchPoints: [{ ...point, y: point.y - distance }],
      });
      await cdp.send("Input.dispatchTouchEvent", { type: "touchEnd", touchPoints: [] });
    };
    const collapsePanel = panel.getByRole("button", { name: "Collapse floating button panel" });
    const expandPanel = panel.getByRole("button", { name: "Expand floating button panel" });
    const beforeMove = (await panel.boundingBox())!;
    await dragHandleUp(collapsePanel, 100);
    await expect.poll(async () => (await panel.boundingBox())!.y).toBeLessThan(beforeMove.y - 70);
    await mobilePage.screenshot({ path: testInfo.outputPath("mobile-focus-dark.png") });

    const moveIcon = (await collapsePanel.locator("svg").boundingBox())!;
    await mobilePage.touchscreen.tap(moveIcon.x + moveIcon.width / 2, moveIcon.y + moveIcon.height / 2);
    await expect(expandPanel).toHaveAttribute("aria-expanded", "false");
    await expect(panel.getByRole("button")).toHaveCount(1);
    await expect(expandPanel).toHaveText("");
    await expect(tabButton).toBeHidden();
    const compactBox = (await panel.boundingBox())!;
    expect(compactBox.width).toBeGreaterThanOrEqual(44);
    expect(compactBox.width).toBeLessThanOrEqual(48);
    expect(compactBox.height).toBeGreaterThanOrEqual(44);
    expect(compactBox.height).toBeLessThanOrEqual(48);
    expect(await terminalStage.boundingBox()).toEqual(fullTerminal);
    await dragHandleUp(expandPanel, 72);
    await expect.poll(async () => (await panel.boundingBox())!.y).toBeLessThan(compactBox.y - 60);
    await expect(expandPanel).toBeInViewport();
    await mobilePage.screenshot({ path: testInfo.outputPath("mobile-focus-collapsed.png") });
    await expandPanel.tap();
    await expect(collapsePanel).toHaveAttribute("aria-expanded", "true");
    await expect(tabButton).toBeVisible();

    await controls.getByRole("button", { name: "Hide mobile terminal buttons" }).click();
    await expect(panel).toBeHidden();
    expect(await terminalStage.boundingBox()).toEqual(fullTerminal);
    await controls.getByRole("button", { name: "Show mobile terminal buttons" }).click();
    await expect(panel).toBeVisible();
    await controls.getByRole("button", { name: "Open staged input" }).click();
    await expect(draft).toBeVisible();
    await expect(draft).toHaveValue("Keep this mobile Focus draft");
    await expect(shell).toHaveAttribute("data-mobile-terminal-focus", "false");
    await focus.click();
    await mobilePage.getByRole("button", { name: "Light theme", exact: true, includeHidden: true }).first()
      .evaluate((button: HTMLButtonElement) => button.click());
    await expect(mobilePage.locator("html")).toHaveAttribute("data-theme", "light");
    await expect(panel).toHaveCSS("background-color", "rgb(255, 253, 248)");
    await expect(controls.getByRole("button").first()).toHaveCSS("color", "rgb(34, 38, 31)");
    await mobilePage.setViewportSize({ width: 320, height: 700 });
    await panel.getByRole("button", { name: "Show other keys" }).click();
    const lastKey = panel.locator(".other-key-panel .key-button").last();
    await lastKey.scrollIntoViewIfNeeded();
    await expect(lastKey).toBeInViewport();
    expect(await panel.evaluate((element) => element.scrollWidth <= element.clientWidth)).toBe(true);
    await mobilePage.screenshot({ path: testInfo.outputPath("mobile-focus-light-narrow.png") });
    await mobilePage.setViewportSize({ width: 844, height: 390 });
    await expect(shell).toHaveAttribute("data-mobile-terminal-focus", "true");
    await expect(panel).toBeInViewport();
    const rotatedPanel = (await panel.boundingBox())!;
    expect(rotatedPanel.x).toBeGreaterThanOrEqual(11);
    expect(rotatedPanel.y).toBeGreaterThanOrEqual(11);
    expect(rotatedPanel.x + rotatedPanel.width).toBeLessThanOrEqual(833);
    expect(rotatedPanel.y + rotatedPanel.height).toBeLessThanOrEqual(379);
    for (const button of await controls.getByRole("button").all()) {
      await expect(button).toBeInViewport();
      const box = (await button.boundingBox())!;
      expect(box.width).toBeGreaterThanOrEqual(44);
      expect(box.height).toBeGreaterThanOrEqual(44);
    }
    await mobilePage.screenshot({ path: testInfo.outputPath("mobile-focus-light-landscape.png") });
    await controls.getByRole("button", { name: "Exit mobile terminal focus" }).click();
    await expect(navigation).toBeVisible();
    await expect(mobilePage.locator(".terminal-view-controls")).toBeVisible();
    await expect(panel).toBeHidden();
    await focus.click();
    await mobilePage.setViewportSize({ width: 1440, height: 900 });
    await expect(shell).toHaveAttribute("data-mobile-terminal-focus", "false");
    await expect(shell).toHaveAttribute("data-mobile-distraction-free", "false");
    await expect(controls).toHaveCount(0);
    await expect(focus).toHaveCount(0);
    await expect(mobilePage.getByRole("button", { name: "Enter desktop terminal focus" })).toBeVisible();
    await expect(mobilePage.locator(".console-header")).toBeVisible();
    expect(await terminalElement.evaluate((element) => (
      element === (window as Window & { __mobileFocusTerminal: Element }).__mobileFocusTerminal
    ))).toBe(true);
    expect(terminalSocketCount).toBe(socketCount);
    expect(mobilePage.url()).toBe(url);
    expect(workspaceTmuxIdentity(sessionName)).toBe(identity);
    expect(await inputFrames()).toBe(0);
  } finally {
    await mobileContext.close();
  }
});

test("session name and title copy independently from the console header on desktop and mobile", async ({
  page, request, context,
}, testInfo) => {
  const title = "Release review: copy this session title – α";
  expect((await request.put("/mux/api/session-title", {
    data: { session: sessionName, title },
  })).ok()).toBe(true);
  await context.grantPermissions(["clipboard-read", "clipboard-write"]);
  try {
    await page.setViewportSize({ width: 1440, height: 900 });
    await page.goto(`/mux/session/${sessionName}?tab=${sessionName}`);
    await expect(page.getByRole("heading", { name: title, exact: true })).toBeVisible();
    await expect(page.locator(".connection-badge")).toContainText("Live");
    const frames = await trackTerminalInputFrames(page, ["click", "keydown"]);
    const header = page.locator(".console-header");
    const copyTitle = header.getByRole("button", { name: "Copy session title", exact: true });
    const copyName = header.getByRole("button", { name: "Copy session name", exact: true });
    const edit = header.getByRole("button", { name: `${title}, edit session name and title` });
    const displayedName = header.locator(".console-session-name").getByText(sessionName, { exact: true });
    await expect(displayedName).toBeVisible();
    await expect(copyTitle).toBeInViewport();
    await expect(copyName).toBeInViewport();
    await header.screenshot({ path: testInfo.outputPath("session-identity-desktop.png") });
    await copyTitle.focus();
    await page.keyboard.press("Enter");
    await expect(copyTitle).toHaveAttribute("title", "Session title copied");
    expect(await page.evaluate(() => navigator.clipboard.readText())).toBe(title);
    await copyName.click();
    await expect(copyName).toHaveAttribute("title", "Session name copied");
    expect(await page.evaluate(() => navigator.clipboard.readText())).toBe(sessionName);

    await page.setViewportSize({ width: 320, height: 740 });
    for (const button of [edit, copyTitle, copyName]) {
      await expect(button).toBeInViewport();
      const box = (await button.boundingBox())!;
      expect(box.width).toBeGreaterThanOrEqual(44);
      expect(box.height).toBeGreaterThanOrEqual(44);
    }
    expect(await displayedName.evaluate((element) => element.scrollWidth <= element.clientWidth)).toBe(true);
    expect(await page.evaluate(() => document.documentElement.scrollWidth <= window.innerWidth)).toBe(true);
    await header.screenshot({ path: testInfo.outputPath("session-identity-mobile.png") });
    await copyTitle.click();
    await expect(copyTitle).toHaveAttribute("title", "Session title copied");
    expect(await page.evaluate(() => navigator.clipboard.readText())).toBe(title);
    await copyName.click();
    await expect(copyName).toHaveAttribute("title", "Session name copied");
    expect(await page.evaluate(() => navigator.clipboard.readText())).toBe(sessionName);

    expect((await request.put("/mux/api/session-title", {
      data: { session: sessionName, title: "" },
    })).ok()).toBe(true);
    await expect(page.getByRole("heading", { name: sessionName, exact: true })).toBeVisible();
    await expect(copyTitle).toHaveCount(0);
    await expect(copyName).toHaveAttribute("title", "Copy session name");
    await copyName.click();
    await expect(copyName).toHaveAttribute("title", "Session name copied");
    expect(await page.evaluate(() => navigator.clipboard.readText())).toBe(sessionName);
    expect(await frames()).toBe(0);
  } finally {
    await request.put("/mux/api/session-title", { data: { session: sessionName, title: "" } });
  }
});

test("session history stays before the title and works in Focus without losing drafts", async ({
  page, request,
}, testInfo) => {
  const first = `${sessionName}-focus-first`;
  const second = `${sessionName}-focus-second`;
  const third = `${sessionName}-focus-third`;
  const tabs = [first, second, third];
  for (const name of tabs) {
    execFileSync("tmux", [...tmux, "new-session", "-d", "-s", name, "bash", "--noprofile", "--norc"]);
  }
  try {
    const title = await request.put("/mux/api/session-title", {
      data: { session: second, title: "Focus switch target" },
    });
    expect(title.ok()).toBe(true);
    await page.setViewportSize({ width: 1440, height: 900 });
    await page.goto(`/mux/session/${first}?${tabs.map((name) => `tab=${encodeURIComponent(name)}`).join("&")}`);
    await expect(page.locator(".connection-badge")).toContainText("Live");
    await page.getByRole("textbox", { name: "Staged input" }).fill("Keep this session draft");

    const inventoryRequests: string[] = [];
    page.on("request", (request) => {
      if (/\/api\/sessions(?:\/stream)?$/.test(new URL(request.url()).pathname)) {
        inventoryRequests.push(request.url());
      }
    });
    const preservedControls = await page.evaluateHandle(() => (
      [".console-shell", ".console-header", ".console-actions", ".console-session-navigation",
        ".input-dock", "#muxdeck-terminal-shortcuts", ".console-title-line h1"]
        .map((selector) => document.querySelector(selector))
    ));

    const terminalKeydownFrameCount = await trackTerminalInputFrames(page);

    const shell = page.locator(".console-shell");
    const enterFocus = page.getByRole("button", { name: "Enter desktop terminal focus" });
    const exitFocus = page.getByRole("button", { name: "Exit desktop terminal focus" });
    const switcher = page.getByRole("button", { name: "Switch workspace session" });
    const back = page.getByRole("button", { name: "Back to previous session" });
    const forward = page.getByRole("button", { name: "Forward to next session" });
    const recent = page.getByRole("button", { name: "Recent sessions", exact: true });
    const recentPicker = page.getByRole("dialog", { name: "Recent sessions" });
    const dialog = page.getByRole("dialog", { name: "Jump to tab" });
    const search = dialog.getByRole("combobox");

    const titleLine = page.locator(".console-title-line");
    await expect(titleLine.getByRole("group", { name: "Session navigation" })).toBeVisible();
    await expect(back).toBeDisabled();
    await expect(forward).toBeDisabled();
    const arrowBounds = () => Promise.all([back.boundingBox(), forward.boundingBox()]);
    const initialBounds = await arrowBounds();
    await page.keyboard.press("Control+Shift+2");
    await expectRoute(page, `/mux/session/${second}`, tabs);
    await expect(titleLine.getByRole("heading")).toHaveText("Focus switch target");
    expect(await arrowBounds()).toEqual(initialBounds);
    await expect(back).toHaveAttribute("title", `Back to ${first}`);
    await expect(forward).toBeDisabled();
    await back.focus();
    await page.keyboard.press("Enter");
    await expectRoute(page, `/mux/session/${first}`, tabs);
    await expect(back).toBeDisabled();
    await expect(forward).toHaveAttribute("title", `Forward to ${second}`);
    await expect(page.locator(".xterm-helper-textarea")).toBeFocused();
    await expect(shell).toHaveAttribute("data-desktop-focus", "false");
    await expect(page.getByRole("textbox", { name: "Staged input" })).toHaveValue("Keep this session draft");
    const nextPaint = await forward.evaluate((button) => new Promise<{
      elapsedMs: number; title: string | null | undefined; copyReady: boolean;
    }>((resolve) => {
      const started = performance.now();
      button.click();
      requestAnimationFrame(() => resolve({
        elapsedMs: performance.now() - started,
        title: document.querySelector(".console-title-line h1")?.textContent,
        copyReady: document.querySelector<HTMLButtonElement>('[aria-label="Copy sibling session"]')?.disabled === false,
      }));
    }));
    expect(nextPaint.title).toBe("Focus switch target");
    expect(nextPaint.copyReady).toBe(true);
    expect(await preservedControls.evaluate((elements) => elements.every((element) => element?.isConnected))).toBe(true);
    expect(inventoryRequests).toEqual([]);
    await testInfo.attach("session-navigation-next-paint.json", {
      body: JSON.stringify(nextPaint, null, 2), contentType: "application/json",
    });
    await expectRoute(page, `/mux/session/${second}`, tabs);
    await back.click();
    await expectRoute(page, `/mux/session/${first}`, tabs);
    await page.screenshot({ path: testInfo.outputPath("session-title-history-dark.png") });

    await recent.focus();
    await recent.press("Enter");
    const recentRows = recentPicker.locator(".recent-session-select");
    await expect(recentRows).toHaveText([first, `Focus switch target${second}`]);
    await expect(recentRows.first()).toHaveAttribute("aria-current", "true");
    await expect(recentRows.first()).toBeFocused();
    await page.keyboard.press("Escape");
    await expect(recentPicker).toBeHidden();
    await expect(recent).toBeFocused();

    const toolbar = page.getByRole("group", { name: "Console bars" });
    const headerToggle = toolbar.getByRole("button", { name: "Console header", exact: true });
    const titleBarSwitcher = toolbar.getByRole("button", { name: "Open session picker", exact: true });
    await headerToggle.click();
    await expect(page.locator(".console-header")).toBeHidden();
    await expect(titleBarSwitcher).toBeInViewport();
    await titleBarSwitcher.click();
    await expect(dialog).toHaveAttribute("data-floating", "true");
    await expect(titleBarSwitcher).toHaveAttribute("aria-expanded", "true");
    const windowBack = dialog.getByRole("button", { name: "Back", exact: true });
    const windowForward = dialog.getByRole("button", { name: "Forward", exact: true });
    await expect(windowBack).toBeDisabled();
    await expect(windowForward).toHaveAttribute("title", `Forward to ${second}`);
    await windowForward.click();
    await expectRoute(page, `/mux/session/${second}`, tabs);
    await expect(dialog).toBeVisible();
    await expect(windowForward).toBeDisabled();
    await expect(windowBack).toHaveAttribute("title", `Back to ${first}`);
    await windowBack.click();
    await expectRoute(page, `/mux/session/${first}`, tabs);
    await expect(dialog).toBeVisible();
    await expect(page.getByRole("textbox", { name: "Staged input" })).toHaveValue("Keep this session draft");
    await expect(page.locator(".console-header")).toBeHidden();
    await page.screenshot({ path: testInfo.outputPath("hidden-header-session-picker.png") });
    await dialog.getByRole("button", { name: "Close tab search", exact: true }).click();
    await expect(titleBarSwitcher).toHaveAttribute("aria-expanded", "false");
    await headerToggle.click();
    await expect(page.locator(".console-header")).toBeVisible();

    await enterFocus.click();
    await expect(titleLine.getByRole("group", { name: "Session navigation" })).toHaveCount(0);
    await expect(switcher).toHaveText("Sessions");
    await expect(back).toBeDisabled();
    await expect(forward).toHaveAttribute("title", `Forward to ${second}`);
    await switcher.click();
    await expect(switcher).toHaveAttribute("aria-expanded", "true");
    await expect(dialog).toHaveAttribute("aria-modal", "false");
    await dialog.getByRole("button", { name: "Use modal session jumper" }).click();
    await expect(search).toBeFocused();
    await expect(dialog.getByRole("option")).toHaveCount(3);
    await expect(dialog.getByRole("option", { name: new RegExp(first) })).toContainText("Current");
    await expect(dialog.getByRole("option", { name: "Focus switch target", exact: false })).toBeVisible();
    await page.keyboard.press("Escape");
    await expect(dialog).toBeHidden();
    await expect(shell).toHaveAttribute("data-desktop-focus", "true");
    await expect(switcher).toHaveAttribute("aria-expanded", "false");
    await expect(page.locator(".xterm-helper-textarea")).toBeFocused();
    await page.screenshot({ path: testInfo.outputPath("focus-sessions-dark.png") });

    await recent.click();
    await recentPicker.getByRole("button", { name: /Focus switch target/ }).click();
    await expectRoute(page, `/mux/session/${second}`, tabs);
    await expect(recentPicker).toBeHidden();
    await expect(shell).toHaveAttribute("data-desktop-focus", "true");
    await expect(page.locator(".xterm-helper-textarea")).toBeFocused();
    await back.click();
    await expectRoute(page, `/mux/session/${first}`, tabs);

    await switcher.click();
    await dialog.getByRole("button", { name: "Use modal session jumper" }).click();
    await search.pressSequentially("Focus switch target");
    await dialog.getByRole("option").click();
    await expectRoute(page, `/mux/session/${second}`, tabs);
    await expect(dialog).toBeHidden();
    await expect(shell).toHaveAttribute("data-desktop-focus", "true");
    await expect(page.locator(".console-session-navigation")).toBeHidden();
    await expect(page.locator(".connection-badge")).toContainText("Live");

    await expect(back).toHaveAttribute("title", `Back to ${first}`);
    await expect(forward).toBeDisabled();
    await back.click();
    await expectRoute(page, `/mux/session/${first}`, tabs);
    await expect(back).toBeDisabled();
    await expect(forward).toHaveAttribute("title", `Forward to ${second}`);
    await expect(shell).toHaveAttribute("data-desktop-focus", "true");
    await expect(page.locator(".xterm-helper-textarea")).toBeFocused();
    await forward.click();
    await expectRoute(page, `/mux/session/${second}`, tabs);
    await back.click();
    await switcher.click();
    await dialog.getByRole("button", { name: "Use modal session jumper" }).click();
    await search.fill(third);
    await page.keyboard.press("Enter");
    await expectRoute(page, `/mux/session/${third}`, tabs);
    await expect(forward).toBeDisabled();
    await expect(back).toHaveAttribute("title", `Back to ${first}`);

    await exitFocus.click();
    await page.getByRole("button", { name: "Light theme", exact: true }).click();
    await page.setViewportSize({ width: 760, height: 900 });
    await enterFocus.click();
    const controls = page.getByRole("group", { name: "Desktop terminal focus controls" });
    for (const button of await controls.getByRole("button").all()) {
      await expect(button).toBeInViewport();
      const box = (await button.boundingBox())!;
      expect(box.x).toBeGreaterThanOrEqual(10);
      expect(box.x + box.width).toBeLessThanOrEqual(750);
    }
    await expect(switcher).toHaveCSS("color", "rgb(53, 65, 50)");
    await page.screenshot({ path: testInfo.outputPath("focus-sessions-light-narrow.png") });
    await back.focus();
    await page.keyboard.press("Enter");
    await expectRoute(page, `/mux/session/${first}`, tabs);
    await expect(shell).toHaveAttribute("data-desktop-focus", "true");
    await expect(dialog).toBeHidden();
    await expect(page.locator(".connection-badge")).toContainText("Live");
    expect(await terminalKeydownFrameCount()).toBe(0);
    await exitFocus.click();
    await expect(page.getByRole("textbox", { name: "Staged input" })).toHaveValue("Keep this session draft");
    await page.getByRole("button", { name: "Vertical session tabs" }).click();
    await expect(titleLine.getByRole("group", { name: "Session navigation" })).toBeVisible();
    for (const button of [back, forward]) {
      await expect(button).toBeInViewport();
      const buttonBox = (await button.boundingBox())!;
      const titleBox = (await titleLine.getByRole("heading").boundingBox())!;
      expect(buttonBox.x + buttonBox.width).toBeLessThanOrEqual(titleBox.x);
      expect(Math.abs(buttonBox.y + buttonBox.height / 2 - titleBox.y - titleBox.height / 2)).toBeLessThan(2);
      await expect(button).toHaveCSS("background-color", "rgb(233, 227, 216)");
    }
    await page.screenshot({ path: testInfo.outputPath("session-title-history-light-narrow.png") });
    await toolbar.evaluate((element) => { element.scrollLeft = element.scrollWidth; });
    await expect(titleBarSwitcher).toBeInViewport();
    await titleBarSwitcher.click();
    await expect(dialog).toBeVisible();
    await expect(dialog.getByRole("button", { name: "Back", exact: true })).toBeInViewport();
    await expect(dialog.getByRole("button", { name: "Forward", exact: true })).toBeInViewport();
    await page.screenshot({ path: testInfo.outputPath("title-bar-session-picker-light-narrow.png") });
    await dialog.getByRole("button", { name: "Close tab search", exact: true }).click();
    await forward.click();
    await expectRoute(page, `/mux/session/${third}`, tabs);
    await back.click();
    await expectRoute(page, `/mux/session/${first}`, tabs);
    await expect(page.getByRole("textbox", { name: "Staged input" })).toHaveValue("Keep this session draft");
    await expect(shell).toHaveAttribute("data-desktop-focus", "false");
    expect(await terminalKeydownFrameCount()).toBe(0);
    expect(await preservedControls.evaluate((elements) => elements.every((element) => element?.isConnected))).toBe(true);
    expect(inventoryRequests).toEqual([]);
    await preservedControls.dispose();

    await recent.click();
    await expect(recentRows).toHaveText([first, third, `Focus switch target${second}`]);
    await recentPicker.getByRole("button", { name: `Reorder ${second}`, exact: true }).dragTo(recentRows.first());
    await expect(recentRows).toHaveText([`Focus switch target${second}`, first, third]);
    await expectRoute(page, `/mux/session/${first}`, tabs);
    await expect(back).toHaveAttribute("title", `Back to ${third}`);
    await expect(forward).toHaveAttribute("title", `Forward to ${second}`);
    await recentPicker.getByRole("button", { name: `Remove ${third} from recent sessions` }).click();
    await expect(recentRows).toHaveText([`Focus switch target${second}`, first]);
    await expect(recentRows.last()).toBeFocused();
    await expect(back).toBeDisabled();
    await page.keyboard.press("Escape");
    await forward.click();
    await expectRoute(page, `/mux/session/${second}`, tabs);
    await back.click();
    await expectRoute(page, `/mux/session/${first}`, tabs);

    await recent.click();
    await expect(recentRows).toHaveText([`Focus switch target${second}`, first]);
    const reorderActive = recentPicker.getByRole("button", { name: `Reorder ${first}`, exact: true });
    await reorderActive.press("ArrowUp");
    await expect(recentRows).toHaveText([first, `Focus switch target${second}`]);
    await expect(reorderActive).toBeFocused();
    await expect(back).toHaveAttribute("title", `Back to ${second}`);
    await expect(forward).toBeDisabled();
    await page.keyboard.press("Escape");
    expect(await terminalKeydownFrameCount()).toBe(0);

    await page.setViewportSize({ width: 390, height: 844 });
    for (const button of [back, forward]) await expect(button).toBeInViewport();
    await expect.poll(() => page.evaluate(() => document.documentElement.scrollWidth)).toBeLessThanOrEqual(390);
  } finally {
    for (const name of tabs) {
      execFileSync("tmux", [...tmux, "kill-session", "-t", `=${name}`]);
    }
  }
});

test("closed desktop sidebar opens the floating session jumper outside Focus by default", async ({ page, request }, testInfo) => {
  const first = `${sessionName}-collapsed-first`;
  const second = `${sessionName}-collapsed-second`;
  const tabs = [first, second];
  for (const name of tabs) {
    execFileSync("tmux", [...tmux, "new-session", "-d", "-s", name, "bash", "--noprofile", "--norc"]);
  }
  const before = tabs.map(workspaceTmuxIdentity);
  try {
    for (const [name, title] of [[first, "Collapsed sidebar"], [second, "Jumper target"]]) {
      expect((await request.put("/mux/api/session-title", { data: { session: name, title } })).ok()).toBe(true);
    }
    await page.setViewportSize({ width: 1440, height: 900 });
    await page.goto(`/mux/session/${first}?${tabs.map((name) => `tab=${encodeURIComponent(name)}`).join("&")}`);
    await expect(page.locator(".connection-badge")).toContainText("Live");
    await page.getByRole("button", { name: "Vertical session tabs", exact: true }).click();
    const shell = page.locator(".console-shell");
    const sidebar = page.locator(".workspace-navigation-vertical");
    const toggle = page.getByRole("button", { name: "Session tabs", exact: true });
    const switcher = page.getByRole("button", { name: "Switch workspace session", exact: true });
    const dialog = page.getByRole("dialog", { name: "Jump to tab", exact: true });
    await expect(sidebar).toBeVisible();
    await expect(switcher).toHaveCount(0);
    await page.getByRole("button", { name: "Enter desktop terminal focus" }).click();
    await expect(switcher).toBeVisible();
    await page.getByRole("button", { name: "Exit desktop terminal focus" }).click();
    await expect(switcher).toHaveCount(0);

    await toggle.click();
    await expect(sidebar).toBeHidden();
    await expect(shell).toHaveAttribute("data-desktop-focus", "false");
    await expect(switcher).toBeVisible();
    await expect(switcher).toBeInViewport();
    const titleNavigation = page.locator(".console-title-line").getByRole("group", { name: "Session navigation" });
    await expect(titleNavigation.getByRole("button", { name: "Switch workspace session" })).toBeVisible();
    await page.getByRole("textbox", { name: "Staged input" }).fill("Keep this collapsed-sidebar draft");
    const inputFrames = await trackTerminalInputFrames(page);
    await switcher.click();
    await expect(dialog).toHaveAttribute("aria-modal", "false");
    await expect(switcher).toHaveAttribute("aria-expanded", "true");
    await expect(sidebar).toBeHidden();
    const search = dialog.getByRole("combobox");
    await search.fill("Jumper target");
    await search.press("Enter");
    await expectRoute(page, `/mux/session/${second}`, tabs);
    await expect(dialog).toBeVisible();
    await expect(shell).toHaveAttribute("data-desktop-focus", "false");
    await expect(sidebar).toBeHidden();
    await page.getByRole("button", { name: "Back to previous session", exact: true }).click();
    await expectRoute(page, `/mux/session/${first}`, tabs);
    await expect(page.getByRole("textbox", { name: "Staged input" })).toHaveValue("Keep this collapsed-sidebar draft");
    await dialog.getByRole("button", { name: "Use modal session jumper", exact: true }).click();
    await expect(dialog).toHaveAttribute("aria-modal", "true");
    await dialog.getByRole("button", { name: "Close tab search", exact: true }).click();
    await switcher.click();
    await expect(dialog).toHaveAttribute("aria-modal", "false");
    await dialog.getByRole("button", { name: "Close tab search", exact: true }).click();
    await expect(switcher).toHaveAttribute("aria-expanded", "false");
    await page.screenshot({ path: testInfo.outputPath("collapsed-sidebar-switcher-dark.png") });

    await page.getByRole("button", { name: "Light theme", exact: true }).click();
    await page.setViewportSize({ width: 760, height: 900 });
    await expect(switcher).toBeInViewport();
    await expect(page.locator(".console-session-rename > span")).toBeVisible();
    await expect(switcher).toHaveCSS("background-color", "rgb(233, 227, 216)");
    await page.screenshot({ path: testInfo.outputPath("collapsed-sidebar-switcher-light.png") });
    await toggle.click();
    await expect(sidebar).toBeVisible();
    await expect(switcher).toHaveCount(0);
    await toggle.click();
    await expect(switcher).toBeVisible();
    await page.setViewportSize({ width: 390, height: 844 });
    await expect(switcher).toHaveCount(0);
    expect(await inputFrames()).toBe(0);
    expect(tabs.map(workspaceTmuxIdentity)).toEqual(before);
  } finally {
    for (const name of tabs) execFileSync("tmux", [...tmux, "kill-session", "-t", `=${name}`]);
  }
});

test("floating focus session jumper stays usable alongside the terminal", async ({ page, request }, testInfo) => {
  const first = `${sessionName}-jumper-first`;
  const second = `${sessionName}-jumper-second`;
  const tabs = [first, second];
  for (const name of tabs) {
    execFileSync("tmux", [...tmux, "new-session", "-d", "-s", name, "bash", "--noprofile", "--norc"]);
  }
  try {
    await page.setViewportSize({ width: 1440, height: 900 });
    await page.goto(`/mux/session/${first}?${tabs.map((name) => `tab=${encodeURIComponent(name)}`).join("&")}`);
    await expect(page.locator(".connection-badge")).toContainText("Live");
    await page.getByRole("textbox", { name: "Staged input" }).fill("Floating jumper keeps this draft");
    const terminalInputFrames = await trackTerminalInputFrames(page);
    const enterFocus = page.getByRole("button", { name: "Enter desktop terminal focus" });
    const exitFocus = page.getByRole("button", { name: "Exit desktop terminal focus" });
    const switcher = page.getByRole("button", { name: "Switch workspace session" });
    const dialog = page.getByRole("dialog", { name: "Jump to tab" });
    const search = dialog.getByRole("combobox");
    const terminal = page.locator(".xterm-helper-textarea");
    await enterFocus.click();
    await switcher.click();
    await expect(dialog).toHaveAttribute("aria-modal", "false");
    await expect(page.locator(".workspace-tab-search-backdrop")).toHaveCount(0);
    await expect(search).toBeFocused();
    expect(await page.evaluate(() => document.body.style.overflow)).not.toBe("hidden");

    const beforeMove = (await dialog.boundingBox())!;
    const move = dialog.getByLabel("Move session jumper window");
    const header = (await move.boundingBox())!;
    await page.mouse.move(header.x + 40, header.y + 28);
    await page.mouse.down();
    await page.mouse.move(header.x - 160, header.y + 78, { steps: 5 });
    await page.mouse.up();
    await expect.poll(async () => (await dialog.boundingBox())!.x).toBe(beforeMove.x - 200);
    const resize = dialog.getByRole("button", { name: "Resize session jumper window" });
    await resize.focus();
    await resize.press("Shift+ArrowRight");
    await resize.press("ArrowDown");
    let geometry = (await dialog.boundingBox())!;
    expect(geometry.width).toBe(beforeMove.width + 64);
    expect(geometry.height).toBe(beforeMove.height + 16);
    await page.screenshot({ path: testInfo.outputPath("floating-session-jumper-dark.png") });

    await search.fill(second);
    await dialog.getByRole("button", { name: "Minimize session jumper", exact: true }).click();
    await expect(dialog).toHaveAttribute("data-minimized", "true");
    await expect(search).toBeHidden();
    await expect(terminal).toBeFocused();
    const minimized = (await dialog.boundingBox())!;
    expect(minimized.width).toBeLessThan(280);
    expect(minimized.height).toBeLessThan(44);
    const bar = dialog.getByLabel("Move minimized session jumper");
    const barBox = (await bar.boundingBox())!;
    await page.mouse.move(barBox.x + 30, barBox.y + 16);
    await page.mouse.down();
    await page.mouse.move(barBox.x + 630, barBox.y + 716, { steps: 5 });
    await page.mouse.up();
    const movedBar = (await dialog.boundingBox())!;
    expect(movedBar.x).toBeGreaterThan(1440 - geometry.width - 12);
    expect(movedBar.y).toBeGreaterThan(900 - geometry.height - 12);
    expect(movedBar.x + movedBar.width).toBeLessThanOrEqual(1428);
    expect(movedBar.y + movedBar.height).toBeLessThanOrEqual(888);
    await page.screenshot({ path: testInfo.outputPath("minimized-session-jumper-dark.png") });
    await dialog.getByRole("button", { name: "Restore session jumper", exact: true }).click();
    await expect(dialog).not.toHaveAttribute("data-minimized");
    await expect(search).toHaveValue(second);
    await expect(search).toBeFocused();
    const restored = (await dialog.boundingBox())!;
    expect(restored.width).toBe(geometry.width);
    expect(restored.height).toBe(geometry.height);
    await move.focus();
    await move.press("Shift+ArrowUp");
    await move.press("Shift+ArrowUp");
    await move.press("Shift+ArrowLeft");
    await move.press("Shift+ArrowLeft");
    geometry = (await dialog.boundingBox())!;
    await search.fill("");

    await search.focus();
    await search.press("ArrowDown");
    const targetOption = dialog.getByRole("option", { name: new RegExp(second) });
    await expect(targetOption).toHaveAttribute("aria-selected", "true");
    const updatedTitle = "Floating jumper updated title";
    const titleResponse = await request.put("/mux/api/session-title", {
      data: { session: second, title: updatedTitle },
    });
    expect(titleResponse.ok()).toBe(true);
    await expect(targetOption).toContainText(updatedTitle);
    await expect(targetOption).toHaveAttribute("aria-selected", "true");
    await expect(search).toHaveAttribute("aria-activedescendant", (await targetOption.getAttribute("id"))!);
    await expectRoute(page, `/mux/session/${first}`, tabs);
    await search.press("Enter");
    await expectRoute(page, `/mux/session/${second}`, tabs);
    await expect(dialog).toBeVisible();
    await expect(search).toHaveValue("");
    await expect(dialog.getByRole("option", { name: new RegExp(second) })).toContainText("Current");
    await page.getByRole("button", { name: "Back to previous session" }).click();
    await expectRoute(page, `/mux/session/${first}`, tabs);
    await expect(dialog).toBeVisible();
    await page.getByRole("button", { name: "Forward to next session" }).click();
    await expectRoute(page, `/mux/session/${second}`, tabs);
    await expect(dialog).toBeVisible();
    await expect(page.locator(".connection-badge")).toContainText("Live");
    await page.locator(".terminal-host .xterm-screen").click({ position: { x: 40, y: 120 } });
    await expect(terminal).toBeFocused();
    await page.keyboard.press("Control+Shift+Semicolon");
    await expect(search).toBeFocused();
    await expect(dialog).toHaveCount(1);
    await dialog.getByRole("button", { name: "Minimize session jumper", exact: true }).click();
    await expect(search).toBeHidden();
    await switcher.click();
    await expect(search).toBeFocused();
    await expect(dialog).not.toHaveAttribute("data-minimized");
    await dialog.getByRole("button", { name: "Close tab search" }).click();
    await expect(dialog).toBeHidden();
    await expect(terminal).toBeFocused();
    await switcher.click();
    await expect(dialog).toHaveAttribute("aria-modal", "false");
    expect(await dialog.boundingBox()).toEqual(geometry);
    await dialog.getByRole("button", { name: "Use modal session jumper" }).click();
    await expect(dialog).toHaveAttribute("aria-modal", "true");
    await expect(page.locator(".workspace-tab-search-backdrop")).toBeVisible();
    await search.press("Escape");
    await expect(dialog).toBeHidden();
    await expect(terminal).toBeFocused();

    await switcher.click();
    await expect(dialog).toHaveAttribute("aria-modal", "false");
    await exitFocus.click();
    await expect(dialog).toBeVisible();
    // Move the floating window clear of the normal header before changing themes.
    await move.focus();
    await move.press("Shift+ArrowDown");
    await move.press("Shift+ArrowDown");
    await page.getByRole("button", { name: "Light theme", exact: true }).click();
    await page.setViewportSize({ width: 760, height: 900 });
    await enterFocus.click();
    await expect(dialog).toBeInViewport();
    const narrowGeometry = (await dialog.boundingBox())!;
    expect(narrowGeometry.x).toBeGreaterThanOrEqual(12);
    expect(narrowGeometry.x + narrowGeometry.width).toBeLessThanOrEqual(748);
    await expect(dialog).toHaveCSS("color", "rgb(34, 38, 31)");
    await page.screenshot({ path: testInfo.outputPath("floating-session-jumper-light.png") });
    await dialog.getByRole("button", { name: "Minimize session jumper", exact: true }).click();
    await expect(dialog).toBeInViewport();
    await page.screenshot({ path: testInfo.outputPath("minimized-session-jumper-light.png") });
    await dialog.getByRole("button", { name: "Close tab search" }).click();
    await page.getByRole("button", { name: "Back to previous session" }).click();
    await expectRoute(page, `/mux/session/${first}`, tabs);
    expect(await terminalInputFrames()).toBe(0);
    await exitFocus.click();
    await expect(page.getByRole("textbox", { name: "Staged input" })).toHaveValue("Floating jumper keeps this draft");
  } finally {
    for (const name of tabs) execFileSync("tmux", [...tmux, "kill-session", "-t", `=${name}`]);
  }
});

test("desktop tabs switch to a persistent vertical rail without reconnecting", async ({
  page,
}, testInfo) => {
  test.setTimeout(45_000);
  const railSession = `${sessionName}-vertical-tabs`;
  execFileSync("tmux", [
    ...tmux,
    "new-session",
    "-d",
    "-s",
    railSession,
    "bash",
    "--noprofile",
    "--norc",
  ]);

  let terminalSocketCount = 0;
  page.on("websocket", (socket) => {
    if (socket.url().includes("/ws/terminal")) terminalSocketCount += 1;
  });

  try {
    await page.setViewportSize({ width: 1440, height: 900 });
    await page.goto(
      `/mux/session/${sessionName}?tab=${encodeURIComponent(sessionName)}`
      + `&tab=${encodeURIComponent(railSession)}`,
    );
    await expect(page.locator(".connection-badge")).toContainText("Live", {
      timeout: 10_000,
    });
    await expect.poll(() => terminalSocketCount).toBe(1);

    const shell = page.locator(".console-shell");
    const navigation = page.getByRole("navigation", { name: "Session workspace" });
    const tabList = page.getByRole("tablist", { name: "Session workspace tabs" });
    const terminal = page.locator(".terminal-host .xterm");
    const consoleBars = page.getByRole("group", { name: "Console bars" });
    const sessionTabsToggle = consoleBars.getByRole("button", {
      name: "Session tabs",
      exact: true,
    });
    const orientationToggle = consoleBars
      .getByRole("button", { name: "Vertical session tabs" });
    await terminal.evaluate((element) => {
      Object.defineProperty(window, "__muxdeckVerticalTabsTerminal", { value: element });
    });

    await expect(shell).toHaveAttribute("data-desktop-tabs", "horizontal");
    await expect(page.locator("#muxdeck-session-tabs"))
      .toHaveAttribute("data-orientation", "horizontal");
    await expect(page.locator("#muxdeck-session-tabs .workspace-tab-list"))
      .toHaveAttribute("aria-orientation", "horizontal");
    await expect(orientationToggle).toHaveAttribute("aria-pressed", "false");
    const horizontalNavigationBox = await navigation.boundingBox();
    expect(horizontalNavigationBox).not.toBeNull();
    expect(horizontalNavigationBox!.width).toBeGreaterThan(1200);
    const horizontalTabsBox = (await navigation.locator(".workspace-tab-viewport").boundingBox())!;
    expect(horizontalTabsBox.height).toBe(50);
    expect(horizontalTabsBox.width).toBe(horizontalNavigationBox!.width);
    for (const action of await navigation.locator(".workspace-dashboard-actions, .workspace-new-session-actions, .workspace-save-button, .workspace-recents-button").all()) {
      expect((await action.boundingBox())!.y).toBeGreaterThanOrEqual(horizontalTabsBox.y + horizontalTabsBox.height);
    }

    const socketCountBeforeLayoutChange = terminalSocketCount;
    await orientationToggle.click();
    await expect(shell).toHaveAttribute("data-desktop-tabs", "vertical");
    await expect(navigation).toHaveAttribute("data-orientation", "vertical");
    await expect(tabList).toHaveAttribute("aria-orientation", "vertical");
    await expect(orientationToggle).toHaveAttribute("aria-pressed", "true");
    await expect.poll(() => page.evaluate(() => (
      window.localStorage.getItem("muxdeck-desktop-tab-orientation")
    ))).toBe("vertical");

    await expect(sessionTabsToggle)
      .toHaveAttribute("aria-keyshortcuts", "Control+Shift+S");
    await terminal.click();
    await page.keyboard.press("Control+Shift+S");
    await expect(shell).toHaveAttribute("data-session-tabs-visible", "false");
    await expect(sessionTabsToggle).toHaveAttribute("aria-pressed", "false");
    await expect(navigation).toBeHidden();
    await page.keyboard.press("Control+Shift+S");
    await expect(shell).toHaveAttribute("data-session-tabs-visible", "true");
    await expect(sessionTabsToggle).toHaveAttribute("aria-pressed", "true");
    await expect(navigation).toBeVisible();
    expect(terminalSocketCount).toBe(socketCountBeforeLayoutChange);

    const currentRow = navigation.locator(`[data-workspace-session-name="${sessionName}"]`);
    const otherRow = navigation.locator(`[data-workspace-session-name="${railSession}"]`);
    await expect(currentRow).toHaveCSS("height", "64px");
    await expect(otherRow).toHaveCSS("height", "64px");
    await expect(currentRow).toHaveCSS("border-radius", "999px");
    await expect(currentRow.locator(".workspace-tab-close")).toBeVisible();
    await expect(currentRow.locator(".workspace-state-dot")).toHaveCSS("outline-width", "5px");
    await expect(currentRow.locator(".workspace-state-dot")).toHaveCSS("outline-offset", "5px");

    const verticalNavigationBox = await navigation.boundingBox();
    const terminalViewBox = await page.locator(".terminal-view").boundingBox();
    const toolbarBox = await page.locator(".console-bar-toolbar").boundingBox();
    const resizeHandle = page.getByRole("separator", {
      name: "Resize vertical session tabs",
    });
    expect(verticalNavigationBox).not.toBeNull();
    expect(terminalViewBox).not.toBeNull();
    expect(toolbarBox).not.toBeNull();
    expect(verticalNavigationBox!.width).toBeGreaterThanOrEqual(232);
    expect(verticalNavigationBox!.width).toBeLessThanOrEqual(321);
    expect(verticalNavigationBox!.height).toBeGreaterThan(700);
    expect(verticalNavigationBox!.y).toBeGreaterThanOrEqual(toolbarBox!.height - 1);
    expect(terminalViewBox!.x).toBeGreaterThanOrEqual(
      verticalNavigationBox!.x + verticalNavigationBox!.width - 1,
    );
    expect(await terminal.evaluate((element) => (
      element === (window as Window & { __muxdeckVerticalTabsTerminal: Element })
        .__muxdeckVerticalTabsTerminal
    ))).toBe(true);
    expect(terminalSocketCount).toBe(socketCountBeforeLayoutChange);

    const workspaceActions = navigation.getByRole("group", { name: "Workspace actions", exact: true });
    const workspaceTools = navigation.getByRole("group", { name: "Workspace navigation tools", exact: true });
    const workspaceContext = navigation.getByRole("group", { name: "Workspace status and navigation", exact: true });
    await expect(workspaceActions).toHaveCSS("display", "grid");
    await expect(workspaceTools).toHaveCSS("display", "grid");
    await expect(workspaceContext).toHaveCSS("display", "grid");
    const moveCurrentUp = workspaceTools.getByRole("button", { name: "Move current tab up", exact: true });
    const moveCurrentDown = workspaceTools.getByRole("button", { name: "Move current tab down", exact: true });
    const currentTabActions = workspaceTools.getByRole("group", { name: "Workspace and current tab actions" });
    await expect(currentTabActions.getByRole("button", { name: "Mark as unread", exact: true })).toBeVisible();
    await expect(moveCurrentUp).toBeDisabled();
    await expect(moveCurrentDown).toBeEnabled();
    expect((await workspaceActions.boundingBox())!.height).toBeLessThanOrEqual(80);
    expect((await workspaceTools.boundingBox())!.height).toBeLessThanOrEqual(44);
    expect((await workspaceContext.boundingBox())!.height).toBeLessThanOrEqual(44);
    for (const name of ["Create tab group", "Select tabs to fold", "Create multi-pane view"]) {
      await expect(workspaceActions.getByRole("button", { name, exact: true })).toBeVisible();
    }
    await expect(navigation.locator(".workspace-pane-layout-heading")).toHaveCount(0);
    await expect(navigation.locator(".workspace-identity-state")).toBeHidden();
    for (const toolbar of [workspaceActions, workspaceContext, workspaceTools]) {
      for (const action of await toolbar.locator("button, a").all()) {
        await expect(action).toHaveAccessibleName(/.+/);
        await expect(action).toHaveAttribute("title", /.+/);
        await expect(action.locator("svg").first()).toBeVisible();
        expect((await action.boundingBox())!.height).toBe(32);
      }
    }
    await expect(page.locator(".workspace-dashboard-button > span")).toBeHidden();
    await page.screenshot({ path: testInfo.outputPath("compact-sidebar-controls-dark.png") });
    await page.getByRole("button", { name: "Light theme", exact: true }).click();
    await expect(workspaceActions.getByRole("button", { name: "New session", exact: true }))
      .toHaveCSS("background-color", "rgb(255, 253, 248)");
    await page.screenshot({ path: testInfo.outputPath("compact-sidebar-controls-light.png") });
    await page.getByRole("button", { name: "Light theme", exact: true }).click();

    await expect(resizeHandle).toBeVisible();
    await expect(resizeHandle).toHaveAttribute("aria-valuenow", "288");
    const resizeHandleBox = await resizeHandle.boundingBox();
    expect(resizeHandleBox).not.toBeNull();
    expect(resizeHandleBox!.width).toBeGreaterThanOrEqual(44);

    const resizeStartX = resizeHandleBox!.x + resizeHandleBox!.width / 2;
    const resizeY = resizeHandleBox!.y + resizeHandleBox!.height / 2;
    await page.mouse.move(resizeStartX, resizeY);
    await page.mouse.down();
    await page.mouse.move(resizeStartX - 400, resizeY, { steps: 4 });
    await expect.poll(async () => (await navigation.boundingBox())?.width).toBe(72);
    await expect(navigation).toHaveAttribute("data-compact", "true");
    await expect(resizeHandle).toHaveAttribute("aria-valuenow", "72");
    expect(await page.evaluate(() => (
      window.localStorage.getItem("muxdeck-desktop-tab-rail-width")
    ))).toBeNull();

    const firstCompactTab = page.locator(".workspace-tab").first();
    await expect(firstCompactTab.getByRole("tab")).toBeVisible();
    await expect(firstCompactTab.locator(".workspace-tab-title")).toBeHidden();
    await expect(firstCompactTab.locator(".workspace-tab-compact-index"))
      .toHaveAttribute("data-index", "1");
    await expect(firstCompactTab.locator(".workspace-tab-compact-index")).toBeVisible();
    await expect(firstCompactTab.locator(".workspace-tab-reorder")).toBeHidden();
    await expect(firstCompactTab.locator(".workspace-tab-terminate")).toBeHidden();
    await expect(firstCompactTab.locator(".workspace-tab-close")).toBeHidden();
    await expect(page.locator(".workspace-dashboard-button > span")).toBeHidden();
    await expect(page.locator(".workspace-dashboard-button svg")).toBeVisible();
    await expect(page.locator(".workspace-new-session-button > span")).toBeHidden();
    await expect(page.locator(".workspace-save-button .workspace-identity-copy")).toBeHidden();
    await expect(page.locator(".workspace-tab-search-button > span")).toBeHidden();
    for (const label of await page.locator(".workspace-recents-button > span").all()) {
      await expect(label).toBeHidden();
    }
    for (const toolbar of [workspaceActions, workspaceContext, workspaceTools]) {
      expect(await toolbar.evaluate((element) => element.scrollWidth - element.clientWidth)).toBe(0);
      for (const action of await toolbar.locator("button, a").all()) {
        await expect(action).toBeInViewport();
      }
    }
    expect(await terminal.evaluate((element) => (
      element === (window as Window & { __muxdeckVerticalTabsTerminal: Element })
        .__muxdeckVerticalTabsTerminal
    ))).toBe(true);
    expect(terminalSocketCount).toBe(socketCountBeforeLayoutChange);
    await page.screenshot({ path: testInfo.outputPath("compact-sidebar-controls-72px.png") });

    await page.mouse.up();
    await expect.poll(() => page.evaluate(() => (
      window.localStorage.getItem("muxdeck-desktop-tab-rail-width")
    ))).toBe("72");

    // Current-tab shortcuts stay usable after the row's arrows disappear.
    await expect(moveCurrentUp).toBeVisible();
    await expect(moveCurrentDown).toBeVisible();
    await moveCurrentDown.click();
    await expectRoute(page, `/mux/session/${sessionName}`, [railSession, sessionName]);
    await expect(moveCurrentDown).toBeDisabled();
    await expect(moveCurrentUp).toBeFocused();
    await moveCurrentUp.click();
    await expectRoute(page, `/mux/session/${sessionName}`, [sessionName, railSession]);
    await expect(moveCurrentDown).toBeFocused();
    expect(terminalSocketCount).toBe(socketCountBeforeLayoutChange);

    await resizeHandle.press("Enter");
    await expect(navigation).not.toHaveAttribute("data-compact");
    await expect(resizeHandle).toHaveAttribute("aria-valuenow", "288");
    await expect(page.locator(".workspace-dashboard-button > span")).toBeHidden();
    await expect(firstCompactTab.locator(".workspace-tab-title")).toBeVisible();
    await expect(firstCompactTab.locator(".workspace-tab-compact-index")).toBeHidden();
    await expect.poll(() => page.evaluate(() => (
      window.localStorage.getItem("muxdeck-desktop-tab-rail-width")
    ))).toBe("288");

    await page.mouse.move(resizeStartX, resizeY);
    await page.mouse.down();
    await page.mouse.move(resizeStartX + 72, resizeY, { steps: 4 });
    await expect.poll(async () => (await navigation.boundingBox())?.width).toBe(360);
    expect(await page.evaluate(() => (
      window.localStorage.getItem("muxdeck-desktop-tab-rail-width")
    ))).toBe("288");
    await page.mouse.up();
    await expect.poll(() => page.evaluate(() => (
      window.localStorage.getItem("muxdeck-desktop-tab-rail-width")
    ))).toBe("360");
    await expect(resizeHandle).toHaveAttribute("aria-valuenow", "360");
    expect(await terminal.evaluate((element) => (
      element === (window as Window & { __muxdeckVerticalTabsTerminal: Element })
        .__muxdeckVerticalTabsTerminal
    ))).toBe(true);
    expect(terminalSocketCount).toBe(socketCountBeforeLayoutChange);

    await resizeHandle.press("Shift+ArrowRight");
    await expect(resizeHandle).toHaveAttribute("aria-valuenow", "392");
    await expect.poll(() => page.evaluate(() => (
      window.localStorage.getItem("muxdeck-desktop-tab-rail-width")
    ))).toBe("392");
    await expect.poll(async () => (await navigation.boundingBox())?.width).toBe(392);
    expect(terminalSocketCount).toBe(socketCountBeforeLayoutChange);
    await page.screenshot({ path: testInfo.outputPath("compact-sidebar-controls-wide.png") });

    const activeTab = page.getByRole("tab", { name: new RegExp(`^${sessionName},`) });
    const railTab = page.getByRole("tab", { name: new RegExp(`^${railSession},`) });
    await activeTab.focus();
    await activeTab.press("ArrowDown");
    await expect(railTab).toBeFocused();
    await railTab.press("ArrowRight");
    await expect(railTab).toBeFocused();

    await page.getByRole("button", { name: `Move ${railSession} tab up` }).click();
    await expectRoute(page, `/mux/session/${sessionName}`, [railSession, sessionName]);
    await expect(page.getByRole("button", {
      name: `Move ${railSession} tab down`,
    })).toBeFocused();
    expect(terminalSocketCount).toBe(socketCountBeforeLayoutChange);

    await page.reload({ waitUntil: "domcontentloaded" });
    await expect(page.locator(".connection-badge")).toContainText("Live", {
      timeout: 10_000,
    });
    await expect(shell).toHaveAttribute("data-desktop-tabs", "vertical");
    await expect(navigation).toHaveAttribute("data-orientation", "vertical");
    await expect(resizeHandle).toHaveAttribute("aria-valuenow", "392");
    await expect.poll(async () => (await navigation.boundingBox())?.width).toBe(392);
    await expectRoute(page, `/mux/session/${sessionName}`, [railSession, sessionName]);

    await page.getByRole("button", { name: "New session", exact: true }).click();
    const newSessionScreen = page.locator(".new-session-screen");
    await expect(newSessionScreen).toHaveAttribute("data-desktop-tabs", "vertical");
    await expect(navigation).toHaveAttribute("data-orientation", "vertical");
    const newSessionRailBox = await navigation.boundingBox();
    const newSessionPanelBox = await page.locator(".new-session-panel").boundingBox();
    expect(newSessionRailBox).not.toBeNull();
    expect(newSessionPanelBox).not.toBeNull();
    expect(newSessionRailBox!.width).toBe(392);
    expect(newSessionPanelBox!.x).toBeGreaterThanOrEqual(
      newSessionRailBox!.x + newSessionRailBox!.width - 1,
    );
    await page.getByRole("button", { name: "Cancel" }).click();
    await expectRoute(page, `/mux/session/${sessionName}`, [railSession, sessionName]);
    await expect(page.locator(".connection-badge")).toContainText("Live", {
      timeout: 10_000,
    });

    await page.setViewportSize({ width: 390, height: 700 });
    await expect(page.getByRole("navigation", { name: "Mobile console focus" })).toBeVisible();
    await expect(page.locator("#muxdeck-session-tabs"))
      .toHaveAttribute("data-orientation", "horizontal");
    await expect(page.locator("#muxdeck-session-tabs .workspace-tab-list"))
      .toHaveAttribute("aria-orientation", "horizontal");
    await expect(resizeHandle).toBeHidden();
    await expect(page.getByRole("button", {
      name: "Enter distraction-free terminal",
    })).toBeVisible();
    await expect(page.locator(".console-bar-toolbar")).toBeHidden();
  } finally {
    try {
      execFileSync("tmux", [...tmux, "kill-session", "-t", `=${railSession}`], {
        stdio: "ignore",
      });
    } catch {
      // Cleanup stays scoped to the disposable test tmux server.
    }
  }
});

test("vertical tabs scroll their rail without displacing the console toolbar", async ({
  page,
}) => {
  const overflowSessions = Array.from(
    { length: 18 },
    (_, index) => `${sessionName}-rail-overflow-${index + 1}`,
  );
  for (const overflowSession of overflowSessions) {
    execFileSync("tmux", [
      ...tmux,
      "new-session",
      "-d",
      "-s",
      overflowSession,
      "bash",
      "--noprofile",
      "--norc",
    ]);
  }

  try {
    await page.setViewportSize({ width: 1440, height: 700 });
    await page.addInitScript(() => {
      window.localStorage.setItem("muxdeck-desktop-tab-orientation", "vertical");
    });
    const tabs = [sessionName, ...overflowSessions];
    const query = tabs
      .map((tab) => `tab=${encodeURIComponent(tab)}`)
      .join("&");
    await page.goto(`/mux/session/${sessionName}?${query}`);
    await expect(page.locator(".connection-badge")).toContainText("Live", {
      timeout: 10_000,
    });
    await expect(page.locator(".workspace-tab")).toHaveCount(tabs.length);

    const toolbar = page.locator(".console-bar-toolbar");
    const shell = page.locator(".console-shell");
    const tabViewport = page.locator(".workspace-tab-viewport");
    await expect(shell).toHaveJSProperty("scrollTop", 0);
    expect((await toolbar.boundingBox())?.y).toBe(0);

    const lastTab = page.locator(
      `[data-workspace-session-name="${overflowSessions.at(-1)}"]`,
    );
    await lastTab.getByRole("tab").evaluate((button) => {
      (button as HTMLButtonElement).click();
    });
    await expect(lastTab).toHaveClass(/active/);
    await expect.poll(() => tabViewport.evaluate((element) => element.scrollTop))
      .toBeGreaterThan(0);
    await expect(shell).toHaveJSProperty("scrollTop", 0);
    expect((await toolbar.boundingBox())?.y).toBe(0);
  } finally {
    for (const overflowSession of overflowSessions) {
      try {
        execFileSync("tmux", [...tmux, "kill-session", "-t", `=${overflowSession}`], {
          stdio: "ignore",
        });
      } catch {
        // Cleanup stays scoped to the disposable test tmux server.
      }
    }
  }
});

test("desktop workspace shortcuts cycle, fuzzy-run commands, and search tabs", async ({
  page,
  request,
}) => {
  const shortcutSession = `${sessionName}-shortcut-search`;
  const shortcutTitle = "Emerald deploy lane";
  execFileSync("tmux", [
    ...tmux,
    "new-session",
    "-d",
    "-s",
    shortcutSession,
    "bash",
    "--noprofile",
    "--norc",
  ]);

  try {
    const titleResponse = await request.put("/mux/api/session-title", {
      data: { session: shortcutSession, title: shortcutTitle },
    });
    expect(titleResponse.ok()).toBe(true);

    await page.setViewportSize({ width: 1440, height: 900 });
    await page.goto(
      `/mux/session/${sessionName}?tab=${encodeURIComponent(sessionName)}`
      + `&tab=${encodeURIComponent(shortcutSession)}`,
    );
    await expect(page.locator(".connection-badge")).toContainText("Live", {
      timeout: 10_000,
    });

    const tabSearchButton = page.getByRole("button", { name: "Search open tabs" });
    await expect(tabSearchButton).toBeVisible();
    await expect(tabSearchButton).toHaveAttribute("aria-keyshortcuts", "Control+Shift+;");

    await page.evaluate(() => {
      const framesSentDuringKeydown: string[] = [];
      let handlingKeydown = false;
      const nativeSend = WebSocket.prototype.send;
      window.addEventListener("keydown", () => {
        handlingKeydown = true;
        window.queueMicrotask(() => {
          handlingKeydown = false;
        });
      }, { capture: true });
      WebSocket.prototype.send = function send(data) {
        let isResize = false;
        if (typeof data === "string") {
          try {
            isResize = JSON.parse(data).type === "resize";
          } catch {
            // A plain string is terminal input, not a JSON control frame.
          }
        }
        if (handlingKeydown && this.url.includes("/ws/terminal") && !isResize) {
          framesSentDuringKeydown.push(this.url);
        }
        return nativeSend.call(this, data);
      };
      Object.defineProperty(window, "__muxdeckKeydownTerminalFrames", {
        value: framesSentDuringKeydown,
      });
    });
    const keydownTerminalFrameCount = () => page.evaluate(() => (
      window as Window & { __muxdeckKeydownTerminalFrames: string[] }
    ).__muxdeckKeydownTerminalFrames.length);

    const terminalInput = page.locator(".xterm-helper-textarea");
    const desktopShortcutStrip = page.getByRole("group", {
      name: "Terminal input shortcuts",
    });
    const desktopLiveButton = desktopShortcutStrip.getByRole("button", {
      name: "Focus live terminal input",
    });
    const desktopFocusButton = page.getByRole("group", { name: "Console bars" }).getByRole("button", {
      name: "Enter desktop terminal focus",
    });
    await expect(desktopLiveButton).toBeVisible();
    await expect(desktopFocusButton).toBeVisible();
    await expect(desktopLiveButton).toHaveText("Live");
    await page.getByRole("textbox", { name: "Staged input" }).focus();
    await desktopLiveButton.click();
    await expect(terminalInput).toBeFocused();

    await terminalInput.focus();
    const terminalInputFrameCountBefore = await keydownTerminalFrameCount();
    await page.keyboard.press("Control+Shift+2");
    await expectRoute(
      page,
      `/mux/session/${shortcutSession}`,
      [sessionName, shortcutSession],
    );
    expect(await keydownTerminalFrameCount()).toBe(terminalInputFrameCountBefore);
    await page.keyboard.press("Control+Shift+1");
    await expectRoute(
      page,
      `/mux/session/${sessionName}`,
      [sessionName, shortcutSession],
    );
    await page.keyboard.press("Control+Shift+9");
    await expectRoute(
      page,
      `/mux/session/${sessionName}`,
      [sessionName, shortcutSession],
    );
    expect(await keydownTerminalFrameCount()).toBe(terminalInputFrameCountBefore);

    await page.keyboard.press("Control+Shift+.");
    await expectRoute(
      page,
      `/mux/session/${shortcutSession}`,
      [sessionName, shortcutSession],
    );
    expect(await keydownTerminalFrameCount()).toBe(terminalInputFrameCountBefore);

    // Workspace switching remains global while the terminal composer owns focus.
    const stagedInput = page.getByRole("textbox", { name: "Staged input" });
    const desktopComposerActions = page.locator(".composer-actions-primary");
    expect(await desktopComposerActions.locator(".composer-action-label-full").allTextContents())
      .toEqual([
        "Clear",
        "Clear terminal",
        "Send",
        "Send + Enter",
        "Queue in memo",
        "Send + Tab",
      ]);
    for (const label of await desktopComposerActions.locator(
      ".composer-action-label-full",
    ).all()) {
      await expect(label).toBeVisible();
    }
    for (const label of await desktopComposerActions.locator(
      ".composer-action-label-compact",
    ).all()) {
      await expect(label).toBeHidden();
    }
    await stagedInput.fill("draft stays with its session");
    await stagedInput.press("Control+/");
    await stagedInput.press("Control+Shift+/");
    await expect(stagedInput).toHaveValue("draft stays with its session");
    await expectRoute(
      page,
      `/mux/session/${shortcutSession}`,
      [sessionName, shortcutSession],
    );
    await page.keyboard.press("Control+Shift+,");
    await expectRoute(
      page,
      `/mux/session/${sessionName}`,
      [sessionName, shortcutSession],
    );

    // The chord must be exact so related editor/browser shortcuts remain untouched.
    await page.keyboard.press("Control+Alt+Shift+.");
    await expectRoute(
      page,
      `/mux/session/${sessionName}`,
      [sessionName, shortcutSession],
    );

    await page.keyboard.press("Control+Shift+;");
    let jumpDialog = page.getByRole("dialog", { name: "Jump to tab" });
    await expect(jumpDialog).toBeVisible();
    let tabSearch = jumpDialog.getByRole("combobox", {
      name: "Search open tabs by title or tmux name",
    });
    await expect(tabSearch).toBeFocused();
    await tabSearch.fill("emerald deploy");
    await page.screenshot({ path: "artifacts/tab-search-desktop.png" });
    await tabSearch.press("Enter");
    await expectRoute(
      page,
      `/mux/session/${shortcutSession}`,
      [sessionName, shortcutSession],
    );
    await expect(jumpDialog).toBeHidden();

    await tabSearchButton.click();
    jumpDialog = page.getByRole("dialog", { name: "Jump to tab" });
    tabSearch = jumpDialog.getByRole("combobox", {
      name: "Search open tabs by title or tmux name",
    });
    await tabSearch.fill(sessionName);
    await expect(
      jumpDialog.locator('[role="option"][aria-selected="true"] strong'),
    ).toHaveText(sessionName);
    await tabSearch.press("Enter");
    await expectRoute(
      page,
      `/mux/session/${sessionName}`,
      [sessionName, shortcutSession],
    );

    // Any modal takes priority over global workspace chords.
    await page.keyboard.press("Control+Shift+;");
    jumpDialog = page.getByRole("dialog", { name: "Jump to tab" });
    await expect(jumpDialog).toBeVisible();
    await page.keyboard.press("Control+Shift+.");
    await expectRoute(
      page,
      `/mux/session/${sessionName}`,
      [sessionName, shortcutSession],
    );
    await expect(jumpDialog).toBeVisible();
    await page.keyboard.press("Escape");
    await expect(jumpDialog).toBeHidden();

    const commandPaletteTrigger = page.getByRole("button", { name: "Open command palette" });
    await expect(commandPaletteTrigger).toBeVisible();
    await expect(commandPaletteTrigger).toHaveAttribute(
      "aria-keyshortcuts",
      "Control+Shift+H",
    );
    await page.keyboard.press("Control+Shift+H");
    let commandPalette = page.getByRole("dialog", { name: "Run a command" });
    await expect(commandPalette).toBeVisible();
    let commandSearch = commandPalette.getByRole("combobox", { name: "Search commands" });
    await expect(commandSearch).toBeFocused();
    for (const shortcut of [
      "Ctrl+Shift+H",
      "Ctrl+Shift+E",
      "Ctrl+Shift+R",
      "Ctrl+Shift+B",
      "Ctrl+Shift+M",
      "Ctrl+Shift+L",
      "Ctrl+Shift+C",
      "Ctrl+Shift+A",
      "Ctrl+Shift+U",
      "Ctrl+Shift+D",
      "Ctrl+Shift+S",
      "Ctrl+Shift+F",
      "Ctrl+Shift+Z, then T",
    ]) {
      await expect(commandPalette.getByText(shortcut, { exact: true }).first()).toBeVisible();
    }
    await commandSearch.fill("rnm tmx ssn");
    await expect(commandPalette.locator('[role="option"][aria-selected="true"] strong'))
      .toHaveText("Rename tmux session");
    await page.screenshot({ path: "artifacts/workspace-command-palette-desktop.png" });
    await commandSearch.press("Enter");
    await expect(commandPalette).toBeHidden();
    const renameDialog = page.getByRole("dialog", { name: "Rename tmux session" });
    await expect(renameDialog).toBeVisible();
    await page.keyboard.press("Escape");
    await expect(renameDialog).toBeHidden();

    const shortcutTrigger = page.getByRole("button", { name: "Open shortcut window" });
    await expect(shortcutTrigger).toHaveAttribute("aria-keyshortcuts", "Control+Shift+Z");
    await page.keyboard.press("Control+Shift+Z");
    let shortcutDialog = page.getByRole("dialog", { name: "Keyboard shortcuts" });
    await expect(shortcutDialog).toBeVisible();
    await expect(shortcutDialog.getByRole("button", {
      name: /Open End session confirmation/,
    })).toContainText("E");
    await page.screenshot({ path: "artifacts/workspace-shortcut-layer-desktop.png" });
    await page.keyboard.press("r");
    await expect(renameDialog).toBeVisible();
    await page.keyboard.press("Escape");
    await expect(renameDialog).toBeHidden();

    await page.keyboard.press("Control+Shift+Z");
    shortcutDialog = page.getByRole("dialog", { name: "Keyboard shortcuts" });
    await expect(shortcutDialog).toBeVisible();
    await page.keyboard.press("h");
    commandPalette = page.getByRole("dialog", { name: "Run a command" });
    await expect(commandPalette).toBeVisible();
    commandSearch = commandPalette.getByRole("combobox", { name: "Search commands" });
    await commandSearch.fill("emr dpl ln");
    await expect(commandPalette.locator('[role="option"][aria-selected="true"] strong'))
      .toHaveText(`Switch to ${shortcutTitle}`);
    await commandSearch.press("Enter");
    await expectRoute(
      page,
      `/mux/session/${shortcutSession}`,
      [sessionName, shortcutSession],
    );
    await page.keyboard.press("Control+Shift+,");
    await expectRoute(
      page,
      `/mux/session/${sessionName}`,
      [sessionName, shortcutSession],
    );

    const shell = page.locator(".console-shell");
    const actionsToggle = page.getByRole("button", { name: "Tab action buttons" });
    const copyToggle = page.getByRole("button", { name: "Browser terminal copy mode" });
    await expect(actionsToggle).toHaveAttribute("aria-keyshortcuts", "Control+Shift+A");
    await expect(copyToggle).toHaveAttribute("aria-keyshortcuts", "Control+Shift+C");
    await page.keyboard.press("Control+Shift+A");
    await expect(actionsToggle).toHaveAttribute("aria-pressed", "false");
    await page.keyboard.press("Control+Shift+C");
    await expect(shell).toHaveAttribute("data-desktop-copy-mode", "true");

    const desktopRawPageUp = desktopShortcutStrip.getByRole("button", { name: "PgUp" });
    const desktopTmuxPageUp = desktopShortcutStrip.getByRole("button", {
      name: "Tmux Page Up",
    });
    await expect(shell).toHaveAttribute("data-scroll-agent", "shells");
    await expect(shell).toHaveAttribute("data-scroll-mode", "tmux");
    await expect(desktopTmuxPageUp).toHaveClass(/preferred-scroll-key/);
    await expect(desktopTmuxPageUp).toHaveAttribute(
      "aria-keyshortcuts",
      "Control+Shift+U",
    );
    await expect(desktopRawPageUp).not.toHaveClass(/preferred-scroll-key/);

    const paneInMode = () => execFileSync(
      "tmux",
      [...tmux, "display-message", "-p", "-t", paneId, "#{pane_in_mode}"],
      { encoding: "utf8" },
    ).trim();
    await page.keyboard.press("Control+Shift+U");
    await expect.poll(paneInMode).toBe("1");
    await page.keyboard.press("Control+Shift+D");
    await page.keyboard.press("Control+Shift+L");
    await expect.poll(paneInMode).toBe("0");

    await desktopRawPageUp.click();
    await expect(shell).toHaveAttribute("data-scroll-mode", "tmux");
    await expect(desktopRawPageUp).not.toHaveClass(/preferred-scroll-key/);
    await expect(desktopTmuxPageUp).toHaveAttribute(
      "aria-keyshortcuts",
      "Control+Shift+U",
    );
    await expect(desktopTmuxPageUp).toHaveClass(/preferred-scroll-key/);
    await expect.poll(() => page.evaluate(() => (
      JSON.parse(window.localStorage.getItem("muxdeck-agent-scroll-preferences") || "{}")
        .shells
    ))).toBeUndefined();
    await page.keyboard.press("Control+Shift+U");
    await expect.poll(paneInMode).toBe("1");
    await page.keyboard.press("Control+Shift+L");
    await expect.poll(paneInMode).toBe("0");

    const identityBeforeEndShortcut = workspaceTmuxIdentity(sessionName);
    await page.keyboard.press("Control+Shift+Z");
    await expect(page.getByRole("dialog", { name: "Keyboard shortcuts" })).toBeVisible();
    await page.keyboard.press("e");
    const endDialog = page.getByRole("alertdialog", { name: "Terminate tmux session?" });
    await expect(endDialog).toBeVisible();
    expect(workspaceTmuxIdentity(sessionName)).toBe(identityBeforeEndShortcut);
    await endDialog.getByRole("button", { name: "Cancel" }).click();
    await expect(endDialog).toBeHidden();
    await page.keyboard.press("Control+Shift+C");
    await expect(shell).toHaveAttribute("data-desktop-copy-mode", "false");
    await page.keyboard.press("Control+Shift+A");
    await expect(actionsToggle).toHaveAttribute("aria-pressed", "true");

    await page.setViewportSize({ width: 390, height: 700 });
    await expect(tabSearchButton).toBeHidden();
    await expect(commandPaletteTrigger).toBeHidden();
    await expect(desktopLiveButton).toBeHidden();
    await expect(desktopFocusButton).toBeHidden();
    await page.keyboard.press("Control+Shift+.");
    await expectRoute(
      page,
      `/mux/session/${sessionName}`,
      [sessionName, shortcutSession],
    );
    await page.keyboard.press("Control+Shift+2");
    await expectRoute(
      page,
      `/mux/session/${sessionName}`,
      [sessionName, shortcutSession],
    );
    await page.keyboard.press("Control+Shift+;");
    await expect(page.getByRole("dialog", { name: "Jump to tab" })).toBeHidden();
    await page.keyboard.press("Control+Shift+H");
    await expect(page.getByRole("dialog", { name: "Run a command" })).toBeHidden();
    await page.keyboard.press("Control+Shift+Z");
    await expect(page.getByRole("dialog", { name: "Keyboard shortcuts" })).toBeHidden();
  } finally {
    try {
      execFileSync("tmux", [...tmux, "kill-session", "-t", `=${shortcutSession}`], {
        stdio: "ignore",
      });
    } catch {
      // Cleanup remains scoped to this test's disposable tmux server.
    }
  }
});

test("desktop shortcut editor validates, persists, and updates visible key hints", async ({
  page,
  request,
}) => {
  const originalResponse = await request.get("/mux/api/shortcuts");
  expect(originalResponse.ok()).toBe(true);
  const originalSettings = await originalResponse.json();

  try {
    await page.setViewportSize({ width: 1440, height: 900 });
    await page.goto(`/mux/session/${encodeURIComponent(sessionName)}?tab=${encodeURIComponent(sessionName)}`);
    await expect(page.locator(".connection-badge")).toContainText("Live", { timeout: 10_000 });

    const shortcutTrigger = page.getByRole("button", { name: "Open shortcut window" });
    await shortcutTrigger.click();
    const shortcutDialog = page.getByRole("dialog", { name: "Keyboard shortcuts" });
    await shortcutDialog.getByRole("button", { name: "Customize" }).click();

    const settings = page.getByRole("dialog", { name: "Customize shortcuts" });
    await expect(settings).toBeVisible();
    await expect(settings.getByRole("button", {
      name: "Shortcut window direct key",
      exact: true,
    })).toBeInViewport();
    const paletteDirect = settings.getByRole("button", {
      name: "Fuzzy command search direct key",
      exact: true,
    });

    await paletteDirect.click();
    await page.keyboard.press("z");
    await expect(settings.getByText("Resolve duplicate keys before saving.")).toBeVisible();
    await expect(settings.getByRole("button", { name: "Save keymap" })).toBeDisabled();

    await paletteDirect.click();
    await page.keyboard.press("v");
    await expect(settings.getByText("Resolve duplicate keys before saving.")).toBeHidden();

    const launcherDirect = settings.getByRole("button", {
      name: "Shortcut window direct key",
      exact: true,
    });
    await launcherDirect.click();
    await page.keyboard.press("x");

    const endWindowKey = settings.getByRole("button", {
      name: "End session launcher key",
      exact: true,
    });
    await endWindowKey.click();
    await page.keyboard.press("w");

    await page.screenshot({ path: "artifacts/shortcut-settings-desktop.png" });
    await settings.getByRole("button", { name: "Save keymap" }).click();
    await expect(settings.getByText("Saved for every browser.")).toBeVisible();
    await settings.getByRole("button", { name: "Close shortcut settings" }).click();

    const commandTrigger = page.getByRole("button", { name: "Open command palette" });
    await expect(commandTrigger).toHaveAttribute("aria-keyshortcuts", "Control+Shift+V");
    await expect(shortcutTrigger).toHaveAttribute("aria-keyshortcuts", "Control+Shift+X");

    await page.reload({ waitUntil: "domcontentloaded" });
    await expect(page.locator(".connection-badge")).toContainText("Live", { timeout: 10_000 });
    await expect(page.getByRole("button", { name: "Open command palette" }))
      .toHaveAttribute("aria-keyshortcuts", "Control+Shift+V");
    await expect(page.getByRole("button", { name: "Open shortcut window" }))
      .toHaveAttribute("aria-keyshortcuts", "Control+Shift+X");

    await page.keyboard.press("Control+Shift+H");
    await expect(page.getByRole("dialog", { name: "Run a command" })).toHaveCount(0);
    await page.keyboard.press("Control+Shift+V");
    await expect(page.getByRole("dialog", { name: "Run a command" })).toBeVisible();
    await page.keyboard.press("Escape");

    await page.keyboard.press("Control+Shift+X");
    const remappedShortcutDialog = page.getByRole("dialog", { name: "Keyboard shortcuts" });
    await expect(remappedShortcutDialog).toBeVisible();
    await expect(remappedShortcutDialog.getByRole("button", {
      name: /Open End session confirmation/,
    })).toContainText("W");
    await page.keyboard.press("w");
    const endDialog = page.getByRole("alertdialog", { name: "Terminate tmux session?" });
    await expect(endDialog).toBeVisible();
    await endDialog.getByRole("button", { name: "Cancel" }).click();
  } finally {
    const currentResponse = await request.get("/mux/api/shortcuts");
    if (currentResponse.ok()) {
      const currentSettings = await currentResponse.json();
      await request.put("/mux/api/shortcuts", {
        data: {
          revision: currentSettings.revision,
          bindings: originalSettings.bindings,
        },
      });
    }
  }
});

test("workspace tabs reorder on desktop and mobile, update the URL, and survive reload", async ({ page }) => {
  test.setTimeout(60_000);
  const secondSession = `${sessionName}-reorder-second`;
  const thirdSession = `${sessionName}-reorder-third`;
  const initialTabs = [sessionName, secondSession, thirdSession];
  const singleReorderedTabs = [sessionName, thirdSession, secondSession];
  const batchReorderedTabs = [thirdSession, secondSession, sessionName];

  for (const helperSession of [secondSession, thirdSession]) {
    execFileSync("tmux", [
      ...tmux,
      "new-session",
      "-d",
      "-s",
      helperSession,
      "bash",
      "--noprofile",
      "--norc",
    ]);
  }

  try {
    // Keep pointer-driven tab controls clear of the complete horizontal toolbar.
    await page.setViewportSize({ width: 1920, height: 900 });
    await page.goto(
      `/mux/session/${secondSession}?kind=shells&view=list`
      + initialTabs.map((tab) => `&tab=${encodeURIComponent(tab)}`).join(""),
    );
    await expect(page.locator(".connection-badge")).toContainText("Live", {
      timeout: 10_000,
    });

    const visibleTabs = page.locator("#muxdeck-session-tabs [role='tab']");
    await expect(visibleTabs).toHaveText(initialTabs);

    const moveThirdLeft = page.getByRole("button", {
      name: `Move ${thirdSession} tab left`,
    });
    await moveThirdLeft.scrollIntoViewIfNeeded();
    await expect(moveThirdLeft).toBeInViewport();
    await moveThirdLeft.click();
    await expect(moveThirdLeft).toBeFocused();
    await expect(visibleTabs).toHaveText(singleReorderedTabs);
    await expectRoute(
      page,
      `/mux/session/${secondSession}`,
      singleReorderedTabs,
      { kind: "shells", view: "list" },
    );
    await expect(page.getByRole("tab", {
      name: new RegExp(`^${secondSession},`),
    })).toHaveAttribute("aria-selected", "true");

    const thirdTab = page.getByRole("tab", { name: new RegExp(`^${thirdSession},`) });
    const secondTab = page.getByRole("tab", { name: new RegExp(`^${secondSession},`) });
    const firstTab = page.getByRole("tab", { name: new RegExp(`^${sessionName},`) });
    await thirdTab.click({ modifiers: ["Shift"] });
    await expect(page.getByRole("group", { name: "2 tabs selected for moving" }))
      .toBeVisible();
    await expect(thirdTab.locator("xpath=..")).toHaveAttribute("data-tab-move-selected", "true");
    await expect(secondTab.locator("xpath=..")).toHaveAttribute("data-tab-move-selected", "true");
    const firstTabBox = await firstTab.locator("xpath=..").boundingBox();
    expect(firstTabBox).not.toBeNull();
    const tabDragTransfer = await page.evaluateHandle(() => new DataTransfer());
    const tabDragPosition = {
      clientX: firstTabBox!.x + 2,
      clientY: firstTabBox!.y + firstTabBox!.height / 2,
      dataTransfer: tabDragTransfer,
    };
    await secondTab.dispatchEvent("dragstart", { dataTransfer: tabDragTransfer });
    await firstTab.dispatchEvent("dragover", tabDragPosition);
    await firstTab.dispatchEvent("drop", tabDragPosition);
    await expect(visibleTabs).toHaveText(batchReorderedTabs);
    await expectRoute(
      page,
      `/mux/session/${secondSession}`,
      batchReorderedTabs,
      { kind: "shells", view: "list" },
    );

    await page.reload({ waitUntil: "domcontentloaded" });
    await expectRoute(
      page,
      `/mux/session/${secondSession}`,
      batchReorderedTabs,
      { kind: "shells", view: "list" },
    );
    await expect(visibleTabs).toHaveText(batchReorderedTabs);
    await expect(page.getByRole("group", { name: /tabs selected for moving/ }))
      .toHaveCount(0);

    await page.setViewportSize({ width: 390, height: 664 });
    await page.getByRole("navigation", { name: "Mobile console focus" })
      .getByRole("button", { name: "Overview" })
      .click();
    await page.getByRole("button", { name: `Move ${thirdSession} tab down` }).click();
    await expect(page.getByRole("button", {
      name: `Move ${thirdSession} tab down`,
    })).toBeFocused();
    const mobileReorderedTabs = [secondSession, thirdSession, sessionName];
    await expectRoute(
      page,
      `/mux/session/${secondSession}/recents`,
      mobileReorderedTabs,
      { kind: "shells", view: "list" },
    );
    await page.goBack();
    await expectRoute(
      page,
      `/mux/session/${secondSession}`,
      mobileReorderedTabs,
      { kind: "shells", view: "list" },
    );
  } finally {
    for (const helperSession of [secondSession, thirdSession]) {
      try {
        execFileSync("tmux", [...tmux, "kill-session", "-t", `=${helperSession}`], {
          stdio: "ignore",
        });
      } catch {
        // Cleanup stays scoped to sessions created on this test's disposable socket.
      }
    }
  }
});

test("bulk selection closes tabs safely and ends sessions only after confirmation", async ({ page, request }) => {
  await page.setViewportSize({ width: 1440, height: 900 });
  const names = [`${sessionName}-bulk-a`, `${sessionName}-bulk-b`];
  for (const name of names) execFileSync("tmux", [...tmux, "new-session", "-d", "-s", name, "bash", "--noprofile", "--norc"]);
  const tabs = [sessionName, ...names];
  const group = { id: "bulk", name: "Bulk group", color: "blue", collapsed: false, tabs };
  const response = await request.post("/mux/api/workspaces", {
    data: { name: "Bulk action test", tabs, groups: [group], activeSession: sessionName },
  });
  expect(response.ok()).toBe(true);
  const workspaceId = (await response.json()).workspace.id;
  const identities = tabs.map(workspaceTmuxIdentity);
  const selectHelpers = async () => {
    for (const name of names) await page.getByRole("tab", { name: new RegExp(`^${name},`) }).click({ modifiers: ["Control"] });
  };
  try {
    await page.goto(`/mux/session/${sessionName}?workspace=${workspaceId}${tabs.map((name) => `&tab=${name}`).join("")}`);
    await expect(page.locator(".connection-badge")).toContainText("Live");
    await page.getByRole("button", { name: "Vertical session tabs" }).click();
    await selectHelpers();
    await expect(page.locator('.workspace-tab[data-tab-move-selected="true"]')).toHaveCount(2);
    await expect(page.getByRole("tab", { name: new RegExp(`^${sessionName},`) }).locator(".."))
      .not.toHaveAttribute("data-tab-move-selected");
    await page.getByRole("button", { name: "Close 2 selected tabs" }).click();
    let dialog = page.getByRole("alertdialog", { name: "Close 2 selected tabs?" });
    await expect(dialog).toContainText("keep running");
    await dialog.getByRole("button", { name: "Cancel" }).click();
    await expect(page.getByRole("tab")).toHaveCount(3);
    await page.getByRole("button", { name: "Close 2 selected tabs" }).click();
    await dialog.getByRole("button", { name: "Close 2 tabs" }).click();
    await expect(page.getByRole("tab")).toHaveCount(1);
    expect(tabs.map(workspaceTmuxIdentity)).toEqual(identities);
    await expect.poll(async () => {
      const response = await request.get(`/mux/api/workspaces/${workspaceId}`);
      const workspace = (await response.json()).workspace;
      return { tabs: workspace.tabs, groups: workspace.groups };
    }).toEqual({ tabs: [sessionName], groups: [{ ...group, tabs: [sessionName] }] });
    const history = await request.get(`/mux/api/session-history?workspace=${workspaceId}&recycled=1`);
    const entries = (await history.json()).entries;
    for (const name of names) expect(entries.some((entry: { name: string }) => entry.name === name)).toBe(true);

    await page.goto(`/mux/session/${sessionName}?${tabs.map((name) => `tab=${name}`).join("&")}&tab-group=${encodeURIComponent(JSON.stringify(group))}`);
    await expect(page.locator(".connection-badge")).toContainText("Live");
    await selectHelpers();
    await page.getByRole("button", { name: "End 2 selected sessions" }).click();
    dialog = page.getByRole("alertdialog", { name: "End 2 selected sessions?" });
    for (const name of names) await expect(dialog).toContainText(name);
    await expect(dialog.getByRole("list", { name: "Selected sessions" }).getByRole("listitem")).toHaveCount(2);
    await expect(dialog).toContainText("across all workspaces");
    await page.screenshot({ path: "artifacts/bulk-session-confirmation.png" });
    expect(tabs.map(workspaceTmuxIdentity)).toEqual(identities);
    await dialog.getByRole("button", { name: "End 2 sessions" }).click();
    await expect(dialog).toHaveCount(0);
    await expect(page.getByRole("tab")).toHaveCount(1);
    const remaining = execFileSync("tmux", [...tmux, "list-sessions", "-F", "#{session_name}"], { encoding: "utf8" });
    for (const name of names) expect(remaining).not.toContain(name);
    expect(workspaceTmuxIdentity(sessionName)).toBe(identities[0]);
    const endedHistory = await request.get(`/mux/api/session-history?workspace=${workspaceId}&recycled=1`);
    const endedEntries = (await endedHistory.json()).entries;
    for (const name of names) expect(endedEntries.some((entry: { name: string; state: string }) => entry.name === name && entry.state === "ended")).toBe(true);
  } finally {
    await request.delete(`/mux/api/workspaces/${workspaceId}`);
    for (const name of names) {
      try { execFileSync("tmux", [...tmux, "kill-session", "-t", `=${name}`], { stdio: "ignore" }); } catch { /* Already ended by the test. */ }
    }
  }
});

test("dead session tabs stay distinct and bulk cleanup excludes live group members and children", async ({ page, request }) => {
  await page.setViewportSize({ width: 1440, height: 900 });
  const deadNames = [`${sessionName}-dead-a`, `${sessionName}-dead-b`];
  const mixedName = `${sessionName}-mixed`;
  const createdNames: string[] = [];
  let workspaceId: string | undefined;
  const tabs = [sessionName, ...deadNames, mixedName];

  try {
    for (const name of deadNames) {
      const retainedPane = execFileSync("tmux", [...tmux, "new-session", "-d", "-P", "-F", "#{pane_id}", "-s", name,
        "bash", "--noprofile", "--norc", "-c", "sleep 1; exit 17"], { encoding: "utf8" }).trim();
      createdNames.push(name);
      execFileSync("tmux", [...tmux, "set-option", "-w", "-t", retainedPane, "remain-on-exit", "on"]);
    }
    execFileSync("tmux", [...tmux, "new-session", "-d", "-s", mixedName, "bash", "--noprofile", "--norc"]);
    createdNames.push(mixedName);
    const exitedWindow = execFileSync("tmux", [...tmux, "new-window", "-d", "-P", "-F", "#{pane_id}", "-t", `=${mixedName}`,
      "bash", "--noprofile", "--norc", "-c", "sleep 1; exit 23"], { encoding: "utf8" }).trim();
    execFileSync("tmux", [...tmux, "set-option", "-w", "-t", exitedWindow, "remain-on-exit", "on"]);

    await expect.poll(async () => {
      const response = await request.get("/mux/api/sessions");
      const sessions = (await response.json()).sessions as Array<{ name: string; panes: Array<{ dead: boolean }> }>;
      return sessions.filter((session) => deadNames.includes(session.name)
        && session.panes.length > 0 && session.panes.every((pane) => pane.dead)).map((session) => session.name).sort();
    }).toEqual([...deadNames].sort());
    const identities = tabs.map(workspaceTmuxIdentity);
    const response = await request.post("/mux/api/workspaces", {
      data: {
        name: "Dead pane cleanup", tabs, activeSession: sessionName,
        groups: [{ id: "mixed", name: "Mixed", color: "blue", collapsed: false, tabs: [sessionName, deadNames[0]] }],
        parents: { [mixedName]: deadNames[1] },
      },
    });
    expect(response.ok()).toBe(true);
    workspaceId = (await response.json()).workspace.id;
    await page.goto(`/mux/session/${sessionName}?workspace=${workspaceId}${tabs.map((name) => `&tab=${name}`).join("")}`);
    await page.getByRole("button", { name: "Vertical session tabs" }).click();
    await expect(page.locator('.workspace-tab[data-session-dead="true"]')).toHaveCount(2);
    const deadTab = page.getByRole("tab", { name: new RegExp(`^${deadNames[0]},.*Dead`) });
    const mixedTab = page.getByRole("tab", { name: new RegExp(`^${mixedName},`) });
    await expect(mixedTab).not.toHaveAttribute("data-session-dead");
    await expect(mixedTab.locator("..")).not.toHaveAttribute("data-session-dead");
    await deadTab.click();
    await expect(deadTab).toHaveAttribute("aria-selected", "true");
    await expect(deadTab.locator("..")).toHaveClass(/active/);
    await page.getByRole("button", { name: "Mark as unread", exact: true }).click();
    await expect(deadTab.locator("..")).toHaveAttribute("data-ready-unchecked", "true");

    for (const theme of ["dark", "light"] as const) {
      if (theme === "light") await page.getByRole("button", { name: "Light theme", exact: true }).click();
      await expect(page.locator("html")).toHaveAttribute("data-theme", theme);
      const colors = await deadTab.locator(".workspace-tab-title").evaluate((element) => {
        const probe = document.createElement("span");
        probe.style.color = "var(--muted)";
        document.body.append(probe);
        const expected = getComputedStyle(probe).color;
        probe.remove();
        return { actual: getComputedStyle(element).color, expected };
      });
      expect(colors.actual).toBe(colors.expected);
      await expect(deadTab.locator("..")).toHaveClass(/active/);
      await page.screenshot({ path: `artifacts/dead-session-tabs-${theme}.png` });
    }

    await page.getByRole("button", { name: "Select 2 dead session tabs" }).click();
    await expect(page.locator('.workspace-tab[data-tab-move-selected="true"]')).toHaveCount(2);
    await expect(mixedTab.locator("..")).not.toHaveAttribute("data-tab-move-selected");
    await expect(page.getByRole("tab", { name: new RegExp(`^${sessionName},`) }).locator(".."))
      .not.toHaveAttribute("data-tab-move-selected");
    await page.getByRole("button", { name: "Close 2 selected tabs" }).click();
    let dialog = page.getByRole("alertdialog", { name: "Close 2 selected tabs?" });
    const closeTargets = dialog.getByRole("list", { name: "Selected sessions" });
    await expect(closeTargets.getByRole("listitem")).toHaveCount(2);
    for (const name of deadNames) await expect(closeTargets).toContainText(name);
    await expect(closeTargets).not.toContainText(mixedName);
    await dialog.getByRole("button", { name: "Close 2 tabs" }).click();
    await expect(dialog).toHaveCount(0);
    await expect(page.getByRole("tab")).toHaveCount(2);
    expect(tabs.map(workspaceTmuxIdentity)).toEqual(identities);
    await expect.poll(async () => {
      const saved = await request.get(`/mux/api/workspaces/${workspaceId}`);
      return (await saved.json()).workspace.tabs;
    }).toEqual([sessionName, mixedName]);

    await page.goto(`/mux/session/${sessionName}${tabs.map((name, index) => `${index ? "&" : "?"}tab=${name}`).join("")}`);
    await page.getByRole("button", { name: "Select 2 dead session tabs" }).click();
    await page.getByRole("button", { name: "End 2 selected sessions" }).click();
    dialog = page.getByRole("alertdialog", { name: "End 2 selected sessions?" });
    await expect(dialog.getByRole("list", { name: "Selected sessions" }).getByText("Dead", { exact: true })).toHaveCount(2);
    expect(tabs.map(workspaceTmuxIdentity)).toEqual(identities);
    await dialog.getByRole("button", { name: "End 2 sessions" }).click();
    await expect(dialog).toHaveCount(0);
    await expect(page.getByRole("tab")).toHaveCount(2);
    expect(workspaceTmuxIdentity(sessionName)).toBe(identities[0]);
    expect(workspaceTmuxIdentity(mixedName)).toBe(identities[3]);
    const remaining = execFileSync("tmux", [...tmux, "list-sessions", "-F", "#{session_name}"], { encoding: "utf8" }).trim().split("\n");
    for (const name of deadNames) expect(remaining).not.toContain(name);
  } finally {
    if (workspaceId) await request.delete(`/mux/api/workspaces/${workspaceId}`);
    for (const name of createdNames) {
      try { execFileSync("tmux", [...tmux, "kill-session", "-t", `=${name}`], { stdio: "ignore" }); } catch { /* Already ended by the test. */ }
    }
  }
});

test("Fork preserves the current view and split workspace opens the selected tabs in source order", async ({ page, request, context }) => {
  await page.setViewportSize({ width: 1440, height: 900 });
  const first = `${sessionName}-split-first`;
  const second = `${sessionName}-split-second`;
  for (const name of [first, second]) {
    execFileSync("tmux", [...tmux, "new-session", "-d", "-s", name, "bash", "--noprofile", "--norc"]);
  }
  const tabs = [sessionName, first, second];
  const created = await request.post("/mux/api/workspaces", {
    data: { name: "Multi split source", tabs, groups: [], activeSession: sessionName },
  });
  expect(created.ok()).toBe(true);
  const workspaceId = (await created.json()).workspace.id;
  let child: Page | undefined;
  let forked: Page | undefined;
  try {
    await page.goto(`/mux/session/${sessionName}?workspace=${workspaceId}${tabs.map((name) => `&tab=${name}`).join("")}`);
    await expect(page.locator(".connection-badge")).toContainText("Live");
    await page.getByRole("button", { name: "Vertical session tabs" }).click();
    await page.getByRole("tab", { name: new RegExp(`^${second},`) }).click({ modifiers: ["Control"] });
    await page.getByRole("tab", { name: new RegExp(`^${first},`) }).click({ modifiers: ["Control"] });
    const button = page.getByRole("button", { name: "Open 2 selected sessions in a temporary workspace" });
    await expect(button).toHaveText("Temp workspace (2)");
    const identities = tabs.map(workspaceTmuxIdentity);
    const sourceUrl = page.url();
    const forkPopup = context.waitForEvent("page");
    await page.getByRole("link", { name: "Open independent workspace tab" }).click();
    forked = await forkPopup;
    await expect(forked).toHaveURL(sourceUrl);
    await expect(forked.locator(".connection-badge")).toContainText("Live");
    await expectRoute(forked, `/mux/session/${sessionName}`, tabs, { workspace: workspaceId });
    expect(await forked.evaluate(() => window.opener === null)).toBe(true);
    await expect(page).toHaveURL(sourceUrl);
    expect(tabs.map(workspaceTmuxIdentity)).toEqual(identities);
    await forked.close();
    const popup = context.waitForEvent("page");
    await button.click();
    child = await popup;
    await expectRoute(child, `/mux/session/${first}`, [first, second]);
    expect(new URL(child.url()).searchParams.has("workspace")).toBe(false);
    expect(await child.evaluate(() => window.opener === null)).toBe(true);
    await expectRoute(page, `/mux/session/${sessionName}`, tabs, { workspace: workspaceId });
    expect(tabs.map(workspaceTmuxIdentity)).toEqual(identities);
    const source = await request.get(`/mux/api/workspaces/${workspaceId}`);
    expect((await source.json()).workspace.tabs).toEqual(tabs);
    await page.screenshot({ path: "artifacts/multi-selection-split-workspace.png" });
  } finally {
    if (forked && !forked.isClosed()) await forked.close();
    await child?.close();
    await request.delete(`/mux/api/workspaces/${workspaceId}`);
    for (const name of [first, second]) {
      execFileSync("tmux", [...tmux, "kill-session", "-t", `=${name}`]);
    }
  }
});

test("workspace tabs split, copy, and move into isolated browser windows", async ({
  browser,
  page,
  request,
}) => {
  test.setTimeout(60_000);
  const helperSession = `${sessionName}-window-actions`;
  const sourceTabs = [sessionName, helperSession];
  const sourceGroup = encodeURIComponent(JSON.stringify({
    id: "window_actions",
    name: "Window actions",
    color: "cyan",
    collapsed: false,
    tabs: sourceTabs,
  }));
  let copiedPage: Page | null = null;
  let movedPage: Page | null = null;
  let splitPage: Page | null = null;
  let splitWorkspaceId = "";
  const splitWorkspaceName = `Split workspace ${process.pid}`;
  const renamedSplitWorkspaceName = `${splitWorkspaceName} renamed`;

  execFileSync("tmux", [
    ...tmux,
    "new-session",
    "-d",
    "-s",
    helperSession,
    "bash",
    "--noprofile",
    "--norc",
  ]);
  const primaryIdentity = workspaceTmuxIdentity(sessionName);
  const helperIdentity = workspaceTmuxIdentity(helperSession);

  try {
    // This scenario exercises pointer actions in the complete horizontal toolbar.
    await page.setViewportSize({ width: 1920, height: 900 });
    await page.goto(
      `/mux/session/${encodeURIComponent(helperSession)}?kind=shells&view=list`
      + sourceTabs.map((tab) => `&tab=${encodeURIComponent(tab)}`).join("")
      + `&tab-group=${sourceGroup}`,
    );
    await expect(page.locator(".connection-badge")).toContainText("Live", {
      timeout: 10_000,
    });

    const [openedSplit] = await Promise.all([
      page.context().waitForEvent("page"),
      page.getByRole("button", {
        name: `Open ${helperSession} in a temporary workspace`,
      }).click(),
    ]);
    splitPage = openedSplit;
    await expectRoute(
      splitPage,
      `/mux/session/${helperSession}`,
      [helperSession],
      { kind: "shells", view: "list" },
    );
    expect(await splitPage.evaluate(() => window.opener === null)).toBe(true);
    expect(new URL(splitPage.url()).searchParams.has("workspace")).toBe(false);
    expect(new URL(splitPage.url()).searchParams.has("tab-group")).toBe(false);
    await expect(splitPage.getByRole("button", { name: "Save workspace" })).toBeVisible();
    await expect(splitPage.getByRole("button", { name: /Rename workspace/ })).toHaveCount(0);

    await splitPage.getByRole("button", { name: "Save workspace" }).click();
    const saveSplitDialog = splitPage.getByRole("dialog", { name: "Save this workspace" });
    await saveSplitDialog.getByRole("textbox", { name: "Workspace name" })
      .fill(splitWorkspaceName);
    await saveSplitDialog.getByRole("button", { name: "Save workspace" }).click();
    await expect.poll(() => new URL(splitPage!.url()).searchParams.get("workspace"))
      .toMatch(/.+/);
    splitWorkspaceId = new URL(splitPage.url()).searchParams.get("workspace") ?? "";
    expect(splitWorkspaceId).not.toBe("");

    const renameSplit = splitPage.getByRole("navigation", { name: "Session workspace" }).getByRole("button", {
      name: `Rename workspace ${splitWorkspaceName}`,
    });
    await expect(renameSplit).toBeVisible();
    await renameSplit.click();
    const renameSplitDialog = splitPage.getByRole("dialog", { name: "Rename workspace" });
    await renameSplitDialog.getByRole("textbox", { name: "New workspace name" })
      .fill(renamedSplitWorkspaceName);
    await renameSplitDialog.getByRole("button", { name: "Rename workspace" }).click();
    await expect(splitPage.getByTitle(`${renamedSplitWorkspaceName} - Saved`)).toBeVisible();
    await splitPage.screenshot({ path: "artifacts/workspace-split-save-rename.png" });
    await expect.poll(async () => {
      const response = await request.get(
        `/mux/api/workspaces/${encodeURIComponent(splitWorkspaceId)}`,
      );
      if (!response.ok()) return null;
      return (await response.json()).workspace.name;
    }).toBe(renamedSplitWorkspaceName);
    expect(new URL(splitPage.url()).searchParams.get("workspace")).toBe(splitWorkspaceId);
    await expectRoute(
      page,
      `/mux/session/${helperSession}`,
      sourceTabs,
      { kind: "shells", view: "list" },
    );
    expect(workspaceTmuxIdentity(helperSession)).toBe(helperIdentity);
    await splitPage.close();
    splitPage = null;

    const [openedCopy] = await Promise.all([
      page.context().waitForEvent("page"),
      page.getByRole("button", {
        name: `Copy ${helperSession} tab to new window`,
      }).click(),
    ]);
    copiedPage = openedCopy;
    await expectRoute(
      copiedPage,
      `/mux/session/${helperSession}`,
      [helperSession],
      { kind: "shells", view: "list" },
    );
    expect(await copiedPage.evaluate(() => window.opener === null)).toBe(true);
    expect(new URL(copiedPage.url()).searchParams.has("workspace")).toBe(false);
    expect(new URL(copiedPage.url()).searchParams.has("tab-group")).toBe(false);
    await expectRoute(
      page,
      `/mux/session/${helperSession}`,
      sourceTabs,
      { kind: "shells", view: "list" },
    );
    await expect(page.locator("#muxdeck-session-tabs .workspace-tab")).toHaveCount(2);
    expect(workspaceTmuxIdentity(helperSession)).toBe(helperIdentity);
    await copiedPage.close();
    copiedPage = null;

    await page.evaluate(() => {
      const testWindow = window as typeof window & {
        __muxdeckOriginalOpen?: typeof window.open;
      };
      testWindow.__muxdeckOriginalOpen = window.open;
      window.open = (() => null) as typeof window.open;
    });
    await page.getByRole("button", {
      name: `Copy ${helperSession} tab to new window`,
    }).click();
    const blockedAlert = page.getByRole("alert");
    await expect(blockedAlert).toBeVisible();
    await blockedAlert.locator("span").evaluate((message) => {
      message.textContent = `Muxdeck could not open ${"unbroken-title-".repeat(18)}.`;
    });
    expect(await blockedAlert.evaluate((alert) => alert.scrollWidth <= alert.clientWidth))
      .toBe(true);
    await page.getByRole("button", { name: "Dismiss new window error" }).click();
    await page.evaluate(() => {
      const testWindow = window as typeof window & {
        __muxdeckOriginalOpen?: typeof window.open;
      };
      if (testWindow.__muxdeckOriginalOpen) {
        window.open = testWindow.__muxdeckOriginalOpen;
        delete testWindow.__muxdeckOriginalOpen;
      }
    });

    const touchContext = await browser.newContext({
      hasTouch: true,
      viewport: { width: 1366, height: 900 },
    });
    try {
      const touchPage = await touchContext.newPage();
      await authenticatePage(touchPage);
      await touchPage.goto(page.url());
      await touchPage.evaluate(() => {
        window.localStorage.setItem("muxdeck-desktop-tab-orientation", "vertical");
        window.localStorage.setItem("muxdeck-desktop-tab-rail-width", "288");
      });
      await touchPage.reload({ waitUntil: "domcontentloaded" });
      expect(await touchPage.evaluate(() => window.matchMedia("(pointer: coarse)").matches))
        .toBe(true);
      const touchNavigation = touchPage.getByRole("navigation", {
        name: "Session workspace",
      });
      await expect(touchNavigation).toHaveAttribute("data-orientation", "vertical");
      const touchHelperTab = touchNavigation.locator(
        `.workspace-tab[data-workspace-session-name="${helperSession}"]`,
      );
      await expect(touchHelperTab.locator(".workspace-tab-window-actions")).toBeHidden();
      const touchGeometry = await touchHelperTab.evaluate((tab) => {
        const tabRect = tab.getBoundingClientRect();
        const titleRect = tab.querySelector(".workspace-tab-title")!.getBoundingClientRect();
        const closeRect = tab.querySelector(".workspace-tab-close")!.getBoundingClientRect();
        return {
          closeRight: closeRect.right,
          tabRight: tabRect.right,
          titleWidth: titleRect.width,
        };
      });
      expect(touchGeometry.closeRight).toBeLessThanOrEqual(
        touchGeometry.tabRight + CSS_PIXEL_TOLERANCE,
      );
      expect(touchGeometry.titleWidth).toBeGreaterThan(0);

      await touchPage.getByRole("button", { name: /Open session switcher/ }).click();
      const touchOverview = touchPage.getByRole("dialog", { name: "Switch sessions" });
      const touchHelperRow = touchOverview.locator(
        `.workspace-session-row[data-workspace-session-name="${helperSession}"]`,
      );
      await expect(touchHelperRow.getByRole("button", {
        name: `Move ${helperSession} tab to new window`,
      })).toBeVisible();
      await expect(touchHelperRow.getByRole("button", {
        name: `Copy ${helperSession} tab to new window`,
      })).toBeVisible();
    } finally {
      await touchContext.close();
    }

    await page.evaluate(() => {
      window.localStorage.setItem("muxdeck-desktop-tab-orientation", "vertical");
      window.localStorage.setItem("muxdeck-desktop-tab-rail-width", "72");
    });
    await page.reload({ waitUntil: "domcontentloaded" });
    const navigation = page.getByRole("navigation", { name: "Session workspace" });
    await expect(navigation).toHaveAttribute("data-orientation", "vertical");
    await expect(navigation).toHaveAttribute("data-compact", "true");
    const helperTab = navigation.locator(
      `.workspace-tab[data-workspace-session-name="${helperSession}"]`,
    );
    await expect(helperTab.locator(".workspace-tab-window-actions")).toBeHidden();

    await page.getByRole("button", { name: /Open session switcher/ }).click();
    let overview = page.getByRole("dialog", { name: "Switch sessions" });
    let helperRow = overview.locator(
      `.workspace-session-row[data-workspace-session-name="${helperSession}"]`,
    );
    await expect(helperRow.getByRole("button", {
      name: `Move ${helperSession} tab to new window`,
    })).toBeVisible();
    await expect(helperRow.getByRole("button", {
      name: `Copy ${helperSession} tab to new window`,
    })).toBeVisible();
    await overview.getByRole("button", { name: "Close session switcher" }).click();
    await expectRoute(
      page,
      `/mux/session/${helperSession}`,
      sourceTabs,
      { kind: "shells", view: "list" },
    );

    await page.setViewportSize({ width: 390, height: 664 });
    await expect(page.getByRole("button", {
      name: `Open ${helperSession} in a temporary workspace`,
    })).toHaveCount(0);
    await page.getByRole("navigation", { name: "Mobile console focus" })
      .getByRole("button", { name: "Overview" })
      .click();
    overview = page.getByRole("dialog", { name: "Switch sessions" });
    helperRow = overview.locator(
      `.workspace-session-row[data-workspace-session-name="${helperSession}"]`,
    );
    const mobileMove = helperRow.getByRole("button", {
      name: `Move ${helperSession} tab to new window`,
    });
    const mobileCopy = helperRow.getByRole("button", {
      name: `Copy ${helperSession} tab to new window`,
    });
    for (const action of [mobileMove, mobileCopy]) {
      const box = await action.boundingBox();
      expect(box).not.toBeNull();
      expect(box!.width).toBeGreaterThanOrEqual(44 - CSS_PIXEL_TOLERANCE);
      expect(box!.height).toBeGreaterThanOrEqual(44 - CSS_PIXEL_TOLERANCE);
    }
    expect(await overview.evaluate((element) => element.scrollWidth <= element.clientWidth))
      .toBe(true);
    expect(await helperRow.locator(".workspace-session-actions").evaluate((element) => (
      element.scrollWidth <= element.clientWidth
    ))).toBe(true);
    expect(await page.evaluate(() => document.documentElement.scrollWidth <= window.innerWidth))
      .toBe(true);
    await overview.getByRole("button", { name: "Close session switcher" }).click();
    await expectRoute(
      page,
      `/mux/session/${helperSession}`,
      sourceTabs,
      { kind: "shells", view: "list" },
    );

    await page.setViewportSize({ width: 1920, height: 900 });
    const orientationToggle = page.getByRole("group", { name: "Console bars" })
      .getByRole("button", { name: "Vertical session tabs" });
    await expect(orientationToggle).toHaveAttribute("aria-pressed", "true");
    await orientationToggle.click();
    await expect(navigation).toHaveAttribute("data-orientation", "horizontal");

    const [openedMove] = await Promise.all([
      page.context().waitForEvent("page"),
      page.getByRole("button", {
        name: `Move ${helperSession} tab to new window`,
      }).click(),
    ]);
    movedPage = openedMove;
    await expectRoute(
      movedPage,
      `/mux/session/${helperSession}`,
      [helperSession],
      { kind: "shells", view: "list" },
    );
    expect(await movedPage.evaluate(() => window.opener === null)).toBe(true);
    expect(new URL(movedPage.url()).searchParams.has("tab-group")).toBe(false);
    await expectRoute(
      page,
      `/mux/session/${sessionName}`,
      [sessionName],
      { kind: "shells", view: "list" },
    );
    await expect(navigation.locator(
      `.workspace-tab[data-workspace-session-name="${sessionName}"]`,
    )).toBeVisible();
    await expect(navigation.locator(
      `.workspace-tab[data-workspace-session-name="${helperSession}"]`,
    )).toHaveCount(0);
    expect(workspaceTmuxIdentity(sessionName)).toBe(primaryIdentity);
    expect(workspaceTmuxIdentity(helperSession)).toBe(helperIdentity);
  } finally {
    if (splitPage && !splitPage.isClosed()) await splitPage.close();
    if (copiedPage && !copiedPage.isClosed()) await copiedPage.close();
    if (movedPage && !movedPage.isClosed()) await movedPage.close();
    if (splitWorkspaceId) {
      try {
        await request.delete(`/mux/api/workspaces/${encodeURIComponent(splitWorkspaceId)}`);
      } catch {
        // Cleanup remains scoped to the workspace created by this test.
      }
    }
    try {
      execFileSync("tmux", [...tmux, "kill-session", "-t", `=${helperSession}`], {
        stdio: "ignore",
      });
    } catch {
      // Cleanup stays scoped to the session created on this test's disposable socket.
    }
  }
});

test("sidebar selection arrows move partial group selections and preserve saved membership", async ({ page, request }, testInfo) => {
  const helpers = ["a", "b", "c", "d"].map((suffix) => `${sessionName}-move-${suffix}`);
  for (const name of helpers) {
    execFileSync("tmux", [...tmux, "new-session", "-d", "-s", name, "bash", "--noprofile", "--norc"]);
  }
  const tabs = [sessionName, ...helpers];
  const selected = [helpers[1], helpers[3]];
  const group = { id: "workers", name: "Workers", color: "cyan", collapsed: false, tabs: helpers };
  const created = await request.post("/mux/api/workspaces", {
    data: { name: "Partial group move", tabs, groups: [group], activeSession: sessionName },
  });
  expect(created.ok()).toBe(true);
  const workspaceId = (await created.json()).workspace.id;
  const identities = tabs.map(workspaceTmuxIdentity);
  try {
    await page.setViewportSize({ width: 1440, height: 900 });
    await page.goto(`/mux/session/${sessionName}?workspace=${workspaceId}${tabs.map((name) => `&tab=${name}`).join("")}`);
    await page.getByRole("button", { name: "Vertical session tabs" }).click();
    for (const name of selected) {
      await page.locator(`[data-workspace-session-name="${name}"] [role="tab"]`).click({ modifiers: ["Control"] });
    }
    await expect(page.locator('.workspace-tab[data-tab-move-selected="true"]')).toHaveCount(2);
    const selection = page.getByRole("group", { name: "2 tabs selected for moving" });
    const navigation = page.getByRole("navigation", { name: "Session workspace" });
    const resizeHandle = page.getByRole("separator", { name: "Resize vertical session tabs" });
    for (const width of [288, 176, 72]) {
      await resizeHandle.focus();
      await resizeHandle.press("Home");
      for (let current = 72; current < width; current += 8) await resizeHandle.press("ArrowRight");
      await expect(resizeHandle).toHaveAttribute("aria-valuenow", String(width));
      if (width === 176) await page.getByRole("button", { name: "Light theme", exact: true }).click();
      const geometry = await selection.evaluate((element) => {
        const rect = (node: Element) => {
          const { x, y, width, height, right, bottom } = node.getBoundingClientRect();
          return { x, y, width, height, right, bottom };
        };
        const bounds = rect(element);
        const controls = Array.from(element.children)
          .filter((node) => getComputedStyle(node).display !== "none")
          .map((node) => {
            const bounds = rect(node);
            const icon = node.querySelector("svg");
            return {
              label: node.getAttribute("aria-label") ?? node.textContent,
              ...bounds,
              icon: icon ? rect(icon) : null,
              receivesPointer: !(node instanceof HTMLButtonElement) || node.disabled
                || node.contains(document.elementFromPoint(bounds.x + bounds.width / 2, bounds.y + bounds.height / 2)),
            };
          });
        const context = element.nextElementSibling!;
        return { bounds, controls, context: rect(context) };
      });
      writeFileSync(testInfo.outputPath(`selection-layout-${width}.json`), JSON.stringify(geometry, null, 2));
      await navigation.screenshot({ path: testInfo.outputPath(`selection-layout-${width}.png`) });
      for (const control of geometry.controls) {
        expect(control.x, control.label ?? "selection control").toBeGreaterThanOrEqual(geometry.bounds.x - 1);
        expect(control.right, control.label ?? "selection control").toBeLessThanOrEqual(geometry.bounds.right + 1);
        expect(control.y, control.label ?? "selection control").toBeGreaterThanOrEqual(geometry.bounds.y - 1);
        expect(control.bottom, control.label ?? "selection control").toBeLessThanOrEqual(geometry.bounds.bottom + 1);
        expect(control.receivesPointer, control.label ?? "selection control").toBe(true);
        if (control.icon) {
          expect(control.icon.x).toBeGreaterThanOrEqual(control.x - 1);
          expect(control.icon.right).toBeLessThanOrEqual(control.right + 1);
          expect(control.icon.y).toBeGreaterThanOrEqual(control.y - 1);
          expect(control.icon.bottom).toBeLessThanOrEqual(control.bottom + 1);
        }
      }
      for (const [index, first] of geometry.controls.entries()) {
        for (const second of geometry.controls.slice(index + 1)) {
          const overlapX = Math.min(first.right, second.right) - Math.max(first.x, second.x);
          const overlapY = Math.min(first.bottom, second.bottom) - Math.max(first.y, second.y);
          expect(overlapX > 1 && overlapY > 1, `${first.label} overlaps ${second.label}`).toBe(false);
        }
      }
      expect(geometry.context.y).toBeGreaterThanOrEqual(geometry.bounds.bottom - 1);
      if (width === 176) await page.getByRole("button", { name: "Light theme", exact: true }).click();
    }
    await resizeHandle.press("Enter");
    await page.getByRole("button", { name: "Move selected tabs up" }).click();
    await expect.poll(() => new URL(page.url()).searchParams.getAll("tab"))
      .toEqual([sessionName, ...selected, helpers[0], helpers[2]]);
    await expect.poll(() => new URL(page.url()).searchParams.getAll("tab-group").map((value) => JSON.parse(value)))
      .toEqual([{ ...group, tabs: [...selected, helpers[0], helpers[2]] }]);
    await page.getByRole("button", { name: "Move selected tabs up" }).click();
    await expect.poll(() => new URL(page.url()).searchParams.getAll("tab"))
      .toEqual([...selected, sessionName, helpers[0], helpers[2]]);
    await expect(page.getByRole("group", { name: "2 tabs selected for moving" })).toBeVisible();
    await expect(page.getByRole("button", { name: "Move selected tabs up" })).toBeDisabled();
    await page.screenshot({ path: testInfo.outputPath("workspace-partial-group-selection.png") });
    await page.getByRole("button", { name: "Move selected tabs down" }).click();
    const finalTabs = [sessionName, ...selected, helpers[0], helpers[2]];
    const finalGroups = [{ ...group, tabs: [helpers[0], helpers[2]] }];
    await expect.poll(() => new URL(page.url()).searchParams.getAll("tab"))
      .toEqual(finalTabs);
    await expect.poll(async () => {
      const saved = await request.get(`/mux/api/workspaces/${workspaceId}`);
      const workspace = (await saved.json()).workspace;
      return { tabs: workspace.tabs, groups: workspace.groups };
    }).toEqual({ tabs: finalTabs, groups: finalGroups });
    await page.reload();
    await expectRoute(page, `/mux/session/${sessionName}`, finalTabs, { workspace: workspaceId });
    await expect(page.locator('[data-workspace-tab-group-id="workers"] [role="tab"]')).toHaveCount(2);
    expect(tabs.map(workspaceTmuxIdentity)).toEqual(identities);
  } finally {
    await request.delete(`/mux/api/workspaces/${workspaceId}`);
    for (const name of helpers) execFileSync("tmux", [...tmux, "kill-session", "-t", `=${name}`]);
  }
});

test("recycle bin and workspace recent sessions retain closed and ended sessions", async ({ page, request }) => {
  test.setTimeout(60_000);
  await page.setViewportSize({ width: 1440, height: 900 });
  const archivedName = `history-named-${process.pid}`;
  const unrelatedName = `history-unrelated-${process.pid}`;
  for (const name of [archivedName, unrelatedName]) {
    const response = await request.post("/mux/api/sessions", { data: { name, directory: "/tmp" } });
    expect(response.ok()).toBe(true);
  }
  const createWorkspace = async (name: string, tabs: string[]) => {
    const response = await request.post("/mux/api/workspaces", { data: { name, tabs, activeSession: tabs[0], groups: [] } });
    expect(response.ok()).toBe(true);
    return (await response.json()).workspace.id as string;
  };
  const workspaceId = await createWorkspace("History project", [sessionName, archivedName]);
  const unrelatedWorkspaceId = await createWorkspace("Unrelated project", [unrelatedName]);
  try {
    await page.goto(`/mux/session/${sessionName}?workspace=${workspaceId}&tab=${sessionName}&tab=${archivedName}`);
    await page.getByRole("button", { name: `Close ${archivedName} quick tab`, exact: true }).click();
    await page.getByRole("button", { name: "Recent Sessions", exact: true }).click();
    let history = page.getByRole("dialog", { name: "Recent Sessions" });
    let entry = history.getByRole("article", { name: `History for ${archivedName}`, exact: true });
    await expect(entry).toContainText("Still running");
    await expect(history).not.toContainText(unrelatedName);
    await entry.getByRole("button", { name: "Reopen session" }).click();
    await expect(page).toHaveURL(new RegExp(`/session/${archivedName}`));
    expect(new URL(page.url()).searchParams.getAll("tab").filter((name) => name === archivedName)).toHaveLength(1);
    await page.getByRole("button", { name: `Close ${archivedName} quick tab`, exact: true }).click();
    const inventory = (await (await request.get("/mux/api/sessions")).json()).sessions;
    const source = inventory.find((item: { name: string }) => item.name === archivedName);
    const response = await request.delete(`/mux/api/sessions/${archivedName}`, { data: {
      sessionId: source.id, sessionCreated: source.created, serverStarted: source.serverStarted, serverPid: source.serverPid,
    } });
    expect(response.status()).toBe(204);
    await page.reload();
    await page.getByRole("button", { name: "Recent Sessions", exact: true }).click();
    history = page.getByRole("dialog", { name: "Recent Sessions" });
    entry = history.getByRole("article", { name: `History for ${archivedName}`, exact: true });
    await expect(entry).toContainText("Ended");
    await expect(entry).toContainText("History project");
    await expect(entry).toContainText("/tmp");
    await page.screenshot({ path: "artifacts/workspace-session-history.png" });
    await entry.getByRole("button", { name: "Recreate shell" }).click();
    const confirm = history.getByRole("alertdialog", { name: "Recreate shell confirmation" });
    await expect(confirm).toContainText("No coding agent will be resumed");
    await confirm.getByRole("button", { name: "Create fresh shell" }).click();
    await expect(page).toHaveURL(new RegExp(`/session/${archivedName}`));
    const after = (await (await request.get("/mux/api/sessions")).json()).sessions;
    expect(after.find((item: { name: string }) => item.name === archivedName).id).not.toBe(source.id);
    expect(new URL(page.url()).searchParams.getAll("tab").filter((name) => name === archivedName)).toHaveLength(1);
    await page.goto("/mux/");
    await page.getByRole("button", { name: "Recycle Bin", exact: true }).click();
    const bin = page.getByRole("dialog", { name: "Recycle Bin" });
    await bin.getByLabel("Search session history").fill(archivedName);
    await bin.getByRole("button", { name: "Search", exact: true }).click();
    await expect(bin.getByRole("article", { name: `History for ${archivedName}`, exact: true }).first()).toContainText("Ended");
  } finally {
    await request.delete(`/mux/api/workspaces/${workspaceId}`);
    await request.delete(`/mux/api/workspaces/${unrelatedWorkspaceId}`);
  }
});

test("floating utility terminal is independent, resizable, pinned and reused", async ({ page, request, context }) => {
  await page.setViewportSize({ width: 1440, height: 900 });
  const created = await request.post("/mux/api/workspaces", {
    data: { name: "Utility terminal check", tabs: [sessionName], groups: [], activeSession: sessionName },
  });
  expect(created.ok()).toBe(true);
  const workspaceId = (await created.json()).workspace.id;
  const route = `/mux/session/${sessionName}?workspace=${workspaceId}&tab=${sessionName}`;
  const originalIdentity = workspaceTmuxIdentity(sessionName);
  const sourceText = execFileSync("tmux", [...tmux, "capture-pane", "-p", "-t", paneId], { encoding: "utf8" }).trim();
  try {
    await page.goto(route);
    await page.getByRole("button", { name: "Show utility terminal", exact: true }).click();
    const panel = page.getByRole("dialog", { name: "Utility terminal" });
    await expect(panel.getByRole("status")).toHaveText("live");
    await panel.locator(".xterm-helper-textarea").pressSequentially("printf 'UTILITY_TERMINAL_OK\\n'");
    await panel.locator(".xterm-helper-textarea").press("Enter");
    await expect(panel.locator(".xterm-screen")).toContainText("UTILITY_TERMINAL_OK");
    const name = (await panel.locator("footer > span").textContent())!;
    expect(name).toMatch(/^muxdeck-terminal-/);
    expect(workspaceTmuxIdentity(sessionName)).toBe(originalIdentity);
    expect(execFileSync("tmux", [...tmux, "capture-pane", "-p", "-t", paneId], { encoding: "utf8" }).trim()).toBe(sourceText);
    await panel.getByRole("button", { name: "Pin utility terminal" }).click();
    const initial = (await panel.boundingBox())!;
    await page.mouse.move(initial.x + 2, initial.y + initial.height / 2);
    await page.mouse.down();
    await page.mouse.move(initial.x + 122, initial.y + initial.height / 2, { steps: 6 });
    await page.mouse.up();
    await expect.poll(async () => Math.round((await panel.boundingBox())!.width)).toBe(Math.round(initial.width - 120));
    const strip = panel.getByLabel("Move utility terminal");
    await strip.focus();
    await strip.press("ArrowDown");
    const moved = (await panel.boundingBox())!;
    await page.reload();
    await expect(panel.getByRole("status")).toHaveText("live");
    await expect(panel).toHaveAttribute("data-pinned", "true");
    expect((await panel.boundingBox())!.width).toBeCloseTo(moved.width);
    expect((await panel.boundingBox())!.y).toBeCloseTo(moved.y);
    await page.keyboard.press("Control+Shift+J");
    await expect(panel).toHaveCount(0);
    await page.keyboard.press("Control+Shift+F");
    await page.getByRole("button", { name: "Show utility terminal", exact: true }).click();
    await expect(panel.getByRole("status")).toHaveText("live");
    await expect(panel.locator("footer > span")).toHaveText(name);
    const second = await context.newPage();
    await second.setViewportSize({ width: 1440, height: 900 });
    await second.goto(route);
    const secondPanel = second.getByRole("dialog", { name: "Utility terminal" });
    await expect(secondPanel.getByRole("status")).toHaveText("live");
    await expect(secondPanel.locator("footer > span")).toHaveText(name);
    await second.close();
    await page.screenshot({ path: "artifacts/floating-utility-terminal.png" });
    await panel.getByRole("button", { name: "End shell" }).click();
    await page.getByRole("alertdialog").getByRole("button", { name: "Terminate session", exact: true }).click();
    await expect(panel.getByRole("button", { name: "Start shell" })).toBeVisible();
    expect(workspaceTmuxIdentity(sessionName)).toBe(originalIdentity);
  } finally {
    await request.delete(`/mux/api/workspaces/${workspaceId}`);
  }
});

test("session terminals are isolated, restored per tab, and cleaned up with their parent", async ({ page, request }) => {
  await page.setViewportSize({ width: 1440, height: 900 });
  const parent = `scoped-parent-${Date.now()}`;
  execFileSync("tmux", [...tmux, "new-session", "-d", "-s", parent]);
  const response = await request.post("/mux/api/workspaces", {
    data: { name: "Scoped shells", tabs: [parent, sessionName], groups: [], activeSession: parent },
  });
  expect(response.ok()).toBe(true);
  const workspaceId = (await response.json()).workspace.id;
  const route = (name: string) => `/mux/session/${name}?workspace=${workspaceId}&tab=${parent}&tab=${sessionName}`;
  try {
    await page.goto(route(parent));
    await page.getByRole("button", { name: "Show session terminal", exact: true }).click();
    const panel = page.getByRole("dialog", { name: "Session terminal", exact: true });
    await expect(panel.getByRole("status")).toHaveText("live");
    const shell = (await panel.locator("footer > span").textContent())!;
    await expect(panel.getByRole("button", { name: "Pin utility terminal" })).toHaveCount(0);
    await panel.getByRole("button", { name: "Hide utility terminal" }).click();
    await page.getByRole("button", { name: "Show utility terminal", exact: true }).click();
    const workspacePanel = page.getByRole("dialog", { name: "Utility terminal", exact: true });
    await expect(workspacePanel.getByRole("status")).toHaveText("live");
    const workspaceShell = (await workspacePanel.locator("footer > span").textContent())!;
    expect(workspaceShell).not.toBe(shell);
    await workspacePanel.getByRole("button", { name: "Pin utility terminal" }).click();
    await workspacePanel.getByLabel("Move utility terminal").focus();
    for (let index = 0; index < 22; index++) await page.keyboard.press("ArrowDown");
    await page.getByRole("button", { name: "Show session terminal", exact: true }).click();
    await expect(panel.locator("footer > span")).toHaveText(shell);
    await page.getByRole("tab", { name: new RegExp(`^${sessionName},`) }).focus();
    await page.keyboard.press("Enter");
    await expect(workspacePanel.getByRole("status")).toHaveText("live");
    await expect(workspacePanel.locator("footer > span")).toHaveText(workspaceShell);
    await expect(panel).toHaveCount(0);
    await page.getByRole("tab", { name: new RegExp(`^${parent},`) }).focus();
    await page.keyboard.press("Enter");
    await expect(panel.getByRole("status")).toHaveText("live");
    await expect(panel.locator("footer > span")).toHaveText(shell);
    await page.screenshot({ path: "artifacts/scoped-utility-terminals.png" });
    execFileSync("tmux", [...tmux, "kill-session", "-t", `=${parent}`]);
    await expect.poll(() => execFileSync("tmux", [...tmux, "list-sessions", "-F", "#{session_name}"], { encoding: "utf8" }), { timeout: 10000 }).not.toContain(shell);
    expect(workspaceTmuxIdentity(workspaceShell)).toContain(workspaceShell);
  } finally {
    await request.delete(`/mux/api/workspaces/${workspaceId}`);
  }
});

test("temporary workspace terminals transfer on save and release when leaving", async ({ page, request }) => {
  await page.setViewportSize({ width: 1440, height: 900 });
  const route = `/mux/session/${sessionName}?tab=${sessionName}`;
  await page.goto(route);
  await page.getByRole("button", { name: "Show utility terminal", exact: true }).click();
  const panel = page.getByRole("dialog", { name: "Utility terminal", exact: true });
  await expect(panel.getByRole("status")).toHaveText("live");
  const original = (await panel.locator("footer > span").textContent())!;
  await panel.getByRole("button", { name: "Hide utility terminal" }).click();
  await page.getByRole("button", { name: "New session", exact: true }).click();
  await page.getByRole("button", { name: "Close New session tab" }).click();
  await page.getByRole("button", { name: "Show utility terminal", exact: true }).click();
  await expect(panel.getByRole("status")).toHaveText("live");
  await expect(panel.locator("footer > span")).toHaveText(original);
  await panel.getByRole("button", { name: "Hide utility terminal" }).click();
  await page.getByRole("button", { name: "Save workspace", exact: true }).click();
  const dialog = page.getByRole("dialog", { name: "Save this workspace" });
  await dialog.getByRole("textbox", { name: "Workspace name" }).fill("Transferred utility shell");
  const transfer = page.waitForResponse((response) => response.url().endsWith("/api/utility-terminal/release"));
  await dialog.getByRole("button", { name: "Save workspace" }).click();
  expect((await transfer).ok()).toBe(true);
  await expect.poll(() => new URL(page.url()).searchParams.get("workspace")).toBeTruthy();
  const workspaceId = new URL(page.url()).searchParams.get("workspace")!;
  try {
    await page.getByRole("button", { name: "Show utility terminal", exact: true }).click();
    await expect(panel.getByRole("status")).toHaveText("live");
    await expect(panel.locator("footer > span")).toHaveText(original);
    await page.goto(route);
    await page.getByRole("button", { name: "Show utility terminal", exact: true }).click();
    await expect(panel.getByRole("status")).toHaveText("live");
    const temporary = (await panel.locator("footer > span").textContent())!;
    expect(temporary).not.toBe(original);
    await page.goto("/mux/");
    await expect.poll(() => execFileSync("tmux", [...tmux, "list-sessions", "-F", "#{session_name}"], { encoding: "utf8" })).not.toContain(temporary);
    expect(workspaceTmuxIdentity(original)).toContain(original);
  } finally {
    await request.delete(`/mux/api/workspaces/${workspaceId}`);
  }
});

test("sidebar separators can be dragged and crossed without reordering tabs", async ({ page, request }, testInfo) => {
  await page.setViewportSize({ width: 1440, height: 900 });
  const helpers = [`${sessionName}-cross-b`, `${sessionName}-cross-c`];
  for (const name of helpers) execFileSync("tmux", [...tmux, "new-session", "-d", "-s", name, "bash", "--noprofile", "--norc"]);
  const tabs = [sessionName, ...helpers];
  const response = await request.post("/mux/api/workspaces", {
    data: { name: "Separator crossing", tabs, groups: [], activeSession: sessionName, separators: [sessionName] },
  });
  expect(response.ok()).toBe(true);
  const id = (await response.json()).workspace.id;
  const snapshot = () => request.get(`/mux/api/workspaces/${id}`).then((r) => r.json()).then((body) => body.workspace);
  try {
    await page.goto(`/mux/session/${sessionName}?workspace=${id}${tabs.map((name) => `&tab=${name}`).join("")}`);
    await page.getByRole("button", { name: "Vertical session tabs" }).click();
    await page.getByRole("button", { name: `Move ${helpers[0]} tab up` }).click();
    await expect.poll(async () => (await snapshot()).separators).toEqual([helpers[0]]);
    expect((await snapshot()).tabs).toEqual(tabs);
    await page.reload();
    const divider = page.locator(`[data-separator-after="${helpers[0]}"]`);
    await expect(divider).toBeVisible();
    const tab = page.getByRole("tab", { name: new RegExp(`^${helpers[0]},`) });
    await tab.dragTo(divider);
    await expect.poll(async () => (await snapshot()).separatorsBefore).toEqual([helpers[0]]);
    expect((await snapshot()).tabs).toEqual(tabs);
    for (const name of helpers) await page.getByRole("tab", { name: new RegExp(`^${name},`) }).click({ modifiers: ["Control"] });
    await page.getByRole("button", { name: "Move selected tabs up" }).click();
    await expect.poll(async () => (await snapshot()).separators).toEqual([helpers[1]]);
    expect((await snapshot()).separatorsBefore).toEqual([]);
    expect((await snapshot()).tabs).toEqual(tabs);
    await page.reload();
    await expect(page.locator(`[data-separator-after="${helpers[1]}"]`)).toBeVisible();
    const dragEvents = ["keydown", "dragstart", "dragover", "drop"];
    let terminalInputFrameCount = await trackTerminalInputFrames(page, dragEvents);
    const originalUrl = page.url();
    const firstRow = page.locator(`.workspace-tab[data-workspace-session-name="${sessionName}"]`);
    const line = page.locator(`[data-separator-after="${helpers[1]}"] [role=separator]`);
    await expect(line).toHaveCSS("cursor", "grab");
    await line.hover();
    await page.mouse.down();
    const firstBounds = (await firstRow.boundingBox())!;
    await page.mouse.move(firstBounds.x + 40, firstBounds.y + 3, { steps: 5 });
    await page.mouse.move(firstBounds.x + 41, firstBounds.y + 3);
    await expect(firstRow).toHaveAttribute("data-separator-drop-edge", "before");
    await page.keyboard.press("Escape");
    await page.mouse.up();
    await expect(firstRow).not.toHaveAttribute("data-separator-drop-edge");
    expect((await snapshot()).separators).toEqual([helpers[1]]);
    await line.dragTo(firstRow, { targetPosition: { x: 40, y: 3 } });
    await expect.poll(async () => (await snapshot()).separatorsBefore).toEqual([sessionName]);
    expect((await snapshot()).separators).toEqual([]);
    expect((await snapshot()).tabs).toEqual(tabs);
    expect(page.url()).toBe(originalUrl);
    expect(await terminalInputFrameCount()).toBe(0);
    await page.reload();
    terminalInputFrameCount = await trackTerminalInputFrames(page, dragEvents);
    const movedLine = page.locator(`[data-separator-before="${sessionName}"] [role=separator]`);
    await expect(movedLine).toBeVisible();
    await page.screenshot({ path: testInfo.outputPath("separator-drag-dark.png") });
    await page.getByRole("button", { name: "Light theme", exact: true }).click();
    const secondRow = page.locator(`.workspace-tab[data-workspace-session-name="${helpers[0]}"]`);
    const secondBounds = (await secondRow.boundingBox())!;
    await movedLine.dragTo(secondRow, { targetPosition: { x: 40, y: secondBounds.height - 3 } });
    await expect.poll(async () => (await snapshot()).separators).toEqual([helpers[0]]);
    expect((await snapshot()).separatorsBefore).toEqual([]);
    expect((await snapshot()).tabs).toEqual(tabs);
    expect(page.url()).toBe(originalUrl);
    expect(await terminalInputFrameCount()).toBe(0);
    await page.screenshot({ path: testInfo.outputPath("separator-drag-light.png") });
  } finally {
    await request.delete(`/mux/api/workspaces/${id}`);
    for (const name of helpers) execFileSync("tmux", [...tmux, "kill-session", "-t", `=${name}`]);
  }
});

test("sidebar separators save with a temporary workspace and can be removed after reload", async ({ page }) => {
  await page.setViewportSize({ width: 1440, height: 900 });
  await page.goto(`/mux/session/${sessionName}?tab=${sessionName}`);
  await page.getByRole("button", { name: "Vertical session tabs" }).click();
  await page.getByRole("button", { name: "Append separator after current session" }).click();
  await page.getByRole("button", { name: "Insert separator before current session" }).click();
  const line = page.locator("[data-separator-after] [role=separator]");
  const beforeLine = page.locator("[data-separator-before] [role=separator]");
  await expect(beforeLine).toBeVisible();
  await expect(line).toBeVisible();
  await expect(line).toHaveCSS("height", "18px");
  expect(await line.evaluate((element) => getComputedStyle(element, "::before").height)).toBe("2px");
  await page.getByRole("button", { name: "Save workspace", exact: true }).click();
  const dialog = page.getByRole("dialog", { name: "Save this workspace" });
  await dialog.getByRole("textbox", { name: "Workspace name" }).fill("Separator check");
  await dialog.getByRole("button", { name: "Save workspace" }).click();
  await expect.poll(() => new URL(page.url()).searchParams.get("workspace")).toBeTruthy();
  const workspaceId = new URL(page.url()).searchParams.get("workspace")!;
  try {
    await page.reload();
    await expect(line).toBeVisible();
    await expect(page.getByRole("button", { name: "Append separator after current session" })).toBeDisabled();
    await expect(beforeLine).toBeVisible();
    await expect(page.getByRole("button", { name: "Insert separator before current session" })).toBeDisabled();
    await page.screenshot({ path: "artifacts/workspace-sidebar-separator.png" });
    const response = await page.request.get(`/mux/api/workspaces/${workspaceId}`);
    const saved = (await response.json()).workspace;
    expect(saved.separators).toEqual([sessionName]);
    expect(saved.separatorsBefore).toEqual([sessionName]);
    expect(saved.groups).toEqual([]);
    await page.getByRole("button", { name: /Remove separator after/ }).click();
    await expect(line).toHaveCount(0);
    await page.reload();
    await expect(page.getByRole("button", { name: "Append separator after current session" })).toBeEnabled();
    await expect(line).toHaveCount(0);
    await expect(beforeLine).toBeVisible();
    await page.getByRole("button", { name: /Remove separator before/ }).click();
    await expect(beforeLine).toHaveCount(0);
  } finally {
    await page.request.delete(`/mux/api/workspaces/${workspaceId}`);
  }
});

test("selected tabs create a group and join a collapsed group when dragged onto its name", async ({ page, request }, testInfo) => {
  const helpers = ["a", "b", "c", "d", "e"].map((suffix) => `${sessionName}-group-selection-${suffix}`);
  for (const name of helpers) {
    execFileSync("tmux", [...tmux, "new-session", "-d", "-s", name, "bash", "--noprofile", "--norc"]);
  }
  const tabs = [sessionName, ...helpers];
  const selected = [helpers[0], helpers[2]];
  const original = { id: "original", name: "Original", color: "green", collapsed: false, tabs: helpers.slice(0, 3) };
  const target = { id: "target", name: "Target", color: "cyan", collapsed: true, tabs: helpers.slice(3) };
  const created = await request.post("/mux/api/workspaces", {
    data: { name: "Selection grouping", tabs, groups: [original, target], activeSession: sessionName },
  });
  expect(created.ok()).toBe(true);
  const workspaceId = (await created.json()).workspace.id;
  const identities = tabs.map(workspaceTmuxIdentity);
  try {
    await page.setViewportSize({ width: 1440, height: 900 });
    await page.goto(`/mux/session/${sessionName}?workspace=${workspaceId}${tabs.map((name) => `&tab=${name}`).join("")}`);
    await page.getByRole("button", { name: "Vertical session tabs" }).click();
    for (const name of selected) {
      await page.locator(`[data-workspace-session-name="${name}"] [role="tab"]`).click({ modifiers: ["Control"] });
    }
    await page.getByRole("button", { name: "Create tab group" }).click();
    const dialog = page.getByRole("dialog", { name: "Create a group" });
    await expect(dialog.getByRole("checkbox", { checked: true })).toHaveCount(2);
    for (const name of selected) await expect(dialog.getByRole("checkbox", { name: new RegExp(name) })).toBeChecked();
    await expect(dialog.getByRole("checkbox", { name: new RegExp(helpers[1]) })).not.toBeChecked();
    await dialog.getByRole("textbox", { name: "Group name" }).fill("Selected work");
    await dialog.getByRole("radio", { name: "purple" }).check();
    await dialog.getByRole("button", { name: "Create group" }).click();
    const selectedGroup = page.locator("[data-workspace-tab-group-id]").filter({
      has: page.getByRole("button", { name: "Collapse Selected work tab group" }),
    });
    await expect(selectedGroup.getByRole("tab")).toHaveCount(2);
    await expect(page.locator('[data-workspace-tab-group-id="original"] [role="tab"]')).toHaveCount(1);
    await expect.poll(async () => {
      const response = await request.get(`/mux/api/workspaces/${workspaceId}`);
      return (await response.json()).workspace.groups.map((group: { name: string; tabs: string[] }) => ({ name: group.name, tabs: group.tabs }));
    }).toEqual([
      { name: "Selected work", tabs: selected },
      { name: "Original", tabs: [helpers[1]] },
      { name: "Target", tabs: helpers.slice(3) },
    ]);

    const header = page.getByRole("button", { name: "Expand Target tab group" });
    const targetGroup = page.locator('[data-workspace-tab-group-id="target"]');
    const terminalFrames = await trackTerminalInputFrames(page, ["dragstart", "dragover", "drop"]);
    const source = page.locator(`[data-workspace-session-name="${selected[0]}"] [role="tab"]`);
    const sourceBounds = (await source.boundingBox())!;
    const targetBounds = (await header.boundingBox())!;
    await page.mouse.move(sourceBounds.x + sourceBounds.width / 2, sourceBounds.y + sourceBounds.height / 2);
    await page.mouse.down();
    await page.mouse.move(sourceBounds.x + sourceBounds.width / 2 + 8, sourceBounds.y + sourceBounds.height / 2, { steps: 3 });
    await page.mouse.move(targetBounds.x + targetBounds.width / 2, targetBounds.y + targetBounds.height / 2, { steps: 12 });
    await page.mouse.move(targetBounds.x + targetBounds.width / 2 + 1, targetBounds.y + targetBounds.height / 2);
    await expect(targetGroup).toHaveAttribute("data-tab-drop-into", "true");
    await expect(targetGroup).not.toHaveAttribute("data-tab-drop-edge");
    await expect(header.locator("..")).toHaveCSS("outline-width", "2px");
    await page.getByRole("navigation", { name: "Session workspace" })
      .screenshot({ path: testInfo.outputPath("group-membership-drop.png") });
    await page.mouse.up();
    const finalTabs = [sessionName, helpers[1], ...selected, ...helpers.slice(3)];
    const finalGroups = [{ ...original, tabs: [helpers[1]] }, { ...target, tabs: [...selected, ...target.tabs] }];
    await expect.poll(async () => {
      const response = await request.get(`/mux/api/workspaces/${workspaceId}`);
      const workspace = (await response.json()).workspace;
      return { tabs: workspace.tabs, groups: workspace.groups };
    }).toEqual({ tabs: finalTabs, groups: finalGroups });
    await expect(header).toHaveAttribute("aria-expanded", "false");
    await expect(selectedGroup).toHaveCount(0);
    expect(await terminalFrames()).toBe(0);
    await page.reload({ waitUntil: "domcontentloaded" });
    await expectRoute(page, `/mux/session/${sessionName}`, finalTabs, { workspace: workspaceId });
    await expect(header).toHaveAttribute("aria-expanded", "false");
    await header.click();
    await expect(targetGroup.getByRole("tab")).toHaveCount(4);
    expect(tabs.map(workspaceTmuxIdentity)).toEqual(identities);
  } finally {
    await page.mouse.up();
    await request.delete(`/mux/api/workspaces/${workspaceId}`);
    for (const name of helpers) execFileSync("tmux", [...tmux, "kill-session", "-t", `=${name}`]);
  }
});

test("workspace tab groups persist in the sidebar and remain manageable on mobile", async ({ page }) => {
  test.setTimeout(60_000);
  await page.context().grantPermissions(["clipboard-read", "clipboard-write"]);
  const firstGroupedSession = `${sessionName}-group-one`;
  const secondGroupedSession = `${sessionName}-group-two`;
  const initialTabs = [sessionName, firstGroupedSession, secondGroupedSession];

  for (const helperSession of [firstGroupedSession, secondGroupedSession]) {
    execFileSync("tmux", [
      ...tmux,
      "new-session",
      "-d",
      "-s",
      helperSession,
      "bash",
      "--noprofile",
      "--norc",
    ]);
  }

  try {
    await page.setViewportSize({ width: 1440, height: 900 });
    await page.goto(
      `/mux/session/${firstGroupedSession}?kind=shells`
      + initialTabs.map((tab) => `&tab=${encodeURIComponent(tab)}`).join(""),
    );
    await expect(page.locator(".connection-badge")).toContainText("Live", {
      timeout: 10_000,
    });

    await page.getByRole("group", { name: "Console bars" })
      .getByRole("button", { name: "Vertical session tabs" }).click();
    await page.getByRole("button", { name: "Create tab group" }).click();
    const createDialog = page.getByRole("dialog", { name: "Create a group" });
    await createDialog.getByRole("textbox", { name: "Group name" }).fill("Review lane");
    await createDialog.getByRole("radio", { name: "orange" }).check();
    await expect(createDialog.locator('[data-tab-group-color="orange"] > span[aria-hidden="true"]'))
      .toHaveCSS("background-color", "rgb(242, 166, 90)");
    await expect(createDialog.locator(".workspace-group-dialog-mark"))
      .toHaveCSS("background-color", "rgb(242, 166, 90)");
    await createDialog.getByRole("checkbox", {
      name: new RegExp(secondGroupedSession),
    }).check();
    await createDialog.getByRole("button", { name: "Create group" }).click();

    const groupBlock = page.locator("[data-workspace-tab-group-id]").filter({
      has: page.getByRole("button", { name: "Collapse Review lane tab group" }),
    });
    await expect(groupBlock).toHaveAttribute("data-tab-group-color", "orange");
    await expect(groupBlock.locator(".workspace-tab-group-color"))
      .toHaveCSS("background-color", "rgb(242, 166, 90)");
    await expect(groupBlock.getByRole("tab")).toHaveCount(2);
    const copyReviewName = groupBlock.getByRole("button", { name: "Copy Review lane group name" });
    await copyReviewName.click();
    await expect.poll(() => page.evaluate(() => navigator.clipboard.readText())).toBe("Review lane");
    await expect(copyReviewName).toHaveAttribute("title", "Group name copied");
    await expect.poll(async () => page.evaluate(() => {
      const url = new URL(window.location.href);
      return {
        tabs: url.searchParams.getAll("tab"),
        groups: url.searchParams.getAll("tab-group").map((value) => JSON.parse(value)),
      };
    })).toEqual({
      tabs: initialTabs,
      groups: [{
        id: expect.any(String),
        name: "Review lane",
        color: "orange",
        collapsed: false,
        tabs: [firstGroupedSession, secondGroupedSession],
      }],
    });

    await page.screenshot({ path: "artifacts/workspace-tab-groups-dark.png" });
    await page.getByRole("button", { name: "Light theme", exact: true }).click();
    await expect(page.locator("html")).toHaveAttribute("data-theme", "light");
    await expect(groupBlock.locator(".workspace-tab-group-color"))
      .toHaveCSS("background-color", "rgb(242, 166, 90)");

    // The active session is grouped: creating another group should choose the
    // ungrouped tab, preserving the original group and its members.
    const firstGroupId = await groupBlock.getAttribute("data-workspace-tab-group-id");
    await page.getByRole("button", { name: "Create tab group" }).click();
    await createDialog.getByRole("textbox", { name: "Group name" }).fill("Support lane");
    await expect(createDialog.getByRole("checkbox", {
      name: new RegExp(firstGroupedSession),
    })).not.toBeChecked();
    await expect(createDialog.getByRole("checkbox", {
      name: new RegExp(secondGroupedSession),
    })).not.toBeChecked();
    await createDialog.getByRole("button", { name: "Create group" }).click();
    await expect(groupBlock.getByRole("tab")).toHaveCount(2);
    await expect.poll(async () => page.evaluate(() => (
      new URL(window.location.href).searchParams.getAll("tab-group")
        .map((value) => JSON.parse(value))
    ))).toEqual([
      {
        id: expect.any(String),
        name: "Support lane",
        color: "blue",
        collapsed: false,
        tabs: [sessionName],
      },
      {
        id: firstGroupId,
        name: "Review lane",
        color: "orange",
        collapsed: false,
        tabs: [firstGroupedSession, secondGroupedSession],
      },
    ]);

    await page.getByRole("button", { name: "Search open tabs" }).click();
    const searchDialog = page.getByRole("dialog", { name: "Jump to tab" });
    await searchDialog.getByRole("combobox").fill("Review lane");
    await expect(searchDialog.getByRole("option")).toHaveCount(2);
    await searchDialog.getByRole("combobox").press("Escape");

    await page.getByRole("button", { name: "Collapse Review lane tab group" }).click();
    await expect(page.getByRole("tab", {
      name: new RegExp(`^${firstGroupedSession}, Review lane group`),
    })).toBeHidden();
    await expect(page.getByRole("tab", {
      name: new RegExp(`^${secondGroupedSession}, Review lane group`),
    })).toBeHidden();
    await page.getByRole("button", { name: "Expand Review lane tab group" }).click();

    await page.getByRole("button", { name: "Move Review lane group up" }).click();
    await expect.poll(async () => page.evaluate(() => (
      new URL(window.location.href).searchParams.getAll("tab")
    ))).toEqual([firstGroupedSession, secondGroupedSession, sessionName]);

    await page.setViewportSize({ width: 390, height: 664 });
    await page.getByRole("navigation", { name: "Mobile console focus" })
      .getByRole("button", { name: "Overview" })
      .click();
    const overview = page.getByRole("dialog", { name: "Switch sessions" });
    await overview.getByRole("button", { name: "New group", exact: true }).click();
    await createDialog.getByRole("textbox", { name: "Group name" }).fill("Third lane");
    await expect(createDialog.getByRole("checkbox", { checked: true })).toHaveCount(0);
    await expect(createDialog.getByRole("button", { name: "Create group" })).toBeDisabled();
    await createDialog.getByRole("button", { name: "Close tab group editor" }).click();
    await overview.getByRole("button", { name: "Edit Review lane tab group" }).click();

    const editDialog = page.getByRole("dialog", { name: "Edit Review lane" });
    await editDialog.getByRole("textbox", { name: "Group name" }).fill("Release lane");
    await editDialog.getByRole("radio", { name: "cyan" }).check();
    await expect(editDialog.locator(".workspace-group-dialog-mark"))
      .toHaveCSS("background-color", "rgb(104, 223, 208)");
    await editDialog.getByRole("button", { name: "Save group" }).click();
    await expect(page.getByRole("dialog", { name: "Switch sessions" })).toBeVisible();
    await expect(page.getByRole("button", { name: "Edit Release lane tab group" }))
      .toBeVisible();
    await expect(overview.getByRole("button", { name: "Edit Release lane tab group" })
      .locator('span[aria-hidden="true"]'))
      .toHaveCSS("background-color", "rgb(104, 223, 208)");
    await overview.getByRole("button", { name: "Copy Release lane group name" }).click();
    await expect.poll(() => page.evaluate(() => navigator.clipboard.readText())).toBe("Release lane");
    await page.screenshot({ path: "artifacts/workspace-tab-groups-mobile.png" });

    await page.getByRole("button", { name: "Close session switcher" }).click();
    await page.setViewportSize({ width: 1440, height: 900 });
    await page.reload({ waitUntil: "domcontentloaded" });
    await expect(page.getByRole("button", { name: "Collapse Release lane tab group" }))
      .toBeVisible();
    await expect(page.getByRole("button", { name: "Collapse Support lane tab group" }))
      .toBeVisible();
    await expect.poll(async () => page.evaluate(() => {
      const value = new URL(window.location.href).searchParams.get("tab-group");
      return value ? JSON.parse(value).name : null;
    })).toBe("Release lane");
    const restoredGroupDot = page.locator(
      `[data-workspace-tab-group-id="${firstGroupId}"] .workspace-tab-group-color`,
    );
    await expect(restoredGroupDot).toHaveCSS("background-color", "rgb(104, 223, 208)");
    await page.screenshot({ path: "artifacts/workspace-tab-groups-desktop.png" });
    const orientationToggle = page.getByRole("group", { name: "Console bars" })
      .getByRole("button", { name: "Vertical session tabs" });
    await expect(orientationToggle).toHaveAttribute("aria-pressed", "true");
    await orientationToggle.click();
    await expect(orientationToggle).toHaveAttribute("aria-pressed", "false");
    await expect(restoredGroupDot).toHaveCSS("background-color", "rgb(104, 223, 208)");

    await page.getByRole("button", { name: "All sessions" }).click();
    await expect(page.locator("main.dashboard-shell")).toBeVisible();
    await expect(page.getByText("Release lane", { exact: true })).toHaveCount(0);
    await page.keyboard.press("Control+Shift+;");
    await expect(page.getByRole("dialog", { name: "Jump to tab" })).toHaveCount(0);
    await expect.poll(async () => page.evaluate(() => {
      const value = new URL(window.location.href).searchParams.get("tab-group");
      return value ? JSON.parse(value).name : null;
    })).toBe("Release lane");
  } finally {
    for (const helperSession of [firstGroupedSession, secondGroupedSession]) {
      try {
        execFileSync("tmux", [...tmux, "kill-session", "-t", `=${helperSession}`], {
          stdio: "ignore",
        });
      } catch {
        // Cleanup stays scoped to sessions created on this test's disposable socket.
      }
    }
  }
});

test("mobile workspace quick-switches one live terminal and keeps a page-local visit trail", async ({ page }) => {
  test.setTimeout(60_000);
  execFileSync("tmux", [
    ...tmux,
    "new-session",
    "-d",
    "-s",
    alternateSessionName,
    "bash",
    "--noprofile",
    "--norc",
  ]);

  const primaryTabName = new RegExp(`^${sessionName},`);
  const alternateTabName = new RegExp(`^${alternateSessionName},`);
  const fittedTerminalHeight = async () => {
    const terminalBox = (await page.locator(".terminal-stage").boundingBox())!;
    const terminalViewBox = (await page.locator(".terminal-view").boundingBox())!;
    const terminalControlsBox = (await page.locator(".terminal-view-controls").boundingBox())!;
    expect(terminalBox.height).toBeGreaterThanOrEqual(64);
    expect(terminalBox.height).toBeCloseTo(
      terminalViewBox.height - terminalControlsBox.height, 0,
    );
    expect(terminalBox.y + terminalBox.height).toBeLessThanOrEqual(terminalControlsBox.y + 1);
    return terminalBox.height;
  };

  try {
    await page.addInitScript(() => {
      const sockets: WebSocket[] = [];
      Object.defineProperty(window, "__muxdeckTestSockets", {
        value: sockets,
        configurable: true,
      });
      window.WebSocket = new Proxy(window.WebSocket, {
        construct(target, args) {
          const socket = Reflect.construct(target, args) as WebSocket;
          sockets.push(socket);
          return socket;
        },
      });
    });
    const activeTerminalSockets = () => page.evaluate(() => {
      const sockets = (window as Window & { __muxdeckTestSockets: WebSocket[] })
        .__muxdeckTestSockets;
      return sockets
        .filter((socket) => socket.url.includes("/ws/terminal") && socket.readyState === WebSocket.OPEN)
        .map((socket) => socket.url);
    });

    await page.setViewportSize({ width: 390, height: 664 });
    const dashboardUrl = "/mux/?kind=shells&view=list";
    const dashboardQuery = { kind: "shells", view: "list" };
    await page.goto(dashboardUrl);
    await expect(page.getByRole("button", { name: `Open ${sessionName}`, exact: true })).toBeVisible();
    await expect(page.getByRole("button", { name: `Open ${alternateSessionName}`, exact: true })).toBeVisible();

    await page.getByRole("button", { name: `Open ${sessionName}`, exact: true }).click();
    await expect(page.locator(".connection-badge")).toContainText("Live", { timeout: 10_000 });
    await expect(page.getByRole("tab", { name: primaryTabName, includeHidden: true })).toHaveAttribute(
      "aria-selected",
      "true",
    );
    await expectRoute(
      page,
      `/mux/session/${sessionName}`,
      [sessionName],
      dashboardQuery,
    );

    const mobileFocus = page.getByRole("navigation", { name: "Mobile console focus" });
    const overviewMode = mobileFocus.getByRole("button", { name: "Overview" });
    const terminalMode = mobileFocus.getByRole("button", { name: "Terminal" });
    const inputMode = mobileFocus.getByRole("button", { name: "Input" });
    const consoleShell = page.locator(".console-shell");
    const consoleBars = page.getByRole("group", { name: "Console bars" });
    const sessionTabs = page.locator("#muxdeck-session-tabs");
    const stagedInputRegion = page.locator("#muxdeck-staged-input");
    const terminalShortcuts = page.locator("#muxdeck-terminal-shortcuts");

    await expect(mobileFocus).toBeVisible();
    await expect(consoleBars).toBeHidden();
    await expect(consoleShell).toHaveAttribute("data-mobile-focus", "terminal");
    await expect(terminalMode).toHaveAttribute("aria-pressed", "true");
    await expect(overviewMode).toHaveAttribute("aria-pressed", "false");
    await expect(inputMode).toHaveAttribute("aria-pressed", "false");
    await expect(sessionTabs).toBeHidden();
    await expect(stagedInputRegion).toBeHidden();
    await expect(terminalShortcuts).toBeHidden();
    for (const mode of [overviewMode, terminalMode, inputMode]) {
      const box = await mode.boundingBox();
      expect(box?.width).toBeGreaterThanOrEqual(44);
      expect(box?.height).toBeGreaterThanOrEqual(44);
    }
    const terminalHeight = await fittedTerminalHeight();
    expect(await page.evaluate(() => document.documentElement.scrollWidth <= window.innerWidth))
      .toBe(true);
    await page.screenshot({ path: "artifacts/console-mobile-terminal.png" });

    await overviewMode.click();
    await expectRoute(
      page,
      `/mux/session/${sessionName}/recents`,
      [sessionName],
      dashboardQuery,
    );
    const switcher = page.getByRole("dialog", { name: "Switch sessions" });
    await expect(switcher).toBeVisible();
    await expect(switcher).toBeFocused();
    await expect(overviewMode).toHaveAttribute("aria-pressed", "true");
    await expect(switcher.getByText("Active \u00b7 Other")).toBeVisible();
    const switcherBox = await switcher.boundingBox();
    expect(switcherBox?.width).toBeLessThanOrEqual(390);
    expect(switcherBox?.height).toBeLessThanOrEqual(664);
    const focusBox = await mobileFocus.boundingBox();
    expect(switcherBox!.y).toBeGreaterThanOrEqual(focusBox!.y + focusBox!.height - 1);

    await switcher.locator(".workspace-session-select")
      .filter({ hasText: alternateSessionName })
      .click();
    await expectRoute(
      page,
      `/mux/session/${alternateSessionName}`,
      [sessionName, alternateSessionName],
      dashboardQuery,
    );
    await expect(page.locator(".connection-badge")).toContainText("Live", { timeout: 10_000 });
    await expect(consoleShell).toHaveAttribute("data-mobile-focus", "terminal");
    await expect(page.locator("[role='tab']")).toHaveCount(2);
    await expect(page.getByRole("tab", { name: alternateTabName, includeHidden: true })).toHaveAttribute(
      "aria-selected",
      "true",
    );

    const orderedTabSearch = `?kind=shells&view=list&tab=${encodeURIComponent(sessionName)}&tab=${encodeURIComponent(alternateSessionName)}`;
    const alternateUrl = `/mux/session/${alternateSessionName}${orderedTabSearch}`;
    const primaryUrl = `/mux/session/${sessionName}${orderedTabSearch}`;
    await page.reload({ waitUntil: "domcontentloaded" });
    await expect(page.locator("[role='tab']")).toHaveCount(2);
    await expect(page.getByRole("tab", { name: primaryTabName, includeHidden: true }))
      .toHaveAttribute("aria-label", primaryTabName);
    await expect(page.getByRole("tab", { name: alternateTabName, includeHidden: true })).toHaveAttribute(
      "aria-selected",
      "true",
    );
    await expectRoute(
      page,
      `/mux/session/${alternateSessionName}`,
      [sessionName, alternateSessionName],
      dashboardQuery,
    );
    await expect(page.locator(".connection-badge")).toContainText("Live", { timeout: 10_000 });
    await expect(consoleShell).toHaveAttribute("data-mobile-focus", "terminal");

    const constructedTerminalSocketCount = () => page.evaluate(() => {
      const sockets = (window as Window & { __muxdeckTestSockets: WebSocket[] })
        .__muxdeckTestSockets;
      return sockets.filter((socket) => socket.url.includes("/ws/terminal")).length;
    });
    const socketsBeforeModes = await constructedTerminalSocketCount();
    const visibilityDraft = "mobile focus modes keep this staged draft";
    const alternateDraft = page.locator("#terminal-staged-input");
    await inputMode.click();
    await expect(consoleShell).toHaveAttribute("data-mobile-focus", "input");
    await expect(inputMode).toHaveAttribute("aria-pressed", "true");
    await expect(stagedInputRegion).toBeVisible();
    await expect(terminalShortcuts).toBeVisible();
    await expect(alternateDraft).toBeFocused();
    await alternateDraft.fill(visibilityDraft);
    await alternateDraft.evaluate((textarea) => {
      const field = textarea as HTMLTextAreaElement;
      field.setSelectionRange(6, 6);
    });
    const sendWithTab = page.getByRole("button", {
      name: "Send + Tab",
    });
    await expect(sendWithTab).toBeEnabled();
    await expect(alternateDraft).toHaveValue(visibilityDraft);
    await expect(alternateDraft).toBeFocused();
    const stagedActionButtons = page.locator(".composer-actions-primary > button");
    await expect(stagedActionButtons).toHaveCount(6);
    const compactActionLabels = page.locator(
      ".composer-actions-primary .composer-action-label-compact",
    );
    expect(await compactActionLabels.allTextContents()).toEqual([
      "C",
      "CT",
      "S",
      "S+E",
      "M",
      "S+T",
    ]);
    for (const label of await compactActionLabels.all()) await expect(label).toBeVisible();
    for (const label of await page.locator(
      ".composer-actions-primary .composer-action-label-full",
    ).all()) {
      await expect(label).toBeHidden();
    }

    const terminalElementBeforeInputFocus = page.locator(".terminal-host .xterm");
    await terminalElementBeforeInputFocus.evaluate((element) => {
      Object.defineProperty(window, "__muxdeckInputFocusTerminal", { value: element });
    });
    const inputFocusUrl = page.url();
    const inputFocusHistoryLength = await page.evaluate(() => window.history.length);
    const inputFocusTmuxSize = workspaceTmuxSnapshot(alternateSessionName);
    const enterInputFocus = page.getByRole("button", {
      name: "Enter distraction-free input",
    });
    await expect(enterInputFocus).toHaveAttribute("aria-pressed", "false");
    await enterInputFocus.click();

    await expect(consoleShell).toHaveAttribute("data-mobile-distraction-free", "true");
    await expect(mobileFocus).toBeHidden();
    await expect(page.locator(".terminal-view")).toBeHidden();
    await expect(terminalShortcuts).toBeHidden();
    await expect(stagedInputRegion).toBeVisible();
    await expect(alternateDraft).toBeVisible();
    await expect(alternateDraft).toBeFocused();
    await expect(alternateDraft).toHaveValue(visibilityDraft);
    await expect(page.locator(".composer-heading > label"))
      .toHaveCSS("clip", "rect(0px, 0px, 0px, 0px)");
    const focusedComposerStatus = page.locator(".composer-status");
    await expect(focusedComposerStatus).toBeVisible();
    await expect(focusedComposerStatus).toBeInViewport();
    expect((await alternateDraft.boundingBox())!.height).toBeGreaterThan(144);
    const exitInputFocus = page.getByRole("button", {
      name: "Exit distraction-free input",
    });
    await expect(exitInputFocus).toHaveAttribute("aria-pressed", "true");
    const focusedInputControls = [
      page.getByRole("button", { name: "Clear", exact: true }),
      page.getByRole("button", { name: "Clear terminal input" }),
      page.getByRole("button", { name: "Send", exact: true }),
      page.getByRole("button", { name: "Send + Enter" }),
      page.getByRole("button", { name: "Queue in memo" }),
      sendWithTab,
      exitInputFocus,
    ];
    for (const control of focusedInputControls) {
      await expect(control).toBeVisible();
      await expect(control).toHaveCSS("min-height", "44px");
    }
    expect(await page.locator(".input-dock button:visible").count()).toBe(7);
    expect(await terminalElementBeforeInputFocus.evaluate((element) => (
      element === (window as Window & { __muxdeckInputFocusTerminal: Element })
        .__muxdeckInputFocusTerminal
    ))).toBe(true);
    expect(await constructedTerminalSocketCount()).toBe(socketsBeforeModes);
    expect(workspaceTmuxSnapshot(alternateSessionName)).toBe(inputFocusTmuxSize);
    expect(page.url()).toBe(inputFocusUrl);
    expect(await page.evaluate(() => window.history.length)).toBe(inputFocusHistoryLength);
    expect(await page.evaluate(() => document.documentElement.scrollWidth <= window.innerWidth))
      .toBe(true);
    await page.screenshot({ path: "artifacts/console-mobile-input-distraction-free.png" });

    await page.setViewportSize({ width: 932, height: 430 });
    for (const control of focusedInputControls) {
      const box = await control.boundingBox();
      expect(box).not.toBeNull();
      expect(box!.width).toBeGreaterThanOrEqual(44);
      expect(box!.height).toBeGreaterThanOrEqual(44);
      expect(box!.x).toBeGreaterThanOrEqual(0);
      expect(box!.x + box!.width).toBeLessThanOrEqual(932);
    }
    expect(await page.locator(".composer-actions-primary").evaluate((element) => (
      element.scrollWidth <= element.clientWidth
    ))).toBe(true);

    await page.setViewportSize({ width: 844, height: 120 });
    const focusedInputDock = page.locator(".input-dock");
    await expect.poll(() => consoleShell.evaluate((element) => {
      const viewport = window.visualViewport;
      const viewportTop = viewport?.offsetTop ?? 0;
      const viewportBottom = viewportTop + (viewport?.height ?? window.innerHeight);
      const bounds = element.getBoundingClientRect();
      return bounds.top >= viewportTop - 1 && bounds.bottom <= viewportBottom + 1;
    })).toBe(true);
    await expect(focusedInputDock).toHaveCSS("overflow-y", "auto");
    for (const element of [...focusedInputControls, focusedComposerStatus]) {
      await element.scrollIntoViewIfNeeded();
      await expect(element).toBeInViewport();
    }
    expect(await page.evaluate(() => document.documentElement.scrollWidth <= window.innerWidth))
      .toBe(true);

    await page.setViewportSize({ width: 390, height: 664 });

    await exitInputFocus.click();
    await expect(consoleShell).toHaveAttribute("data-mobile-distraction-free", "false");
    await expect(mobileFocus).toBeVisible();
    await expect(page.locator(".terminal-view")).toBeVisible();
    await expect(terminalShortcuts).toBeVisible();
    await expect(alternateDraft).toHaveValue(visibilityDraft);
    await expect.poll(() => workspaceTmuxSnapshot(alternateSessionName))
      .toBe(inputFocusTmuxSize);
    expect(await constructedTerminalSocketCount()).toBe(socketsBeforeModes);
    await page.screenshot({ path: "artifacts/console-mobile-input.png" });
    const inputTerminalHeight = await page.locator(".terminal-stage").evaluate(
      (element) => element.getBoundingClientRect().height,
    );
    expect(inputTerminalHeight).toBeLessThan(terminalHeight);
    const inputDockBox = await page.locator(".input-dock").boundingBox();
    expect(inputDockBox!.y + inputDockBox!.height).toBeLessThanOrEqual(664);
    await expect(page).toHaveURL(alternateUrl);
    await terminalMode.click();
    await expect(consoleShell).toHaveAttribute("data-mobile-focus", "terminal");
    await expect(stagedInputRegion).toBeHidden();
    await expect(terminalShortcuts).toBeHidden();
    await expect(alternateDraft).not.toBeFocused();
    await expect(alternateDraft).toHaveValue(visibilityDraft);
    await expect(page).toHaveURL(alternateUrl);
    await expect.poll(async () => {
      const sockets = await activeTerminalSockets();
      return sockets.length === 1 && sockets[0].includes(`session=${alternateSessionName}`);
    }).toBe(true);
    const restoredTerminalHeight = await page.locator(".terminal-stage").evaluate(
      (element) => element.getBoundingClientRect().height,
    );
    expect(restoredTerminalHeight).toBeGreaterThan(inputTerminalHeight);
    expect(await constructedTerminalSocketCount()).toBe(socketsBeforeModes);

    await inputMode.click();
    await expect(alternateDraft).toHaveValue(visibilityDraft);
    await page.goBack();
    await expectRoute(page, "/mux/", [sessionName, alternateSessionName], dashboardQuery);
    const resumeWorkspace = page.getByRole("button", {
      name: `Resume workspace at ${alternateSessionName}, 2 open tabs`,
    });
    await expect(resumeWorkspace).toBeVisible();
    const resumeBox = await resumeWorkspace.boundingBox();
    expect(resumeBox?.height).toBeGreaterThanOrEqual(48);
    expect(await page.evaluate(() => document.documentElement.scrollWidth <= window.innerWidth))
      .toBe(true);
    await page.screenshot({ path: "artifacts/resume-workspace-mobile.png", fullPage: true });
    await resumeWorkspace.click();
    await expect(page).toHaveURL(alternateUrl);
    await expect(consoleShell).toHaveAttribute("data-mobile-focus", "input");
    await expect(inputMode).toHaveAttribute("aria-pressed", "true");
    await expect(alternateDraft).toHaveValue(visibilityDraft);
    await expect.poll(async () => {
      const sockets = await activeTerminalSockets();
      return sockets.length === 1 && sockets[0].includes(`session=${alternateSessionName}`);
    }).toBe(true);

    await page.setViewportSize({ width: 320, height: 568 });
    await expect(stagedInputRegion).toBeVisible();
    await expect(page.getByRole("button", { name: "Send + Enter" })).toBeInViewport();
    expect(await page.evaluate(() => document.documentElement.scrollWidth <= window.innerWidth))
      .toBe(true);
    const compactInputHeight = await page.locator(".terminal-stage").evaluate(
      (element) => element.getBoundingClientRect().height,
    );
    expect(compactInputHeight).toBeGreaterThanOrEqual(64);

    await page.setViewportSize({ width: 390, height: 360 });
    await expect.poll(() => consoleShell.evaluate((element) => {
      const viewport = window.visualViewport;
      const viewportBottom = (viewport?.offsetTop ?? 0) + (viewport?.height ?? window.innerHeight);
      return element.getBoundingClientRect().bottom <= viewportBottom + 1;
    })).toBe(true);
    const visibleInputBounds = await page.evaluate(() => {
      const viewport = window.visualViewport;
      const textarea = document.querySelector<HTMLTextAreaElement>("#terminal-staged-input")!;
      const send = document.querySelector<HTMLElement>(".composer-send-enter")!;
      const mode = document.querySelector<HTMLElement>(".mobile-console-focus")!;
      const viewportTop = viewport?.offsetTop ?? 0;
      const viewportBottom = viewportTop + (viewport?.height ?? window.innerHeight);
      return {
        viewportTop,
        viewportBottom,
        textarea: textarea.getBoundingClientRect(),
        send: send.getBoundingClientRect(),
        mode: mode.getBoundingClientRect(),
      };
    });
    expect(visibleInputBounds.mode.top).toBeGreaterThanOrEqual(visibleInputBounds.viewportTop - 1);
    expect(visibleInputBounds.textarea.bottom).toBeLessThanOrEqual(
      visibleInputBounds.viewportBottom + 1,
    );
    expect(visibleInputBounds.send.bottom).toBeLessThanOrEqual(
      visibleInputBounds.viewportBottom + 1,
    );

    await terminalMode.click();
    await page.setViewportSize({ width: 750, height: 342 });
    await expect(mobileFocus).toBeVisible();
    await expect(consoleShell).toHaveAttribute("data-mobile-focus", "terminal");
    await fittedTerminalHeight();
    expect(await page.evaluate(() => document.documentElement.scrollWidth <= window.innerWidth))
      .toBe(true);

    await page.setViewportSize({ width: 390, height: 664 });
    await overviewMode.click();
    const currentOverview = page.getByRole("dialog", { name: "Switch sessions" });
    await expect(currentOverview).toBeVisible();
    await expect.poll(() => currentOverview.evaluate((element) => (
      getComputedStyle(element).opacity
    ))).toBe("1");
    await page.screenshot({ path: "artifacts/workspace-overview-mobile.png" });
    await currentOverview.getByRole("button", { name: new RegExp(`^${sessionName} `) }).click();
    await expect(page).toHaveURL(primaryUrl);
    await expect(consoleShell).toHaveAttribute("data-mobile-focus", "terminal");
    await expect.poll(async () => {
      const sockets = await activeTerminalSockets();
      return sockets.length === 1 && sockets[0].includes(`session=${sessionName}&`);
    }).toBe(true);

    await overviewMode.click();
    await page.getByRole("dialog", { name: "Switch sessions" })
      .getByRole("button", { name: `Close ${sessionName} quick tab` })
      .click();
    const alternateOnlyUrl = `/mux/session/${alternateSessionName}?kind=shells&view=list&tab=${encodeURIComponent(alternateSessionName)}`;
    await expect(page).toHaveURL(alternateOnlyUrl);
    await expectRoute(
      page,
      `/mux/session/${alternateSessionName}`,
      [alternateSessionName],
      dashboardQuery,
    );
    await expect(page.locator(".connection-badge")).toContainText("Live", { timeout: 10_000 });

    await overviewMode.click();
    const recentOverview = page.getByRole("dialog", { name: "Switch sessions" });
    await expect(recentOverview.getByRole("heading", { name: "Recently visited" })).toBeVisible();
    await expect(recentOverview).toContainText(sessionName);
    const workspaceSearch = recentOverview.getByRole("searchbox", {
      name: "Find a workspace session",
    });
    await workspaceSearch.fill(sessionName);
    const clearWorkspaceSearch = recentOverview.getByRole("button", {
      name: "Clear workspace search",
    });
    await clearWorkspaceSearch.focus();
    await clearWorkspaceSearch.press("Enter");
    await page.keyboard.press("Tab");
    expect(await recentOverview.evaluate((dialog) => dialog.contains(document.activeElement)))
      .toBe(true);
    expect(await page.evaluate(() => document.documentElement.scrollWidth <= window.innerWidth))
      .toBe(true);
    await page.getByRole("button", { name: "Close session switcher" }).click();
    await expect(page).toHaveURL(alternateOnlyUrl);

    await inputMode.click();
    await expect(alternateDraft).toHaveValue(visibilityDraft);
    await page.reload({ waitUntil: "domcontentloaded" });
    await expect(consoleShell).toHaveAttribute("data-mobile-focus", "terminal");
    await expect(terminalMode).toHaveAttribute("aria-pressed", "true");
    await expect(stagedInputRegion).toBeHidden();
    await expect(terminalShortcuts).toBeHidden();
    await expect(alternateDraft).toHaveValue(visibilityDraft);
    await expect(page.locator("[role='tab']")).toHaveCount(1);
    await expect(page.getByRole("tab", { name: alternateTabName, includeHidden: true })).toHaveAttribute(
      "aria-selected",
      "true",
    );
    await page.getByRole("button", { name: "Back to sessions" }).click();
    await expectRoute(page, "/mux/", [alternateSessionName], dashboardQuery);
  } finally {
    try {
      execFileSync("tmux", [...tmux, "kill-session", "-t", `=${alternateSessionName}`]);
    } catch {
      // The isolated session may already have ended after a failed assertion.
    }
  }
});

test("workspace saved from console stays bound through navigation and restores children from server", async ({
  page, browser, request,
}) => {
  test.setTimeout(45_000);
  const source = `${sessionName}-durable`;
  const parent = `${source}-parent`;
  const child = `${parent}_1`;
  const initialTabs = [source, parent];
  const savedTabs = [...initialTabs, child];
  const workspaceName = `Durable navigation ${process.pid}`;
  const group = {
    id: `durable-${process.pid}`, name: "Durable group", color: "cyan",
    collapsed: false, tabs: initialTabs,
  };
  let workspaceId: string | null = null;
  let secondContext: Awaited<ReturnType<typeof browser.newContext>> | null = null;
  for (const name of initialTabs) {
    execFileSync("tmux", [...tmux, "new-session", "-d", "-s", name, "bash", "--noprofile", "--norc"]);
  }
  const originalIdentities = initialTabs.map(workspaceTmuxIdentity);

  try {
    const query = new URLSearchParams({ kind: "shells", view: "list" });
    initialTabs.forEach((name) => query.append("tab", name));
    query.append("tab-group", JSON.stringify(group));
    await page.goto(`/mux/?${query}`);
    const inputFrames = await trackTerminalInputFrames(page, ["click", "keydown"]);
    await page.getByRole("button", { name: `Open ${source}`, exact: true }).click();
    await expect(page.locator(".connection-badge")).toContainText("Live");
    await page.getByRole("button", { name: "Save workspace", exact: true }).click();
    const dialog = page.getByRole("dialog", { name: "Save this workspace" });
    await dialog.getByRole("textbox", { name: "Workspace name" }).fill(workspaceName);
    await dialog.getByRole("button", { name: "Save workspace", exact: true }).click();
    await expect(page.getByRole("status", { name: "Workspace saved automatically" })).toBeVisible();
    workspaceId = new URL(page.url()).searchParams.get("workspace");
    if (!workspaceId) throw new Error("Saved workspace has no ID");

    // Recents returns through the dashboard history entry created before Save.
    await page.getByRole("button", { name: /Open session switcher/ }).click();
    await page.getByRole("dialog", { name: "Switch sessions" })
      .locator(".workspace-session-select").filter({ hasText: parent }).click();
    await expectRoute(page, `/mux/session/${parent}`, initialTabs, { workspace: workspaceId });
    const staleSavedUrl = page.url();
    await page.getByRole("button", { name: "Copy child session", exact: true }).click();
    await expectRoute(page, `/mux/session/${child}`, savedTabs, { workspace: workspaceId });
    await expect(page.getByRole("status", { name: "Workspace saved automatically" })).toBeVisible();
    const expectedStructure = {
      tabs: savedTabs, parents: { [child]: parent }, groups: [{ ...group, tabs: savedTabs }],
    };
    await expect.poll(async () => {
      const response = await request.get(`/mux/api/workspaces/${workspaceId}`);
      const { workspace } = await response.json();
      return { tabs: workspace.tabs, parents: workspace.parents, groups: workspace.groups };
    }).toEqual(expectedStructure);

    await page.getByRole("button", { name: "Back to sessions" }).click();
    await expectRoute(page, "/mux/", savedTabs, { workspace: workspaceId });
    await page.getByRole("button", { name: `Resume workspace ${workspaceName}`, exact: true }).click();
    await expectRoute(page, `/mux/session/${child}`, savedTabs, { workspace: workspaceId });
    expect(await inputFrames()).toBe(0);

    // A bookmarked snapshot cannot replace the newer server-side hierarchy,
    // but the session it names stays selected over the saved active session.
    await page.goto(staleSavedUrl);
    await expectRoute(page, `/mux/session/${parent}`, savedTabs, { workspace: workspaceId });
    expect(JSON.parse(new URL(page.url()).searchParams.get("tab-parent") ?? "{}"))
      .toEqual(expectedStructure.parents);

    secondContext = await browser.newContext();
    const secondPage = await secondContext.newPage();
    await authenticatePage(secondPage);
    await secondPage.goto(`${new URL(page.url()).origin}/mux/?workspace=${workspaceId}`);
    await secondPage.getByRole("button", { name: `Resume workspace ${workspaceName}`, exact: true }).click();
    // Resume follows the selection the bookmark page saved last.
    await expectRoute(secondPage, `/mux/session/${parent}`, savedTabs, { workspace: workspaceId });
    expect(JSON.parse(new URL(secondPage.url()).searchParams.get("tab-parent") ?? "{}"))
      .toEqual(expectedStructure.parents);
    expect(initialTabs.map(workspaceTmuxIdentity)).toEqual(originalIdentities);
  } finally {
    await secondContext?.close();
    if (workspaceId) await request.delete(`/mux/api/workspaces/${workspaceId}`);
    for (const name of [...initialTabs, child]) {
      try {
        execFileSync("tmux", [...tmux, "kill-session", "-t", `=${name}`], { stdio: "ignore" });
      } catch {
        // This disposable fixture may not have been created before a failure.
      }
    }
  }
});

test("saved workspace survives reload and device handoff without touching tmux panes", async ({
  page,
  browser,
  request,
}) => {
  test.setTimeout(60_000);
  const sharedSession = `${sessionName}-saved-workspace`;
  const workspaceName = `Device handoff ${process.pid}`;
  const renamedWorkspaceName = `${workspaceName} renamed`;
  const orderedTabs = [sessionName, sharedSession];
  let secondContext: Awaited<ReturnType<typeof browser.newContext>> | null = null;
  let cleanupWorkspaceId: string | null = null;

  execFileSync("tmux", [
    ...tmux,
    "new-session",
    "-d",
    "-s",
    sharedSession,
    "bash",
    "--noprofile",
    "--norc",
  ]);
  const originalTmuxIdentities = orderedTabs.map(workspaceTmuxIdentity);

  try {
    await page.goto("/mux/?kind=shells&view=list");
    await page.evaluate(() => document.fonts.ready);
    await page.getByRole("button", { name: `Open ${sessionName}`, exact: true }).click();
    await expect(page.locator(".connection-badge")).toContainText("Live", { timeout: 10_000 });
    await page.getByRole("button", { name: /Open session switcher/ }).click();
    await page.getByRole("dialog", { name: "Switch sessions" })
      .locator(".workspace-session-select")
      .filter({ hasText: sharedSession })
      .click();
    await expectRoute(
      page,
      `/mux/session/${sharedSession}`,
      orderedTabs,
      { kind: "shells", view: "list" },
    );
    await expect(page.locator(".connection-badge")).toContainText("Live", { timeout: 10_000 });

    // Keep automatic terminal fitting independent of workspace persistence checks.
    await page.getByRole("button", { name: "Fit active", exact: true }).click();
    await expect(page.getByRole("button", { name: "Size protected", exact: true })).toBeVisible();
    await expect(page.locator(".connection-badge")).toContainText("Live", { timeout: 10_000 });
    const beforeSaveTmuxSnapshots = orderedTabs.map(workspaceTmuxSnapshot);
    const saveWorkspace = page.getByRole("button", {
      name: "Save workspace",
      exact: true,
    });
    await expect(saveWorkspace).toBeVisible();
    await saveWorkspace.click();
    const saveDialog = page.getByRole("dialog", { name: "Save this workspace" });
    await expect(saveDialog).toBeVisible();
    await expect(saveDialog).toContainText("Save 2 open tabs in their current order.");
    const workspaceNameInput = saveDialog.getByRole("textbox", { name: "Workspace name" });
    await expect(workspaceNameInput).toBeFocused();
    await workspaceNameInput.fill(workspaceName);
    await saveDialog.getByRole("button", { name: "Save workspace", exact: true }).click();

    await expect.poll(() => new URL(page.url()).searchParams.get("workspace")).toMatch(/.+/);
    const workspaceId = new URL(page.url()).searchParams.get("workspace");
    if (!workspaceId) throw new Error("Created workspace URL is missing its workspace id");
    cleanupWorkspaceId = workspaceId;
    await expectRoute(
      page,
      `/mux/session/${sharedSession}`,
      orderedTabs,
      { kind: "shells", view: "list", workspace: workspaceId },
    );
    await expect(page.locator(".connection-badge")).toContainText("Live", { timeout: 10_000 });
    await expect(page.getByRole("status", { name: "Workspace saved automatically" }))
      .toBeVisible();
    await expect(page).toHaveTitle(`${workspaceName} - ${sharedSession}`);
    expect(orderedTabs.map(workspaceTmuxSnapshot)).toEqual(beforeSaveTmuxSnapshots);
    expect(orderedTabs.map(workspaceTmuxIdentity)).toEqual(originalTmuxIdentities);

    await expect.poll(async () => {
      const response = await request.get(`/mux/api/workspaces/${encodeURIComponent(workspaceId)}`);
      if (!response.ok()) return null;
      const body = await response.json();
      return {
        name: body.workspace.name,
        tabs: body.workspace.tabs,
        activeSession: body.workspace.activeSession,
        hasLastActiveTime: body.workspace.lastActiveAt > 0,
      };
    }).toEqual({
      name: workspaceName,
      tabs: orderedTabs,
      activeSession: sharedSession,
      hasLastActiveTime: true,
    });

    const reversedTabs = [...orderedTabs].reverse();
    const savedWorkspaceTabs = page.locator("#muxdeck-session-tabs [role='tab']");
    const snapshotResponse = await request.get(`/mux/api/workspaces/${encodeURIComponent(workspaceId)}`);
    expect(snapshotResponse.ok()).toBe(true);
    const { workspace: snapshot } = await snapshotResponse.json();
    const moveResponse = await request.post(`/mux/api/workspaces/${encodeURIComponent(workspaceId)}/sessions/move`, {
      data: {
        session: sharedSession, direction: "up", sessionRevision: snapshot.sessionRevision,
        expectedUpdatedAt: snapshot.updatedAt,
      },
    });
    expect(moveResponse.status()).toBe(200);
    expect((await moveResponse.json()).moved).toBe(true);
    await expect(savedWorkspaceTabs).toHaveText(reversedTabs);
    await expectRoute(
      page,
      `/mux/session/${sharedSession}`,
      reversedTabs,
      { kind: "shells", view: "list", workspace: workspaceId },
    );
    await expect.poll(async () => {
      const response = await request.get(`/mux/api/workspaces/${encodeURIComponent(workspaceId)}`);
      if (!response.ok()) return null;
      const body = await response.json();
      return body.workspace.tabs;
    }).toEqual(reversedTabs);

    // Restore the fixture's original ordering after proving saved-workspace autosync.
    await page.getByRole("button", { name: `Move ${sharedSession} tab right` }).click();
    await expect(savedWorkspaceTabs).toHaveText(orderedTabs);
    await expectRoute(
      page,
      `/mux/session/${sharedSession}`,
      orderedTabs,
      { kind: "shells", view: "list", workspace: workspaceId },
    );
    await expect.poll(async () => {
      const response = await request.get(`/mux/api/workspaces/${encodeURIComponent(workspaceId)}`);
      if (!response.ok()) return null;
      const body = await response.json();
      return body.workspace.tabs;
    }).toEqual(orderedTabs);

    await page.setViewportSize({ width: 390, height: 664 });
    const mobileFocus = page.getByRole("navigation", { name: "Mobile console focus" });
    await mobileFocus.getByRole("button", { name: "Overview" }).click();
    await expectRoute(
      page,
      `/mux/session/${sharedSession}/recents`,
      orderedTabs,
      { kind: "shells", view: "list", workspace: workspaceId },
    );
    const mobileOverview = page.getByRole("dialog", { name: "Switch sessions" });
    await expect(mobileOverview.getByRole("status", {
      name: "Workspace saved automatically",
    })).toBeVisible();
    expect(await mobileOverview.locator(".workspace-recents-footer").evaluate((footer) => (
      footer.scrollWidth <= footer.clientWidth
    ))).toBe(true);
    expect(await page.evaluate(() => document.documentElement.scrollWidth <= window.innerWidth))
      .toBe(true);
    await page.getByRole("button", { name: "Close session switcher" }).click();
    await expectRoute(
      page,
      `/mux/session/${sharedSession}`,
      orderedTabs,
      { kind: "shells", view: "list", workspace: workspaceId },
    );
    await page.setViewportSize({ width: 1280, height: 720 });
    await page.screenshot({ path: "artifacts/workspace-window-navigation-console.png" });

    const tabBarLandingWindowLink = page.getByRole("link", {
      name: "Open all sessions in new window",
      exact: true,
    });
    await expect(tabBarLandingWindowLink).toHaveAttribute("target", "_blank");
    await expect(tabBarLandingWindowLink).toHaveAttribute("rel", "noopener noreferrer");
    const [tabBarLandingWindow] = await Promise.all([
      page.waitForEvent("popup"),
      tabBarLandingWindowLink.click(),
    ]);
    await expectRoute(
      tabBarLandingWindow,
      "/mux/",
      orderedTabs,
      { kind: "shells", view: "list", workspace: workspaceId },
    );
    await expect(tabBarLandingWindow.getByRole("heading", {
      name: workspaceName,
      exact: true,
    })).toBeVisible();
    expect(await tabBarLandingWindow.evaluate(() => window.opener === null)).toBe(true);
    await tabBarLandingWindow.close();

    const landingWindowLink = page.getByRole("link", {
      name: "Open sessions and workspaces in new window",
    });
    await expect(landingWindowLink).toHaveAttribute("target", "_blank");
    await expect(landingWindowLink).toHaveAttribute("rel", "noopener noreferrer");
    const [landingWindow] = await Promise.all([
      page.waitForEvent("popup"),
      landingWindowLink.click(),
    ]);
    await expectRoute(
      landingWindow,
      "/mux/",
      orderedTabs,
      { kind: "shells", view: "list", workspace: workspaceId },
    );
    await expect(landingWindow.getByRole("heading", {
      name: workspaceName,
      exact: true,
    })).toBeVisible();
    expect(await landingWindow.evaluate(() => window.opener === null)).toBe(true);
    await landingWindow.close();

    await page.getByRole("button", { name: "Back to sessions" }).click();
    const firstDeviceCard = page.locator(".saved-workspace-card").filter({
      has: page.getByRole("heading", { name: workspaceName, exact: true }),
    });
    const firstActivity = firstDeviceCard.locator(".saved-workspace-activity");
    await expect(firstActivity).toHaveText(/^Active /);
    await expect(firstActivity).toHaveAttribute("title", /.+/);
    await page.screenshot({
      path: "artifacts/workspace-window-navigation-landing.png",
      fullPage: true,
    });

    const workspaceWindowLink = firstDeviceCard.getByRole("link", {
      name: `Open workspace ${workspaceName} in new window`,
      exact: true,
    });
    await expect(workspaceWindowLink).toHaveAttribute("target", "_blank");
    await expect(workspaceWindowLink).toHaveAttribute("rel", "noopener noreferrer");
    const [workspaceWindow] = await Promise.all([
      page.waitForEvent("popup"),
      workspaceWindowLink.click(),
    ]);
    await expectRoute(
      workspaceWindow,
      `/mux/session/${sharedSession}`,
      orderedTabs,
      { kind: "shells", view: "list", workspace: workspaceId },
    );
    await expect(workspaceWindow.locator(".connection-badge")).toContainText("Live", {
      timeout: 10_000,
    });
    await expect(workspaceWindow).toHaveTitle(`${workspaceName} - ${sharedSession}`);
    expect(await workspaceWindow.evaluate(() => window.opener === null)).toBe(true);
    await workspaceWindow.close();

    const origin = new URL(page.url()).origin;
    secondContext = await browser.newContext();
    const secondPage = await secondContext.newPage();
    await authenticatePage(secondPage);
    await secondPage.goto(`${origin}/mux/`);
    await expect(secondPage.getByRole("heading", { name: workspaceName, exact: true })).toBeVisible();
    const beforeResumeResponse = await request.get(
      `/mux/api/workspaces/${encodeURIComponent(workspaceId)}`,
    );
    expect(beforeResumeResponse.ok()).toBe(true);
    const beforeResumeBody = await beforeResumeResponse.json();
    const activityResponsePromise = secondPage.waitForResponse((response) => (
      response.request().method() === "POST"
      && new URL(response.url()).pathname
        === `/mux/api/workspaces/${encodeURIComponent(workspaceId)}/activity`
      && response.ok()
    ));
    await secondPage.getByRole("button", {
      name: `Resume workspace ${workspaceName}`,
      exact: true,
    }).click();
    await expectRoute(
      secondPage,
      `/mux/session/${sharedSession}`,
      orderedTabs,
      { workspace: workspaceId },
    );
    await expect(secondPage.locator(".connection-badge")).toContainText("Live", {
      timeout: 10_000,
    });
    await expect(secondPage).toHaveTitle(`${workspaceName} - ${sharedSession}`);
    const activityResponse = await activityResponsePromise;
    const activityBody = await activityResponse.json();
    expect(activityBody.workspace.lastActiveAt)
      .toBeGreaterThan(beforeResumeBody.workspace.lastActiveAt);

    await secondPage.evaluate(([firstTab, secondTab]) => {
      const url = new URL(window.location.href);
      url.searchParams.delete("tab");
      url.searchParams.append("tab", secondTab);
      url.searchParams.append("tab", firstTab);
      window.history.replaceState(window.history.state, "", url);
    }, orderedTabs);
    expect(new URL(secondPage.url()).searchParams.getAll("tab"))
      .toEqual([...orderedTabs].reverse());
    const hydrationResponsePromise = secondPage.waitForResponse((response) => (
      response.request().method() === "GET"
      && new URL(response.url()).pathname
        === `/mux/api/workspaces/${encodeURIComponent(workspaceId)}`
      && response.ok()
    ));
    await secondPage.reload({ waitUntil: "domcontentloaded" });
    await hydrationResponsePromise;
    await expectRoute(
      secondPage,
      `/mux/session/${sharedSession}`,
      orderedTabs,
      { workspace: workspaceId },
    );
    await expect(secondPage.locator(".connection-badge")).toContainText("Live", {
      timeout: 10_000,
    });
    await expect(secondPage).toHaveTitle(`${workspaceName} - ${sharedSession}`);

    await secondPage.getByRole("button", { name: "Back to sessions" }).click();
    const secondDeviceCard = secondPage.locator(".saved-workspace-card").filter({
      has: secondPage.getByRole("heading", { name: workspaceName, exact: true }),
    });
    await secondDeviceCard.getByRole("button", {
      name: `Rename workspace ${workspaceName}`,
      exact: true,
    }).click();
    const renameForm = secondPage.locator(".saved-workspace-rename-form");
    await renameForm.getByRole("textbox", { name: "New workspace name" })
      .fill(renamedWorkspaceName);
    await renameForm.getByRole("button", { name: "Save", exact: true }).click();
    await expect(secondPage.getByRole("heading", {
      name: renamedWorkspaceName,
      exact: true,
    })).toBeVisible();

    await expect.poll(async () => {
      const response = await request.get(`/mux/api/workspaces/${encodeURIComponent(workspaceId)}`);
      if (!response.ok()) return null;
      const body = await response.json();
      return body.workspace.name;
    }).toBe(renamedWorkspaceName);

    await page.goto(`${origin}/mux/`);
    const renamedFirstDeviceCard = page.locator(".saved-workspace-card").filter({
      has: page.getByRole("heading", { name: renamedWorkspaceName, exact: true }),
    });
    await expect(renamedFirstDeviceCard).toBeVisible();
    const renamedActivity = renamedFirstDeviceCard.locator(".saved-workspace-activity");
    await expect(renamedActivity).toHaveText("Active just now");
    await expect(renamedActivity).toHaveAttribute("title", /.+/);

    const renamedSecondDeviceCard = secondPage.locator(".saved-workspace-card").filter({
      has: secondPage.getByRole("heading", { name: renamedWorkspaceName, exact: true }),
    });
    await renamedSecondDeviceCard.getByRole("button", {
      name: `Delete workspace ${renamedWorkspaceName}`,
      exact: true,
    }).click();
    const deleteDialog = renamedSecondDeviceCard.getByRole("alertdialog");
    await expect(deleteDialog).toContainText("Session tabs keep running. Its owned workspace terminal will end.");
    const beforeDeleteTmuxSnapshots = orderedTabs.map(workspaceTmuxSnapshot);
    await deleteDialog.getByRole("button", { name: "Delete workspace", exact: true }).click();

    await expect.poll(async () => {
      const response = await request.get("/mux/api/workspaces");
      if (!response.ok()) return true;
      const body = await response.json();
      return body.workspaces.some((workspace: { id: string }) => workspace.id === workspaceId);
    }).toBe(false);
    cleanupWorkspaceId = null;
    await expect.poll(() => new URL(secondPage.url()).searchParams.get("workspace")).toBeNull();
    expect(orderedTabs.map(workspaceTmuxSnapshot)).toEqual(beforeDeleteTmuxSnapshots);
    expect(orderedTabs.map(workspaceTmuxIdentity)).toEqual(originalTmuxIdentities);
  } finally {
    await secondContext?.close();
    if (cleanupWorkspaceId) {
      try {
        await request.delete(`/mux/api/workspaces/${encodeURIComponent(cleanupWorkspaceId)}`);
      } catch {
        // A failed run must not leave workspace state behind for later tests.
      }
    }
    try {
      execFileSync("tmux", [...tmux, "kill-session", "-t", `=${sharedSession}`], {
        stdio: "ignore",
      });
    } catch {
      // Cleanup stays scoped to the helper session on this test's disposable socket.
    }
  }
});

async function withPaneView(
  page: Page,
  request: APIRequestContext,
  check: (fixture: { leftSession: string; rightSession: string; workspaceId: string }) => Promise<void>,
  extraSessions: string[] = [],
): Promise<void> {
  const leftSession = `${sessionName}-pane-left`;
  const rightSession = `${sessionName}-pane-right`;
  const layoutId = `pane-input-fit-${process.pid}`;
  let workspaceId: string | null = null;

  for (const name of [leftSession, rightSession]) {
    execFileSync("tmux", [
      ...tmux,
      "new-session",
      "-d",
      "-s",
      name,
      "bash",
      "--noprofile",
      "--norc",
    ]);
  }

  try {
    const response = await request.post("/mux/api/workspaces", {
      data: {
        name: `Pane input fit ${process.pid}`,
        tabs: [leftSession, rightSession, ...extraSessions],
        groups: [],
        activeSession: leftSession,
        paneLayouts: [{
          id: layoutId,
          name: "Input fit",
          root: {
            id: "root-split",
            kind: "split",
            direction: "horizontal",
            ratio: 0.5,
            first: { id: "left", kind: "pane", session: leftSession },
            second: { id: "right", kind: "pane", session: rightSession },
          },
        }],
      },
    });
    expect(response.ok()).toBe(true);
    workspaceId = (await response.json()).workspace.id as string;

    await page.setViewportSize({ width: 1280, height: 720 });
    await page.goto(
      `/mux/panes/${encodeURIComponent(layoutId)}`
        + `?workspace=${encodeURIComponent(workspaceId)}`
        + `&tab=${encodeURIComponent(leftSession)}`
        + `&tab=${encodeURIComponent(rightSession)}`
        + extraSessions.map((name) => `&tab=${encodeURIComponent(name)}`).join(""),
    );
    const consoles = page.locator(".embedded-console");
    await expect(consoles).toHaveCount(2);
    await expect(page.locator(".embedded-console .connection-badge")).toHaveCount(2);

    await check({ leftSession, rightSession, workspaceId });
  } finally {
    if (workspaceId) {
      try {
        await request.delete(`/mux/api/workspaces/${encodeURIComponent(workspaceId)}`);
      } catch {
        // The isolated server may already be closed after a test timeout.
      }
    }
    for (const name of [leftSession, rightSession]) {
      try {
        execFileSync("tmux", [...tmux, "kill-session", "-t", `=${name}`], {
          stdio: "ignore",
        });
      } catch {
        // Cleanup stays scoped to this test's sessions on the disposable socket.
      }
    }
  }
}

test("desktop pane view keeps input controls flush and shares staged-input visibility", async ({
  page, request,
}) => {
  await withPaneView(page, request, async ({ leftSession }) => {
    const consoles = page.locator(".embedded-console");
    // Wrapped shortcut rows need room before checking that the whole dock fits.
    await page.setViewportSize({ width: 1600, height: 1000 });
    await page.evaluate(() => document.fonts.ready);
    const metrics = await consoles.evaluateAll((elements) => elements.map((root) => {
      const dock = root.querySelector<HTMLElement>(":scope > .input-dock");
      const composer = dock?.querySelector<HTMLElement>(".staged-composer");
      const inputBar = dock?.querySelector<HTMLElement>(".input-bar");
      if (!dock || !composer || !inputBar) throw new Error("Embedded input controls are missing");
      const rootBounds = root.getBoundingClientRect();
      const dockBounds = dock.getBoundingClientRect();
      const composerBounds = composer.getBoundingClientRect();
      const inputBarBounds = inputBar.getBoundingClientRect();
      return {
        blankBelowDock: Math.abs(rootBounds.bottom - dockBounds.bottom),
        dockOverflow: dock.scrollHeight - dock.clientHeight,
        composerHorizontalOverflow: composer.scrollWidth - composer.clientWidth,
        composerInsideDock: composerBounds.top >= dockBounds.top - 1
          && composerBounds.bottom <= dockBounds.bottom + 1,
        inputBarInsideDock: inputBarBounds.top >= dockBounds.top - 1
          && inputBarBounds.bottom <= dockBounds.bottom + 1,
      };
    }));

    for (const metric of metrics) {
      expect(metric.blankBelowDock).toBeLessThanOrEqual(1);
      expect(metric.dockOverflow).toBeLessThanOrEqual(1);
      expect(metric.composerHorizontalOverflow).toBeLessThanOrEqual(1);
      expect(metric.composerInsideDock).toBe(true);
      expect(metric.inputBarInsideDock).toBe(true);
    }

    await page.setViewportSize({ width: 1280, height: 720 });
    const left = consoles.nth(0);
    const right = consoles.nth(1);
    await left.getByRole("textbox", { name: "Staged input", exact: true }).fill("Left draft stays here");
    await right.getByRole("textbox", { name: "Staged input", exact: true }).fill("Right draft stays here");
    await left.getByRole("button", { name: "Hide staged input", exact: true }).click();
    for (const console of [left, right]) {
      await expect(console.locator(".staged-composer")).toBeHidden();
      await expect(console.getByRole("button", { name: "Staged input", exact: true }))
        .toHaveAttribute("aria-pressed", "false");
    }
    await right.getByRole("button", { name: "Staged input", exact: true }).click();
    await expect(left.getByRole("textbox", { name: "Staged input", exact: true })).toHaveValue("Left draft stays here");
    await expect(right.getByRole("textbox", { name: "Staged input", exact: true })).toHaveValue("Right draft stays here");
    await right.getByRole("button", { name: "Hide staged input", exact: true }).click();

    await page.locator(`.workspace-tab[data-workspace-session-name="${leftSession}"]`).getByRole("tab").click();
    await expect(page.locator(".embedded-console")).toHaveCount(0);
    await expect(page.locator(".staged-composer")).toBeHidden();
    await page.getByRole("button", { name: "Staged input", exact: true }).click();
    await expect(page.getByRole("textbox", { name: "Staged input", exact: true })).toHaveValue("Left draft stays here");
    await page.locator(".workspace-tab[data-workspace-pane-layout-id]").getByRole("tab").click();
    await expect(consoles).toHaveCount(2);
    await expect(left.getByRole("textbox", { name: "Staged input", exact: true })).toHaveValue("Left draft stays here");
    await expect(right.getByRole("textbox", { name: "Staged input", exact: true })).toHaveValue("Right draft stays here");

    await page.locator(`.workspace-tab[data-workspace-session-name="${leftSession}"]`).getByRole("tab").click();
    await page.setViewportSize({ width: 390, height: 844 });
    await page.getByRole("navigation", { name: "Mobile console focus" }).getByRole("button", { name: "Input", exact: true }).click();
    await expect(page.getByRole("textbox", { name: "Staged input", exact: true })).toBeVisible();
    await expect(page.getByRole("button", { name: "Hide staged input", exact: true })).toHaveCount(0);
  });
});

test("desktop pane view headers follow light and dark themes", async ({
  page, request,
}, testInfo) => {
  await withPaneView(page, request, async () => {
    const header = page.locator(".workspace-pane-header");
    const paneToolbar = page.locator(".workspace-pane-leaf-toolbar").first();
    const themeToggle = page.getByRole("button", { name: "Light theme", exact: true }).first();
    const paneSession = paneToolbar.getByRole("combobox");
    await expect(header).toHaveCSS("background-color", "rgba(18, 23, 18, 0.97)");
    await expect(paneToolbar).toHaveCSS("background-color", "rgb(21, 26, 20)");
    await themeToggle.click();
    await expect(page.locator("html")).toHaveAttribute("data-theme", "light");
    await expect(header).toHaveCSS("background-color", "rgb(255, 253, 248)");
    await expect(header).toHaveCSS("color", "rgb(34, 38, 31)");
    await expect(page.locator(".workspace-pane-top-strip")).toHaveCSS("background-color", "rgb(255, 253, 248)");
    await expect(paneToolbar).toHaveCSS("background-color", "rgb(255, 253, 248)");
    await expect(paneSession).toHaveCSS("color", "rgb(34, 38, 31)");
    await expect(paneSession).toHaveCSS("background-color", "rgb(255, 253, 248)");
    await header.getByRole("button", { name: "Rename pane view Input fit" }).click();
    const nameInput = header.getByRole("textbox", { name: "Pane view name" });
    await expect(nameInput).toHaveCSS("color", "rgb(34, 38, 31)");
    await expect(nameInput).toHaveCSS("background-color", "rgb(255, 253, 248)");
    await nameInput.press("Escape");
    await header.getByRole("button", { name: /Navigate/ }).click();
    await expect(header.getByRole("button", { name: /Navigating/ }))
      .toHaveCSS("color", "rgb(8, 122, 112)");
    await page.keyboard.press("Escape");
    await page.screenshot({ path: testInfo.outputPath("pane-view-light.png") });
    await themeToggle.click();
    await expect(page.locator("html")).toHaveAttribute("data-theme", "dark");
    await expect(header).toHaveCSS("background-color", "rgba(18, 23, 18, 0.97)");
    await expect(paneToolbar).toHaveCSS("background-color", "rgb(21, 26, 20)");
    await page.screenshot({ path: testInfo.outputPath("pane-view-dark.png") });
  });
});

for (const orientation of ["horizontal", "vertical"] as const) {
  test("workspace tabs and pane handles drag sessions into panes: " + orientation, async ({
    page, request,
  }, testInfo) => {
    await page.evaluate((value) => localStorage.setItem("muxdeck-desktop-tab-orientation", value), orientation);
    await withPaneView(page, request, async ({ leftSession, rightSession, workspaceId }) => {
      await page.setViewportSize({ width: 1440, height: 900 });
      const originalUrl = page.url();
      const identities = [leftSession, rightSession, sessionName].map(workspaceTmuxIdentity);
      const terminalInputFrames = await trackTerminalInputFrames(page, ["drop"]);
      const leftPane = page.locator('.workspace-pane-leaf[data-pane-id="left"]');
      const rightPane = page.locator('.workspace-pane-leaf[data-pane-id="right"]');
      const leftSelector = leftPane.getByRole("combobox", { name: "Session shown in pane left" });
      const rightSelector = rightPane.getByRole("combobox", { name: "Session shown in pane right" });
      await expect(page.locator(".workspace-pane-screen")).toHaveAttribute("data-desktop-tabs", orientation);
      const spareTab = page.getByRole("tab", { name: new RegExp(`^${sessionName},`) });

      await spareTab.dragTo(leftPane.locator(".terminal-host"));
      await expect(leftSelector).toHaveValue(sessionName);
      await expect(rightSelector).toHaveValue(rightSession);
      await expect(leftSelector).toBeEnabled();
      expect(page.url()).toBe(originalUrl);

      await page.getByRole("button", { name: "Light theme", exact: true }).first().click();
      const handle = leftPane.getByRole("img", { name: `Drag ${sessionName} to another pane` });
      await handle.dragTo(rightPane.locator(".terminal-host"));
      await expect(leftSelector).toHaveValue("");
      await expect(rightSelector).toHaveValue(sessionName);
      await expect(rightSelector).toBeEnabled();
      await expect(page.locator(".workspace-pane-session-drop")).toHaveCount(0);

      await page.getByRole("tab", { name: new RegExp(`^${leftSession},`) })
        .dragTo(leftPane.locator(".workspace-pane-empty"));
      await expect(leftSelector).toHaveValue(leftSession);
      await expect(leftSelector).toBeEnabled();
      expect(await terminalInputFrames()).toBe(0);
      expect([leftSession, rightSession, sessionName].map(workspaceTmuxIdentity)).toEqual(identities);
      await expect.poll(async () => {
        const response = await request.get(`/mux/api/workspaces/${workspaceId}`);
        const workspace = (await response.json()).workspace;
        return { tabs: workspace.tabs, root: workspace.paneLayouts[0].root };
      }).toEqual({
        tabs: [leftSession, rightSession, sessionName],
        root: {
          id: "root-split", kind: "split", direction: "horizontal", ratio: 0.5,
          first: { id: "left", kind: "pane", session: leftSession },
          second: { id: "right", kind: "pane", session: sessionName },
        },
      });
      await page.screenshot({ path: testInfo.outputPath("pane-session-drag-light.png") });
      await page.reload();
      await expect(leftSelector).toHaveValue(leftSession);
      await expect(rightSelector).toHaveValue(sessionName);
    }, [sessionName]);
  });
}

test("workspace pane edge drops preview and persist horizontal and vertical splits", async ({ page, request }, testInfo) => {
  await withPaneView(page, request, async ({ leftSession, rightSession, workspaceId }) => {
    await page.setViewportSize({ width: 1440, height: 1000 });
    const identities = [leftSession, rightSession, sessionName].map(workspaceTmuxIdentity);
    const terminalInputFrames = await trackTerminalInputFrames(page, ["drop"]);
    const rightPane = page.locator('.workspace-pane-leaf[data-pane-id="right"]');
    const tab = page.getByRole("tab", { name: new RegExp(`^${sessionName},`) });
    const source = await tab.boundingBox();
    const target = await rightPane.boundingBox();
    expect(source).not.toBeNull();
    expect(target).not.toBeNull();
    await page.mouse.move(source!.x + source!.width / 2, source!.y + source!.height / 2);
    await page.mouse.down();
    const x = target!.x + target!.width * 0.85;
    const y = target!.y + target!.height / 2;
    await page.mouse.move(x, y, { steps: 10 });
    await page.mouse.move(x + 1, y);
    await expect(rightPane).toHaveAttribute("data-session-drop-region", "right");
    await expect(rightPane.getByRole("status")).toHaveText("Split right");
    expect(await rightPane.locator(".workspace-pane-drop-guides")
      .evaluate((element) => getComputedStyle(element).stroke)).not.toBe("none");
    expect((await rightPane.getByRole("status").boundingBox())!.width).toBeLessThanOrEqual(1);
    const preview = await rightPane.locator(".workspace-pane-drop-preview").boundingBox();
    expect(preview!.width / target!.width).toBeCloseTo(0.5, 1);
    await page.screenshot({ path: testInfo.outputPath("split-right-preview-dark.png") });
    await page.mouse.up();
    await expect(page.locator(".workspace-pane-leaf")).toHaveCount(3);
    await expect(rightPane.getByRole("combobox", { name: "Session shown in pane right" })).toHaveValue(rightSession);
    await expect(rightPane.getByRole("combobox", { name: "Session shown in pane right" })).toBeEnabled();

    await page.getByRole("button", { name: "Light theme", exact: true }).first().click();
    const leftHandle = page.getByRole("img", { name: `Drag ${leftSession} to another pane` });
    const narrowTarget = await rightPane.boundingBox();
    await leftHandle.dragTo(rightPane, { targetPosition: {
      x: narrowTarget!.width / 2, y: narrowTarget!.height * 0.15,
    } });
    await expect(page.locator(".workspace-pane-leaf")).toHaveCount(4);
    await expect(rightPane.getByRole("combobox", { name: "Session shown in pane right" })).toBeEnabled();
    await expect.poll(async () => {
      const response = await request.get(`/mux/api/workspaces/${workspaceId}`);
      return (await response.json()).workspace.paneLayouts[0].root;
    }).toMatchObject({
      kind: "split", direction: "horizontal",
      first: { id: "left", session: null },
      second: {
        kind: "split", direction: "horizontal",
        first: {
          kind: "split", direction: "vertical",
          first: { session: leftSession }, second: { id: "right", session: rightSession },
        },
        second: { session: sessionName },
      },
    });
    expect(await terminalInputFrames()).toBe(0);
    expect([leftSession, rightSession, sessionName].map(workspaceTmuxIdentity)).toEqual(identities);
    await page.screenshot({ path: testInfo.outputPath("directional-splits-light.png") });
    await page.reload();
    await expect(page.locator(".workspace-pane-leaf")).toHaveCount(4);
    await expect(page.locator(".workspace-pane-split-vertical")).toHaveCount(1);
  }, [sessionName]);
});

test("global session pin deduplicates saved, inherited, and future workspaces", async ({
  page,
  request,
}) => {
  const workspaceIds: string[] = [];
  const createWorkspace = async (name: string, tabs: string[]): Promise<string> => {
    const response = await request.post("/mux/api/workspaces", {
      data: {
        name,
        tabs,
        groups: [],
        activeSession: tabs[0] ?? null,
      },
    });
    expect(response.ok()).toBe(true);
    const workspace = (await response.json()).workspace as { id: string };
    workspaceIds.push(workspace.id);
    return workspace.id;
  };
  const workspaceTabs = async (workspaceId: string): Promise<string[]> => {
    const response = await request.get(
      `/mux/api/workspaces/${encodeURIComponent(workspaceId)}`,
    );
    expect(response.ok()).toBe(true);
    return (await response.json()).workspace.tabs as string[];
  };

  try {
    await request.put("/mux/api/session-workspace-pin", {
      data: { session: sessionName, pinned: false },
    });
    const explicitId = await createWorkspace(
      `Global pin explicit ${process.pid}`,
      [sessionName],
    );
    const inheritedId = await createWorkspace(
      `Global pin inherited ${process.pid}`,
      [],
    );

    await page.setViewportSize({ width: 1440, height: 900 });
    await page.goto("/mux/");
    const pin = page.getByRole("button", {
      name: `Pin ${sessionName} to every workspace`,
    });
    await expect(pin).toBeVisible();
    await pin.click();
    await expect(page.getByRole("button", {
      name: `Unpin ${sessionName} from every workspace`,
    })).toBeVisible();

    await expect.poll(() => workspaceTabs(explicitId)).toEqual([sessionName]);
    await expect.poll(() => workspaceTabs(inheritedId)).toEqual([sessionName]);

    const futureId = await createWorkspace(
      `Global pin future ${process.pid}`,
      [],
    );
    await expect.poll(() => workspaceTabs(futureId)).toEqual([sessionName]);

    await page.getByRole("button", {
      name: `Unpin ${sessionName} from every workspace`,
    }).click();
    await expect(page.getByRole("button", {
      name: `Pin ${sessionName} to every workspace`,
    })).toBeVisible();

    await expect.poll(() => workspaceTabs(explicitId)).toEqual([sessionName]);
    await expect.poll(() => workspaceTabs(inheritedId)).toEqual([]);
    await expect.poll(() => workspaceTabs(futureId)).toEqual([]);

    await page.goto(`/mux/session/${encodeURIComponent(sessionName)}`);
    const consolePin = page.getByRole("button", {
      name: `Pin ${sessionName} to every workspace`,
    });
    await expect(consolePin).toBeVisible();
    await consolePin.click();
    await expect(page.getByRole("button", {
      name: `Unpin ${sessionName} from every workspace`,
    })).toBeVisible();
    await expect.poll(() => workspaceTabs(inheritedId)).toEqual([sessionName]);
  } finally {
    await request.put("/mux/api/session-workspace-pin", {
      data: { session: sessionName, pinned: false },
    });
    for (const workspaceId of workspaceIds) {
      await request.delete(`/mux/api/workspaces/${encodeURIComponent(workspaceId)}`);
    }
  }
});

test("desktop quick switcher moves between adjacent saved workspaces in one tab", async ({
  page,
  request,
}, testInfo) => {
  const workspaceIds: string[] = [];
  const createWorkspace = async (name: string, tabs = [sessionName]): Promise<string> => {
    const response = await request.post("/mux/api/workspaces", {
      data: {
        name,
        tabs,
        groups: [],
        activeSession: sessionName,
      },
    });
    expect(response.ok()).toBe(true);
    const workspace = (await response.json()).workspace as { id: string };
    workspaceIds.push(workspace.id);
    return workspace.id;
  };

  const prefix = `Quick switch ${process.pid}`;
  const alphaName = `${prefix} A`;
  const middleName = `${prefix} B`;
  const zuluName = `${prefix} C`;
  const missingSession = `${sessionName}-quick-switch-missing`;

  try {
    execFileSync("tmux", [...tmux, "new-session", "-d", "-s", missingSession, "bash", "--noprofile", "--norc"]);
    await expect.poll(async () => {
      const inventory = await (await request.get("/mux/api/sessions")).json();
      return inventory.sessions.some((session: { name: string }) => session.name === missingSession);
    }).toBe(true);
    execFileSync("tmux", [...tmux, "kill-session", "-t", `=${missingSession}`]);
    await expect.poll(async () => {
      const inventory = await (await request.get("/mux/api/sessions")).json();
      return inventory.recoverableSessions.some((session: { name: string }) => session.name === missingSession);
    }).toBe(true);
    const alphaId = await createWorkspace(alphaName);
    const middleId = await createWorkspace(middleName, [sessionName, missingSession]);
    const zuluId = await createWorkspace(zuluName);

    await page.setViewportSize({ width: 1440, height: 900 });
    await page.goto(
      `/mux/session/${encodeURIComponent(sessionName)}`
        + `?workspace=${encodeURIComponent(middleId)}`
        + `&tab=${encodeURIComponent(sessionName)}`,
    );
    await expect(page.getByTitle(`${middleName} - Saved`)).toBeVisible();

    await page.getByRole("button", {
      name: `Switch to next workspace: ${zuluName}`,
    }).click();
    await expect.poll(() => new URL(page.url()).searchParams.get("workspace"))
      .toBe(zuluId);
    await expect(page.getByTitle(`${zuluName} - Saved`)).toBeVisible();

    await page.getByRole("button", {
      name: `Switch to previous workspace: ${middleName}`,
    }).click();
    await expect.poll(() => new URL(page.url()).searchParams.get("workspace"))
      .toBe(middleId);
    await expect(page.getByTitle(`${middleName} - Saved`)).toBeVisible();

    await page.getByRole("button", { name: "Vertical session tabs", exact: true }).click();
    const workspaceContext = page.getByRole("group", { name: "Workspace status and navigation", exact: true });
    expect((await workspaceContext.boundingBox())!.height).toBeLessThanOrEqual(44);
    await expect(workspaceContext.getByRole("status", { name: "Workspace saved automatically" })).toBeVisible();
    const recreate = workspaceContext.getByRole("button", { name: "Recreate 1 missing shell in this workspace", exact: true });
    await expect(recreate).toHaveAttribute("title", "Recreate 1 missing shell");
    await expect(recreate.locator("strong")).toHaveText("1");
    await expect(recreate.locator("span")).toBeHidden();
    expect((await recreate.boundingBox())!.height).toBe(32);
    await page.screenshot({ path: testInfo.outputPath("compact-saved-workspace-footer-dark.png") });
    await page.getByRole("button", { name: "Light theme", exact: true }).click();
    await expect(recreate).toHaveCSS("background-color", "rgb(255, 253, 248)");
    await page.screenshot({ path: testInfo.outputPath("compact-saved-workspace-footer-light.png") });
    await page.getByRole("button", { name: "Light theme", exact: true }).click();

    await page.getByRole("button", { name: "Choose workspace" }).click();
    const dialog = page.getByRole("dialog", { name: "Switch workspace" });
    await dialog.getByRole("combobox", { name: "Search saved workspaces" })
      .fill(alphaName);
    await dialog.getByRole("option", { name: new RegExp(alphaName) }).click();
    await expect.poll(() => new URL(page.url()).searchParams.get("workspace"))
      .toBe(alphaId);
    await expect(page.getByTitle(`${alphaName} - Saved`)).toBeVisible();
  } finally {
    for (const workspaceId of workspaceIds) {
      await request.delete(`/mux/api/workspaces/${encodeURIComponent(workspaceId)}`);
    }
  }
});

test("desktop side-rail status sort keeps stable order inside both partitions", async ({
  page,
}) => {
  const workingSession = `${sessionName}-sort-working`;
  const idleSession = `${sessionName}-sort-idle`;
  execFileSync("tmux", [
    ...tmux,
    "new-session",
    "-d",
    "-s",
    workingSession,
    "node",
    "-e",
    'process.stdout.write("\\u25c9 Working \\u00b7 697 B esc interrupt\\n");'
      + 'require("node:child_process").spawnSync("/bin/sleep", ["120"], {stdio: "inherit"})',
  ]);
  const workingPane = execFileSync(
    "tmux",
    [...tmux, "list-panes", "-t", `=${workingSession}`, "-F", "#{pane_id}"],
    { encoding: "utf8" },
  ).trim();
  execFileSync("tmux", [
    ...tmux,
    "select-pane",
    "-t",
    workingPane,
    "-T",
    "Stable sort status - GitHub Copilot",
  ]);
  execFileSync("tmux", [
    ...tmux,
    "new-session",
    "-d",
    "-s",
    idleSession,
    "bash",
    "--noprofile",
    "--norc",
  ]);

  try {
    await page.setViewportSize({ width: 1440, height: 900 });
    await page.goto(
      `/mux/session/${encodeURIComponent(workingSession)}`
        + `?tab=${encodeURIComponent(workingSession)}`
        + `&tab=${encodeURIComponent(sessionName)}`
        + `&tab=${encodeURIComponent(idleSession)}`,
    );
    await expect(page.getByRole("tab", {
      name: new RegExp(`${workingSession}, Working`),
    })).toBeVisible();
    await page.getByRole("button", { name: "Vertical session tabs" }).click();

    const sort = page.getByRole("button", {
      name: "Stable sort tabs: non-working first, then working",
    });
    await expect(sort).toBeVisible();
    await expect(sort).toContainText("Non-working first");
    await sort.click();

    await expectRoute(
      page,
      `/mux/session/${workingSession}`,
      [sessionName, idleSession, workingSession],
    );
    await expect(page.locator(".workspace-tab-list [role='tab']")).toHaveCount(3);
    await expect(page.locator(".workspace-tab-list [role='tab']").nth(0))
      .toContainText(sessionName);
    await expect(page.locator(".workspace-tab-list [role='tab']").nth(1))
      .toContainText(idleSession);
    await expect(page.locator(".workspace-tab-list [role='tab']").nth(2))
      .toContainText(workingSession);
  } finally {
    for (const name of [workingSession, idleSession]) {
      try {
        execFileSync("tmux", [...tmux, "kill-session", "-t", `=${name}`], {
          stdio: "ignore",
        });
      } catch {
        // Cleanup stays scoped to this test's disposable tmux server.
      }
    }
  }
});

test("session context edits and copies display title and native name independently without switching the active session", async ({ page, request, context }, testInfo) => {
  const target = `${sessionName}-context-name`;
  const renamed = `${target}-renamed`;
  const updatedTitle = "Lead: ICT follow-ups (sub-minute, drill-down) + Lab fixes, login, retention";
  execFileSync("tmux", [...tmux, "new-session", "-d", "-s", target, "bash", "--noprofile", "--norc"]);
  const identity = (name: string) => execFileSync("tmux",
    [...tmux, "display-message", "-p", "-t", `${name}:0.0`, "#{session_id}:#{pane_id}:#{pane_pid}"], { encoding: "utf8" }).trim();
  const before = identity(target);
  try {
    await context.grantPermissions(["clipboard-read", "clipboard-write"], { origin: E2E_ORIGIN });
    expect((await request.put("/mux/api/session-title", { data: { session: target, title: "Context display title" } })).ok()).toBe(true);
    expect((await request.put("/mux/api/session-tags", { data: { session: target, tags: ["work", "research"] } })).ok()).toBe(true);
    await page.setViewportSize({ width: 1440, height: 900 });
    await page.goto(`/mux/session/${sessionName}?tab=${sessionName}&tab=${target}`);
    await expect(page.locator(".connection-badge")).toContainText("Live");
    let tab = page.getByRole("tab", { name: /Context display title/ });
    await tab.click({ button: "right" });
    const dialog = page.getByRole("dialog", { name: "Move / Nest", exact: true });
    await expect(dialog).toBeVisible();
    const label = dialog.getByRole("button", { name: "Edit tmux session name", exact: true });
    await expect(label).toHaveText(target);
    await dialog.getByRole("button", { name: "Copy tmux session name", exact: true }).click();
    await expect(dialog.getByText("Session name copied", { exact: true })).toBeVisible();
    expect(await page.evaluate(() => navigator.clipboard.readText())).toBe(target);
    await dialog.getByRole("button", { name: "Copy session display title", exact: true }).click();
    expect(await page.evaluate(() => navigator.clipboard.readText())).toBe("Context display title");
    const titleLabel = dialog.getByRole("button", { name: "Edit session display title", exact: true });
    await titleLabel.dblclick();
    let titleInput = dialog.getByRole("textbox", { name: "Session display title", exact: true });
    await expect(titleInput).toBeFocused();
    await expect(titleInput).toHaveValue("Context display title");
    await titleInput.fill("Canceled title");
    await titleInput.press("Escape");
    await expect(dialog).toBeVisible();
    await expect(titleLabel).toHaveText("Context display title");
    await dialog.getByRole("button", { name: "Edit display title", exact: true }).click();
    titleInput = dialog.getByRole("textbox", { name: "Session display title", exact: true });
    await titleInput.fill(updatedTitle);
    await titleInput.press("Enter");
    await expect(titleLabel).toHaveText(updatedTitle);
    await expect(dialog).toBeVisible();
    await expect(label).toHaveText(target);
    const saved = (await (await request.get("/mux/api/sessions")).json()).sessions.find((item: { name: string }) => item.name === target);
    expect(saved.customTitle).toBe(updatedTitle);
    expect(saved.tags).toEqual(["work", "research"]);
    expect(identity(target)).toBe(before);
    await dialog.getByRole("button", { name: "Copy session display title", exact: true }).click();
    expect(await page.evaluate(() => navigator.clipboard.readText())).toBe(updatedTitle);
    tab = page.getByRole("tab", { name: /Lead: ICT follow-ups/ });
    await dialog.getByRole("button", { name: "Rename tmux session inline", exact: true }).click();
    const input = dialog.getByRole("textbox", { name: "Tmux session name", exact: true });
    await expect(input).toHaveValue(target);
    await input.fill(renamed);
    await page.screenshot({ path: testInfo.outputPath("inline-session-name-edit.png") });
    await input.press("Enter");
    await expect(dialog).toBeHidden();
    await expectRoute(page, `/mux/session/${sessionName}`, [sessionName, renamed]);
    expect(identity(renamed)).toBe(before);
    await expect(tab).toHaveAttribute("aria-selected", "false");
    await tab.click({ button: "right" });
    await expect(label).toHaveText(renamed);
    await dialog.getByRole("button", { name: "Copy tmux session name", exact: true }).click();
    await expect(dialog.getByText("Session name copied", { exact: true })).toBeVisible();
    expect(await page.evaluate(() => navigator.clipboard.readText())).toBe(renamed);
    await expect(titleLabel).toHaveText(updatedTitle);
    await dialog.getByRole("button", { name: "Copy session display title", exact: true }).click();
    expect(await page.evaluate(() => navigator.clipboard.readText())).toBe(updatedTitle);
    if (await page.locator("html").getAttribute("data-theme") !== "light") {
      await page.evaluate(() => window.dispatchEvent(new Event("muxdeck:toggle-theme")));
    }
    await expect(page.locator("html")).toHaveAttribute("data-theme", "light");
    await page.screenshot({ path: testInfo.outputPath("session-context-title-and-name-light.png") });
    await dialog.getByRole("button", { name: "Edit display title", exact: true }).click();
    await dialog.getByRole("textbox", { name: "Session display title", exact: true }).fill("");
    await dialog.getByRole("button", { name: "Save session display title", exact: true }).click();
    await expect(titleLabel).toHaveText("No display title");
    await expect(dialog.getByRole("button", { name: "Copy session display title", exact: true })).toBeDisabled();
    await expect(label).toHaveText(renamed);
    expect(identity(renamed)).toBe(before);
    await dialog.getByRole("button", { name: "Close session placement", exact: true }).click();
  } finally {
    const live = execFileSync("tmux", [...tmux, "list-sessions", "-F", "#{session_name}"], { encoding: "utf8" }).trim().split("\n");
    for (const name of [target, renamed]) if (live.includes(name)) execFileSync("tmux", [...tmux, "kill-session", "-t", `=${name}`]);
  }
});

test("desktop Move / Nest transfers a session and deduplicates existing destinations", async ({
  page,
  request,
}) => {
  const helperSession = `${sessionName}-workspace-transfer`;
  const workspaceIds: string[] = [];
  const createWorkspace = async (
    name: string,
    tabs: string[],
    activeSession: string | null,
  ): Promise<string> => {
    const response = await request.post("/mux/api/workspaces", {
      data: { name, tabs, groups: [], activeSession },
    });
    expect(response.ok()).toBe(true);
    const workspace = (await response.json()).workspace as { id: string };
    workspaceIds.push(workspace.id);
    return workspace.id;
  };
  const workspaceTabs = async (workspaceId: string): Promise<string[]> => {
    const response = await request.get(
      `/mux/api/workspaces/${encodeURIComponent(workspaceId)}`,
    );
    expect(response.ok()).toBe(true);
    return (await response.json()).workspace.tabs as string[];
  };

  try {
    await request.put("/mux/api/session-workspace-pin", {
      data: { session: sessionName, pinned: false },
    });
    execFileSync("tmux", [
      ...tmux,
      "new-session",
      "-d",
      "-s",
      helperSession,
      "bash",
      "--noprofile",
      "--norc",
    ]);

    const sourceName = `Transfer source ${process.pid}`;
    const copyName = `Transfer copy ${process.pid}`;
    const existingName = `Transfer existing ${process.pid}`;
    const sourceId = await createWorkspace(
      sourceName,
      [sessionName, helperSession],
      sessionName,
    );
    const copyId = await createWorkspace(copyName, [], null);
    const existingId = await createWorkspace(existingName, [sessionName], sessionName);

    await page.setViewportSize({ width: 1440, height: 900 });
    await page.goto(
      `/mux/session/${encodeURIComponent(sessionName)}`
        + `?workspace=${encodeURIComponent(sourceId)}`
        + `&tab=${encodeURIComponent(sessionName)}`
        + `&tab=${encodeURIComponent(helperSession)}`,
    );
    const transferButton = page.getByRole("button", {
      name: `Move or nest ${sessionName}`,
    });
    await expect(transferButton).toBeVisible();
    await transferButton.click();

    const dialog = page.getByRole("dialog", { name: "Move / Nest", exact: true });
    await expect(dialog).toBeVisible();
    for (let attempt = 0; attempt < 2; attempt++) {
      if (attempt > 0) await transferButton.click();
      await dialog.getByRole("combobox", { name: "Destination workspace" }).selectOption(copyId);
      await dialog.getByRole("button", { name: "Copy", exact: true }).click();
      await dialog.getByRole("button", { name: "Copy here", exact: true }).click();
      await expect(dialog).toBeHidden();
      await expect.poll(() => workspaceTabs(copyId)).toEqual([sessionName]);
      await expect.poll(() => workspaceTabs(sourceId)).toEqual([sessionName, helperSession]);
    }
    await transferButton.click();
    await dialog.getByRole("combobox", { name: "Destination workspace" }).selectOption(existingId);
    await dialog.getByRole("button", { name: "Move here", exact: true }).click();
    await expect(dialog).toBeHidden();
    await expectRoute(
      page,
      `/mux/session/${helperSession}`,
      [helperSession],
      { workspace: sourceId },
    );
    await expect.poll(() => workspaceTabs(sourceId)).toEqual([helperSession]);
    await expect.poll(() => workspaceTabs(existingId)).toEqual([sessionName]);
  } finally {
    for (const workspaceId of workspaceIds) {
      await request.delete(`/mux/api/workspaces/${encodeURIComponent(workspaceId)}`);
    }
    try {
      execFileSync("tmux", [...tmux, "kill-session", "-t", `=${helperSession}`]);
    } catch {
      // Cleanup stays scoped to the helper session on this test's disposable socket.
    }
  }
});

test("desktop link shelf scopes common, workspace, and session links", async ({
  page,
  request,
}) => {
  const firstName = `Link shelf one ${process.pid}`;
  const secondName = `Link shelf two ${process.pid}`;
  const helperSession = `${sessionName}-link-shelf`;
  const workspaceIds: string[] = [];

  const createWorkspace = async (name: string): Promise<string> => {
    const response = await request.post("/mux/api/workspaces", {
      data: {
        name,
        tabs: [sessionName, helperSession],
        groups: [],
        activeSession: sessionName,
      },
    });
    expect(response.ok()).toBe(true);
    const body = await response.json();
    return body.workspace.id as string;
  };

  try {
    execFileSync("tmux", [
      ...tmux,
      "new-session",
      "-d",
      "-s",
      helperSession,
      "bash",
      "--noprofile",
      "--norc",
    ]);
    const resetCommon = await request.put("/mux/api/workspace-quick-links", {
      data: { links: [] },
    });
    expect(resetCommon.ok()).toBe(true);
    for (const name of [sessionName, helperSession]) {
      const resetSession = await request.put(
        `/mux/api/sessions/${encodeURIComponent(name)}/quick-links`,
        { data: { links: [] } },
      );
      expect(resetSession.ok()).toBe(true);
    }
    workspaceIds.push(await createWorkspace(firstName));
    workspaceIds.push(await createWorkspace(secondName));

    await page.setViewportSize({ width: 1440, height: 900 });
    await page.goto(
      `/mux/session/${encodeURIComponent(sessionName)}`
      + `?workspace=${encodeURIComponent(workspaceIds[0])}`
      + `&tab=${encodeURIComponent(sessionName)}`
      + `&tab=${encodeURIComponent(helperSession)}`,
    );
    await expect(page.getByRole("status", { name: "Workspace saved automatically" }))
      .toBeVisible();

    const commonRegion = page.getByRole("region", { name: "Common quick links" });
    const workspaceRegion = page.getByRole("region", { name: "Workspace quick links" });
    const sessionRegion = page.getByRole("region", { name: "Session quick links" });
    const consoleToolbar = page.getByRole("group", { name: "Console bars" });
    const tabsToggle = consoleToolbar.getByRole("button", {
      name: "Session tabs",
      exact: true,
    });
    await expect(commonRegion).toBeVisible();
    await expect(workspaceRegion).toContainText(firstName);
    await expect(sessionRegion).toContainText(sessionName);
    await expect(consoleToolbar.getByRole("region", { name: "Common quick links" }))
      .toBeVisible();
    await expect(consoleToolbar.getByRole("region", { name: "Workspace quick links" }))
      .toBeVisible();
    await expect(consoleToolbar.getByRole("region", { name: "Session quick links" }))
      .toBeVisible();
    const commonBox = await commonRegion.boundingBox();
    const workspaceBox = await workspaceRegion.boundingBox();
    const sessionBox = await sessionRegion.boundingBox();
    const tabsBox = await tabsToggle.boundingBox();
    expect(commonBox).not.toBeNull();
    expect(workspaceBox).not.toBeNull();
    expect(sessionBox).not.toBeNull();
    expect(tabsBox).not.toBeNull();
    expect(commonBox!.x).toBeLessThan(workspaceBox!.x);
    expect(workspaceBox!.x).toBeLessThan(sessionBox!.x);
    expect(Math.abs(commonBox!.y - workspaceBox!.y)).toBeLessThan(1);
    expect(Math.abs(workspaceBox!.y - sessionBox!.y)).toBeLessThan(1);
    expect(Math.abs(
      commonBox!.y + commonBox!.height / 2
      - (tabsBox!.y + tabsBox!.height / 2),
    )).toBeLessThan(1);

    await page.setViewportSize({ width: 800, height: 700 });
    const narrowToolbarBox = await consoleToolbar.boundingBox();
    const narrowWorkspaceBox = await workspaceRegion.boundingBox();
    const narrowSessionBox = await sessionRegion.boundingBox();
    expect(narrowToolbarBox).not.toBeNull();
    expect(narrowWorkspaceBox).not.toBeNull();
    expect(narrowSessionBox).not.toBeNull();
    expect(narrowWorkspaceBox!.x + narrowWorkspaceBox!.width)
      .toBeLessThanOrEqual(narrowToolbarBox!.x + narrowToolbarBox!.width + 1);
    expect(narrowSessionBox!.x + narrowSessionBox!.width)
      .toBeLessThanOrEqual(narrowToolbarBox!.x + narrowToolbarBox!.width + 1);
    // The compact toolbar scrolls horizontally to keep every action accessible.
    const narrowFocusButton = consoleToolbar.getByRole("button", {
      name: "Enter desktop terminal focus",
    });
    await narrowFocusButton.scrollIntoViewIfNeeded();
    const narrowFocusBox = await narrowFocusButton.boundingBox();
    expect(narrowFocusBox).not.toBeNull();
    expect(narrowFocusBox!.x + narrowFocusBox!.width)
      .toBeLessThanOrEqual(narrowToolbarBox!.x + narrowToolbarBox!.width + 1);
    await page.setViewportSize({ width: 1440, height: 900 });

    await tabsToggle.click();
    await expect(tabsToggle).toHaveAttribute("aria-pressed", "false");
    await expect(page.locator('nav[aria-label="Session workspace"]'))
      .not.toBeVisible();
    await expect(commonRegion).toBeVisible();
    await expect(workspaceRegion).toBeVisible();
    await expect(sessionRegion).toBeVisible();
    await tabsToggle.click();
    await expect(tabsToggle).toHaveAttribute("aria-pressed", "true");

    await commonRegion.getByRole("button", {
      name: "Manage common quick links",
    }).click();
    const commonDialog = page.getByRole("dialog", { name: "Manage Common links" });
    await commonDialog.getByRole("textbox", { name: "Title (optional)" }).fill("Team runbook");
    await commonDialog.getByRole("textbox", { name: "URL" })
      .fill("docs.example.test/runbook");
    await commonDialog.getByRole("button", { name: "Add to shelf" }).click();
    await expect(commonRegion.getByRole("link", { name: "Team runbook" })).toBeVisible();
    await expect(commonDialog.getByRole("button", { name: "Save links" })).toHaveCount(0);
    await commonDialog.getByRole("textbox", { name: "URL" }).fill("docs.example.test/reference");
    await commonDialog.getByRole("button", { name: "Add to shelf" }).click();
    await expect(commonRegion.getByRole("link", { name: "https://docs.example.test/reference" })).toBeVisible();
    const untitled = await (await request.get("/mux/api/workspace-quick-links")).json();
    expect(untitled.links[1].label).toBe("");
    await commonDialog.getByRole("button", { name: "Move https://docs.example.test/reference up" }).click();
    await expect(commonRegion.getByRole("link").first()).toHaveAttribute("href", "https://docs.example.test/reference");
    await commonDialog.getByRole("button", { name: "Done" }).click();
    const commonLink = commonRegion.getByRole("link", { name: "Team runbook" });
    await expect(commonLink).toHaveAttribute("href", "https://docs.example.test/runbook");
    await expect(commonLink).toHaveAttribute("target", "_blank");
    await expect(commonLink).toHaveAttribute("rel", "noreferrer");

    await workspaceRegion.getByRole("button", {
      name: "Manage workspace quick links",
    }).click();
    const workspaceDialog = page.getByRole("dialog", {
      name: `Manage ${firstName} links`,
    });
    await workspaceDialog.getByRole("textbox", { name: "Title (optional)" }).fill("Launch ticket");
    await workspaceDialog.getByRole("textbox", { name: "URL" })
      .fill("https://issues.example.test/launch");
    await workspaceDialog.getByRole("button", { name: "Add to shelf" }).click();
    await workspaceDialog.getByRole("button", { name: "Done" }).click();
    await expect(workspaceRegion.getByRole("link", { name: "Launch ticket" })).toBeVisible();

    await sessionRegion.getByRole("button", {
      name: "Manage session quick links",
    }).click();
    const sessionDialog = page.getByRole("dialog", {
      name: `Manage ${sessionName} links`,
    });
    await sessionDialog.getByRole("textbox", { name: "Title (optional)" }).fill("Agent trace");
    await sessionDialog.getByRole("textbox", { name: "URL" })
      .fill("https://traces.example.test/current");
    await sessionDialog.getByRole("button", { name: "Add to shelf" }).click();
    await sessionDialog.getByRole("button", { name: "Done" }).click();
    await expect(sessionRegion.getByRole("link", { name: "Agent trace" })).toBeVisible();

    await page.reload({ waitUntil: "domcontentloaded" });
    await expect(commonRegion.getByRole("link").first()).toHaveAttribute("href", "https://docs.example.test/reference");
    await commonRegion.getByRole("button", { name: "Manage common quick links" }).click();
    const editDialog = page.getByRole("dialog", { name: "Manage Common links" });
    await editDialog.getByRole("button", { name: "Edit https://docs.example.test/reference" }).click();
    await editDialog.getByRole("textbox", { name: "Title (optional)" }).fill("Reference");
    await editDialog.getByRole("textbox", { name: "URL" }).fill("https://docs.example.test/reference/latest");
    await editDialog.getByRole("button", { name: "Update link" }).click();
    await expect(commonRegion.getByRole("link", { name: "Reference" })).toHaveAttribute("href", "https://docs.example.test/reference/latest");
    await editDialog.getByRole("button", { name: "Done" }).click();
    await expect(page.getByRole("region", { name: "Common quick links" })
      .getByRole("link", { name: "Team runbook" })).toBeVisible();
    await expect(page.getByRole("region", { name: "Workspace quick links" })
      .getByRole("link", { name: "Launch ticket" })).toBeVisible();
    await expect(page.getByRole("region", { name: "Session quick links" })
      .getByRole("link", { name: "Agent trace" })).toBeVisible();

    await page.getByRole("button", { name: "Vertical session tabs" }).click();
    const verticalCommonBox = await commonRegion.boundingBox();
    const verticalWorkspaceBox = await workspaceRegion.boundingBox();
    const verticalSessionBox = await sessionRegion.boundingBox();
    expect(verticalCommonBox).not.toBeNull();
    expect(verticalWorkspaceBox).not.toBeNull();
    expect(verticalSessionBox).not.toBeNull();
    expect(verticalCommonBox!.x).toBeLessThan(verticalWorkspaceBox!.x);
    expect(verticalWorkspaceBox!.x).toBeLessThan(verticalSessionBox!.x);
    expect(Math.abs(verticalCommonBox!.y - verticalWorkspaceBox!.y)).toBeLessThan(1);
    expect(Math.abs(verticalWorkspaceBox!.y - verticalSessionBox!.y)).toBeLessThan(1);

    await page.goto(
      `/mux/session/${encodeURIComponent(sessionName)}`
      + `?workspace=${encodeURIComponent(workspaceIds[1])}`
      + `&tab=${encodeURIComponent(sessionName)}`
      + `&tab=${encodeURIComponent(helperSession)}`,
    );
    const secondCommonRegion = page.getByRole("region", { name: "Common quick links" });
    const secondWorkspaceRegion = page.getByRole("region", { name: "Workspace quick links" });
    await expect(secondCommonRegion.getByRole("link", { name: "Team runbook" })).toBeVisible();
    await expect(secondWorkspaceRegion).toContainText(secondName);
    await expect(secondWorkspaceRegion).toContainText("No links yet");
    await expect(secondWorkspaceRegion.getByRole("link", { name: "Launch ticket" }))
      .toHaveCount(0);
    await expect(page.getByRole("region", { name: "Session quick links" })
      .getByRole("link", { name: "Agent trace" })).toBeVisible();

    await page.getByRole("tab", {
      name: new RegExp(`^${helperSession},`),
    }).click();
    const helperSessionRegion = page.getByRole("region", { name: "Session quick links" });
    await expect(helperSessionRegion).toContainText(helperSession);
    await expect(helperSessionRegion).toContainText("No links yet");
    await expect(helperSessionRegion.getByRole("link", { name: "Agent trace" }))
      .toHaveCount(0);

    await page.getByRole("tab", {
      name: new RegExp(`^${sessionName},`),
    }).click();
    await expect(page.getByRole("region", { name: "Session quick links" })
      .getByRole("link", { name: "Agent trace" })).toBeVisible();

    await page.goto(
      `/mux/session/${encodeURIComponent(sessionName)}`
      + `?tab=${encodeURIComponent(sessionName)}`
      + `&tab=${encodeURIComponent(helperSession)}`,
    );
    await expect(page.getByRole("region", { name: "Common quick links" })
      .getByRole("link", { name: "Team runbook" })).toBeVisible();
    const temporaryRegion = page.getByRole("region", { name: "Workspace quick links" });
    await expect(temporaryRegion).toContainText("Save workspace to add links");
    await expect(temporaryRegion.getByRole("button", {
      name: "Manage workspace quick links",
    })).toBeDisabled();
    await expect(page.getByRole("region", { name: "Session quick links" })
      .getByRole("link", { name: "Agent trace" })).toBeVisible();

    await page.goto(
      `/mux/session/${encodeURIComponent(sessionName)}`
      + `?workspace=${encodeURIComponent(workspaceIds[0])}`
      + `&tab=${encodeURIComponent(sessionName)}`
      + `&tab=${encodeURIComponent(helperSession)}`,
    );
    const firstWorkspaceRegion = page.getByRole("region", { name: "Workspace quick links" });
    await firstWorkspaceRegion.getByRole("button", {
      name: "Manage workspace quick links",
    }).click();
    const removeDialog = page.getByRole("dialog", {
      name: `Manage ${firstName} links`,
    });
    await removeDialog.getByRole("button", { name: "Remove Launch ticket" }).click();
    await removeDialog.getByRole("button", { name: "Done" }).click();
    await expect(firstWorkspaceRegion.getByRole("link", { name: "Launch ticket" }))
      .toHaveCount(0);
  } finally {
    try {
      await request.put("/mux/api/workspace-quick-links", { data: { links: [] } });
    } catch {
      // Keep global test state clean after a failed assertion.
    }
    for (const name of [sessionName, helperSession]) {
      try {
        await request.put(
          `/mux/api/sessions/${encodeURIComponent(name)}/quick-links`,
          { data: { links: [] } },
        );
      } catch {
        // Keep per-session test state clean while the helper session is live.
      }
    }
    for (const workspaceId of workspaceIds) {
      try {
        await request.delete(`/mux/api/workspaces/${encodeURIComponent(workspaceId)}`);
      } catch {
        // Keep workspace cleanup scoped to records created by this test.
      }
    }
    try {
      execFileSync("tmux", [...tmux, "kill-session", "-t", `=${helperSession}`], {
        stdio: "ignore",
      });
    } catch {
      // Cleanup stays scoped to the helper session on this test's disposable socket.
    }
  }
});

test("focus sticky notes open all three scopes alongside the terminal", async ({ page, request }, testInfo) => {
  const workspaceName = `Focus notes ${process.pid}`;
  const response = await request.post("/mux/api/workspaces", {
    data: { name: workspaceName, tabs: [sessionName], groups: [], activeSession: sessionName },
  });
  expect(response.ok()).toBe(true);
  const workspaceId = (await response.json()).workspace.id as string;
  const notes = [
    { scope: "common", title: "Common", path: "/mux/api/common-note", content: "Focus common note" },
    { scope: "workspace", title: workspaceName, path: `/mux/api/workspaces/${workspaceId}/note`, content: "Focus workspace note" },
    { scope: "session", title: sessionName, path: `/mux/api/sessions/${encodeURIComponent(sessionName)}/note`, content: "Focus session note" },
  ];
  try {
    for (const note of notes) {
      expect((await request.put(note.path, { data: { note: note.content } })).ok()).toBe(true);
    }
    await page.setViewportSize({ width: 1440, height: 900 });
    await page.goto(`/mux/session/${encodeURIComponent(sessionName)}?workspace=${workspaceId}&tab=${encodeURIComponent(sessionName)}`);
    await expect(page.locator(".connection-badge")).toContainText("Live");
    await page.getByRole("textbox", { name: "Staged input" }).fill("Focus notes preserve this terminal draft");
    const terminalInputFrames = await trackTerminalInputFrames(page);
    const shell = page.locator(".console-shell");
    const enterFocus = page.getByRole("button", { name: "Enter desktop terminal focus" });
    const exitFocus = page.getByRole("button", { name: "Exit desktop terminal focus" });
    const cards = page.locator(".desktop-focus-notes-panel");
    await enterFocus.click();
    const showNotes = page.getByRole("button", { name: "Show sticky note shortcuts" });
    await expect(showNotes).toHaveText("Notes");
    await expect(showNotes).toHaveAttribute("aria-expanded", "false");
    await showNotes.click();
    await expect(cards.getByRole("region", { name: "Sticky notes" })).toBeVisible();
    await expect(cards.getByRole("button", { name: "Edit common note" })).toBeFocused();
    await page.screenshot({ path: testInfo.outputPath("focus-sticky-notes-dark.png") });

    for (const note of notes) {
      await cards.getByRole("button", { name: `Edit ${note.scope} note` }).click();
      const editor = page.getByRole("dialog", { name: note.title });
      await expect(editor).not.toHaveAttribute("aria-modal", "true");
      const draft = editor.getByRole("textbox", { name: "Note" });
      await expect(draft).toHaveValue(note.content);
      await draft.fill(`${note.content} saved from Focus`);
      await expect(editor.getByRole("status")).toHaveText("Saved");
      await expect(shell).toHaveAttribute("data-desktop-focus", "true");
      await editor.getByRole("button", { name: "Done" }).click();
      await expect(editor).toBeHidden();
      await expect(cards).toBeVisible();
      expect((await (await request.get(note.path)).json()).note).toBe(`${note.content} saved from Focus`);
    }

    await cards.getByRole("button", { name: "Edit common note" }).click();
    const commonEditor = page.getByRole("dialog", { name: "Common" });
    await page.getByRole("button", { name: "Hide sticky note shortcuts" }).click();
    await expect(cards).toBeHidden();
    await expect(commonEditor.getByRole("textbox", { name: "Note" })).toHaveValue("Focus common note saved from Focus");
    await exitFocus.click();
    await expect(commonEditor).toBeVisible();
    await expect(page.getByRole("textbox", { name: "Staged input" })).toHaveValue("Focus notes preserve this terminal draft");
    await commonEditor.getByRole("button", { name: "Done" }).click();
    await page.getByRole("button", { name: "Light theme", exact: true }).click();
    await page.setViewportSize({ width: 760, height: 900 });
    await enterFocus.click();
    await expect(showNotes).toHaveAttribute("aria-expanded", "false");
    await showNotes.click();
    await expect(cards).toBeInViewport();
    for (const note of notes) {
      await expect(cards.getByRole("button", { name: `Edit ${note.scope} note` })).toBeInViewport();
      await expect(cards.getByText(note.scope === "common" ? "Common" : note.scope === "workspace" ? "Workspace" : "Session", { exact: true })).toBeVisible();
    }
    await page.screenshot({ path: testInfo.outputPath("focus-sticky-notes-light.png") });
    expect(await terminalInputFrames()).toBe(0);
  } finally {
    await request.delete(`/mux/api/workspaces/${workspaceId}`);
  }
});

test("desktop sticky notes autosave and remain isolated by scope", async ({
  page,
  request,
}) => {
  const firstWorkspaceName = `Notes workspace one ${process.pid}`;
  const secondWorkspaceName = `Notes workspace two ${process.pid}`;
  const helperSession = `${sessionName}-sticky-notes`;
  const workspaceIds: string[] = [];

  const createWorkspace = async (name: string): Promise<string> => {
    const response = await request.post("/mux/api/workspaces", {
      data: {
        name,
        tabs: [sessionName, helperSession],
        groups: [],
        activeSession: sessionName,
      },
    });
    expect(response.ok()).toBe(true);
    return (await response.json()).workspace.id as string;
  };

  const saveNote = async (
    buttonName: string,
    dialogName: string,
    note: string,
  ): Promise<void> => {
    await page.getByRole("button", { name: buttonName }).click();
    const dialog = page.getByRole("dialog", { name: dialogName });
    const textarea = dialog.getByRole("textbox", { name: "Note" });
    await textarea.fill(note);
    await expect(dialog.getByRole("status")).toContainText("Waiting to save");
    await expect(dialog.getByRole("status")).toHaveText("Saved");
    await dialog.getByRole("button", { name: "Done" }).click();
    await expect(dialog).toBeHidden();
  };

  try {
    execFileSync("tmux", [
      ...tmux,
      "new-session",
      "-d",
      "-s",
      helperSession,
      "bash",
      "--noprofile",
      "--norc",
    ]);
    expect((await request.put("/mux/api/common-note", {
      data: { note: "" },
    })).ok()).toBe(true);
    for (const name of [sessionName, helperSession]) {
      expect((await request.put(
        `/mux/api/sessions/${encodeURIComponent(name)}/note`,
        { data: { note: "" } },
      )).ok()).toBe(true);
    }
    workspaceIds.push(await createWorkspace(firstWorkspaceName));
    workspaceIds.push(await createWorkspace(secondWorkspaceName));

    const firstWorkspaceUrl = (
      `/mux/session/${encodeURIComponent(sessionName)}`
      + `?workspace=${encodeURIComponent(workspaceIds[0])}`
      + `&tab=${encodeURIComponent(sessionName)}`
      + `&tab=${encodeURIComponent(helperSession)}`
    );
    await page.setViewportSize({ width: 1440, height: 900 });
    await page.goto(firstWorkspaceUrl);
    await expect(page.getByRole("status", { name: "Workspace saved automatically" }))
      .toBeVisible();

    const noteRegion = page.getByRole("region", { name: "Sticky notes" });
    await expect(noteRegion).toBeVisible();
    const commonCard = noteRegion.getByRole("button", { name: "Add common note" });
    const workspaceCard = noteRegion.getByRole("button", { name: "Add workspace note" });
    const sessionCard = noteRegion.getByRole("button", { name: "Add session note" });
    const actionCluster = page.locator(".console-actions");
    const cardBoxes = await Promise.all([
      commonCard.boundingBox(),
      workspaceCard.boundingBox(),
      sessionCard.boundingBox(),
    ]);
    const notesBox = await noteRegion.boundingBox();
    const actionsBox = await actionCluster.boundingBox();
    expect(cardBoxes.every(Boolean)).toBe(true);
    expect(notesBox).not.toBeNull();
    expect(actionsBox).not.toBeNull();
    expect(cardBoxes[0]!.x).toBeLessThan(cardBoxes[1]!.x);
    expect(cardBoxes[1]!.x).toBeLessThan(cardBoxes[2]!.x);
    // The action cluster can wrap below the widget row on desktop.
    if (notesBox!.y + notesBox!.height > actionsBox!.y + 1) {
      expect(notesBox!.x + notesBox!.width).toBeLessThanOrEqual(actionsBox!.x + 1);
    }

    // Cards that outgrow the rail spill out of its start edge and cover the
    // session identity, so check both boundaries at a squeezed and a roomy
    // header width.
    for (const width of [1440, 2048]) {
      await page.setViewportSize({ width, height: 900 });
      const identityBox = await page.locator(".console-identity").boundingBox();
      const railBox = await noteRegion.boundingBox();
      const boxes = await Promise.all([
        commonCard.boundingBox(),
        workspaceCard.boundingBox(),
        sessionCard.boundingBox(),
      ]);
      expect(identityBox).not.toBeNull();
      expect(railBox).not.toBeNull();
      for (const box of boxes) {
        expect(box).not.toBeNull();
        expect(box!.x).toBeGreaterThanOrEqual(identityBox!.x + identityBox!.width);
        expect(box!.x).toBeGreaterThanOrEqual(railBox!.x - 1);
        expect(box!.x + box!.width).toBeLessThanOrEqual(railBox!.x + railBox!.width + 1);
      }
    }
    await page.setViewportSize({ width: 1440, height: 900 });

    await saveNote("Add common note", "Common", "Shared release checklist");
    await saveNote("Add workspace note", firstWorkspaceName, "First workspace plan");
    await saveNote("Add session note", sessionName, "Primary session handoff");
    await page.reload({ waitUntil: "domcontentloaded" });
    await expect(noteRegion.getByRole("button", { name: "Edit common note" }))
      .toContainText("Shared release checklist");
    await expect(noteRegion.getByRole("button", { name: "Edit workspace note" }))
      .toContainText("First workspace plan");
    await expect(noteRegion.getByRole("button", { name: "Edit session note" }))
      .toContainText("Primary session handoff");
    await page.screenshot({ path: "artifacts/scoped-sticky-notes-desktop.png" });

    // The compact actions fit a laptop; squeeze them further to exercise the
    // fallback panel and verify it restores the full labels and previews.
    await page.setViewportSize({ width: 672, height: 900 });
    const trayToggle = page.getByRole("button", { name: /Show all console controls/ });
    await expect(trayToggle).toBeVisible();
    await trayToggle.click();
    const tray = page.getByRole("group", { name: "All console controls" });
    await expect(tray).toBeVisible();
    for (const control of ["Fit active", "Scrollback", "Metadata"]) {
      await expect(tray.getByRole("button", { name: control })).toBeVisible();
    }
    await expect(tray.getByRole("button", { name: "Edit common note" }))
      .toContainText("Shared release checklist");
    await expect(tray.getByRole("button", { name: "Show host metrics" })).toBeVisible();
    await page.screenshot({ path: "artifacts/console-header-tray.png" });
    await page.keyboard.press("Escape");
    await expect(page.getByRole("group", { name: "All console controls" }))
      .toHaveCount(0);
    await expect(trayToggle).toBeFocused();
    await page.setViewportSize({ width: 1440, height: 900 });
    await noteRegion.getByRole("button", { name: "Edit workspace note" }).click();
    const persistedEditor = page.getByRole("dialog", { name: firstWorkspaceName });
    await expect(persistedEditor).toHaveClass(/floating/);
    await expect(persistedEditor).not.toHaveClass(/modal/);
    await expect(persistedEditor.getByRole("button", { name: /Float|Dock/ }))
      .toHaveCount(0);
    await expect(persistedEditor.getByRole("textbox", { name: "Note" }))
      .toHaveValue("First workspace plan");
    await expect(persistedEditor).toHaveCSS("opacity", "1");
    await expect(persistedEditor).toHaveCSS("background-color", "rgb(23, 40, 39)");
    await page.screenshot({
      path: "artifacts/scoped-sticky-note-editor.png",
      animations: "disabled",
    });
    const initialEditorBox = await persistedEditor.boundingBox();
    // The editor grew three more corner handles; this drag shrinks it toward the
    // fixed top-left corner, so it belongs to the bottom-right one.
    const noteResizeHandle = persistedEditor.getByRole("button", {
      name: "Resize workspace note window from bottom right corner",
    });
    const resizeHandleBox = await noteResizeHandle.boundingBox();
    expect(initialEditorBox).not.toBeNull();
    expect(resizeHandleBox).not.toBeNull();
    await page.mouse.move(
      resizeHandleBox!.x + resizeHandleBox!.width / 2,
      resizeHandleBox!.y + resizeHandleBox!.height / 2,
    );
    await page.mouse.down();
    await page.mouse.move(
      resizeHandleBox!.x + resizeHandleBox!.width / 2 - 150,
      resizeHandleBox!.y + resizeHandleBox!.height / 2 - 140,
      { steps: 4 },
    );
    await page.mouse.up();
    const resizedEditorBox = await persistedEditor.boundingBox();
    expect(resizedEditorBox).not.toBeNull();
    expect(resizedEditorBox!.width).toBeLessThan(initialEditorBox!.width - 100);
    expect(resizedEditorBox!.height).toBeLessThan(initialEditorBox!.height - 100);
    expect(resizedEditorBox!.width).toBeGreaterThanOrEqual(220);
    expect(resizedEditorBox!.height).toBeGreaterThanOrEqual(168);
    await expect(page.locator("html")).not.toHaveClass(/scoped-note-resizing/);
    await persistedEditor.screenshot({
      path: "artifacts/scoped-sticky-note-editor-resized.png",
      animations: "disabled",
    });

    await noteRegion.getByRole("button", { name: "Hide workspace note" }).click();
    await expect(persistedEditor).toBeHidden();
    await noteRegion.getByRole("button", { name: "Edit workspace note" }).click();
    await expect(persistedEditor).toBeVisible();
    await expect.poll(async () => {
      const restoredBox = await persistedEditor.boundingBox();
      return restoredBox && {
        width: Math.round(restoredBox.width),
        height: Math.round(restoredBox.height),
      };
    }).toEqual({
      width: Math.round(resizedEditorBox!.width),
      height: Math.round(resizedEditorBox!.height),
    });
    await noteRegion.getByRole("button", { name: "Hide workspace note" }).click();
    await expect(persistedEditor).toBeHidden();

    await page.goto(
      `/mux/session/${encodeURIComponent(sessionName)}`
      + `?workspace=${encodeURIComponent(workspaceIds[1])}`
      + `&tab=${encodeURIComponent(sessionName)}`
      + `&tab=${encodeURIComponent(helperSession)}`,
    );
    await expect(noteRegion.getByRole("button", { name: "Edit common note" }))
      .toContainText("Shared release checklist");
    await expect(noteRegion.getByRole("button", { name: "Add workspace note" }))
      .toContainText("Add note");
    await expect(noteRegion.getByRole("button", { name: "Edit session note" }))
      .toContainText("Primary session handoff");

    await page.getByRole("tab", {
      name: new RegExp(`^${helperSession},`),
    }).press("Enter");
    await expectRoute(
      page,
      `/mux/session/${helperSession}`,
      [sessionName, helperSession],
      { workspace: workspaceIds[1] },
    );
    await expect(noteRegion.getByRole("button", { name: "Add session note" }))
      .toContainText("Add note");
    await expect(noteRegion.getByRole("button", { name: "Edit common note" }))
      .toContainText("Shared release checklist");

    await page.goto(
      `/mux/session/${encodeURIComponent(helperSession)}`
      + `?tab=${encodeURIComponent(sessionName)}`
      + `&tab=${encodeURIComponent(helperSession)}`,
    );
    await expect(noteRegion.getByRole("button", { name: "Add workspace note" }))
      .toBeDisabled();
    await expect(noteRegion.getByRole("button", { name: "Add workspace note" }))
      .toContainText("Save workspace first");
    await expect(noteRegion.getByRole("button", { name: "Edit common note" }))
      .toContainText("Shared release checklist");

    await noteRegion.getByRole("button", { name: "Edit common note" }).click();
    const clearDialog = page.getByRole("dialog", { name: "Common" });
    await clearDialog.getByRole("button", { name: "Clear" }).click();
    await clearDialog.getByRole("button", { name: "Done" }).click();
    await expect(noteRegion.getByRole("button", { name: "Add common note" }))
      .toContainText("Add note");
    expect(await (await request.get("/mux/api/common-note")).json()).toMatchObject({
      note: "",
    });

    await page.setViewportSize({ width: 800, height: 700 });
    await expect(noteRegion).toBeVisible();
    expect(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth))
      .toBe(true);
    await page.setViewportSize({ width: 390, height: 844 });
    await expect(noteRegion).toBeHidden();
  } finally {
    try {
      await request.put("/mux/api/common-note", { data: { note: "" } });
    } catch {
      // Keep global note state clean after a failed assertion.
    }
    for (const name of [sessionName, helperSession]) {
      try {
        await request.put(
          `/mux/api/sessions/${encodeURIComponent(name)}/note`,
          { data: { note: "" } },
        );
      } catch {
        // Keep per-session note cleanup scoped to live disposable sessions.
      }
    }
    for (const workspaceId of workspaceIds) {
      try {
        await request.delete(`/mux/api/workspaces/${encodeURIComponent(workspaceId)}`);
      } catch {
        // Keep workspace cleanup scoped to records created by this test.
      }
    }
    try {
      execFileSync("tmux", [...tmux, "kill-session", "-t", `=${helperSession}`], {
        stdio: "ignore",
      });
    } catch {
      // Cleanup stays scoped to the helper session on this test's disposable socket.
    }
  }
});

test("desktop workspace timer floats, pins, persists, and alarms", async ({
  page,
  request,
}) => {
  const helperSession = `${sessionName}-workspace-timer`;
  const workspaceName = `Timer workspace ${process.pid}`;
  let workspaceId = "";

  try {
    execFileSync("tmux", [
      ...tmux,
      "new-session",
      "-d",
      "-s",
      helperSession,
      "bash",
      "--noprofile",
      "--norc",
    ]);
    const response = await request.post("/mux/api/workspaces", {
      data: {
        name: workspaceName,
        tabs: [sessionName, helperSession],
        groups: [],
        activeSession: sessionName,
      },
    });
    expect(response.ok()).toBe(true);
    workspaceId = (await response.json()).workspace.id as string;

    await page.setViewportSize({ width: 1440, height: 900 });
    await page.goto(
      `/mux/session/${encodeURIComponent(sessionName)}`
      + `?workspace=${encodeURIComponent(workspaceId)}`
      + `&tab=${encodeURIComponent(sessionName)}`
      + `&tab=${encodeURIComponent(helperSession)}`,
    );
    const card = page.getByRole("button", { name: "Show workspace timer" });
    await expect(card).toBeVisible();
    await expect(card).toContainText("25:00");
    const actionsBox = await page.locator(".console-actions").boundingBox();
    expect(actionsBox).not.toBeNull();
    expect(actionsBox!.x + actionsBox!.width).toBeLessThanOrEqual(1441);
    await card.click();

    const timer = page.getByRole("dialog", { name: "Timer" });
    await expect(timer).toBeVisible();
    await expect(timer).not.toHaveAttribute("aria-modal", "true");
    await timer.getByRole("spinbutton", { name: "Countdown minutes" }).fill("0");
    await timer.getByRole("spinbutton", { name: "Countdown seconds" }).fill("1");
    await timer.getByRole("button", { name: "Pin workspace timer" }).click();

    const titleStrip = timer.getByLabel("Move workspace timer window");
    const initialBox = await timer.boundingBox();
    expect(initialBox).not.toBeNull();
    await titleStrip.press("ArrowRight");
    await expect.poll(async () => (await timer.boundingBox())?.x)
      .toBeCloseTo(initialBox!.x + 12, 0);

    await timer.getByRole("button", { name: "Start" }).click();
    await expect(timer.getByRole("timer")).toHaveText("TIME'S UP", {
      timeout: 4_000,
    });
    await expect(page).toHaveTitle(/^\[TIMER\] /);

    await page.getByRole("tab", {
      name: new RegExp(`^${helperSession},`),
    }).click();
    await expectRoute(
      page,
      `/mux/session/${helperSession}`,
      [sessionName, helperSession],
      { workspace: workspaceId },
    );
    await expect(timer).toBeVisible();
    await expect(timer).toHaveAttribute("data-pinned", "true");
    await expect(page).toHaveTitle(new RegExp(`^\\[TIMER\\] ${workspaceName}`));

    await page.reload({ waitUntil: "domcontentloaded" });
    await expect(timer).toBeVisible();
    await expect(timer.getByRole("timer")).toHaveText("TIME'S UP");
    await page.screenshot({
      path: "artifacts/workspace-timer-desktop.png",
      animations: "disabled",
    });
    await timer.getByRole("button", { name: "Dismiss alarm" }).click();
    await expect(page).not.toHaveTitle(/^\[TIMER\] /);

    await page.setViewportSize({ width: 390, height: 844 });
    await expect(card).toBeHidden();
    await expect(timer).toBeHidden();
  } finally {
    if (workspaceId) {
      try {
        await request.delete(`/mux/api/workspaces/${encodeURIComponent(workspaceId)}`);
      } catch {
        // Cleanup stays scoped to the disposable workspace created by this test.
      }
    }
    try {
      execFileSync("tmux", [...tmux, "kill-session", "-t", `=${helperSession}`], {
        stdio: "ignore",
      });
    } catch {
      // Cleanup stays scoped to the helper session on the disposable test socket.
    }
  }
});

test("desktop Host Pulse samples the server and persists its pinned workspace panel", async ({
  page,
  request,
}) => {
  const helperSession = `${sessionName}-host-pulse`;
  const workspaceName = `Host pulse workspace ${process.pid}`;
  let workspaceId = "";

  try {
    execFileSync("tmux", [
      ...tmux,
      "new-session",
      "-d",
      "-s",
      helperSession,
      "bash",
      "--noprofile",
      "--norc",
    ]);
    const response = await request.post("/mux/api/workspaces", {
      data: {
        name: workspaceName,
        tabs: [sessionName, helperSession],
        groups: [],
        activeSession: sessionName,
      },
    });
    expect(response.ok()).toBe(true);
    workspaceId = (await response.json()).workspace.id as string;

    await page.setViewportSize({ width: 1440, height: 900 });
    await page.goto(
      `/mux/session/${encodeURIComponent(sessionName)}`
      + `?workspace=${encodeURIComponent(workspaceId)}`
      + `&tab=${encodeURIComponent(sessionName)}`
      + `&tab=${encodeURIComponent(helperSession)}`,
    );
    const card = page.locator(".host-pulse-card");
    await expect(card).toBeVisible();
    await expect(card).toContainText("MEMORY");
    await expect(card).toContainText("DISK");
    await expect(card).toContainText(/\d+%/, { timeout: 10_000 });
    await card.click();

    const pulse = page.getByRole("dialog", { name: "Host Pulse" });
    await expect(pulse).toBeVisible();
    await expect(pulse.getByText("LOAD AVERAGE")).toBeVisible();
    await expect(pulse.locator(".host-pulse-details").getByText("AVAILABLE")).toBeVisible();
    await expect(pulse.getByText("SWAP")).toBeVisible();
    const disk = pulse.getByRole("region", { name: "Disk usage" });
    await expect(disk.getByText("USED / TOTAL")).toBeVisible();
    await expect(disk.getByText("AVAILABLE")).toBeVisible();
    const diskMeter = disk.getByRole("meter", { name: "Disk usage for /" });
    await expect(diskMeter).toHaveAttribute("aria-valuenow", /^\d+(\.\d+)?$/);
    expect(await disk.evaluate((element) => element.scrollWidth <= element.clientWidth)).toBe(true);
    const network = pulse.getByRole("region", { name: "Network bandwidth" });
    await expect(network.getByText("↓ DOWNLOAD")).toBeVisible();
    await expect(network.getByText("↑ UPLOAD")).toBeVisible();
    await expect(network.locator("output").first()).toContainText(/\d+(\.\d+)? [KMGT]?B\/s/);
    await expect(network.locator("output").last()).toContainText(/\d+(\.\d+)? [KMGT]?B\/s/);
    await expect(network.getByRole("img", { name: /Download and upload history/ })).toBeVisible();
    expect(await network.evaluate((element) => element.scrollWidth <= element.clientWidth)).toBe(true);
    await network.scrollIntoViewIfNeeded();
    await pulse.screenshot({ path: "artifacts/host-pulse-network-dark.png", animations: "disabled" });
    const themeToggle = page.getByRole("button", { name: "Light theme", exact: true });
    await themeToggle.click();
    await expect(page.locator("html")).toHaveAttribute("data-theme", "light");
    await pulse.screenshot({ path: "artifacts/host-pulse-network-light.png", animations: "disabled" });
    await themeToggle.click();
    await pulse.getByRole("button", { name: "Details" }).click();
    const cores = pulse.getByRole("region", { name: "Per-core CPU utilization" });
    await expect(cores).toBeVisible();
    await expect(cores.getByLabel(/^CPU core 0:/)).toBeVisible();
    const pressure = pulse.getByRole("region", { name: "Memory and swap pressure" });
    await expect(pressure.getByText("PSI SOME")).toBeVisible();
    await expect(pressure.getByText("PSI FULL")).toBeVisible();
    await expect(pressure.getByText("SWAP USED")).toBeVisible();
    await expect(pressure.getByText("ACTIVE SWAP I/O")).toBeVisible();
    await pulse.getByRole("button", { name: "1 H" }).click();
    await expect(pulse.getByRole("button", { name: "1 H" }))
      .toHaveAttribute("aria-pressed", "true");
    await expect(pulse.getByRole("button", { name: "Details" }))
      .toHaveAttribute("aria-pressed", "true");
    await pulse.getByRole("button", { name: "Pin Host Pulse" }).click();
    await pulse.getByRole("button", { name: "Pause Host Pulse live updates" }).click();

    const initialBox = await pulse.boundingBox();
    expect(initialBox).not.toBeNull();
    await pulse.getByLabel("Move Host Pulse window").press("ArrowLeft");
    await pulse.getByRole("button", { name: "Resize Host Pulse window" })
      .press("ArrowLeft");
    await expect.poll(async () => (await pulse.boundingBox())?.x)
      .toBeCloseTo(initialBox!.x - 12, 0);
    await expect.poll(async () => (await pulse.boundingBox())?.width)
      .toBeCloseTo(initialBox!.width - 12, 0);

    await page.getByRole("tab", {
      name: new RegExp(`^${helperSession},`),
    }).click();
    await expectRoute(
      page,
      `/mux/session/${helperSession}`,
      [sessionName, helperSession],
      { workspace: workspaceId },
    );
    await expect(pulse).toBeVisible();
    await expect(pulse).toHaveAttribute("data-pinned", "true");

    await page.reload({ waitUntil: "domcontentloaded" });
    await expect(pulse).toBeVisible();
    await expect(pulse.getByRole("button", { name: "1 H" }))
      .toHaveAttribute("aria-pressed", "true");
    await expect(pulse.getByRole("button", { name: "Resume Host Pulse live updates" }))
      .toBeVisible();
    await page.screenshot({
      path: "artifacts/host-pulse-desktop.png",
      animations: "disabled",
    });

    await page.setViewportSize({ width: 390, height: 844 });
    await expect(card).toBeHidden();
    await expect(pulse).toBeHidden();
  } finally {
    if (workspaceId) {
      try {
        await request.delete(`/mux/api/workspaces/${encodeURIComponent(workspaceId)}`);
      } catch {
        // Cleanup stays scoped to the disposable workspace created by this test.
      }
    }
    try {
      execFileSync("tmux", [...tmux, "kill-session", "-t", `=${helperSession}`], {
        stdio: "ignore",
      });
    } catch {
      // Cleanup stays scoped to the helper session on the disposable test socket.
    }
  }
});

test("snippet tree persists and stages exact input from cards and lists", async ({ page }) => {
  const snippetCommand = "printf 'SNIPPET_E2E_OK\\n'";
  await page.setViewportSize({ width: 390, height: 844 });
  await page.goto("/mux/");
  await page.getByRole("button", { name: "Snippets", exact: true }).click();
  await expect(page).toHaveURL("/mux/snippets");

  const libraryControls = page.getByLabel("Snippet library controls");
  await libraryControls.getByRole("button", { name: "New folder", exact: true }).click();
  await page.getByRole("textbox", { name: "Name" }).fill("Shared prompts");
  await page.getByRole("button", { name: "Save", exact: true }).click();
  await page.getByRole("button", { name: "Open folder Shared prompts" }).click();
  await libraryControls.getByRole("button", { name: "New snippet", exact: true }).click();
  await page.getByRole("textbox", { name: "Name" }).fill("E2E status");
  const snippetEditor = page.getByRole("textbox", { name: "Snippet text" });
  await expect(snippetEditor).toHaveCSS("font-size", "16px");
  await snippetEditor.fill(snippetCommand);
  await page.getByRole("button", { name: "Save", exact: true }).click();
  await expect(page.getByRole("button", { name: "Edit snippet E2E status" })).toBeVisible();

  await page.reload();
  await page.getByRole("button", { name: "Open folder Shared prompts" }).click();
  await expect(page.getByRole("button", { name: "Edit snippet E2E status" })).toBeVisible();
  expect(await page.evaluate(() => document.documentElement.scrollWidth <= window.innerWidth)).toBe(true);
  await page.screenshot({ path: "artifacts/snippets-mobile.png", fullPage: true });

  await page.getByRole("button", { name: "Sessions", exact: true }).click();
  await expect(page).toHaveURL("/mux/");
  await page.getByRole("button", { name: `Use snippet with ${sessionName}` }).click();
  await page.getByRole("searchbox", { name: "Search all snippets" }).fill("E2E status");
  await page.getByRole("button", { name: "Preview snippet E2E status" }).click();
  await page.screenshot({ path: "artifacts/snippet-picker-mobile.png" });
  await expect(page.getByRole("button", { name: "Insert", exact: true })).toBeVisible();
  await page.getByRole("button", { name: "Insert", exact: true }).click();

  await expectRoute(page, `/mux/session/${sessionName}`, [sessionName]);
  let stagedInput = page.getByRole("textbox", { name: "Staged input" });
  await expect(stagedInput).toHaveValue(snippetCommand);
  expect(execFileSync("tmux", [...tmux, "capture-pane", "-p", "-t", paneId], { encoding: "utf8" }))
    .not.toContain("SNIPPET_E2E_OK");
  await expect(page.getByRole("button", { name: "Send + Enter" })).toBeEnabled({ timeout: 10_000 });
  await page.getByRole("button", { name: "Send + Enter" }).click();
  await expect.poll(() => execFileSync(
    "tmux",
    [...tmux, "capture-pane", "-p", "-t", paneId],
    { encoding: "utf8" },
  )).toContain("SNIPPET_E2E_OK");

  await page.getByRole("button", { name: "Terminal", exact: true }).click();
  await page.getByRole("button", { name: "Back to sessions" }).click();
  await page.getByRole("button", { name: "List", exact: true }).click();
  await page.setViewportSize({ width: 320, height: 700 });
  expect(await page.evaluate(() => document.documentElement.scrollWidth <= window.innerWidth)).toBe(true);
  const rowSnippet = page.getByRole("button", { name: `Use snippet with ${sessionName}` });
  await expect(rowSnippet.locator("xpath=ancestor::article[contains(@class, 'session-row')]")).toBeVisible();
  await rowSnippet.click();
  await page.getByRole("searchbox", { name: "Search all snippets" }).fill("E2E status");
  await page.getByRole("button", { name: "Preview snippet E2E status" }).click();
  await page.getByRole("button", { name: "Insert", exact: true }).click();
  stagedInput = page.getByRole("textbox", { name: "Staged input" });
  await expect(stagedInput).toHaveValue(snippetCommand);
  expect(await page.evaluate(() => document.documentElement.scrollWidth <= window.innerWidth)).toBe(true);

  await expect(page.getByRole("button", { name: "Insert snippet into staged input" }))
    .toBeHidden();
  await page.setViewportSize({ width: 1440, height: 900 });
  const directSnippet = page.getByRole("button", {
    name: "Insert snippet into staged input",
  });
  await expect(directSnippet).toBeVisible();
  await stagedInput.fill("alpha omega");
  await stagedInput.evaluate((element) => {
    const textarea = element as HTMLTextAreaElement;
    textarea.focus();
    textarea.setSelectionRange(6, 11);
  });
  await directSnippet.click();
  await page.getByRole("searchbox", { name: "Search all snippets" }).fill("E2E status");
  await page.getByRole("button", { name: "Preview snippet E2E status" }).click();
  await page.getByRole("button", { name: "Insert", exact: true }).click();
  await expect(stagedInput).toHaveValue(`alpha ${snippetCommand}`);
  await expect(stagedInput).toBeFocused();
});

test("mobile ignored sessions persist collapsed and remain recoverable", async ({ page, request }) => {
  await page.setViewportSize({ width: 320, height: 700 });
  let restored = false;

  try {
    await page.goto("/mux/");
    const ignoredSection = page.locator("details.ignored-section");
    const ignoredSummary = ignoredSection.locator("summary");
    const antigravityFilter = page.getByRole("button", { name: "Antigravity", exact: true });
    await expect(antigravityFilter).toBeVisible();
    expect(await antigravityFilter.evaluate((button) => button.scrollWidth <= button.clientWidth)).toBe(true);
    await expect(ignoredSection).toBeVisible();
    await expect(ignoredSection).not.toHaveAttribute("open", "");
    await expect(ignoredSection.locator(".ignored-section-count")).toHaveText("0");

    const ignoreButton = page.getByRole("button", { name: `Ignore ${sessionName}` });
    await expect(ignoreButton).toBeVisible();
    await expect(ignoreButton).toHaveAttribute("aria-pressed", "false");

    const ignoreButtonBox = await ignoreButton.boundingBox();
    expect(ignoreButtonBox?.width).toBeGreaterThanOrEqual(44 - CSS_PIXEL_TOLERANCE);
    expect(ignoreButtonBox?.height).toBeGreaterThanOrEqual(44 - CSS_PIXEL_TOLERANCE);
    await ignoreButton.click();

    await expect(ignoredSection).toBeVisible();
    await expect(ignoredSection).not.toHaveAttribute("open", "");
    await expect(ignoredSummary).toContainText("Ignored");
    await expect(ignoredSection.locator(".ignored-section-count")).toHaveText("1");
    await expect(page.getByText("0 starred / 0 filtered / 1 ignored")).toBeVisible();
    await expect(ignoredSection.getByRole("button", { name: `Open ${sessionName}` }))
      .toBeHidden();
    await expect(ignoredSection.locator(".session-ignore-toggle")).toBeEnabled();
    expect(await page.evaluate(() => document.documentElement.scrollWidth <= window.innerWidth))
      .toBe(true);

    await page.reload({ waitUntil: "domcontentloaded" });
    await expect(ignoredSection).toBeVisible();
    await expect(ignoredSection).not.toHaveAttribute("open", "");
    await expect(ignoredSection.locator(".ignored-section-count")).toHaveText("1");
    await expect(page.getByText("0 starred / 0 filtered / 1 ignored")).toBeVisible();
    expect(await page.evaluate(() => document.documentElement.scrollWidth <= window.innerWidth))
      .toBe(true);

    const summaryBox = await ignoredSummary.boundingBox();
    expect(summaryBox?.height).toBeGreaterThanOrEqual(44);
    await ignoredSummary.click();
    await expect(ignoredSection).toHaveAttribute("open", "");
    const ignoredSectionBox = await ignoredSection.boundingBox();
    const ignoredGridBox = await ignoredSection.locator(".session-grid").boundingBox();
    expect(ignoredSectionBox).not.toBeNull();
    expect(ignoredGridBox).not.toBeNull();
    expect(ignoredGridBox!.x).toBeGreaterThan(ignoredSectionBox!.x);
    expect(ignoredGridBox!.x + ignoredGridBox!.width)
      .toBeLessThanOrEqual(ignoredSectionBox!.x + ignoredSectionBox!.width);
    const restoreButton = ignoredSection.getByRole("button", {
      name: `Remove ${sessionName} from ignored`,
    });
    await expect(restoreButton).toBeVisible();
    await restoreButton.click();

    await expect(ignoredSection).toBeVisible();
    await expect(ignoredSection.locator(".ignored-section-count")).toHaveText("0");
    await expect(page.getByText("0 starred / 1 filtered / 0 ignored")).toBeVisible();
    const restoredIgnoreButton = page.getByRole("button", { name: `Ignore ${sessionName}` });
    await expect(restoredIgnoreButton).toBeEnabled();
    await expect(restoredIgnoreButton).toHaveAttribute("aria-pressed", "false");
    expect(await page.evaluate(() => document.documentElement.scrollWidth <= window.innerWidth))
      .toBe(true);
    restored = true;
  } finally {
    if (!restored) {
      await request.put("/mux/api/session-ignored", {
        data: { session: sessionName, ignored: false },
      });
    }
  }
});

test("mobile dashboard manages memoranda and sends acknowledged staged input", async ({ page }) => {
  test.setTimeout(90_000);
  await page.setViewportSize({ width: 390, height: 844 });
  const browserErrors: string[] = [];
  let terminalSocketCount = 0;
  let terminalInputFrameCount = 0;
  const terminalHistoryActions: string[] = [];
  page.on("console", (message) => {
    if (message.type() === "error") browserErrors.push(message.text());
  });
  page.on("websocket", (socket) => {
    if (!socket.url().includes("/ws/terminal")) return;
    terminalSocketCount += 1;
    socket.on("framesent", ({ payload }) => {
      let isResize = false;
      let isHistory = false;
      if (typeof payload === "string") {
        try {
          const message = JSON.parse(payload) as { type?: string; action?: string };
          isResize = message.type === "resize";
          isHistory = message.type === "history";
          if (isHistory && message.action) terminalHistoryActions.push(message.action);
        } catch {
          // Plain strings are terminal input, just like binary frames.
        }
      }
      if (!isResize && !isHistory) terminalInputFrameCount += 1;
    });
  });

  await page.goto("/mux/");
  await expect(page.getByRole("heading", { name: "Muxdeck", exact: true })).toBeVisible();
  await expect(page.locator(".session-card").first()).toBeVisible();
  await expect.poll(() => page.locator(".session-card").count()).toBe(1);
  await expect(page.getByRole("link", { name: `Open ${sessionName} in new window` })).toHaveCSS("height", "44px");
  expect(await page.evaluate(() => document.documentElement.scrollWidth <= window.innerWidth)).toBe(true);
  await page.screenshot({ path: "artifacts/dashboard-mobile.png", fullPage: true });

  await page.getByRole("button", { name: "Claude", exact: true }).click();
  await expect(page.getByRole("heading", { name: "No matching sessions" })).toBeVisible();
  await page.getByRole("button", { name: "Grok", exact: true }).click();
  await expect(page).toHaveURL(/\?kind=grok$/);
  await expect(page.getByRole("heading", { name: "No matching sessions" })).toBeVisible();
  await page.getByRole("button", { name: "Copilot", exact: true }).click();
  await expect(page).toHaveURL(/\?kind=copilot$/);
  await expect(page.getByRole("heading", { name: "No matching sessions" })).toBeVisible();
  await page.getByRole("button", { name: "Antigravity", exact: true }).click();
  await expect(page).toHaveURL(/\?kind=agy$/);
  expect(await page.evaluate(() => document.documentElement.scrollWidth <= window.innerWidth))
    .toBe(true);
  await page.getByRole("button", { name: "shells", exact: true }).click();
  await expect(page.getByRole("button", { name: `Open ${sessionName}` })).toBeVisible();
  await page.getByRole("button", { name: "all", exact: true }).click();

  const memoOnlyTmuxBefore = workspaceTmuxSnapshot(sessionName);
  const cardMemoButton = page.getByRole("button", { name: `Manage memoranda for ${sessionName}` });
  await cardMemoButton.click();
  await expect(page).toHaveURL(/\/mux\/$/);
  let memoDialog = page.getByRole("dialog", { name: "Memo" });
  await expect(memoDialog).toBeVisible();
  const addMessage = memoDialog.getByRole("textbox", { name: "New memo" });
  await expect(addMessage).toHaveCSS("font-size", "16px");
  await addMessage.fill(originalQueuedCommand);
  const addForm = addMessage.locator("xpath=ancestor::form");
  await addForm.getByRole("button", { name: "Queue next" }).click();
  await addForm.getByRole("button", { name: "Save memo" }).click();
  await expect(memoDialog.locator(".mq-message-text")).toHaveText(originalQueuedCommand);
  await expect(memoDialog.getByText("Queued · 01")).toBeVisible();
  await memoDialog.getByRole("button", { name: "Close memo" }).click();
  const queuedCardMemoButton = page.getByRole("button", {
    name: `Manage memoranda for ${sessionName}, 1 queued`,
  });
  await expect(queuedCardMemoButton.locator("span")).toHaveText("Q1", { timeout: 10_000 });
  expect(workspaceTmuxSnapshot(sessionName)).toBe(memoOnlyTmuxBefore);

  await page.getByRole("button", { name: "List", exact: true }).click();
  await expect(page.getByRole("button", { name: "List", exact: true })).toHaveAttribute(
    "aria-pressed",
    "true",
  );
  await expect(page.locator(".session-row")).toHaveCount(1);
  const rowMemoButton = page.getByRole("button", {
    name: `Manage memoranda for ${sessionName}, 1 queued`,
  });
  await rowMemoButton.click();
  await expect(page).toHaveURL(/\/mux\/\?view=list$/);
  memoDialog = page.getByRole("dialog", { name: "Memo" });
  await expect(memoDialog).toBeVisible();
  await expect(memoDialog).toHaveAttribute("aria-busy", "false", { timeout: 10_000 });
  await expect(memoDialog.locator(".mq-message-text")).toHaveText(originalQueuedCommand);
  await memoDialog.getByRole("button", { name: "Edit", exact: true }).click();
  const editMessage = memoDialog.getByRole("textbox", { name: "Edit memo 1" });
  await expect(editMessage).toHaveCSS("font-size", "16px");
  await editMessage.fill(editedQueuedCommand);
  await memoDialog.getByRole("button", { name: "Save", exact: true }).click();
  await expect(memoDialog.locator(".mq-message-text")).toHaveText(editedQueuedCommand);
  await memoDialog.getByRole("button", { name: "Close memo" }).click();
  expect(workspaceTmuxSnapshot(sessionName)).toBe(memoOnlyTmuxBefore);
  await page.screenshot({ path: "artifacts/dashboard-mobile-list.png", fullPage: true });
  await page.getByRole("button", { name: "Group State / attention" }).click();
  await expect(page.locator(".state-group-header").getByRole("heading", { name: "Other" })).toBeVisible();
  await page.screenshot({ path: "artifacts/dashboard-mobile-state-groups.png", fullPage: true });
  await page.getByRole("button", { name: "Cards" }).click();

  await page.getByLabel("Find a session").fill(sessionName);
  await page.getByRole("button", { name: `Add ${sessionName} to starred` }).click();
  await expect(page.getByRole("heading", { name: "Starred" })).toBeVisible();
  await page.getByRole("button", { name: `Remove ${sessionName} from starred` }).click();
  await expect(page.getByRole("heading", { name: "Starred" })).toBeHidden();
  await page.getByRole("button", { name: `Add ${sessionName} to starred` }).click();
  await expect(page.getByRole("heading", { name: "Starred" })).toBeVisible();
  await page.getByRole("button", { name: `Edit title and tags for ${sessionName}` }).click();
  await page.getByRole("textbox", { name: "Human title" }).fill("Browser E2E");
  await page.getByRole("button", { name: "Save details" }).click();
  await expect(page.getByRole("button", { name: "Open Browser E2E" })).toBeVisible();
  await page.getByRole("button", { name: "Open Browser E2E" }).click();
  await expect(page.locator(".connection-badge")).toContainText("Live", { timeout: 10_000 });
  const mobileFocus = page.getByRole("navigation", { name: "Mobile console focus" });
  const mobileTerminalMode = mobileFocus.getByRole("button", { name: "Terminal", exact: true });
  const mobileInputMode = mobileFocus.locator(".mobile-console-focus-button.input");
  await expect(mobileTerminalMode).toHaveAttribute("aria-pressed", "true");
  await mobileInputMode.click();
  await expect(mobileInputMode).toHaveAttribute("aria-pressed", "true");
  await expect(page.getByRole("button", { name: "Raw terminal keyboard" })).toBeEnabled();
  let stagedInput = page.getByRole("textbox", { name: "Staged input" });
  await expect(stagedInput).toBeVisible();
  await expect(stagedInput).toHaveCSS("font-size", "16px");

  await page.getByRole("button", { name: "Edit title and tags" }).click();
  await page.getByRole("textbox", { name: "Human title" }).fill("Console E2E");
  await page.getByRole("button", { name: "Save details" }).click();
  await mobileTerminalMode.click();
  await expect(page.getByRole("heading", { name: "Console E2E" })).toBeVisible();
  await mobileInputMode.click();

  const retainedCommand = "for i in $(seq 1 100); do echo BROWSER_E2E_OK_$i; done";
  await stagedInput.fill(retainedCommand);
  await expect.poll(() => page.evaluate(
    (key) => window.localStorage.getItem(key),
    `muxdeck-terminal-draft:${sessionName}`,
  )).toBe(retainedCommand);
  await page.reload({ waitUntil: "domcontentloaded" });
  await expect(mobileTerminalMode).toHaveAttribute("aria-pressed", "true");
  await mobileInputMode.click();
  stagedInput = page.getByRole("textbox", { name: "Staged input" });
  await expect(stagedInput).toBeVisible();
  await expect(stagedInput).toHaveValue(retainedCommand);
  const sendWithEnter = page.getByRole("button", { name: "Send + Enter" });
  await expect(sendWithEnter).toBeEnabled({ timeout: 10_000 });
  await expect(sendWithEnter).toHaveAttribute("aria-keyshortcuts", "Shift+Enter");
  await stagedInput.press("Shift+Enter");
  await expect(stagedInput).toHaveValue("");
  await expect(page.locator(".composer-status")).toContainText("Written once to the attached tmux PTY");
  await expect.poll(() => page.evaluate(
    (key) => window.localStorage.getItem(key),
    `muxdeck-terminal-draft:${sessionName}`,
  )).toBeNull();

  await expect.poll(() => {
    return execFileSync("tmux", [...tmux, "capture-pane", "-p", "-t", paneId], { encoding: "utf8" });
  }).toContain("BROWSER_E2E_OK_100");

  await mobileTerminalMode.click();
  const terminalControls = page.getByRole("navigation", { name: "Terminal view controls" });
  const rawPageUp = terminalControls.getByRole("button", {
    name: "Raw terminal Page Up",
  });
  const rawPageDown = terminalControls.getByRole("button", {
    name: "Raw terminal Page Down",
  });
  const tmuxPageUp = terminalControls.getByRole("button", {
    name: "Tmux Page Up",
  });
  const tmuxPageDown = terminalControls.getByRole("button", {
    name: "Tmux Page Down",
  });
  const returnToLive = terminalControls.getByRole("button", {
    name: "Return to live terminal",
  });
  await expect(terminalControls).toBeVisible();
  await expect(page.getByRole("group", { name: "Terminal input shortcuts" })).toBeHidden();
  const shell = page.locator(".console-shell");
  await expect(shell).toHaveAttribute("data-scroll-agent", "shells");
  await expect(shell).toHaveAttribute("data-scroll-mode", "tmux");
  await expect(tmuxPageUp).toHaveClass(/preferred-scroll-control/);
  await expect(tmuxPageDown).toHaveClass(/preferred-scroll-control/);
  await expect(rawPageUp).not.toHaveClass(/preferred-scroll-control/);
  await expect(rawPageDown).not.toHaveClass(/preferred-scroll-control/);
  const portraitRailButtons = terminalControls.getByRole("button");
  await expect(portraitRailButtons).toHaveCount(12);
  // Browser scrolling can round offsets while button bounds remain fractional.
  const scrollRoundingTolerance = 1;
  for (const direction of ["Up", "Down"]) {
    const appLine = terminalControls.getByRole("button", { name: `Application Scroll ${direction}` });
    await expect(appLine).toBeVisible();
    await expect(appLine).toBeEnabled();
    await expect(appLine).toHaveAttribute("title", /wheel settings/);
  }
  for (const button of await portraitRailButtons.all()) {
    await button.scrollIntoViewIfNeeded();
    const box = await button.boundingBox();
    expect(box).not.toBeNull();
    expect(box!.width).toBeGreaterThanOrEqual(44);
    expect(box!.height).toBeGreaterThanOrEqual(44);
    expect(box!.x).toBeGreaterThanOrEqual(-scrollRoundingTolerance);
    expect(box!.x + box!.width).toBeLessThanOrEqual(390 + scrollRoundingTolerance);
  }
  expect(await terminalControls.evaluate((element) => (
    element.scrollWidth > element.clientWidth
  ))).toBe(true);
  const historyPaneFormat = (format: string) => execFileSync(
    "tmux",
    [...tmux, "display-message", "-p", "-t", paneId, format],
    { encoding: "utf8" },
  ).trim();
  const inputFramesBeforeControls = terminalInputFrameCount;
  const historyFramesBefore = terminalHistoryActions.length;
  const terminalKeyboardTarget = page.locator(".terminal-host .xterm-helper-textarea");
  await terminalKeyboardTarget.focus();
  await expect(terminalKeyboardTarget).toBeFocused();

  await rawPageUp.click();
  await expect(terminalKeyboardTarget).toBeFocused();
  await expect(shell).toHaveAttribute("data-scroll-mode", "tmux");
  await expect(rawPageUp).not.toHaveClass(/preferred-scroll-control/);
  await expect(rawPageDown).not.toHaveClass(/preferred-scroll-control/);
  await rawPageDown.click();
  await expect(terminalKeyboardTarget).toBeFocused();

  await expect.poll(() => terminalInputFrameCount).toBe(inputFramesBeforeControls + 2);
  expect(terminalHistoryActions.slice(historyFramesBefore)).toEqual([]);
  await expect.poll(() => historyPaneFormat("#{pane_in_mode}")).toBe("0");
  const inputFramesAfterRawControls = terminalInputFrameCount;

  await tmuxPageUp.click();
  await expect(terminalKeyboardTarget).toBeFocused();
  await expect(shell).toHaveAttribute("data-scroll-mode", "tmux");
  await expect(tmuxPageUp).toHaveClass(/preferred-scroll-control/);
  await expect(tmuxPageDown).toHaveClass(/preferred-scroll-control/);

  await expect.poll(() => terminalHistoryActions.slice(historyFramesBefore))
    .toEqual(["page-up"]);
  await expect.poll(() => historyPaneFormat("#{pane_in_mode}")).toBe("1");
  await expect.poll(() => Number(historyPaneFormat("#{scroll_position}"))).toBeGreaterThan(0);
  const historyScrollPosition = Number(historyPaneFormat("#{scroll_position}"));
  expect(terminalInputFrameCount).toBe(inputFramesAfterRawControls);

  await tmuxPageDown.click();
  await expect(terminalKeyboardTarget).toBeFocused();

  await expect.poll(() => terminalHistoryActions.slice(historyFramesBefore))
    .toEqual(["page-up", "page-down"]);
  await expect.poll(() => Number(historyPaneFormat("#{scroll_position}")))
    .toBeLessThan(historyScrollPosition);
  expect(terminalInputFrameCount).toBe(inputFramesAfterRawControls);

  await returnToLive.click();
  await expect(terminalKeyboardTarget).toBeFocused();

  await expect.poll(() => terminalHistoryActions.slice(historyFramesBefore))
    .toEqual(["page-up", "page-down", "exit"]);
  await expect.poll(() => historyPaneFormat("#{pane_in_mode}")).toBe("0");
  expect(terminalInputFrameCount).toBe(inputFramesAfterRawControls);

  const cdp = await page.context().newCDPSession(page);
  await cdp.send("Emulation.setSafeAreaInsetsOverride", {
    insets: { top: 47, bottom: 34, left: 0, right: 0 },
  });
  await expect.poll(() => terminalControls.evaluate((element) => (
    getComputedStyle(element).paddingBottom
  ))).toBe("39px");
  const terminalStage = page.locator(".terminal-stage");
  const terminalElement = page.locator(".terminal-host .xterm");
  const standardTerminalHeight = (await terminalStage.boundingBox())!.height;
  const standardPaneHeight = Number(historyPaneFormat("#{pane_height}"));
  const socketsBeforeDistractionFree = terminalSocketCount;
  const historyBeforeDistractionFree = await page.evaluate(() => window.history.length);
  const urlBeforeDistractionFree = page.url();
  await terminalElement.evaluate((element) => {
    Object.defineProperty(window, "__muxdeckTerminalElement", { value: element });
  });

  const enterDistractionFree = terminalControls.getByRole("button", {
    name: "Enter distraction-free terminal",
  });
  await enterDistractionFree.click();
  await expect(terminalKeyboardTarget).toBeFocused();

  await expect(page.locator(".console-shell")).toHaveAttribute(
    "data-mobile-distraction-free",
    "true",
  );
  await expect(page.getByRole("navigation", { name: "Mobile console focus" })).toBeHidden();
  await expect(page.locator(".console-header")).toBeHidden();
  await expect(page.locator(".console-session-navigation")).toBeHidden();
  await expect(page.locator(".input-dock")).toBeHidden();
  await expect(terminalStage).toBeVisible();
  await expect(terminalControls).toBeVisible();
  const exitDistractionFree = terminalControls.getByRole("button", {
    name: "Exit distraction-free terminal",
  });
  await expect(exitDistractionFree).toHaveAttribute("aria-pressed", "true");
  await expect(exitDistractionFree).toHaveCSS("min-height", "44px");
  expect((await terminalStage.boundingBox())!.height).toBeGreaterThan(standardTerminalHeight);
  await expect.poll(() => Number(historyPaneFormat("#{pane_height}")))
    .toBeGreaterThan(standardPaneHeight);
  const focusedPaneHeight = Number(historyPaneFormat("#{pane_height}"));
  const focusedGeometry = await page.evaluate(() => {
    const shell = document.querySelector<HTMLElement>(".console-shell")!;
    const view = document.querySelector<HTMLElement>(".terminal-view")!;
    const stage = document.querySelector<HTMLElement>(".terminal-stage")!;
    const host = document.querySelector<HTMLElement>(".terminal-host")!;
    const xterm = document.querySelector<HTMLElement>(".terminal-host .xterm")!;
    const controls = document.querySelector<HTMLElement>(".terminal-view-controls")!;
    const viewport = window.visualViewport!;
    const shellRect = shell.getBoundingClientRect();
    const viewRect = view.getBoundingClientRect();
    const stageRect = stage.getBoundingClientRect();
    const xtermRect = xterm.getBoundingClientRect();
    const controlsRect = controls.getBoundingClientRect();
    const stageStyle = getComputedStyle(stage);
    const hostStyle = getComputedStyle(host);
    return {
      viewportTop: viewport.offsetTop,
      viewportBottom: viewport.offsetTop + viewport.height,
      viewportHeight: viewport.height,
      shellTop: shellRect.top,
      shellBottom: shellRect.bottom,
      viewTop: viewRect.top,
      stageTop: stageRect.top,
      stageBottom: stageRect.bottom,
      stageHeight: stageRect.height,
      xtermTop: xtermRect.top,
      controlsTop: controlsRect.top,
      controlsBottom: controlsRect.bottom,
      controlsHeight: controlsRect.height,
      shellPaddingBottom: getComputedStyle(shell).paddingBottom,
      stagePaddingTop: stageStyle.paddingTop,
      stagePaddingBottom: stageStyle.paddingBottom,
      hostPaddingTop: hostStyle.paddingTop,
      hostPaddingBottom: hostStyle.paddingBottom,
    };
  });
  const expectWithinPixel = (left: number, right: number) => {
    expect(Math.abs(left - right)).toBeLessThanOrEqual(1);
  };
  expectWithinPixel(focusedGeometry.shellTop, focusedGeometry.viewportTop);
  expectWithinPixel(focusedGeometry.viewTop, focusedGeometry.viewportTop);
  expectWithinPixel(focusedGeometry.stageTop, focusedGeometry.viewportTop);
  expectWithinPixel(focusedGeometry.xtermTop, focusedGeometry.stageTop);
  expectWithinPixel(focusedGeometry.stageBottom, focusedGeometry.controlsTop);
  expectWithinPixel(focusedGeometry.controlsBottom, focusedGeometry.viewportBottom);
  expectWithinPixel(focusedGeometry.shellBottom, focusedGeometry.viewportBottom);
  expectWithinPixel(
    focusedGeometry.stageHeight + focusedGeometry.controlsHeight,
    focusedGeometry.viewportHeight,
  );
  expect(focusedGeometry).toMatchObject({
    shellPaddingBottom: "0px",
    stagePaddingTop: "0px",
    stagePaddingBottom: "0px",
    hostPaddingTop: "0px",
    hostPaddingBottom: "0px",
  });
  expect(await terminalElement.evaluate((element) => (
    element === (window as Window & { __muxdeckTerminalElement: Element }).__muxdeckTerminalElement
  ))).toBe(true);
  expect(terminalSocketCount).toBe(socketsBeforeDistractionFree);
  expect(await page.evaluate(() => window.history.length)).toBe(historyBeforeDistractionFree);
  expect(page.url()).toBe(urlBeforeDistractionFree);
  expect(await page.evaluate(() => (
    document.documentElement.scrollWidth <= window.innerWidth
    && document.documentElement.scrollHeight <= window.innerHeight
  ))).toBe(true);
  await page.screenshot({ path: "artifacts/terminal-mobile-distraction-free.png" });

  await exitDistractionFree.click();
  await expect(terminalKeyboardTarget).toBeFocused();
  await expect(page.locator(".console-shell")).toHaveAttribute(
    "data-mobile-distraction-free",
    "false",
  );
  await expect(page.getByRole("navigation", { name: "Mobile console focus" })).toBeVisible();
  await expect(page.locator(".console-header")).toBeVisible();
  await expect.poll(() => Number(historyPaneFormat("#{pane_height}")))
    .toBeLessThan(focusedPaneHeight);
  expect(await terminalElement.evaluate((element) => (
    element === (window as Window & { __muxdeckTerminalElement: Element }).__muxdeckTerminalElement
  ))).toBe(true);
  expect(terminalSocketCount).toBe(socketsBeforeDistractionFree);
  await cdp.send("Emulation.setSafeAreaInsetsOverride", { insets: {} });
  await page.setViewportSize({ width: 320, height: 700 });
  const enlargedRailText = await page.addStyleTag({
    content: ".terminal-view-control { font-size: 18px !important; }",
  });
  const reflowedRailButtons = terminalControls.getByRole("button");
  const reflowedBoxes = await Promise.all(
    (await reflowedRailButtons.all()).map((button) => button.boundingBox()),
  );
  expect(reflowedBoxes.every((box) => box !== null && box.width >= 44 && box.height >= 44))
    .toBe(true);
  expect(reflowedBoxes.every((box) => box!.y === reflowedBoxes[0]!.y)).toBe(true);
  for (const button of await reflowedRailButtons.all()) {
    await button.scrollIntoViewIfNeeded();
    const box = await button.boundingBox();
    expect(box!.x).toBeGreaterThanOrEqual(-scrollRoundingTolerance);
    expect(box!.x + box!.width).toBeLessThanOrEqual(320 + scrollRoundingTolerance);
  }
  expect(await terminalControls.evaluate((element) => (
    element.scrollWidth > element.clientWidth
  ))).toBe(true);
  expect(await page.evaluate(() => document.documentElement.scrollWidth <= window.innerWidth))
    .toBe(true);
  await enlargedRailText.evaluate((element) => element.remove());
  await page.setViewportSize({ width: 932, height: 430 });
  await expect(terminalControls).toBeVisible();
  const landscapePurposeButtons = page.getByRole("navigation", {
    name: "Mobile console focus",
  }).getByRole("button");
  await expect(landscapePurposeButtons).toHaveCount(3);
  const landscapeRailButtons = terminalControls.getByRole("button");
  await expect(landscapeRailButtons).toHaveCount(12);
  for (const button of await landscapeRailButtons.all()) {
    const box = await button.boundingBox();
    expect(box).not.toBeNull();
    expect(box!.width).toBeGreaterThanOrEqual(44);
    expect(box!.height).toBeGreaterThanOrEqual(44);
    expect(box!.x).toBeGreaterThanOrEqual(0);
    expect(box!.x + box!.width).toBeLessThanOrEqual(932);
  }
  expect(await terminalControls.evaluate((element) => (
    element.scrollWidth <= element.clientWidth
  ))).toBe(true);
  expect(await page.evaluate(() => document.documentElement.scrollWidth <= window.innerWidth))
    .toBe(true);
  await page.setViewportSize({ width: 390, height: 844 });
  await mobileInputMode.click();

  await expect(mobileInputMode).toHaveAccessibleName("Input, 1 queued memo item");
  await expect(mobileInputMode.locator(".mobile-console-memo-count")).toHaveText("Q 1");
  const directMemoButton = page.locator(".composer-memo-open");
  await expect(directMemoButton).toBeVisible();
  await expect(directMemoButton).toHaveAccessibleName("Open memo, 1 queued");
  await directMemoButton.click();
  memoDialog = page.getByRole("dialog", { name: "Memo" });
  await memoDialog.getByRole("button", { name: "Stage", exact: true }).click();
  await expect(memoDialog).not.toBeVisible();
  await expect(mobileInputMode).toHaveAccessibleName("Input");
  await expect(mobileInputMode.locator(".mobile-console-memo-count")).toHaveCount(0);
  await expect(directMemoButton).toHaveAccessibleName("Open memo, 1 saved");
  await expect(stagedInput).toHaveValue(editedQueuedCommand);
  await page.getByRole("button", { name: "Send + Enter" }).click();
  await expect(stagedInput).toHaveValue("");
  await expect.poll(() => {
    return execFileSync("tmux", [...tmux, "capture-pane", "-p", "-t", paneId], { encoding: "utf8" });
  }).toContain("MEMO_QUEUE_EDITED");
  await expect(directMemoButton).toHaveAccessibleName("Open memo");

  await directMemoButton.click();
  memoDialog = page.getByRole("dialog", { name: "Memo" });
  await expect(memoDialog.getByText("Your memo is empty.")).toBeVisible();
  await memoDialog.getByRole("button", { name: "Close memo" }).click();
  await expect(page.locator(".memo-key")).toHaveAccessibleName("Open memoranda");

  await page.setViewportSize({ width: 320, height: 700 });
  expect(await page.evaluate(() => document.documentElement.scrollWidth <= window.innerWidth)).toBe(true);
  expect(await page.locator(".staged-composer").evaluate((element) => element.scrollWidth <= element.clientWidth)).toBe(true);
  const terminalShortcuts = page.getByRole("group", { name: "Terminal input shortcuts" });
  expect(await terminalShortcuts.evaluate((element) => element.scrollWidth > element.clientWidth)).toBe(true);
  const primaryShortcuts = [
    page.getByRole("button", { name: "Edit title and tags" }),
    page.getByRole("button", { name: "Rename tmux session" }),
    page.locator(".memo-key"),
    page.getByRole("button", { name: "Open snippets" }),
  ];
  for (const shortcut of primaryShortcuts) {
    await expect(shortcut).toHaveCSS("position", "static");
  }
  const otherKeysToggle = terminalShortcuts.locator(".other-keys-toggle");
  await expect(otherKeysToggle).toHaveAccessibleName("Show other keys");
  await expect(otherKeysToggle).toHaveAttribute("aria-expanded", "false");
  await expect(page.getByRole("group", { name: "Other keys" })).toHaveCount(0);
  await otherKeysToggle.scrollIntoViewIfNeeded();
  await expect(otherKeysToggle).toBeInViewport();
  const shortcutTrayBox = await terminalShortcuts.boundingBox();
  const otherKeysBox = await otherKeysToggle.boundingBox();
  expect(shortcutTrayBox).not.toBeNull();
  expect(otherKeysBox).not.toBeNull();
  expect(otherKeysBox!.x).toBeGreaterThanOrEqual(shortcutTrayBox!.x);
  expect(otherKeysBox!.x + otherKeysBox!.width)
    .toBeLessThanOrEqual(shortcutTrayBox!.x + shortcutTrayBox!.width);
  await otherKeysToggle.click();
  const otherKeyPanel = page.getByRole("group", { name: "Other keys" });
  await expect(otherKeysToggle).toHaveAccessibleName("Hide other keys");
  await expect(otherKeysToggle).toHaveAttribute("aria-expanded", "true");
  await expect(otherKeyPanel.getByRole("button"))
    .toHaveText(["Up", "Down", "Left", "Right", "Home", "End"]);
  expect(await otherKeyPanel.evaluate((element) => element.scrollWidth <= element.clientWidth)).toBe(true);
  expect(await page.evaluate(() => document.documentElement.scrollWidth <= window.innerWidth)).toBe(true);
  await page.screenshot({ path: "artifacts/console-mobile-other-keys.png" });
  await otherKeysToggle.click();
  await expect(otherKeysToggle).toHaveAccessibleName("Show other keys");
  await expect(page.getByRole("group", { name: "Other keys" })).toHaveCount(0);
  await directMemoButton.click();
  memoDialog = page.getByRole("dialog", { name: "Memo" });
  expect(await memoDialog.evaluate((element) => element.scrollWidth <= element.clientWidth)).toBe(true);
  await expect(memoDialog.getByRole("textbox", { name: "New memo" })).toHaveCSS("font-size", "16px");
  await memoDialog.getByRole("button", { name: "Close memo" }).click();
  await page.setViewportSize({ width: 390, height: 844 });
  const captureJoinedPane = () => execFileSync(
    "tmux",
    [...tmux, "capture-pane", "-J", "-p", "-t", paneId],
    { encoding: "utf8" },
  );

  await stagedInput.fill("IFS= read -rsn4 key; printf 'PAGE_UP_KEY=%q\\n' \"$key\"");
  await page.getByRole("button", { name: "Send + Enter" }).click();
  await expect.poll(captureJoinedPane).toContain("read -rsn4 key");
  await page.getByRole("button", { name: "PgUp" }).click();
  await expect.poll(captureJoinedPane).toContain(String.raw`PAGE_UP_KEY=$'\E[5~'`);

  await stagedInput.fill("IFS= read -rsn4 key; printf 'PAGE_DOWN_KEY=%q\\n' \"$key\"");
  await page.getByRole("button", { name: "Send + Enter" }).click();
  await expect.poll(captureJoinedPane).toContain("PAGE_DOWN_KEY=%q");
  await page.getByRole("button", { name: "PgDn" }).click();
  await expect.poll(captureJoinedPane).toContain(String.raw`PAGE_DOWN_KEY=$'\E[6~'`);

  await stagedInput.fill("IFS= read -rsn1 key; printf 'CTRL_A_KEY=%q\\n' \"$key\"");
  await page.getByRole("button", { name: "Send + Enter" }).click();
  await expect.poll(captureJoinedPane).toContain("CTRL_A_KEY=%q");
  await page.getByRole("button", { name: "Ctrl+A - move to start of input" }).click();
  await expect.poll(captureJoinedPane).toContain(String.raw`CTRL_A_KEY=$'\001'`);

  await stagedInput.fill("IFS= read -rsn1 key; printf 'CTRL_E_KEY=%q\\n' \"$key\"");
  await page.getByRole("button", { name: "Send + Enter" }).click();
  await expect.poll(captureJoinedPane).toContain("CTRL_E_KEY=%q");
  await page.getByRole("button", { name: "Ctrl+E - move to end of input" }).click();
  await expect.poll(captureJoinedPane).toContain(String.raw`CTRL_E_KEY=$'\005'`);

  await stagedInput.fill("IFS= read -rsn1 key; printf 'CTRL_K_KEY=%q\\n' \"$key\"");
  await page.getByRole("button", { name: "Send + Enter" }).click();
  await expect.poll(captureJoinedPane).toContain("CTRL_K_KEY=%q");
  await page.getByRole("button", { name: "Ctrl+K - delete to end of input" }).click();
  await expect.poll(captureJoinedPane).toContain(String.raw`CTRL_K_KEY=$'\v'`);

  await stagedInput.fill(
    "stty -ixon; IFS= read -rsn1 key; printf 'CTRL_Q_KEY=%q\\n' \"$key\"; stty ixon",
  );
  await page.getByRole("button", { name: "Send + Enter" }).click();
  await expect.poll(captureJoinedPane).toContain("CTRL_Q_KEY=%q");
  await page.getByRole("button", { name: "Ctrl+Q - enqueue in Copilot CLI" }).click();
  await expect.poll(captureJoinedPane).toContain(String.raw`CTRL_Q_KEY=$'\021'`);

  await stagedInput.fill("IFS= read -rsn1 key; printf 'CTRL_T_KEY=%q\n' \"$key\"");
  await page.getByRole("button", { name: "Send + Enter" }).click();
  await expect.poll(captureJoinedPane).toContain("CTRL_T_KEY=%q");
  await page.getByRole("button", {
    name: "Ctrl+T - view full transcript in Codex CLI",
  }).click();
  await expect.poll(captureJoinedPane).toContain(String.raw`CTRL_T_KEY=$'\024'`);

  const terminalClearProbe = `/tmp/muxdeck-terminal-clear-${process.pid}`;
  rmSync(terminalClearProbe, { force: true });
  try {
    await stagedInput.fill(`printf x > '${terminalClearProbe}' #`);
    await page.getByRole("button", { name: "Send", exact: true }).click();
    await expect(stagedInput).toHaveValue("");
    await stagedInput.fill("keep this browser draft");
    await page.getByRole("button", { name: "Clear terminal input" }).click();
    await expect(stagedInput).toHaveValue("keep this browser draft");
    await expect(page.locator(".composer-status"))
      .toContainText("Terminal-side input cleared");
    await stagedInput.fill(
      `if [ ! -e '${terminalClearProbe}' ]; then printf 'TERMINAL_%s_OK\\n' CLEAR; else printf 'TERMINAL_%s_FAILED\\n' CLEAR; fi`,
    );
    await page.getByRole("button", { name: "Send + Enter" }).click();
    await expect.poll(captureJoinedPane).toContain("TERMINAL_CLEAR_OK");
  } finally {
    rmSync(terminalClearProbe, { force: true });
  }

  const paneFormat = (format: string) => execFileSync(
    "tmux",
    [...tmux, "display-message", "-p", "-t", paneId, format],
    { encoding: "utf8" },
  ).trim();
  await page.getByRole("button", { name: "Tmux Page Up" }).click();
  await expect.poll(() => paneFormat("#{pane_in_mode}")).toBe("1");
  await expect.poll(() => Number(paneFormat("#{scroll_position}"))).toBeGreaterThan(0);
  const scrollPosition = Number(paneFormat("#{scroll_position}"));
  await page.getByRole("button", { name: "Tmux Page Down" }).click();
  await expect.poll(() => Number(paneFormat("#{scroll_position}"))).toBeLessThan(scrollPosition);
  await page.getByRole("button", { name: "^C" }).click();
  await expect.poll(() => paneFormat("#{pane_in_mode}")).toBe("0");
  await page.screenshot({ path: "artifacts/console-mobile.png" });

  await mobileTerminalMode.click();
  await page.getByRole("button", { name: "Pane scrollback" }).click();
  await expect(page.getByRole("heading", { name: "Scrollback" })).toBeVisible();
  await expect(page.locator(".history-scroll pre")).toContainText("BROWSER_E2E_OK_100");
  expect(await page.evaluate(() => document.documentElement.scrollWidth <= window.innerWidth)).toBe(true);
  await page.screenshot({ path: "artifacts/history-mobile.png", fullPage: true });
  await page.getByRole("button", { name: "Close history" }).click();
  await page.getByRole("button", { name: "Back to sessions" }).click();
  const emptyMemoButton = page.getByRole("button", { name: "Manage memoranda for Console E2E" });
  await expect(emptyMemoButton).toBeVisible();
  await expect(emptyMemoButton.locator("span")).toHaveCount(0);
  expect(browserErrors).toEqual([]);
});

test("mobile memo exposes and clears queued work without touching tmux", async ({ page }) => {
  const memoSession = `${sessionName}-composer-memo`;
  const exactMemo = "  compare the two deploy traces\nthen keep the safer result  ";
  execFileSync("tmux", [
    ...tmux,
    "new-session",
    "-d",
    "-s",
    memoSession,
    "bash",
    "--noprofile",
    "--norc",
  ]);

  try {
    await page.setViewportSize({ width: 320, height: 700 });
    await page.goto(`/mux/session/${encodeURIComponent(memoSession)}`);
    await expect(page.locator(".connection-badge")).toContainText("Live", {
      timeout: 10_000,
    });
    const mobileFocus = page.getByRole("navigation", { name: "Mobile console focus" });
    const inputRail = mobileFocus.locator(".mobile-console-focus-button.input");
    await inputRail.click();

    const stagedInput = page.getByRole("textbox", { name: "Staged input" });
    await stagedInput.fill(exactMemo);
    const queueInMemo = page.getByRole("button", { name: "Queue in memo" });
    await expect(queueInMemo).toBeEnabled();
    const tmuxBefore = workspaceTmuxContentSnapshot(memoSession);

    await queueInMemo.click();

    await expect(stagedInput).toHaveValue("");
    await expect(page.locator(".composer-status"))
      .toContainText("Queued in this session's memo");
    await expect.poll(() => page.evaluate(
      (key) => window.localStorage.getItem(key),
      `muxdeck-terminal-draft:${memoSession}`,
    )).toBeNull();
    expect(workspaceTmuxContentSnapshot(memoSession)).toBe(tmuxBefore);

    await expect(inputRail).toHaveAccessibleName("Input, 1 queued memo item");
    const inputQueueBadge = inputRail.locator(".mobile-console-memo-count");
    await expect(inputQueueBadge).toHaveText("Q 1");
    await expect(inputQueueBadge).toBeVisible();
    await expect(inputQueueBadge).toBeInViewport();
    await expect(inputRail).toBeVisible();
    await expect(inputRail).toBeInViewport();
    const inputRailBox = await inputRail.boundingBox();
    const inputQueueBadgeBox = await inputQueueBadge.boundingBox();
    expect(inputRailBox).not.toBeNull();
    expect(inputQueueBadgeBox).not.toBeNull();
    expect(inputQueueBadgeBox!.x).toBeGreaterThanOrEqual(inputRailBox!.x - CSS_PIXEL_TOLERANCE);
    expect(inputQueueBadgeBox!.x + inputQueueBadgeBox!.width)
      .toBeLessThanOrEqual(inputRailBox!.x + inputRailBox!.width + CSS_PIXEL_TOLERANCE);
    expect(inputQueueBadgeBox!.y).toBeGreaterThanOrEqual(inputRailBox!.y - CSS_PIXEL_TOLERANCE);
    expect(inputQueueBadgeBox!.y + inputQueueBadgeBox!.height)
      .toBeLessThanOrEqual(inputRailBox!.y + inputRailBox!.height + CSS_PIXEL_TOLERANCE);

    const directMemo = page.locator(".composer-memo-open");
    await expect(directMemo).toHaveAccessibleName("Open memo, 1 queued");
    await expect(directMemo.locator(".memo-count.queued")).toHaveText("Q 1");
    await expect(directMemo).toBeVisible();
    await expect(directMemo).toBeInViewport();
    expect(await page.locator(".composer-mobile-controls").evaluate((element) => (
      element.scrollWidth <= element.clientWidth
    ))).toBe(true);

    const terminalShortcuts = page.getByRole("group", { name: "Terminal input shortcuts" });
    const shortcutMemo = terminalShortcuts.locator(".memo-key");
    expect(await terminalShortcuts.evaluate((element) => element.scrollLeft)).toBe(0);
    await expect(shortcutMemo).toHaveAccessibleName("Open memoranda, 1 queued");
    await expect(shortcutMemo).toBeVisible();
    await expect(shortcutMemo).toBeInViewport();
    const shortcutTrayBox = await terminalShortcuts.boundingBox();
    const shortcutMemoBox = await shortcutMemo.boundingBox();
    expect(shortcutTrayBox).not.toBeNull();
    expect(shortcutMemoBox).not.toBeNull();
    expect(shortcutMemoBox!.x).toBeGreaterThanOrEqual(shortcutTrayBox!.x);
    expect(shortcutMemoBox!.x + shortcutMemoBox!.width)
      .toBeLessThanOrEqual(shortcutTrayBox!.x + shortcutTrayBox!.width);

    const actions = page.locator(".composer-actions-primary");
    expect(await actions.evaluate((element) => element.scrollWidth <= element.clientWidth))
      .toBe(true);
    const actionButtons = [
      page.getByRole("button", { name: "Clear", exact: true }),
      page.getByRole("button", { name: "Clear terminal input" }),
      page.getByRole("button", { name: "Send", exact: true }),
      page.getByRole("button", { name: "Send + Enter" }),
      queueInMemo,
      page.getByRole("button", { name: "Send + Tab" }),
    ];
    const actionBoxes = [];
    for (const button of actionButtons) {
      const box = await button.boundingBox();
      expect(box).not.toBeNull();
      expect(box!.height).toBeGreaterThanOrEqual(44);
      actionBoxes.push(box!);
    }
    for (let leftIndex = 0; leftIndex < actionBoxes.length; leftIndex += 1) {
      for (let rightIndex = leftIndex + 1; rightIndex < actionBoxes.length; rightIndex += 1) {
        const left = actionBoxes[leftIndex];
        const right = actionBoxes[rightIndex];
        const overlaps = left.x < right.x + right.width - CSS_PIXEL_TOLERANCE
          && left.x + left.width > right.x + CSS_PIXEL_TOLERANCE
          && left.y < right.y + right.height - CSS_PIXEL_TOLERANCE
          && left.y + left.height > right.y + CSS_PIXEL_TOLERANCE;
        expect(overlaps).toBe(false);
      }
    }
    expect(await page.evaluate(() => document.documentElement.scrollWidth <= window.innerWidth))
      .toBe(true);
    await page.screenshot({ path: "artifacts/composer-add-to-memo-mobile.png" });

    await directMemo.click();
    const memoDialog = page.getByRole("dialog", { name: "Memo" });
    await expect(memoDialog.locator(".mq-message-text")).toHaveText(exactMemo);
    const memoItem = memoDialog.getByRole("listitem");
    await expect(memoItem.getByText("Queued · 01")).toBeVisible();

    await memoItem.getByRole("button", { name: "Move to notes" }).click();
    await expect(memoDialog.getByText("Memo moved to notes.")).toBeVisible();
    await expect(inputRail).toHaveAccessibleName("Input");
    await expect(inputRail.locator(".mobile-console-memo-count")).toHaveCount(0);
    await expect(directMemo).toHaveAccessibleName("Open memo, 1 saved");
    await expect(directMemo.locator(".memo-count.queued")).toHaveCount(0);
    await expect(shortcutMemo).toHaveAccessibleName("Open memoranda, 1 saved");
    expect(workspaceTmuxContentSnapshot(memoSession)).toBe(tmuxBefore);

    await memoItem.getByRole("button", { name: "Queue next" }).click();
    await expect(memoDialog.getByText("Memo added to the input queue.")).toBeVisible();
    await expect(inputRail).toHaveAccessibleName("Input, 1 queued memo item");
    await expect(inputRail.locator(".mobile-console-memo-count")).toHaveText("Q 1");
    await expect(directMemo).toHaveAccessibleName("Open memo, 1 queued");
    await expect(shortcutMemo).toHaveAccessibleName("Open memoranda, 1 queued");
    expect(workspaceTmuxContentSnapshot(memoSession)).toBe(tmuxBefore);

    await memoItem.getByRole("button", { name: "Delete", exact: true }).click();
    await memoItem.getByRole("button", { name: "Confirm delete" }).click();
    await expect(memoDialog.getByText("Your memo is empty.")).toBeVisible();
    await expect(inputRail).toHaveAccessibleName("Input");
    await expect(inputRail.locator(".mobile-console-memo-count")).toHaveCount(0);
    await expect(directMemo).toHaveAccessibleName("Open memo");
    await expect(shortcutMemo).toHaveAccessibleName("Open memoranda");
    expect(workspaceTmuxContentSnapshot(memoSession)).toBe(tmuxBefore);
  } finally {
    try {
      execFileSync("tmux", [...tmux, "kill-session", "-t", `=${memoSession}`], {
        stdio: "ignore",
      });
    } catch {
      // Cleanup stays scoped to this test's disposable tmux server.
    }
  }
});

test("session header and shortcut edit the title and tmux name while preserving workspace state", async ({
  page,
  request,
}) => {
  test.setTimeout(60_000);
  const helperSession = `${sessionName}-rename-helper`;
  const renamedSession = `${sessionName}-renamed`;

  execFileSync("tmux", [
    ...tmux,
    "new-session",
    "-d",
    "-s",
    helperSession,
    "bash",
    "--noprofile",
    "--norc",
  ]);

  try {
    await request.put("/mux/api/session-title", {
      data: { session: sessionName, title: "Rename E2E" },
    });
    await request.put("/mux/api/session-star", {
      data: { session: sessionName, starred: true },
    });
    const queued = await request.post(
      `/mux/api/sessions/${encodeURIComponent(sessionName)}/messages`,
      { data: { text: "Persist across native rename", state: "queued" } },
    );
    expect(queued.ok()).toBe(true);
    const queuedMessage = (await queued.json()).message;

    await page.setViewportSize({ width: 320, height: 700 });
    await page.goto(
      `/mux/?kind=shells&tab=${encodeURIComponent(sessionName)}`
      + `&tab=${encodeURIComponent(helperSession)}`,
    );
    await page.getByRole("button", { name: "Open Rename E2E" }).click();
    await expectRoute(
      page,
      `/mux/session/${sessionName}`,
      [sessionName, helperSession],
      { kind: "shells" },
    );
    await expect(page.locator(".connection-badge")).toContainText("Live", {
      timeout: 10_000,
    });
    const mobileInputMode = page.locator(".mobile-console-focus-button.input");
    await expect(mobileInputMode).toHaveAccessibleName("Input, 1 queued memo item");
    await mobileInputMode.click();

    const stagedInput = page.getByRole("textbox", { name: "Staged input" });
    await stagedInput.fill("keep this unsent draft");
    await expect.poll(() => page.evaluate(
      (key) => window.localStorage.getItem(key),
      `muxdeck-terminal-draft:${sessionName}`,
    )).toBe("keep this unsent draft");

    const terminalShortcuts = page.getByRole("group", { name: "Terminal input shortcuts" });
    const primaryShortcuts = [
      terminalShortcuts.getByRole("button", { name: "Raw terminal keyboard" }),
      terminalShortcuts.getByRole("button", { name: "Esc", exact: true }),
      terminalShortcuts.getByRole("button", { name: "Tab", exact: true }),
      terminalShortcuts.getByRole("button", { name: "^C", exact: true }),
      terminalShortcuts.getByRole("button", { name: "Enter", exact: true }),
      terminalShortcuts.getByRole("button", { name: "Ctrl+K - delete to end of input" }),
      terminalShortcuts.getByRole("button", { name: "Ctrl+Q - enqueue in Copilot CLI" }),
      terminalShortcuts.getByRole("button", {
        name: "Ctrl+T - view full transcript in Codex CLI",
      }),
    ];
    const primaryShortcutBoxes = [];
    for (const button of primaryShortcuts) {
      const box = await button.boundingBox();
      expect(box).not.toBeNull();
      expect(box?.width).toBeGreaterThanOrEqual(44);
      expect(box?.height).toBeGreaterThanOrEqual(44);
      primaryShortcutBoxes.push(box!);
    }
    for (let index = 1; index < primaryShortcutBoxes.length; index += 1) {
      const previous = primaryShortcutBoxes[index - 1];
      const current = primaryShortcutBoxes[index];
      expect(previous.x + previous.width).toBeLessThanOrEqual(current.x);
    }
    expect(await terminalShortcuts.evaluate((element) => element.scrollLeft)).toBe(0);
    const queuedMemoShortcut = terminalShortcuts.locator(".memo-key");
    await expect(queuedMemoShortcut).toHaveAccessibleName("Open memoranda, 1 queued");
    await expect(queuedMemoShortcut).toBeInViewport();
    const terminalShortcutsBox = await terminalShortcuts.boundingBox();
    const queuedMemoShortcutBox = await queuedMemoShortcut.boundingBox();
    expect(terminalShortcutsBox).not.toBeNull();
    expect(queuedMemoShortcutBox).not.toBeNull();
    expect(queuedMemoShortcutBox!.x)
      .toBeGreaterThanOrEqual(terminalShortcutsBox!.x - CSS_PIXEL_TOLERANCE);
    expect(queuedMemoShortcutBox!.x + queuedMemoShortcutBox!.width)
      .toBeLessThanOrEqual(
        terminalShortcutsBox!.x + terminalShortcutsBox!.width + CSS_PIXEL_TOLERANCE,
      );
    expect(await page.evaluate(() => document.documentElement.scrollWidth <= window.innerWidth))
      .toBe(true);

    const aliasButton = page.getByRole("button", { name: "Edit title and tags" });
    const renameButton = page.getByRole("button", { name: "Rename tmux session" });
    await renameButton.scrollIntoViewIfNeeded();
    await expect(renameButton).toBeInViewport();
    await expect(renameButton).toHaveAttribute("aria-keyshortcuts", "Control+Shift+R");
    await page.setViewportSize({ width: 1440, height: 900 });
    const historyLength = await page.evaluate(() => window.history.length);
    const header = page.locator(".console-header");
    const headerRename = header.getByRole("button", { name: "Rename E2E, edit session name and title" });
    const renameDialog = page.getByRole("dialog", { name: "Rename tmux session" });
    const nativeName = renameDialog.getByRole("textbox", { name: "Native tmux name" });
    const displayTitle = renameDialog.getByRole("textbox", { name: "Muxdeck title" });
    await headerRename.press("Enter");
    await expect(nativeName).toBeFocused();
    await nativeName.press("Escape");
    await expect(renameDialog).toBeHidden();
    await expect(headerRename).toBeFocused();

    await stagedInput.focus();
    await page.keyboard.press("Control+Shift+R");
    await expect(nativeName).toBeFocused();
    await page.keyboard.press("Tab");
    await expect(displayTitle).toBeFocused();
    await expect(displayTitle).toHaveValue("Rename E2E");
    await page.keyboard.press("Shift+Tab");
    await expect(nativeName).toBeFocused();
    await page.keyboard.press("Tab");
    await displayTitle.fill("Title-only E2E");
    await page.keyboard.press("Enter");
    await expect(renameDialog).toBeHidden();
    await expect(page.getByRole("heading", { name: "Title-only E2E" })).toBeVisible();
    await expectRoute(page, `/mux/session/${sessionName}`, [sessionName, helperSession], { kind: "shells" });

    await header.getByRole("button", { name: "Title-only E2E, edit session name and title" }).click();
    await expect(displayTitle).toHaveValue("Title-only E2E");
    await page.setViewportSize({ width: 320, height: 300 });
    const compactDialogBox = await renameDialog.boundingBox();
    expect(compactDialogBox).not.toBeNull();
    expect(compactDialogBox!.y).toBeGreaterThanOrEqual(0);
    expect(compactDialogBox!.y + compactDialogBox!.height).toBeLessThanOrEqual(300);
    await expect(renameDialog.getByRole("button", { name: "Rename session" })).toBeVisible();
    await page.setViewportSize({ width: 320, height: 700 });
    await nativeName.fill(renamedSession);
    await page.keyboard.press("Tab");
    await expect(displayTitle).toBeFocused();
    await displayTitle.fill("Renamed E2E");
    await page.keyboard.press("Enter");

    await expectRoute(
      page,
      `/mux/session/${renamedSession}`,
      [renamedSession, helperSession],
      { kind: "shells" },
    );
    expect(await page.evaluate(() => window.history.length)).toBe(historyLength);
    await expect(page.getByRole("textbox", { name: "Staged input" }))
      .toHaveValue("keep this unsent draft");
    await page.getByRole("button", { name: "Terminal", exact: true }).click();
    await expect(page.getByRole("heading", { name: "Renamed E2E" })).toBeVisible();
    await expect(page.locator(".connection-badge")).toContainText("Live", {
      timeout: 10_000,
    });
    await expect(mobileInputMode).toHaveAccessibleName("Input, 1 queued memo item");
    await mobileInputMode.click();
    await expect(page.getByRole("textbox", { name: "Staged input" }))
      .toHaveValue("keep this unsent draft");
    expect(await page.evaluate(
      (key) => window.localStorage.getItem(key),
      `muxdeck-terminal-draft:${sessionName}`,
    )).toBeNull();
    expect(await page.evaluate(
      (key) => window.localStorage.getItem(key),
      `muxdeck-terminal-draft:${renamedSession}`,
    )).toBe("keep this unsent draft");

    const sessionsPayload = await (await request.get("/mux/api/sessions")).json();
    const renamedRecord = sessionsPayload.sessions.find(
      (session: { name: string }) => session.name === renamedSession,
    );
    expect(renamedRecord).toMatchObject({
      customTitle: "Renamed E2E",
      starred: true,
      ignored: false,
    });
    expect(sessionsPayload.sessions.some(
      (session: { name: string }) => session.name === sessionName,
    )).toBe(false);
    const migratedQueue = await (
      await request.get(
        `/mux/api/sessions/${encodeURIComponent(renamedSession)}/messages`,
      )
    ).json();
    expect(migratedQueue.messages).toEqual([queuedMessage]);

    const nativeNames = execFileSync(
      "tmux",
      [...tmux, "list-sessions", "-F", "#{session_name}"],
      { encoding: "utf8" },
    ).trim().split("\n");
    expect(nativeNames).toContain(renamedSession);
    expect(nativeNames).not.toContain(sessionName);

    await page.getByRole("button", { name: "Terminal", exact: true }).click();
    await page.getByRole("button", { name: "Back to sessions" }).click();
    await expectRoute(
      page,
      "/mux/",
      [renamedSession, helperSession],
      { kind: "shells" },
    );
    await page.goForward();
    await expectRoute(
      page,
      `/mux/session/${renamedSession}`,
      [renamedSession, helperSession],
      { kind: "shells" },
    );

    // Reusing the released native name must not be swallowed by the old-name
    // browser-history redirect, because it now belongs to a different tmux ID.
    execFileSync("tmux", [
      ...tmux,
      "new-session",
      "-d",
      "-s",
      sessionName,
      "bash",
      "--noprofile",
      "--norc",
    ]);
    await page.getByRole("button", { name: "Back to sessions" }).click();
    await expectRoute(
      page,
      "/mux/",
      [renamedSession, helperSession],
      { kind: "shells" },
    );
    const reusedSessionButton = page.getByRole("button", {
      name: `Open ${sessionName}`,
      exact: true,
    });
    await expect(reusedSessionButton).toBeVisible({ timeout: 10_000 });
    await reusedSessionButton.click();
    await expectRoute(
      page,
      `/mux/session/${sessionName}`,
      [renamedSession, helperSession, sessionName],
      { kind: "shells" },
    );
    await expect(page.locator(".connection-badge")).toContainText("Live", {
      timeout: 10_000,
    });
  } finally {
    try {
      execFileSync("tmux", [...tmux, "kill-session", "-t", `=${helperSession}`], {
        stdio: "ignore",
      });
    } catch {
      // Cleanup stays scoped to this test's helper session on the disposable socket.
    }
  }
});
