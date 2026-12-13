import { execFileSync } from "node:child_process";
import { mkdirSync } from "node:fs";
import { test, expect, type Page } from "@playwright/test";
import { E2E_AUTH_PASSWORD, E2E_AUTH_USERNAME } from "./authFixture";
import type { SnippetNode } from "../src/types";

const socketName = process.env.MUXDECK_PLAYWRIGHT_TMUX_SOCKET;
if (!socketName?.startsWith("muxdeck-playwright-")) {
  throw new Error("Snippet browser validation requires the disposable Playwright socket");
}
const tmux = ["-L", socketName];
const sessionName = `muxdeck-snippet-workflow-${process.pid}`;
const screenshotDirectory = "/tmp/muxdeck-snippet-workflow-review";

function recordTerminalInputFrames(page: Page): (string | Buffer)[] {
  const frames: (string | Buffer)[] = [];
  page.on("websocket", (socket) => {
    if (!socket.url().includes("/ws/terminal")) return;
    socket.on("framesent", ({ payload }) => {
      const text = typeof payload === "string" ? payload : payload.toString();
      // xterm answers tmux's device and color queries when it attaches.
      if (/^(?:\x1b\[(?:\?|>)[\d;]+c|\x1b\]1[01];rgb:[\da-f/]+\x1b\\)$/i.test(text)) return;
      if (typeof payload === "string") {
        try {
          const type = JSON.parse(payload)?.type;
          if (type === "resize" || type === "viewFocus") return;
        } catch {
          // Record non-JSON input along with structured input and submissions.
        }
      }
      frames.push(payload);
    });
  });
  return frames;
}

test.beforeAll(() => {
  execFileSync("tmux", [
    ...tmux, "new-session", "-d", "-s", sessionName,
    "bash", "--noprofile", "--norc",
  ]);
  mkdirSync(screenshotDirectory, { recursive: true });
});

test.afterAll(() => {
  execFileSync("tmux", [...tmux, "kill-session", "-t", `=${sessionName}`]);
});

test.describe("mobile staged-input tools", () => {
  test.use({ viewport: { width: 390, height: 844 }, isMobile: true, hasTouch: true });

  test("copies, stages, and sends snippets without sending the staged draft", async ({ page, context }, info) => {
    await context.addInitScript(() => localStorage.setItem("muxdeck-theme", "dark"));
    await context.grantPermissions(["clipboard-read", "clipboard-write"]);
    expect((await context.request.post("/mux/api/auth/login", {
      data: { username: E2E_AUTH_USERNAME, password: E2E_AUTH_PASSWORD },
    })).ok()).toBe(true);
    const original = await (await context.request.get("/mux/api/snippets")).json();
    const snippet = {
      id: `mobile-${process.pid}`,
      type: "snippet",
      name: "Mobile review",
      text: "printf '%s%s%s\\n' SNIPPET_ DIRECT_ OK ",
    };
    expect((await context.request.put("/mux/api/snippets", {
      data: { revision: original.revision, tree: [...original.tree, snippet] },
    })).ok()).toBe(true);
    const pane = execFileSync("tmux", [...tmux, "list-panes", "-a", "-F", "#{session_name}\t#{pane_id}"], { encoding: "utf8" })
      .split("\n").find((line) => line.startsWith(`${sessionName}\t`))?.split("\t")[1];
    expect(pane).toMatch(/^%\d+$/);
    const terminalText = () => execFileSync("tmux", [...tmux, "capture-pane", "-p", "-S", "-2000", "-t", pane!],
      { encoding: "utf8" }).trim();
    try {
      await page.goto(`/mux/session/${sessionName}?tab=${sessionName}`);
      const inputMode = page.getByRole("button", { name: "Input", exact: true });
      await inputMode.tap();
      const input = page.getByRole("textbox", { name: "Staged input", exact: true });
      await expect(input).toBeVisible();
      const insert = page.getByRole("button", { name: "Insert snippet into staged input", exact: true });
      const attach = page.getByRole("button", { name: "Attach files to staged input", exact: true });
      for (const width of [390, 320]) {
        await page.setViewportSize({ width, height: 844 });
        for (const button of [insert, attach]) {
          await expect(button).toBeInViewport({ ratio: 1 });
          const box = (await button.boundingBox())!;
          expect(box.height).toBeGreaterThanOrEqual(44);
          expect(box.x).toBeGreaterThanOrEqual(0);
          expect(box.x + box.width).toBeLessThanOrEqual(width);
        }
        expect(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth)).toBe(true);
      }
      await page.setViewportSize({ width: 390, height: 844 });
      const before = terminalText();
      await insert.tap();
      const picker = page.getByRole("dialog", { name: "Choose a snippet", exact: true });
      const search = picker.getByRole("searchbox", { name: "Search all snippets" });
      await search.fill("Mobile review");
      await picker.getByRole("button", { name: "Copy to clipboard", exact: true }).tap();
      await expect(picker.getByRole("status")).toHaveText("Snippet copied to clipboard.");
      expect(await page.evaluate(() => navigator.clipboard.readText())).toBe(snippet.text);
      await expect(input).toHaveValue("");
      expect(terminalText()).toBe(before);

      await picker.getByRole("region", { name: "Snippet text preview" }).tap();
      await expect(picker.getByRole("textbox", { name: "Snippet text", exact: true })).toBeFocused();
      await picker.getByRole("button", { name: "Cancel", exact: true }).tap();
      await picker.getByRole("button", { name: "Insert", exact: true }).tap();
      await expect(picker).toBeHidden();
      await expect(input).toHaveValue(snippet.text);

      const upload = (url: URL) => url.pathname === `/mux/api/sessions/${sessionName}/attachments`;
      await page.route(upload, (route) => route.fulfill({ status: 503,
        contentType: "application/json", body: JSON.stringify({ error: "Upload unavailable; try again." }) }));
      const failedChooser = page.waitForEvent("filechooser");
      await attach.tap();
      await (await failedChooser).setFiles({ name: "notes.txt", mimeType: "text/plain", buffer: Buffer.from("mobile notes") });
      await expect(page.locator(".composer-attachment-status.error")).toBeVisible();
      await expect(page.locator(".composer-attachment-status.error")).toContainText("Upload unavailable");
      await expect(input).toHaveValue(snippet.text);
      await page.unroute(upload);

      const chooser = page.waitForEvent("filechooser");
      await attach.tap();
      await (await chooser).setFiles({ name: "mobile-image.png", mimeType: "image/png",
        buffer: Buffer.from("iVBORw0KGgoAAAANSUhEUgAAAAIAAAACCAIAAAD91JpzAAAAFklEQVR4nGPMuH+BgYGBiYGBgYGBAQAY1gIbcvXzXwAAAABJRU5ErkJggg==", "base64") });
      const card = page.getByRole("region", { name: "Uploaded files" });
      await expect(card).toBeVisible();
      await expect(card.locator("img")).toBeVisible();
      const path = await card.getByRole("button", { name: "Copy server path for mobile-image.png" }).getAttribute("title");
      expect(path).toContain(process.env.MUXDECK_PLAYWRIGHT_UPLOADS_DIR);
      await expect(input).toHaveValue(snippet.text + path);
      await expect(page.locator(".composer-attachment-status")).toBeVisible();
      await expect(page.locator(".composer-attachment-status")).toContainText("File path staged at the cursor");
      expect(terminalText()).toBe(before);
      await page.screenshot({ path: info.outputPath("mobile-composer-tools.png"), animations: "disabled" });
      await page.getByRole("button", { name: "Enter distraction-free input", exact: true }).tap();
      await expect(insert).toBeVisible();
      await expect(attach).toBeVisible();
      await page.screenshot({ path: info.outputPath("mobile-composer-tools-focus.png"), animations: "disabled" });

      await insert.tap();
      await search.fill("Mobile review");
      await picker.getByRole("button", { name: "Send to session", exact: true }).tap();
      await expect(picker).toBeHidden();
      await expect(input).toHaveValue(snippet.text + path);
      await expect.poll(terminalText).toContain("SNIPPET_DIRECT_OK");
    } finally {
      const latest = await (await context.request.get("/mux/api/snippets")).json();
      expect((await context.request.put("/mux/api/snippets", {
        data: { revision: latest.revision, tree: original.tree },
      })).ok()).toBe(true);
    }
  });
});

test("staged-input snippet picker manages folders, text, shortcuts, and deletion in place", async ({
  page,
  request,
}) => {
  test.setTimeout(60_000);
  const loginResponse = await request.post("/mux/api/auth/login", {
    data: { username: E2E_AUTH_USERNAME, password: E2E_AUTH_PASSWORD },
  });
  expect(loginResponse.ok()).toBe(true);
  const readLibrary = async (): Promise<{ tree: SnippetNode[]; revision: number }> => {
    const response = await request.get("/mux/api/snippets");
    expect(response.ok()).toBe(true);
    return response.json();
  };
  const original = await readLibrary();
  const sourceName = `Working snippets ${process.pid}`;
  const renamedSourceName = `Review snippets ${process.pid}`;
  const destinationName = `Saved snippets ${process.pid}`;
  const initialName = `Release checklist ${process.pid}`;
  const editedName = `Release final ${process.pid}`;
  const initialText = "Review the release before shipping.\n";
  const editedText = "  Review the exact staged changes.\nKeep whitespace intact.\n";
  const finalText = "  Insert after managing the library.\n";
  const draft = "prefix replace suffix";
  const reviewViewports = [
    { width: 1440, height: 900 },
    { width: 390, height: 844 },
    { width: 390, height: 600 },
    { width: 640, height: 480 },
  ];
  const sessionUrl = `/mux/session/${sessionName}?tab=${sessionName}`;
  const findNamed = (tree: SnippetNode[], name: string): SnippetNode | undefined => {
    for (const node of tree) {
      if (node.name === name) return node;
      if (node.type === "folder") {
        const child = findNamed(node.children, name);
        if (child) return child;
      }
    }
    return undefined;
  };

  try {
    await page.setViewportSize({ width: 1440, height: 900 });
    await page.goto("/mux/login");
    await page.getByLabel("Username").fill(E2E_AUTH_USERNAME);
    await page.getByLabel("Password").fill(E2E_AUTH_PASSWORD);
    await page.getByRole("button", { name: "Unlock Muxdeck" }).click();
    await expect(page).toHaveURL(/\/mux\/$/);

    const terminalInputFrames = recordTerminalInputFrames(page);

    await page.goto(sessionUrl);
    await expect(page.locator(".connection-badge")).toContainText("Live", { timeout: 10_000 });
    const stagedInput = page.getByRole("textbox", { name: "Staged input", exact: true });
    await stagedInput.fill(draft);
    await stagedInput.evaluate((element) => {
      (element as HTMLTextAreaElement).setSelectionRange(7, 14);
    });
    await page.getByRole("button", { name: "Insert snippet into staged input", exact: true }).click();
    const picker = page.getByRole("dialog", { name: "Choose a snippet" });
    const search = picker.getByRole("searchbox", { name: "Search all snippets" });
    await expect(picker).toBeVisible();
    await expect(search).toBeFocused();
    const expectStillManaging = async () => {
      await expect(picker).toBeVisible();
      await expect(page).toHaveURL(new RegExp(`${sessionName}\\?tab=${sessionName}$`));
      await expect(stagedInput).toHaveValue(draft);
    };

    await picker.getByRole("button", { name: "New folder", exact: true }).click();
    await picker.getByRole("textbox", { name: "Name", exact: true }).fill(sourceName);
    await picker.getByRole("button", { name: "Save folder", exact: true }).click();
    await expect(picker.getByRole("button", { name: "Edit folder", exact: true })).toBeVisible();
    expect(findNamed((await readLibrary()).tree, sourceName)).toMatchObject({ type: "folder" });
    await expectStillManaging();

    await picker.getByRole("button", { name: "Edit folder", exact: true }).click();
    await picker.getByRole("textbox", { name: "Name", exact: true }).fill(renamedSourceName);
    await picker.getByRole("button", { name: "Save folder", exact: true }).click();
    const source = findNamed((await readLibrary()).tree, renamedSourceName);
    expect(source?.type).toBe("folder");
    expect(findNamed((await readLibrary()).tree, sourceName)).toBeUndefined();

    await picker.getByRole("button", { name: "New snippet", exact: true }).click();
    await picker.getByRole("textbox", { name: "Name", exact: true }).fill(initialName);
    await picker.getByRole("textbox", { name: "Shortcuts", exact: true }).fill("shipit, release");
    await picker.getByRole("textbox", { name: "Snippet text", exact: true }).fill(initialText);
    await expect(picker.getByRole("combobox", { name: "Location", exact: true })).toHaveValue(source!.id);
    await picker.getByRole("button", { name: "Save snippet", exact: true }).click();
    await expect(picker.getByRole("heading", { name: initialName, exact: true })).toBeVisible();
    const created = findNamed((await readLibrary()).tree, initialName);
    expect(created).toMatchObject({ type: "snippet", text: initialText, aliases: ["shipit", "release"] });
    await expectStillManaging();

    await picker.getByRole("button", { name: "New folder", exact: true }).click();
    await picker.getByRole("textbox", { name: "Name", exact: true }).fill(destinationName);
    await picker.getByRole("combobox", { name: "Location", exact: true }).selectOption({ label: "Library root" });
    await picker.getByRole("button", { name: "Save folder", exact: true }).click();
    const destination = findNamed((await readLibrary()).tree, destinationName);
    expect(destination?.type).toBe("folder");

    await search.fill("shipit");
    await expect(picker.getByRole("heading", { name: initialName, exact: true })).toBeVisible();
    await picker.getByRole("button", { name: "Edit snippet", exact: true }).click();
    await picker.getByRole("textbox", { name: "Name", exact: true }).fill(editedName);
    await picker.getByRole("textbox", { name: "Shortcuts", exact: true }).fill("");
    await picker.getByRole("textbox", { name: "Snippet text", exact: true }).fill(editedText);
    await picker.getByRole("combobox", { name: "Location", exact: true }).selectOption(destination!.id);

    for (const theme of ["dark", "light"] as const) {
      if (await page.locator("html").getAttribute("data-theme") !== theme) {
        await page.evaluate(() => window.dispatchEvent(new Event("muxdeck:toggle-theme")));
      }
      await expect(page.locator("html")).toHaveAttribute("data-theme", theme);
      for (const viewport of reviewViewports) {
        await page.setViewportSize(viewport);
        await expect(picker.getByRole("textbox", { name: "Shortcuts", exact: true })).toBeVisible();
        await expect(picker.getByRole("combobox", { name: "Location", exact: true })).toBeVisible();
        await picker.getByRole("button", { name: "Save snippet", exact: true }).scrollIntoViewIfNeeded();
        await expect(picker.getByRole("button", { name: "Save snippet", exact: true })).toBeInViewport({ ratio: 1 });
        expect(await page.evaluate(() => document.documentElement.scrollWidth <= window.innerWidth)).toBe(true);
        await page.screenshot({
          path: `${screenshotDirectory}/crud-${theme}-${viewport.width}x${viewport.height}.png`,
          animations: "disabled",
        });
      }
    }
    await page.setViewportSize({ width: 1440, height: 900 });
    await picker.getByRole("button", { name: "Save snippet", exact: true }).click();
    await expect(picker.getByRole("heading", { name: editedName, exact: true })).toBeVisible();
    const movedLibrary = (await readLibrary()).tree;
    const moved = findNamed(movedLibrary, destinationName);
    expect(moved?.type === "folder" ? moved.children : []).toContainEqual(expect.objectContaining({
      id: created!.id, name: editedName, text: editedText,
    }));
    const edited = findNamed(movedLibrary, editedName);
    expect(edited?.type === "snippet" ? edited.aliases ?? [] : null).toEqual([]);
    const emptiedSource = findNamed(movedLibrary, renamedSourceName);
    expect(emptiedSource?.type === "folder" ? emptiedSource.children : null).toEqual([]);
    await expectStillManaging();

    for (const viewport of reviewViewports.slice(2)) {
      await page.setViewportSize(viewport);
      for (const name of ["Edit snippet", "Delete snippet", "Copy to clipboard", "Send to session", "Insert"]) {
        const action = picker.getByRole("button", { name, exact: true });
        await action.scrollIntoViewIfNeeded();
        await expect(action).toBeInViewport({ ratio: 1 });
      }
      await page.screenshot({
        path: `${screenshotDirectory}/crud-preview-light-${viewport.width}x${viewport.height}.png`,
        animations: "disabled",
      });
    }
    await page.setViewportSize({ width: 1440, height: 900 });

    await picker.getByRole("button", { name: "Delete snippet", exact: true }).click();
    const deletion = picker.getByRole("alertdialog", { name: "Delete snippet", exact: true });
    await expect(deletion).toBeVisible();
    await deletion.getByRole("button", { name: "Cancel", exact: true }).click();
    await expect(deletion).toBeHidden();
    expect(findNamed((await readLibrary()).tree, editedName)?.id).toBe(created!.id);
    await picker.getByRole("button", { name: "Delete snippet", exact: true }).click();
    await deletion.getByRole("button", { name: "Delete snippet", exact: true }).click();
    await expect(deletion).toBeHidden();
    expect(findNamed((await readLibrary()).tree, editedName)).toBeUndefined();
    await expectStillManaging();

    await picker.getByRole("button", { name: "New snippet", exact: true }).click();
    await picker.getByRole("textbox", { name: "Name", exact: true }).fill("Retained insertion snippet");
    await picker.getByRole("textbox", { name: "Shortcuts", exact: true }).fill("keepme");
    await picker.getByRole("textbox", { name: "Snippet text", exact: true }).fill(finalText);
    await picker.getByRole("button", { name: "Save snippet", exact: true }).click();
    await picker.getByRole("navigation", { name: "Snippet folder" }).getByRole("button", { name: "Library", exact: true }).click();
    await picker.getByRole("button", { name: `Open folder ${renamedSourceName}`, exact: true }).click();
    await picker.getByRole("button", { name: "Delete folder", exact: true }).click();
    const folderDeletion = picker.getByRole("alertdialog", { name: "Delete folder", exact: true });
    await folderDeletion.getByRole("button", { name: "Delete folder", exact: true }).click();
    await expect(folderDeletion).toBeHidden();
    expect(findNamed((await readLibrary()).tree, renamedSourceName)).toBeUndefined();
    await expectStillManaging();

    await picker.getByRole("button", { name: "Close snippets", exact: true }).click();
    await page.getByRole("button", { name: "Insert snippet into staged input", exact: true }).click();
    await expect(search).toBeFocused();
    await search.fill(editedName);
    await expect(picker.getByText("No snippets match.", { exact: true })).toBeVisible();
    await search.fill("keepme");
    await expect(picker.getByRole("heading", { name: "Retained insertion snippet", exact: true })).toBeVisible();
    await expectStillManaging();
    await picker.getByRole("button", { name: "Insert", exact: true }).click();
    await expect(picker).toBeHidden();
    await expect(stagedInput).toHaveValue(`prefix ${finalText} suffix`);
    await expect(stagedInput).toBeFocused();
    expect(terminalInputFrames).toEqual([]);
  } finally {
    const latest = await readLibrary();
    const restored = await request.put("/mux/api/snippets", {
      data: { revision: latest.revision, tree: original.tree },
    });
    expect(restored.ok()).toBe(true);
  }
});

test.afterAll(() => {
  try {
    execFileSync("tmux", [...tmux, "kill-session", "-t", `=${sessionName}`], {
      stdio: "ignore",
    });
  } catch {
    // Cleanup only this test's session on the configured disposable socket.
  }
});

test("session snippet search, editing, and every shortcut entry point preserve the draft", async ({
  page,
  request,
}) => {
  test.setTimeout(60_000);
  const loginResponse = await request.post("/mux/api/auth/login", {
    data: { username: E2E_AUTH_USERNAME, password: E2E_AUTH_PASSWORD },
  });
  expect(loginResponse.ok()).toBe(true);
  const snippetResponse = await request.get("/mux/api/snippets");
  expect(snippetResponse.ok()).toBe(true);
  const originalSnippets = await snippetResponse.json();
  const shortcutResponse = await request.get("/mux/api/shortcuts");
  expect(shortcutResponse.ok()).toBe(true);
  const originalShortcuts = await shortcutResponse.json();
  const aliasId = `snippet-alias-${process.pid}`;
  const editedText = "  Review the staged changes.\nKeep exact whitespace.\n";

  try {
    const savedSnippets = await request.put("/mux/api/snippets", {
      data: {
        revision: originalSnippets.revision,
        tree: [...originalSnippets.tree, {
          id: `snippet-title-${process.pid}`,
          type: "snippet",
          name: "ship",
          text: "This title matches exactly but should rank below a shortcut.",
        }, {
          id: aliasId,
          type: "snippet",
          name: "Release checklist",
          text: "Review the release.",
          aliases: ["ship"],
        }],
      },
    });
    expect(savedSnippets.ok()).toBe(true);
    const savedShortcuts = await request.put("/mux/api/shortcuts", {
      data: {
        revision: originalShortcuts.revision,
        bindings: {
          ...originalShortcuts.bindings,
          "shortcut-launcher": {
            ...originalShortcuts.bindings["shortcut-launcher"],
            direct: "KeyX",
          },
        },
      },
    });
    expect(savedShortcuts.ok()).toBe(true);

    await page.setViewportSize({ width: 1440, height: 900 });
    await page.goto("/mux/login");
    await page.getByLabel("Username").fill(E2E_AUTH_USERNAME);
    await page.getByLabel("Password").fill(E2E_AUTH_PASSWORD);
    await page.getByRole("button", { name: "Unlock Muxdeck" }).click();
    await expect(page).toHaveURL(/\/mux\/$/);

    const terminalInputFrames = recordTerminalInputFrames(page);
    await page.goto(`/mux/session/${sessionName}?tab=${sessionName}`);
    await expect(page.locator(".connection-badge")).toContainText("Live", { timeout: 10_000 });
    const stagedInput = page.getByRole("textbox", { name: "Staged input", exact: true });
    await stagedInput.fill("prefix replace suffix");
    await stagedInput.evaluate((element) => {
      const input = element as HTMLTextAreaElement;
      input.setSelectionRange(7, 14);
    });
    await page.keyboard.press("Control+Shift+I");
    const picker = page.getByRole("dialog", { name: "Choose a snippet" });
    const search = picker.getByRole("searchbox", { name: "Search all snippets" });
    await expect(picker).toBeVisible();
    await expect(search).toBeFocused();
    await search.fill("ship");
    const matches = picker.getByRole("button", { name: /^Preview snippet / });
    await expect(matches).toHaveCount(2);
    await expect(matches.first()).toHaveAccessibleName("Preview snippet Release checklist");
    await expect(matches.first()).toHaveAttribute("aria-pressed", "true");
    await search.fill("rls chk");
    await expect(matches.first()).toHaveAccessibleName("Preview snippet Release checklist");
    await picker.getByRole("region", { name: "Snippet text preview" }).click();
    const snippetText = picker.getByRole("textbox", { name: "Snippet text", exact: true });
    await expect(snippetText).toBeFocused();
    await expect(snippetText).toHaveValue("Review the release.");
    await picker.getByRole("textbox", { name: "Name", exact: true }).fill("Release review");
    await picker.getByRole("textbox", { name: "Shortcuts", exact: true }).fill("ship, release");
    await snippetText.fill(editedText);

    for (const theme of ["dark", "light"] as const) {
      if (await page.locator("html").getAttribute("data-theme") !== theme) {
        await page.evaluate(() => window.dispatchEvent(new Event("muxdeck:toggle-theme")));
      }
      await expect(page.locator("html")).toHaveAttribute("data-theme", theme);
      for (const viewport of [{ width: 1440, height: 900 }, { width: 390, height: 844 }]) {
        await page.setViewportSize(viewport);
        await expect(picker.getByRole("textbox", { name: "Snippet text", exact: true })).toBeVisible();
        await expect(picker.getByRole("button", { name: "Save snippet", exact: true })).toBeInViewport();
        expect(await page.evaluate(() => document.documentElement.scrollWidth <= window.innerWidth)).toBe(true);
        await page.screenshot({
          path: `${screenshotDirectory}/${theme}-${viewport.width}x${viewport.height}.png`,
          animations: "disabled",
        });
      }
    }

    await page.setViewportSize({ width: 1440, height: 900 });
    await picker.getByRole("button", { name: "Save snippet", exact: true }).click();
    await expect(picker.getByText("Snippet saved to the shared library.")).toBeVisible();
    const persistedResponse = await request.get("/mux/api/snippets");
    expect(persistedResponse.ok()).toBe(true);
    const persisted = await persistedResponse.json();
    expect(persisted.tree.find((node: { id: string }) => node.id === aliasId)).toMatchObject({
      name: "Release review", text: editedText, aliases: ["ship", "release"],
    });
    await picker.getByRole("button", { name: "Insert", exact: true }).click();
    await expect(picker).toBeHidden();
    await expect(stagedInput).toHaveValue(`prefix ${editedText} suffix`);
    await expect(stagedInput).toBeFocused();

    await expect(page.getByRole("button", { name: "Open shortcut window" }))
      .toHaveAttribute("aria-keyshortcuts", "Control+Shift+X");
    await page.keyboard.press("Control+Shift+X");
    const launcher = page.getByRole("dialog", { name: "Keyboard shortcuts" });
    await expect(launcher).toBeVisible();
    await expect(launcher.getByRole("button", { name: /Insert snippet/ })).toBeVisible();
    await page.keyboard.press("i");
    await expect(picker).toBeVisible();
    await expect(search).toBeFocused();
    await search.fill("release");
    await expect(picker.getByRole("heading", { name: "Release review", exact: true })).toBeVisible();
    await page.keyboard.press("Escape");
    await expect(picker).toBeHidden();

    await page.keyboard.press("Control+Shift+H");
    const palette = page.getByRole("dialog", { name: "Run a command" });
    await expect(palette).toBeVisible();
    const commandSearch = palette.getByRole("combobox", { name: "Search commands" });
    await commandSearch.fill("insert snippet");
    await expect(palette.locator('[role="option"][aria-selected="true"] strong'))
      .toHaveText("Insert snippet");
    await commandSearch.press("Enter");
    await expect(picker).toBeVisible();
    await expect(search).toBeFocused();
    await page.keyboard.press("Escape");
    await expect(picker).toBeHidden();
    await expect(stagedInput).toHaveValue(`prefix ${editedText} suffix`);
    await page.locator(".xterm-helper-textarea").focus();
    await page.keyboard.press("Control+Shift+I");
    await expect(picker).toBeVisible();
    await expect(search).toBeFocused();
    await page.keyboard.press("Escape");
    await expect(picker).toBeHidden();
    expect(terminalInputFrames).toEqual([]);
  } finally {
    for (const [endpoint, original, field] of [
      ["snippets", originalSnippets, "tree"],
      ["shortcuts", originalShortcuts, "bindings"],
    ] as const) {
      const current = await request.get(`/mux/api/${endpoint}`);
      if (current.ok()) {
        const snapshot = await current.json();
        await request.put(`/mux/api/${endpoint}`, {
          data: { revision: snapshot.revision, [field]: original[field] },
        });
      }
    }
  }
});
