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
