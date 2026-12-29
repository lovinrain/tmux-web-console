import { execFileSync } from "node:child_process";
import { readFileSync } from "node:fs";
import { expect, test, type Page } from "@playwright/test";
import type { SavedWorkspace } from "../src/api";
import { WINDOW_THEME_REQUEST_EVENT } from "../src/desktopWindow";
import { searchWithWorkspaceState } from "../src/workspaceState";
import { E2E_AUTH_PASSWORD, E2E_AUTH_USERNAME } from "./authFixture";

const socket = process.env.MUXDECK_PLAYWRIGHT_TMUX_SOCKET;
if (!socket?.startsWith("muxdeck-playwright-")) {
  throw new Error("Desktop window checks require the disposable Playwright socket");
}
const tmux = ["-L", socket];
const [alpha, beta, gamma] = ["alpha", "beta", "gamma"].map((name) => `desktop-${process.pid}-${name}`);
const workspaceIds: string[] = [];
const pair = "desktop-window-test";
const nav = (page: Page) => page.getByRole("navigation", { name: "Session workspace" });
const tab = (page: Page, name: string) => nav(page)
  .locator(`[data-workspace-session-name="${name}"]`).getByRole("tab");

function setPresentation(value: Window["muxdeckDesktopWindow"]) {
  window.muxdeckDesktopWindow = value;
  window.dispatchEvent(new Event("muxdeck-desktop-window"));
}

function installNativeWindow(id: string) {
  window.muxdeckNativeWindow = {
    id,
    reportTheme: ({ selected, choices }) => {
      document.documentElement.dataset.reportedTheme = selected;
      document.documentElement.dataset.reportedThemeChoices = choices.map((choice) => choice.id).join(",");
    },
  };
}

function chooseWindowTheme(page: Page, palette: string) {
  return page.evaluate(({ type, detail }) => window.dispatchEvent(new CustomEvent(type, { detail })), {
    type: WINDOW_THEME_REQUEST_EVENT, detail: palette,
  });
}

async function openControlWindow(page: Page) {
  await page.context().addInitScript((pair) => {
    if (window.opener) window.muxdeckDesktopWindow = { view: "navigation", pair, controlWindow: true };
  }, pair);
  await page.evaluate(setPresentation, { view: "sessions", pair, controlWindow: true });
  const popup = page.waitForEvent("popup");
  await page.evaluate(() => { window.open(window.location.href, "_blank"); });
  const control = await popup;
  await control.setViewportSize({ width: 1180, height: 820 });
  return control;
}

const composer = (page: Page) => page.getByRole("textbox", { name: "Staged input", exact: true });

// Model the Mac app's point-to-point WebKit messages. These pages cannot read
// one another's DOM and have no popup relationship.
async function connectNativePair(session: Page, control: Page, nativeControls = true) {
  for (const [page, destination, view] of [
    [session, control, "sessions"], [control, session, "navigation"],
  ] as const) {
    await page.exposeFunction("relayControl", async (message: unknown) => destination.evaluate(
      (data) => window.muxdeckNativeWindow?.receiveControl?.(data) ?? null, message,
    ));
    await page.addInitScript(({ view, pair, nativeControls }) => {
      window.open = () => null;
      window.muxdeckDesktopWindow = { view, pair, nativeControls };
      window.muxdeckNativeWindow = {
        id: view, reportTheme() {},
        sendControl: (window as Window & { relayControl: (data: unknown) => Promise<unknown> }).relayControl,
      };
    }, { view, pair, nativeControls });
  }
}

test.use({ viewport: { width: 1400, height: 900 } });

test.beforeAll(() => {
  for (const name of [alpha, beta, gamma]) {
    execFileSync("tmux", [...tmux, "new-session", "-d", "-s", name, "bash", "--noprofile", "--norc"]);
  }
});

test.beforeEach(async ({ context }) => {
  expect((await context.request.post("/mux/api/auth/login", {
    data: { username: E2E_AUTH_USERNAME, password: E2E_AUTH_PASSWORD },
  })).ok()).toBe(true);
  // Leave room for API requests on the HTTP/1 fixture with several windows open.
  await context.route("**/api/sessions/stream", (route) => route.abort());
});

test.afterEach(async ({ context }) => {
  await Promise.all(context.pages().map((page) => page.close()));
  for (const id of workspaceIds.splice(0)) {
    expect((await context.request.delete(`/mux/api/workspaces/${id}`)).ok()).toBe(true);
  }
});

test.afterAll(() => {
  for (const name of [alpha, beta, gamma]) {
    execFileSync("tmux", [...tmux, "kill-session", "-t", `=${name}`]);
  }
});

test("split windows share temporary tabs and selection while other windows stay independent", async ({ page, context }) => {
  const href = `/mux/session/${alpha}?tab=${alpha}&tab=${beta}&tab=${gamma}`;
  await page.goto(href);
  const draft = page.getByRole("textbox", { name: "Staged input", exact: true });
  await draft.fill("keep this when splitting the window");
  await page.evaluate(setPresentation, { view: "sessions", pair });
  await expect(nav(page)).toHaveCount(0);
  await expect(draft).toHaveValue("keep this when splitting the window");

  const navigator = await context.newPage();
  const terminalSockets: string[] = [];
  navigator.on("websocket", (socket) => terminalSockets.push(socket.url()));
  await navigator.setViewportSize({ width: 460, height: 740 });
  await navigator.addInitScript(setPresentation, { view: "navigation", pair });
  await navigator.goto(href);
  await expect(tab(navigator, alpha)).toHaveAttribute("aria-selected", "true");
  await expect(nav(navigator)).toHaveAttribute("data-orientation", "vertical");
  await expect(nav(navigator)).toHaveCSS("height", "740px");
  await expect(navigator.locator(".terminal-view")).toHaveCount(0);

  const independent = await context.newPage();
  await independent.goto(href);

  await navigator.keyboard.press("Control+Shift+Semicolon");
  await expect(navigator.getByLabel("Search open tabs by title or tmux name")).toBeFocused();
  await navigator.keyboard.press("Escape");
  await navigator.keyboard.press("Control+Shift+Digit2");
  await expect(page).toHaveURL(new RegExp(`/session/${beta}\\?`));
  await navigator.keyboard.press("Control+Shift+KeyZ");
  const shortcuts = navigator.getByRole("dialog", { name: "Keyboard shortcuts" });
  await expect(shortcuts).toBeVisible();
  await expect(shortcuts.getByRole("button", { name: /Open scrollback/ })).toBeDisabled();
  await navigator.keyboard.press("1");
  await expect(page).toHaveURL(new RegExp(`/session/${alpha}\\?`));

  await navigator.keyboard.press("Control+Shift+Digit2");
  await expect(page).toHaveURL(new RegExp(`/session/${beta}\\?`));
  await expect(tab(independent, alpha)).toHaveAttribute("aria-selected", "true");

  await navigator.getByRole("button", { name: `Close ${gamma} quick tab` }).click();
  await expect(page).not.toHaveURL(new RegExp(`tab=${gamma}`));
  expect(terminalSockets).toEqual([]);

  await navigator.close();
  await page.evaluate(setPresentation, null);
  await expect(tab(page, beta)).toHaveAttribute("aria-selected", "true");
  await expect(tab(page, gamma)).toHaveCount(0);
  await expect(tab(independent, gamma)).toBeVisible();
});

test("Control Window moves the live controls and per-session editor together and restores them", async ({ page, context }) => {
  const childSockets: string[] = [];
  context.on("page", (child) => child.on("websocket", (socket) => childSockets.push(socket.url())));
  await page.addInitScript(installNativeWindow, "session-window");
  await page.goto(`/mux/session/${alpha}?tab=${alpha}&tab=${beta}`);
  await composer(page).fill("keep this with alpha");
  expect(await page.evaluate(() => window.muxdeckNativeWindow?.supportsControlWindow)).toBe(true);
  const control = await openControlWindow(page);
  await expect(composer(control)).toHaveValue("keep this with alpha");
  await expect(control.getByRole("heading", { name: alpha, exact: true })).toBeVisible();
  await expect(control.locator(".terminal-view")).toHaveCount(0);
  await expect(page.locator(".console-header, .staged-composer")).toHaveCount(0);
  await expect(page.locator(".terminal-view")).toBeVisible();
  await expect(nav(page)).toHaveCount(0);
  await control.getByRole("button", { name: "Fit active" }).click();
  await expect(control.getByRole("button", { name: "Size protected" })).toBeVisible();

  await tab(control, beta).click();
  await expect(page).toHaveURL(new RegExp(`/session/${beta}\\?`));
  await expect(control.getByRole("heading", { name: beta, exact: true })).toBeVisible();
  await expect(composer(control)).toHaveValue("");
  const send = control.getByRole("button", { name: "Send + Enter", exact: true });
  await composer(control).fill("echo control-window-ok");
  await expect(send).toBeEnabled();
  await composer(control).press("Shift+Enter");
  await expect(composer(control)).toHaveValue("");
  const output = (name: string) => execFileSync("tmux",
    [...tmux, "capture-pane", "-p", "-t", `=${name}:`], { encoding: "utf8" });
  await expect.poll(() => output(beta)).toMatch(/^control-window-ok$/m);
  expect(output(alpha)).not.toContain("control-window-ok");

  await tab(control, alpha).click();
  await expect(composer(control)).toHaveValue("keep this with alpha");
  await composer(control).fill("return this draft on join");
  await control.reload();
  await expect(composer(control)).toHaveValue("return this draft on join");
  await page.addInitScript(setPresentation, { view: "sessions", pair, controlWindow: true });
  await page.reload();
  await expect(composer(control)).toHaveValue("return this draft on join");
  await expect(page.locator(".staged-composer")).toHaveCount(0);
  expect(childSockets).toEqual([]);

  await control.evaluate(setPresentation, { view: "navigation", pair });
  await page.evaluate(setPresentation, { view: "sessions", pair });
  await expect(tab(control, alpha)).toHaveAttribute("aria-selected", "true");
  await expect(composer(control)).toHaveCount(0);
  await expect(composer(page)).toHaveValue("return this draft on join");
  await expect(page.getByRole("heading", { name: alpha, exact: true })).toBeVisible();
  await control.close();
  await page.evaluate(setPresentation, null);
  await expect(tab(page, alpha)).toHaveAttribute("aria-selected", "true");
});

test("native Control Window in a saved workspace works without a popup or opener", async ({ page, context }) => {
  const response = await context.request.post("/mux/api/workspaces", {
    data: { name: "Control workspace", tabs: [alpha, beta], activeSession: alpha, groups: [] },
  });
  expect(response.ok()).toBe(true);
  const { workspace } = await response.json() as { workspace: SavedWorkspace };
  workspaceIds.push(workspace.id);
  const href = `/mux/session/${alpha}?workspace=${workspace.id}`;
  const control = await context.newPage();
  const sockets: string[] = [];
  control.on("websocket", socket => sockets.push(socket.url()));
  await connectNativePair(page, control);
  await page.goto(href);
  await composer(page).fill("original session draft");
  await control.goto(href);
  await expect(control).toHaveTitle(workspace.name);
  expect(await control.evaluate(() => window.opener)).toBeNull();
  await expect(composer(control)).toHaveValue("original session draft");
  await expect(composer(page)).toHaveCount(0);
  await expect(page.locator(".console-header")).toHaveCount(0);
  await expect(control.locator(".terminal-view")).toHaveCount(0);
  await control.getByRole("button", { name: "Fit active" }).click();
  await expect(control.getByRole("button", { name: "Size protected" })).toBeVisible();
  await composer(control).fill("draft edited from controls");
  await tab(control, beta).click();
  await expect(page).toHaveURL(new RegExp(`/session/${beta}\\?`));
  await expect(composer(control)).toHaveValue("");
  await composer(control).fill("echo direct-control-ok");
  const send = control.getByRole("button", { name: "Send + Enter", exact: true });
  await expect(send).toBeEnabled();
  await composer(control).press("Shift+Enter");
  await expect(composer(control)).toHaveValue("");
  const output = (name: string) => execFileSync("tmux",
    [...tmux, "capture-pane", "-p", "-t", `=${name}:`], { encoding: "utf8" });
  await expect.poll(() => output(beta)).toMatch(/^direct-control-ok$/m);
  expect(output(alpha)).not.toContain("direct-control-ok");
  await tab(control, alpha).click();
  await expect(composer(control)).toHaveValue("draft edited from controls");
  await page.reload();
  await expect(control.getByRole("button", { name: "Fit active" })).toBeVisible();
  await expect(composer(control)).toHaveValue("draft edited from controls");
  // A transient metadata failure must not strand a live paired session.
  await control.route(`**/api/workspaces/${workspace.id}`, (route) =>
    route.fulfill({ status: 503, json: { error: "Workspace details temporarily unavailable" } }), { times: 1 });
  await control.reload();
  await expect(control.getByText("Workspace details temporarily unavailable")).toBeVisible();
  await expect(composer(control)).toHaveValue("draft edited from controls");
  await composer(control).fill("bring this back");
  await expect(page.locator(".staged-composer textarea")).toHaveValue("bring this back");
  await control.evaluate(setPresentation, { view: "navigation", pair });
  await page.evaluate(setPresentation, { view: "sessions", pair });
  await expect(composer(page)).toHaveValue("bring this back");
  await expect(composer(control)).toHaveCount(0);
  expect(sockets).toEqual([]);
});

test("typing over scrolled-back output in a paired window continues the Control Window's draft", async ({ page, context }) => {
  const target = `=${alpha}:`;
  const run = (...args: string[]) => execFileSync("tmux", [...tmux, ...args], { encoding: "utf8" }).trim();
  const view = () => run("display-message", "-p", "-t", target, "#{pane_mode}:#{scroll_position}");
  run("send-keys", "-t", target, "seq 200", "Enter");
  const control = await context.newPage();
  await connectNativePair(page, control);
  const href = `/mux/session/${alpha}?tab=${alpha}&tab=${beta}`;
  await page.goto(href);
  await control.goto(href);
  await expect(control.locator(".connection-badge")).toContainText("Live");
  await expect(composer(page)).toHaveCount(0);

  const scrollBack = async () => {
    await page.bringToFront();
    await page.locator(".terminal-host").first().click();
    await page.keyboard.press("Control+Shift+KeyU");
    await expect.poll(view).toMatch(/^copy-mode:[1-9]/);
  };
  await scrollBack();
  const reading = view();
  await page.keyboard.type("echo typed-while-reading", { delay: 40 });
  // The terminal window has no staged input of its own, so it opens the
  // floating one, and the separate Control Window shows the same draft.
  const floating = page.getByRole("textbox", { name: "Floating staged input", exact: true });
  await expect(floating).toHaveValue("echo typed-while-reading");
  await expect(floating).toBeFocused();
  await expect(composer(control)).toHaveValue("echo typed-while-reading");
  expect(view()).toBe(reading);

  const send = control.getByRole("button", { name: "Send + Enter", exact: true });
  await control.bringToFront();
  await send.click();
  const output = () => run("capture-pane", "-p", "-t", target);
  await expect.poll(output).toMatch(/^typed-while-reading$/m);
  await expect.poll(view).toBe(":");
  await expect(composer(control)).toHaveValue("");

  // A tmux prompt left open in the terminal window does not block its controls.
  await page.getByRole("button", { name: "Close floating staged input" }).click();
  await scrollBack();
  run("command-prompt", "-b", "-t", run("list-clients", "-t", target, "-F", "#{client_name}"), "-p", "left-open");
  await expect(page.locator(".xterm-rows")).toContainText("left-open");
  await control.bringToFront();
  await composer(control).fill("echo past-the-prompt");
  await send.click();
  await expect.poll(output).toMatch(/^past-the-prompt$/m);
});

test("the Navigator keeps grouped tabs in the original tree on wide windows with older Mac apps", async ({ page }) => {
  const search = searchWithWorkspaceState("", [alpha, beta, gamma], [
    { id: "review", name: "Review", color: "cyan", tabs: [alpha, beta], collapsed: false },
  ], { [beta]: alpha });
  await page.setViewportSize({ width: 1000, height: 740 });
  const legacyPresentation = { view: "navigation", pair, layout: "tiles" } as const;
  await page.addInitScript(setPresentation, legacyPresentation);
  await page.goto(`/mux/session/${alpha}${search}`);

  const parentRow = nav(page).locator(`[data-workspace-session-name="${alpha}"]`);
  const childRow = nav(page).locator(`[data-workspace-session-name="${beta}"]`);
  await expect(childRow).toHaveAttribute("data-session-parent", alpha);
  const parent = (await parentRow.boundingBox())!;
  const child = (await childRow.boundingBox())!;
  expect(child.y).toBeGreaterThanOrEqual(parent.y + parent.height);
  expect(child.x).toBeGreaterThan(parent.x);
  expect(child.width).toBeLessThan(parent.width);
  await expect(childRow.getByRole("button", { name: `Close ${beta} quick tab` })).toBeVisible();
});

test("the Navigator PNG includes offscreen rows in order and preserves the current view", async ({ page, context }, info) => {
  const tabs = [alpha, beta, ...Array.from({ length: 34 }, (_, i) => `session-${i + 1}`), gamma];
  const response = await context.request.post("/mux/api/workspaces", {
    data: {
      name: "Navigator export", tabs, activeSession: alpha, parents: { [beta]: alpha },
      groups: [{ id: "review", name: "Review", color: "cyan", tabs: [alpha, beta], collapsed: false }],
    },
  });
  expect(response.ok()).toBe(true);
  const { workspace } = await response.json() as { workspace: SavedWorkspace };
  workspaceIds.push(workspace.id);
  await page.setViewportSize({ width: 420, height: 680 });
  await page.addInitScript(setPresentation, { view: "navigation", pair });
  await page.goto(`/mux/session/${alpha}?workspace=${workspace.id}`);
  const rail = nav(page);
  const viewport = rail.locator(".workspace-tab-viewport");
  await expect(rail.getByRole("tab")).toHaveCount(tabs.length);
  // Give the end rows distinct colors so that a blank or clipped PNG fails.
  const original = await viewport.evaluate(element => {
    const rows = element.querySelectorAll<HTMLElement>(".workspace-tab");
    rows[0].style.background = "#ff00ff";
    rows[rows.length - 1].style.background = "#00ff00";
    element.scrollTop = element.scrollHeight / 2;
    return { top: element.scrollTop, height: element.scrollHeight };
  });
  const downloading = page.waitForEvent("download");
  await rail.getByRole("button", { name: "Download navigator PNG" }).click();
  const download = await downloading;
  expect(download.suggestedFilename()).toBe("muxdeck-navigator.png");
  await download.saveAs(info.outputPath("navigator.png"));
  const png = readFileSync((await download.path())!);
  expect(png.subarray(1, 4).toString()).toBe("PNG");
  const markers = await page.evaluate(async data => {
    const image = new Image();
    image.src = "data:image/png;base64," + data;
    await image.decode();
    const canvas = document.createElement("canvas");
    canvas.width = image.width;
    canvas.height = image.height;
    const ctx = canvas.getContext("2d")!;
    ctx.drawImage(image, 0, 0);
    const pixels = ctx.getImageData(0, 0, image.width, image.height).data;
    const markerY = (r: number, g: number, b: number) => {
      for (let i = 0; i < pixels.length; i += 4) {
        if (pixels[i] === r && pixels[i + 1] === g && pixels[i + 2] === b) return Math.floor(i / 4 / image.width);
      }
      return -1;
    };
    return { width: image.width, first: markerY(255, 0, 255), last: markerY(0, 255, 0) };
  }, png.toString("base64"));
  expect(markers.width).toBe((await rail.boundingBox())!.width);
  expect(markers.first).toBeGreaterThan(0);
  expect(markers.last - markers.first).toBeGreaterThan(original.height * 0.8);
  await expect(viewport).toHaveJSProperty("scrollTop", original.top);
  await expect(tab(page, alpha)).toHaveAttribute("aria-selected", "true");
});

test("the Navigator follows display title edits in the paired session window", async ({ page, context }) => {
  await context.unroute("**/api/sessions/stream");
  const href = `/mux/session/${alpha}?tab=${alpha}&tab=${beta}`;
  await page.addInitScript(setPresentation, { view: "sessions", pair });
  await page.goto(href);

  const navigator = await context.newPage();
  await navigator.addInitScript(setPresentation, { view: "navigation", pair });
  await navigator.goto(href);
  const sessionTab = tab(navigator, alpha);
  await expect(sessionTab).toContainText(alpha);
  await expect(navigator).toHaveTitle(alpha);

  const editTitle = async (previous: string, title: string) => {
    await page.getByRole("heading", { name: previous, exact: true }).getByRole("button").click();
    const dialog = page.getByRole("dialog", { name: "Rename tmux session" });
    await dialog.getByRole("textbox", { name: "Muxdeck title" }).fill(title);
    await dialog.getByRole("button", { name: "Save changes" }).click();
    await expect(page.getByRole("heading", { name: title || alpha, exact: true })).toBeVisible();
  };

  const title = "Desktop session display title";
  await editTitle(alpha, title);
  await expect(sessionTab).toContainText(title);
  await expect(navigator).toHaveTitle(title);

  await editTitle(title, "");
  await expect(sessionTab).toContainText(alpha);
  await expect(navigator).toHaveTitle(alpha);
});

test("the navigator opens saved pane views on the paired display", async ({ page, context }) => {
  const response = await context.request.post("/mux/api/workspaces", {
    data: {
      name: "Desktop window fixture", tabs: [alpha, beta], activeSession: alpha, groups: [],
      paneLayouts: [{ id: "pair", name: "Pair", root: {
        id: "split", kind: "split", direction: "horizontal", ratio: 0.5,
        first: { id: "left", kind: "pane", session: alpha },
        second: { id: "right", kind: "pane", session: beta },
      } }],
    },
  });
  expect(response.ok()).toBe(true);
  const { workspace } = await response.json() as { workspace: SavedWorkspace };
  workspaceIds.push(workspace.id);
  const href = `/mux/session/${alpha}?workspace=${workspace.id}`;
  const navigator = await context.newPage();
  await connectNativePair(page, navigator, false);
  await page.goto(href);
  await expect(page.locator(".terminal-view")).toBeVisible();

  await navigator.goto(href);
  const paneTab = nav(navigator).locator('[data-workspace-pane-layout-id="pair"]').getByRole("tab");
  await paneTab.click();
  await expect(paneTab).toHaveAttribute("aria-selected", "true");
  await expect(page.locator(".workspace-pane-leaf")).toHaveCount(2);
  await expect(nav(page)).toHaveCount(0);
  await expect(navigator.locator(".workspace-pane-leaf")).toHaveCount(0);
  await page.evaluate(setPresentation, { view: "sessions", pair, nativeControls: true });
  await navigator.evaluate(setPresentation, { view: "navigation", pair, nativeControls: true });
  const control = navigator;
  const activeHeading = control.getByRole("heading", { level: 1 });
  await expect(activeHeading).toHaveText(alpha);
  await composer(control).fill("left pane draft");
  const right = page.locator('[data-pane-id="right"]');
  await right.locator(".workspace-pane-leaf-mark").click();
  await expect(activeHeading).toHaveText(beta);
  await expect(composer(control)).toHaveValue("");
  await composer(control).fill("right pane draft");
  await expect(page.locator('[data-pane-id="left"] .staged-composer textarea')).toHaveValue("left pane draft");
  await expect(right.locator(".staged-composer")).toBeHidden();
  await tab(control, beta).click();
  await expect(page).toHaveURL(new RegExp(`/session/${beta}\\?`));
  await expect(composer(control)).toHaveValue("right pane draft");
  await control.close();
  await page.evaluate(setPresentation, null);
  await expect(composer(page)).toHaveValue("right pane draft");
});

test("a native theme request changes only its window and survives session switches and reload", async ({ page, context }) => {
  const href = `/mux/session/${alpha}?tab=${alpha}&tab=${beta}`;
  await page.addInitScript(installNativeWindow, "session-window");
  await page.addInitScript(setPresentation, { view: "sessions", pair });
  await page.goto(href);
  const sessionRoot = page.locator("html");
  await expect(sessionRoot).toHaveAttribute("data-reported-theme", "muxdeck");

  const navigator = await context.newPage();
  await navigator.addInitScript(installNativeWindow, "navigator-window");
  await navigator.addInitScript(setPresentation, { view: "navigation", pair });
  await navigator.goto(href);
  const navigatorRoot = navigator.locator("html");
  await expect(navigatorRoot).toHaveAttribute("data-reported-theme-choices", /paper/);

  await chooseWindowTheme(navigator, "paper");
  await expect(navigatorRoot).toHaveAttribute("data-reported-theme", "paper");
  await expect(navigatorRoot).toHaveAttribute("data-theme", "light");
  await expect(sessionRoot).toHaveAttribute("data-reported-theme", "muxdeck");
  await chooseWindowTheme(page, "nord");
  await expect(sessionRoot).toHaveAttribute("data-palette", "nord");
  await expect(navigatorRoot).toHaveAttribute("data-palette", "paper");

  await tab(navigator, beta).click();
  await expect(page).toHaveURL(new RegExp(`/session/${beta}\\?`));
  await Promise.all([page.reload(), navigator.reload()]);
  await expect(sessionRoot).toHaveAttribute("data-reported-theme", "nord");
  await expect(navigatorRoot).toHaveAttribute("data-reported-theme", "paper");

  const ordinaryWindow = await context.newPage();
  await ordinaryWindow.goto("/mux/");
  await expect(ordinaryWindow.locator("html")).toHaveAttribute("data-palette", "muxdeck");
});
