import { createRef, StrictMode } from "react";
import { act, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
  InputBar,
  handoffRenamedSessionDraft,
  MAX_DRAFT_LENGTH,
  renameSessionDraft,
  stageSessionDraft,
  type InputBarHandle,
} from "./InputBar";
import { enableLocalViewPreferences } from "../viewPreferences";

const props = {
  sessionName: "test-session",
  enabled: true,
  onSend: vi.fn(() => true),
  onScrollPage: vi.fn(() => true),
  onSubmit: vi.fn(async () => true),
  onAddToMemo: vi.fn(async () => {}),
  onReturnToLive: vi.fn(),
  onFocus: vi.fn(),
  onRedraw: vi.fn(),
};

beforeEach(() => {
  vi.clearAllMocks();
  window.localStorage.clear();
  window.sessionStorage.clear();
});

afterEach(() => {
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
});

describe("InputBar", () => {
  it("keeps an unsaved draft and pending submission when the Control Window is toggled", async () => {
    vi.spyOn(Storage.prototype, "setItem").mockImplementation(() => { throw new Error("Full"); });
    let acknowledge!: (accepted: boolean) => void;
    const onSubmit = vi.fn(() => new Promise<boolean>((resolve) => { acknowledge = resolve; }));
    const companion = document.createElement("section");
    const input = () => screen.getByRole("textbox", { name: "Staged input" });
    const view = render(<InputBar {...props} onSubmit={onSubmit} />);
    fireEvent.input(input(), { target: { value: "only in memory" } });
    (input() as HTMLTextAreaElement).setSelectionRange(5, 7);
    view.rerender(<InputBar {...props} onSubmit={onSubmit} composerTarget={companion} />);
    const detached = within(companion).getByRole("textbox", { name: "Staged input" });
    expect(detached).toHaveValue("only in memory");
    expect(detached).toMatchObject({ selectionStart: 5, selectionEnd: 7 });
    fireEvent.keyDown(detached, { key: "Enter", shiftKey: true });
    view.rerender(<InputBar {...props} onSubmit={onSubmit} />);
    expect(input()).toHaveAttribute("readonly");
    expect(input()).toHaveValue("only in memory");
    await act(async () => acknowledge(true));
    expect(input()).not.toHaveAttribute("readonly");
    expect(input()).toHaveValue("");
    expect(onSubmit).toHaveBeenCalledExactlyOnceWith("only in memory", "enter");
  });

  it("keeps view holding opt-in and preserves the existing Shift+Enter submission", async () => {
    const onSubmitKeepingView = vi.fn(async () => true);
    const view = render(<InputBar {...props} />);
    expect(screen.queryByRole("button", { name: "Send & keep view" })).not.toBeInTheDocument();
    view.rerender(<InputBar {...props} onSubmitKeepingView={onSubmitKeepingView} />);
    const input = screen.getByRole("textbox", { name: "Staged input" });
    fireEvent.input(input, { target: { value: "normal question" } });
    fireEvent.keyDown(input, { key: "Enter", shiftKey: true });
    await waitFor(() => expect(props.onSubmit).toHaveBeenCalledWith("normal question", "enter"));
    expect(onSubmitKeepingView).not.toHaveBeenCalled();
    await waitFor(() => expect(input).toHaveValue(""));
    fireEvent.input(input, { target: { value: "question while reading" } });
    fireEvent.click(screen.getByRole("button", { name: "Send & keep view" }));
    await waitFor(() => expect(onSubmitKeepingView).toHaveBeenCalledExactlyOnceWith("question while reading", "enter"));
    expect(await screen.findByText(/^Sent\. Your place in the terminal is kept/)).toBeInTheDocument();
    await waitFor(() => expect(input).toHaveValue(""));
    expect(props.onSubmit).toHaveBeenCalledOnce();
  });

  it("retains the draft without falling back to normal sending if keeping the view fails", async () => {
    const onSubmitKeepingView = vi.fn(async () => false);
    render(<InputBar {...props} onSubmitKeepingView={onSubmitKeepingView} />);
    const input = screen.getByRole("textbox", { name: "Staged input" });
    fireEvent.input(input, { target: { value: "keep this question" } });
    fireEvent.click(screen.getByRole("button", { name: "Send & keep view" }));
    await waitFor(() => expect(input).not.toHaveAttribute("readonly"));
    expect(input).toHaveValue("keep this question");
    expect(props.onSubmit).not.toHaveBeenCalled();
    expect(props.onSend).not.toHaveBeenCalled();
  });

  it("keeps shortcut controls mounted while restoring each session's draft and current handlers", () => {
    localStorage.setItem("muxdeck-terminal-draft:second", "Second session draft");
    const ref = createRef<InputBarHandle>();
    const nextSend = vi.fn(() => true);
    const view = render(<InputBar {...props} ref={ref} />);
    const dock = screen.getByRole("region", { name: "Terminal input" });
    const shortcuts = screen.getByRole("group", { name: "Terminal input shortcuts" });
    const enter = within(shortcuts).getByRole("button", { name: /^Enter$/ });
    const firstInput = screen.getByRole("textbox", { name: "Staged input" });
    fireEvent.input(firstInput, { target: { value: "Keep first draft" } });
    fireEvent.click(screen.getByRole("button", { name: "Show other keys" }));

    view.rerender(<InputBar {...props} sessionName="second" onSend={nextSend} ref={ref} />);
    expect(screen.getByRole("region", { name: "Terminal input" })).toBe(dock);
    expect(screen.getByRole("group", { name: "Terminal input shortcuts" })).toBe(shortcuts);
    expect(within(shortcuts).getByRole("button", { name: /^Enter$/ })).toBe(enter);
    expect(screen.getByRole("textbox", { name: "Staged input" })).not.toBe(firstInput);
    expect(screen.getByRole("textbox", { name: "Staged input" })).toHaveValue("Second session draft");
    expect(screen.getByRole("group", { name: "Other keys" })).toBeVisible();
    fireEvent.click(enter);
    expect(nextSend).toHaveBeenCalledExactlyOnceWith("\r");
    expect(props.onSend).not.toHaveBeenCalled();
    act(() => { ref.current?.replaceDraft("Updated second draft"); });
    expect(ref.current?.getDraft()).toBe("Updated second draft");

    view.rerender(<InputBar {...props} ref={ref} />);
    expect(screen.getByRole("textbox", { name: "Staged input" })).toHaveValue("Keep first draft");
    expect(within(shortcuts).getByRole("button", { name: /^Enter$/ })).toBe(enter);
    expect(localStorage.getItem("muxdeck-terminal-draft:second")).toBe("Updated second draft");
  });

  it("aborts the old composer's upload and ignores its late result after switching sessions", async () => {
    let finish!: (value: { name: string; path: string; terminalText: string; contentType: string; size: number }) => void;
    const onUploadAttachment = vi.fn((_file: File, _signal: AbortSignal) => new Promise<{
      name: string; path: string; terminalText: string; contentType: string; size: number;
    }>((resolve) => { finish = resolve; }));
    const view = render(<InputBar {...props} onUploadAttachment={onUploadAttachment} />);
    fireEvent.paste(screen.getByRole("textbox", { name: "Staged input" }), {
      clipboardData: { files: [new File(["notes"], "first.txt", { type: "text/plain" })] },
    });
    expect(onUploadAttachment).toHaveBeenCalledOnce();
    view.rerender(<InputBar {...props} sessionName="second" onUploadAttachment={onUploadAttachment} />);
    expect(onUploadAttachment.mock.calls[0][1].aborted).toBe(true);
    await act(async () => { finish({ name: "first.txt", path: "/first.txt", terminalText: "/first.txt", contentType: "text/plain", size: 5 }); });
    expect(screen.getByRole("textbox", { name: "Staged input" })).toHaveValue("");
    expect(screen.queryByRole("region", { name: "Uploaded files" })).not.toBeInTheDocument();
    expect(localStorage.getItem("muxdeck-terminal-draft:second")).toBeNull();
  });

  it("preserves a linked tab's own draft and its cleared state through reloads", () => {
    const key = "muxdeck-terminal-draft:test-session";
    localStorage.setItem(key, "browser default draft");
    const view = render(<InputBar {...props} />);
    const textarea = screen.getByRole("textbox", { name: "Staged input" });
    act(() => enableLocalViewPreferences());
    expect(sessionStorage.getItem(key)).toBe("browser default draft");
    fireEvent.input(textarea, { target: { value: "this tab's draft" } });
    expect(sessionStorage.getItem(key)).toBe("this tab's draft");
    expect(localStorage.getItem(key)).toBe("browser default draft");
    view.unmount();
    const reloaded = render(<InputBar {...props} />);
    expect(screen.getByRole("textbox", { name: "Staged input" })).toHaveValue("this tab's draft");
    fireEvent.input(screen.getByRole("textbox", { name: "Staged input" }), { target: { value: "" } });
    reloaded.unmount();
    render(<InputBar {...props} />);
    expect(screen.getByRole("textbox", { name: "Staged input" })).toHaveValue("");
    expect(localStorage.getItem(key)).toBe("browser default draft");
  });

  it("keeps both regions mounted and preserves the draft while visibility changes", () => {
    const view = render(<InputBar {...props} />);
    const dock = screen.getByRole("region", { name: "Terminal input" });
    const composer = document.getElementById("muxdeck-staged-input");
    const shortcuts = screen.getByRole("group", { name: "Terminal input shortcuts" });
    const textarea = screen.getByRole("textbox", { name: "Staged input" });

    expect(composer).not.toHaveAttribute("hidden");
    expect(shortcuts).not.toHaveAttribute("hidden");
    fireEvent.input(textarea, { target: { value: "keep this draft in place" } });

    view.rerender(
      <InputBar {...props} composerVisible={false} shortcutsVisible />,
    );

    expect(composer).toHaveAttribute("hidden");
    expect(shortcuts).not.toHaveAttribute("hidden");
    expect(dock).not.toHaveAttribute("hidden");
    expect(screen.queryByRole("textbox", { name: "Staged input" })).not.toBeInTheDocument();
    expect(screen.getByRole("group", { name: "Terminal input shortcuts" })).toBeVisible();
    expect(document.getElementById("terminal-staged-input")).toBe(textarea);

    view.rerender(
      <InputBar {...props} composerVisible={false} shortcutsVisible={false} />,
    );

    expect(dock).toHaveAttribute("hidden");
    expect(document.getElementById("muxdeck-staged-input")).toBe(composer);
    expect(document.getElementById("muxdeck-terminal-shortcuts")).toBe(shortcuts);
    expect(document.getElementById("terminal-staged-input")).toBe(textarea);

    view.rerender(
      <InputBar {...props} composerVisible shortcutsVisible={false} />,
    );

    expect(dock).not.toHaveAttribute("hidden");
    expect(composer).not.toHaveAttribute("hidden");
    expect(shortcuts).toHaveAttribute("hidden");
    expect(screen.getByRole("textbox", { name: "Staged input" }))
      .toHaveValue("keep this draft in place");
    expect(screen.queryByRole("group", { name: "Terminal input shortcuts" }))
      .not.toBeInTheDocument();
  });

  it("closes the additional key panel when terminal shortcuts are hidden", async () => {
    const view = render(<InputBar {...props} />);
    fireEvent.click(screen.getByRole("button", { name: "Show other keys" }));
    expect(screen.getByRole("group", { name: "Other keys" })).toBeVisible();

    view.rerender(<InputBar {...props} shortcutsVisible={false} />);

    await waitFor(() => expect(screen.queryByRole("group", { name: "Other keys" }))
      .not.toBeInTheDocument());
    view.rerender(<InputBar {...props} shortcutsVisible />);
    expect(screen.getByRole("button", { name: "Show other keys" }))
      .toHaveAttribute("aria-expanded", "false");
    expect(screen.queryByRole("group", { name: "Other keys" })).not.toBeInTheDocument();
  });

  it("sends exact terminal control sequences", () => {
    const onSend = vi.fn(() => true);
    render(<InputBar {...props} onSend={onSend} />);

    const startButton = screen.getByRole("button", { name: "Ctrl+A - move to start of input" });
    const endButton = screen.getByRole("button", { name: "Ctrl+E - move to end of input" });
    const deleteToEndButton = screen.getByRole("button", {
      name: "Ctrl+K - delete to end of input",
    });
    const copilotEnqueueButton = screen.getByRole("button", {
      name: "Ctrl+Q - enqueue in Copilot CLI",
    });
    const codexTranscriptButton = screen.getByRole("button", {
      name: "Ctrl+T - view full transcript in Codex CLI",
    });
    expect(startButton).toHaveTextContent(/^\^A$/);
    expect(endButton).toHaveTextContent(/^\^E$/);
    expect(deleteToEndButton).toHaveTextContent(/^\^K$/);
    expect(copilotEnqueueButton).toHaveTextContent(/^\^Q$/);
    expect(codexTranscriptButton).toHaveTextContent(/^\^T$/);
    expect(copilotEnqueueButton).toHaveAttribute(
      "title",
      "Enqueue the current prompt in Copilot CLI (Ctrl+Q)",
    );
    expect(codexTranscriptButton).toHaveAttribute(
      "title",
      "View earlier messages and the full transcript in Codex CLI (Ctrl+T)",
    );
    expect(screen.getByRole("button", { name: "Raw terminal keyboard" })).toHaveAttribute(
      "title",
      expect.stringContaining("directly to tmux"),
    );
    const liveButton = screen.getByRole("button", { name: "Focus live terminal input" });
    const redrawButton = screen.getByRole("button", { name: "Redraw terminal display" });
    expect(liveButton).toHaveTextContent("Live");
    expect(liveButton).toHaveAttribute("title", expect.stringContaining("Exit scrollback"));
    expect(liveButton.nextElementSibling).toBe(redrawButton);
    expect(redrawButton).toHaveTextContent("Redraw");
    expect(redrawButton).toHaveAttribute("aria-controls", "muxdeck-active-console");
    expect(redrawButton).toHaveAttribute("title", expect.stringContaining("without reconnecting"));
    fireEvent.click(liveButton);
    expect(props.onReturnToLive).toHaveBeenCalledOnce();
    fireEvent.click(redrawButton);
    expect(props.onRedraw).toHaveBeenCalledOnce();

    fireEvent.click(screen.getByRole("button", { name: "Tmux Page Up" }));
    fireEvent.click(screen.getByRole("button", { name: "Tmux Page Down" }));
    fireEvent.click(startButton);
    fireEvent.click(endButton);
    fireEvent.click(deleteToEndButton);
    fireEvent.click(copilotEnqueueButton);
    fireEvent.click(codexTranscriptButton);
    fireEvent.click(screen.getByRole("button", { name: "Clear terminal input" }));
    fireEvent.click(screen.getByRole("button", { name: "PgUp" }));
    fireEvent.click(screen.getByRole("button", { name: "PgDn" }));
    fireEvent.click(screen.getByRole("button", { name: "Ctrl+End - jump to latest output" }));
    fireEvent.click(screen.getByRole("button", { name: "Esc" }));
    fireEvent.click(screen.getByRole("button", { name: "^C" }));
    fireEvent.click(screen.getByRole("button", { name: "Show other keys" }));
    const otherKeys = screen.getByRole("group", { name: "Other keys" });
    fireEvent.click(within(otherKeys).getByRole("button", { name: "Up" }));
    fireEvent.click(within(otherKeys).getByRole("button", { name: "Down" }));
    fireEvent.click(within(otherKeys).getByRole("button", { name: "Left" }));
    fireEvent.click(within(otherKeys).getByRole("button", { name: "Right" }));
    fireEvent.click(within(otherKeys).getByRole("button", {
      name: "Home - move to start of line",
    }));
    fireEvent.click(within(otherKeys).getByRole("button", {
      name: "End - move to end of line",
    }));

    // Tmux paging is a server request, so it works with any tmux prefix.
    expect(props.onScrollPage.mock.calls).toEqual([["up"], ["down"]]);
    expect(onSend.mock.calls).toEqual([
      ["\x01"],
      ["\x05"],
      ["\x0b"],
      ["\x11"],
      ["\x14"],
      ["\x01\x0b"],
      ["\x1b[5~"],
      ["\x1b[6~"],
      ["\x1b[1;5F"],
      ["\x1b"],
      ["\x03"],
      ["\x1b[A"],
      ["\x1b[B"],
      ["\x1b[D"],
      ["\x1b[C"],
      ["\x1b[H"],
      ["\x1b[F"],
    ]);
  });

  it("repeats page, tmux-line, and native-line actions while held, stopping when the panel hides", async () => {
    vi.useFakeTimers();
    try {
      const onScrollLine = vi.fn(() => true);
      const onScrollApplication = vi.fn(async () => true);
      const view = render(<InputBar {...props} onScrollLine={onScrollLine}
        applicationScrollProfile="codex" onScrollApplication={onScrollApplication} />);
      for (const [name, callback] of [
        ["PgUp", props.onSend], ["Tmux Line Up", onScrollLine], ["Application Scroll Up", onScrollApplication],
      ] as const) {
        const button = screen.getByRole("button", { name });
        fireEvent(button, Object.assign(new MouseEvent("pointerdown", { bubbles: true, button: 0 }), {
          pointerId: 1, isPrimary: true,
        }));
        await act(() => vi.advanceTimersByTimeAsync(name === "PgUp" ? 550 : 48));
        expect(callback).toHaveBeenCalledTimes(4);
        fireEvent(window, Object.assign(new Event("pointerup"), { pointerId: 1 }));
      }
      const lineUp = screen.getByRole("button", { name: "Tmux Line Up" });
      fireEvent(lineUp, Object.assign(new MouseEvent("pointerdown", { bubbles: true, button: 0 }), {
        pointerId: 1, isPrimary: true,
      }));
      view.rerender(<InputBar {...props} shortcutsVisible={false} />);
      await act(() => vi.advanceTimersByTimeAsync(1000));
      expect(onScrollLine).toHaveBeenCalledTimes(5);
    } finally { vi.useRealTimers(); }
  });

  it("marks the recommended paging family and reports only successful sends", () => {
    const onScrollUsed = vi.fn();
    const onSend = vi.fn(() => true);
    const view = render(
      <InputBar
        {...props}
        onSend={onSend}
        preferredScrollMode="application"
        preferredScrollLabel="Claude"
        onScrollUsed={onScrollUsed}
      />,
    );
    const rawPageUp = screen.getByRole("button", { name: "PgUp" });
    const rawPageDown = screen.getByRole("button", { name: "PgDn" });
    const tmuxPageUp = screen.getByRole("button", { name: "Tmux Page Up" });
    const tmuxPageDown = screen.getByRole("button", { name: "Tmux Page Down" });

    expect(rawPageUp).toHaveClass("preferred-scroll-key");
    expect(rawPageUp).toHaveAttribute("data-scroll-preferred", "true");
    expect(rawPageUp).toHaveAttribute("aria-keyshortcuts", "Control+Shift+U");
    expect(rawPageDown).toHaveAttribute("aria-keyshortcuts", "Control+Shift+D");
    expect(rawPageUp).toHaveAttribute("title", expect.stringContaining("Recommended for Claude"));
    expect(tmuxPageUp).not.toHaveClass("preferred-scroll-key");
    expect(tmuxPageUp).not.toHaveAttribute("aria-keyshortcuts");

    fireEvent.click(tmuxPageUp);
    expect(onScrollUsed).toHaveBeenCalledWith("tmux");
    expect(rawPageUp).toHaveAttribute("data-scroll-preferred", "true");
    expect(tmuxPageUp).not.toHaveAttribute("data-scroll-preferred");
    expect(rawPageUp).toHaveAttribute("aria-keyshortcuts", "Control+Shift+U");

    view.rerender(
      <InputBar
        {...props}
        onSend={() => false}
        preferredScrollMode="tmux"
        preferredScrollLabel="Codex"
        onScrollUsed={onScrollUsed}
      />,
    );
    expect(tmuxPageUp).toHaveClass("preferred-scroll-key");
    expect(tmuxPageUp).toHaveAttribute("aria-keyshortcuts", "Control+Shift+U");
    expect(tmuxPageDown).toHaveAttribute("aria-keyshortcuts", "Control+Shift+D");
    expect(rawPageUp).not.toHaveClass("preferred-scroll-key");
    expect(rawPageUp).not.toHaveAttribute("aria-keyshortcuts");

    fireEvent.click(rawPageUp);
    expect(onScrollUsed).toHaveBeenCalledTimes(1);
  });

  it("uses dedicated line scrolling without sending arrows or changing page shortcuts", () => {
    const onScrollLine = vi.fn(() => true);
    const onScrollUsed = vi.fn();
    const view = render(
      <InputBar
        {...props}
        onScrollLine={onScrollLine}
        onScrollUsed={onScrollUsed}
        preferredScrollMode="application"
      />,
    );
    const up = screen.getByRole("button", { name: "Tmux Line Up" });
    const down = screen.getByRole("button", { name: "Tmux Line Down" });
    const pageUp = screen.getByRole("button", { name: "Tmux Page Up" });
    const pageDown = screen.getByRole("button", { name: "Tmux Page Down" });
    expect(pageUp.nextElementSibling).toBe(pageDown);
    expect(pageDown.nextElementSibling).toBe(up);
    expect(up.nextElementSibling).toBe(down);
    const applicationGroup = screen.getByRole("group", { name: "Application scrolling" });
    expect(screen.getByRole("group", { name: "Tmux scrolling" }).nextElementSibling)
      .toBe(applicationGroup);
    expect(applicationGroup.firstElementChild).toBe(screen.getByRole("button", { name: "PgUp" }));
    for (const button of [up, down]) {
      expect(button).toBeEnabled();
      expect(button).not.toHaveAttribute("aria-keyshortcuts");
      expect(button).not.toHaveAttribute("data-scroll-preferred");
      expect(fireEvent.mouseDown(button)).toBe(false);
      fireEvent.click(button);
    }
    expect(onScrollLine.mock.calls).toEqual([["up"], ["down"]]);
    expect(props.onSend).not.toHaveBeenCalled();
    expect(onScrollUsed).not.toHaveBeenCalled();
    expect(screen.getByRole("button", { name: "PgUp" }))
      .toHaveAttribute("aria-keyshortcuts", "Control+Shift+U");

    view.rerender(<InputBar {...props} enabled={false} onScrollLine={onScrollLine} />);
    expect(up).toBeDisabled();
    expect(down).toBeDisabled();
    fireEvent.click(up);
    expect(onScrollLine).toHaveBeenCalledTimes(2);
  });

  it("groups native fine controls with raw pages and highlights the recommended family", () => {
    const onScrollApplication = vi.fn();
    const view = render(
      <InputBar {...props} preferredScrollMode="application"
        onScrollApplication={onScrollApplication} />,
    );
    const up = screen.getByRole("button", { name: "Application Scroll Up" });
    const down = screen.getByRole("button", { name: "Application Scroll Down" });
    expect(screen.getByRole("button", { name: "PgDn" }).nextElementSibling).toBe(up);
    expect(up.nextElementSibling).toBe(down);
    expect(screen.getByRole("group", { name: "Application scrolling" }).nextElementSibling).toBe(screen.getByRole("button", {
      name: "Ctrl+A - move to start of input",
    }));
    expect(screen.getByRole("button", { name: "Ctrl+A - move to start of input" }).nextElementSibling)
      .toBe(screen.getByRole("button", { name: "Ctrl+E - move to end of input" }));
    for (const button of [up, down]) {
      expect(button).toHaveAttribute("data-scroll-preferred", "true");
      expect(button).not.toHaveAttribute("aria-keyshortcuts");
      expect(fireEvent.mouseDown(button)).toBe(false);
      fireEvent.click(button);
    }
    expect(onScrollApplication.mock.calls).toEqual([["up"], ["down"]]);
    expect(props.onSend).not.toHaveBeenCalled();
    view.rerender(
      <InputBar {...props} preferredScrollMode="tmux"
        onScrollApplication={onScrollApplication} applicationScrollPending />,
    );
    expect(up).toBeDisabled();
    expect(down).toBeDisabled();
    expect(up).not.toHaveAttribute("data-scroll-preferred");
    expect(screen.getByRole("button", { name: "Tmux Line Up" }))
      .toHaveAttribute("data-scroll-preferred", "true");
    fireEvent.click(up);
    expect(onScrollApplication).toHaveBeenCalledTimes(2);
    view.rerender(
      <InputBar {...props} preferredScrollMode="application" preferredScrollLabel="Codex"
        applicationScrollProfile="codex" onScrollApplication={onScrollApplication} />,
    );
    for (const button of [up, down]) {
      expect(button).toBeVisible();
      expect(button).toBeEnabled();
      expect(button).toHaveAttribute("data-scroll-preferred", "true");
      expect(button).toHaveAttribute("title", expect.stringContaining("one wheel step"));
      fireEvent.click(button);
    }
    expect(onScrollApplication).toHaveBeenCalledTimes(4);
    for (const [name, count] of [["Tmux scrolling", 4], ["Application scrolling", 5]] as const) {
      expect(within(screen.getByRole("group", { name })).getAllByRole("button")).toHaveLength(count);
    }
    expect(screen.getByRole("group", { name: "Application scrolling" }).nextElementSibling)
      .toBe(screen.getByRole("button", { name: "Ctrl+A - move to start of input" }));
    expect(screen.getByRole("button", { name: "Tmux Line Up" }))
      .not.toHaveAttribute("data-scroll-preferred");
    view.rerender(<InputBar {...props} enabled={false} onScrollApplication={onScrollApplication} />);
    expect(up).toBeDisabled();
    expect(down).toBeDisabled();
  });

  it("keeps session termination separate from terminal key delivery", () => {
    const onTerminateSession = vi.fn();
    const view = render(<InputBar {...props} onTerminateSession={onTerminateSession} />);

    const terminate = screen.getByRole("button", { name: "Terminate tmux session" });
    expect(terminate).toHaveTextContent("End");
    expect(terminate).toHaveAttribute("aria-haspopup", "dialog");
    expect(terminate).toHaveAttribute("aria-keyshortcuts", "Control+Shift+E");
    fireEvent.click(terminate);
    expect(onTerminateSession).toHaveBeenCalledOnce();
    expect(props.onSend).not.toHaveBeenCalled();

    view.rerender(<InputBar {...props} />);
    expect(screen.getByRole("button", { name: "Terminate tmux session" })).toBeDisabled();
  });

  it("keeps additional keys in a collapsed secondary panel", () => {
    render(<InputBar {...props} />);
    const showOtherKeys = screen.getByRole("button", { name: "Show other keys" });
    const textarea = screen.getByRole("textbox", { name: "Staged input" });

    expect(showOtherKeys).toHaveTextContent("More Keys");
    expect(showOtherKeys).toHaveAttribute("aria-expanded", "false");
    expect(screen.queryByRole("group", { name: "Other keys" })).not.toBeInTheDocument();
    expect(screen.queryByRole("button", { name: "Up" })).not.toBeInTheDocument();

    textarea.focus();
    expect(fireEvent.mouseDown(showOtherKeys)).toBe(false);
    fireEvent.click(showOtherKeys);

    const otherKeys = screen.getByRole("group", { name: "Other keys" });
    expect(showOtherKeys).toHaveAttribute("aria-expanded", "true");
    expect(showOtherKeys).toHaveAttribute("aria-controls", otherKeys.id);
    expect(within(otherKeys).getAllByRole("button").map((button) => button.textContent))
      .toEqual(["Up", "Down", "Left", "Right", "Home", "End"]);
    expect(textarea).toHaveFocus();

    const upButton = within(otherKeys).getByRole("button", { name: "Up" });
    const inputDock = screen.getByRole("region", { name: "Terminal input" });
    const buttonsInDomOrder = within(inputDock).getAllByRole("button");
    expect(buttonsInDomOrder.indexOf(upButton)).toBeGreaterThan(
      buttonsInDomOrder.indexOf(showOtherKeys),
    );
    expect(fireEvent.mouseDown(upButton)).toBe(false);
    expect(textarea).toHaveFocus();

    fireEvent.click(screen.getByRole("button", { name: "Hide other keys" }));

    expect(showOtherKeys).toHaveAttribute("aria-expanded", "false");
    expect(screen.queryByRole("group", { name: "Other keys" })).not.toBeInTheDocument();
  });

  it("keeps the draft editable but disables sending while disconnected", () => {
    render(<InputBar {...props} enabled={false} />);
    const textarea = screen.getByRole("textbox", { name: "Staged input" });

    fireEvent.input(textarea, { target: { value: "prepare this offline" } });

    expect(textarea).toBeEnabled();
    expect(textarea).toHaveValue("prepare this offline");
    expect(screen.getByRole("button", { name: "Queue in memo" })).toBeEnabled();
    expect(screen.getByRole("button", { name: "Send + Enter" })).toBeDisabled();
    expect(screen.getByRole("button", { name: "Clear terminal input" })).toBeDisabled();
    expect(screen.getByRole("button", { name: "Focus live terminal input" })).toBeDisabled();
    expect(screen.getByRole("button", { name: "Esc" })).toBeDisabled();
    expect(screen.getByRole("button", { name: "Tmux Page Up" })).toBeDisabled();
    expect(screen.getByRole("button", { name: "Ctrl+End - jump to latest output" })).toBeDisabled();
    expect(screen.getByRole("button", { name: "Ctrl+A - move to start of input" }))
      .toBeDisabled();
    expect(screen.getByRole("button", { name: "Ctrl+K - delete to end of input" }))
      .toBeDisabled();
    const showOtherKeys = screen.getByRole("button", { name: "Show other keys" });
    expect(showOtherKeys).toBeEnabled();
    fireEvent.click(showOtherKeys);
    const otherKeys = screen.getByRole("group", { name: "Other keys" });
    for (const key of [
      "Up",
      "Down",
      "Left",
      "Right",
      "Home - move to start of line",
      "End - move to end of line",
    ]) {
      expect(within(otherKeys).getByRole("button", { name: key })).toBeDisabled();
    }
    expect(window.localStorage.getItem("muxdeck-terminal-draft:test-session")).toBe("prepare this offline");
  });

  it("preserves staged-input focus when a terminal shortcut is pressed", () => {
    const onSend = vi.fn(() => true);
    render(<InputBar {...props} onSend={onSend} />);
    const textarea = screen.getByRole("textbox", { name: "Staged input" });
    textarea.focus();

    for (const [name, data] of [
      ["Ctrl+A - move to start of input", "\x01"],
      ["Ctrl+End - jump to latest output", "\x1b[1;5F"],
    ]) {
      const button = screen.getByRole("button", { name });
      expect(fireEvent.mouseDown(button)).toBe(false);
      expect(textarea).toHaveFocus();
      fireEvent.click(button);
      expect(onSend).toHaveBeenLastCalledWith(data);
    }
  });

  it("clears terminal-side input without discarding the local staged draft", () => {
    const onSend = vi.fn(() => true);
    render(<InputBar {...props} onSend={onSend} />);
    const textarea = screen.getByRole("textbox", { name: "Staged input" });
    const clearDraft = screen.getByRole("button", { name: /^Clear$/ });
    const clearTerminal = screen.getByRole("button", { name: "Clear terminal input" });

    expect(clearDraft).toBeDisabled();
    expect(clearTerminal).toBeEnabled();
    expect(clearTerminal).toHaveAttribute(
      "title",
      expect.stringContaining("keep the local staged-input box unchanged"),
    );

    fireEvent.input(textarea, { target: { value: "keep this reusable draft" } });
    textarea.focus();
    expect(fireEvent.mouseDown(clearTerminal)).toBe(false);
    expect(textarea).toHaveFocus();
    fireEvent.click(clearTerminal);

    expect(onSend).toHaveBeenCalledOnce();
    expect(onSend).toHaveBeenCalledWith("\x01\x0b");
    expect(textarea).toHaveValue("keep this reusable draft");
    expect(window.localStorage.getItem("muxdeck-terminal-draft:test-session"))
      .toBe("keep this reusable draft");
    expect(screen.getByText(/Terminal-side input cleared/)).toBeVisible();
  });

  it("sends the staged snapshot followed by Tab and clears only after acknowledgement", async () => {
    const onSend = vi.fn(() => true);
    let resolveSubmission: ((accepted: boolean) => void) | undefined;
    const onSubmit = vi.fn(() => new Promise<boolean>((resolve) => {
      resolveSubmission = resolve;
    }));
    render(<InputBar {...props} onSend={onSend} onSubmit={onSubmit} />);
    const textarea = screen.getByRole("textbox", {
      name: "Staged input",
    }) as HTMLTextAreaElement;
    const sendWithTab = screen.getByRole("button", {
      name: "Send + Tab",
    });
    fireEvent.input(textarea, { target: { value: "choose the next field" } });
    textarea.focus();

    expect(fireEvent.mouseDown(sendWithTab)).toBe(false);
    fireEvent.click(sendWithTab);

    expect(onSubmit).toHaveBeenCalledOnce();
    expect(onSubmit).toHaveBeenCalledWith("choose the next field", "tab");
    expect(textarea).toHaveValue("choose the next field");
    expect(textarea).toHaveAttribute("readonly");
    expect(textarea).toHaveFocus();
    expect(window.localStorage.getItem("muxdeck-terminal-draft:test-session"))
      .toBe("choose the next field");
    expect(onSend).not.toHaveBeenCalled();

    await act(async () => resolveSubmission?.(true));

    await waitFor(() => expect(textarea).toHaveValue(""));
    expect(textarea).not.toHaveAttribute("readonly");
    expect(window.localStorage.getItem("muxdeck-terminal-draft:test-session")).toBeNull();
  });

  it("keeps one ordered action set with stable names and responsive labels", () => {
    render(<InputBar {...props} />);
    const actions = document.querySelector<HTMLElement>(".composer-actions-primary")!;
    const actionButtons = within(actions).getAllByRole("button");

    expect(actionButtons.map((button) => button.getAttribute("aria-label"))).toEqual([
      "Clear",
      "Clear terminal input",
      "Send",
      "Send + Enter",
      "Queue in memo",
      "Send + Tab",
    ]);
    expect(Array.from(actions.querySelectorAll(".composer-action-label-full"), (label) => (
      label.textContent
    ))).toEqual([
      "Clear",
      "Clear terminal",
      "Send",
      "Send + Enter",
      "Queue in memo",
      "Send + Tab",
    ]);
    expect(Array.from(actions.querySelectorAll(".composer-action-label-compact"), (label) => (
      label.textContent
    ))).toEqual(["C", "CT", "S", "S+E", "M", "S+T"]);
    expect(screen.getAllByRole("button", { name: "Send + Tab" }))
      .toHaveLength(1);
    expect(within(screen.getByRole("group", { name: "Mobile staged input controls" }))
      .queryByRole("button", { name: "Send + Tab" }))
      .not.toBeInTheDocument();
  });

  it("exposes controlled mobile input distraction-free toggle semantics", () => {
    const onToggleMobileDistractionFree = vi.fn();
    const view = render(
      <InputBar
        {...props}
        mobileDistractionFree={false}
        onToggleMobileDistractionFree={onToggleMobileDistractionFree}
      />,
    );
    const enterFocus = screen.getByRole("button", {
      name: "Enter distraction-free input",
    });

    expect(enterFocus).toHaveAttribute("aria-pressed", "false");
    expect(enterFocus).toHaveTextContent("Focus");
    fireEvent.click(enterFocus);
    expect(onToggleMobileDistractionFree).toHaveBeenCalledOnce();

    view.rerender(
      <InputBar
        {...props}
        mobileDistractionFree
        onToggleMobileDistractionFree={onToggleMobileDistractionFree}
      />,
    );
    const exitFocus = screen.getByRole("button", {
      name: "Exit distraction-free input",
    });
    expect(exitFocus).toBe(enterFocus);
    expect(exitFocus).toHaveAttribute("aria-pressed", "true");
    expect(exitFocus).toHaveTextContent("Exit");
    fireEvent.click(exitFocus);
    expect(onToggleMobileDistractionFree).toHaveBeenCalledTimes(2);
  });

  it("highlights memo content and clears the indicators when the memo is emptied", () => {
    const onOpenMessages = vi.fn();
    const view = render(
      <InputBar
        {...props}
        messageCount={4}
        queuedMessageCount={2}
        onOpenMessages={onOpenMessages}
      />,
    );

    const mobileMemo = within(screen.getByRole("group", {
      name: "Mobile staged input controls",
    })).getByRole("button", { name: "Open memo, 2 queued" });
    expect(mobileMemo).toHaveTextContent("Memo");
    expect(mobileMemo).toHaveTextContent("Q 2");
    fireEvent.click(mobileMemo);
    expect(onOpenMessages).toHaveBeenCalledOnce();

    const shortcuts = screen.getByRole("group", { name: "Terminal input shortcuts" });
    const shortcutMemo = within(shortcuts).getByRole("button", {
      name: "Open memoranda, 2 queued",
    });
    expect(within(shortcuts).getAllByRole("button")[0]).toBe(shortcutMemo);
    expect(shortcutMemo).toHaveClass("has-queued");
    expect(mobileMemo).toHaveClass("has-queued");

    view.rerender(<InputBar {...props} messageCount={4} onOpenMessages={onOpenMessages} />);
    for (const button of [mobileMemo, shortcutMemo]) {
      expect(button).toHaveClass("has-memos");
      expect(button).not.toHaveClass("has-queued");
      expect(button.querySelector(".memo-count")).toHaveTextContent("4");
    }
    expect(mobileMemo).toHaveAccessibleName("Open memo, 4 saved");
    expect(shortcutMemo).toHaveAccessibleName("Open memoranda, 4 saved");

    view.rerender(<InputBar {...props} onOpenMessages={onOpenMessages} />);
    for (const button of [mobileMemo, shortcutMemo]) {
      expect(button).not.toHaveClass("has-memos", "has-queued");
      expect(button.querySelector(".memo-count")).toBeNull();
    }
  });

  it("signals queued work inside the compact M action in distraction-free input", () => {
    const view = render(
      <InputBar
        {...props}
        mobileDistractionFree={false}
        queuedMessageCount={3}
      />,
    );
    const actions = document.querySelector<HTMLElement>(".composer-actions-primary")!;
    const queueAction = within(actions).getByRole("button", { name: "Queue in memo" });

    expect(within(actions).getAllByRole("button")).toHaveLength(6);
    expect(queueAction).toHaveClass("has-queued");
    expect(queueAction.querySelector(".composer-memo-queued-count")).toBeNull();

    view.rerender(
      <InputBar
        {...props}
        mobileDistractionFree
        queuedMessageCount={3}
      />,
    );

    const badge = queueAction.querySelector(".composer-memo-queued-count");
    expect(queueAction).toHaveAccessibleName("Queue in memo");
    expect(queueAction.querySelector(".composer-action-label-compact"))
      .toHaveTextContent("M");
    expect(badge).toHaveTextContent("Q 3");
    expect(badge).toHaveAttribute("aria-hidden", "true");
    expect(within(actions).getAllByRole("button")).toHaveLength(6);
  });

  it("submits the final replacement value once and clears only after success", async () => {
    const onSubmit = vi.fn(async () => true);
    render(<InputBar {...props} onSubmit={onSubmit} />);
    const textarea = screen.getByRole("textbox", { name: "Staged input" });

    fireEvent.compositionStart(textarea);
    fireEvent.input(textarea, { target: { value: "open the diff" }, inputType: "insertText" });
    fireEvent.input(textarea, { target: { value: "open the diff viewer." }, inputType: "insertReplacementText" });
    fireEvent.compositionEnd(textarea, { data: "open the diff viewer." });
    fireEvent.click(screen.getByRole("button", { name: "Send + Enter" }));

    await waitFor(() => expect(onSubmit).toHaveBeenCalledOnce());
    expect(onSubmit).toHaveBeenCalledWith("open the diff viewer.", "enter");
    await waitFor(() => expect(textarea).toHaveValue(""));
    expect(window.localStorage.getItem("muxdeck-terminal-draft:test-session")).toBeNull();
    expect(screen.getByText(/Written once/)).toBeVisible();
  });

  it("adds one exact snapshot to the memorandum and clears only after persistence", async () => {
    let resolveAdd: (() => void) | undefined;
    const onAddToMemo = vi.fn(() => new Promise<void>((resolve) => {
      resolveAdd = resolve;
    }));
    render(<InputBar {...props} enabled={false} onAddToMemo={onAddToMemo} />);
    const textarea = screen.getByRole("textbox", { name: "Staged input" });
    const addButton = screen.getByRole("button", { name: "Queue in memo" });
    const exactDraft = "  review both traces\nthen choose  ";

    fireEvent.input(textarea, { target: { value: exactDraft } });
    fireEvent.click(addButton);
    fireEvent.click(addButton);

    expect(onAddToMemo).toHaveBeenCalledOnce();
    expect(onAddToMemo).toHaveBeenCalledWith(exactDraft);
    expect(textarea).toHaveValue(exactDraft);
    expect(textarea).toHaveAttribute("readonly");
    expect(screen.getByRole("button", { name: "Queue in memo" })).toBeDisabled();
    expect(screen.getByRole("button", { name: "Queue in memo" })
      .querySelector(".composer-action-label-full")).toHaveTextContent("Queueing...");
    expect(screen.getByRole("button", { name: /^Clear$/ })).toBeDisabled();
    expect(screen.getByRole("button", { name: "Clear terminal input" })).toBeDisabled();
    expect(screen.getByRole("button", { name: "Send" })).toBeDisabled();

    await act(async () => resolveAdd?.());

    await waitFor(() => expect(textarea).toHaveValue(""));
    expect(textarea).not.toHaveAttribute("readonly");
    expect(window.localStorage.getItem("muxdeck-terminal-draft:test-session")).toBeNull();
    expect(screen.getByText(/Queued in this session's memo/)).toBeVisible();
  });

  it("retains the exact draft when the memorandum cannot be updated", async () => {
    const onAddToMemo = vi.fn(async () => {
      throw new Error("queue unavailable");
    });
    render(<InputBar {...props} onAddToMemo={onAddToMemo} />);
    const textarea = screen.getByRole("textbox", { name: "Staged input" });
    const exactDraft = "  do not lose this\n";
    fireEvent.input(textarea, { target: { value: exactDraft } });

    fireEvent.click(screen.getByRole("button", { name: "Queue in memo" }));

    await waitFor(() => expect(onAddToMemo).toHaveBeenCalledWith(exactDraft));
    expect(textarea).toHaveValue(exactDraft);
    expect(window.localStorage.getItem("muxdeck-terminal-draft:test-session"))
      .toBe(exactDraft);
    expect(screen.getByText(/memo was not updated/)).toBeVisible();
  });

  it("does not offer whitespace-only staged input to the memorandum API", () => {
    const onAddToMemo = vi.fn(async () => {});
    render(<InputBar {...props} onAddToMemo={onAddToMemo} />);
    const textarea = screen.getByRole("textbox", { name: "Staged input" });
    const addButton = screen.getByRole("button", { name: "Queue in memo" });

    fireEvent.input(textarea, { target: { value: " \n\t " } });

    expect(addButton).toBeDisabled();
    fireEvent.click(addButton);
    expect(onAddToMemo).not.toHaveBeenCalled();
  });

  it("uses Shift+Enter for Send + Enter while leaving plain Enter multiline", async () => {
    const onSubmit = vi.fn(async () => true);
    render(<InputBar {...props} onSubmit={onSubmit} />);
    const textarea = screen.getByRole("textbox", { name: "Staged input" });
    const sendWithEnter = screen.getByRole("button", { name: "Send + Enter" });
    fireEvent.input(textarea, { target: { value: "run the checks" } });

    expect(sendWithEnter).toHaveAttribute("aria-keyshortcuts", "Shift+Enter");
    expect(fireEvent.keyDown(textarea, { key: "Enter" })).toBe(true);
    expect(onSubmit).not.toHaveBeenCalled();
    fireEvent.input(textarea, { target: { value: "run the checks\nthen summarize" } });
    expect(window.localStorage.getItem("muxdeck-terminal-draft:test-session"))
      .toBe("run the checks\nthen summarize");

    expect(fireEvent.keyDown(textarea, { key: "Enter", shiftKey: true })).toBe(false);
    await waitFor(() => expect(onSubmit).toHaveBeenCalledWith(
      "run the checks\nthen summarize",
      "enter",
    ));
    await waitFor(() => expect(textarea).toHaveValue(""));
  });

  it("does not submit shortcut variants that may be editing or composing", () => {
    const onSubmit = vi.fn(async () => true);
    const view = render(<InputBar {...props} onSubmit={onSubmit} />);
    const textarea = screen.getByRole("textbox", { name: "Staged input" });

    expect(fireEvent.keyDown(textarea, { key: "Enter", shiftKey: true })).toBe(true);
    fireEvent.input(textarea, { target: { value: "keep editing" } });
    expect(fireEvent.keyDown(textarea, {
      key: "Enter",
      shiftKey: true,
      ctrlKey: true,
    })).toBe(true);

    fireEvent.compositionStart(textarea);
    expect(fireEvent.keyDown(textarea, { key: "Enter", shiftKey: true })).toBe(true);
    fireEvent.compositionEnd(textarea, { data: "keep editing" });
    expect(fireEvent.keyDown(textarea, {
      key: "Enter",
      keyCode: 229,
      shiftKey: true,
    })).toBe(true);

    view.rerender(<InputBar {...props} enabled={false} onSubmit={onSubmit} />);
    expect(fireEvent.keyDown(textarea, { key: "Enter", shiftKey: true })).toBe(true);
    expect(onSubmit).not.toHaveBeenCalled();
  });

  it("ignores repeated and concurrent Shift+Enter submissions", async () => {
    let resolveSubmission: ((accepted: boolean) => void) | undefined;
    const onSubmit = vi.fn(() => new Promise<boolean>((resolve) => {
      resolveSubmission = resolve;
    }));
    render(<InputBar {...props} onSubmit={onSubmit} />);
    const textarea = screen.getByRole("textbox", { name: "Staged input" });
    fireEvent.input(textarea, { target: { value: "send once" } });

    fireEvent.keyDown(textarea, { key: "Enter", shiftKey: true, repeat: true });
    expect(onSubmit).not.toHaveBeenCalled();
    fireEvent.keyDown(textarea, { key: "Enter", shiftKey: true });
    fireEvent.keyDown(textarea, { key: "Enter", shiftKey: true });
    expect(onSubmit).toHaveBeenCalledOnce();

    await act(async () => resolveSubmission?.(true));
    await waitFor(() => expect(textarea).toHaveValue(""));
  });

  it("retains the draft when the live terminal rejects submission", async () => {
    const onSubmit = vi.fn(async () => false);
    render(<InputBar {...props} onSubmit={onSubmit} />);
    const textarea = screen.getByRole("textbox", { name: "Staged input" });
    fireEvent.input(textarea, { target: { value: "do not lose me" } });

    fireEvent.click(screen.getByRole("button", { name: "Send" }));

    await waitFor(() => expect(onSubmit).toHaveBeenCalledWith("do not lose me", "none"));
    expect(textarea).toHaveValue("do not lose me");
    expect(window.localStorage.getItem("muxdeck-terminal-draft:test-session")).toBe("do not lose me");
    expect(screen.getByText(/Delivery was not confirmed/)).toBeVisible();
  });

  it("restores a per-session local draft without controlling the textarea", () => {
    window.localStorage.setItem("muxdeck-terminal-draft:test-session", "restored prompt");
    render(<InputBar {...props} />);

    expect(screen.getByRole("textbox", { name: "Staged input" })).toHaveValue("restored prompt");
    expect(screen.getByText(/Saved on this device/)).toBeVisible();
  });

  it("loads a memorandum into the staged draft through its imperative handle", () => {
    const ref = createRef<InputBarHandle>();
    render(<InputBar {...props} ref={ref} />);

    let loaded = false;
    act(() => {
      loaded = ref.current?.loadDraft("queued instruction") ?? false;
    });
    expect(loaded).toBe(true);

    expect(screen.getByRole("textbox", { name: "Staged input" })).toHaveValue("queued instruction");
    expect(window.localStorage.getItem("muxdeck-terminal-draft:test-session")).toBe("queued instruction");
    expect(screen.getByText(/Draft loaded locally/)).toBeVisible();
  });

  it("continues a draft with text typed while scrolled back and explains why it is there", () => {
    window.localStorage.setItem("muxdeck-terminal-draft:test-session", "earlier draft");
    const ref = createRef<InputBarHandle>();
    render(<InputBar {...props} ref={ref} />);
    const textarea = screen.getByRole("textbox", { name: "Staged input" });

    act(() => { expect(ref.current?.appendTyping("fix", false)).toBe(true); });
    expect(textarea).toHaveValue("earlier draft\nfix");
    expect(textarea).toHaveFocus();
    act(() => { ref.current?.appendTyping(" the", true); });
    expect(textarea).toHaveValue("earlier draft\nfix the");

    fireEvent.input(textarea, { target: { value: "earlier draft\nfix the tests" } });
    expect(screen.getByText(/You typed this while scrolled back/)).toBeVisible();
    fireEvent.input(textarea, { target: { value: "" } });
    expect(screen.queryByText(/You typed this while scrolled back/)).not.toBeInTheDocument();
  });

  it("mirrors every draft change and accepts replacement text without prompting", async () => {
    window.localStorage.setItem("muxdeck-terminal-draft:test-session", "restored draft");
    const ref = createRef<InputBarHandle>();
    const onDraftChange = vi.fn();
    const confirm = vi.spyOn(window, "confirm").mockReturnValue(false);
    render(<InputBar {...props} ref={ref} onDraftChange={onDraftChange} />);

    await waitFor(() => expect(onDraftChange).toHaveBeenCalledWith("restored draft"));
    const textarea = screen.getByRole("textbox", { name: "Staged input" });
    fireEvent.input(textarea, { target: { value: "typed in the full composer" } });
    expect(onDraftChange).toHaveBeenLastCalledWith("typed in the full composer");

    let replaced = false;
    act(() => {
      replaced = ref.current?.replaceDraft("typed in the floating composer") ?? false;
    });
    expect(replaced).toBe(true);
    expect(textarea).toHaveValue("typed in the floating composer");
    expect(onDraftChange).toHaveBeenLastCalledWith("typed in the floating composer");
    expect(window.localStorage.getItem("muxdeck-terminal-draft:test-session"))
      .toBe("typed in the floating composer");
    expect(confirm).not.toHaveBeenCalled();
  });

  it("removes the exact staged memo source after acknowledged delivery", async () => {
    const ref = createRef<InputBarHandle>();
    const onSubmit = vi.fn(async () => true);
    const onConsumeMemo = vi.fn(async () => {});
    const source = { messageId: "memo-1", text: "queued instruction" };
    render(
      <InputBar
        {...props}
        ref={ref}
        onSubmit={onSubmit}
        onConsumeMemo={onConsumeMemo}
      />,
    );
    act(() => {
      ref.current?.loadDraft(source.text, source);
    });

    fireEvent.click(screen.getByRole("button", { name: "Send + Enter" }));

    await waitFor(() => expect(onConsumeMemo).toHaveBeenCalledWith(source));
    expect(onSubmit.mock.invocationCallOrder[0])
      .toBeLessThan(onConsumeMemo.mock.invocationCallOrder[0]);
    expect(screen.getByRole("textbox", { name: "Staged input" })).toHaveValue("");
    expect(screen.getByText(/Written once/)).toBeVisible();
  });

  it("keeps a staged memo source after unconfirmed delivery and consumes it after a retry", async () => {
    const ref = createRef<InputBarHandle>();
    const onSubmit = vi.fn()
      .mockResolvedValueOnce(false)
      .mockResolvedValueOnce(true);
    const onConsumeMemo = vi.fn(async () => {});
    const source = { messageId: "memo-1", text: "retry only after checking" };
    render(
      <InputBar
        {...props}
        ref={ref}
        onSubmit={onSubmit}
        onConsumeMemo={onConsumeMemo}
      />,
    );
    act(() => {
      ref.current?.loadDraft(source.text, source);
    });

    fireEvent.click(screen.getByRole("button", { name: "Send" }));

    await screen.findByText(/Delivery was not confirmed/);
    expect(screen.getByRole("textbox", { name: "Staged input" })).toHaveValue(source.text);
    expect(onConsumeMemo).not.toHaveBeenCalled();

    fireEvent.click(screen.getByRole("button", { name: "Send" }));

    await waitFor(() => expect(onConsumeMemo).toHaveBeenCalledWith(source));
    expect(screen.getByRole("textbox", { name: "Staged input" })).toHaveValue("");
  });

  it("does not consume a memo after the staged text is edited", async () => {
    const ref = createRef<InputBarHandle>();
    const onSubmit = vi.fn(async () => true);
    const onConsumeMemo = vi.fn(async () => {});
    const source = { messageId: "memo-1", text: "original memo text" };
    render(
      <InputBar
        {...props}
        ref={ref}
        onSubmit={onSubmit}
        onConsumeMemo={onConsumeMemo}
      />,
    );
    act(() => {
      ref.current?.loadDraft(source.text, source);
    });
    const textarea = screen.getByRole("textbox", { name: "Staged input" });
    fireEvent.input(textarea, { target: { value: `${source.text} with an edit` } });

    fireEvent.click(screen.getByRole("button", { name: "Send" }));

    await waitFor(() => expect(onSubmit).toHaveBeenCalledOnce());
    await waitFor(() => expect(textarea).toHaveValue(""));
    expect(onConsumeMemo).not.toHaveBeenCalled();
  });

  it("clears an acknowledged draft but asks for manual memo cleanup when deletion fails", async () => {
    const ref = createRef<InputBarHandle>();
    const onConsumeMemo = vi.fn(async () => {
      throw new Error("memo storage unavailable");
    });
    const source = { messageId: "memo-1", text: "deliver exactly once" };
    render(<InputBar {...props} ref={ref} onConsumeMemo={onConsumeMemo} />);
    act(() => {
      ref.current?.loadDraft(source.text, source);
    });

    fireEvent.click(screen.getByRole("button", { name: "Send + Enter" }));

    await waitFor(() => expect(onConsumeMemo).toHaveBeenCalledWith(source));
    expect(screen.getByRole("textbox", { name: "Staged input" })).toHaveValue("");
    expect(screen.getByText(/Delivered, but its memo entry could not be removed/)).toBeVisible();
    expect(screen.getByText(/do not send it again/)).toBeVisible();
  });

  it("rejects an astral memo that exceeds the UTF-16 draft limit without truncating", () => {
    const ref = createRef<InputBarHandle>();
    render(<InputBar {...props} ref={ref} />);
    const textarea = screen.getByRole("textbox", { name: "Staged input" });
    const existingDraft = "keep this draft intact";
    const memoSizedByCodePoints = "\u{1F680}".repeat(MAX_DRAFT_LENGTH);
    const confirm = vi.spyOn(window, "confirm");
    fireEvent.input(textarea, { target: { value: existingDraft } });

    expect(Array.from(memoSizedByCodePoints)).toHaveLength(MAX_DRAFT_LENGTH);
    expect(memoSizedByCodePoints.length).toBeGreaterThan(MAX_DRAFT_LENGTH);

    let loaded = true;
    act(() => {
      loaded = ref.current?.loadDraft(memoSizedByCodePoints) ?? false;
    });

    expect(loaded).toBe(false);
    expect(confirm).not.toHaveBeenCalled();
    expect(textarea).toHaveValue(existingDraft);
    expect(window.localStorage.getItem("muxdeck-terminal-draft:test-session"))
      .toBe(existingDraft);
  });

  it("inserts a snippet at the current selection and persists the exact draft", () => {
    const ref = createRef<InputBarHandle>();
    render(<InputBar {...props} ref={ref} />);
    const textarea = screen.getByRole("textbox", { name: "Staged input" }) as HTMLTextAreaElement;
    fireEvent.input(textarea, { target: { value: "alpha omega" } });
    textarea.setSelectionRange(6, 11);

    let inserted = false;
    act(() => {
      inserted = ref.current?.insertText("beta\nnext") ?? false;
    });

    expect(inserted).toBe(true);
    expect(textarea).toHaveValue("alpha beta\nnext");
    expect(window.localStorage.getItem("muxdeck-terminal-draft:test-session"))
      .toBe("alpha beta\nnext");
  });

  it("rejects an over-limit snippet without truncating or changing the draft", () => {
    const ref = createRef<InputBarHandle>();
    render(<InputBar {...props} ref={ref} />);
    const textarea = screen.getByRole("textbox", { name: "Staged input" }) as HTMLTextAreaElement;
    const existing = "x".repeat(MAX_DRAFT_LENGTH - 1);
    fireEvent.input(textarea, { target: { value: existing } });
    textarea.setSelectionRange(existing.length, existing.length);

    let inserted = true;
    act(() => {
      inserted = ref.current?.insertText("too long") ?? true;
    });

    expect(inserted).toBe(false);
    expect(textarea).toHaveValue(existing);
  });

  it("reports failure when card staging cannot persist to browser storage", () => {
    vi.spyOn(Storage.prototype, "setItem").mockImplementation(() => {
      throw new DOMException("Storage is unavailable", "QuotaExceededError");
    });

    expect(stageSessionDraft("test-session", "do not lose this")).toBe("storage-error");
    expect(window.localStorage.getItem("muxdeck-terminal-draft:test-session")).toBeNull();

    render(<InputBar {...props} />);
    const textarea = screen.getByRole("textbox", { name: "Staged input" });
    fireEvent.input(textarea, { target: { value: "still visible" } });
    expect(textarea).toHaveValue("still visible");
    expect(screen.getByText(/could not be saved on this device/i)).toBeVisible();
  });

  it("moves a staged draft to the renamed tmux session key", () => {
    window.localStorage.setItem("muxdeck-terminal-draft:before", "keep this input");

    expect(renameSessionDraft("before", "after")).toBe("migrated");
    expect(window.localStorage.getItem("muxdeck-terminal-draft:before")).toBeNull();
    expect(window.localStorage.getItem("muxdeck-terminal-draft:after"))
      .toBe("keep this input");
  });

  it("swaps a stale destination draft instead of discarding either value", () => {
    window.localStorage.setItem("muxdeck-terminal-draft:before", "active draft");
    window.localStorage.setItem("muxdeck-terminal-draft:after", "stale draft");

    expect(renameSessionDraft("before", "after")).toBe("swapped");
    expect(window.localStorage.getItem("muxdeck-terminal-draft:before"))
      .toBe("stale draft");
    expect(window.localStorage.getItem("muxdeck-terminal-draft:after"))
      .toBe("active draft");
  });

  it("leaves the source draft intact when rename storage is unavailable", () => {
    window.localStorage.setItem("muxdeck-terminal-draft:before", "do not lose this");
    vi.spyOn(Storage.prototype, "setItem").mockImplementation(() => {
      throw new DOMException("Storage is unavailable", "QuotaExceededError");
    });

    expect(renameSessionDraft("before", "after")).toBe("storage-error");
    expect(window.localStorage.getItem("muxdeck-terminal-draft:before"))
      .toBe("do not lose this");
    expect(window.localStorage.getItem("muxdeck-terminal-draft:after")).toBeNull();
  });

  it("hands the exact visible draft across one rename mount when storage fails", () => {
    const beforeRef = createRef<InputBarHandle>();
    const before = render(
      <InputBar {...props} sessionName="handoff-before" ref={beforeRef} />,
    );
    const input = screen.getByRole("textbox", { name: "Staged input" });
    const storageSet = vi.spyOn(Storage.prototype, "setItem").mockImplementation(() => {
      throw new DOMException("Storage is unavailable", "QuotaExceededError");
    });
    fireEvent.input(input, { target: { value: "  exact visible draft\n" } });

    expect(beforeRef.current?.getDraft()).toBe("  exact visible draft\n");
    expect(handoffRenamedSessionDraft(
      "handoff-before",
      "handoff-after",
      "$handoff",
      beforeRef.current?.getDraft() ?? "",
    )).toBe("storage-error");
    before.unmount();

    const afterRef = createRef<InputBarHandle>();
    const after = render(
      <StrictMode>
        <InputBar
          {...props}
          sessionName="handoff-after"
          sessionId="$handoff"
          ref={afterRef}
        />
      </StrictMode>,
    );
    expect(screen.getByRole("textbox", { name: "Staged input" }))
      .toHaveValue("  exact visible draft\n");
    expect(afterRef.current?.getDraft()).toBe("  exact visible draft\n");
    expect(screen.getByText(/could not be saved on this device/i)).toBeVisible();
    after.unmount();
    storageSet.mockRestore();

    render(<InputBar {...props} sessionName="handoff-after" />);
    expect(screen.getByRole("textbox", { name: "Staged input" })).toHaveValue("");
  });

  it("does not let an older rename handoff replace a subsequently staged draft", () => {
    window.localStorage.setItem("muxdeck-terminal-draft:handoff-source", "old handoff");
    expect(handoffRenamedSessionDraft(
      "handoff-source",
      "handoff-destination",
      "$same-session",
    )).toBe("migrated");
    vi.spyOn(window, "confirm").mockReturnValue(true);
    expect(stageSessionDraft("handoff-destination", "newer staged draft")).toBe("staged");

    render(
      <InputBar
        {...props}
        sessionName="handoff-destination"
        sessionId="$same-session"
      />,
    );

    expect(screen.getByRole("textbox", { name: "Staged input" }))
      .toHaveValue("newer staged draft");
  });

  it("does not hand a draft to a different tmux ID that reuses the name", () => {
    const storageSet = vi.spyOn(Storage.prototype, "setItem").mockImplementation(() => {
      throw new DOMException("Storage is unavailable", "QuotaExceededError");
    });
    expect(handoffRenamedSessionDraft(
      "reuse-source",
      "reuse-destination",
      "$original-session",
      "belongs to the original session",
    )).toBe("storage-error");
    storageSet.mockRestore();

    render(
      <InputBar
        {...props}
        sessionName="reuse-destination"
        sessionId="$reused-session"
      />,
    );

    expect(screen.getByRole("textbox", { name: "Staged input" })).toHaveValue("");
  });

  it("opens metadata controls independently of terminal connectivity", () => {
    const onEditSessionTitle = vi.fn();
    const onRenameSession = vi.fn();
    const onOpenMessages = vi.fn();
    const onOpenSnippets = vi.fn();
    render(
      <InputBar
        {...props}
        enabled={false}
        onEditSessionTitle={onEditSessionTitle}
        onRenameSession={onRenameSession}
        onOpenMessages={onOpenMessages}
        onOpenSnippets={onOpenSnippets}
      />,
    );

    const aliasButton = screen.getByRole("button", { name: "Edit title and tags" });
    const renameButton = screen.getByRole("button", { name: "Rename tmux session" });
    expect(aliasButton).toHaveTextContent("Details");
    expect(renameButton).toHaveTextContent("Tmux");
    expect(renameButton).toHaveAttribute("aria-keyshortcuts", "Control+Shift+R");
    expect(renameButton).toHaveAttribute(
      "title",
      expect.stringContaining("Ctrl+Shift+R"),
    );
    expect(renameButton).toHaveAttribute(
      "title",
      expect.stringContaining("Ctrl+B, then $"),
    );
    expect(aliasButton).toBeEnabled();
    expect(renameButton).toBeEnabled();
    expect(screen.getByRole("button", { name: "Insert snippet into staged input" }))
      .toBeEnabled();

    fireEvent.click(aliasButton);
    expect(onEditSessionTitle).toHaveBeenCalledOnce();
    expect(onRenameSession).not.toHaveBeenCalled();

    fireEvent.click(renameButton);
    fireEvent.click(screen.getByRole("button", { name: "Open memoranda" }));
    fireEvent.click(screen.getByRole("button", { name: "Insert snippet into staged input" }));
    fireEvent.click(screen.getByRole("button", { name: "Open snippets" }));

    expect(onRenameSession).toHaveBeenCalledOnce();
    expect(onOpenMessages).toHaveBeenCalledOnce();
    expect(onOpenSnippets).toHaveBeenCalledTimes(2);
  });

  it("opens snippets from the staged-input heading without losing the insertion point", () => {
    const onOpenSnippets = vi.fn();
    render(<InputBar {...props} enabled={false} onOpenSnippets={onOpenSnippets} />);
    const textarea = screen.getByRole("textbox", { name: "Staged input" }) as HTMLTextAreaElement;
    const snippetButton = screen.getByRole("button", {
      name: "Insert snippet into staged input",
    });

    fireEvent.input(textarea, { target: { value: "alpha omega" } });
    textarea.focus();
    textarea.setSelectionRange(6, 11);

    expect(fireEvent.mouseDown(snippetButton)).toBe(false);
    expect(textarea).toHaveFocus();
    expect(textarea.selectionStart).toBe(6);
    expect(textarea.selectionEnd).toBe(11);

    fireEvent.click(snippetButton);

    expect(onOpenSnippets).toHaveBeenCalledOnce();
    expect(textarea.selectionStart).toBe(6);
    expect(textarea.selectionEnd).toBe(11);
  });

  it.each(["desktop", "mobile"])("uploads a selected %s file at the cursor without auto-sending", async (layout) => {
    vi.stubGlobal("matchMedia", vi.fn((query: string) => ({
      matches: layout === "mobile", media: query, onchange: null,
      addEventListener: vi.fn(), removeEventListener: vi.fn(),
      addListener: vi.fn(), removeListener: vi.fn(), dispatchEvent: vi.fn(),
    })));
    let finishUpload: ((value: {
      name: string;
      path: string;
      terminalText: string;
      contentType: "image/png";
      size: number;
    }) => void) | undefined;
    const onUploadAttachment = vi.fn((_file: File, _signal: AbortSignal) => new Promise<{
      name: string;
      path: string;
      terminalText: string;
      contentType: "image/png";
      size: number;
    }>((resolve) => { finishUpload = resolve; }));
    const onSubmit = vi.fn(async () => true);
    const view = render(
      <InputBar {...props} onSubmit={onSubmit} onUploadAttachment={onUploadAttachment} />,
    );
    const textarea = screen.getByRole("textbox", { name: "Staged input" }) as HTMLTextAreaElement;
    const attachmentButton = screen.getByRole("button", { name: "Attach files to staged input" });
    const attachmentInput = view.container.querySelector<HTMLInputElement>('input[type="file"]')!;
    const attachment = new File(["png"], "Screen shot.png", { type: "image/png" });
    fireEvent.input(textarea, { target: { value: "Review this placeholder" } });
    textarea.focus();
    textarea.setSelectionRange(12, 23);

    expect(fireEvent.mouseDown(attachmentButton)).toBe(false);
    expect(textarea).toHaveFocus();
    fireEvent.change(attachmentInput, { target: { files: [attachment] } });

    expect(onUploadAttachment).toHaveBeenCalledOnce();
    expect(onUploadAttachment.mock.calls[0][0]).toBe(attachment);
    expect(onUploadAttachment.mock.calls[0][1]).toBeInstanceOf(AbortSignal);
    expect(screen.getByRole("button", { name: "Send + Enter" })).toBeDisabled();
    expect(screen.getByRole("status")).toHaveTextContent("Uploading Screen shot.png");

    await act(async () => finishUpload?.({
      name: "Screen shot.png",
      path: "/var/lib/muxdeck/uploads/Screen shot.png",
      terminalText: "'/var/lib/muxdeck/uploads/Screen shot.png'",
      contentType: "image/png",
      size: 3,
    }));

    await waitFor(() => expect(textarea).toHaveValue(
      "Review this '/var/lib/muxdeck/uploads/Screen shot.png'",
    ));
    expect(onSubmit).not.toHaveBeenCalled();
    expect(screen.getByRole("region", { name: "Uploaded files" }))
      .toHaveTextContent("Screen shot.png");
    expect(screen.getByRole("status")).toHaveTextContent(
      "File path staged at the cursor. Add instructions, then send.",
    );

    fireEvent.click(screen.getByRole("button", { name: "Send + Enter" }));
    await waitFor(() => expect(onSubmit).toHaveBeenCalledWith(
      "Review this '/var/lib/muxdeck/uploads/Screen shot.png'",
      "enter",
    ));
    expect(screen.queryByRole("region", { name: "Uploaded files" }))
      .not.toBeInTheDocument();
  });

  it("accepts pasted, dropped, and selected files of arbitrary types", async () => {
    const onUploadAttachment = vi.fn(async (file: File) => ({
      name: file.name,
      path: `/uploads/${file.name}`,
      terminalText: `/uploads/${file.name}`,
      contentType: file.type || "application/octet-stream",
      size: file.size,
    }));
    render(<InputBar {...props} onUploadAttachment={onUploadAttachment} />);
    const textarea = screen.getByRole("textbox", { name: "Staged input" });
    const pasted = new File(["one"], "notes.txt", { type: "text/plain" });

    expect(fireEvent.paste(textarea, {
      clipboardData: { files: [pasted] },
    })).toBe(false);
    await waitFor(() => expect(textarea).toHaveValue("/uploads/notes.txt"));

    const composer = document.getElementById("muxdeck-staged-input")!;
    const dropped = new File(['{"ok":true}'], "context.json", { type: "application/json" });
    const dataTransfer = {
      items: [{ kind: "file", type: "application/json" }],
      files: [dropped],
      dropEffect: "none",
    };
    fireEvent.dragEnter(composer, { dataTransfer });
    expect(screen.getByText("Drop to stage file paths")).toBeVisible();
    fireEvent.drop(composer, { dataTransfer });
    await waitFor(() => expect(textarea).toHaveValue(
      "/uploads/notes.txt\n/uploads/context.json",
    ));
    expect(screen.queryByText("Drop to stage file paths")).not.toBeInTheDocument();

    const binary = new File([new Uint8Array([0, 1, 255])], "capture.bin", {
      type: "application/octet-stream",
    });
    fireEvent.change(
      document.querySelector<HTMLInputElement>('input[type="file"]')!,
      { target: { files: [binary] } },
    );
    await waitFor(() => expect(textarea).toHaveValue(
      "/uploads/notes.txt\n/uploads/context.json\n/uploads/capture.bin",
    ));
    expect(onUploadAttachment).toHaveBeenCalledTimes(3);
    expect(screen.getByRole("region", { name: "Uploaded files" }).querySelectorAll("img"))
      .toHaveLength(0);
  });

  it("does not intercept file paste in the mobile console layout", () => {
    vi.stubGlobal("matchMedia", vi.fn(() => ({
      matches: true,
      media: "",
      onchange: null,
      addEventListener: vi.fn(),
      removeEventListener: vi.fn(),
      addListener: vi.fn(),
      removeListener: vi.fn(),
      dispatchEvent: vi.fn(),
    })));
    const onUploadAttachment = vi.fn();
    render(<InputBar {...props} onUploadAttachment={onUploadAttachment} />);
    const attachment = new File(["notes"], "mobile.txt", { type: "text/plain" });

    expect(fireEvent.paste(screen.getByRole("textbox", { name: "Staged input" }), {
      clipboardData: { files: [attachment] },
    })).toBe(true);
    expect(onUploadAttachment).not.toHaveBeenCalled();
  });

  it("disables alias and native rename independently when callbacks are unavailable", () => {
    const onRenameSession = vi.fn();
    const view = render(<InputBar {...props} onRenameSession={onRenameSession} />);

    expect(screen.getByRole("button", { name: "Edit title and tags" })).toBeDisabled();
    expect(screen.getByRole("button", { name: "Rename tmux session" })).toBeEnabled();

    view.rerender(<InputBar {...props} onEditSessionTitle={vi.fn()} />);

    expect(screen.getByRole("button", { name: "Edit title and tags" })).toBeEnabled();
    expect(screen.getByRole("button", { name: "Rename tmux session" })).toBeDisabled();
  });

  it("preserves the current focus when redrawing and disables the action without a handler", () => {
    const view = render(<InputBar {...props} />);
    const textarea = screen.getByRole("textbox", { name: "Staged input" });
    const redraw = screen.getByRole("button", { name: "Redraw terminal display" });
    textarea.focus();

    const mouseDown = new MouseEvent("mousedown", { bubbles: true, cancelable: true });
    expect(redraw.dispatchEvent(mouseDown)).toBe(false);
    expect(textarea).toHaveFocus();

    view.rerender(<InputBar {...props} onRedraw={undefined} />);
    expect(redraw).toBeDisabled();
  });
});
