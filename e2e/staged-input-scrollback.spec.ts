import { execFileSync } from "node:child_process";
import { readFileSync, writeFileSync } from "node:fs";
import { expect, test } from "@playwright/test";
import { E2E_AUTH_PASSWORD, E2E_AUTH_USERNAME } from "./authFixture";

test("OMP sends staged input from tmux history and keeps a rejected draft", async ({ context, page }, info) => {
  const socket = process.env.MUXDECK_PLAYWRIGHT_TMUX_SOCKET;
  if (!socket?.startsWith("muxdeck-playwright-")) throw new Error("Staged input tests require a disposable socket");
  const tmux = (...args: string[]) => execFileSync("tmux", ["-L", socket, ...args], { encoding: "utf8" }).trim();
  const session = "muxdeck-staged-omp-" + process.pid;
  const recording = info.outputPath("pane-input.txt");
  writeFileSync(recording, "");
  const fixture = [
    "import ctypes, os, sys, tty",
    "assert ctypes.CDLL(None).prctl(15, b'omp', 0, 0, 0) == 0",
    "tty.setraw(0)",
    "for i in range(120): os.write(1, f'History {i}\\r\\n'.encode())",
    "os.write(1, b'OMP_READY\\r\\n')",
    "remaining_line_breaks = 2",
    "with open(sys.argv[1], 'ab', buffering=0) as recording:",
    "    while data := os.read(0, 4096):",
    "        recording.write(data)",
    "        if remaining_line_breaks > 0:",
    "            remaining_line_breaks -= data.count(b'\\r')",
    "            if remaining_line_breaks <= 0: os.write(1, b'\\x1b[?2004hOMP_BRACKETED_READY\\r\\n')",
  ].join("\n");
  tmux("new-session", "-d", "-s", session, "bash", "--noprofile", "--norc", "-c",
    'exec -a omp python3 -c "$1" "$2"', "fixture", fixture, recording);
  try {
    expect((await context.request.post("/mux/api/auth/login", {
      data: { username: E2E_AUTH_USERNAME, password: E2E_AUTH_PASSWORD },
    })).ok()).toBe(true);
    await page.setViewportSize({ width: 1440, height: 900 });
    await page.goto("/mux/session/" + session + "?tab=" + session);
    await expect(page.locator(".console-shell")).toHaveAttribute("data-scroll-agent", "omp");
    await expect(page.locator(".xterm-rows")).toContainText("OMP_READY");

    const pane = tmux("list-panes", "-t", "=" + session, "-F", "#{pane_id}");
    const paneMode = () => tmux("display-message", "-p", "-t", pane, "#{pane_mode}");
    const received = () => readFileSync(recording, "utf8");
    const composer = page.getByRole("textbox", { name: "Staged input", exact: true });
    const send = page.getByRole("button", { name: "Send + Enter", exact: true });
    const lineUp = page.getByRole("group", { name: "Terminal input shortcuts" })
      .getByRole("button", { name: "Tmux Line Up", exact: true });
    await lineUp.click();
    await expect.poll(paneMode).toBe("copy-mode");
    await composer.fill("first line\nsecond line 日本語");
    await send.click();
    const first = "first line\rsecond line 日本語\r";
    await expect.poll(received).toBe(first);
    await expect.poll(paneMode).toBe("");
    await expect(composer).toHaveValue("");
    await expect(page.locator(".xterm-rows")).toContainText("OMP_BRACKETED_READY");

    await lineUp.click();
    await expect.poll(paneMode).toBe("copy-mode");
    tmux("select-pane", "-d", "-t", pane);
    const retry = "keep this draft";
    await composer.fill(retry);
    await send.click();
    await expect(page.getByText("Delivery was not confirmed.", { exact: false })).toBeVisible();
    await expect(composer).toHaveValue(retry);
    expect(received()).toBe(first);
    expect(paneMode()).toBe("copy-mode");

    tmux("select-pane", "-e", "-t", pane);
    await send.click();
    const delivered = first + "\x1b[200~" + retry + "\x1b[201~\r";
    await expect.poll(received).toBe(delivered);
    await expect.poll(paneMode).toBe("");
    await expect(composer).toHaveValue("");

    await composer.fill("complete\tpath");
    await page.getByRole("button", { name: "Send + Tab", exact: true }).click();
    await expect.poll(received).toBe(delivered + "\x1b[200~complete\tpath\x1b[201~\t");
    await expect(composer).toHaveValue("");
  } finally {
    tmux("kill-session", "-t", "=" + session);
  }
});

test("typing while scrolled back is staged and nothing blocks sending, scrolling or Live", async ({ context, page }, info) => {
  test.setTimeout(60_000);
  const socket = process.env.MUXDECK_PLAYWRIGHT_TMUX_SOCKET;
  if (!socket?.startsWith("muxdeck-playwright-")) throw new Error("Staged input tests require a disposable socket");
  const tmux = (...args: string[]) => execFileSync("tmux", ["-L", socket, ...args], { encoding: "utf8" }).trim();
  const fixture = [
    "import ctypes, os, sys, tty",
    "assert ctypes.CDLL(None).prctl(15, b'agy', 0, 0, 0) == 0",
    "tty.setraw(0)",
    "for i in range(200): os.write(1, f'History {i}\\r\\n'.encode())",
    "os.write(1, b'\\x1b[?2004hAGY_READY')",
    "with open(sys.argv[1], 'ab', buffering=0) as recording:",
    "    while data := os.read(0, 4096): recording.write(data)",
  ].join("\n");
  const start = (name: string, file: string) => {
    writeFileSync(file, "");
    tmux("new-session", "-d", "-s", name, "bash", "--noprofile", "--norc", "-c",
      'exec -a agy python3 -c "$1" "$2"', "fixture", fixture, file);
    tmux("set-option", "-w", "-t", "=" + name + ":", "mode-keys", "emacs");
    tmux("set-option", "-t", "=" + name + ":", "status-keys", "emacs");
  };
  const session = "muxdeck-history-typing-" + process.pid;
  // The most recently used session, which must never receive this input.
  const other = session + "-other";
  const recording = info.outputPath("pane-input.txt");
  const bystander = info.outputPath("other-input.txt");
  start(session, recording);
  start(other, bystander);
  try {
    expect((await context.request.post("/mux/api/auth/login", {
      data: { username: E2E_AUTH_USERNAME, password: E2E_AUTH_PASSWORD },
    })).ok()).toBe(true);
    await page.setViewportSize({ width: 1440, height: 900 });
    await page.goto("/mux/session/" + session + "?tab=" + session);
    const screen = page.locator(".xterm-rows");
    await expect(screen).toContainText("AGY_READY");

    const pane = tmux("list-panes", "-t", "=" + session, "-F", "#{pane_id}");
    const view = () => tmux("display-message", "-p", "-t", pane, "#{pane_mode}:#{scroll_position}");
    const received = () => readFileSync(recording, "utf8");
    const composer = page.getByRole("textbox", { name: "Staged input", exact: true });
    const toolbar = page.getByRole("group", { name: "Terminal input shortcuts" });
    const press = (name: string) => toolbar.getByRole("button", { name, exact: true }).click();
    const pageUp = async () => {
      const before = view();
      await press("Tmux Page Up");
      await expect.poll(view).not.toBe(before);
      await expect.poll(view).toMatch(/^copy-mode:[1-9]/);
    };
    const typeInTerminal = async (text: string) => {
      await page.locator(".terminal-host").first().click();
      await page.keyboard.type(text, { delay: 40 });
    };

    // Without this, "g" opens a tmux prompt and "q" would send only the rest.
    await pageUp();
    const reading = view();
    await typeInTerminal("please go on, quick check");
    await expect(composer).toHaveValue("please go on, quick check");
    await expect(composer).toBeFocused();
    await expect(page.getByText("You typed this while scrolled back", { exact: false })).toBeVisible();
    expect(view()).toBe(reading);
    expect(received()).toBe("");
    await page.keyboard.press("Shift+Enter");
    let delivered = "\x1b[200~please go on, quick check\x1b[201~\r";
    await expect.poll(received).toBe(delivered);
    await expect.poll(view).toBe(":");

    // Dictation and emoji pickers insert text without pressing a key.
    await pageUp();
    await page.locator(".terminal-host").first().click();
    await page.keyboard.insertText("日本語");
    await expect(composer).toHaveValue("日本語");
    await composer.fill("");

    // tmux's own keys still work, and the prompt they open blocks nothing.
    await page.locator(".terminal-host").first().click();
    await page.keyboard.press("Control+s");
    await page.keyboard.type("zzz", { delay: 40 });
    await expect(screen).toContainText("(search down) zzz");
    await pageUp();
    await expect(screen).not.toContainText("(search down)");
    await page.keyboard.press("Control+s");
    await expect(screen).toContainText("(search down)");
    await composer.fill("second message");
    await press("Focus live terminal input");
    await expect.poll(view).toBe(":");
    await pageUp();
    await page.keyboard.press("Control+s");
    await expect(screen).toContainText("(search down)");
    await page.getByRole("button", { name: "Send + Enter", exact: true }).click();
    delivered += "\x1b[200~second message\x1b[201~\r";
    await expect.poll(received).toBe(delivered);

    // Scrolling back down is enough to type into the agent again.
    await pageUp();
    await press("Tmux Page Down");
    await expect.poll(view).toBe(":");
    await typeInTerminal("hi");
    delivered += "hi";
    await expect.poll(received).toBe(delivered);
    await expect(composer).toHaveValue("");

    // A page opened on a pane that was left scrolled back stages typing too.
    for (let pages = 0; pages < 4; pages += 1) await pageUp();
    await page.reload();
    await expect(page.locator(".connection-badge")).toContainText("Live");
    expect(view()).toMatch(/^copy-mode:[1-9]/);
    await typeInTerminal("from before");
    await expect(composer).toHaveValue("from before");
    expect(received()).toBe(delivered);

    // One left at the bottom of history looks live, so opening it makes it live.
    tmux("send-keys", "-t", pane, "-X", "history-bottom");
    expect(view()).toBe("copy-mode:0");
    await page.reload();
    await expect.poll(view).toBe(":");
    expect(readFileSync(bystander, "utf8")).toBe("");
  } finally {
    tmux("kill-session", "-t", "=" + session);
    tmux("kill-session", "-t", "=" + other);
  }
});
