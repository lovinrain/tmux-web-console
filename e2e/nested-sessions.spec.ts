import { execFileSync } from "node:child_process";
import { mkdirSync } from "node:fs";
import { join } from "node:path";
import { expect, test, type APIRequestContext, type Page } from "@playwright/test";
import type { SavedWorkspace } from "../src/api";
import { E2E_AUTH_PASSWORD, E2E_AUTH_USERNAME } from "./authFixture";

const socketName = process.env.MUXDECK_PLAYWRIGHT_TMUX_SOCKET;
if (!socketName?.startsWith("muxdeck-playwright-")) {
  throw new Error("Nested-session fixtures require the disposable Playwright tmux socket");
}
const tmux = ["-L", socketName];
const sourceName = `muxdeck-nested-${process.pid}`;
const workspaceIds: string[] = [];
const reviewDirectory = "/tmp/muxdeck-nested-sessions-review";
const tabRows = (page: Page) => page.locator(".workspace-tab[data-workspace-session-name]");
const tabRow = (page: Page, name: string) => page.locator(
  `.workspace-tab[data-workspace-session-name="${name}"]`,
);

test.use({ viewport: { width: 1440, height: 900 } });

test.beforeAll(() => {
  mkdirSync(reviewDirectory, { recursive: true });
  execFileSync("tmux", [
    ...tmux, "new-session", "-d", "-s", sourceName, "bash", "--noprofile", "--norc",
  ]);
  // Copy New uses the server's default command. Keep every copied fixture a
  // plain idle shell, with no startup files or terminal input.
  execFileSync("tmux", [...tmux, "set-option", "-g", "default-command", "bash --noprofile --norc"]);
});

test.beforeEach(async ({ context }) => {
  const response = await context.request.post("/mux/api/auth/login", {
    data: { username: E2E_AUTH_USERNAME, password: E2E_AUTH_PASSWORD },
  });
  expect(response.ok()).toBe(true);
  await context.addInitScript(() => {
    localStorage.setItem("muxdeck-desktop-tab-orientation", "vertical");
  });
});

test.afterEach(async ({ context }) => {
  await Promise.all(context.pages().map((page) => page.close()));
  for (const id of workspaceIds.splice(0)) {
    const response = await context.request.delete(`/mux/api/workspaces/${id}`);
    expect(response.ok()).toBe(true);
  }
});

test.afterAll(() => {
  const names = execFileSync("tmux", [...tmux, "list-sessions", "-F", "#{session_name}"], {
    encoding: "utf8",
  }).trim().split("\n");
  // Exact names on the required isolated socket only; never touch live tmux.
  for (const name of names.filter((name) => name === sourceName || name.startsWith(`${sourceName}_`))) {
    execFileSync("tmux", [...tmux, "kill-session", "-t", `=${name}`]);
  }
});

async function readWorkspace(request: APIRequestContext, id: string): Promise<SavedWorkspace> {
  const response = await request.get(`/mux/api/workspaces/${id}`);
  expect(response.ok()).toBe(true);
  return (await response.json()).workspace as SavedWorkspace;
}

async function expectTree(
  page: Page,
  tabs: string[],
  parents: Record<string, string>,
): Promise<void> {
  await expect.poll(() => tabRows(page).evaluateAll((rows) => (
    rows.map((row) => row.getAttribute("data-workspace-session-name"))
  ))).toEqual(tabs);
  for (const name of tabs) {
    const row = tabRow(page, name);
    if (!parents[name]) {
      await expect(row).not.toHaveAttribute("data-session-parent");
      await expect(row).not.toHaveAttribute("data-session-depth");
      continue;
    }
    let depth = 0;
    for (let cursor = name; parents[cursor]; cursor = parents[cursor]) depth++;
    await expect(row).toHaveAttribute("data-session-parent", parents[name]);
    await expect(row).toHaveAttribute("data-session-depth", String(depth));
    await expect(row.getByRole("tab")).toHaveAttribute("aria-description", new RegExp(`Nesting level ${depth}`));
    await expect(row.locator(".workspace-tab-child-marker")).toBeVisible();
  }
}

async function selectTab(page: Page, name: string): Promise<void> {
  await tabRow(page, name).getByRole("tab").click();
  await expect(tabRow(page, name).getByRole("tab")).toHaveAttribute("aria-selected", "true");
  await expect(page.locator(".connection-badge")).toContainText("Live");
}

async function startTabDrag(page: Page, name: string): Promise<void> {
  const tab = tabRow(page, name).getByRole("tab");
  await tab.hover();
  await page.mouse.down();
  const box = (await tab.boundingBox())!;
  await page.mouse.move(box.x + box.width / 2, box.y + box.height / 2 + 12, { steps: 5 });
  await expect(tabRow(page, name)).toHaveAttribute("data-tab-dragging", "true");
}

async function copySession(page: Page, parent: string, child: boolean): Promise<string> {
  await selectTab(page, parent);
  if (child && parent === sourceName) {
    await page.screenshot({ path: join(reviewDirectory, "copy-session-buttons.png") });
  }
  const responsePromise = page.waitForResponse((response) => (
    new URL(response.url()).pathname === `/mux/api/sessions/${parent}/copy`
      && response.request().method() === "POST"
  ));
  if (child) {
    await page.getByRole("button", { name: "Copy child session", exact: true }).click();
  } else {
    await page.getByRole("button", { name: "Copy sibling session", exact: true }).click();
  }
  const response = await responsePromise;
  expect(response.status()).toBe(201);
  const name = (await response.json()).session as string;
  expect(name.startsWith(`${sourceName}_`)).toBe(true);
  await expect(tabRow(page, name).getByRole("tab")).toHaveAttribute("aria-selected", "true");
  await expect(page.locator(".connection-badge")).toContainText("Live");
  return name;
}

test("create, copy and rename open a live terminal while inventory is stale", async ({ page, context }) => {
  const inventory = await context.request.get("/mux/api/sessions");
  expect(inventory.ok()).toBe(true);
  const cached = await inventory.json();
  expect(cached.inventoryVersion).toEqual({ epoch: expect.any(String), revision: expect.any(Number) });
  await page.route("**/mux/api/sessions/stream", (route) => route.fulfill({
    contentType: "text/event-stream",
    body: `event: sessions\ndata: ${JSON.stringify(cached)}\n\n`,
  }));
  await page.route("**/mux/api/sessions", (route) => (
    route.request().method() === "GET" ? route.fulfill({ json: cached }) : route.continue()
  ));
  await page.goto(`/mux/session/${encodeURIComponent(sourceName)}?tab=${encodeURIComponent(sourceName)}`);
  await expect(page.locator(".connection-badge")).toContainText("Live");
  const assertLive = async (name: string) => {
    await expect(page).toHaveURL(new RegExp(`/mux/session/${name}\\\\?`));
    await expect(page.getByRole("heading", { name, exact: true })).toBeVisible();
    await expect(page.locator(".connection-badge")).toContainText("Live", { timeout: 2_000 });
    await expect(page.getByText("This tmux session no longer exists.")).toHaveCount(0);
    await expect(tabRow(page, name).getByRole("tab")).toHaveAttribute("aria-selected", "true");
  };
  const copyResponse = page.waitForResponse((response) => (
    response.request().method() === "POST" && response.url().endsWith("/copy")
  ));
  await page.getByRole("button", { name: "Copy sibling session", exact: true }).click();
  const receipt = await (await copyResponse).json();
  expect(cached.sessions.some((item: { name: string }) => item.name === receipt.session)).toBe(false);
  await assertLive(receipt.session);

  const copiedIdentity = sessionIdentity(receipt.session);
  const renamed = `${sourceName}_stale-renamed`;
  await page.getByRole("button", { name: "Rename tmux session", exact: true }).click();
  const rename = page.getByRole("dialog", { name: "Rename tmux session", exact: true });
  await rename.getByRole("textbox", { name: "Native tmux name" }).fill(renamed);
  await rename.getByRole("button", { name: "Rename session", exact: true }).click();
  await assertLive(renamed);
  expect(sessionIdentity(renamed)).toBe(copiedIdentity);

  const created = `${sourceName}_stale-new`;
  await page.getByRole("button", { name: "New session", exact: true }).click();
  await page.getByRole("textbox", { name: /tmux session name/i }).fill(created);
  await page.getByRole("button", { name: "Create session", exact: true }).click();
  await assertLive(created);
});

function sessionIdentity(name: string): string {
  return execFileSync("tmux", [
    ...tmux, "list-panes", "-t", `=${name}`,
    "-F", "#{session_id}:#{pane_id}:#{pane_pid}:#{pane_dead}",
  ], { encoding: "utf8" }).trim();
}

test("session metadata copies a directory and selected agent resume command", async ({ page, context }) => {
  const identity = sessionIdentity(sourceName);
  const directory = "/work/Agent's project";
  await context.grantPermissions(["clipboard-read", "clipboard-write"]);
  await page.route("**/mux/api/session-history?*", (route) => route.fulfill({ json: {
    entries: [{
      id: "metadata-copy-history", name: sourceName, title: null, names: [sourceName],
      directory, directoryAvailable: true, agentType: "codex", agentSessionId: "codex-id",
      firstSeenAt: 100, lastSeenAt: 200, state: "live", endedAt: null, tabClosedAt: null,
      workspaces: [], agents: [
        { agentType: "claude", agentSessionId: "claude-id", firstSeenAt: 100, lastSeenAt: 150 },
        { agentType: "codex", agentSessionId: "codex-id", firstSeenAt: 150, lastSeenAt: 200 },
      ],
    }], nextOffset: null,
  } }));
  await page.goto(`/mux/session/${sourceName}?tab=${sourceName}`);
  await page.getByRole("button", { name: `Metadata for ${sourceName}`, exact: true }).click();
  const metadata = page.getByRole("dialog", { name: `Metadata for ${sourceName}`, exact: true });
  const claudeCommand = "cd -- '/work/Agent'\\''s project' && claude -r claude-id";
  const claude = metadata.locator(".agent-recovery-reference").filter({ hasText: "claude-id" });
  await expect(claude.locator(".agent-recovery-command code")).toHaveText(claudeCommand);
  await claude.getByRole("button", { name: `Copy resume command for ${sourceName}` }).click();
  await expect.poll(() => page.evaluate(() => navigator.clipboard.readText())).toBe(claudeCommand);
  await expect(claude.getByRole("button")).toHaveText("Copied");

  // Browsers without clipboard permission still offer the full command selected.
  await page.evaluate(() => Object.defineProperty(navigator, "clipboard", { configurable: true, value: undefined }));
  const codex = metadata.locator(".agent-recovery-reference").filter({ hasText: "codex-id" });
  await codex.getByRole("button", { name: `Copy resume command for ${sourceName}` }).click();
  const manual = codex.getByRole("textbox", { name: `Resume command for ${sourceName}, select and copy manually` });
  const codexCommand = "cd -- '/work/Agent'\\''s project' && codex resume codex-id";
  await expect(manual).toHaveValue(codexCommand);
  expect(await manual.evaluate((input: HTMLInputElement) => (
    input.value.slice(input.selectionStart ?? 0, input.selectionEnd ?? 0)
  ))).toBe(codexCommand);
  await page.screenshot({ path: join(reviewDirectory, "session-metadata-resume.png") });
  expect(sessionIdentity(sourceName)).toBe(identity);
});

test("copies preserve sibling or child placement through save, reload, and another browser tab", async ({
  page, context,
}) => {
  test.setTimeout(60_000);
  await page.goto(`/mux/session/${sourceName}?tab=${sourceName}`);
  const child = await copySession(page, sourceName, true);
  const grandchild = await copySession(page, child, true);
  const sibling = await copySession(page, child, false);
  let tabs = [sourceName, child, grandchild, sibling];
  let parents: Record<string, string> = {
    [child]: sourceName, [grandchild]: child, [sibling]: sourceName,
  };
  await expectTree(page, tabs, parents);
  expect(JSON.parse(new URL(page.url()).searchParams.get("tab-parent")!)).toEqual(parents);

  await page.reload();
  await expectTree(page, tabs, parents);
  await page.getByRole("button", { name: "Save workspace", exact: true }).click();
  const dialog = page.getByRole("dialog", { name: "Save this workspace", exact: true });
  await dialog.getByLabel("Workspace name", { exact: true }).fill("Nested browser workspace");
  const savePromise = page.waitForResponse((response) => (
    new URL(response.url()).pathname === "/mux/api/workspaces"
      && response.request().method() === "POST"
  ));
  await dialog.getByRole("button", { name: "Save workspace", exact: true }).click();
  const saveResponse = await savePromise;
  expect(saveResponse.ok()).toBe(true);
  const workspace = (await saveResponse.json()).workspace as SavedWorkspace;
  workspaceIds.push(workspace.id);
  expect(workspace.parents).toEqual(parents);
  await expect(page.locator(".workspace-saved-indicator.saved")).toHaveCount(1);

  const second = await context.newPage();
  await second.goto(page.url());
  await expectTree(second, tabs, parents);
  await selectTab(second, grandchild);
  const syncedChild = await copySession(page, sibling, true);
  tabs = [...tabs, syncedChild];
  parents = { ...parents, [syncedChild]: sibling };
  await expectTree(page, tabs, parents);
  await expectTree(second, tabs, parents);
  const rootSibling = await copySession(page, sourceName, false);
  tabs = [...tabs, rootSibling];
  await expectTree(page, tabs, parents);
  await expectTree(second, tabs, parents);
  await expect(tabRow(second, grandchild).getByRole("tab")).toHaveAttribute("aria-selected", "true");
  await expect.poll(async () => (await readWorkspace(context.request, workspace.id)).parents)
    .toEqual(parents);
  // Live sessions have the full action set, including termination. The indent
  // must not let those controls squeeze every character out of a child's title.
  for (const name of Object.keys(parents)) {
    await expect.poll(async () => (
      (await tabRow(page, name).locator(".workspace-tab-title").boundingBox())?.width ?? 0
    )).toBeGreaterThanOrEqual(32);
  }
  await page.screenshot({ path: join(reviewDirectory, "nested-copies-saved.png") });

  await selectTab(page, syncedChild);
  await page.getByRole("button", { name: `Metadata for ${syncedChild}`, exact: true }).click();
  const metadata = page.getByRole("dialog", { name: `Metadata for ${syncedChild}`, exact: true });
  await expect(metadata.getByText("Copied session", { exact: true })).toBeVisible();
  await expect(metadata.getByText("Child session", { exact: true })).toBeVisible();
  await expect(metadata.locator("dt", { hasText: "Copied from" }).locator("+ dd")).toHaveText(sibling);
  await expect(metadata.locator("dt", { hasText: /^Started$/ }).locator("+ dd")).not.toHaveText("Not recorded");
  await page.screenshot({ path: join(reviewDirectory, "copied-session-metadata.png") });
  await metadata.getByRole("button", { name: "Close session metadata", exact: true }).click();

  const allSessions = [...tabs];
  const identities = allSessions.map(sessionIdentity);
  await tabRow(page, child).getByRole("button", { name: `Close ${child} quick tab`, exact: true }).click();
  tabs = tabs.filter((name) => name !== child);
  parents = { [grandchild]: sourceName, [sibling]: sourceName, [syncedChild]: sibling };
  await expectTree(page, tabs, parents);
  await expectTree(second, tabs, parents);
  await expect(tabRow(second, grandchild).getByRole("tab")).toHaveAttribute("aria-selected", "true");
  await tabRow(page, sourceName).getByRole("button", {
    name: `Close ${sourceName} quick tab`, exact: true,
  }).click();
  tabs = tabs.filter((name) => name !== sourceName);
  parents = { [syncedChild]: sibling };
  await expectTree(page, tabs, parents);
  await expectTree(second, tabs, parents);
  await expect.poll(async () => (await readWorkspace(context.request, workspace.id)).parents ?? {})
    .toEqual(parents);
  await second.reload();
  await expectTree(second, tabs, parents);
  expect(allSessions.map(sessionIdentity)).toEqual(identities);
});

test("nested tabs remain distinguishable in dark, light, and compact sidebars", async ({ page, context }) => {
  const tabs = ["missing-project", "missing-api", "missing-api-tests", "missing-web", "missing-standalone"];
  const parents = {
    "missing-api": "missing-project",
    "missing-api-tests": "missing-api",
    "missing-web": "missing-project",
  };
  const response = await context.request.post("/mux/api/workspaces", {
    data: { name: "Nested sidebar review", tabs, parents, activeSession: tabs[2], groups: [] },
  });
  expect(response.ok()).toBe(true);
  const workspace = (await response.json()).workspace as SavedWorkspace;
  workspaceIds.push(workspace.id);
  await page.goto(`/mux/session/${tabs[2]}?workspace=${workspace.id}`);
  await expectTree(page, tabs, parents);
  await page.evaluate(() => document.fonts.ready);
  const rowXs = await Promise.all(tabs.slice(0, 3).map(async (name) => (await tabRow(page, name).boundingBox())!.x));
  expect(rowXs[1]).toBeGreaterThan(rowXs[0]);
  expect(rowXs[2]).toBeGreaterThan(rowXs[1]);

  const navigation = page.locator(".workspace-navigation-vertical");
  const resize = page.getByRole("separator", { name: "Resize vertical session tabs", exact: true });
  const expectLevelControlLayout = async () => {
    const controls = page.getByRole("group", { name: "Session nesting level", exact: true });
    const placement = page.getByRole("button", { name: "Move / Nest", exact: true });
    const up = controls.getByRole("button", { name: "Up one level", exact: true });
    const down = controls.getByRole("button", { name: "Down one level", exact: true });
    await expect(placement).toBeVisible();
    await expect(up).toBeVisible();
    await expect(down).toBeVisible();
    // The groups use display: contents in the responsive toolbar grid.
    // Measure the buttons to check containment and reading order across rows.
    const toolbarBox = (await navigation.getByRole("group", { name: "Workspace actions", exact: true }).boundingBox())!;
    const boxes = await Promise.all([placement, up, down].map(async (button) => (await button.boundingBox())!));
    for (const box of boxes) {
      expect(box.x).toBeGreaterThanOrEqual(toolbarBox.x);
      expect(box.x + box.width).toBeLessThanOrEqual(toolbarBox.x + toolbarBox.width);
      expect(box.y).toBeGreaterThanOrEqual(toolbarBox.y);
      expect(box.y + box.height).toBeLessThanOrEqual(toolbarBox.y + toolbarBox.height);
    }
    expect(boxes[0].height).toBeCloseTo(boxes[1].height, 1);
    expect(boxes[1].width).toBeCloseTo(boxes[2].width, 1);
    for (let index = 1; index < boxes.length; index++) {
      const previous = boxes[index - 1];
      const current = boxes[index];
      if (Math.abs(current.y - previous.y) < 1) {
        expect(current.x).toBeGreaterThanOrEqual(previous.x + previous.width);
      } else {
        expect(current.y).toBeGreaterThanOrEqual(previous.y + previous.height);
      }
    }
  };
  for (const theme of ["dark", "light"]) {
    if (theme === "light") await page.getByRole("button", { name: "Light theme", exact: true }).click();
    await expect(page.locator("html")).toHaveAttribute("data-theme", theme);
    await resize.press("Enter");
    await expect(navigation).not.toHaveAttribute("data-compact");
    await expectTree(page, tabs, parents);
    await expectLevelControlLayout();
    await page.screenshot({ path: join(reviewDirectory, `nested-sidebar-${theme}.png`) });
    await resize.press("Home");
    await expect(navigation).toHaveAttribute("data-compact", "true");
    await expectTree(page, tabs, parents);
    await expectLevelControlLayout();
    for (const name of Object.keys(parents)) {
      const row = tabRow(page, name);
      const rowBox = (await row.boundingBox())!;
      const markerBox = (await row.locator(".workspace-tab-child-marker").boundingBox())!;
      const placement = row.getByRole("button", { name: `Move / Nest ${name}`, exact: true });
      await expect(placement).toBeVisible();
      const placementBox = (await placement.boundingBox())!;
      expect(placementBox.x).toBeGreaterThanOrEqual(rowBox.x);
      expect(placementBox.x + placementBox.width).toBeLessThanOrEqual(rowBox.x + rowBox.width);
      expect(markerBox.x).toBeGreaterThanOrEqual(rowBox.x);
      expect(markerBox.x + markerBox.width).toBeLessThanOrEqual(rowBox.x + rowBox.width);
    }
    await page.screenshot({ path: join(reviewDirectory, `nested-sidebar-${theme}-compact.png`) });
  }
});

test("Move / Nest renames the right-clicked native session while keeping another tab active", async ({ page, context }) => {
  const branch = `${sourceName}_rename-branch`;
  const child = `${sourceName}_rename-child`;
  const renamed = `${sourceName}_renamed-branch`;
  for (const name of [branch, child]) {
    execFileSync("tmux", [...tmux, "new-session", "-d", "-s", name, "bash", "--noprofile", "--norc"]);
  }
  const identities = [sourceName, branch, child].map(sessionIdentity);
  expect((await context.request.put("/mux/api/session-title", {
    data: { session: branch, title: "Implementation" },
  })).ok()).toBe(true);
  const response = await context.request.post("/mux/api/workspaces", { data: {
    name: "Rename from placement", tabs: [sourceName, branch, child], activeSession: sourceName,
    parents: { [branch]: sourceName, [child]: branch },
  } });
  expect(response.ok()).toBe(true);
  const workspace = (await response.json()).workspace as SavedWorkspace;
  workspaceIds.push(workspace.id);
  await page.addInitScript((name) => {
    localStorage.setItem(`muxdeck-terminal-draft:${name}`, "unsent implementation notes");
  }, branch);
  await page.goto(`/mux/session/${sourceName}?workspace=${workspace.id}`);
  await expectTree(page, workspace.tabs, workspace.parents!);
  await tabRow(page, branch).getByRole("tab").click({ button: "right" });
  const placement = page.getByRole("dialog", { name: "Move / Nest", exact: true });
  await expect(placement.getByRole("button", { name: "Edit session display title", exact: true })).toHaveText("Implementation");
  const renameButton = placement.getByRole("button", { name: "Rename tmux session", exact: true });
  await expect(renameButton).toBeVisible();
  await page.screenshot({ path: join(reviewDirectory, "placement-native-rename-dark.png") });
  await page.evaluate(() => window.dispatchEvent(new Event("muxdeck:toggle-theme")));
  await page.screenshot({ path: join(reviewDirectory, "placement-native-rename-light.png") });
  await renameButton.click();
  await expect(placement).toBeHidden();
  const rename = page.getByRole("dialog", { name: "Rename tmux session", exact: true });
  const input = rename.getByRole("textbox", { name: "Native tmux name" });
  await expect(input).toHaveValue(branch);
  await expect(input).toBeFocused();
  await input.fill(renamed);
  await rename.getByRole("button", { name: "Rename session", exact: true }).click();
  await expect(rename).toBeHidden();

  const tabs = [sourceName, renamed, child];
  const parents = { [renamed]: sourceName, [child]: renamed };
  await expectTree(page, tabs, parents);
  await expect(tabRow(page, sourceName).getByRole("tab")).toHaveAttribute("aria-selected", "true");
  await expect(page).toHaveURL(new RegExp(`/mux/session/${sourceName}\\?`));
  await expect(tabRow(page, renamed).locator(".workspace-tab-title")).toHaveText("Implementation");
  await expect.poll(async () => {
    const saved = await readWorkspace(context.request, workspace.id);
    return { tabs: saved.tabs, parents: saved.parents };
  }).toEqual({ tabs, parents });
  expect([sourceName, renamed, child].map(sessionIdentity)).toEqual(identities);
  await page.reload();
  await expectTree(page, tabs, parents);
  await selectTab(page, renamed);
  await expect(page.locator("#terminal-staged-input")).toHaveValue("unsent implementation notes");

  const renamedAgain = `${sourceName}_renamed-again`;
  await tabRow(page, renamed).getByRole("tab").click({ button: "right" });
  await placement.getByRole("button", { name: "Rename tmux session", exact: true }).click();
  await rename.getByRole("textbox", { name: "Native tmux name" }).fill(renamedAgain);
  await rename.getByRole("button", { name: "Rename session", exact: true }).click();
  await expect(rename).toBeHidden();
  await expectTree(page, [sourceName, renamedAgain, child], { [renamedAgain]: sourceName, [child]: renamedAgain });
  await expect(tabRow(page, renamedAgain).getByRole("tab")).toHaveAttribute("aria-selected", "true");
  await expect(page).toHaveURL(new RegExp(`/mux/session/${renamedAgain}\\?`));
  await expect(page.locator("#terminal-staged-input")).toHaveValue("unsent implementation notes");
  expect([sourceName, renamedAgain, child].map(sessionIdentity)).toEqual(identities);
});

test("existing branches move through the placement button, drag to nest, and transfer across workspaces", async ({ page, context }) => {
  test.setTimeout(60_000);
  const branch = `${sourceName}_ux-branch`;
  const child = `${sourceName}_ux-child`;
  const target = `${sourceName}_ux-target`;
  const destinationRoot = `${sourceName}_ux-destination`;
  const destinationParent = `${sourceName}_ux-parent`;
  const names = [sourceName, branch, child, target, destinationRoot, destinationParent];
  for (const name of names.slice(1)) {
    execFileSync("tmux", [...tmux, "new-session", "-d", "-s", name, "bash", "--noprofile", "--norc"]);
  }
  const identities = names.map(sessionIdentity);
  for (const [session, title] of [[sourceName, "Product"], [branch, "API implementation"], [child, "API tests"],
    [target, "Web application"], [destinationRoot, "Release"], [destinationParent, "Review queue"]]) {
    expect((await context.request.put("/mux/api/session-title", { data: { session, title } })).ok()).toBe(true);
  }
  const create = async (name: string, tabs: string[], parents: Record<string, string>) => {
    const response = await context.request.post("/mux/api/workspaces", { data: { name, tabs, parents, activeSession: tabs[0] } });
    expect(response.ok()).toBe(true);
    const workspace = (await response.json()).workspace as SavedWorkspace;
    workspaceIds.push(workspace.id);
    return workspace;
  };
  const source = await create("Product development", names.slice(0, 4), { [branch]: sourceName, [child]: branch });
  const destination = await create("Release review", names.slice(4), { [destinationParent]: destinationRoot });
  await page.goto(`/mux/session/${branch}?workspace=${source.id}`);
  await expectTree(page, source.tabs, source.parents!);
  const second = await context.newPage();
  await second.goto(`/mux/session/${sourceName}?workspace=${source.id}`);
  await expectTree(second, source.tabs, source.parents!);

  await selectTab(page, branch);
  const tabActions = page.getByRole("button", { name: "Tab action buttons", exact: true });
  await tabActions.click();
  await expect(tabActions).toHaveAttribute("aria-pressed", "false");
  const placementButton = page.getByRole("button", { name: "Move / Nest", exact: true });
  await expect(placementButton).toBeVisible();
  await placementButton.click();
  let dialog = page.getByRole("dialog", { name: "Move / Nest", exact: true });
  await expect(dialog.getByRole("button", { name: "Edit session display title", exact: true })).toHaveText("API implementation");
  await expect(dialog.getByRole("searchbox", { name: "Find a parent session" })).toBeFocused();
  await expect(dialog.getByRole("radio", { name: "Nest under API tests", exact: true })).toHaveCount(0);
  await page.screenshot({ path: join(reviewDirectory, "placement-button-dialog.png") });
  await dialog.getByRole("button", { name: "Cancel", exact: true }).click();
  await expect(placementButton).toBeFocused();
  const promote = page.getByRole("button", { name: "Up one level", exact: true });
  const nest = page.getByRole("button", { name: "Down one level", exact: true });
  await promote.click();
  await expectTree(page, source.tabs, { [child]: branch });
  await expectTree(second, source.tabs, { [child]: branch });
  await expect(tabRow(page, branch).getByRole("tab")).toHaveAttribute("aria-selected", "true");
  await expect(promote).toBeVisible();
  await expect(promote).toBeDisabled();
  await expect(nest).toBeEnabled();
  await expect(tabRow(page, branch).getByRole("tab")).toBeFocused();
  await nest.click();
  await expectTree(page, source.tabs, source.parents!);
  await expectTree(second, source.tabs, source.parents!);
  await expect(promote).toBeEnabled();
  await expect(nest).toBeDisabled();
  await expect(tabRow(page, branch).getByRole("tab")).toHaveAttribute("aria-selected", "true");
  await expect(tabRow(page, branch).getByRole("tab")).toBeFocused();
  await expect(tabRow(second, sourceName).getByRole("tab")).toHaveAttribute("aria-selected", "true");
  await expect(second.getByRole("button", { name: "Up one level", exact: true })).toBeVisible();
  await expect(second.getByRole("button", { name: "Up one level", exact: true })).toBeDisabled();
  await expect.poll(async () => (await readWorkspace(context.request, source.id)).parents).toEqual(source.parents);
  await second.reload();
  await expectTree(second, source.tabs, source.parents!);
  // Reload restores the saved selection; reselect this page's independent session.
  await selectTab(second, sourceName);

  // Reveal the complete target before dragging so auto-scroll cannot
  // move its nesting zone out from under the pointer just before the drop.
  await tabRow(page, target).scrollIntoViewIfNeeded();
  await startTabDrag(page, branch);
  const targetTab = tabRow(page, target).getByRole("tab");
  await targetTab.hover();
  const targetBox = (await targetTab.boundingBox())!;
  // Chromium needs a move inside the target after dragenter to dispatch dragover.
  await page.mouse.move(targetBox.x + targetBox.width / 2 + 1, targetBox.y + targetBox.height / 2);
  await expect(tabRow(page, target)).toHaveAttribute("data-tab-drop-nest", "true");
  await page.mouse.up();
  const nestedTabs = [sourceName, target, branch, child];
  await expectTree(page, nestedTabs, { [branch]: target, [child]: branch });
  await expectTree(second, nestedTabs, { [branch]: target, [child]: branch });
  await expect(tabRow(second, sourceName).getByRole("tab")).toHaveAttribute("aria-selected", "true");

  // A nested tab can choose a different parent while another session stays active.
  await selectTab(page, sourceName);
  await tabRow(page, branch).getByRole("button", { name: "Move / Nest API implementation", exact: true }).click();
  dialog = page.getByRole("dialog", { name: "Move / Nest", exact: true });
  await expect(dialog.getByRole("button", { name: "Edit session display title", exact: true })).toHaveText("API implementation");
  await dialog.getByRole("radio", { name: "Nest under Product", exact: true }).check();
  await dialog.getByRole("button", { name: "Nest session", exact: true }).click();
  await expectTree(page, source.tabs, source.parents!);
  await expectTree(second, source.tabs, source.parents!);
  await expect(tabRow(page, sourceName).getByRole("tab")).toHaveAttribute("aria-selected", "true");
  await expect.poll(async () => (await readWorkspace(context.request, source.id)).parents).toEqual(source.parents);
  await page.reload();
  await expectTree(page, source.tabs, source.parents!);
  await selectTab(page, branch);
  await page.screenshot({ path: join(reviewDirectory, "nested-tab-move-controls.png") });

  await page.getByRole("button", { name: "Show callback list", exact: true }).click();
  await page.getByRole("button", { name: "Pin callback list", exact: true }).click();
  await page.getByRole("button", { name: "Vertical session tabs", exact: true }).click();
  await expect(page.locator("#muxdeck-session-tabs")).toHaveAttribute("data-orientation", "horizontal");
  await page.screenshot({ path: join(reviewDirectory, "placement-button-top-tabs.png") });
  await placementButton.click();
  dialog = page.getByRole("dialog", { name: "Move / Nest", exact: true });
  await expect(dialog.getByRole("radio", { name: "Nest under API tests", exact: true })).toHaveCount(0);
  await dialog.getByRole("combobox", { name: "Destination workspace" }).selectOption(destination.id);
  await dialog.getByRole("searchbox", { name: "Find a parent session" }).fill("Review queue");
  await dialog.getByRole("radio", { name: "Nest under Review queue", exact: true }).check();
  await page.screenshot({ path: join(reviewDirectory, "move-nest-across-workspaces.png") });
  await page.evaluate(() => window.dispatchEvent(new Event("muxdeck:toggle-theme")));
  await page.screenshot({ path: join(reviewDirectory, "move-nest-across-workspaces-light.png") });
  await page.evaluate(() => window.dispatchEvent(new Event("muxdeck:toggle-theme")));
  await dialog.getByRole("button", { name: "Move here", exact: true }).click();
  await expect(dialog).toBeHidden();
  await expectTree(page, [sourceName, target], {});
  await expectTree(second, [sourceName, target], {});
  await page.getByRole("button", { name: "Close callback list", exact: true }).click();

  const destinationTabs = [destinationRoot, destinationParent, branch, child];
  await page.goto(`/mux/session/${branch}?workspace=${destination.id}`);
  await expectTree(page, destinationTabs, { [destinationParent]: destinationRoot, [branch]: destinationParent, [child]: branch });
  await startTabDrag(page, branch);
  const rootDrop = page.getByRole("group", { name: "Top level drop target", exact: true });
  await expect(rootDrop).toBeVisible();
  await rootDrop.hover();
  await page.mouse.up();
  await expectTree(page, destinationTabs, { [destinationParent]: destinationRoot, [child]: branch });
  await expect.poll(async () => (await readWorkspace(context.request, destination.id)).parents)
    .toEqual({ [destinationParent]: destinationRoot, [child]: branch });
  await page.reload();
  await expectTree(page, destinationTabs, { [destinationParent]: destinationRoot, [child]: branch });
  const callbackSummary = page.getByRole("button", { name: "Show callback list", exact: true });
  await expect(callbackSummary).toBeVisible();
  await expect(callbackSummary).toContainText("Global 0/0");
  await expect(callbackSummary).toContainText("Local 0/0");
  const summaryBox = (await callbackSummary.boundingBox())!;
  const terminalBox = (await page.locator(".terminal-view").boundingBox())!;
  expect(summaryBox.y + summaryBox.height).toBeLessThanOrEqual(terminalBox.y + 1);
  await page.screenshot({ path: join(reviewDirectory, "session-placement-summary-dark.png") });
  await page.evaluate(() => window.dispatchEvent(new Event("muxdeck:toggle-theme")));
  await page.screenshot({ path: join(reviewDirectory, "session-placement-summary-light.png") });
  expect(names.map(sessionIdentity)).toEqual(identities);
});


test("creates a top-level session at the end of the selected tab group", async ({ page, context }) => {
  const child = `${sourceName}_new-group-child`;
  const other = `${sourceName}_new-group-other`;
  const newName = `${sourceName}_new-in-group`;
  for (const name of [child, other]) {
    execFileSync("tmux", [...tmux, "new-session", "-d", "-s", name, "bash", "--noprofile", "--norc"]);
  }
  const tabs = [sourceName, child, other];
  const parents = { [child]: sourceName };
  const group = { id: "family", name: "Family", color: "cyan", collapsed: true, tabs: [sourceName, child] };
  const response = await context.request.post("/mux/api/workspaces", {
    data: { name: "New session in a group", tabs, parents, groups: [group], activeSession: other },
  });
  expect(response.ok()).toBe(true);
  const workspace = (await response.json()).workspace as SavedWorkspace;
  workspaceIds.push(workspace.id);
  await page.goto(`/mux/session/${other}?workspace=${workspace.id}`);

  const addSession = { name: "Add a session to Family", exact: true };
  const target = page.getByText("Muxdeck will open the new shell in the Family tab group.");
  await page.setViewportSize({ width: 390, height: 664 });
  await page.getByRole("navigation", { name: "Mobile console focus" })
    .getByRole("button", { name: "Overview" }).click();
  const overview = page.getByRole("dialog", { name: "Switch sessions" });
  await overview.getByRole("button", addSession).click();
  await expect(target).toBeVisible();
  await page.getByRole("button", { name: "Cancel", exact: true }).click();
  await overview.getByRole("button", { name: "Close session switcher" }).click();

  await page.setViewportSize({ width: 1440, height: 900 });
  const family = page.locator('[data-workspace-tab-group-id="family"]');
  await expect(family.getByRole("tab")).toHaveCount(0);
  await family.getByRole("button", addSession).click();
  await expect(target).toBeVisible();
  await page.getByRole("textbox", { name: /tmux session name/i }).fill(newName);
  await page.getByRole("button", { name: "Create session", exact: true }).click();

  const newTabs = [sourceName, child, newName, other];
  const expectedGroup = { ...group, collapsed: false, tabs: [sourceName, child, newName] };
  await expect(tabRow(page, newName).getByRole("tab")).toHaveAttribute("aria-selected", "true");
  await expect.poll(() => readWorkspace(context.request, workspace.id)).toMatchObject({
    tabs: newTabs, parents, groups: [expectedGroup], activeSession: newName,
  });
  await page.reload();
  await expectTree(page, newTabs, parents);
  await expect(family.getByRole("tab")).toHaveCount(3);
});

test("folded groups hide the active tree and move together across synchronized saved views", async ({ page, context }) => {
  const child = `${sourceName}_group-child`;
  const leaf = `${sourceName}_group-leaf`;
  const other = `${sourceName}_group-other`;
  const tabs = [sourceName, child, leaf, other];
  for (const name of tabs.slice(1)) {
    execFileSync("tmux", [...tmux, "new-session", "-d", "-s", name, "bash", "--noprofile", "--norc"]);
  }
  const identities = tabs.map(sessionIdentity);
  const parents = { [child]: sourceName, [leaf]: child };
  const groups = [
    { id: "family", name: "Family", color: "cyan", collapsed: false, tabs: tabs.slice(0, 3) },
    { id: "other", name: "Other", color: "orange", collapsed: false, tabs: [other] },
  ];
  const created = await context.request.post("/mux/api/workspaces", {
    data: { name: "Grouped tree movement", tabs, parents, groups, activeSession: child },
  });
  expect(created.ok()).toBe(true);
  const workspace = (await created.json()).workspace as SavedWorkspace;
  workspaceIds.push(workspace.id);
  await page.goto(`/mux/session/${child}?workspace=${workspace.id}`);
  await expectTree(page, tabs, parents);
  const second = await context.newPage();
  await second.goto(`/mux/session/${other}?workspace=${workspace.id}`);
  await expectTree(second, tabs, parents);
  // Choose an independent session after the saved workspace restores its selection.
  await selectTab(second, other);
  await page.getByRole("button", { name: "Collapse Family tab group", exact: true }).click();
  await page.getByRole("button", { name: "Collapse Other tab group", exact: true }).click();
  const family = page.locator('[data-workspace-tab-group-id="family"]');
  await expect(family.getByRole("tab")).toHaveCount(0);
  await expect(family).toHaveAttribute("data-active-group", "true");
  await expect(second.getByRole("tab")).toHaveCount(0);
  const header = family.getByRole("button", { name: "Expand Family tab group", exact: true });
  const familyChip = family.locator(".workspace-tab-group-chip");
  const groupMark = () => familyChip.evaluate(
    (element) => getComputedStyle(element, "::after").borderWidth,
  );
  await expect.poll(groupMark).toBe("3px");
  await expect(familyChip).toHaveCSS("border-radius", "999px");
  await expect(second.locator('[data-workspace-tab-group-id="family"] .workspace-tab-group-chip'))
    .toHaveCSS("border-radius", "5px");
  await header.hover();
  const start = (await header.boundingBox())!;
  await page.mouse.down();
  await page.mouse.move(start.x + start.width / 2, start.y + start.height / 2 + 12, { steps: 5 });
  await expect(family).toHaveAttribute("data-tab-dragging", "true");
  const destination = page.locator('[data-workspace-tab-group-id="other"]');
  const end = (await destination.boundingBox())!;
  await page.mouse.move(end.x + end.width / 2, end.y + end.height - 3, { steps: 5 });
  await page.mouse.move(end.x + end.width / 2 + 1, end.y + end.height - 3);
  await expect(destination).toHaveAttribute("data-tab-drop-edge", "after");
  await page.mouse.up();
  const movedTabs = [other, sourceName, child, leaf];
  await expect.poll(async () => {
    const saved = await readWorkspace(context.request, workspace.id);
    return { tabs: saved.tabs, parents: saved.parents, groups: saved.groups.map((group) => [group.id, group.collapsed]) };
  }).toEqual({ tabs: movedTabs, parents, groups: [["other", true], ["family", true]] });
  for (const browserPage of [page, second]) {
    await expect.poll(() => browserPage.locator("[data-workspace-tab-group-id]").evaluateAll((items) => (
      items.map((item) => item.getAttribute("data-workspace-tab-group-id"))
    ))).toEqual(["other", "family"]);
    await expect(browserPage.getByRole("tab")).toHaveCount(0);
  }
  expect(new URL(page.url()).pathname).toBe(`/mux/session/${child}`);
  expect(new URL(second.url()).pathname).toBe(`/mux/session/${other}`);
  await page.reload();
  await expect(page.getByRole("button", { name: "Expand Family tab group", exact: true })).toBeVisible();
  await expect(page.getByRole("tab")).toHaveCount(0);
  await page.screenshot({ path: join(reviewDirectory, "fully-folded-moved-groups.png") });
  await page.getByRole("button", { name: "Expand Family tab group", exact: true }).click();
  await expect(family.getByRole("tab")).toHaveCount(3);
  await expect(tabRow(page, child)).toHaveAttribute("data-session-parent", sourceName);
  await expect(tabRow(page, leaf)).toHaveAttribute("data-session-parent", child);
  await expect(tabRow(page, child).getByRole("tab")).toHaveAttribute("aria-selected", "true");
  await expect.poll(groupMark).toBe("0px");
  await expect(tabRow(page, child)).toHaveCSS("border-radius", "999px");
  expect(tabs.map(sessionIdentity)).toEqual(identities);
});
