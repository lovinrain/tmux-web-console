import { execFileSync } from "node:child_process";
import { writeFileSync } from "node:fs";
import { expect, test, type Page, type Route } from "@playwright/test";
import { E2E_AUTH_PASSWORD, E2E_AUTH_USERNAME } from "./authFixture";
import type { SessionInventoryVersion } from "../src/api";
import { THEME_PALETTES } from "../src/themePresets";
import type { Session } from "../src/types";

const socket = process.env.MUXDECK_PLAYWRIGHT_TMUX_SOCKET;
if (!socket?.startsWith("muxdeck-playwright-")) {
  throw new Error("Theme preset checks require the disposable Playwright socket");
}
const tmux = ["-L", socket];
const sessionName = `muxdeck-theme-presets-${process.pid}`;
const sessionUrl = `/mux/session/${sessionName}?tab=${sessionName}`;
const createdSessions: string[] = [];
const createdWorkspaces: string[] = [];

function measureControlSurface(element: Element) {
  const style = getComputedStyle(element);
  const canvas = document.createElement("canvas");
  canvas.width = canvas.height = 1;
  const context = canvas.getContext("2d", { willReadFrequently: true })!;
  const luminance = (color: string) => {
    context.clearRect(0, 0, 1, 1);
    context.fillStyle = color;
    context.fillRect(0, 0, 1, 1);
    const channels = Array.from(context.getImageData(0, 0, 1, 1).data).slice(0, 3).map((channel) => {
      const value = channel / 255;
      return value <= 0.04045 ? value / 12.92 : ((value + 0.055) / 1.055) ** 2.4;
    });
    return channels[0] * 0.2126 + channels[1] * 0.7152 + channels[2] * 0.0722;
  };
  const backgroundLuminance = luminance(style.backgroundColor);
  const textLuminance = luminance(style.color);
  return {
    label: element.getAttribute("aria-label"),
    background: style.backgroundColor,
    backgroundLuminance,
    textContrast: (Math.max(backgroundLuminance, textLuminance) + 0.05)
      / (Math.min(backgroundLuminance, textLuminance) + 0.05),
  };
}

async function choosePreset(page: Page, name: string): Promise<void> {
  const opener = page.getByRole("button", { name: "Choose themes", exact: true });
  if (!await opener.isVisible()) {
    await page.getByRole("button", { name: /Show all console controls/ }).click();
  }
  await opener.click();
  const dialog = page.getByRole("dialog", { name: "Themes", exact: true });
  await expect(dialog).toBeVisible();
  // A selected palette still needs a click to preview its dark/light mode.
  await dialog.getByRole("radio", { name, exact: true }).click();
  await expect(dialog.getByRole("radio", { name, exact: true })).toBeChecked();
  await page.keyboard.press("Escape");
  await expect(dialog).not.toBeVisible();
}

async function expectTerminalColors(page: Page, background: string, foreground: string): Promise<void> {
  await expect(page.locator(".terminal-stage")).toHaveCSS("background-color", background);
  // Xterm 6 paints its active scroll layer; its legacy .xterm-viewport keeps
  // the default black CSS and is not the visible terminal background.
  await expect(page.locator(".xterm-scrollable-element")).toHaveCSS("background-color", background);
  await expect(page.locator(".xterm-rows")).toHaveCSS("color", foreground);
}

function sessionIdentity(): string {
  return execFileSync("tmux", [
    ...tmux, "list-panes", "-t", `=${sessionName}`,
    "-F", "#{session_id}:#{pane_id}:#{pane_pid}:#{pane_width}:#{pane_height}",
  ], { encoding: "utf8" }).trim();
}

test.use({ viewport: { width: 1440, height: 900 } });

test.beforeAll(() => {
  execFileSync("tmux", [
    ...tmux, "new-session", "-d", "-s", sessionName,
    "bash", "--noprofile", "--norc",
  ]);
  createdSessions.push(sessionName);
});

test.beforeEach(async ({ context }) => {
  expect((await context.request.post("/mux/api/auth/login", {
    data: { username: E2E_AUTH_USERNAME, password: E2E_AUTH_PASSWORD },
  })).ok()).toBe(true);
});

test.afterAll(async ({ request }) => {
  if (createdWorkspaces.length > 0) {
    expect((await request.post("/mux/api/auth/login", {
      data: { username: E2E_AUTH_USERNAME, password: E2E_AUTH_PASSWORD },
    })).ok()).toBe(true);
    for (const id of createdWorkspaces) {
      expect((await request.delete(`/mux/api/workspaces/${id}`)).ok()).toBe(true);
    }
  }
  for (const name of createdSessions) {
    try {
      execFileSync("tmux", [...tmux, "kill-session", "-t", `=${name}`]);
    } catch {
      // Only exact fixture sessions on the required disposable socket are eligible.
    }
  }
});

test("dark and light presets stay independent through toggles and reloads", async ({ page }, testInfo) => {
  await page.goto("/mux/");
  const canvas = page.locator(".dashboard-shell");
  const card = page.locator(".session-card").filter({ hasText: sessionName }).first();
  await expect(card).toBeVisible();

  await choosePreset(page, "Nord");
  await expect(page.locator("html")).toHaveAttribute("data-theme", "dark");
  await expect(page.locator("html")).toHaveAttribute("data-palette", "nord");
  await expect(canvas).toHaveCSS("background-color", "rgb(46, 52, 64)");
  await expect(card).toHaveCSS("background-color", "rgb(59, 66, 82)");
  await expect(page.locator(".saved-workspaces-empty")).toHaveCSS("background-color", "rgb(59, 66, 82)");
  await page.screenshot({ path: testInfo.outputPath("dashboard-nord.png"), animations: "disabled" });

  await choosePreset(page, "Solarized Light");
  await expect(page.locator("html")).toHaveAttribute("data-theme", "light");
  await expect(page.locator("html")).toHaveAttribute("data-palette", "solarized-light");
  await expect(canvas).toHaveCSS("background-color", "rgb(253, 246, 227)");
  await expect(card).toHaveCSS("background-color", "rgb(255, 251, 239)");
  await expect(page.locator(".saved-workspaces-empty")).toHaveCSS("background-color", "rgb(255, 251, 239)");
  await expect.poll(() => page.evaluate(() => JSON.parse(localStorage.getItem("muxdeck-theme-palettes")!)))
    .toEqual({ dark: "nord", light: "solarized-light" });
  await page.screenshot({ path: testInfo.outputPath("dashboard-solarized-light.png"), animations: "disabled" });

  const toggle = page.getByRole("button", { name: "Light theme", exact: true });
  await toggle.click();
  await expect(page.locator("html")).toHaveAttribute("data-palette", "nord");
  await expect(canvas).toHaveCSS("background-color", "rgb(46, 52, 64)");
  await expect(card).toHaveCSS("background-color", "rgb(59, 66, 82)");
  await toggle.click();
  await expect(page.locator("html")).toHaveAttribute("data-palette", "solarized-light");
  await expect(card).toHaveCSS("background-color", "rgb(255, 251, 239)");

  await page.reload();
  await expect(page.locator("html")).toHaveAttribute("data-theme", "light");
  await expect(page.locator("html")).toHaveAttribute("data-palette", "solarized-light");
  await expect(canvas).toHaveCSS("background-color", "rgb(253, 246, 227)");
  await page.getByRole("button", { name: "Choose themes", exact: true }).click();
  const dialog = page.getByRole("dialog", { name: "Themes", exact: true });
  await expect(dialog.getByRole("radio", { name: "Nord", exact: true })).toBeChecked();
  await expect(dialog.getByRole("radio", { name: "Solarized Light", exact: true })).toBeChecked();
  // Clicking an already checked radio must preview its mode too. check() would
  // skip the native click and would miss this browser interaction.
  await dialog.getByRole("radio", { name: "Nord", exact: true }).click();
  await expect(page.locator("html")).toHaveAttribute("data-theme", "dark");
  await expect(page.locator("html")).toHaveAttribute("data-palette", "nord");
  await page.keyboard.press("Escape");
  await toggle.click();
  await expect(page.locator("html")).toHaveAttribute("data-theme", "light");
  await expect(page.locator("html")).toHaveAttribute("data-palette", "solarized-light");
});

test("narrow theme chooser has accessible groups, keyboard selection, and Escape focus return", async ({ page }, testInfo) => {
  await page.setViewportSize({ width: 390, height: 844 });
  await page.goto("/mux/");
  const opener = page.getByRole("button", { name: "Choose themes", exact: true });
  await expect(opener).toBeInViewport();
  await opener.click();
  const dialog = page.getByRole("dialog", { name: "Themes", exact: true });
  await expect(dialog).toBeVisible();
  await expect(dialog.getByRole("group", { name: "Dark themes", exact: true }).getByRole("radio"))
    .toHaveCount(4);
  await expect(dialog.getByRole("group", { name: "Light themes", exact: true }).getByRole("radio"))
    .toHaveCount(4);
  await expect(dialog.getByRole("radio", { name: "Rosé Pine Dawn", exact: true })).toBeInViewport();
  expect(await dialog.evaluate((element) => element.scrollWidth <= element.clientWidth)).toBe(true);
  expect(await page.evaluate(() => document.documentElement.scrollWidth <= window.innerWidth)).toBe(true);
  const bounds = (await dialog.boundingBox())!;
  expect(bounds.x).toBeGreaterThanOrEqual(0);
  expect(bounds.x + bounds.width).toBeLessThanOrEqual(391);

  const nord = dialog.getByRole("radio", { name: "Nord", exact: true });
  await nord.focus();
  await page.keyboard.press("Space");
  await expect(nord).toBeChecked();
  await expect(page.locator("html")).toHaveAttribute("data-palette", "nord");
  await page.keyboard.press("ArrowRight");
  await expect(dialog.getByRole("radio", { name: "Dracula", exact: true })).toBeChecked();
  await expect(page.locator("html")).toHaveAttribute("data-palette", "dracula");
  await page.keyboard.press("Tab");
  expect(await dialog.evaluate((element) => element.contains(document.activeElement))).toBe(true);
  await page.screenshot({ path: testInfo.outputPath("theme-chooser-narrow.png"), animations: "disabled" });
  await page.keyboard.press("Escape");
  await expect(dialog).not.toBeVisible();
  await expect(opener).toBeFocused();
});

test("unchecked ready names preserve selection and contrast in every palette, survive refresh, and clear on a new visit", async ({ page }, testInfo) => {
  test.setTimeout(90_000);
  await page.addInitScript(() => {
    localStorage.setItem("muxdeck-desktop-tab-orientation", "vertical");
    localStorage.setItem("muxdeck-desktop-tab-rail-width", "480");
  });
  const otherName = `${sessionName}-also-ready`;
  execFileSync("tmux", [...tmux, "new-session", "-d", "-s", otherName, "bash", "--noprofile", "--norc"]);
  createdSessions.push(otherName);
  const inventory = await (await page.request.get("/mux/api/sessions")).json() as {
    sessions: Session[];
    inventoryVersion: SessionInventoryVersion;
  };
  let inventoryRevision = inventory.inventoryVersion.revision;
  const live = inventory.sessions.find((session) => session.name === sessionName)!;
  const otherLive = inventory.sessions.find((session) => session.name === otherName)!;
  expect(live).toBeDefined();
  expect(otherLive).toBeDefined();
  const saved = await page.request.post("/mux/api/workspaces", {
    data: { name: "Unread presentation", tabs: [sessionName, otherName], activeSession: sessionName },
  });
  expect(saved.ok()).toBe(true);
  const workspaceId = (await saved.json()).workspace.id as string;
  createdWorkspaces.push(workspaceId);
  let snapshot: Session = { ...live, customTitle: "Completed one", agentState: "working" };
  let otherSnapshot: Session = { ...otherLive, customTitle: "Completed two", agentState: "working" };
  const fulfillInventory = (route: Route) => route.fulfill({
    json: {
      ...inventory,
      inventoryVersion: { ...inventory.inventoryVersion, revision: inventoryRevision },
      sessions: inventory.sessions.map((session) => session.name === sessionName
        ? snapshot : session.name === otherName ? otherSnapshot : session),
    },
  });
  // This fixture controls inventory and attention together. The independent
  // browser spec exercises the real stream; palette checks use polling.
  await page.context().route("**/api/sessions/stream", (route) => route.abort());
  const fulfillAttention = async (route: Route) => {
    const current = route.request().url().includes(encodeURIComponent(otherName))
      ? otherSnapshot : snapshot;
    const body = route.request().postDataJSON() as { action: "read" | "unread"; latestReadyEvent: number };
    const cursor = current.readyAttention!;
    const readyAttention = body.action === "read"
      ? { ...cursor, lastCheckedEvent: Math.max(cursor.lastCheckedEvent, body.latestReadyEvent) }
      : { ...cursor, latestReadyEvent: cursor.latestReadyEvent + Number(cursor.latestReadyEvent === cursor.lastCheckedEvent) };
    if (current === otherSnapshot) otherSnapshot = { ...current, readyAttention };
    else snapshot = { ...current, readyAttention };
    inventoryRevision += 1;
    await route.fulfill({ json: { readyAttention } });
  };
  await page.context().route("**/api/sessions/*/attention", fulfillAttention);
  await page.route("**/api/sessions", fulfillInventory);
  await page.goto(`${sessionUrl}&tab=${otherName}&workspace=${workspaceId}`);
  const actions = page.getByRole("group", { name: "Workspace and current tab actions", exact: true });
  const rename = actions.getByRole("button", { name: "Rename workspace Unread presentation", exact: true });
  const unread = actions.locator(".workspace-mark-unread-button");
  const expectSharedActionRow = async () => {
    const [left, right] = await Promise.all([rename.boundingBox(), unread.boundingBox()]);
    expect(left).not.toBeNull();
    expect(right).not.toBeNull();
    expect(left!.y).toBeCloseTo(right!.y, 2);
    expect(left!.height).toBeCloseTo(right!.height, 2);
    expect(left!.x + left!.width).toBeLessThanOrEqual(right!.x);
    expect(await actions.evaluate((element) => element.scrollWidth <= element.clientWidth)).toBe(true);
  };
  await expect(rename).toBeVisible();
  await expectSharedActionRow();
  const tab = page.locator(`.workspace-tab[data-workspace-session-name="${sessionName}"]`);
  const otherTab = page.locator(`.workspace-tab[data-workspace-session-name="${otherName}"]`);
  await expect(tab.locator(".workspace-state-dot")).toHaveClass(/working/);
  await expect(otherTab.locator(".workspace-state-dot")).toHaveClass(/working/);
  await tab.getByRole("tab").click();
  snapshot = { ...snapshot, agentState: "waiting_human", agentStateChangedAt: live.agentStateChangedAt + 1,
    readyAttention: { latestReadyEvent: 1, lastCheckedEvent: 0 } };
  otherSnapshot = { ...otherSnapshot, agentState: "waiting_human", agentStateChangedAt: otherLive.agentStateChangedAt + 1,
    readyAttention: { latestReadyEvent: 1, lastCheckedEvent: 0 } };
  inventoryRevision += 1;
  await expect(tab).toHaveAttribute("data-ready-unchecked", "true", { timeout: 10_000 });
  await expect(otherTab).toHaveAttribute("data-ready-unchecked", "true");
  await expect(tab.getByRole("tab")).toHaveAttribute("aria-selected", "true");
  await expect(otherTab.getByRole("tab")).toHaveAttribute("aria-selected", "false");
  await expect(tab.getByRole("tab")).toHaveAccessibleName(/unread/);
  await page.reload();
  await expect(tab).toHaveAttribute("data-ready-unchecked", "true");
  await expect(otherTab).toHaveAttribute("data-ready-unchecked", "true");
  await page.addStyleTag({ content: ".workspace-tab { transition: none !important; }" });

  const colors: unknown[] = [];
  const controlColors: unknown[] = [];
  const lightControls = [
    page.getByRole("button", { name: "Move / Nest", exact: true }),
    page.getByRole("button", { name: "Stable sort tabs: non-working first, then working", exact: true }),
    page.getByRole("button", { name: "Create multi-pane view", exact: true }),
    page.getByRole("button", { name: "Quick new temporary session", exact: true }),
  ];
  for (const palette of THEME_PALETTES) {
    await choosePreset(page, palette.name);
    await expect(page.locator("html")).toHaveAttribute("data-palette", palette.id);
    await expectSharedActionRow();
    if (palette.mode === "light") {
      for (const control of lightControls) {
        const surface = await control.evaluate(measureControlSurface);
        expect(surface.backgroundLuminance, `${palette.name}: ${surface.label}`).toBeGreaterThan(0.6);
        expect(surface.textContrast, `${palette.name}: ${surface.label}`).toBeGreaterThanOrEqual(4.5);
        controlColors.push({ palette: palette.id, ...surface });
      }
      await page.screenshot({ path: testInfo.outputPath(`sidebar-light-${palette.id}.png`), animations: "disabled" });
    }
    const presentations = [];
    for (const candidate of [tab, otherTab]) {
      const presentation = await candidate.evaluate((element) => {
        const canvas = document.createElement("canvas");
        canvas.width = canvas.height = 1;
        const context = canvas.getContext("2d", { willReadFrequently: true })!;
        const luminance = (color: string) => {
          context.clearRect(0, 0, 1, 1);
          context.fillStyle = color;
          context.fillRect(0, 0, 1, 1);
          const channels = Array.from(context.getImageData(0, 0, 1, 1).data).slice(0, 3).map((channel) => {
            const value = channel / 255;
            return value <= 0.04045 ? value / 12.92 : ((value + 0.055) / 1.055) ** 2.4;
          });
          return channels[0] * 0.2126 + channels[1] * 0.7152 + channels[2] * 0.0722;
        };
        const ratio = (left: string, right: string) => {
          const first = luminance(left), second = luminance(right);
          return (Math.max(first, second) + 0.05) / (Math.min(first, second) + 0.05);
        };
        const title = element.querySelector(".workspace-tab-title")!;
        const control = element.querySelector('[role="tab"]')!;
        const dot = element.querySelector(".workspace-state-dot")!;
        const appearance = () => {
          const rowStyle = getComputedStyle(element);
          const titleStyle = getComputedStyle(title);
          const markerStyle = getComputedStyle(element, "::after");
          const dotStyle = getComputedStyle(dot);
          const dotRingOutset = parseFloat(dotStyle.outlineWidth) + parseFloat(dotStyle.outlineOffset);
          const dotBounds = dot.getBoundingClientRect();
          const titleBackground = titleStyle.backgroundColor === "rgba(0, 0, 0, 0)"
            ? rowStyle.backgroundColor : titleStyle.backgroundColor;
          return {
            background: rowStyle.backgroundColor,
            height: rowStyle.height,
            border: rowStyle.borderTopColor,
            marker: markerStyle.borderInlineStartColor,
            markerWidth: markerStyle.borderWidth,
            markerStyle: markerStyle.borderStyle,
            markerInset: markerStyle.inset,
            markerRadius: markerStyle.borderRadius,
            markerContrast: ratio(markerStyle.borderInlineStartColor, rowStyle.backgroundColor),
            dotRingStyle: dotStyle.outlineStyle,
            dotRingWidth: dotStyle.outlineWidth,
            dotRingDiameter: dotBounds.width + 2 * dotRingOutset,
            dotRingContrast: ratio(dotStyle.outlineColor, rowStyle.backgroundColor),
            dotRingClearsTitle: dotBounds.right + dotRingOutset <= title.getBoundingClientRect().left,
            text: titleStyle.color,
            textContrast: ratio(titleStyle.color, titleBackground),
            weight: Number(titleStyle.fontWeight),
            controlText: getComputedStyle(control).color,
          };
        };
        const ready = appearance();
        element.removeAttribute("data-ready-unchecked");
        const normal = appearance();
        element.setAttribute("data-ready-unchecked", "true");
        return {
          ...ready,
          active: element.classList.contains("active"),
          normalBackground: normal.background,
          normalBorder: normal.border,
          normalMarker: normal.marker,
          normalText: normal.text,
          normalControlText: normal.controlText,
          normalTextContrast: normal.textContrast,
          normalWeight: normal.weight,
        };
      });
      expect(presentation.background, palette.name).toBe(presentation.normalBackground);
      expect(presentation.border, palette.name).toBe(presentation.normalBorder);
      expect(presentation.marker, palette.name).toBe(presentation.normalMarker);
      expect(presentation.controlText, palette.name).toBe(presentation.normalControlText);
      expect(presentation.text, palette.name).not.toBe(presentation.normalText);
      expect(presentation.weight, palette.name).toBeGreaterThanOrEqual(700);
      expect(presentation.textContrast, palette.name).toBeGreaterThanOrEqual(4.5);
      presentations.push(presentation);
      colors.push({ palette: palette.id, ...presentation });
    }
    expect(presentations.map(({ active }) => active), palette.name).toEqual([true, false]);
    const [current, inactive] = presentations;
    expect(current.background, palette.name).not.toBe(inactive.background);
    expect(current.height, palette.name).toBe("42px");
    expect(current.height, palette.name).toBe(inactive.height);
    expect(current.normalWeight, palette.name).toBeGreaterThan(inactive.normalWeight);
    expect(current.normalTextContrast, palette.name).toBeGreaterThanOrEqual(4.5);
    expect(current.markerWidth, palette.name).toBe("3px");
    expect(current.markerStyle, palette.name).toBe("solid");
    expect(current.markerInset, palette.name).toBe("0px");
    expect(current.markerRadius, palette.name).toBe("999px");
    expect(current.markerContrast, palette.name).toBeGreaterThanOrEqual(5);
    expect(current.dotRingStyle, palette.name).toBe("solid");
    expect(current.dotRingWidth, palette.name).toBe("5px");
    expect(current.dotRingDiameter, palette.name).toBe(29);
    expect(current.dotRingContrast, palette.name).toBeGreaterThanOrEqual(5);
    expect(current.dotRingClearsTitle, palette.name).toBe(true);
    expect(inactive.markerWidth, palette.name).toBe("0px");
    expect(inactive.dotRingStyle, palette.name).toBe("none");
    if (palette.id === "muxdeck") {
      await page.screenshot({ path: testInfo.outputPath("ready-unchecked-muxdeck.png"), animations: "disabled" });
    }
  }
  const colorsPath = testInfo.outputPath("ready-tab-palette-colors.json");
  writeFileSync(colorsPath, JSON.stringify(colors, null, 2));
  await testInfo.attach("ready-tab-palette-colors", { path: colorsPath, contentType: "application/json" });
  for (const control of lightControls) {
    await control.hover();
    expect((await control.evaluate(measureControlSurface)).backgroundLuminance).toBeGreaterThan(0.6);
    await page.mouse.move(1000, 850);
    await control.focus();
    expect((await control.evaluate(measureControlSurface)).backgroundLuminance).toBeGreaterThan(0.6);
    await page.getByRole("button", { name: "Choose themes", exact: true }).focus();
  }
  const controlColorsPath = testInfo.outputPath("sidebar-control-palettes.json");
  writeFileSync(controlColorsPath, JSON.stringify(controlColors, null, 2));
  await testInfo.attach("sidebar-control-palettes", { path: controlColorsPath, contentType: "application/json" });
  await page.screenshot({ path: testInfo.outputPath("ready-unchecked-rose-pine-dawn.png"), animations: "disabled" });

  const resize = page.getByRole("separator", { name: "Resize vertical session tabs", exact: true });
  for (const key of ["Enter", "Home"]) {
    await resize.press(key);
    await expectSharedActionRow();
    await page.screenshot({ path: testInfo.outputPath(`rename-unread-row-${key.toLowerCase()}.png`), animations: "disabled" });
  }
  await expect(tab.locator(".workspace-tab-title")).toBeHidden();
  await expect(tab).toHaveCSS("height", "40px");
  await expect(otherTab).toHaveCSS("height", "40px");
  await expect(tab).toHaveCSS("border-radius", "999px");
  const compactLayout = await tab.locator(".workspace-tab-compact-index").evaluate((index) => {
    const originalIndex = index.dataset.index!;
    index.dataset.index = "123";
    const row = index.closest(".workspace-tab")!;
    const markerWidth = parseFloat(getComputedStyle(row, "::after").borderBottomWidth);
    const rowBounds = row.getBoundingClientRect();
    const indexBounds = index.getBoundingClientRect();
    const indexFits = index.scrollWidth <= index.clientWidth
      && indexBounds.bottom <= rowBounds.bottom - row.clientTop - markerWidth;
    index.dataset.index = originalIndex;
    const dot = row.querySelector(".workspace-state-dot")!;
    const icon = row.querySelector(".session-agent-icon")!;
    const dotStyle = getComputedStyle(dot);
    const ringOutset = parseFloat(dotStyle.outlineWidth) + parseFloat(dotStyle.outlineOffset);
    const dotBounds = dot.getBoundingClientRect();
    return {
      indexFits,
      ringWidth: dotStyle.outlineWidth,
      ringDiameter: dotBounds.width + 2 * ringOutset,
      ringFits: dotBounds.top - ringOutset >= rowBounds.top + row.clientTop + markerWidth
        && dotBounds.bottom + ringOutset <= indexBounds.top
        && dotBounds.right + ringOutset <= icon.getBoundingClientRect().left,
    };
  });
  expect(compactLayout).toEqual({
    indexFits: true,
    ringWidth: "4px",
    ringDiameter: 21,
    ringFits: true,
  });
  await resize.press("End");

  await page.getByRole("button", { name: "Vertical session tabs", exact: true }).click();
  await expect(page.getByRole("tablist", { name: "Session workspace tabs" })).toHaveAttribute("aria-orientation", "horizontal");
  await expect(tab).toHaveAttribute("data-ready-unchecked", "true");
  await expect(otherTab).toHaveAttribute("data-ready-unchecked", "true");
  await page.getByRole("button", { name: "Vertical session tabs", exact: true }).click();
  await expect(page.getByRole("tablist", { name: "Session workspace tabs" })).toHaveAttribute("aria-orientation", "vertical");
  await expect(tab).toHaveAttribute("data-ready-unchecked", "true");
  await expect(otherTab).toHaveAttribute("data-ready-unchecked", "true");
  await page.screenshot({ path: testInfo.outputPath("ready-unchecked-side-tabs.png"), animations: "disabled" });

  await tab.getByRole("tab").click({ modifiers: ["Control"] });
  await expect(tab).toHaveAttribute("data-ready-unchecked", "true");
  await tab.getByRole("tab").click();
  await expect(tab).not.toHaveAttribute("data-ready-unchecked");
  await expect(otherTab).toHaveAttribute("data-ready-unchecked", "true");
  await page.reload();
  await expect(tab.locator(".workspace-state-dot")).toHaveClass(/waiting_human/);
  await expect(tab).not.toHaveAttribute("data-ready-unchecked");
  await expect(otherTab).toHaveAttribute("data-ready-unchecked", "true");

  const peer = await page.context().newPage();
  try {
    await peer.route("**/api/sessions", fulfillInventory);
    await peer.goto(page.url());
    const peerTab = peer.locator(`.workspace-tab[data-workspace-session-name="${sessionName}"]`);
    await expect(peerTab).not.toHaveAttribute("data-ready-unchecked");
    await expect(page.getByRole("button", { name: "Mark as unread", exact: true })).toBeEnabled();
    await page.getByRole("button", { name: "Mark as unread", exact: true }).click();
    await expect(tab).toHaveAttribute("data-ready-unchecked", "true");
    await expect(tab.getByRole("tab")).toHaveAttribute("aria-selected", "true");
    await expect(page.getByRole("button", { name: "Already unread", exact: true })).toBeDisabled();
    await expect(peerTab).toHaveAttribute("data-ready-unchecked", "true", { timeout: 10_000 });
    await page.reload();
    await expect(tab).toHaveAttribute("data-ready-unchecked", "true");
    await page.screenshot({ path: testInfo.outputPath("marked-unread-side-tabs.png"), animations: "disabled" });

    await peerTab.getByRole("tab").click();
    await expect(peerTab).not.toHaveAttribute("data-ready-unchecked");
    await expect(tab).not.toHaveAttribute("data-ready-unchecked", "true", { timeout: 10_000 });
    await expect(otherTab).toHaveAttribute("data-ready-unchecked", "true");
    await expect(page.getByRole("button", { name: "Mark as unread", exact: true })).toBeEnabled();
  } finally {
    await peer.close();
  }
  await otherTab.getByRole("tab").click();
  await expect(otherTab).toHaveCSS("border-radius", "999px");
  await expect(tab).toHaveCSS("border-radius", "3px");
});

test("live console applies presets without reconnecting, input, or tmux resizing", async ({ page }, testInfo) => {
  let terminalSocketCount = 0;
  let terminalSocketCloses = 0;
  const inputFrames: string[] = [];
  page.on("websocket", (socket) => {
    if (!socket.url().includes("/ws/terminal")) return;
    terminalSocketCount += 1;
    socket.on("close", () => { terminalSocketCloses += 1; });
    socket.on("framesent", ({ payload }) => {
      if (typeof payload === "string") {
        try {
          const message = JSON.parse(payload);
          if (message.type === "resize" || message.type === "history") return;
        } catch {
          // Raw terminal input remains part of the assertion.
        }
      }
      inputFrames.push(String(payload));
    });
  });
  await page.goto(sessionUrl);
  await expect(page.locator(".connection-badge")).toContainText("Live");
  await page.getByRole("button", { name: "Fit active", exact: true }).click();
  await expect(page.getByRole("button", { name: "Size protected", exact: true })).toBeVisible();
  await expect.poll(() => terminalSocketCount).toBe(2);
  await expect.poll(() => terminalSocketCloses).toBe(1);
  await expect(page.locator(".connection-badge")).toContainText("Live");
  const socketsBefore = terminalSocketCount;
  const closesBefore = terminalSocketCloses;
  const framesBefore = inputFrames.length;
  const identityBefore = sessionIdentity();

  await choosePreset(page, "Nord");
  await expectTerminalColors(page, "rgb(46, 52, 64)", "rgb(236, 239, 244)");
  await choosePreset(page, "Solarized Light");
  await expectTerminalColors(page, "rgb(253, 246, 227)", "rgb(88, 110, 117)");
  await page.getByRole("button", { name: "Light theme", exact: true }).click();
  await expectTerminalColors(page, "rgb(46, 52, 64)", "rgb(236, 239, 244)");
  await page.screenshot({ path: testInfo.outputPath("console-nord.png"), animations: "disabled" });
  expect(sessionIdentity()).toBe(identityBefore);

  // On narrower desktops the chooser lives in the control tray. Its portal
  // must own clicks/Escape and return focus without hiding that opener.
  await page.setViewportSize({ width: 672, height: 900 });
  const trayToggle = page.getByRole("button", { name: /Show all console controls/ });
  await trayToggle.click();
  const tray = page.getByRole("group", { name: "All console controls", exact: true });
  const opener = tray.getByRole("button", { name: "Choose themes", exact: true });
  await opener.click();
  const dialog = page.getByRole("dialog", { name: "Themes", exact: true });
  const light = dialog.getByRole("radio", { name: "Solarized Light", exact: true });
  await expect(light).toBeChecked();
  await light.click();
  await expect(page.locator("html")).toHaveAttribute("data-theme", "light");
  await expectTerminalColors(page, "rgb(253, 246, 227)", "rgb(88, 110, 117)");
  await expect(tray).toBeVisible();
  await page.keyboard.press("Escape");
  await expect(dialog).not.toBeVisible();
  await expect(tray).toBeVisible();
  await expect(opener).toBeFocused();
  await page.keyboard.press("Escape");
  await expect(tray).toHaveCount(0);
  await expect(trayToggle).toBeFocused();

  await expect(page.locator(".connection-badge")).toContainText("Live");
  expect(terminalSocketCount).toBe(socketsBefore);
  expect(terminalSocketCloses).toBe(closesBefore);
  expect(inputFrames).toHaveLength(framesBefore);
  expect(sessionIdentity().split(":").slice(0, 3)).toEqual(identityBefore.split(":").slice(0, 3));
});
