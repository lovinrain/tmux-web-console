import { act, fireEvent, screen, waitFor, within } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
  copySession,
  createQueuedMessage,
  deleteQueuedMessage,
  getSnippetTree,
  getLiveSession,
  listSessionFiles,
  listWorkspaces,
  listQueuedMessages,
  listSessions,
  subscribeToSessions,
  renameSession,
  previewSessionFile,
  resolveSessionFilePath,
  updateSessionDetails,
  updateSessionEndWhenFinished,
  updateSessionWorkspacePin,
  updateQueuedMessage,
  updateSessionTags,
  updateSessionTitle,
  uploadSessionAttachment,
  listSessionHistory,
  recordSessionView,
} from "../api";
import { renderWithTheme } from "../test-utils";
import { dispatchShortcutAction } from "../shortcutSettings";
import type { TerminalSubmissionTerminator } from "../terminalInput";
import { ThemeProvider, type Theme } from "../theme";
import type { ConnectionState, Pane, Session } from "../types";
import { ConsoleScreen } from "./ConsoleScreen";
import {
  MOBILE_WORKSPACE_OVERVIEW_CONTROL_ID,
} from "./workspaceNavigation/constants";
import type { ApplicationScrollResult, TerminalHistoryAction, TerminalHistoryResult } from "./LiveTerminal";

const liveTerminalHandle = vi.hoisted(() => ({
  send: vi.fn((_data: string) => true),
  paste: vi.fn((_data: string) => true),
  submit: vi.fn(async (_data: string, _terminator: TerminalSubmissionTerminator) => true),
  focus: vi.fn(),
  redraw: vi.fn(() => true),
  navigateHistory: vi.fn((_action: "page-up" | "page-down" | "line-up" | "line-down" | "exit") => true),
  scrollApplication: vi.fn(async (_direction: "up" | "down" | "live", _profile: "claude" | "codex" | "copilot" | "grok" | "wheel", _paneId?: string): Promise<ApplicationScrollResult> => ({ status: "accepted", paneId: "%1" })),
  jumpToLive: vi.fn(),
}));
const liveTerminalState = vi.hoisted(() => ({
  onStateChange: null as null | ((state: ConnectionState) => void),
  onOpenFilePath: null as null | ((path: string) => void),
  onHistoryNavigation: null as null | ((
    action: TerminalHistoryAction, result: TerminalHistoryResult, inHistory?: boolean,
  ) => void),
  onHistoryInput: null as null | ((text: string, continuing: boolean) => boolean),
}));

vi.mock("../api", () => ({
  BASE_PATH: "/mux",
  releaseUtilityTerminal: vi.fn().mockResolvedValue(undefined),
  copySession: vi.fn(),
  getLiveSession: vi.fn((name: string) => listSessions().then((items) => (
    items.find((item) => item.name === name) ?? null
  ))),
  listSessions: vi.fn(),
  subscribeToSessions: vi.fn(),
  listSessionHistory: vi.fn(),
  recordSessionView: vi.fn(),
  restoreSessionHistory: vi.fn(),
  listQueuedMessages: vi.fn(),
  createQueuedMessage: vi.fn(),
  updateQueuedMessage: vi.fn(),
  deleteQueuedMessage: vi.fn(),
  getSnippetTree: vi.fn(),
  listSessionFiles: vi.fn(),
  previewSessionFile: vi.fn(),
  resolveSessionFilePath: vi.fn(),
  searchSessionFiles: vi.fn(),
  sessionFileDownloadUrl: vi.fn(() => "/mux/files/download"),
  sessionFileHtmlUrl: vi.fn(() => "/mux/files/html"),
  sessionFileImageUrl: vi.fn(() => "/mux/files/image"),
  sessionFilePdfUrl: vi.fn(() => "/mux/files/pdf"),
  renameSession: vi.fn(),
  updateSessionDetails: vi.fn(),
  updateSessionEndWhenFinished: vi.fn(),
  updateSessionWorkspacePin: vi.fn(),
  listWorkspaces: vi.fn(),
  updateSessionStar: vi.fn(),
  updateSessionTags: vi.fn(),
  updateSessionTitle: vi.fn(),
  uploadSessionAttachment: vi.fn(),
}));

vi.mock("./LiveTerminal", async () => {
  const { forwardRef, useImperativeHandle } = await import("react");
  return {
    LiveTerminal: forwardRef(function MockLiveTerminal(
      {
        browserCopyMode,
        layoutSuspended,
        layoutRefreshToken,
        theme,
        onStateChange,
        onOpenFilePath,
        onHistoryNavigation,
        onHistoryInput,
      }: {
        browserCopyMode?: boolean;
        layoutSuspended?: boolean;
        layoutRefreshToken?: string;
        theme: Theme;
        onStateChange: (state: ConnectionState) => void;
        onOpenFilePath?: (path: string) => void;
        onHistoryNavigation?: (
          action: TerminalHistoryAction, result: TerminalHistoryResult, inHistory?: boolean,
        ) => void;
        onHistoryInput?: (text: string, continuing: boolean) => boolean;
      },
      ref,
    ) {
      liveTerminalState.onStateChange = onStateChange;
      liveTerminalState.onOpenFilePath = onOpenFilePath ?? null;
      liveTerminalState.onHistoryNavigation = onHistoryNavigation ?? null;
      liveTerminalState.onHistoryInput = onHistoryInput ?? null;
      useImperativeHandle(ref, () => liveTerminalHandle, []);
      return (
        <div
          data-testid="live-terminal"
          data-browser-copy-mode={browserCopyMode ? "true" : "false"}
          data-layout-suspended={layoutSuspended ? "true" : "false"}
          data-layout-refresh-token={layoutRefreshToken}
          data-terminal-theme={theme}
        />
      );
    }),
  };
});

function pane(): Pane {
  return {
    id: "%1",
    index: 0,
    window_index: 0,
    window_name: "main",
    window_active: true,
    active: true,
    command: "bash",
    path: "/work",
    title: "shell",
    width: 100,
    height: 30,
    history_size: 0,
    history_limit: 2000,
    alternate_on: false,
    dead: false,
    activity: 1,
  };
}

function session(customTitle: string | null = null, name = "test"): Session {
  return {
    name,
    id: "$1",
    windows: 1,
    attached: 0,
    created: 1,
    serverStarted: 10,
    serverPid: 100,
    activity: 1,
    activePaneId: "%1",
    agentState: "other",
    agentStateReason: "No agent",
    agentStateChangedAt: 1,
    customTitle,
    tags: [],
    starred: false,
    ignored: false,
    queuedMessageCount: 0,
    panes: [pane()],
  };
}

function deferred<T>(): {
  promise: Promise<T>;
  resolve: (value: T) => void;
} {
  let resolve = (_value: T) => {};
  const promise = new Promise<T>((next) => {
    resolve = next;
  });
  return { promise, resolve };
}

describe("end session when finished", () => {
  it("schedules and cancels beside Callback without adding to the callback list", async () => {
    vi.mocked(listSessions).mockResolvedValue([session()]);
    vi.mocked(updateSessionEndWhenFinished)
      .mockResolvedValueOnce({ endWhenFinished: true })
      .mockResolvedValueOnce({ endWhenFinished: false });
    const onToggleCallbackSession = vi.fn();
    const onSessionUpdate = vi.fn();
    renderWithTheme(<ConsoleScreen sessionName="test" onBack={vi.fn()}
      onToggleCallbackSession={onToggleCallbackSession} onSessionUpdate={onSessionUpdate} />);
    const button = await screen.findByRole("button", { name: "End test when finished" });
    await waitFor(() => expect(button).toBeEnabled());
    expect(screen.getByRole("button", { name: "Add test to callback list" }).nextElementSibling).toBe(button);
    fireEvent.click(button);
    await waitFor(() => expect(button).toHaveAttribute("aria-pressed", "true"));
    expect(button).toHaveTextContent("End scheduled");
    expect(updateSessionEndWhenFinished).toHaveBeenNthCalledWith(1, session(), true);
    expect(onSessionUpdate).toHaveBeenCalledWith({ ...session(), endWhenFinished: true });
    fireEvent.click(button);
    await waitFor(() => expect(button).toHaveAttribute("aria-pressed", "false"));
    expect(updateSessionEndWhenFinished).toHaveBeenNthCalledWith(2, { ...session(), endWhenFinished: true }, false);
    expect(onToggleCallbackSession).not.toHaveBeenCalled();
  });

  it("prevents duplicate requests and reports a failed schedule without activating", async () => {
    vi.mocked(listSessions).mockResolvedValue([session()]);
    const request = deferred<{ endWhenFinished: boolean }>();
    vi.mocked(updateSessionEndWhenFinished).mockReturnValueOnce(request.promise)
      .mockRejectedValueOnce(new Error("Session identity changed"));
    renderWithTheme(<ConsoleScreen sessionName="test" onBack={vi.fn()} onToggleCallbackSession={vi.fn()} />);
    const button = await screen.findByRole("button", { name: "End test when finished" });
    await waitFor(() => expect(button).toBeEnabled());
    fireEvent.click(button);
    fireEvent.click(button);
    expect(button).toBeDisabled();
    expect(updateSessionEndWhenFinished).toHaveBeenCalledOnce();
    await act(async () => request.resolve({ endWhenFinished: false }));
    fireEvent.click(button);
    expect(await screen.findByRole("alert")).toHaveTextContent("End when finished failed: Session identity changed");
    expect(button).toHaveAttribute("aria-pressed", "false");
    expect(button).toBeEnabled();
  });

  it("does not apply an old scheduling response to a replacement session", async () => {
    const source = session();
    const replacement = { ...source, id: "$2", created: 2 };
    const request = deferred<{ endWhenFinished: boolean }>();
    vi.mocked(updateSessionEndWhenFinished).mockReturnValue(request.promise);
    const onSessionUpdate = vi.fn();
    const props = { sessionName: "test", onBack: vi.fn(), onToggleCallbackSession: vi.fn(), onSessionUpdate };
    const view = renderWithTheme(<ConsoleScreen {...props} sessionSnapshot={source} />);
    fireEvent.click(screen.getByRole("button", { name: "End test when finished" }));
    view.rerender(<ThemeProvider><ConsoleScreen {...props} sessionSnapshot={replacement} /></ThemeProvider>);
    await act(async () => request.resolve({ endWhenFinished: true }));
    expect(screen.getByRole("button", { name: "End test when finished" })).toHaveAttribute("aria-pressed", "false");
    expect(onSessionUpdate).not.toHaveBeenCalled();
  });
});

beforeEach(() => {
  vi.resetAllMocks();
  vi.mocked(subscribeToSessions).mockImplementation(() => {
    throw new Error("Streaming unavailable in this test");
  });
  liveTerminalState.onStateChange = null;
  liveTerminalState.onOpenFilePath = null;
  liveTerminalState.onHistoryNavigation = null;
  window.localStorage.clear();
  vi.mocked(getSnippetTree).mockResolvedValue({ revision: 0, tree: [] });
  vi.mocked(listSessionFiles).mockResolvedValue({
    root: "/work",
    path: "",
    absolutePath: "/work",
    terminalText: "/work",
    entries: [],
    truncated: false,
    limit: 1_000,
    rootParent: null,
  });
  vi.mocked(listWorkspaces).mockResolvedValue([]);
  vi.mocked(resolveSessionFilePath).mockImplementation(async (_target, path) => ({
    kind: "directory",
    root: path,
    path: "",
    absolutePath: path,
    entry: null,
  }));
  vi.mocked(recordSessionView).mockResolvedValue(undefined);
  document.title = "Muxdeck";
});

afterEach(() => vi.unstubAllGlobals());

function layoutRect(left: number, width: number): DOMRect {
  return {
    x: left,
    y: 0,
    left,
    top: 0,
    width,
    height: 38,
    right: left + width,
    bottom: 38,
    toJSON: () => ({}),
  } as DOMRect;
}

/**
 * jsdom reports no geometry, so give the header a width and lay its action
 * controls out side by side, with `offscreen` ones parked beyond its right
 * edge. Dispatches the resize the console listens for.
 */
function layOutHeader(container: HTMLElement, offscreen: HTMLElement[]) {
  const header = container.querySelector("header.console-header") as HTMLElement;
  const actions = container.querySelector(".console-actions") as HTMLElement;
  vi.spyOn(header, "getBoundingClientRect").mockReturnValue(layoutRect(0, 1_000));
  vi.spyOn(actions, "getBoundingClientRect").mockReturnValue(layoutRect(0, 1_000));
  const controls = container.querySelectorAll<HTMLElement>(".console-actions :is(button, a, select)");
  const width = 900 / controls.length;
  controls.forEach((control, index) => {
    const parked = offscreen.includes(control);
    vi.spyOn(control, "getBoundingClientRect")
      .mockReturnValue(parked ? layoutRect(1_200, 100) : layoutRect(index * width, width));
  });
  act(() => {
    window.dispatchEvent(new Event("resize"));
  });
}

describe("ConsoleScreen session identity copying", () => {
  it.each([null, "Release review: α & β"])("copies each displayed session identifier (%s)", async (customTitle) => {
    const copy = vi.fn().mockResolvedValue(undefined);
    Object.defineProperty(navigator, "clipboard", { configurable: true, value: { writeText: copy } });
    vi.mocked(listSessions).mockResolvedValue([session(customTitle)]);
    renderWithTheme(<ConsoleScreen sessionName="test" onBack={vi.fn()} />);

    const heading = await screen.findByRole("heading", { name: customTitle || "test" });
    const nameButton = screen.getByRole("button", { name: "Copy session name" });
    const titleButton = screen.queryByRole("button", { name: "Copy session title" });
    if (customTitle) {
      expect(heading.nextElementSibling).toBe(titleButton);
      expect(nameButton.previousElementSibling).toHaveTextContent(/^test$/);
      fireEvent.click(titleButton!);
      await waitFor(() => expect(titleButton).toHaveAttribute("title", "Session title copied"));
    } else {
      expect(heading.nextElementSibling).toBe(nameButton);
      expect(titleButton).not.toBeInTheDocument();
    }
    fireEvent.click(nameButton);
    await waitFor(() => expect(nameButton).toHaveAttribute("title", "Session name copied"));
    expect(copy.mock.calls).toEqual(customTitle ? [[customTitle], ["test"]] : [["test"]]);
    expect(renameSession).not.toHaveBeenCalled();
    expect(updateSessionTitle).not.toHaveBeenCalled();
    expect(liveTerminalHandle.send).not.toHaveBeenCalled();
  });

  it.each([
    { field: "title", failure: "denied" },
    { field: "name", failure: "unavailable" },
  ])("offers the $field for manual copying when clipboard access is $failure", async ({ field, failure }) => {
    const copy = vi.fn().mockRejectedValue(new Error("Denied"));
    Object.defineProperty(navigator, "clipboard", {
      configurable: true, value: failure === "denied" ? { writeText: copy } : undefined,
    });
    const title = "Review: 雪 & α";
    vi.mocked(listSessions).mockResolvedValue([session(title)]);
    renderWithTheme(<ConsoleScreen sessionName="test" onBack={vi.fn()} />);
    await screen.findByRole("heading", { name: title });
    const button = screen.getByRole("button", { name: `Copy session ${field}` });
    fireEvent.click(button);

    const manual = await screen.findByRole("textbox", { name: `Session ${field} to copy` });
    const value = field === "title" ? title : "test";
    expect(manual).toHaveValue(value);
    expect(manual).toHaveAttribute("readonly");
    await waitFor(() => {
      expect(manual).toHaveFocus();
      expect((manual as HTMLInputElement).selectionEnd).toBe(value.length);
    });
    fireEvent.keyDown(manual, { key: "Escape" });
    expect(manual).not.toBeInTheDocument();
    expect(button).toHaveFocus();
    expect(liveTerminalHandle.send).not.toHaveBeenCalled();
  });

  it("ignores a pending copy result after switching to another title", async () => {
    const pending = deferred<void>();
    const copy = vi.fn().mockReturnValueOnce(pending.promise).mockResolvedValue(undefined);
    Object.defineProperty(navigator, "clipboard", { configurable: true, value: { writeText: copy } });
    vi.mocked(listSessions).mockResolvedValue([session("First title"), session("Next title", "next")]);
    const onBack = vi.fn();
    const view = renderWithTheme(<ConsoleScreen sessionName="test" onBack={onBack} />);
    await screen.findByRole("heading", { name: "First title" });
    fireEvent.click(screen.getByRole("button", { name: "Copy session title" }));

    view.rerender(<ThemeProvider><ConsoleScreen sessionName="next" onBack={onBack} /></ThemeProvider>);
    await screen.findByRole("heading", { name: "Next title" });
    await act(async () => pending.resolve(undefined));
    const button = screen.getByRole("button", { name: "Copy session title" });
    expect(button).toHaveAttribute("title", "Copy session title");
    fireEvent.click(button);
    await waitFor(() => expect(copy).toHaveBeenLastCalledWith("Next title"));
    expect(copy).toHaveBeenNthCalledWith(1, "First title");
  });
});

describe("ConsoleScreen session identity", () => {
  it.each(["open", "switch"] as const)(
    "resolves a live session while the full inventory is stale on %s", async (mode) => {
      const previous = session("Previous terminal");
      const live = { ...session("New terminal", "created"), id: "$2" };
      const lookup = deferred<Session | null>();
      let stream!: Parameters<typeof subscribeToSessions>[0];
      vi.mocked(listSessions).mockResolvedValue([previous]);
      vi.mocked(getLiveSession).mockReturnValueOnce(lookup.promise);
      vi.mocked(subscribeToSessions).mockImplementation((options) => {
        stream = options;
        return vi.fn();
      });
      const props = { onBack: vi.fn(), onRecreateSession: vi.fn() };
      const view = renderWithTheme(
        <ConsoleScreen {...props} sessionName={mode === "open" ? "created" : "test"}
          openFreshSession={mode === "open"} />,
      );
      if (mode === "switch") {
        await screen.findByRole("heading", { name: "Previous terminal" });
        view.rerender(<ThemeProvider><ConsoleScreen {...props} sessionName="created" /></ThemeProvider>);
      }

      expect(getLiveSession).toHaveBeenCalledWith("created", expect.any(AbortSignal));
      act(() => stream.onSessions([previous]));
      expect(screen.queryByText("This tmux session no longer exists.")).not.toBeInTheDocument();
      expect(screen.queryByRole("button", { name: "Recreate shell" })).not.toBeInTheDocument();
      await act(async () => lookup.resolve(live));
      expect(screen.getByRole("heading", { name: "New terminal" })).toBeVisible();
      act(() => stream.onSessions([previous]));
      expect(screen.getByRole("heading", { name: "New terminal" })).toBeVisible();
      expect(subscribeToSessions).toHaveBeenCalledOnce();

      act(() => stream.onSessions([previous, { ...live, customTitle: "Inventory terminal" }]));
      expect(screen.getByRole("heading", { name: "Inventory terminal" })).toBeVisible();
      act(() => stream.onSessions([previous]));
      expect(screen.getByText("This tmux session no longer exists.")).toBeVisible();
    },
  );

  it("switches from the cached inventory without reconnecting or blanking workspace controls", async () => {
    const first = session("First session");
    const second = {
      ...session("Second session", "second"),
      id: "$2",
      activePaneId: "%2",
      panes: [{ ...pane(), id: "%2", path: "/second", command: "codex", title: "Codex" }],
    };
    let stream!: Parameters<typeof subscribeToSessions>[0];
    const stop = vi.fn();
    vi.mocked(subscribeToSessions).mockImplementation((options) => {
      stream = options;
      return stop;
    });
    vi.mocked(listSessions).mockResolvedValue([first, second]);
    const onSessionsChange = vi.fn();
    const props = {
      onBack: vi.fn(),
      onSessionsChange,
      onSessionCopied: vi.fn(),
      sessionNavigation: <nav aria-label="Quick sessions">Workspace tabs</nav>,
    };
    const view = renderWithTheme(<ConsoleScreen {...props} sessionName="test" />);
    const heading = await screen.findByRole("heading", { name: "First session" });
    const header = heading.closest("header");
    const navigation = screen.getByRole("navigation", { name: "Quick sessions" });
    const shortcuts = screen.getByRole("group", { name: "Terminal input shortcuts" });
    const copy = screen.getByRole("button", { name: "Copy sibling session" });
    // A redundant refresh would now leave the selected session waiting indefinitely.
    vi.mocked(listSessions).mockReturnValue(new Promise(() => {}));
    const nextOnSessionsChange = vi.fn();
    view.rerender(<ThemeProvider><ConsoleScreen {...props} sessionName="second" onSessionsChange={nextOnSessionsChange} /></ThemeProvider>);

    expect(screen.getByRole("heading", { name: "Second session" }).closest("header")).toBe(header);
    expect(screen.getByRole("button", { name: "Browse files in /second" })).toBeEnabled();
    expect(screen.getByRole("button", { name: "Copy sibling session" })).toBe(copy);
    expect(copy).toBeEnabled();
    expect(screen.getByRole("group", { name: "Terminal input shortcuts" })).toBe(shortcuts);
    expect(screen.getByRole("navigation", { name: "Quick sessions" })).toBe(navigation);
    expect(listSessions).toHaveBeenCalledOnce();
    expect(subscribeToSessions).toHaveBeenCalledOnce();
    expect(stop).not.toHaveBeenCalled();

    act(() => stream.onSessions([first, { ...second, customTitle: "Updated second" }]));
    expect(screen.getByRole("heading", { name: "Updated second" })).toBeVisible();
    expect(nextOnSessionsChange).toHaveBeenCalledOnce();
    expect(onSessionsChange).toHaveBeenCalledOnce();
    act(() => stream.onSessions([first]));
    expect(screen.getByText("This tmux session no longer exists.")).toBeVisible();
    view.rerender(<ThemeProvider><ConsoleScreen {...props} sessionName="test" /></ThemeProvider>);
    expect(screen.getByRole("heading", { name: "First session" })).toBeVisible();
    expect(listSessions).toHaveBeenCalledOnce();
    view.unmount();
    expect(stop).toHaveBeenCalledOnce();
  });

  it("focuses an embedded xterm when its pane receives a focus request", async () => {
    vi.stubGlobal("requestAnimationFrame", (callback: FrameRequestCallback) => {
      callback(0);
      return 1;
    });
    vi.stubGlobal("cancelAnimationFrame", vi.fn());
    renderWithTheme(
      <ConsoleScreen
        sessionName="test"
        embedded
        terminalFocusRequest={1}
        sessionSnapshot={session()}
        onBack={vi.fn()}
      />,
    );

    await screen.findByRole("heading", { name: "test" });
    expect(liveTerminalHandle.focus).toHaveBeenCalledOnce();
  });

  it("uses scoped controls and a supplied snapshot in an embedded pane", async () => {
    const { container } = renderWithTheme(
      <ConsoleScreen
        sessionName="test"
        embedded
        instanceId="layout-left"
        sessionSnapshot={session()}
        keyboardShortcutsEnabled={false}
        onBack={vi.fn()}
        sessionHistoryBack="earlier-session"
        onNavigateSessionHistory={vi.fn()}
      />,
    );

    await screen.findByRole("heading", { name: "test" });
    expect(listSessions).not.toHaveBeenCalled();
    expect(container.querySelector("main")).toBeNull();
    expect(container.querySelector(".embedded-console")).toHaveAttribute(
      "class",
      expect.stringContaining("embedded-console"),
    );
    expect(screen.getByRole("button", { name: "Browser terminal copy mode" }))
      .toHaveAttribute("aria-controls", "muxdeck-pane-layout-left-console");
    expect(screen.queryByRole("group", {
      name: "Sessions and workspaces navigation",
    })).not.toBeInTheDocument();
    expect(screen.queryByRole("group", { name: "Session navigation" })).not.toBeInTheDocument();
    expect(screen.queryByRole("group", { name: "Current workspace" })).not.toBeInTheDocument();
    expect(screen.getByRole("textbox", { name: "Staged input" }))
      .toHaveAttribute("id", "muxdeck-pane-layout-left-staged-textarea");
  });

  it("splits landing-page navigation between this window and a new window", async () => {
    vi.mocked(listSessions).mockResolvedValue([session()]);
    const onBack = vi.fn();
    renderWithTheme(
      <ConsoleScreen
        sessionName="test"
        onBack={onBack}
        dashboardWindowHref="/mux/?q=deploy&workspace=workspace-1&tab=test"
      />,
    );

    await screen.findByRole("heading", { name: "test" });
    const navigation = screen.getByRole("group", {
      name: "Sessions and workspaces navigation",
    });
    fireEvent.click(within(navigation).getByRole("button", {
      name: "Back to sessions",
    }));
    expect(onBack).toHaveBeenCalledOnce();

    const newWindow = within(navigation).getByRole("link", {
      name: "Open sessions and workspaces in new window",
    });
    expect(newWindow).toHaveAttribute(
      "href",
      "/mux/?q=deploy&workspace=workspace-1&tab=test",
    );
    expect(newWindow).toHaveAttribute("target", "_blank");
    expect(newWindow).toHaveAttribute("rel", "noopener noreferrer");
  });

  it("opens the desktop CWD browser and stages its path without sending", async () => {
    renderWithTheme(<ConsoleScreen sessionName="test" sessionSnapshot={session()} onBack={vi.fn()} />);

    const cwd = await screen.findByRole("button", { name: "Browse files in /work" });
    expect(cwd).toHaveAttribute("aria-expanded", "false");
    fireEvent.click(cwd);

    const files = await screen.findByRole("dialog", { name: "Files" });
    expect(cwd).toHaveAttribute("aria-expanded", "true");
    expect(listSessionFiles).toHaveBeenCalledWith(
      { session: "test", sessionId: "$1", paneId: "%1", root: "/work" },
      "",
      expect.any(AbortSignal),
    );
    fireEvent.click(within(files).getByRole("button", {
      name: "Insert server path into staged input",
    }));

    expect(screen.getByRole("textbox", { name: "Staged input" })).toHaveValue("/work");
    expect(liveTerminalHandle.send).not.toHaveBeenCalled();
    expect(liveTerminalHandle.submit).not.toHaveBeenCalled();
  });

  it("foregrounds the retained file browser in normal and focus views", async () => {
    vi.mocked(listSessions).mockResolvedValue([session()]);
    renderWithTheme(<ConsoleScreen sessionName="test" onBack={vi.fn()} />);
    const browse = await screen.findByRole("button", { name: "Browse files in /work" });
    await waitFor(() => expect(browse).toBeEnabled());
    fireEvent.click(browse);
    const panel = await screen.findByRole("dialog", { name: "Files" });
    fireEvent.change(within(panel).getByLabelText("Filter files"), { target: { value: "keep this" } });
    fireEvent.click(within(panel).getByRole("button", { name: "Background" }));
    expect(screen.queryByRole("dialog", { name: "Files" })).not.toBeInTheDocument();
    fireEvent.click(screen.getByRole("button", { name: "Foreground Files" }));
    expect(screen.getByRole("dialog", { name: "Files" })).toBe(panel);
    expect(within(panel).getByLabelText("Filter files")).toHaveValue("keep this");
    expect(resolveSessionFilePath).not.toHaveBeenCalled();
    fireEvent.click(within(panel).getByRole("button", { name: "Background" }));
    fireEvent.keyDown(window, { key: "F", code: "KeyF", ctrlKey: true, shiftKey: true });
    const focus = screen.getByRole("group", { name: "Desktop terminal focus controls" });
    fireEvent.click(within(focus).getByRole("button", { name: "Foreground Files" }));
    expect(screen.getByRole("dialog", { name: "Files" })).toBe(panel);
    expect(within(panel).getByLabelText("Filter files")).toHaveValue("keep this");
  });

  it("opens a modifier-clicked terminal path in the desktop file preview", async () => {
    vi.mocked(listSessions).mockResolvedValue([session()]);
    const fileEntry = {
      name: "result.txt",
      path: "result.txt",
      absolutePath: "/work/artifacts/result.txt",
      terminalText: "/work/artifacts/result.txt",
      kind: "file" as const,
      size: 12,
      modified: 1_700_000_000,
      hidden: false,
      symlink: false,
      accessible: true,
    };
    vi.mocked(resolveSessionFilePath).mockResolvedValue({
      kind: "file",
      root: "/work/artifacts",
      path: "result.txt",
      absolutePath: "/work/artifacts/result.txt",
      entry: fileEntry,
    });
    vi.mocked(previewSessionFile).mockResolvedValue({
      root: "/work/artifacts",
      name: "result.txt",
      path: "result.txt",
      absolutePath: "/work/artifacts/result.txt",
      terminalText: "/work/artifacts/result.txt",
      kind: "text",
      mediaType: "text/plain",
      size: 12,
      modified: 1_700_000_000,
      truncated: false,
      previewBytes: 12,
      content: "terminal link",
    });
    renderWithTheme(<ConsoleScreen sessionName="test" onBack={vi.fn()} />);

    await screen.findByRole("button", { name: "Browse files in /work" });
    expect(liveTerminalState.onOpenFilePath).not.toBeNull();
    act(() => liveTerminalState.onOpenFilePath?.("artifacts/result.txt"));

    const files = await screen.findByRole("dialog", { name: "Files" });
    expect(await within(files).findByText("terminal link")).toBeInTheDocument();
    expect(resolveSessionFilePath).toHaveBeenCalledWith(
      { session: "test", sessionId: "$1", paneId: "%1" },
      "/work/artifacts/result.txt",
      expect.any(AbortSignal),
    );
    expect(liveTerminalHandle.send).not.toHaveBeenCalled();
    expect(liveTerminalHandle.submit).not.toHaveBeenCalled();
  });

  it("places desktop notes immediately before the header action cluster", async () => {
    vi.mocked(listSessions).mockResolvedValue([session()]);
    const view = renderWithTheme(
      <ConsoleScreen
        sessionName="test"
        onBack={vi.fn()}
        headerNotes={<aside data-testid="header-notes">Scoped notes</aside>}
      />,
    );

    await screen.findByRole("heading", { name: "test" });
    const notes = screen.getByTestId("header-notes");
    // The notes and the action cluster share a wrapper so the overflow tray can
    // lift both at once; the wrapper is display: contents, so the header's own
    // layout is unchanged.
    expect(notes.parentElement).toHaveClass("console-tray-tools");
    expect(notes.parentElement?.parentElement).toHaveClass("console-header-tray-group");
    expect(notes.parentElement?.nextElementSibling).toBe(view.container.querySelector(".console-actions"));
  });

  it.each(["scrollback", "time zone"])("offers the %s control in a tray when the header cannot show it", async (hiddenControl) => {
    vi.mocked(listSessions).mockResolvedValue([session()]);
    const view = renderWithTheme(<ConsoleScreen sessionName="test" onBack={vi.fn()} />);

    await screen.findByRole("heading", { name: "test" });
    // Nothing is measurable in jsdom, so the header claims no width and the
    // tray keeps out of the way until a layout says otherwise.
    expect(screen.queryByRole("button", { name: /Show all console controls/ }))
      .not.toBeInTheDocument();

    const scrollback = screen.getByRole("button", { name: "Pane scrollback" });
    const timeZone = screen.getByRole("combobox", { name: "Display time zone" });
    layOutHeader(view.container, [hiddenControl === "scrollback" ? scrollback : timeZone]);

    const toggle = await screen.findByRole("button", {
      name: "Show all console controls, 1 without room in the header",
    });
    expect(toggle).toHaveAttribute("aria-expanded", "false");
    expect(toggle).toHaveTextContent("1");

    // A keyboard activation reports no pointer detail and hands focus over.
    fireEvent.click(toggle, { detail: 0 });

    const tray = screen.getByRole("group", { name: "All console controls" });
    await waitFor(() => expect(screen.getByRole("button", {
      name: "Close control panel",
    })).toHaveFocus());
    expect(view.container.querySelector(".console-shell"))
      .toHaveAttribute("data-console-header-tray", "true");
    expect(toggle).toHaveAttribute("aria-expanded", "true");
    expect(toggle).toHaveAttribute("aria-controls", tray.id);
    // The controls move into the tray; they are not copies with their own state.
    expect(within(tray).getByRole("button", { name: "Pane scrollback" })).toBe(scrollback);
    expect(within(tray).getByRole("combobox", { name: "Display time zone" })).toBe(timeZone);
    expect(within(tray).getByRole("button", { name: /Metadata for/ }))
      .toBeInTheDocument();

    fireEvent.keyDown(window, { key: "Escape" });

    await waitFor(() => expect(screen.queryByRole("group", {
      name: "All console controls",
    })).not.toBeInTheDocument());
    await waitFor(() => expect(toggle).toHaveFocus());
  });

  it("keeps the header tray open while a dialog owns Escape", async () => {
    vi.mocked(listSessions).mockResolvedValue([session()]);
    const view = renderWithTheme(<ConsoleScreen sessionName="test" onBack={vi.fn()} />);

    await screen.findByRole("heading", { name: "test" });
    layOutHeader(view.container, [screen.getByRole("button", { name: "Pane scrollback" })]);
    fireEvent.click(await screen.findByRole("button", {
      name: /Show all console controls/,
    }));
    const tray = screen.getByRole("group", { name: "All console controls" });
    const dialog = document.createElement("div");
    dialog.setAttribute("aria-modal", "true");
    document.body.append(dialog);

    fireEvent.keyDown(window, { key: "Escape" });

    expect(tray).toBeInTheDocument();
    dialog.remove();
  });

  it("stages the current browser theme for Grok without sending terminal input", async () => {
    const grokSession = {
      ...session(),
      agentState: "waiting_human" as const,
      agentStateReason: "Grok is waiting for input",
      panes: [{ ...pane(), command: "grok", title: "grok" }],
    };
    vi.mocked(listSessions).mockResolvedValue([grokSession]);
    renderWithTheme(
      <ConsoleScreen sessionName="test" onBack={vi.fn()} />,
    );

    await screen.findByRole("heading", { name: "test" });
    const stagedInput = screen.getByRole("textbox", { name: "Staged input" });
    const grokThemeButton = screen.getByRole("button", {
      name: "Stage groknight theme command for Grok",
    });
    expect(grokThemeButton).toHaveAccessibleDescription(
      /Sending changes Grok's saved user theme globally/,
    );
    fireEvent.click(grokThemeButton);

    expect(stagedInput).toHaveValue("/theme groknight");
    expect(screen.getByRole("main")).toHaveAttribute("data-mobile-focus", "input");
    expect(liveTerminalHandle.send).not.toHaveBeenCalled();
    expect(liveTerminalHandle.submit).not.toHaveBeenCalled();

    fireEvent.click(screen.getByRole("button", { name: "Light theme" }));
    expect(screen.getByTestId("live-terminal")).toHaveAttribute(
      "data-terminal-theme",
      "light",
    );
    vi.spyOn(window, "confirm").mockReturnValue(true);
    fireEvent.click(screen.getByRole("button", {
      name: "Stage grokday theme command for Grok",
    }));

    expect(stagedInput).toHaveValue("/theme grokday");
    expect(liveTerminalHandle.send).not.toHaveBeenCalled();
    expect(liveTerminalHandle.submit).not.toHaveBeenCalled();
  });

  it("preserves an existing draft when Grok theme staging is declined", async () => {
    const grokSession = {
      ...session(),
      panes: [{ ...pane(), command: "grok", title: "grok" }],
    };
    vi.mocked(listSessions).mockResolvedValue([grokSession]);
    vi.spyOn(window, "confirm").mockReturnValue(false);
    renderWithTheme(
      <ConsoleScreen sessionName="test" onBack={vi.fn()} />,
    );

    await screen.findByRole("heading", { name: "test" });
    const stagedInput = screen.getByRole("textbox", { name: "Staged input" });
    fireEvent.change(stagedInput, { target: { value: "keep this draft" } });
    fireEvent.click(screen.getByRole("button", {
      name: "Stage groknight theme command for Grok",
    }));

    expect(window.confirm).toHaveBeenCalledWith(
      "Replace the staged input that is already here?",
    );
    expect(stagedInput).toHaveValue("keep this draft");
    expect(liveTerminalHandle.send).not.toHaveBeenCalled();
    expect(liveTerminalHandle.submit).not.toHaveBeenCalled();
  });

  it("does not offer Grok theme staging for another foreground process", async () => {
    vi.mocked(listSessions).mockResolvedValue([session()]);
    renderWithTheme(
      <ConsoleScreen sessionName="test" onBack={vi.fn()} />,
    );

    await screen.findByRole("heading", { name: "test" });
    expect(screen.queryByRole("button", {
      name: /theme command for Grok/i,
    })).not.toBeInTheDocument();
  });

  it("follows an in-terminal pane switch before offering Grok theme staging", async () => {
    vi.useFakeTimers();
    try {
      const shellPane = pane();
      const grokPane = {
        ...pane(),
        id: "%2",
        index: 1,
        command: "grok",
        title: "grok",
      };
      const shellSession = {
        ...session(),
        activePaneId: shellPane.id,
        panes: [shellPane, { ...grokPane, active: false }],
      };
      const grokSession = {
        ...shellSession,
        activePaneId: grokPane.id,
        panes: [{ ...shellPane, active: false }, grokPane],
      };
      vi.mocked(listSessions)
        .mockResolvedValueOnce([shellSession])
        .mockResolvedValue([grokSession]);
      renderWithTheme(
        <ConsoleScreen sessionName="test" onBack={vi.fn()} />,
      );

      await act(async () => { await Promise.resolve(); });
      expect(screen.queryByRole("button", {
        name: /theme command for Grok/i,
      })).not.toBeInTheDocument();

      await act(async () => { await vi.advanceTimersByTimeAsync(5000); });

      expect(screen.getByRole("button", {
        name: "Stage groknight theme command for Grok",
      })).toBeVisible();
    } finally {
      vi.useRealTimers();
    }
  });

  it("keeps the workspace identity in the toolbar and browser title through renames and temporary navigation", async () => {
    vi.mocked(listSessions).mockResolvedValue([session("Release review")]);
    const view = renderWithTheme(
      <ConsoleScreen
        sessionName="test"
        workspaceName="Incident room"
        onBack={vi.fn()}
      />,
    );

    await screen.findByRole("heading", { name: "Release review" });
    await waitFor(() => {
      expect(document.title).toBe("Incident room - Release review");
    });
    const workspaceIdentity = screen.getByRole("group", { name: "Current workspace" });
    expect(workspaceIdentity).toHaveTextContent("Incident room");
    expect(workspaceIdentity).toHaveAttribute("title", "Incident room");
    expect(screen.getByRole("group", { name: "Console bars" }).firstElementChild)
      .toBe(workspaceIdentity);

    view.rerender(
      <ThemeProvider>
        <ConsoleScreen
          sessionName="test"
          workspaceName="Release train"
          onBack={vi.fn()}
        />
      </ThemeProvider>,
    );
    await waitFor(() => {
      expect(document.title).toBe("Release train - Release review");
    });
    expect(workspaceIdentity).toHaveTextContent("Release train");
    expect(workspaceIdentity).toHaveAttribute("title", "Release train");

    view.rerender(
      <ThemeProvider>
        <ConsoleScreen sessionName="test" onBack={vi.fn()} />
      </ThemeProvider>,
    );
    await waitFor(() => {
      expect(document.title).toBe("Release review - Muxdeck");
    });
    expect(workspaceIdentity).toHaveTextContent("Temporary workspace");

    view.rerender(
      <ThemeProvider>
        <ConsoleScreen sessionName="test" workspaceId="opening" onBack={vi.fn()} />
      </ThemeProvider>,
    );
    expect(workspaceIdentity).toHaveTextContent("Opening workspace");
  });

  it("offers exclusive mobile purposes without remounting the terminal or losing a draft", async () => {
    const needsInputSession = {
      ...session(),
      agentState: "waiting_human" as const,
      agentStateReason: "Agent is waiting for input",
      memorandumCount: 3,
      queuedMessageCount: 2,
    };
    const openOverview = vi.fn();
    const closeOverview = vi.fn();
    vi.mocked(listSessions).mockResolvedValue([needsInputSession]);
    const view = renderWithTheme(
      <ConsoleScreen
        sessionName="test"
        onBack={vi.fn()}
        sessionNavigation={<nav aria-label="Quick sessions">Workspace tabs</nav>}
        onOpenWorkspaceOverview={openOverview}
        onCloseWorkspaceOverview={closeOverview}
      />,
    );

    await screen.findByRole("heading", { name: "test" });
    const shell = screen.getByRole("main");
    const focus = screen.getByRole("navigation", { name: "Mobile console focus" });
    const overview = within(focus).getByRole("button", { name: "Overview" });
    const terminal = within(focus).getByRole("button", { name: "Terminal" });
    const input = within(focus).getByRole("button", {
      name: "Input, 2 queued memo items",
    });
    const stagedInput = screen.getByRole("textbox", { name: "Staged input" });
    const liveTerminal = screen.getByTestId("live-terminal");

    expect(overview).toHaveAttribute("id", MOBILE_WORKSPACE_OVERVIEW_CONTROL_ID);
    expect(shell).toHaveAttribute("data-mobile-focus", "terminal");
    expect([overview, terminal, input].filter((button) => (
      button.getAttribute("aria-pressed") === "true"
    ))).toEqual([terminal]);
    expect(input).toHaveClass("needs-input");
    expect(input).toHaveClass("has-queued-memos");
    expect(input).toHaveTextContent("Q 2");
    expect(input).toHaveAttribute("title", "This session needs input");

    fireEvent.click(input);
    expect(shell).toHaveAttribute("data-mobile-focus", "input");
    expect(input).toBePressed();
    await waitFor(() => expect(stagedInput).toHaveFocus());
    fireEvent.input(stagedInput, { target: { value: "keep this reply" } });

    fireEvent.click(terminal);
    expect(shell).toHaveAttribute("data-mobile-focus", "terminal");
    expect(stagedInput).not.toHaveFocus();
    expect(liveTerminal).toBe(screen.getByTestId("live-terminal"));

    fireEvent.click(overview);
    expect(openOverview).toHaveBeenCalledOnce();
    view.rerender(
      <ThemeProvider>
        <ConsoleScreen
          sessionName="test"
          onBack={vi.fn()}
          sessionNavigation={<nav aria-label="Quick sessions">Workspace tabs</nav>}
          workspaceOverlayOpen
          onOpenWorkspaceOverview={openOverview}
          onCloseWorkspaceOverview={closeOverview}
        />
      </ThemeProvider>,
    );
    expect(shell).toHaveAttribute("data-mobile-focus", "overview");
    expect(overview).toBePressed();

    fireEvent.click(input);
    expect(closeOverview).toHaveBeenCalledOnce();
    view.rerender(
      <ThemeProvider>
        <ConsoleScreen
          sessionName="test"
          onBack={vi.fn()}
          sessionNavigation={<nav aria-label="Quick sessions">Workspace tabs</nav>}
          onOpenWorkspaceOverview={openOverview}
          onCloseWorkspaceOverview={closeOverview}
        />
      </ThemeProvider>,
    );
    expect(shell).toHaveAttribute("data-mobile-focus", "input");
    expect(screen.getByRole("textbox", { name: "Staged input" }))
      .toHaveValue("keep this reply");
    expect(screen.getByTestId("live-terminal")).toBe(liveTerminal);
  });

  it("returns desktop keyboard focus to the live terminal", async () => {
    vi.mocked(listSessions).mockResolvedValue([session()]);
    renderWithTheme(<ConsoleScreen sessionName="test" onBack={vi.fn()} />);

    await screen.findByRole("heading", { name: "test" });
    const liveButton = screen.getByRole("button", {
      name: "Focus live terminal input",
    });
    expect(liveButton).toBeDisabled();

    act(() => liveTerminalState.onStateChange?.("live"));
    expect(liveButton).toBeEnabled();
    const mouseDown = new MouseEvent("mousedown", { bubbles: true, cancelable: true });
    expect(liveButton.dispatchEvent(mouseDown)).toBe(false);
    fireEvent.click(liveButton);

    expect(liveTerminalHandle.navigateHistory).toHaveBeenCalledWith("exit");
    expect(liveTerminalHandle.jumpToLive).toHaveBeenCalledOnce();
    expect(liveTerminalHandle.focus).toHaveBeenCalledOnce();
  });

  it("redraws the local terminal renderer from the desktop bottom controls", async () => {
    vi.mocked(listSessions).mockResolvedValue([session()]);
    renderWithTheme(<ConsoleScreen sessionName="test" onBack={vi.fn()} />);

    await screen.findByRole("heading", { name: "test" });
    const redraw = screen.getByRole("button", { name: "Redraw terminal display" });
    const stagedInput = screen.getByRole("textbox", { name: "Staged input" });
    expect(redraw).toBeEnabled();
    stagedInput.focus();

    const mouseDown = new MouseEvent("mousedown", { bubbles: true, cancelable: true });
    expect(redraw.dispatchEvent(mouseDown)).toBe(false);
    fireEvent.click(redraw);

    expect(liveTerminalHandle.redraw).toHaveBeenCalledOnce();
    expect(liveTerminalHandle.focus).not.toHaveBeenCalled();
    expect(liveTerminalHandle.send).not.toHaveBeenCalled();
    expect(stagedInput).toHaveFocus();
  });

  it("toggles browser-owned terminal selection without remounting or sending input", async () => {
    vi.mocked(listSessions).mockResolvedValue([
      session(),
      session(null, "next-session"),
    ]);
    const view = renderWithTheme(
      <ConsoleScreen sessionName="test" onBack={vi.fn()} />,
    );

    await screen.findByRole("heading", { name: "test" });
    const shell = screen.getByRole("main");
    const terminal = screen.getByTestId("live-terminal");
    const copyMode = screen.getByRole("button", {
      name: "Browser terminal copy mode",
    });
    expect(copyMode).not.toBePressed();
    expect(copyMode).toHaveTextContent("Copy");
    expect(copyMode).toHaveAttribute("aria-controls", "muxdeck-active-console");
    expect(copyMode).toHaveAttribute("aria-keyshortcuts", "Control+Shift+C");
    expect(shell).toHaveAttribute("data-desktop-copy-mode", "false");
    expect(terminal).toHaveAttribute("data-browser-copy-mode", "false");

    expect(fireEvent.mouseDown(copyMode)).toBe(false);
    fireEvent.click(copyMode);

    expect(copyMode).toBePressed();
    expect(shell).toHaveAttribute("data-desktop-copy-mode", "true");
    expect(terminal).toHaveAttribute("data-browser-copy-mode", "true");
    expect(screen.getByTestId("live-terminal")).toBe(terminal);
    expect(liveTerminalHandle.send).not.toHaveBeenCalled();
    expect(liveTerminalHandle.submit).not.toHaveBeenCalled();

    view.rerender(
      <ThemeProvider>
        <ConsoleScreen sessionName="next-session" onBack={vi.fn()} />
      </ThemeProvider>,
    );

    await screen.findByRole("heading", { name: "next-session" });
    expect(screen.getByRole("button", {
      name: "Browser terminal copy mode",
    })).not.toBePressed();
    expect(screen.getByTestId("live-terminal"))
      .toHaveAttribute("data-browser-copy-mode", "false");
  });

  it("highlights tmux paging for Cursor in desktop and mobile controls", async () => {
    const cursorSession = {
      ...session(),
      panes: [{ ...pane(), command: "cursor-agent", title: "Cursor Agent" }],
    };
    vi.mocked(listSessions).mockResolvedValue([cursorSession]);
    renderWithTheme(<ConsoleScreen sessionName="test" onBack={vi.fn()} />);

    await screen.findByRole("heading", { name: "test" });
    const shell = screen.getByRole("main");
    const desktopControls = screen.getByRole("group", { name: "Terminal input shortcuts" });
    const mobileControls = screen.getByRole("navigation", { name: "Terminal view controls" });

    expect(shell).toHaveAttribute("data-scroll-agent", "cursor");
    expect(shell).toHaveAttribute("data-scroll-mode", "tmux");
    for (const name of ["Tmux Page Up", "Tmux Page Down"]) {
      expect(within(desktopControls).getByRole("button", { name }))
        .toHaveClass("preferred-scroll-key");
      expect(within(mobileControls).getByRole("button", { name }))
        .toHaveClass("preferred-scroll-control");
    }
    for (const name of ["PgUp", "PgDn"]) {
      expect(within(desktopControls).getByRole("button", { name }))
        .not.toHaveClass("preferred-scroll-key");
    }
    for (const name of ["Raw terminal Page Up", "Raw terminal Page Down"]) {
      expect(within(mobileControls).getByRole("button", { name }))
        .not.toHaveClass("preferred-scroll-control");
    }
  });

  // Classification and recommendation matrices have unit coverage; exercise
  // both recommended families here, including a plain shell.
  it.each([
    ["codex", "Codex", "codex", "application"],
    ["bash", "shell", "shells", "tmux"],
  ])("scrolls tmux one line for %s without moving its recommended controls after acknowledgment", async (
    command,
    title,
    kind,
    recommendedMode,
  ) => {
    const currentSession = {
      ...session(),
      panes: [{ ...pane(), command, title }],
    };
    vi.mocked(listSessions).mockResolvedValue([currentSession]);
    renderWithTheme(<ConsoleScreen sessionName="test" onBack={vi.fn()} />);
    await screen.findByRole("heading", { name: "test" });
    const shell = screen.getByRole("main");
    expect(shell).toHaveAttribute("data-scroll-agent", kind);
    const groups = [
      screen.getByRole("group", { name: "Terminal input shortcuts" }),
      screen.getByRole("navigation", { name: "Terminal view controls" }),
    ];
    const controls = groups.flatMap((group) => [
      within(group).getByRole("button", { name: "Tmux Line Up" }),
      within(group).getByRole("button", { name: "Tmux Line Down" }),
    ]);
    for (const group of groups) {
      const pageDown = within(group).getByRole("button", { name: "Tmux Page Down" });
      const lineUp = within(group).getByRole("button", { name: "Tmux Line Up" });
      const lineDown = within(group).getByRole("button", { name: "Tmux Line Down" });
      expect(pageDown.nextElementSibling).toBe(lineUp);
      expect(lineUp.nextElementSibling).toBe(lineDown);
    }
    for (const control of controls) {
      expect(control).toBeDisabled();
      fireEvent.click(control);
    }
    expect(liveTerminalHandle.navigateHistory).not.toHaveBeenCalled();
    act(() => liveTerminalState.onStateChange?.("live"));
    for (const control of controls) {
      expect(control).toBeEnabled();
      expect(control).not.toHaveAttribute("aria-keyshortcuts");
      const preferred = recommendedMode === "tmux";
      if (preferred) expect(control).toHaveAttribute("data-scroll-preferred", "true");
      else expect(control).not.toHaveAttribute("data-scroll-preferred");
      expect(fireEvent.mouseDown(control)).toBe(false);
      fireEvent.click(control);
      act(() => liveTerminalState.onHistoryNavigation?.(
        control.getAttribute("aria-label") === "Tmux Line Up" ? "line-up" : "line-down",
        "accepted",
      ));
      expect(shell).toHaveAttribute("data-scroll-mode", recommendedMode);
    }
    expect(liveTerminalHandle.navigateHistory.mock.calls).toEqual([
      ["line-up"], ["line-down"], ["line-up"], ["line-down"],
    ]);
    expect(liveTerminalHandle.send).not.toHaveBeenCalled();
    expect(window.localStorage.getItem("muxdeck-agent-scroll-preferences")).toBeNull();
    expect(shell).toHaveAttribute("data-scroll-mode", recommendedMode);

    const mobileLive = within(groups[1]).getByRole("button", { name: "Return to live terminal" });
    expect(mobileLive).toHaveAttribute("title", expect.stringContaining("Leave tmux copy mode"));
    fireEvent.click(mobileLive);
    act(() => liveTerminalState.onHistoryNavigation?.("exit", "accepted"));
    expect(liveTerminalHandle.navigateHistory).toHaveBeenLastCalledWith("exit");
    expect(liveTerminalHandle.send).not.toHaveBeenCalled();
    expect(liveTerminalHandle.jumpToLive).toHaveBeenCalledOnce();
  });

  // Cover Codex, a tmux-recommended agent, and an unrecognized application.
  // The separate native-scroll scenarios below exercise each tuned profile.
  it.each([
    ["codex", "codex", "application", "codex"],
    ["cursor-agent", "cursor", "tmux", "wheel"],
    ["custom-agent", "other", "tmux", "wheel"],
  ] as const)("enables all eight controls for %s and keeps recommendations fixed while either family is used", async (command, kind, recommended, profile) => {
    const storageKey = "muxdeck-agent-scroll-preferences";
    const legacyValue = JSON.stringify({ [kind]: recommended === "tmux" ? "application" : "tmux" });
    window.localStorage.setItem(storageKey, legacyValue);
    const getItem = vi.spyOn(Storage.prototype, "getItem").mockClear();
    const setItem = vi.spyOn(Storage.prototype, "setItem").mockClear();
    const agentSession = { ...session(), panes: [{ ...pane(), command, title: command }] };
    renderWithTheme(<ConsoleScreen sessionName="test" sessionSnapshot={agentSession} onBack={vi.fn()} />);
    act(() => liveTerminalState.onStateChange?.("live"));
    const shell = screen.getByRole("main");
    const groups = [
      screen.getByRole("group", { name: "Terminal input shortcuts" }),
      screen.getByRole("navigation", { name: "Terminal view controls" }),
    ];
    const expectRecommendation = () => {
      expect(shell).toHaveAttribute("data-scroll-agent", kind);
      expect(shell).toHaveAttribute("data-scroll-mode", recommended);
      for (const [index, group] of groups.entries()) {
        const scrollingButtons = within(group).getAllByRole("button", {
          name: /^(Tmux (Page|Line) (Up|Down)|PgUp|PgDn|Raw terminal Page (Up|Down)|Application Scroll (Up|Down))$/,
        });
        expect(scrollingButtons).toHaveLength(8);
        for (const button of scrollingButtons) {
          expect(button).toBeVisible();
          expect(button).toBeEnabled();
        }
        for (const [direction, key] of [["Up", "U"], ["Down", "D"]] as const) {
          const tmuxPage = within(group).getByRole("button", { name: `Tmux Page ${direction}` });
          const rawPage = within(group).getByRole("button", {
            name: index === 0 ? (direction === "Up" ? "PgUp" : "PgDn") : `Raw terminal Page ${direction}`,
          });
          const preferredPage = recommended === "tmux" ? tmuxPage : rawPage;
          const otherPage = recommended === "tmux" ? rawPage : tmuxPage;
          expect(preferredPage).toHaveAttribute("data-scroll-preferred", "true");
          expect(preferredPage).toHaveAttribute("aria-keyshortcuts", `Control+Shift+${key}`);
          expect(otherPage).not.toHaveAttribute("data-scroll-preferred");
          expect(otherPage).not.toHaveAttribute("aria-keyshortcuts");
          const appLine = within(group).getByRole("button", { name: `Application Scroll ${direction}` });
          const tmuxLine = within(group).getByRole("button", { name: `Tmux Line ${direction}` });
          expect(tmuxLine).toBeEnabled();
          if (recommended === "application") {
            expect(appLine).toBeEnabled();
            expect(appLine).toHaveAttribute("data-scroll-preferred", "true");
            expect(tmuxLine).not.toHaveAttribute("data-scroll-preferred");
          } else {
            expect(appLine).toBeEnabled();
            expect(appLine).not.toHaveAttribute("data-scroll-preferred");
            expect(tmuxLine).toHaveAttribute("data-scroll-preferred", "true");
          }
        }
      }
    };
    expectRecommendation();
    act(() => window.dispatchEvent(new StorageEvent("storage", {
      key: storageKey,
      storageArea: window.localStorage,
      newValue: legacyValue,
    })));
    expectRecommendation();
    for (const group of groups) {
      for (const direction of ["Up", "Down"]) {
        await act(async () => {
          fireEvent.click(within(group).getByRole("button", { name: `Application Scroll ${direction}` }));
        });
        expectRecommendation();
      }
    }
    expect(liveTerminalHandle.scrollApplication.mock.calls).toEqual([
      ["up", profile], ["down", profile], ["up", profile], ["down", profile],
    ]);
    expect(liveTerminalHandle.send).not.toHaveBeenCalled();
    expect(liveTerminalHandle.navigateHistory).not.toHaveBeenCalled();
    for (const [index, group] of groups.entries()) {
      for (const name of ["Tmux Page Up", "Tmux Page Down", index === 0 ? "PgUp" : "Raw terminal Page Up", index === 0 ? "PgDn" : "Raw terminal Page Down"]) {
        fireEvent.click(within(group).getByRole("button", { name }));
        expectRecommendation();
      }
    }
    expect(getItem).not.toHaveBeenCalledWith(storageKey);
    expect(setItem.mock.calls.some(([key]) => key === storageKey)).toBe(false);
    getItem.mockRestore();
    setItem.mockRestore();
    liveTerminalHandle.send.mockClear();
    liveTerminalHandle.navigateHistory.mockClear();
    for (const key of ["U", "D"]) {
      fireEvent.keyDown(window, { code: `Key${key}`, key, ctrlKey: true, shiftKey: true });
    }
    if (recommended === "application") {
      expect(liveTerminalHandle.send.mock.calls).toEqual([["\x1b[5~"], ["\x1b[6~"]]);
      expect(liveTerminalHandle.navigateHistory).not.toHaveBeenCalled();
    } else {
      expect(liveTerminalHandle.navigateHistory.mock.calls).toEqual([["page-up"], ["page-down"]]);
      expect(liveTerminalHandle.send).not.toHaveBeenCalled();
    }
    // Raw pages do not prove tmux copy mode was exited.
    fireEvent.click(screen.getByRole("button", { name: "Return to live terminal" }));
    expect(liveTerminalHandle.navigateHistory).toHaveBeenLastCalledWith("exit");
  });

  it("sends Live to the application after tmux history was left at the bottom", () => {
    const agentSession = { ...session(), panes: [{ ...pane(), command: "claude", title: "Claude Code" }] };
    renderWithTheme(<ConsoleScreen sessionName="test" sessionSnapshot={agentSession} onBack={vi.fn()} />);
    act(() => liveTerminalState.onStateChange?.("live"));
    const toolbar = within(screen.getByRole("group", { name: "Terminal input shortcuts" }));
    fireEvent.click(toolbar.getByRole("button", { name: "Tmux Page Up" }));
    act(() => liveTerminalState.onHistoryNavigation?.("page-up", "accepted", true));
    const live = screen.getByRole("button", { name: "Return to live terminal" });
    expect(live).toHaveAttribute("title", expect.stringContaining("Leave tmux copy mode"));

    fireEvent.click(toolbar.getByRole("button", { name: "Tmux Page Down" }));
    act(() => liveTerminalState.onHistoryNavigation?.("page-down", "accepted", false));
    fireEvent.click(live);

    expect(liveTerminalHandle.navigateHistory.mock.calls).toEqual([["page-up"], ["page-down"]]);
    expect(liveTerminalHandle.send.mock.calls).toEqual([["\x1b[1;5F"]]);
  });

  it("stages text typed into tmux history without resizing the terminal", () => {
    const onBarVisibilityChange = vi.fn();
    const bars = { sessionTabs: true, stagedInput: true, shortcuts: true };
    const snapshot = session();
    const screenWith = (barVisibility: typeof bars) => <ConsoleScreen sessionName="test"
      sessionSnapshot={snapshot} onBack={vi.fn()} barVisibility={barVisibility}
      onBarVisibilityChange={onBarVisibilityChange} />;
    const view = renderWithTheme(screenWith(bars));
    act(() => liveTerminalState.onStateChange?.("live"));
    // The focus has to move at once, or the next letter is added out of order.
    const type = (text: string, continuing: boolean, target: () => HTMLElement | null) => act(() => {
      expect(liveTerminalState.onHistoryInput?.(text, continuing)).toBe(true);
      expect(target()).toHaveFocus();
    });
    const floating = () => screen.queryByRole("textbox", { name: "Floating staged input" });

    type("fix", false, () => screen.getByRole("textbox", { name: "Staged input" }));
    expect(screen.getByRole("textbox", { name: "Staged input" })).toHaveValue("fix");
    expect(floating()).not.toBeInTheDocument();

    // Showing the hidden composer would shrink the terminal under the reader.
    view.rerender(<ThemeProvider>{screenWith({ ...bars, stagedInput: false })}</ThemeProvider>);
    type(" the", true, floating);
    expect(floating()).toHaveValue("fix the");
    fireEvent.click(screen.getByRole("button", { name: "Close floating staged input" }));

    view.rerender(<ThemeProvider>{screenWith(bars)}</ThemeProvider>);
    fireEvent.click(screen.getByRole("button", { name: "Enter desktop terminal focus" }));
    type(" tests", true, floating);
    expect(floating()).toHaveValue("fix the tests");
    expect(screen.getByRole("main")).toHaveAttribute("data-desktop-focus", "true");
    expect(onBarVisibilityChange).not.toHaveBeenCalled();
  });

  it("opens the phone's Input view for text typed into tmux history", () => {
    vi.stubGlobal("matchMedia", vi.fn((query: string) => ({
      matches: query.startsWith("(max-width: 640px)"),
      addEventListener: vi.fn(), removeEventListener: vi.fn(),
    })));
    renderWithTheme(<ConsoleScreen sessionName="test" sessionSnapshot={session()} onBack={vi.fn()} />);
    act(() => liveTerminalState.onStateChange?.("live"));
    act(() => {
      expect(liveTerminalState.onHistoryInput?.("fix it", false)).toBe(true);
      expect(screen.getByRole("textbox", { name: "Staged input" })).toHaveFocus();
    });
    expect(screen.getByRole("textbox", { name: "Staged input" })).toHaveValue("fix it");
    expect(screen.getByRole("main")).toHaveAttribute("data-mobile-focus", "input");
  });

  it("updates recommendations when the foreground agent or selected session changes", () => {
    const first = { ...session(), panes: [{ ...pane(), command: "claude", title: "Claude Code" }] };
    const view = renderWithTheme(<ConsoleScreen sessionName="test" sessionSnapshot={first} onBack={vi.fn()} />);
    act(() => liveTerminalState.onStateChange?.("live"));
    fireEvent.click(screen.getAllByRole("button", { name: "Tmux Page Up" })[0]);
    const replacements = [
      { snapshot: { ...first, panes: [{ ...pane(), command: "codex", title: "Codex" }] }, kind: "codex", mode: "application" },
      { snapshot: { ...first, name: "next", id: "$2", panes: [{ ...pane(), command: "copilot", title: "Copilot" }] }, kind: "copilot", mode: "application" },
      { snapshot: first, kind: "claude", mode: "application" },
    ];
    for (const { snapshot, kind, mode } of replacements) {
      view.rerender(<ThemeProvider><ConsoleScreen sessionName={snapshot.name} sessionSnapshot={snapshot} onBack={vi.fn()} /></ThemeProvider>);
      act(() => liveTerminalState.onStateChange?.("live"));
      expect(screen.getByRole("main")).toHaveAttribute("data-scroll-agent", kind);
      expect(screen.getByRole("main")).toHaveAttribute("data-scroll-mode", mode);
      for (const button of screen.getAllByRole("button", { name: "Tmux Page Up" })) {
        if (mode === "tmux") expect(button).toHaveAttribute("data-scroll-preferred", "true");
        else expect(button).not.toHaveAttribute("data-scroll-preferred");
      }
    }
    // Returning to the first pane preserves its real tmux Live target.
    fireEvent.click(screen.getByRole("button", { name: "Return to live terminal" }));
    expect(liveTerminalHandle.navigateHistory).toHaveBeenLastCalledWith("exit");
  });

  it("uses raw paging and the application Live action by default for Codex", () => {
    const agentSession = { ...session(), panes: [{ ...pane(), command: "codex", title: "Codex" }] };
    renderWithTheme(<ConsoleScreen sessionName="test" sessionSnapshot={agentSession} onBack={vi.fn()} />);
    act(() => liveTerminalState.onStateChange?.("live"));
    fireEvent.click(screen.getByRole("button", { name: "PgUp" }));
    expect(screen.getByRole("main")).toHaveAttribute("data-scroll-mode", "application");
    fireEvent.click(screen.getByRole("button", { name: "Return to live terminal" }));
    expect(liveTerminalHandle.send.mock.calls).toEqual([["\x1b[5~"], ["\x1b[1;5F"]]);
    expect(liveTerminalHandle.navigateHistory).not.toHaveBeenCalled();
  });

  it("keeps the application Live action when a line-scroll send fails", async () => {
    const claudeSession = {
      ...session(),
      panes: [{ ...pane(), command: "claude", title: "Claude Code" }],
    };
    vi.mocked(listSessions).mockResolvedValue([claudeSession]);
    renderWithTheme(<ConsoleScreen sessionName="test" onBack={vi.fn()} />);
    await screen.findByRole("heading", { name: "test" });
    act(() => liveTerminalState.onStateChange?.("live"));
    liveTerminalHandle.navigateHistory.mockReturnValueOnce(false);
    const controls = screen.getByRole("group", { name: "Terminal input shortcuts" });
    fireEvent.click(within(controls).getByRole("button", { name: "Tmux Line Up" }));
    fireEvent.click(within(controls).getByRole("button", { name: "Focus live terminal input" }));
    expect(liveTerminalHandle.navigateHistory.mock.calls).toEqual([["line-up"]]);
    expect(liveTerminalHandle.send).toHaveBeenCalledWith("\x1b[1;5F");
  });

  it.each(["line-up", "line-down"] as const)("keeps application Live after a rejected %s", async (action) => {
    const claudeSession = {
      ...session(),
      panes: [{ ...pane(), command: "claude", title: "Claude Code" }],
    };
    renderWithTheme(<ConsoleScreen sessionName="test" sessionSnapshot={claudeSession} onBack={vi.fn()} />);
    act(() => liveTerminalState.onStateChange?.("live"));
    fireEvent.click(screen.getAllByRole("button", {
      name: action === "line-up" ? "Tmux Line Up" : "Tmux Line Down",
    })[0]);
    act(() => liveTerminalState.onHistoryNavigation?.(action, "rejected"));
    fireEvent.click(screen.getByRole("button", { name: "Return to live terminal" }));
    expect(liveTerminalHandle.navigateHistory.mock.calls).toEqual([[action]]);
    expect(liveTerminalHandle.send.mock.calls).toEqual([["\x1b[1;5F"]]);
  });

  it.each(["line-up", "line-down"] as const)("waits for each held %s acknowledgment and stops on rejection", async (action) => {
    vi.useFakeTimers();
    try {
      renderWithTheme(<ConsoleScreen sessionName="test" sessionSnapshot={session()} onBack={vi.fn()} />);
      act(() => liveTerminalState.onStateChange?.("live"));
      const controls = screen.getByRole("group", { name: "Terminal input shortcuts" });
      const button = within(controls).getByRole("button", {
        name: action === "line-up" ? "Tmux Line Up" : "Tmux Line Down",
      });
      fireEvent(button, Object.assign(new MouseEvent("pointerdown", { bubbles: true, button: 0 }), {
        pointerId: 1, isPrimary: true,
      }));
      await act(() => vi.advanceTimersByTimeAsync(1000));
      expect(liveTerminalHandle.navigateHistory.mock.calls).toEqual([[action]]);
      await act(async () => liveTerminalState.onHistoryNavigation?.(action, "accepted"));
      await act(async () => vi.advanceTimersToNextFrame());
      expect(liveTerminalHandle.navigateHistory.mock.calls).toEqual([[action], [action]]);
      await act(async () => liveTerminalState.onHistoryNavigation?.(action, "rejected"));
      await act(() => vi.advanceTimersByTimeAsync(1000));
      expect(liveTerminalHandle.navigateHistory).toHaveBeenCalledTimes(2);
      fireEvent(window, Object.assign(new Event("pointerup"), { pointerId: 1 }));
    } finally { vi.useRealTimers(); }
  });

  it("cancels a pending line-up before Live and recovers from a copy-mode exit rejection", async () => {
    const claudeSession = {
      ...session(),
      panes: [{ ...pane(), command: "claude", title: "Claude Code" }],
    };
    renderWithTheme(<ConsoleScreen sessionName="test" sessionSnapshot={claudeSession} onBack={vi.fn()} />);
    act(() => liveTerminalState.onStateChange?.("live"));
    fireEvent.click(screen.getAllByRole("button", { name: "Tmux Line Up" })[0]);
    fireEvent.click(screen.getByRole("button", { name: "Return to live terminal" }));
    expect(liveTerminalHandle.navigateHistory.mock.calls).toEqual([["line-up"], ["exit"]]);
    expect(liveTerminalHandle.send).not.toHaveBeenCalled();
    act(() => liveTerminalState.onHistoryNavigation?.("line-up", "accepted"));
    act(() => liveTerminalState.onHistoryNavigation?.("exit", "rejected"));
    expect(liveTerminalHandle.send.mock.calls).toEqual([["\x1b[1;5F"]]);
    fireEvent.click(screen.getByRole("button", { name: "Return to live terminal" }));
    expect(liveTerminalHandle.navigateHistory).toHaveBeenCalledTimes(2);
    expect(liveTerminalHandle.send).toHaveBeenCalledTimes(2);
  });

  it.each(["PgUp", "PgDn", "Tmux Line Down"])("keeps a pending tmux line Live target after a later %s click", (name) => {
    const agentSession = { ...session(), panes: [{ ...pane(), command: "claude", title: "Claude Code" }] };
    renderWithTheme(<ConsoleScreen sessionName="test" sessionSnapshot={agentSession} onBack={vi.fn()} />);
    act(() => liveTerminalState.onStateChange?.("live"));
    const desktop = within(screen.getByRole("group", { name: "Terminal input shortcuts" }));
    fireEvent.click(desktop.getByRole("button", { name: "Tmux Line Up" }));
    fireEvent.click(desktop.getByRole("button", { name }));
    act(() => liveTerminalState.onHistoryNavigation?.("line-up", "accepted"));
    expect(screen.getByRole("main")).toHaveAttribute("data-scroll-mode", "application");
    fireEvent.click(screen.getByRole("button", { name: "Return to live terminal" }));
    expect(liveTerminalHandle.navigateHistory).toHaveBeenLastCalledWith("exit");
  });

  it("does not send an application fallback after disconnect or an exit reply for an old session", () => {
    const firstSession = {
      ...session(),
      panes: [{ ...pane(), command: "claude", title: "Claude Code" }],
    };
    const view = renderWithTheme(
      <ConsoleScreen sessionName="test" sessionSnapshot={firstSession} onBack={vi.fn()} />,
    );
    act(() => liveTerminalState.onStateChange?.("live"));
    fireEvent.click(screen.getAllByRole("button", { name: "Tmux Line Up" })[0]);
    act(() => liveTerminalState.onHistoryNavigation?.("line-up", "accepted"));
    fireEvent.click(screen.getByRole("button", { name: "Return to live terminal" }));
    const previousNavigation = liveTerminalState.onHistoryNavigation;
    act(() => previousNavigation?.("exit", "disconnected"));
    expect(liveTerminalHandle.send).not.toHaveBeenCalled();
    view.rerender(
      <ThemeProvider>
        <ConsoleScreen sessionName="next" sessionSnapshot={{ ...firstSession, name: "next", id: "$2" }} onBack={vi.fn()} />
      </ThemeProvider>,
    );
    act(() => liveTerminalState.onStateChange?.("live"));
    act(() => previousNavigation?.("exit", "rejected"));
    expect(liveTerminalHandle.send).not.toHaveBeenCalled();
  });

  it("keeps line-scroll return targets separate across agent and session switches", async () => {
    const firstSession = {
      ...session(),
      panes: [{ ...pane(), command: "claude", title: "Claude Code" }],
    };
    const nextSession = {
      ...session(null, "next"),
      id: "$2",
      activePaneId: "%2",
      panes: [{ ...pane(), id: "%2", command: "copilot", title: "Copilot" }],
    };
    vi.mocked(listSessions).mockResolvedValue([firstSession, nextSession]);
    const view = renderWithTheme(
      <ConsoleScreen sessionName="test" sessionSnapshot={firstSession} onBack={vi.fn()} />,
    );
    act(() => liveTerminalState.onStateChange?.("live"));
    fireEvent.click(screen.getAllByRole("button", { name: "Tmux Line Up" })[0]);
    act(() => liveTerminalState.onHistoryNavigation?.("line-up", "accepted"));
    view.rerender(
      <ThemeProvider>
        <ConsoleScreen sessionName="next" sessionSnapshot={nextSession} onBack={vi.fn()} />
      </ThemeProvider>,
    );
    act(() => liveTerminalState.onStateChange?.("live"));
    fireEvent.click(screen.getByRole("button", { name: "Return to live terminal" }));
    expect(liveTerminalHandle.navigateHistory.mock.calls).toEqual([["line-up"]]);
    expect(liveTerminalHandle.send).toHaveBeenCalledWith("\x1b[1;5F");

    fireEvent.click(screen.getAllByRole("button", { name: "Tmux Line Up" })[0]);
    act(() => liveTerminalState.onHistoryNavigation?.("line-up", "accepted"));
    view.rerender(
      <ThemeProvider>
        <ConsoleScreen sessionName="test" sessionSnapshot={firstSession} onBack={vi.fn()} />
      </ThemeProvider>,
    );
    act(() => liveTerminalState.onStateChange?.("live"));
    fireEvent.click(screen.getByRole("button", { name: "Return to live terminal" }));
    expect(liveTerminalHandle.navigateHistory.mock.calls).toEqual([
      ["line-up"], ["line-up"], ["exit"],
    ]);
    expect(liveTerminalHandle.send).toHaveBeenCalledOnce();
  });

  it.each(["claude", "codex", "copilot", "grok"] as const)(
    "continues %s application paging without changing its recommendation or old saved preferences",
    async (kind) => {
      window.localStorage.setItem("muxdeck-agent-scroll-preferences", JSON.stringify({ [kind]: "tmux" }));
      const agentSession = { ...session(), panes: [{ ...pane(), command: kind, title: kind, alternate_on: true }] };
      renderWithTheme(<ConsoleScreen sessionName="test" sessionSnapshot={agentSession} onBack={vi.fn()} />);
      for (const control of screen.getAllByRole("button", { name: "Application Scroll Up" })) {
        expect(control).toBeDisabled();
        fireEvent.click(control);
      }
      expect(liveTerminalHandle.scrollApplication).not.toHaveBeenCalled();
      act(() => liveTerminalState.onStateChange?.("live"));
      const groups = [
        screen.getByRole("group", { name: "Terminal input shortcuts" }),
        screen.getByRole("navigation", { name: "Terminal view controls" }),
      ];
      const mobile = within(groups[1]);
      fireEvent.click(mobile.getByRole("button", { name: "Tmux Line Up" }));
      act(() => liveTerminalState.onHistoryNavigation?.("line-up", "accepted"));
      expect(screen.getByRole("button", { name: "Return to live terminal" })).toHaveAttribute("title", expect.stringContaining("Leave tmux"));
      const request = deferred<ApplicationScrollResult>();
      liveTerminalHandle.scrollApplication.mockReturnValueOnce(request.promise);
      fireEvent.click(mobile.getByRole("button", { name: "Application Scroll Up" }));
      for (const group of groups) {
        expect(within(group).getByRole("button", { name: "Application Scroll Up" })).toBeDisabled();
        expect(within(group).getByRole("button", { name: "Application Scroll Down" })).toBeDisabled();
      }
      expect(screen.getByRole("main")).toHaveAttribute("data-scroll-mode", "application");
      await act(async () => request.resolve({ status: "accepted", paneId: "%1" }));
      expect(liveTerminalHandle.scrollApplication).toHaveBeenCalledWith("up", kind);
      expect(screen.getByRole("main")).toHaveAttribute("data-scroll-mode", "application");
      for (const group of groups) {
        const native = within(group).getByRole("button", { name: "Application Scroll Up" });
        expect(native).toHaveAttribute("data-scroll-preferred", "true");
        expect(native).not.toHaveAttribute("aria-keyshortcuts");
        expect(within(group).getByRole("button", { name: "Tmux Line Up" })).not.toHaveAttribute("data-scroll-preferred");
      }
      expect(mobile.getByRole("button", { name: "Raw terminal Page Down" }).nextElementSibling)
        .toBe(mobile.getByRole("button", { name: "Application Scroll Up" }));
      fireEvent.click(mobile.getByRole("button", { name: "Raw terminal Page Up" }));
      await act(async () => fireEvent.click(within(groups[0]).getByRole("button", { name: "Application Scroll Down" })));
      expect(liveTerminalHandle.send).toHaveBeenCalledWith("\x1b[5~");
      expect(liveTerminalHandle.scrollApplication).toHaveBeenLastCalledWith("down", kind);
      await act(async () => fireEvent.click(screen.getByRole("button", { name: "Return to live terminal" })));
      if (kind === "grok") {
        expect(liveTerminalHandle.scrollApplication).toHaveBeenLastCalledWith("live", "grok", "%1");
        expect(liveTerminalHandle.send.mock.calls).toEqual([["\x1b[5~"]]);
      } else expect(liveTerminalHandle.send).toHaveBeenLastCalledWith("\x1b[1;5F");
      expect(JSON.parse(window.localStorage.getItem("muxdeck-agent-scroll-preferences") || "{}")).toEqual({ [kind]: "tmux" });
    },
  );

  it("reports rejected native scrolling without changing the recommendation or saved preferences", async () => {
    window.localStorage.setItem("muxdeck-agent-scroll-preferences", JSON.stringify({ claude: "tmux" }));
    const agentSession = { ...session(), panes: [{ ...pane(), command: "claude", title: "Claude Code" }] };
    renderWithTheme(<ConsoleScreen sessionName="test" sessionSnapshot={agentSession} onBack={vi.fn()} />);
    act(() => liveTerminalState.onStateChange?.("live"));
    fireEvent.click(screen.getAllByRole("button", { name: "Tmux Line Up" })[0]);
    act(() => liveTerminalState.onHistoryNavigation?.("line-up", "accepted"));
    liveTerminalHandle.scrollApplication.mockResolvedValueOnce({ status: "rejected", message: "The application has not enabled mouse reporting." });
    await act(async () => fireEvent.click(screen.getAllByRole("button", { name: "Application Scroll Up" })[0]));
    expect(screen.getByText("The application has not enabled mouse reporting.")).toHaveAttribute("role", "status");
    expect(screen.getByRole("main")).toHaveAttribute("data-scroll-mode", "application");
    expect(JSON.parse(window.localStorage.getItem("muxdeck-agent-scroll-preferences") || "{}")).toEqual({ claude: "tmux" });
    expect(screen.getAllByRole("button", { name: "Application Scroll Up" })[0]).toBeEnabled();
    fireEvent.click(screen.getByRole("button", { name: "Return to live terminal" }));
    expect(liveTerminalHandle.navigateHistory).toHaveBeenLastCalledWith("exit");
    expect(liveTerminalHandle.send).not.toHaveBeenCalled();
  });

  it("does not let a native acknowledgment clear a later tmux paging Live target", async () => {
    const agentSession = { ...session(), panes: [{ ...pane(), command: "claude", title: "Claude Code" }] };
    renderWithTheme(<ConsoleScreen sessionName="test" sessionSnapshot={agentSession} onBack={vi.fn()} />);
    act(() => liveTerminalState.onStateChange?.("live"));
    const request = deferred<ApplicationScrollResult>();
    liveTerminalHandle.scrollApplication.mockReturnValueOnce(request.promise);
    fireEvent.click(screen.getAllByRole("button", { name: "Application Scroll Up" })[0]);
    fireEvent.click(screen.getAllByRole("button", { name: "Tmux Page Up" })[0]);
    await act(async () => request.resolve({ status: "accepted", paneId: "%1" }));
    expect(screen.getByRole("main")).toHaveAttribute("data-scroll-mode", "application");
    expect(screen.getByRole("button", { name: "Return to live terminal" })).toHaveAttribute("title", expect.stringContaining("Leave tmux"));
    fireEvent.click(screen.getByRole("button", { name: "Return to live terminal" }));
    expect(liveTerminalHandle.navigateHistory).toHaveBeenLastCalledWith("exit");
  });

  it("does not let a tmux line acknowledgment override a later native choice", async () => {
    const agentSession = { ...session(), panes: [{ ...pane(), command: "claude", title: "Claude Code" }] };
    renderWithTheme(<ConsoleScreen sessionName="test" sessionSnapshot={agentSession} onBack={vi.fn()} />);
    act(() => liveTerminalState.onStateChange?.("live"));
    fireEvent.click(screen.getAllByRole("button", { name: "Tmux Line Up" })[0]);
    const previousNavigation = liveTerminalState.onHistoryNavigation;
    await act(async () => fireEvent.click(screen.getAllByRole("button", { name: "Application Scroll Up" })[0]));
    act(() => previousNavigation?.("line-up", "accepted"));
    expect(screen.getByRole("main")).toHaveAttribute("data-scroll-mode", "application");
    fireEvent.click(screen.getByRole("button", { name: "Return to live terminal" }));
    expect(liveTerminalHandle.send).toHaveBeenLastCalledWith("\x1b[1;5F");
  });

  it("ignores native acknowledgments after switching sessions", async () => {
    const agentSession = { ...session(), panes: [{ ...pane(), command: "claude", title: "Claude Code" }] };
    const view = renderWithTheme(<ConsoleScreen sessionName="test" sessionSnapshot={agentSession} onBack={vi.fn()} />);
    act(() => liveTerminalState.onStateChange?.("live"));
    const request = deferred<ApplicationScrollResult>();
    liveTerminalHandle.scrollApplication.mockReturnValueOnce(request.promise);
    fireEvent.click(screen.getAllByRole("button", { name: "Application Scroll Up" })[0]);
    view.rerender(<ThemeProvider><ConsoleScreen sessionName="next" sessionSnapshot={{ ...agentSession, name: "next", id: "$2" }} onBack={vi.fn()} /></ThemeProvider>);
    act(() => liveTerminalState.onStateChange?.("live"));
    view.rerender(<ThemeProvider><ConsoleScreen sessionName="test" sessionSnapshot={agentSession} onBack={vi.fn()} /></ThemeProvider>);
    act(() => liveTerminalState.onStateChange?.("live"));
    await act(async () => request.resolve({ status: "accepted", paneId: "%1" }));
    expect(window.localStorage.getItem("muxdeck-agent-scroll-preferences")).toBeNull();
    expect(screen.getAllByRole("button", { name: "Application Scroll Up" })[0]).toBeEnabled();
  });

  it("explains Codex's small steps and ignores old tmux preferences", () => {
    window.localStorage.setItem("muxdeck-agent-scroll-preferences", JSON.stringify({ codex: "tmux" }));
    const agentSession = { ...session(), panes: [{ ...pane(), command: "codex", title: "Codex" }] };
    renderWithTheme(<ConsoleScreen sessionName="test" sessionSnapshot={agentSession} onBack={vi.fn()} />);
    for (const direction of ["Up", "Down"]) {
      const nativeControls = screen.getAllByRole("button", { name: `Application Scroll ${direction}` });
      expect(nativeControls).toHaveLength(2);
      for (const button of nativeControls) {
        expect(button).toBeVisible();
        expect(button).toBeDisabled();
        expect(button).toHaveAttribute("data-scroll-preferred", "true");
        expect(button).toHaveAttribute("title", expect.stringContaining("one wheel step"));
      }
    }
    for (const button of screen.getAllByRole("button", { name: "Tmux Line Up" })) {
      expect(button).not.toHaveAttribute("data-scroll-preferred");
      expect(button).not.toHaveAttribute("aria-keyshortcuts");
    }
    const scrollingButtons = screen.getAllByRole("button", {
      name: /^(Tmux (Page|Line) (Up|Down)|PgUp|PgDn|Raw terminal Page (Up|Down)|Application Scroll (Up|Down))$/,
    });
    expect(scrollingButtons).toHaveLength(16);
    for (const state of ["live", "reconnecting", "live"] as const) {
      act(() => liveTerminalState.onStateChange?.(state));
      for (const button of scrollingButtons) {
        if (state === "live") expect(button).toBeEnabled();
        else expect(button).toBeDisabled();
      }
    }
  });

  it("only leaves tmux history for inline Grok, even if copy mode is already closed", () => {
    const grok = { ...session(), panes: [{ ...pane(), command: "grok", alternate_on: false }] };
    renderWithTheme(<ConsoleScreen sessionName="test" sessionSnapshot={grok} onBack={vi.fn()} />);
    act(() => liveTerminalState.onStateChange?.("live"));
    fireEvent.click(screen.getByRole("button", { name: "Return to live terminal" }));
    expect(liveTerminalHandle.navigateHistory).toHaveBeenCalledWith("exit");
    act(() => liveTerminalState.onHistoryNavigation?.("exit", "rejected"));
    expect(liveTerminalHandle.scrollApplication).not.toHaveBeenCalled();
    expect(liveTerminalHandle.send).not.toHaveBeenCalled();
  });

  it("requests Grok Live even from tmux history and reports a changed pane without sending keys", async () => {
    const grok = { ...session(), panes: [{ ...pane(), command: "grok", alternate_on: true }] };
    renderWithTheme(<ConsoleScreen sessionName="test" sessionSnapshot={grok} onBack={vi.fn()} />);
    act(() => liveTerminalState.onStateChange?.("live"));
    fireEvent.click(screen.getAllByRole("button", { name: "Tmux Page Up" })[0]);
    liveTerminalHandle.scrollApplication.mockResolvedValueOnce({ status: "rejected", message: "Grok pane changed" });
    await act(async () => fireEvent.click(screen.getByRole("button", { name: "Focus live terminal input" })));
    expect(liveTerminalHandle.scrollApplication).toHaveBeenCalledWith("live", "grok", "%1");
    expect(liveTerminalHandle.send).not.toHaveBeenCalled();
    expect(screen.getByText("Grok pane changed")).toHaveAttribute("role", "status");
    expect(liveTerminalHandle.jumpToLive).toHaveBeenCalledOnce();
    expect(liveTerminalHandle.focus).toHaveBeenCalledOnce();
  });

  it("returns Claude's application scroll view to live with Ctrl+End", async () => {
    const claudeSession = {
      ...session(),
      panes: [{ ...pane(), command: "claude", title: "Claude Code", alternate_on: true }],
    };
    vi.mocked(listSessions).mockResolvedValue([claudeSession]);
    renderWithTheme(<ConsoleScreen sessionName="test" onBack={vi.fn()} />);

    await screen.findByRole("heading", { name: "test" });
    act(() => liveTerminalState.onStateChange?.("live"));
    const terminalControls = screen.getByRole("navigation", {
      name: "Terminal view controls",
    });
    const returnToLive = within(terminalControls).getByRole("button", {
      name: "Return to live terminal",
    });

    fireEvent.click(returnToLive);

    expect(liveTerminalHandle.send).toHaveBeenCalledWith("\x1b[1;5F");
    expect(liveTerminalHandle.navigateHistory).not.toHaveBeenCalledWith("exit");
    expect(liveTerminalHandle.jumpToLive).toHaveBeenCalledOnce();
    expect(liveTerminalHandle.focus).toHaveBeenCalledOnce();
  });

  it.each([true, false])("returns OpenCode to live with alternate screen %s", (alternateOn) => {
    const openCodeSession = {
      ...session(),
      panes: [{ ...pane(), command: "opencode", title: "OpenCode", alternate_on: alternateOn }],
    };
    renderWithTheme(<ConsoleScreen sessionName="test" sessionSnapshot={openCodeSession} onBack={vi.fn()} />);
    act(() => liveTerminalState.onStateChange?.("live"));

    fireEvent.click(screen.getByRole("button", { name: "Focus live terminal input" }));
    act(() => liveTerminalState.onHistoryNavigation?.("exit", "rejected"));

    expect(liveTerminalHandle.navigateHistory.mock.calls).toEqual([["exit"]]);
    expect(liveTerminalHandle.send.mock.calls).toEqual(alternateOn ? [["\x1b[F"]] : []);
    expect(liveTerminalHandle.jumpToLive).toHaveBeenCalledOnce();
    expect(liveTerminalHandle.focus).toHaveBeenCalledOnce();
  });

  it("keeps Claude page controls recommended after alternate clicks and preserves desktop terminal shortcuts", async () => {
    const claudeSession = {
      ...session(),
      panes: [{ ...pane(), command: "claude", title: "Claude Code" }],
    };
    const onSessionTerminated = vi.fn(async () => {});
    vi.mocked(listSessions).mockResolvedValue([claudeSession]);
    renderWithTheme(
      <ConsoleScreen
        sessionName="test"
        onBack={vi.fn()}
        sessionNavigation={<nav aria-label="Quick sessions">Workspace tabs</nav>}
        onSessionTerminated={onSessionTerminated}
      />,
    );

    await screen.findByRole("heading", { name: "test" });
    act(() => liveTerminalState.onStateChange?.("live"));
    const shell = screen.getByRole("main");
    const bottomControls = screen.getByRole("group", { name: "Terminal input shortcuts" });
    const mobileControls = screen.getByRole("navigation", { name: "Terminal view controls" });
    const rawPageUp = within(bottomControls).getByRole("button", { name: "PgUp" });
    const rawPageDown = within(bottomControls).getByRole("button", { name: "PgDn" });
    const tmuxPageUp = within(bottomControls).getByRole("button", { name: "Tmux Page Up" });
    const mobileRawPageUp = within(mobileControls).getByRole("button", {
      name: "Raw terminal Page Up",
    });
    const mobileTmuxPageUp = within(mobileControls).getByRole("button", {
      name: "Tmux Page Up",
    });

    expect(shell).toHaveAttribute("data-scroll-agent", "claude");
    expect(shell).toHaveAttribute("data-scroll-mode", "application");
    expect(rawPageUp).toHaveClass("preferred-scroll-key");
    expect(rawPageUp).toHaveAttribute("aria-keyshortcuts", "Control+Shift+U");
    expect(rawPageDown).toHaveAttribute("aria-keyshortcuts", "Control+Shift+D");
    expect(mobileRawPageUp).toHaveClass("preferred-scroll-control");
    expect(mobileRawPageUp).toHaveAttribute("aria-keyshortcuts", "Control+Shift+U");
    expect(tmuxPageUp).not.toHaveClass("preferred-scroll-key");
    expect(mobileTmuxPageUp).not.toHaveClass("preferred-scroll-control");

    expect(fireEvent.keyDown(window, {
      code: "KeyU",
      key: "U",
      ctrlKey: true,
      shiftKey: true,
    })).toBe(false);
    expect(fireEvent.keyDown(window, {
      code: "KeyD",
      key: "D",
      ctrlKey: true,
      shiftKey: true,
    })).toBe(false);
    expect(liveTerminalHandle.send.mock.calls).toEqual([
      ["\x1b[5~"],
      ["\x1b[6~"],
    ]);

    fireEvent.click(tmuxPageUp);
    expect(shell).toHaveAttribute("data-scroll-mode", "application");
    expect(tmuxPageUp).not.toHaveClass("preferred-scroll-key");
    expect(tmuxPageUp).not.toHaveAttribute("aria-keyshortcuts");
    expect(mobileTmuxPageUp).not.toHaveClass("preferred-scroll-control");
    expect(rawPageUp).toHaveClass("preferred-scroll-key");
    expect(window.localStorage.getItem("muxdeck-agent-scroll-preferences")).toBeNull();

    fireEvent.keyDown(window, {
      code: "KeyU",
      key: "U",
      ctrlKey: true,
      shiftKey: true,
    });
    fireEvent.keyDown(window, {
      code: "KeyD",
      key: "D",
      ctrlKey: true,
      shiftKey: true,
    });
    expect(liveTerminalHandle.navigateHistory.mock.calls).toEqual([["page-up"]]);
    expect(liveTerminalHandle.send.mock.calls).toEqual([
      ["\x1b[5~"], ["\x1b[6~"], ["\x1b[5~"], ["\x1b[6~"],
    ]);

    expect(fireEvent.keyDown(window, {
      code: "KeyC",
      key: "C",
      ctrlKey: true,
      shiftKey: true,
    })).toBe(false);
    expect(shell).toHaveAttribute("data-desktop-copy-mode", "true");
    expect(fireEvent.keyDown(window, {
      code: "KeyC",
      key: "C",
      ctrlKey: true,
      shiftKey: true,
      altKey: true,
    })).toBe(true);
    expect(shell).toHaveAttribute("data-desktop-copy-mode", "true");

    expect(fireEvent.keyDown(window, {
      code: "KeyL",
      key: "L",
      ctrlKey: true,
      shiftKey: true,
    })).toBe(false);
    expect(liveTerminalHandle.navigateHistory).toHaveBeenLastCalledWith("exit");
    expect(liveTerminalHandle.jumpToLive).toHaveBeenCalledOnce();
    expect(liveTerminalHandle.focus).toHaveBeenCalledOnce();

    expect(fireEvent.keyDown(window, {
      code: "KeyE",
      key: "E",
      ctrlKey: true,
      shiftKey: true,
    })).toBe(false);
    expect(screen.getByRole("alertdialog", { name: "Terminate tmux session?" }))
      .toBeVisible();
    expect(onSessionTerminated).not.toHaveBeenCalled();
    expect(fireEvent.keyDown(window, {
      code: "KeyC",
      key: "C",
      ctrlKey: true,
      shiftKey: true,
    })).toBe(true);
    expect(shell).toHaveAttribute("data-desktop-copy-mode", "true");
  });

  it("recovers End and Rename when the browser consumes keydown or reports the typed key", async () => {
    const consumeEndShortcut = (event: KeyboardEvent) => {
      if (event.code === "KeyE") event.preventDefault();
    };
    window.addEventListener("keydown", consumeEndShortcut, true);
    // Exercise keyboard recovery with the native identity already loaded.
    // Inventory loading is covered separately and must not race this listener.
    renderWithTheme(
      <ConsoleScreen
        sessionName="test"
        sessionSnapshot={session()}
        onBack={vi.fn()}
        onSessionRenamed={vi.fn()}
        onSessionTerminated={vi.fn(async () => {})}
      />,
    );

    await screen.findByRole("button", { name: "Browse files in /work" });

    fireEvent.keyDown(window, {
      code: "KeyE",
      key: "E",
      ctrlKey: true,
      shiftKey: true,
    });
    window.removeEventListener("keydown", consumeEndShortcut, true);
    expect(screen.getByRole("alertdialog", { name: "Terminate tmux session?" }))
      .toBeVisible();
    fireEvent.keyUp(window, {
      code: "KeyE",
      key: "E",
      ctrlKey: true,
      shiftKey: true,
    });
    fireEvent.click(screen.getByRole("button", { name: "Cancel" }));

    fireEvent.keyDown(window, {
      code: "Unidentified",
      key: "r",
      ctrlKey: true,
      shiftKey: true,
      isComposing: true,
      keyCode: 229,
    });
    expect(screen.getByRole("dialog", { name: "Rename tmux session" })).toBeVisible();
    fireEvent.keyUp(window, {
      code: "Unidentified",
      key: "r",
      ctrlKey: true,
      shiftKey: true,
    });
    fireEvent.keyDown(window, { key: "Escape" });

    fireEvent.keyUp(window, {
      code: "KeyE",
      key: "E",
      ctrlKey: true,
      shiftKey: true,
    });
    expect(screen.getByRole("alertdialog", { name: "Terminate tmux session?" }))
      .toBeVisible();
  });

  it("fills the desktop viewport without remounting the terminal or losing its draft", async () => {
    const onOpenTabSearch = vi.fn();
    const onNavigateSessionHistory = vi.fn();
    vi.mocked(listSessions).mockResolvedValue([
      session(),
      session(null, "next-session"),
    ]);
    const view = renderWithTheme(
      <ConsoleScreen
        sessionName="test"
        onBack={vi.fn()}
        sessionNavigation={<nav aria-label="Quick sessions">Workspace tabs</nav>}
        onOpenTabSearch={onOpenTabSearch}
        sessionHistoryBack="earlier-session"
        onNavigateSessionHistory={onNavigateSessionHistory}
        headerNotes={<div>Sticky note shortcuts</div>}
      />,
    );

    await screen.findByRole("heading", { name: "test" });
    const shell = screen.getByRole("main");
    const terminal = screen.getByTestId("live-terminal");
    const draft = screen.getByRole("textbox", { name: "Staged input" });
    const consoleBars = screen.getByRole("group", { name: "Console bars" });
    const terminalShortcuts = screen.getByRole("group", {
      name: "Terminal input shortcuts",
    });
    const enterFocus = within(consoleBars).getByRole("button", {
      name: "Enter desktop terminal focus",
    });
    const copyMode = within(consoleBars).getByRole("button", {
      name: "Browser terminal copy mode",
    });
    expect(within(terminalShortcuts).queryByRole("button", {
      name: "Enter desktop terminal focus",
    })).not.toBeInTheDocument();
    expect(enterFocus).toHaveTextContent("Focus");
    expect(enterFocus).toHaveAttribute("aria-controls", "muxdeck-active-console");
    expect(enterFocus).toHaveAttribute("aria-keyshortcuts", "Control+Shift+F");
    expect(enterFocus).not.toBePressed();
    fireEvent.input(draft, { target: { value: "keep this desktop draft" } });

    expect(shell).toHaveAttribute("data-desktop-focus", "false");
    fireEvent.click(copyMode);
    expect(copyMode).toBePressed();
    expect(terminal).toHaveAttribute("data-browser-copy-mode", "true");
    expect(terminal).toHaveAttribute(
      "data-layout-refresh-token",
      "terminal:standard:desktop-standard:desktop-tabs-horizontal:desktop-tab-rail-288",
    );
    expect(fireEvent.mouseDown(enterFocus)).toBe(false);
    fireEvent.click(enterFocus);

    expect(shell).toHaveAttribute("data-desktop-focus", "true");
    expect(copyMode).not.toBePressed();
    expect(terminal).toHaveAttribute("data-browser-copy-mode", "false");
    expect(screen.getByTestId("live-terminal")).toBe(terminal);
    expect(draft).toHaveValue("keep this desktop draft");
    expect(terminal).toHaveAttribute(
      "data-layout-refresh-token",
      "terminal:standard:desktop-focus:desktop-tabs-horizontal:desktop-tab-rail-288",
    );
    const exitFocus = screen.getByRole("button", {
      name: "Exit desktop terminal focus",
    });
    const focusControls = screen.getByRole("group", {
      name: "Desktop terminal focus controls",
    });
    const focusRedraw = within(focusControls).getByRole("button", {
      name: "Redraw terminal display",
    });
    const focusShortcuts = within(focusControls).getByRole("button", {
      name: "Show all buttons",
    });
    const focusInput = within(focusControls).getByRole("button", {
      name: "Show floating staged input",
    });
    const focusNotes = within(focusControls).getByRole("button", {
      name: "Show sticky note shortcuts",
    });
    expect(focusNotes).toHaveTextContent("Notes");
    expect(focusNotes).toHaveAttribute("aria-controls", "muxdeck-active-console-focus-notes");
    expect(focusNotes).toHaveAttribute("aria-expanded", "false");
    expect(fireEvent.mouseDown(focusNotes)).toBe(false);
    fireEvent.click(focusNotes);
    expect(focusNotes).toHaveAttribute("aria-expanded", "true");
    expect(document.getElementById("muxdeck-active-console-focus-notes")).toBeInTheDocument();
    const focusSessions = within(focusControls).getByRole("button", {
      name: "Switch workspace session",
    });
    expect(focusSessions).toHaveTextContent("Sessions");
    expect(focusSessions).toHaveAttribute("aria-haspopup", "dialog");
    expect(focusSessions).toHaveAttribute("aria-expanded", "false");
    expect(focusSessions).toHaveAttribute("aria-keyshortcuts", "Control+Shift+;");
    expect(fireEvent.mouseDown(focusSessions)).toBe(false);
    fireEvent.click(focusSessions);
    expect(onOpenTabSearch).toHaveBeenCalledExactlyOnceWith({ floating: true });
    const sessionBack = within(focusControls).getByRole("button", { name: "Back to previous session" });
    const sessionForward = within(focusControls).getByRole("button", { name: "Forward to next session" });
    expect(sessionBack).toHaveAttribute("title", "Back to earlier-session");
    expect(fireEvent.mouseDown(sessionBack)).toBe(false);
    fireEvent.click(sessionBack);
    expect(onNavigateSessionHistory).toHaveBeenCalledExactlyOnceWith("back");
    await waitFor(() => expect(liveTerminalHandle.focus).toHaveBeenCalledTimes(2));
    expect(sessionForward).toBeDisabled();
    fireEvent.click(sessionForward);
    expect(onNavigateSessionHistory).toHaveBeenCalledOnce();
    expect(shell).toHaveAttribute("data-desktop-focus", "true");
    expect(liveTerminalHandle.send).not.toHaveBeenCalled();
    expect(focusRedraw).toHaveTextContent("Redraw");
    expect(focusInput).toHaveTextContent("Float input");
    expect(focusInput).toHaveAttribute("aria-keyshortcuts", "Control+Shift+Y");
    expect(focusShortcuts).toHaveTextContent("Show all buttons");
    expect(focusShortcuts).toHaveAttribute(
      "aria-controls",
      "muxdeck-active-console-floating-buttons",
    );
    expect(focusShortcuts).toHaveAttribute("aria-expanded", "false");
    expect(shell).toHaveAttribute("data-desktop-focus-shortcuts", "false");
    expect(fireEvent.mouseDown(focusRedraw)).toBe(false);
    fireEvent.click(focusRedraw);
    expect(liveTerminalHandle.redraw).toHaveBeenCalledOnce();
    expect(shell).toHaveAttribute("data-desktop-focus", "true");
    expect(fireEvent.keyDown(window, {
      code: "KeyY",
      key: "Y",
      ctrlKey: true,
      shiftKey: true,
    })).toBe(false);
    const floatingDraft = await screen.findByRole("textbox", {
      name: "Floating staged input",
    });
    await waitFor(() => expect(floatingDraft).toHaveFocus());
    expect(floatingDraft).toHaveValue("keep this desktop draft");
    fireEvent.change(floatingDraft, { target: { value: "edited over terminal scrollback" } });
    expect(draft).toHaveValue("edited over terminal scrollback");
    fireEvent.input(draft, { target: { value: "mirrored back from full input" } });
    expect(floatingDraft).toHaveValue("mirrored back from full input");
    expect(focusInput).toHaveAccessibleName("Hide floating staged input");
    fireEvent.click(focusInput);
    expect(screen.queryByRole("dialog", { name: "Floating staged input" }))
      .not.toBeInTheDocument();
    fireEvent.click(focusInput);
    expect(screen.getByRole("textbox", { name: "Floating staged input" }))
      .toHaveValue("mirrored back from full input");
    fireEvent.click(focusInput);
    expect(fireEvent.mouseDown(focusShortcuts)).toBe(false);
    fireEvent.click(focusShortcuts);
    expect(focusShortcuts).toHaveAttribute("aria-expanded", "true");
    expect(focusShortcuts).toHaveTextContent("Hide all buttons");
    expect(shell).toHaveAttribute("data-desktop-focus-shortcuts", "true");
    expect(within(terminalShortcuts).getByRole("button", {
      name: "Raw terminal keyboard",
    })).toBeInTheDocument();
    expect(within(terminalShortcuts).getByRole("button", {
      name: "Edit title and tags",
    })).toBeInTheDocument();
    expect(within(terminalShortcuts).getByRole("button", {
      name: "Open snippets",
    })).toBeInTheDocument();
    expect(within(terminalShortcuts).getByRole("button", {
      name: "Paste to draft",
    })).toBeInTheDocument();
    fireEvent.click(focusShortcuts);
    expect(focusShortcuts).toHaveAttribute("aria-expanded", "false");
    expect(shell).toHaveAttribute("data-desktop-focus-shortcuts", "false");
    expect(exitFocus).toHaveTextContent("Exit");
    expect(exitFocus).toBePressed();
    fireEvent.keyDown(document, { key: "Escape" });
    expect(shell).toHaveAttribute("data-desktop-focus", "true");
    fireEvent.click(exitFocus);

    expect(shell).toHaveAttribute("data-desktop-focus", "false");
    expect(screen.queryByRole("group", {
      name: "Desktop terminal focus controls",
    })).not.toBeInTheDocument();
    expect(screen.getByTestId("live-terminal")).toBe(terminal);
    expect(draft).toHaveValue("mirrored back from full input");
    expect(terminal).toHaveAttribute(
      "data-layout-refresh-token",
      "terminal:standard:desktop-standard:desktop-tabs-horizontal:desktop-tab-rail-288",
    );
    await waitFor(() => expect(liveTerminalHandle.focus).toHaveBeenCalledTimes(4));

    expect(fireEvent.keyDown(window, {
      code: "KeyF",
      key: "F",
      ctrlKey: true,
      shiftKey: true,
    })).toBe(false);
    expect(shell).toHaveAttribute("data-desktop-focus", "true");
    expect(screen.getByRole("button", {
      name: "Exit desktop terminal focus",
    })).toHaveAttribute("aria-keyshortcuts", "Control+Shift+F");
    expect(screen.getByRole("button", { name: "Show sticky note shortcuts" }))
      .toHaveAttribute("aria-expanded", "false");
    expect(fireEvent.keyDown(window, {
      code: "KeyF",
      key: "f",
      ctrlKey: true,
    })).toBe(true);
    expect(shell).toHaveAttribute("data-desktop-focus", "true");
    expect(fireEvent.keyDown(window, {
      altKey: true,
      code: "KeyF",
      key: "F",
      ctrlKey: true,
      shiftKey: true,
    })).toBe(true);
    expect(shell).toHaveAttribute("data-desktop-focus", "true");
    expect(fireEvent.keyDown(window, {
      code: "KeyF",
      key: "F",
      ctrlKey: true,
      shiftKey: true,
    })).toBe(false);
    expect(shell).toHaveAttribute("data-desktop-focus", "false");
    await waitFor(() => expect(liveTerminalHandle.focus).toHaveBeenCalledTimes(6));

    fireEvent.click(enterFocus);
    expect(shell).toHaveAttribute("data-desktop-focus", "true");
    fireEvent.click(screen.getByRole("button", { name: "Show all buttons" }));
    expect(shell).toHaveAttribute("data-desktop-focus-shortcuts", "true");
    view.rerender(
      <ThemeProvider>
        <ConsoleScreen
          sessionName="next-session"
          onBack={vi.fn()}
          sessionNavigation={<nav aria-label="Quick sessions">Workspace tabs</nav>}
        />
      </ThemeProvider>,
    );
    await screen.findByRole("heading", { name: "next-session" });
    expect(shell).toHaveAttribute("data-desktop-focus", "true");
    expect(shell).toHaveAttribute("data-desktop-focus-shortcuts", "false");
  });

  it("offers every shortcut in focus even when the normal bottom strip is hidden", async () => {
    vi.mocked(listSessions).mockResolvedValue([session()]);
    renderWithTheme(
      <ConsoleScreen
        sessionName="test"
        onBack={vi.fn()}
        barVisibility={{
          sessionTabs: false,
          stagedInput: true,
          shortcuts: false,
        }}
      />,
    );

    await screen.findByRole("heading", { name: "test" });
    const shortcutStrip = document.getElementById("muxdeck-terminal-shortcuts");
    expect(shortcutStrip).not.toBeNull();
    expect(shortcutStrip).toHaveAttribute("hidden");

    fireEvent.click(screen.getByRole("button", {
      name: "Enter desktop terminal focus",
    }));
    fireEvent.click(screen.getByRole("button", { name: "Show all buttons" }));

    expect(shortcutStrip).not.toHaveAttribute("hidden");
    expect(screen.getByRole("group", {
      name: "Terminal input shortcuts",
    })).toBe(shortcutStrip);

    fireEvent.click(screen.getByRole("button", { name: "Hide all buttons" }));
    expect(shortcutStrip).toHaveAttribute("hidden");
  });

  it("keeps a pinned floating input synced to the active session draft", async () => {
    window.localStorage.setItem("muxdeck-terminal-draft:test", "draft for alpha");
    window.localStorage.setItem(
      "muxdeck-terminal-draft:next-session",
      "draft for beta",
    );
    vi.mocked(listSessions).mockResolvedValue([
      session(),
      session(null, "next-session"),
    ]);
    const view = renderWithTheme(
      <ConsoleScreen
        sessionName="test"
        workspaceId="workspace-one"
        workspaceName="Launch room"
        onBack={vi.fn()}
      />,
    );

    await screen.findByRole("heading", { name: "test" });
    fireEvent.click(screen.getByRole("button", { name: "Show floating staged input" }));
    let dialog = screen.getByRole("dialog", { name: "Floating staged input" });
    expect(within(dialog).getByRole("textbox", { name: "Floating staged input" }))
      .toHaveValue("draft for alpha");
    fireEvent.click(within(dialog).getByRole("button", {
      name: "Pin floating staged input",
    }));

    view.rerender(
      <ThemeProvider>
        <ConsoleScreen
          sessionName="next-session"
          workspaceId="workspace-one"
          workspaceName="Launch room"
          onBack={vi.fn()}
        />
      </ThemeProvider>,
    );
    await screen.findByRole("heading", { name: "next-session" });
    dialog = screen.getByRole("dialog", { name: "Floating staged input" });
    await waitFor(() => expect(within(dialog).getByRole("textbox", {
      name: "Floating staged input",
    })).toHaveValue("draft for beta"));
    expect(dialog).toHaveTextContent("Launch room / next-session");

    fireEvent.click(within(dialog).getByRole("button", {
      name: "Unpin floating staged input",
    }));
    view.rerender(
      <ThemeProvider>
        <ConsoleScreen
          sessionName="test"
          workspaceId="workspace-one"
          workspaceName="Launch room"
          onBack={vi.fn()}
        />
      </ThemeProvider>,
    );
    await waitFor(() => expect(screen.queryByRole("dialog", {
      name: "Floating staged input",
    })).not.toBeInTheDocument());
  });

  it("moves the floating shortcut panel by pointer and keyboard within the viewport", async () => {
    vi.mocked(listSessions).mockResolvedValue([session()]);
    renderWithTheme(<ConsoleScreen sessionName="test" onBack={vi.fn()} />);

    await screen.findByRole("heading", { name: "test" });
    fireEvent.click(screen.getByRole("button", {
      name: "Enter desktop terminal focus",
    }));
    fireEvent.click(screen.getByRole("button", { name: "Show all buttons" }));

    const shell = screen.getByRole("main");
    const panel = screen.getByRole("region", { name: "Terminal input" });
    const moveHandle = screen.getByRole("button", {
      name: "Collapse floating button panel",
    });
    const rect = (left: number, top: number, width: number, height: number) => ({
      x: left,
      y: top,
      left,
      top,
      width,
      height,
      right: left + width,
      bottom: top + height,
      toJSON: () => ({}),
    }) as DOMRect;
    vi.spyOn(shell, "getBoundingClientRect").mockReturnValue(rect(0, 0, 1_000, 700));
    vi.spyOn(panel, "getBoundingClientRect").mockReturnValue(rect(100, 400, 800, 200));
    Object.defineProperties(moveHandle, {
      setPointerCapture: { value: vi.fn(), configurable: true },
      hasPointerCapture: { value: vi.fn(() => true), configurable: true },
      releasePointerCapture: { value: vi.fn(), configurable: true },
    });
    const dispatchPointer = (
      target: Window | Element,
      type: "pointerdown" | "pointermove" | "pointerup" | "pointercancel",
      pointerId: number,
      clientX: number,
      clientY: number,
    ) => {
      const event = new MouseEvent(type, {
        bubbles: true,
        cancelable: true,
        button: 0,
        clientX,
        clientY,
      });
      Object.defineProperties(event, {
        pointerId: { value: pointerId },
        pointerType: { value: "mouse" },
        isPrimary: { value: true },
      });
      fireEvent(target, event);
    };
    const position = () => [
      shell.style.getPropertyValue("--desktop-focus-shortcuts-x"),
      shell.style.getPropertyValue("--desktop-focus-shortcuts-y"),
    ];

    expect(moveHandle).toHaveTextContent("Move panel");
    expect(position()).toEqual(["0px", "0px"]);
    fireEvent.keyDown(moveHandle, { key: "ArrowRight" });
    fireEvent.keyDown(moveHandle, { key: "ArrowUp", shiftKey: true });
    expect(position()).toEqual(["16px", "-64px"]);
    fireEvent.keyDown(moveHandle, { key: "Enter" });
    expect(position()).toEqual(["0px", "0px"]);

    dispatchPointer(moveHandle, "pointerdown", 7, 200, 450);
    dispatchPointer(window, "pointermove", 8, 500, 250);
    expect(position()).toEqual(["0px", "0px"]);
    dispatchPointer(window, "pointermove", 7, 203, 450);
    expect(position()).toEqual(["0px", "0px"]);
    expect(document.documentElement).not.toHaveClass("desktop-focus-shortcuts-moving");
    dispatchPointer(window, "pointermove", 7, 500, 250);
    expect(position()).toEqual(["88px", "-200px"]);
    expect(document.documentElement).toHaveClass("desktop-focus-shortcuts-moving");
    dispatchPointer(window, "pointerup", 7, 500, 250);
    expect(document.documentElement).not.toHaveClass("desktop-focus-shortcuts-moving");
    fireEvent.click(moveHandle, { detail: 1 });
    expect(moveHandle).toHaveAttribute("aria-expanded", "true");

    fireEvent.click(screen.getByRole("button", { name: "Hide all buttons" }));
    fireEvent.click(screen.getByRole("button", { name: "Show all buttons" }));
    expect(position()).toEqual(["88px", "-200px"]);
    fireEvent.keyDown(screen.getByRole("button", { name: "Collapse floating button panel" }), {
      key: "Enter",
    });
    expect(position()).toEqual(["0px", "0px"]);

    fireEvent.click(screen.getByRole("button", {
      name: "Exit desktop terminal focus",
    }));
    expect(position()).toEqual(["0px", "0px"]);
  });

  it("switches the desktop tab rail without remounting the terminal", async () => {
    vi.mocked(listSessions).mockResolvedValue([session()]);
    const onDesktopTabOrientationChange = vi.fn();
    const onTabActionsVisibilityChange = vi.fn();
    const view = renderWithTheme(
      <ConsoleScreen
        sessionName="test"
        onBack={vi.fn()}
        sessionNavigation={<nav aria-label="Quick sessions">Workspace tabs</nav>}
        desktopTabOrientation="horizontal"
        onDesktopTabOrientationChange={onDesktopTabOrientationChange}
        tabActionsVisible
        onTabActionsVisibilityChange={onTabActionsVisibilityChange}
        desktopTabRailWidth={344}
      />,
    );

    await screen.findByRole("heading", { name: "test" });
    const shell = screen.getByRole("main");
    const terminal = screen.getByTestId("live-terminal");
    const orientationToggle = within(screen.getByRole("group", {
      name: "Console bars",
    })).getByRole("button", { name: "Vertical session tabs" });
    const tabActionsToggle = within(screen.getByRole("group", {
      name: "Console bars",
    })).getByRole("button", { name: "Tab action buttons" });

    expect(shell).toHaveAttribute("data-desktop-tabs", "horizontal");
    expect(shell).toHaveAttribute("data-desktop-tab-rail-width", "344");
    expect(shell.style.getPropertyValue("--desktop-tab-rail-width")).toBe("344px");
    expect(shell).toHaveAttribute("data-session-tabs-visible", "true");
    expect(orientationToggle).not.toBePressed();
    expect(orientationToggle).toHaveAttribute("aria-controls", "muxdeck-session-tabs");
    expect(tabActionsToggle).toBePressed();
    expect(tabActionsToggle).toHaveTextContent("Actions");
    expect(tabActionsToggle).toHaveAttribute("aria-controls", "muxdeck-session-tabs");
    expect(tabActionsToggle).toHaveAttribute(
      "title",
      "Hide action buttons on every session tab (Ctrl+Shift+A)",
    );
    fireEvent.click(tabActionsToggle);
    expect(onTabActionsVisibilityChange).toHaveBeenCalledWith(false);
    fireEvent.click(orientationToggle);
    expect(onDesktopTabOrientationChange).toHaveBeenCalledWith("vertical");

    view.rerender(
      <ThemeProvider>
        <ConsoleScreen
          sessionName="test"
          onBack={vi.fn()}
          sessionNavigation={<nav aria-label="Quick sessions">Workspace tabs</nav>}
          desktopTabOrientation="vertical"
          onDesktopTabOrientationChange={onDesktopTabOrientationChange}
          tabActionsVisible={false}
          onTabActionsVisibilityChange={onTabActionsVisibilityChange}
          desktopTabRailWidth={999}
        />
      </ThemeProvider>,
    );

    expect(shell).toHaveAttribute("data-desktop-tabs", "vertical");
    expect(shell).toHaveAttribute("data-desktop-tab-rail-width", "480");
    expect(shell.style.getPropertyValue("--desktop-tab-rail-width")).toBe("480px");
    expect(orientationToggle).toBePressed();
    expect(tabActionsToggle).not.toBePressed();
    expect(tabActionsToggle).toHaveAttribute(
      "title",
      "Show action buttons on every session tab (Ctrl+Shift+A)",
    );
    fireEvent.click(tabActionsToggle);
    expect(onTabActionsVisibilityChange).toHaveBeenLastCalledWith(true);
    expect(screen.getByTestId("live-terminal")).toBe(terminal);
    expect(terminal).toHaveAttribute(
      "data-layout-refresh-token",
      "terminal:standard:desktop-standard:desktop-tabs-vertical:desktop-tab-rail-480",
    );
  });

  it("opens mobile Focus with floating buttons while preserving drafts and bar preferences", async () => {
    vi.stubGlobal("matchMedia", vi.fn((query: string) => ({
      matches: query.startsWith("(max-width: 640px)"),
      addEventListener: vi.fn(), removeEventListener: vi.fn(),
    })));
    vi.mocked(listSessions).mockResolvedValue([session()]);
    const onBarVisibilityChange = vi.fn();
    renderWithTheme(<ConsoleScreen sessionName="test" onBack={vi.fn()}
      barVisibility={{ sessionTabs: false, stagedInput: false, shortcuts: false }}
      onBarVisibilityChange={onBarVisibilityChange}
    />);

    await screen.findByRole("heading", { name: "test" });
    expect(screen.queryByRole("button", { name: "Hide staged input" })).not.toBeInTheDocument();
    const shell = screen.getByRole("main");
    const terminal = screen.getByTestId("live-terminal");
    const draft = screen.getByLabelText("Staged input", { selector: "textarea" });
    fireEvent.input(draft, { target: { value: "Keep this mobile draft" } });
    act(() => liveTerminalState.onStateChange?.("live"));
    const focus = screen.getByRole("button", { name: "Enter mobile focus" });
    fireEvent.click(focus);

    expect(shell).toHaveAttribute("data-mobile-terminal-focus", "true");
    expect(shell).toHaveAttribute("data-mobile-distraction-free", "true");
    expect(shell).toHaveAttribute("data-desktop-focus", "false");
    expect(draft.closest(".staged-composer")).toHaveAttribute("hidden");
    const shortcuts = screen.getByRole("group", { name: "Terminal input shortcuts" });
    fireEvent.click(within(shortcuts).getByRole("button", { name: "Tab" }));
    expect(liveTerminalHandle.send).toHaveBeenCalledExactlyOnceWith("\t");

    const controls = screen.getByRole("group", { name: "Mobile terminal focus controls" });
    fireEvent.click(screen.getByRole("button", { name: "Collapse floating button panel" }));
    expect(screen.getByRole("button", { name: "Expand floating button panel" })).toBeVisible();
    fireEvent.click(within(controls).getByRole("button", { name: "Hide mobile terminal buttons" }));
    expect(screen.queryByRole("button", { name: "Expand floating button panel" })).not.toBeInTheDocument();
    expect(screen.queryByRole("group", { name: "Terminal input shortcuts" })).not.toBeInTheDocument();
    fireEvent.click(within(controls).getByRole("button", { name: "Show mobile terminal buttons" }));
    expect(screen.getByRole("group", { name: "Terminal input shortcuts" })).toBeInTheDocument();
    fireEvent.click(within(controls).getByRole("button", { name: "Exit mobile terminal focus" }));
    expect(shell).toHaveAttribute("data-mobile-terminal-focus", "false");
    expect(shell).toHaveAttribute("data-mobile-distraction-free", "false");
    expect(screen.queryByRole("group", { name: "Mobile terminal focus controls" })).not.toBeInTheDocument();
    expect(screen.queryByRole("group", { name: "Terminal input shortcuts" })).not.toBeInTheDocument();
    expect(onBarVisibilityChange).not.toHaveBeenCalled();

    fireEvent.click(focus);
    fireEvent.click(screen.getByRole("button", { name: "Open staged input" }));
    expect(shell).toHaveAttribute("data-mobile-terminal-focus", "false");
    expect(shell).toHaveAttribute("data-mobile-focus", "input");
    expect(screen.getByRole("textbox", { name: "Staged input" })).toHaveValue("Keep this mobile draft");
    expect(screen.getByTestId("live-terminal")).toBe(terminal);
    expect(liveTerminalHandle.submit).not.toHaveBeenCalled();
  });

  it("routes the four mobile Focus scroll buttons using the active pane's recommendation", async () => {
    vi.stubGlobal("matchMedia", vi.fn((query: string) => ({
      matches: query.startsWith("(max-width: 640px)"),
      addEventListener: vi.fn(), removeEventListener: vi.fn(),
    })));
    const codex = { ...session(), panes: [{ ...pane(), command: "codex", alternate_on: true }] };
    const cursorPane = { ...pane(), id: "%2", command: "cursor-agent" };
    const view = renderWithTheme(<ConsoleScreen sessionName="test" sessionSnapshot={codex} onBack={vi.fn()} />);

    expect(screen.queryByRole("group", { name: "Terminal scroll controls" })).toBeNull();
    fireEvent.click(screen.getByRole("button", { name: "Enter mobile focus" }));
    const scroll = within(screen.getByRole("group", { name: "Terminal scroll controls" }));
    const controls = ["Page Up", "Page Down", "Line Up", "Line Down"];
    expect(scroll.getAllByRole("button")).toHaveLength(4);
    for (const name of controls) expect(scroll.getByRole("button", { name })).toBeDisabled();
    act(() => liveTerminalState.onStateChange?.("live"));
    for (const name of controls) {
      await act(async () => fireEvent.click(scroll.getByRole("button", { name })));
    }
    expect(liveTerminalHandle.send.mock.calls).toEqual([["\x1b[5~"], ["\x1b[6~"]]);
    expect(liveTerminalHandle.scrollApplication.mock.calls).toEqual([["up", "codex"], ["down", "codex"]]);
    expect(liveTerminalHandle.navigateHistory).not.toHaveBeenCalled();

    const switched = { ...codex, activePaneId: cursorPane.id, panes: [...codex.panes, cursorPane] };
    view.rerender(<ThemeProvider>
      <ConsoleScreen sessionName="test" sessionSnapshot={switched} onBack={vi.fn()} />
    </ThemeProvider>);
    expect(scroll.getAllByRole("button")).toHaveLength(4);
    for (const name of controls) fireEvent.click(scroll.getByRole("button", { name }));
    expect(liveTerminalHandle.navigateHistory.mock.calls).toEqual([
      ["page-up"], ["page-down"], ["line-up"], ["line-down"],
    ]);
    expect(liveTerminalHandle.send).toHaveBeenCalledTimes(2);
    expect(liveTerminalHandle.scrollApplication).toHaveBeenCalledTimes(2);
  });

  it("uses raw and tmux history controls and exits distraction-free mode for input", async () => {
    vi.mocked(listSessions).mockResolvedValue([session()]);
    renderWithTheme(
      <ConsoleScreen
        sessionName="test"
        onBack={vi.fn()}
        sessionNavigation={<nav aria-label="Quick sessions">Workspace tabs</nav>}
      />,
    );

    await screen.findByRole("heading", { name: "test" });
    const shell = screen.getByRole("main");
    const mobileFocus = screen.getByRole("navigation", { name: "Mobile console focus" });
    const terminalControls = screen.getByRole("navigation", {
      name: "Terminal view controls",
    });
    const rawPageUp = within(terminalControls).getByRole("button", {
      name: "Raw terminal Page Up",
    });
    const rawPageDown = within(terminalControls).getByRole("button", {
      name: "Raw terminal Page Down",
    });
    const ctrlEnd = within(terminalControls).getByRole("button", {
      name: "Ctrl+End - jump to latest output",
    });
    const tmuxPageUp = within(terminalControls).getByRole("button", {
      name: "Tmux Page Up",
    });
    const tmuxPageDown = within(terminalControls).getByRole("button", {
      name: "Tmux Page Down",
    });
    const returnToLive = within(terminalControls).getByRole("button", {
      name: "Return to live terminal",
    });
    const stagedInput = screen.getByRole("textbox", { name: "Staged input" });
    const liveTerminal = screen.getByTestId("live-terminal");

    expect(rawPageUp).toBeDisabled();
    expect(rawPageDown).toBeDisabled();
    expect(ctrlEnd).toBeDisabled();
    expect(tmuxPageUp).toBeDisabled();
    expect(tmuxPageDown).toBeDisabled();
    expect(returnToLive).toBeDisabled();
    act(() => liveTerminalState.onStateChange?.("live"));
    expect(rawPageUp).toBeEnabled();
    expect(rawPageDown).toBeEnabled();
    expect(ctrlEnd).toBeEnabled();
    expect(tmuxPageUp).toBeEnabled();
    expect(tmuxPageDown).toBeEnabled();
    expect(returnToLive).toBeEnabled();
    expect(shell).toHaveAttribute("data-mobile-distraction-free", "false");
    const enterDistractionFree = within(terminalControls).getByRole("button", {
      name: "Enter distraction-free terminal",
    });
    expect(enterDistractionFree).not.toBePressed();
    for (const control of [
      rawPageUp,
      rawPageDown,
      ctrlEnd,
      tmuxPageUp,
      tmuxPageDown,
      returnToLive,
      enterDistractionFree,
    ]) {
      const mouseDown = new MouseEvent("mousedown", { bubbles: true, cancelable: true });
      expect(control.dispatchEvent(mouseDown)).toBe(false);
      expect(mouseDown.defaultPrevented).toBe(true);
    }

    fireEvent.input(stagedInput, { target: { value: "keep this reply available" } });
    fireEvent.click(rawPageUp);
    fireEvent.click(rawPageDown);
    fireEvent.click(ctrlEnd);
    fireEvent.click(tmuxPageUp);
    fireEvent.click(tmuxPageDown);
    fireEvent.click(returnToLive);

    expect(liveTerminalHandle.send.mock.calls).toEqual([
      ["\x1b[5~"],
      ["\x1b[6~"],
      ["\x1b[1;5F"],
    ]);
    expect(liveTerminalHandle.navigateHistory.mock.calls).toEqual([
      ["page-up"],
      ["page-down"],
      ["exit"],
    ]);
    expect(liveTerminalHandle.jumpToLive).toHaveBeenCalledOnce();
    expect(liveTerminalHandle.focus).toHaveBeenCalledOnce();

    fireEvent.click(enterDistractionFree);

    expect(shell).toHaveAttribute("data-mobile-distraction-free", "true");
    const exitDistractionFree = within(terminalControls).getByRole("button", {
      name: "Exit distraction-free terminal",
    });
    expect(exitDistractionFree).toBePressed();
    expect(screen.queryByRole("button", {
      name: "Enter distraction-free terminal",
    })).not.toBeInTheDocument();
    expect(screen.getByTestId("live-terminal")).toBe(liveTerminal);
    expect(stagedInput).toHaveValue("keep this reply available");

    fireEvent.click(exitDistractionFree);

    expect(shell).toHaveAttribute("data-mobile-distraction-free", "false");
    expect(within(terminalControls).getByRole("button", {
      name: "Enter distraction-free terminal",
    })).not.toBePressed();

    fireEvent.click(within(terminalControls).getByRole("button", {
      name: "Enter distraction-free terminal",
    }));
    fireEvent.click(within(mobileFocus).getByRole("button", { name: "Input" }));

    expect(shell).toHaveAttribute("data-mobile-focus", "input");
    expect(shell).toHaveAttribute("data-mobile-distraction-free", "false");
    expect(within(mobileFocus).getByRole("button", { name: "Input" })).toBePressed();
    await waitFor(() => expect(stagedInput).toHaveFocus());
    expect(screen.getByTestId("live-terminal")).toBe(liveTerminal);
    expect(stagedInput).toHaveValue("keep this reply available");
    expect(liveTerminalHandle.navigateHistory).toHaveBeenCalledTimes(3);
    expect(liveTerminalHandle.send).toHaveBeenCalledTimes(3);
  });

  it("focuses staged input without remounting or resizing the terminal", async () => {
    vi.mocked(listSessions).mockResolvedValue([session()]);
    renderWithTheme(
      <ConsoleScreen
        sessionName="test"
        onBack={vi.fn()}
        sessionNavigation={<nav aria-label="Quick sessions">Workspace tabs</nav>}
      />,
    );

    await screen.findByRole("heading", { name: "test" });
    const shell = screen.getByRole("main");
    const mobileFocus = screen.getByRole("navigation", { name: "Mobile console focus" });
    const stagedInput = screen.getByRole("textbox", { name: "Staged input" });
    const liveTerminal = screen.getByTestId("live-terminal");

    fireEvent.click(within(mobileFocus).getByRole("button", { name: "Input" }));
    await waitFor(() => expect(stagedInput).toHaveFocus());
    fireEvent.input(stagedInput, { target: { value: "queue\tthis exact draft" } });
    expect(liveTerminal).toHaveAttribute("data-layout-suspended", "false");

    const enterInputFocus = screen.getByRole("button", {
      name: "Enter distraction-free input",
    });
    expect(enterInputFocus).not.toBePressed();
    fireEvent.click(enterInputFocus);

    expect(shell).toHaveAttribute("data-mobile-focus", "input");
    expect(shell).toHaveAttribute("data-mobile-distraction-free", "true");
    expect(screen.getByTestId("live-terminal")).toBe(liveTerminal);
    expect(liveTerminal).toHaveAttribute("data-layout-suspended", "true");
    expect(stagedInput).toHaveValue("queue\tthis exact draft");
    await waitFor(() => expect(stagedInput).toHaveFocus());
    const exitInputFocus = screen.getByRole("button", {
      name: "Exit distraction-free input",
    });
    expect(exitInputFocus).toBePressed();

    fireEvent.click(exitInputFocus);

    expect(shell).toHaveAttribute("data-mobile-distraction-free", "false");
    expect(liveTerminal).toHaveAttribute("data-layout-suspended", "false");
    expect(screen.getByTestId("live-terminal")).toBe(liveTerminal);
    expect(stagedInput).toHaveValue("queue\tthis exact draft");
  });

  it("hides staged input from its heading and keeps the toolbar available to restore it", async () => {
    vi.mocked(listSessions).mockResolvedValue([session()]);
    renderWithTheme(
      <ConsoleScreen
        sessionName="test"
        onBack={vi.fn()}
        workspaceLinks={<section aria-label="Workspace links">Pinned links</section>}
        callbackControl={<button type="button">Callback status</button>}
        sessionNavigation={<nav aria-label="Quick sessions">Workspace tabs</nav>}
      />,
    );

    await screen.findByRole("heading", { name: "test" });
    const toolbar = screen.getByRole("group", { name: "Console bars" });
    const tabs = within(toolbar).getByRole("button", { name: "Session tabs" });
    const input = within(toolbar).getByRole("button", { name: "Staged input" });
    const keys = within(toolbar).getByRole("button", {
      name: "Terminal shortcut buttons",
    });
    const workspaceLinks = within(toolbar).getByRole("region", {
      name: "Workspace links",
    });

    expect(workspaceLinks).toBeVisible();
    const callback = within(toolbar).getByRole("button", { name: "Callback status" });
    expect(callback).toBeVisible();
    expect(callback.compareDocumentPosition(tabs) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy();
    expect(tabs).toBePressed();
    expect(tabs).toHaveAttribute("aria-controls", "muxdeck-session-tabs");
    expect(tabs).toHaveAttribute("aria-keyshortcuts", "Control+Shift+S");
    expect(tabs).toHaveAttribute("title", "Hide session tabs (Ctrl+Shift+S)");
    expect(input).toBePressed();
    expect(input).toHaveAttribute("aria-controls", "muxdeck-staged-input");
    expect(keys).toBePressed();
    expect(keys).toHaveAttribute("aria-controls", "muxdeck-terminal-shortcuts");

    const draft = screen.getByRole("textbox", { name: "Staged input" });
    fireEvent.input(draft, { target: { value: "Keep this hidden draft" } });
    fireEvent.click(screen.getByRole("button", { name: "Hide staged input" }));
    expect(input).not.toBePressed();
    expect(liveTerminalHandle.focus).toHaveBeenCalled();
    expect(liveTerminalHandle.send).not.toHaveBeenCalled();
    expect(liveTerminalHandle.submit).not.toHaveBeenCalled();
    expect(screen.queryByRole("textbox", { name: "Staged input" })).not.toBeInTheDocument();
    expect(screen.getByRole("group", { name: "Terminal input shortcuts" })).toBeVisible();
    expect(screen.getByRole("navigation", { name: "Quick sessions" })).toBeVisible();

    fireEvent.click(keys);
    expect(keys).not.toBePressed();
    expect(screen.queryByRole("group", { name: "Terminal input shortcuts" }))
      .not.toBeInTheDocument();
    expect(screen.getByRole("group", { name: "Console bars" })).toBeVisible();

    expect(fireEvent.keyDown(window, {
      code: "KeyS",
      key: "S",
      ctrlKey: true,
      shiftKey: true,
    })).toBe(false);
    expect(tabs).not.toBePressed();
    expect(tabs).toHaveAttribute("title", "Show session tabs (Ctrl+Shift+S)");
    expect(workspaceLinks).toBeVisible();
    expect(within(screen.getByRole("group", { name: "Console bars" }))
      .getAllByRole("button")).toHaveLength(10);

    fireEvent.click(input);
    expect(screen.getByRole("textbox", { name: "Staged input" })).toBeVisible();
    expect(screen.getByRole("textbox", { name: "Staged input" })).toHaveValue("Keep this hidden draft");
    expect(screen.queryByRole("group", { name: "Terminal input shortcuts" }))
      .not.toBeInTheDocument();
    expect(tabs).not.toBePressed();
    expect(keys).not.toBePressed();
  });

  it("hides and restores the header without replacing the terminal or losing notes and drafts", async () => {
    vi.mocked(listSessions).mockResolvedValue([session()]);
    const onOpenTabSearch = vi.fn();
    renderWithTheme(<ConsoleScreen
      sessionName="test"
      onBack={vi.fn()}
      onOpenTabSearch={onOpenTabSearch}
      headerNotes={<input aria-label="Header note" defaultValue="Keep this note" />}
      sessionNavigation={<nav aria-label="Quick sessions">Workspace tabs</nav>}
    />);

    const heading = await screen.findByRole("heading", { name: "test" });
    const header = heading.closest("header")!;
    const toolbar = screen.getByRole("group", { name: "Console bars" });
    const toggle = within(toolbar).getByRole("button", { name: "Console header" });
    const terminal = screen.getByTestId("live-terminal");
    const note = screen.getByRole("textbox", { name: "Header note" });
    const draft = screen.getByRole("textbox", { name: "Staged input" });
    fireEvent.input(draft, { target: { value: "Keep this draft" } });
    fireEvent.input(note, { target: { value: "Edited note" } });
    expect(toggle).toBePressed();
    expect(toggle).toHaveAttribute("aria-controls", header.id);

    fireEvent.click(screen.getByRole("button", { name: "Hide console header" }));

    expect(header).not.toBeVisible();
    expect(toggle).not.toBePressed();
    expect(toggle).toHaveAttribute("title", "Show console header");
    expect(toolbar).toBeVisible();
    const switcher = within(toolbar).getByRole("button", { name: "Open session picker" });
    expect(switcher).toBeVisible();
    expect(switcher.closest('[aria-label="Current workspace"]')).not.toBeNull();
    expect(switcher).toHaveAttribute("aria-haspopup", "dialog");
    expect(fireEvent.mouseDown(switcher)).toBe(false);
    fireEvent.click(switcher);
    expect(onOpenTabSearch).toHaveBeenCalledExactlyOnceWith({ floating: true });
    expect(draft).toBeVisible();
    expect(screen.getByRole("navigation", { name: "Quick sessions" })).toBeVisible();
    expect(liveTerminalHandle.focus).toHaveBeenCalled();
    expect(liveTerminalHandle.send).not.toHaveBeenCalled();
    expect(liveTerminalHandle.submit).not.toHaveBeenCalled();

    fireEvent.click(toggle);

    expect(header).toBeVisible();
    expect(toggle).toBePressed();
    expect(screen.getByTestId("live-terminal")).toBe(terminal);
    expect(screen.getByRole("textbox", { name: "Header note" })).toBe(note);
    expect(note).toHaveValue("Edited note");
    expect(draft).toHaveValue("Keep this draft");
  });

  it("routes the header hide control through workspace view settings", async () => {
    vi.mocked(listSessions).mockResolvedValue([session()]);
    const onBarVisibilityChange = vi.fn();
    renderWithTheme(<ConsoleScreen sessionName="test" onBack={vi.fn()}
      barVisibility={{ header: true }} onBarVisibilityChange={onBarVisibilityChange}
    />);
    await screen.findByRole("heading", { name: "test" });
    fireEvent.click(screen.getByRole("button", { name: "Hide console header" }));
    expect(onBarVisibilityChange).toHaveBeenCalledWith("header", false);
  });

  it("keeps unspecified pane controls local when staged input is controlled by the workspace", async () => {
    vi.mocked(listSessions).mockResolvedValue([session()]);
    const onBarVisibilityChange = vi.fn();
    renderWithTheme(<ConsoleScreen sessionName="test" onBack={vi.fn()}
      embedded instanceId="workspace-left"
      barVisibility={{ stagedInput: false }}
      onBarVisibilityChange={onBarVisibilityChange}
    />);
    await screen.findByRole("heading", { name: "test" });
    const toolbar = screen.getByRole("group", { name: "Console bars" });
    const keys = within(toolbar).getByRole("button", { name: "Terminal shortcut buttons" });
    fireEvent.click(keys);
    expect(keys).not.toBePressed();
    expect(onBarVisibilityChange).not.toHaveBeenCalled();
    fireEvent.click(within(toolbar).getByRole("button", { name: "Staged input" }));
    expect(onBarVisibilityChange).toHaveBeenLastCalledWith("stagedInput", true);
  });

  it("hides desktop staged input even when the remembered mobile mode is input", async () => {
    vi.mocked(listSessions).mockResolvedValue([session()]);
    renderWithTheme(<ConsoleScreen sessionName="test" onBack={vi.fn()} mobileMode="input" />);
    await screen.findByRole("heading", { name: "test" });
    fireEvent.click(screen.getByRole("button", { name: "Hide staged input" }));
    expect(screen.queryByRole("textbox", { name: "Staged input" })).not.toBeInTheDocument();
    expect(screen.getByRole("main")).toHaveAttribute("data-composer-visible", "false");
  });

  it("places session history before the title and navigates without entering Focus", async () => {
    const currentSession = session("251");
    const onSessionsChange = vi.fn();
    const onNavigateSessionHistory = vi.fn();
    vi.mocked(listSessions).mockResolvedValue([currentSession]);
    const props = {
      sessionName: "test",
      onBack: vi.fn(),
      onSessionsChange,
      onNavigateSessionHistory,
      sessionNavigation: <nav aria-label="Quick sessions">Workspace tabs</nav>,
    };
    const view = renderWithTheme(<ConsoleScreen {...props} />);

    const title = await screen.findByRole("heading", { name: "251" });
    expect(screen.getByRole("navigation", { name: "Quick sessions" })).toBeVisible();
    expect(onSessionsChange).toHaveBeenCalledWith([currentSession]);
    const navigation = within(title.parentElement!).getByRole("group", { name: "Session navigation" });
    expect(navigation.nextElementSibling).toBe(title);
    const back = within(navigation).getByRole("button", { name: "Back to previous session" });
    const forward = within(navigation).getByRole("button", { name: "Forward to next session" });
    expect(back).toBeDisabled();
    expect(back).toHaveAttribute("title", "No previous session");
    expect(forward).toBeDisabled();
    expect(forward).toHaveAttribute("title", "No next session");
    fireEvent.click(back);
    fireEvent.click(forward);
    expect(onNavigateSessionHistory).not.toHaveBeenCalled();

    view.rerender(<ThemeProvider><ConsoleScreen {...props} sessionHistoryBack="earlier-session" /></ThemeProvider>);
    expect(back).toBeEnabled();
    expect(back).toHaveAttribute("title", "Back to earlier-session");
    expect(forward).toBeDisabled();
    expect(fireEvent.mouseDown(back)).toBe(false);
    fireEvent.click(back);
    expect(onNavigateSessionHistory).toHaveBeenCalledExactlyOnceWith("back");
    await waitFor(() => expect(liveTerminalHandle.focus).toHaveBeenCalledOnce());

    view.rerender(<ThemeProvider><ConsoleScreen {...props} sessionHistoryForward="next-session" /></ThemeProvider>);
    expect(back).toBeDisabled();
    expect(forward).toBeEnabled();
    expect(forward).toHaveAttribute("title", "Forward to next-session");
    fireEvent.click(forward);
    expect(onNavigateSessionHistory).toHaveBeenLastCalledWith("forward");
    await waitFor(() => expect(liveTerminalHandle.focus).toHaveBeenCalledTimes(2));
    expect(screen.getByRole("main")).toHaveAttribute("data-desktop-focus", "false");
    expect(liveTerminalHandle.send).not.toHaveBeenCalled();
  });

  it("opens the title session switcher floating only outside Focus with the sidebar closed", async () => {
    vi.mocked(listSessions).mockResolvedValue([session()]);
    const onOpenTabSearch = vi.fn();
    const onNavigateSessionHistory = vi.fn();
    const props = {
      sessionName: "test", onBack: vi.fn(), onOpenTabSearch, onNavigateSessionHistory,
      sessionHistoryBack: "earlier-session", sessionHistoryForward: "later-session",
      sessionNavigation: <nav aria-label="Quick sessions">Workspace tabs</nav>,
      desktopTabOrientation: "vertical" as const,
    };
    const bars = { sessionTabs: true, stagedInput: true, shortcuts: true };
    const view = renderWithTheme(<ConsoleScreen {...props} barVisibility={bars} />);
    const title = await screen.findByRole("heading", { name: "test" });
    const terminal = screen.getByTestId("live-terminal");
    expect(screen.queryByRole("button", { name: "Switch workspace session" })).not.toBeInTheDocument();

    view.rerender(<ThemeProvider><ConsoleScreen {...props} barVisibility={{ ...bars, sessionTabs: false }} /></ThemeProvider>);
    const controls = within(title.parentElement!).getByRole("group", { name: "Session navigation" });
    const switcher = within(controls).getByRole("button", { name: "Switch workspace session" });
    expect(switcher).toHaveTextContent("Sessions");
    expect(switcher).toHaveAttribute("aria-haspopup", "dialog");
    expect(switcher).toHaveAttribute("aria-expanded", "false");
    expect(switcher).toHaveAttribute("aria-keyshortcuts", "Control+Shift+;");
    expect(fireEvent.mouseDown(switcher)).toBe(false);
    fireEvent.click(switcher);
    expect(onOpenTabSearch).toHaveBeenCalledExactlyOnceWith({ floating: true });
    fireEvent.click(within(controls).getByRole("button", { name: "Back to previous session" }));
    fireEvent.click(within(controls).getByRole("button", { name: "Forward to next session" }));
    expect(onNavigateSessionHistory.mock.calls).toEqual([["back"], ["forward"]]);
    expect(screen.getByRole("main")).toHaveAttribute("data-desktop-focus", "false");

    view.rerender(<ThemeProvider><ConsoleScreen {...props} barVisibility={{ ...bars, sessionTabs: false }} tabSearchOpen /></ThemeProvider>);
    expect(switcher).toHaveAttribute("aria-expanded", "true");
    expect(screen.getByRole("button", { name: "Open session picker" })).toHaveAttribute("aria-expanded", "true");
    fireEvent.click(screen.getByRole("button", { name: "Enter desktop terminal focus" }));
    expect(within(title.parentElement!).queryByRole("group", { name: "Session navigation" })).not.toBeInTheDocument();
    const focusControls = screen.getByRole("group", { name: "Desktop terminal focus controls" });
    expect(within(focusControls).getByRole("button", { name: "Switch workspace session" })).toBeInTheDocument();
    expect(screen.getAllByRole("button", { name: "Switch workspace session" })).toHaveLength(1);

    view.rerender(<ThemeProvider><ConsoleScreen {...props} barVisibility={bars} /></ThemeProvider>);
    expect(within(focusControls).getByRole("button", { name: "Switch workspace session" })).toBeInTheDocument();
    fireEvent.click(screen.getByRole("button", { name: "Exit desktop terminal focus" }));
    expect(screen.queryByRole("button", { name: "Switch workspace session" })).not.toBeInTheDocument();
    expect(screen.getByTestId("live-terminal")).toBe(terminal);
    expect(liveTerminalHandle.send).not.toHaveBeenCalled();
  });

  it("keeps workspace navigation available when a visited session has ended", async () => {
    vi.mocked(listSessions).mockResolvedValue([]);
    const onOpenTabSearch = vi.fn();
    renderWithTheme(
      <ConsoleScreen
        sessionName="ended"
        onBack={vi.fn()}
        onOpenTabSearch={onOpenTabSearch}
        sessionNavigation={<nav aria-label="Quick sessions">Workspace tabs</nav>}
      />,
    );

    expect(await screen.findByText("This tmux session no longer exists.")).toBeVisible();
    const toolbar = screen.getByRole("group", { name: "Console bars" });
    expect(within(toolbar).getByRole("button", { name: "Session tabs" })).toBePressed();
    expect(within(toolbar).queryByRole("button", {
      name: "Enter desktop terminal focus",
    })).not.toBeInTheDocument();
    const inputToggle = within(toolbar).getByRole("button", { name: "Staged input" });
    const shortcutsToggle = within(toolbar).getByRole("button", {
      name: "Terminal shortcut buttons",
    });
    expect(inputToggle).toBeDisabled();
    expect(inputToggle).not.toBePressed();
    expect(inputToggle).not.toHaveAttribute("aria-controls");
    expect(shortcutsToggle).toBeDisabled();
    expect(shortcutsToggle).not.toBePressed();
    expect(shortcutsToggle).not.toHaveAttribute("aria-controls");
    expect(screen.getByRole("navigation", { name: "Quick sessions" })).toBeVisible();
    expect(screen.getByRole("heading", { name: "ended" })).toBeVisible();
    fireEvent.click(within(toolbar).getByRole("button", { name: "Session tabs" }));
    fireEvent.click(screen.getByRole("button", { name: "Switch workspace session" }));
    expect(onOpenTabSearch).toHaveBeenCalledExactlyOnceWith({ floating: true });
    fireEvent.click(within(toolbar).getByRole("button", { name: "Session tabs" }));
    expect(screen.queryByRole("button", { name: "Switch workspace session" })).not.toBeInTheDocument();
  });

  it("lists the coding agents recorded in this session", async () => {
    vi.mocked(listSessions).mockResolvedValue([session()]);
    vi.mocked(listSessionHistory).mockResolvedValue({ entries: [], nextOffset: null });
    renderWithTheme(<ConsoleScreen sessionName="test" onBack={vi.fn()} />);

    fireEvent.click(await screen.findByRole("button", {
      name: "Metadata for test",
    }));

    expect(await screen.findByRole("dialog", { name: "Metadata for test" })).toBeVisible();
    // Scoped to this session, and not limited to closed sessions, so the agent
    // running right now is included.
    await waitFor(() => expect(listSessionHistory).toHaveBeenLastCalledWith(
      null, "", false, 0, expect.any(AbortSignal), "test",
    ));
  });

  it.each([false, true])("recreates a missing shell from the recovery view (pre-archived: %s)", async (preArchived) => {
    vi.mocked(listSessions).mockResolvedValue([]);
    const onRecreateSession = vi.fn();
    const onForgetSession = vi.fn();
    const onRecreateAllMissing = vi.fn();
    renderWithTheme(
      <ConsoleScreen
        sessionName="ended"
        onBack={vi.fn()}
        sessionNavigation={<nav aria-label="Quick sessions">Workspace tabs</nav>}
        sessionRecovery={{
          id: "registry-ended",
          preArchived,
          name: "ended",
          directory: "/srv/ended",
          agentType: "claude",
          agentSessionId: "agent-1",
          firstSeenAt: 10,
          lastSeenAt: 20,
          directoryAvailable: true,
        }}
        onRecreateSession={onRecreateSession}
        onForgetSession={onForgetSession}
        missingSessionCount={3}
        onRecreateAllMissing={onRecreateAllMissing}
      />,
    );

    expect(await screen.findByText(preArchived
      ? "This session was pre-archived. Recreate its shell when you are ready, or copy a command to resume a recorded conversation."
      : "This tmux session no longer exists.")).toBeVisible();
    expect(screen.getByText("/srv/ended")).toBeVisible();
    expect(screen.getByText("agent-1")).toBeVisible();

    fireEvent.click(screen.getByRole("button", { name: "Recreate shell" }));
    expect(onRecreateSession).toHaveBeenCalledOnce();

    fireEvent.click(screen.getByRole("button", { name: "Recreate all missing (3)" }));
    expect(onRecreateAllMissing).toHaveBeenCalledOnce();

    fireEvent.click(screen.getByRole("button", {
      name: "Forget recovery record for ended",
    }));
    expect(onForgetSession).toHaveBeenCalledOnce();
  });

  it("blocks recreate when the saved directory is gone or unknown", async () => {
    vi.mocked(listSessions).mockResolvedValue([]);
    const view = renderWithTheme(
      <ConsoleScreen
        sessionName="ended"
        onBack={vi.fn()}
        sessionRecovery={{
          id: "registry-ended",
          name: "ended",
          directory: "/srv/ended",
          agentType: null,
          agentSessionId: null,
          firstSeenAt: 10,
          lastSeenAt: 20,
          directoryAvailable: false,
        }}
        onRecreateSession={vi.fn()}
      />,
    );

    expect(await screen.findByRole("button", { name: "Recreate shell" })).toBeDisabled();
    expect(screen.getByText("The saved directory is unavailable. Restore it before recreating."))
      .toBeVisible();
    view.unmount();

    // No registry record at all: say so instead of offering a dead button.
    renderWithTheme(
      <ConsoleScreen
        sessionName="forgotten"
        onBack={vi.fn()}
        sessionRecovery={null}
        onRecreateSession={vi.fn()}
      />,
    );
    expect(await screen.findByRole("button", { name: "Recreate shell" })).toBeDisabled();
    expect(screen.getByText("No saved working directory for this tab, so it cannot be recreated."))
      .toBeVisible();
  });

  it("omits recovery entirely when the workspace offers no recreate action", async () => {
    vi.mocked(listSessions).mockResolvedValue([]);
    renderWithTheme(<ConsoleScreen sessionName="ended" onBack={vi.fn()} />);

    expect(await screen.findByText("This tmux session no longer exists.")).toBeVisible();
    expect(screen.queryByRole("button", { name: "Recreate shell" })).not.toBeInTheDocument();
  });

  it("replaces a loaded console with the unavailable view when its session ends", async () => {
    vi.useFakeTimers();
    try {
      vi.mocked(listSessions)
        .mockResolvedValueOnce([session()])
        .mockResolvedValueOnce([])
        .mockResolvedValue([session()]);
      renderWithTheme(
        <ConsoleScreen
          sessionName="test"
          onBack={vi.fn()}
          sessionNavigation={<nav aria-label="Quick sessions">Workspace tabs</nav>}
        />,
      );

      await act(async () => { await Promise.resolve(); });
      expect(screen.getByTestId("live-terminal")).toBeVisible();
      const navigation = screen.getByRole("navigation", { name: "Quick sessions" });
      navigation.scrollTop = 850;
      fireEvent.click(screen.getByRole("button", { name: "Edit title and tags" }));
      expect(screen.getByRole("dialog", { name: "Edit title and tags" })).toBeVisible();

      await act(async () => { await vi.advanceTimersByTimeAsync(5000); });

      expect(screen.getByText("This tmux session no longer exists.")).toBeVisible();
      expect(screen.queryByTestId("live-terminal")).not.toBeInTheDocument();
      expect(screen.queryByRole("dialog", { name: "Edit title and tags" }))
        .not.toBeInTheDocument();
      expect(screen.getByRole("navigation", { name: "Quick sessions" })).toBeVisible();
      expect(screen.getByRole("navigation", { name: "Quick sessions" })).toBe(navigation);
      expect(navigation.scrollTop).toBe(850);

      await act(async () => { await vi.advanceTimersByTimeAsync(5000); });

      expect(screen.getByTestId("live-terminal")).toBeVisible();
      expect(screen.getByRole("navigation", { name: "Quick sessions" })).toBe(navigation);
      expect(navigation.scrollTop).toBe(850);
      expect(screen.queryByRole("dialog", { name: "Edit title and tags" }))
        .not.toBeInTheDocument();
    } finally {
      vi.useRealTimers();
    }
  });

  it("closes console-local dialogs before a routed workspace overlay opens", async () => {
    vi.mocked(listSessions).mockResolvedValue([session()]);
    const view = renderWithTheme(
      <ConsoleScreen
        sessionName="test"
        onBack={vi.fn()}
        workspaceOverlayOpen={false}
      />,
    );

    const titleButton = screen.getByRole("button", { name: "Edit title and tags" });
    await waitFor(() => expect(titleButton).toBeEnabled());
    fireEvent.click(screen.getByRole("button", { name: "Browser terminal copy mode" }));
    expect(screen.getByTestId("live-terminal"))
      .toHaveAttribute("data-browser-copy-mode", "true");
    fireEvent.click(titleButton);
    expect(screen.getByRole("dialog", { name: "Edit title and tags" })).toBeVisible();

    view.rerender(
      <ThemeProvider>
        <ConsoleScreen sessionName="test" onBack={vi.fn()} workspaceOverlayOpen />
      </ThemeProvider>,
    );
    expect(screen.queryByRole("dialog", { name: "Edit title and tags" }))
      .not.toBeInTheDocument();
    expect(screen.getByTestId("live-terminal"))
      .toHaveAttribute("data-browser-copy-mode", "false");

    view.rerender(
      <ThemeProvider>
        <ConsoleScreen
          sessionName="test"
          onBack={vi.fn()}
          workspaceOverlayOpen={false}
        />
      </ThemeProvider>,
    );
    expect(screen.queryByRole("dialog", { name: "Edit title and tags" }))
      .not.toBeInTheDocument();
  });

  it("exposes the theme control and passes changes to the live terminal", async () => {
    vi.mocked(listSessions).mockResolvedValue([session()]);
    renderWithTheme(<ConsoleScreen sessionName="test" onBack={vi.fn()} />);

    await screen.findByRole("heading", { name: "test" });
    expect(screen.getByTestId("live-terminal")).toHaveAttribute("data-terminal-theme", "dark");

    fireEvent.click(screen.getByRole("button", { name: "Light theme" }));

    expect(screen.getByRole("button", { name: "Light theme" })).toBePressed();
    expect(screen.getByTestId("live-terminal")).toHaveAttribute("data-terminal-theme", "light");
  });

  it("pins and unpins the current session from the desktop header", async () => {
    const current = session();
    vi.mocked(listSessions).mockResolvedValue([current]);
    vi.mocked(updateSessionWorkspacePin).mockResolvedValue({
      session: "test",
      workspacePinned: true,
      sessionRevision: 7,
    });
    const onSessionUpdate = vi.fn();
    const onWorkspacePinChange = vi.fn();
    renderWithTheme(
      <ConsoleScreen
        sessionName="test"
        onBack={vi.fn()}
        onSessionUpdate={onSessionUpdate}
        onWorkspacePinChange={onWorkspacePinChange}
      />,
    );

    const pin = await screen.findByRole("button", {
      name: "Pin test to every workspace",
    });
    expect(pin).not.toBePressed();
    fireEvent.click(pin);

    await waitFor(() => expect(updateSessionWorkspacePin).toHaveBeenCalledWith(
      "test",
      true,
    ));
    expect(screen.getByRole("button", {
      name: "Unpin test from every workspace",
    })).toBePressed();
    expect(onSessionUpdate).toHaveBeenCalledWith({
      ...current,
      workspacePinned: true,
    });
    expect(onWorkspacePinChange).toHaveBeenCalledWith("test", true, 7);
  });

  it("restores the console pin control and reports a failed request", async () => {
    vi.mocked(listSessions).mockResolvedValue([session()]);
    vi.mocked(updateSessionWorkspacePin).mockRejectedValue(
      new Error("workspace storage is unavailable"),
    );
    renderWithTheme(<ConsoleScreen sessionName="test" onBack={vi.fn()} />);

    fireEvent.click(await screen.findByRole("button", {
      name: "Pin test to every workspace",
    }));

    const error = await screen.findByRole("alert");
    expect(error).toHaveTextContent(
      "Workspace pin failed: workspace storage is unavailable",
    );
    expect(screen.getByRole("button", {
      name: "Pin test to every workspace",
    })).not.toBePressed();
    fireEvent.click(within(error).getByRole("button", { name: "Dismiss" }));
    expect(screen.queryByRole("alert")).not.toBeInTheDocument();
  });

  it("opens the desktop workspace transfer picker beside the global pin", async () => {
    vi.mocked(listSessions).mockResolvedValue([session()]);
    vi.mocked(listWorkspaces).mockResolvedValue([{
      id: "destination",
      name: "Release room",
      tabs: ["review"],
      groups: [],
      quickLinks: [],
      activeSession: "review",
      sessionRevision: 4,
      createdAt: 1,
      updatedAt: 2,
      lastActiveAt: 1,
    }]);
    const onSessionWorkspaceTransfer = vi.fn().mockResolvedValue({
      sessions: ["test"],
      operation: "copy",
      destinationAlreadyContained: [],
      destinationAdded: ["test"],
      sourceRemoved: [],
      sourceWorkspace: null,
      destinationWorkspace: {
        id: "destination",
        name: "Release room",
        tabs: ["review", "test"],
        groups: [],
        quickLinks: [],
        activeSession: "review",
        sessionRevision: 5,
        createdAt: 1,
        updatedAt: 3,
        lastActiveAt: 1,
      },
      sessionRevision: 5,
    });
    renderWithTheme(
      <ConsoleScreen
        sessionName="test"
        workspaceName="Current room"
        onBack={vi.fn()}
        onSessionWorkspaceTransfer={onSessionWorkspaceTransfer}
      />,
    );

    const transferButton = await screen.findByRole("button", {
      name: "Move or copy test to a workspace",
    });
    const pinButton = screen.getByRole("button", {
      name: "Pin test to every workspace",
    });
    expect(pinButton.nextElementSibling).toBe(transferButton);
    fireEvent.click(transferButton);

    expect(await screen.findByRole("dialog", {
      name: "Move or copy to a workspace",
    })).toBeVisible();
    fireEvent.click(screen.getByRole("button", { name: "Copy test to Release room" }));
    await waitFor(() => expect(onSessionWorkspaceTransfer).toHaveBeenCalledWith(
      ["test"],
      "destination",
      "copy",
      4,
    ));
  });

  it("uses the complete multi-tab selection from the desktop header transfer action", async () => {
    vi.mocked(listSessions).mockResolvedValue([session()]);
    vi.mocked(listWorkspaces).mockResolvedValue([{
      id: "destination",
      name: "Release room",
      tabs: ["alpha"],
      groups: [],
      quickLinks: [],
      activeSession: "alpha",
      sessionRevision: 4,
      createdAt: 1,
      updatedAt: 2,
      lastActiveAt: 1,
    }]);
    const onSessionWorkspaceTransfer = vi.fn().mockResolvedValue({
      sessions: ["alpha", "test"],
      operation: "copy",
      destinationAlreadyContained: ["alpha"],
      destinationAdded: ["test"],
      sourceRemoved: [],
      sourceWorkspace: null,
      destinationWorkspace: {
        id: "destination",
        name: "Release room",
        tabs: ["alpha", "test"],
        groups: [],
        quickLinks: [],
        activeSession: "alpha",
        sessionRevision: 5,
        createdAt: 1,
        updatedAt: 3,
        lastActiveAt: 1,
      },
      sessionRevision: 5,
    });
    renderWithTheme(
      <ConsoleScreen
        sessionName="test"
        workspaceName="Current room"
        workspaceTransferSessionNames={["alpha", "test"]}
        workspaceTransferPinnedSessionNames={[]}
        onBack={vi.fn()}
        onSessionWorkspaceTransfer={onSessionWorkspaceTransfer}
      />,
    );

    fireEvent.click(await screen.findByRole("button", {
      name: "Move or copy 2 selected sessions to a workspace",
    }));
    expect(await screen.findByText("alpha, test")).toBeVisible();
    fireEvent.click(screen.getByRole("button", {
      name: "Copy 1 missing selected session to Release room",
    }));

    await waitFor(() => expect(onSessionWorkspaceTransfer).toHaveBeenCalledWith(
      ["alpha", "test"],
      "destination",
      "copy",
      4,
    ));
  });

  it("opens the active session alone in a new temporary workspace", async () => {
    vi.mocked(listSessions).mockResolvedValue([session()]);
    const onSplitWorkspace = vi.fn()
      .mockReturnValueOnce("blocked")
      .mockReturnValueOnce("opened");
    renderWithTheme(
      <ConsoleScreen
        sessionName="test"
        onBack={vi.fn()}
        onSessionCopied={vi.fn()}
        onSplitWorkspace={onSplitWorkspace}
      />,
    );

    const split = await screen.findByRole("button", {
      name: "Open test in a temporary workspace",
    });
    expect(split).toHaveAttribute(
      "title",
      "Temporary workspace: open this session in a new window with its own workspace tab list. Uses the same live terminal.",
    );
    const copyNew = screen.getByRole("button", { name: "Copy sibling session" });
    expect(copyNew.closest('[role="group"]')?.nextElementSibling).toBe(screen.getByRole("group", { name: "Open another view" }));

    fireEvent.click(split);
    expect(onSplitWorkspace).toHaveBeenCalledWith("test");
    const error = screen.getByRole("alert");
    expect(error).toHaveTextContent(
      "The browser blocked the new workspace window. Allow pop-ups and try again.",
    );
    fireEvent.click(within(error).getByRole("button", { name: "Dismiss" }));
    expect(screen.queryByRole("alert")).not.toBeInTheDocument();

    fireEvent.click(split);
    expect(onSplitWorkspace).toHaveBeenCalledTimes(2);
    expect(recordSessionView).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({ name: "test", id: "$1" }), "split-workspace");
    expect(screen.queryByRole("alert")).not.toBeInTheDocument();
  });

  it("shows the selection count on the desktop split workspace control", async () => {
    vi.mocked(listSessions).mockResolvedValue([session()]);
    renderWithTheme(<ConsoleScreen sessionName="test" onBack={vi.fn()}
      onSplitWorkspace={vi.fn()} splitWorkspaceSelectionCount={3} />);
    const split = await screen.findByRole("button", { name: "Open 3 selected sessions in a temporary workspace" });
    expect(split).toHaveTextContent("Temp workspace (3)");
    expect(split).toHaveAttribute("title", expect.stringContaining("keep their tab order"));
  });

  it("opens an ephemeral session tab beside Split workspace and handles its own popup errors", async () => {
    vi.mocked(listSessions).mockResolvedValue([session()]);
    const onSplitWorkspace = vi.fn().mockReturnValue("blocked");
    const onSplitEphemeralTab = vi.fn()
      .mockReturnValueOnce("blocked")
      .mockImplementationOnce(() => { throw new Error("browser failure"); })
      .mockReturnValueOnce("opened");
    renderWithTheme(
      <ConsoleScreen
        sessionName="test"
        onBack={vi.fn()}
        onSplitWorkspace={onSplitWorkspace}
        onSplitEphemeralTab={onSplitEphemeralTab}
      />,
    );
    await waitFor(() => expect(screen.getByRole("button", {
      name: "Open terminal-only tab",
    })).toBeEnabled());
    const splitWorkspace = screen.getByRole("button", {
      name: "Open test in a temporary workspace",
    });
    const splitEphemeral = screen.getByRole("button", {
      name: "Open terminal-only tab",
    });
    const splitGroup = screen.getByRole("group", { name: "Open another view" });
    expect(splitGroup).toHaveTextContent("Open view");
    expect(within(splitGroup).getAllByRole("button")).toEqual([splitWorkspace, splitEphemeral]);
    expect(splitWorkspace.nextElementSibling).toBe(splitEphemeral);

    fireEvent.click(splitWorkspace);
    fireEvent.click(splitEphemeral);
    expect(onSplitEphemeralTab).toHaveBeenCalledWith("test");
    expect(screen.getAllByRole("alert")).toHaveLength(2);
    expect(screen.getByText(
      "The browser blocked the ephemeral tab. Allow pop-ups and try again.",
    )).toBeVisible();

    fireEvent.click(splitEphemeral);
    const ephemeralError = screen.getByText("Muxdeck could not open the ephemeral tab. Try again.");
    fireEvent.click(within(ephemeralError.closest("aside")!).getByRole("button", {
      name: "Dismiss",
    }));
    expect(screen.getByRole("alert")).toHaveTextContent("new workspace window");
    fireEvent.click(splitEphemeral);
    expect(onSplitEphemeralTab).toHaveBeenCalledTimes(3);
    expect(recordSessionView).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({ name: "test", id: "$1" }), "split-tab");
    expect(onSplitWorkspace).toHaveBeenCalledTimes(1);
    expect(screen.getByRole("alert")).toHaveTextContent("new workspace window");
  });

  it("opens the exact current view independently beside the temporary workspace and terminal-only actions", async () => {
    const originalUrl = window.location.href;
    const originalState = window.history.state;
    const onSplitWorkspace = vi.fn();
    const onSplitEphemeralTab = vi.fn();
    vi.mocked(listSessions).mockResolvedValue([session()]);
    try {
      window.history.replaceState(null, "", "/mux/session/test?workspace=saved&tab=test&tab=other#view");
      renderWithTheme(<ConsoleScreen sessionName="test" onBack={vi.fn()}
        onSplitWorkspace={onSplitWorkspace} onSplitEphemeralTab={onSplitEphemeralTab} />);
      const fork = await screen.findByRole("link", { name: "Open independent workspace tab" });
      expect(fork).toHaveTextContent("Independent tab");
      expect(fork).toHaveAttribute("href", window.location.href);
      expect(fork).toHaveAttribute("target", "_blank");
      expect(fork).toHaveAttribute("rel", "noopener noreferrer");
      expect(screen.getByRole("button", { name: "Open terminal-only tab" }).nextElementSibling).toBe(fork);
      // URL edits can occur between renders; activation must use the latest URL.
      const next = new URL("/mux/session/test?tab=test&tab=other&parent=other%3Atest#new-view", originalUrl).href;
      window.history.replaceState(null, "", next);
      fireEvent.click(fork);
      expect(fork).toHaveAttribute("href", next);
      expect(recordSessionView).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({ name: "test", id: "$1" }), "fork");
      expect(window.location.href).toBe(next);
      expect(onSplitWorkspace).not.toHaveBeenCalled();
      expect(onSplitEphemeralTab).not.toHaveBeenCalled();
    } finally {
      window.history.replaceState(originalState, "", originalUrl);
    }
  });

  it("reports metadata-save failures without blocking an opened view", async () => {
    vi.mocked(listSessions).mockResolvedValue([session()]);
    vi.mocked(recordSessionView).mockRejectedValue(new Error("Registry unavailable"));
    const split = vi.fn().mockReturnValue("opened");
    renderWithTheme(<ConsoleScreen sessionName="test" onBack={vi.fn()} onSplitEphemeralTab={split} />);
    const button = await screen.findByRole("button", { name: "Open terminal-only tab" });
    await waitFor(() => expect(button).toBeEnabled());
    fireEvent.click(button);
    expect(split).toHaveBeenCalledOnce();
    expect(await screen.findByRole("alert")).toHaveTextContent("View activity could not be saved: Registry unavailable");
  });

  it("keeps ephemeral sessions usable without workspace controls or hidden workspace shortcuts", async () => {
    vi.mocked(listSessions).mockResolvedValue([session()]);
    const onBack = vi.fn();
    const onBarVisibilityChange = vi.fn();
    const onSessionCopied = vi.fn();
    const onOpenWorkspaceOverview = vi.fn();
    const { container } = renderWithTheme(
      <ConsoleScreen
        sessionName="test"
        ephemeral
        workspaceName="Should stay absent"
        sessionNavigation={<div>Workspace sidebar</div>}
        workspaceLinks={<div>Workspace links</div>}
        headerNotes={<div>Workspace notes</div>}
        onBack={onBack}
        onBarVisibilityChange={onBarVisibilityChange}
        onOpenWorkspaceOverview={onOpenWorkspaceOverview}
        onSessionCopied={onSessionCopied}
        onSessionRenamed={vi.fn()}
        onSessionTerminated={vi.fn()}
        onSplitWorkspace={vi.fn()}
        onSplitEphemeralTab={vi.fn()}
        onToggleCallbackSession={vi.fn()}
        onSessionWorkspaceTransfer={vi.fn()}
        sessionHistoryBack="earlier-session"
        onNavigateSessionHistory={vi.fn()}
      />,
    );
    await waitFor(() => expect(screen.getByRole("button", { name: "Pane scrollback" })).toBeEnabled());
    expect(document.title).toBe("test - Muxdeck");
    expect(screen.getByTestId("live-terminal")).toBeVisible();
    expect(screen.getByRole("textbox", { name: "Staged input" })).toBeVisible();
    expect(screen.getByRole("button", { name: "Browse files in /work" })).toBeVisible();
    expect(screen.getByRole("button", { name: "Metadata for test" })).toBeVisible();
    expect(screen.getByRole("button", { name: "Raw terminal Page Up" })).toBeVisible();
    expect(screen.queryByText(/Workspace sidebar|Workspace links|Workspace notes/)).not.toBeInTheDocument();
    expect(screen.queryByRole("button", { name: /workspace|callback|Session tabs|Overview|Copy sibling session|Copy child session|Open terminal-only tab/i })).not.toBeInTheDocument();
    expect(screen.queryByRole("group", { name: "Sessions and workspaces navigation" })).not.toBeInTheDocument();
    expect(screen.queryByRole("group", { name: "Session navigation" })).not.toBeInTheDocument();
    expect(container.querySelector(".console-session-navigation")).toBeNull();

    for (const action of ["view-session-tabs", "view-floating-input", "view-floating-terminal", "session-copy-new"] as const) {
      act(() => { dispatchShortcutAction(action); });
    }
    fireEvent.keyDown(window, { code: "KeyS", key: "S", ctrlKey: true, shiftKey: true });
    fireEvent.keyDown(window, { code: "KeyM", key: "M", ctrlKey: true, shiftKey: true });
    expect(onBarVisibilityChange).not.toHaveBeenCalled();
    expect(onSessionCopied).not.toHaveBeenCalled();
    expect(copySession).not.toHaveBeenCalled();
    expect(onOpenWorkspaceOverview).not.toHaveBeenCalled();
    expect(screen.queryByRole("dialog", { name: "Floating staged input" })).not.toBeInTheDocument();
    expect(container.querySelector("#muxdeck-floating-terminal")).toBeNull();
    expect(container.querySelector("#muxdeck-session-terminal")).toBeNull();

    fireEvent.click(screen.getByRole("button", { name: "Enter desktop terminal focus" }));
    expect(screen.queryByRole("button", { name: /floating staged input|utility terminal|session terminal/i })).not.toBeInTheDocument();
    act(() => { dispatchShortcutAction("session-rename"); });
    expect(await screen.findByRole("dialog", { name: /rename/i })).toBeVisible();
    fireEvent.click(screen.getByRole("button", { name: "Cancel" }));
    act(() => { dispatchShortcutAction("session-end"); });
    const terminateDialog = await screen.findByRole("alertdialog", { name: "Terminate tmux session?" });
    expect(terminateDialog).toBeVisible();
    expect(terminateDialog).toHaveTextContent("Closing this browser tab instead leaves the session running.");
    expect(terminateDialog).not.toHaveTextContent(/workspace|quick tab/i);
    fireEvent.click(screen.getByRole("button", { name: "Cancel" }));
    fireEvent.click(screen.getByRole("button", { name: "Close tab" }));
    expect(onBack).toHaveBeenCalledOnce();
  });

  it("offers closing an unavailable ephemeral session without workspace navigation", async () => {
    vi.mocked(listSessions).mockResolvedValue([]);
    const onBack = vi.fn();
    renderWithTheme(
      <ConsoleScreen
        sessionName="test"
        ephemeral
        onBack={onBack}
        sessionNavigation={<div>Workspace sidebar</div>}
      />,
    );
    expect(await screen.findByText("SESSION UNAVAILABLE")).toBeVisible();
    expect(screen.queryByRole("group", { name: "Console bars" })).not.toBeInTheDocument();
    expect(screen.queryByText("Workspace sidebar")).not.toBeInTheDocument();
    expect(screen.queryByRole("button", { name: "Back to sessions" })).not.toBeInTheDocument();
    fireEvent.click(screen.getByRole("button", { name: "Close tab" }));
    expect(onBack).toHaveBeenCalledOnce();
  });

  it("creates a focused session copy from the desktop header and exact shortcut", async () => {
    const firstCreation = deferred<{ name: string; id: string }>();
    const onSessionCopied = vi.fn();
    vi.mocked(listSessions).mockResolvedValue([session()]);
    vi.mocked(copySession)
      .mockReturnValueOnce(firstCreation.promise)
      .mockResolvedValueOnce({ name: "test_2", id: "$3" });
    renderWithTheme(
      <ConsoleScreen
        sessionName="test"
        onBack={vi.fn()}
        onSessionCopied={onSessionCopied}
      />,
    );

    await screen.findByRole("heading", { name: "test" });
    const copyNew = screen.getByRole("button", { name: "Copy sibling session" });
    expect(copyNew).toHaveAttribute("aria-keyshortcuts", "Control+Shift+M");
    expect(copyNew).toHaveAttribute(
      "title",
      "Create and open a fresh same-level session in this pane's working directory (Ctrl+Shift+M)",
    );

    fireEvent.click(copyNew);
    expect(copySession).toHaveBeenCalledWith("test", "$1", "dark", "sibling");
    expect(screen.getByRole("button", { name: "Copy sibling session" })).toBeDisabled();
    expect(screen.getByRole("button", { name: "Copy child session" })).toBeDisabled();
    expect(screen.getByRole("group", { name: "Copy" })).toHaveTextContent("Creating...");
    expect(fireEvent.keyDown(window, {
      code: "KeyM",
      key: "N",
      ctrlKey: true,
      shiftKey: true,
    })).toBe(false);
    expect(copySession).toHaveBeenCalledTimes(1);

    await act(async () => firstCreation.resolve({ name: "test_1", id: "$2" }));
    expect(onSessionCopied).toHaveBeenCalledWith("test", "test_1", "$2");

    expect(fireEvent.keyDown(window, {
      code: "KeyM",
      key: "N",
      ctrlKey: true,
      shiftKey: true,
      altKey: true,
    })).toBe(true);
    expect(copySession).toHaveBeenCalledTimes(1);

    expect(fireEvent.keyDown(window, {
      code: "KeyM",
      key: "N",
      ctrlKey: true,
      shiftKey: true,
    })).toBe(false);
    await waitFor(() => expect(onSessionCopied).toHaveBeenLastCalledWith(
      "test",
      "test_2",
      "$3",
    ));
    expect(fireEvent.keyDown(window, {
      code: "KeyM",
      key: "N",
      ctrlKey: true,
      shiftKey: true,
      repeat: true,
    })).toBe(false);
    expect(copySession).toHaveBeenCalledTimes(2);
  });

  it("copies a nested child directly without duplicate creation and keeps later sibling copies at the same level", async () => {
    const childCreation = deferred<{ name: string; id: string }>();
    const onSessionCopied = vi.fn();
    vi.mocked(listSessions).mockResolvedValue([session()]);
    vi.mocked(copySession)
      .mockReturnValueOnce(childCreation.promise)
      .mockResolvedValueOnce({ name: "test_2", id: "$3" });
    renderWithTheme(<ConsoleScreen sessionName="test" onBack={vi.fn()} onSessionCopied={onSessionCopied} />);

    await screen.findByRole("heading", { name: "test" });
    const group = screen.getByRole("group", { name: "Copy" });
    const sibling = within(group).getByRole("button", { name: "Copy sibling session" });
    const child = within(group).getByRole("button", { name: "Copy child session" });
    expect(sibling).toHaveTextContent("Sibling");
    expect(child).toHaveTextContent("Child");
    expect(child).toHaveAttribute("title", "Create and open a fresh session in this pane's working directory, indented under this session");
    expect(child).not.toHaveAttribute("aria-keyshortcuts");
    expect(sibling.nextElementSibling).toBe(child);
    fireEvent.click(child);

    expect(copySession).toHaveBeenCalledExactlyOnceWith("test", "$1", "dark", "child");
    expect(child).toBeDisabled();
    expect(sibling).toBeDisabled();
    expect(group).toHaveTextContent("Creating...");
    expect(group).toHaveAttribute("aria-busy", "true");
    fireEvent.click(child);
    fireEvent.click(sibling);
    fireEvent.keyDown(window, { code: "KeyM", key: "M", ctrlKey: true, shiftKey: true });
    expect(copySession).toHaveBeenCalledTimes(1);

    await act(async () => childCreation.resolve({ name: "test_1", id: "$2" }));
    expect(onSessionCopied).toHaveBeenCalledExactlyOnceWith("test", "test_1", "$2", "child");
    expect(child).toBeEnabled();
    expect(sibling).toBeEnabled();
    expect(group).toHaveAttribute("aria-busy", "false");
    fireEvent.click(sibling);
    await waitFor(() => expect(onSessionCopied).toHaveBeenLastCalledWith("test", "test_2", "$3"));
  });

  it("offers both copy actions directly in All console controls", async () => {
    const onSessionCopied = vi.fn();
    vi.mocked(listSessions).mockResolvedValue([session()]);
    vi.mocked(copySession).mockResolvedValue({ name: "test_1", id: "$2" });
    const view = renderWithTheme(<ConsoleScreen sessionName="test" onBack={vi.fn()} onSessionCopied={onSessionCopied} />);

    await screen.findByRole("heading", { name: "test" });
    layOutHeader(view.container, [screen.getByRole("button", { name: "Pane scrollback" })]);
    fireEvent.click(await screen.findByRole("button", { name: /Show all console controls/ }), { detail: 1 });
    const tray = screen.getByRole("group", { name: "All console controls" });
    const group = within(tray).getByRole("group", { name: "Copy" });
    const sibling = within(group).getByRole("button", { name: "Copy sibling session" });
    const child = within(group).getByRole("button", { name: "Copy child session" });
    expect(sibling).toHaveTextContent("Sibling");
    expect(child).toHaveTextContent("Child");
    expect(sibling.nextElementSibling).toBe(child);
    fireEvent.pointerDown(child);
    expect(tray).toBeInTheDocument();
    fireEvent.click(child);
    await waitFor(() => expect(onSessionCopied).toHaveBeenCalledExactlyOnceWith("test", "test_1", "$2", "child"));
  });

  it.each(["sibling", "child"])("keeps Copy New %s failures on the source session for dismissal", async (placement) => {
    vi.mocked(listSessions).mockResolvedValue([session()]);
    vi.mocked(copySession).mockRejectedValue(new Error("source directory is gone"));
    renderWithTheme(
      <ConsoleScreen
        sessionName="test"
        onBack={vi.fn()}
        onSessionCopied={vi.fn()}
      />,
    );

    await screen.findByRole("heading", { name: "test" });
    fireEvent.click(screen.getByRole("button", { name: `Copy ${placement} session` }));

    const error = await screen.findByRole("alert");
    expect(error).toHaveTextContent("Copy New failed: source directory is gone");
    expect(screen.getByRole("button", { name: "Copy sibling session" })).toBeEnabled();
    expect(screen.getByRole("button", { name: "Copy child session" })).toBeEnabled();
    fireEvent.click(within(error).getByRole("button", { name: "Dismiss" }));
    expect(screen.queryByRole("alert")).not.toBeInTheDocument();
  });

  it.each([false, true])("opens snippet search with the exact shortcut in focus mode %s without terminal input", async (focusMode) => {
    vi.mocked(listSessions).mockResolvedValue([session()]);
    renderWithTheme(<ConsoleScreen sessionName="test" onBack={vi.fn()} />);
    await screen.findByRole("heading", { name: "test" });
    if (focusMode) act(() => dispatchShortcutAction("view-terminal-focus"));

    const terminal = screen.getByTestId("live-terminal");
    const leakedKeyDown = vi.fn();
    terminal.addEventListener("keydown", leakedKeyDown);
    const chord = { code: "KeyI", key: "I", ctrlKey: true, shiftKey: true };
    fireEvent.keyDown(terminal, { ...chord, shiftKey: false });
    expect(screen.queryByRole("dialog", { name: "Choose a snippet" })).not.toBeInTheDocument();
    leakedKeyDown.mockClear();

    expect(fireEvent.keyDown(terminal, chord)).toBe(false);
    expect(await screen.findByRole("dialog", { name: "Choose a snippet" })).toBeVisible();
    await waitFor(() => expect(screen.getByRole("searchbox", { name: "Search all snippets" })).toHaveFocus());
    expect(leakedKeyDown).not.toHaveBeenCalled();
    expect(liveTerminalHandle.send).not.toHaveBeenCalled();
    expect(liveTerminalHandle.submit).not.toHaveBeenCalled();
    fireEvent.keyDown(window, { key: "Escape" });
    expect(screen.queryByRole("dialog", { name: "Choose a snippet" })).not.toBeInTheDocument();
    act(() => dispatchShortcutAction("input-insert-snippet"));
    expect(await screen.findByRole("dialog", { name: "Choose a snippet" })).toBeVisible();
    terminal.removeEventListener("keydown", leakedKeyDown);
  });

  it("dispatches snippet insertion only to the active embedded console", async () => {
    const first = session(null, "first");
    const second = session(null, "second");
    vi.mocked(listSessions).mockResolvedValue([first, second]);
    renderWithTheme(<>
      <ConsoleScreen
        sessionName="first"
        sessionSnapshot={first}
        embedded
        instanceId="first"
        keyboardShortcutsEnabled={false}
        onBack={vi.fn()}
      />
      <ConsoleScreen
        sessionName="second"
        sessionSnapshot={second}
        embedded
        instanceId="second"
        onBack={vi.fn()}
      />
    </>);
    act(() => dispatchShortcutAction("input-insert-snippet"));
    await screen.findByRole("searchbox", { name: "Search all snippets" });
    expect(screen.getAllByRole("dialog", { name: "Choose a snippet" })).toHaveLength(1);
    expect(getSnippetTree).toHaveBeenCalledOnce();
    expect(liveTerminalHandle.send).not.toHaveBeenCalled();
  });

  it("inserts snippets from the staged composer at the current selection without sending", async () => {
    vi.mocked(listSessions).mockResolvedValue([session()]);
    vi.mocked(getSnippetTree).mockResolvedValue({
      revision: 1,
      tree: [{ id: "continue", type: "snippet", name: "Continue", text: "continue from here" }],
    });
    renderWithTheme(<ConsoleScreen sessionName="test" onBack={vi.fn()} />);

    await screen.findByRole("heading", { name: "test" });
    const textarea = screen.getByRole("textbox", { name: "Staged input" }) as HTMLTextAreaElement;
    const snippetButton = screen.getByRole("button", {
      name: "Insert snippet into staged input",
    });
    fireEvent.input(textarea, { target: { value: "alpha omega" } });
    textarea.focus();
    textarea.setSelectionRange(6, 11);
    fireEvent.mouseDown(snippetButton);
    fireEvent.click(snippetButton);
    fireEvent.click(await screen.findByRole("button", { name: "Preview snippet Continue" }));
    fireEvent.click(screen.getByRole("button", { name: "Insert" }));

    await waitFor(() => expect(screen.getByRole("textbox", { name: "Staged input" }))
      .toHaveValue("alpha continue from here"));
    expect(screen.getByRole("textbox", { name: "Staged input" })).toHaveFocus();
    expect(liveTerminalHandle.submit).not.toHaveBeenCalled();
  });

  it("sends only the selected snippet and keeps the picker open when delivery is unconfirmed", async () => {
    const text = "  continue from here\nKeep this line.\n";
    vi.mocked(listSessions).mockResolvedValue([session()]);
    vi.mocked(getSnippetTree).mockResolvedValue({
      revision: 1,
      tree: [{ id: "continue", type: "snippet", name: "Continue", text }],
    });
    const delivery = deferred<boolean>();
    liveTerminalHandle.submit.mockReturnValueOnce(delivery.promise);
    renderWithTheme(<ConsoleScreen sessionName="test" onBack={vi.fn()} />);

    await screen.findByRole("heading", { name: "test" });
    const input = screen.getByRole("textbox", { name: "Staged input" });
    fireEvent.input(input, { target: { value: "An existing draft" } });
    fireEvent.click(screen.getByRole("button", { name: "Insert snippet into staged input" }));
    fireEvent.click(await screen.findByRole("button", { name: "Preview snippet Continue" }));
    const send = screen.getByRole("button", { name: "Send to session" });
    expect(send).toBeDisabled();
    expect(liveTerminalHandle.submit).not.toHaveBeenCalled();

    act(() => liveTerminalState.onStateChange?.("live"));
    fireEvent.click(send);
    expect(send).toBeDisabled();
    expect(liveTerminalHandle.submit).toHaveBeenCalledExactlyOnceWith(text, "enter");
    await act(async () => delivery.resolve(false));

    expect(screen.getByRole("alert")).toHaveTextContent("Delivery was not confirmed.");
    expect(send).toBeEnabled();
    expect(input).toHaveValue("An existing draft");
  });

  it("reveals and focuses a hidden staged input after inserting a snippet", async () => {
    vi.mocked(listSessions).mockResolvedValue([session()]);
    vi.mocked(getSnippetTree).mockResolvedValue({
      revision: 1,
      tree: [{ id: "continue", type: "snippet", name: "Continue", text: "continue from here" }],
    });
    renderWithTheme(<ConsoleScreen sessionName="test" onBack={vi.fn()} />);

    await screen.findByRole("heading", { name: "test" });
    const inputToggle = screen.getByRole("button", { name: "Staged input" });
    fireEvent.click(inputToggle);
    expect(inputToggle).not.toBePressed();
    expect(screen.queryByRole("textbox", { name: "Staged input" })).not.toBeInTheDocument();

    fireEvent.click(screen.getByRole("button", { name: "Open snippets" }));
    fireEvent.click(await screen.findByRole("button", { name: "Preview snippet Continue" }));
    fireEvent.click(screen.getByRole("button", { name: "Insert" }));

    await waitFor(() => expect(inputToggle).toBePressed());
    const textarea = screen.getByRole("textbox", { name: "Staged input" });
    expect(textarea).toHaveValue("continue from here");
    await waitFor(() => expect(textarea).toHaveFocus());
  });

  it("updates the human title from the bottom shortcut bar", async () => {
    vi.mocked(listSessions).mockResolvedValue([session()]);
    vi.mocked(updateSessionTitle).mockResolvedValue("Mobile work");
    const onSessionUpdate = vi.fn();
    renderWithTheme(
      <ConsoleScreen
        sessionName="test"
        onBack={vi.fn()}
        onSessionUpdate={onSessionUpdate}
      />,
    );

    await screen.findByRole("heading", { name: "test" });
    fireEvent.click(screen.getByRole("button", { name: "Edit title and tags" }));
    fireEvent.change(screen.getByRole("textbox", { name: "Human title" }), {
      target: { value: "Mobile work" },
    });
    fireEvent.click(screen.getByRole("button", { name: "Save details" }));

    await waitFor(() => expect(updateSessionTitle).toHaveBeenCalledWith("test", "Mobile work"));
    expect(onSessionUpdate).toHaveBeenCalledWith(expect.objectContaining({
      name: "test",
      customTitle: "Mobile work",
    }));
    expect(await screen.findByRole("heading", { name: "Mobile work" })).toBeVisible();
    expect(screen.getByText("test", { exact: true })).toBeVisible();
    expect(screen.getByRole("button", { name: "Browse files in /work" })).toHaveTextContent(/^\/work$/);
    expect(document.title).toBe("Mobile work - Muxdeck");
    expect(screen.queryByRole("dialog", { name: "Edit title and tags" }))
      .not.toBeInTheDocument();
    expect(renameSession).not.toHaveBeenCalled();
  });

  it("updates session tags from the bottom details control", async () => {
    vi.mocked(listSessions).mockResolvedValue([{ ...session(), tags: ["review"] }]);
    vi.mocked(updateSessionTags).mockResolvedValue(["review", "urgent"]);
    const onSessionUpdate = vi.fn();
    renderWithTheme(
      <ConsoleScreen
        sessionName="test"
        onBack={vi.fn()}
        onSessionUpdate={onSessionUpdate}
      />,
    );

    await screen.findByRole("heading", { name: "test" });
    fireEvent.click(screen.getByRole("button", { name: "Edit title and tags" }));
    expect(screen.getByRole("checkbox", { name: "Review" })).toBeChecked();
    fireEvent.click(screen.getByRole("checkbox", { name: "Urgent" }));
    fireEvent.click(screen.getByRole("button", { name: "Save details" }));

    await waitFor(() => expect(updateSessionTags).toHaveBeenCalledWith(
      "test",
      ["review", "urgent"],
    ));
    expect(updateSessionTitle).not.toHaveBeenCalled();
    expect(onSessionUpdate).toHaveBeenCalledWith(expect.objectContaining({
      name: "test",
      tags: ["review", "urgent"],
    }));
  });

  it("atomically updates title and tags from the details control", async () => {
    vi.mocked(listSessions).mockResolvedValue([{ ...session(), tags: ["review"] }]);
    vi.mocked(updateSessionDetails).mockResolvedValue({
      customTitle: "Release review",
      tags: ["review", "urgent"],
    });
    const onSessionUpdate = vi.fn();
    renderWithTheme(
      <ConsoleScreen
        sessionName="test"
        onBack={vi.fn()}
        onSessionUpdate={onSessionUpdate}
      />,
    );

    await screen.findByRole("heading", { name: "test" });
    fireEvent.click(screen.getByRole("button", { name: "Edit title and tags" }));
    fireEvent.change(screen.getByRole("textbox", { name: "Human title" }), {
      target: { value: "Release review" },
    });
    fireEvent.click(screen.getByRole("checkbox", { name: "Urgent" }));
    fireEvent.click(screen.getByRole("button", { name: "Save details" }));

    await waitFor(() => expect(updateSessionDetails).toHaveBeenCalledWith(
      "test",
      "Release review",
      ["review", "urgent"],
    ));
    expect(updateSessionTitle).not.toHaveBeenCalled();
    expect(updateSessionTags).not.toHaveBeenCalled();
    expect(onSessionUpdate).toHaveBeenCalledWith(expect.objectContaining({
      customTitle: "Release review",
      tags: ["review", "urgent"],
    }));
  });

  it("clears the human title without renaming the tmux session", async () => {
    vi.mocked(listSessions).mockResolvedValue([session("Old label")]);
    vi.mocked(updateSessionTitle).mockResolvedValue(null);
    renderWithTheme(<ConsoleScreen sessionName="test" onBack={vi.fn()} />);

    await screen.findByRole("heading", { name: "Old label" });
    fireEvent.click(screen.getByRole("button", { name: "Edit title and tags" }));
    const titleDialog = screen.getByRole("dialog", { name: "Edit title and tags" });
    fireEvent.click(within(titleDialog).getByRole("button", { name: "Clear title" }));
    fireEvent.click(screen.getByRole("button", { name: "Save details" }));

    await waitFor(() => expect(updateSessionTitle).toHaveBeenCalledWith("test", ""));
    expect(await screen.findByRole("heading", { name: "test" })).toBeVisible();
    expect(document.title).toBe("test - Muxdeck");
    expect(renameSession).not.toHaveBeenCalled();
  });

  it("renames the native tmux session without changing its display title", async () => {
    vi.mocked(listSessions).mockResolvedValue([session("Display alias")]);
    vi.mocked(renameSession).mockResolvedValue({
      previousSession: "test",
      session: "  renamed/session  ",
      warnings: [],
    });
    const onSessionRenamed = vi.fn();
    const onSessionUpdate = vi.fn();
    renderWithTheme(
      <ConsoleScreen
        sessionName="test"
        onBack={vi.fn()}
        onSessionRenamed={onSessionRenamed}
        onSessionUpdate={onSessionUpdate}
      />,
    );

    await screen.findByRole("heading", { name: "Display alias" });
    const aliasButton = screen.getByRole("button", { name: "Edit title and tags" });
    const renameButton = screen.getByRole("button", { name: "Rename tmux session" });
    await waitFor(() => expect(renameButton).toBeEnabled());
    expect(aliasButton).toBeEnabled();
    expect(renameButton).toHaveAttribute("aria-keyshortcuts", "Control+Shift+R");
    expect(renameButton).toHaveAttribute("title", expect.stringContaining("Ctrl+Shift+R"));

    expect(fireEvent.keyDown(window, {
      code: "KeyR",
      key: "R",
      ctrlKey: true,
      shiftKey: true,
    })).toBe(false);
    const dialog = screen.getByRole("dialog", { name: "Rename tmux session" });
    expect(within(dialog).getByRole("textbox", { name: "Native tmux name" }))
      .toHaveValue("test");
    expect(within(dialog).getByRole("textbox", { name: "Muxdeck title" }))
      .toHaveValue("Display alias");
    expect(screen.queryByRole("dialog", { name: "Edit title and tags" }))
      .not.toBeInTheDocument();
    expect(fireEvent.keyDown(window, {
      code: "KeyR",
      key: "R",
      ctrlKey: true,
      shiftKey: true,
    })).toBe(true);

    fireEvent.change(within(dialog).getByRole("textbox", { name: "Native tmux name" }), {
      target: { value: "  renamed/session  " },
    });
    fireEvent.click(within(dialog).getByRole("button", { name: "Rename session" }));

    await waitFor(() => expect(renameSession)
      .toHaveBeenCalledWith("test", "  renamed/session  "));
    expect(onSessionRenamed)
      .toHaveBeenCalledWith("test", "  renamed/session  ", "$1", []);
    expect(onSessionUpdate).not.toHaveBeenCalled();
    expect(updateSessionTitle).not.toHaveBeenCalled();
    expect(screen.queryByRole("dialog", { name: "Rename tmux session" }))
      .not.toBeInTheDocument();
  });

  it("runs session commands dispatched from the configurable shortcut window", async () => {
    vi.mocked(listSessions).mockResolvedValue([session("Display alias")]);
    // Settle the async session lookup and its shortcut listener before dispatch.
    await act(async () => {
      renderWithTheme(
        <ConsoleScreen
          sessionName="test"
          onBack={vi.fn()}
          onSessionRenamed={vi.fn()}
          onSessionTerminated={vi.fn(async () => {})}
        />,
      );
    });

    await screen.findByRole("heading", { name: "Display alias" });
    act(() => dispatchShortcutAction("session-rename"));
    expect(screen.getByRole("dialog", { name: "Rename tmux session" })).toBeVisible();
    fireEvent.keyDown(window, { key: "Escape" });

    act(() => dispatchShortcutAction("session-end"));
    expect(screen.getByRole("alertdialog", { name: "Terminate tmux session?" }))
      .toBeVisible();
  });

  it("offers guarded termination from the bottom controls without requiring a live PTY", async () => {
    vi.mocked(listSessions).mockResolvedValue([session("Display alias")]);
    const onSessionTerminated = vi.fn(async () => {});
    renderWithTheme(
      <ConsoleScreen
        sessionName="test"
        onBack={vi.fn()}
        onSessionTerminated={onSessionTerminated}
      />,
    );

    await screen.findByRole("heading", { name: "Display alias" });
    const shortcuts = screen.getByRole("group", { name: "Terminal input shortcuts" });
    const endButton = within(shortcuts).getByRole("button", {
      name: "Terminate tmux session",
    });
    expect(endButton).toBeEnabled();
    expect(endButton).toHaveTextContent("End");
    expect(within(screen.getByRole("navigation", { name: "Terminal view controls" }))
      .getByRole("button", { name: "Terminate tmux session" })).toBeEnabled();

    fireEvent.click(endButton);
    const confirmation = screen.getByRole("alertdialog", {
      name: "Terminate tmux session?",
    });
    expect(confirmation).toHaveTextContent("Display alias");
    expect(confirmation).toHaveTextContent("test");
    expect(onSessionTerminated).not.toHaveBeenCalled();
    fireEvent.click(within(confirmation).getByRole("button", {
      name: "Terminate session",
    }));

    await waitFor(() => expect(onSessionTerminated)
      .toHaveBeenCalledWith("test", "$1", 1, 10, 100));
    await waitFor(() => expect(screen.queryByRole("alertdialog")).not.toBeInTheDocument());
  });

  it("keeps an open termination confirmation bound to its original tmux ID", async () => {
    vi.useFakeTimers();
    try {
      const replacement = { ...session("Replacement alias"), serverStarted: 20 };
      vi.mocked(listSessions)
        .mockResolvedValueOnce([session("Original alias")])
        .mockResolvedValue([replacement]);
      const onSessionTerminated = vi.fn(async () => {});
      renderWithTheme(
        <ConsoleScreen
          sessionName="test"
          onBack={vi.fn()}
          onSessionTerminated={onSessionTerminated}
        />,
      );

      await act(async () => { await Promise.resolve(); });
      fireEvent.click(within(screen.getByRole("group", {
        name: "Terminal input shortcuts",
      })).getByRole("button", { name: "Terminate tmux session" }));
      const confirmation = screen.getByRole("alertdialog", {
        name: "Terminate tmux session?",
      });
      expect(confirmation).toHaveTextContent("Original alias");

      await act(async () => { await vi.advanceTimersByTimeAsync(5000); });

      expect(screen.getByRole("heading", { name: "Replacement alias" })).toBeVisible();
      expect(confirmation).toHaveTextContent("Original alias");
      expect(confirmation).not.toHaveTextContent("Replacement alias");
      await act(async () => {
        fireEvent.click(within(confirmation).getByRole("button", {
          name: "Terminate session",
        }));
        await Promise.resolve();
      });

      expect(onSessionTerminated).toHaveBeenCalledWith("test", "$1", 1, 10, 100);
      expect(onSessionTerminated)
        .not.toHaveBeenCalledWith("test", "$1", 1, 20, 100);
    } finally {
      vi.useRealTimers();
    }
  });

  it("captures the staged draft before a slow rename can switch to another session", async () => {
    const pendingRename = deferred<Awaited<ReturnType<typeof renameSession>>>();
    vi.mocked(listSessions).mockResolvedValue([session()]);
    vi.mocked(renameSession).mockReturnValue(pendingRename.promise);
    const onSessionRenamed = vi.fn();
    const storageSet = vi.spyOn(Storage.prototype, "setItem").mockImplementation(() => {
      throw new DOMException("Storage is unavailable", "QuotaExceededError");
    });
    const view = renderWithTheme(
      <ConsoleScreen
        sessionName="test"
        onBack={vi.fn()}
        onSessionRenamed={onSessionRenamed}
      />,
    );

    await screen.findByRole("heading", { name: "test" });
    fireEvent.input(screen.getByRole("textbox", { name: "Staged input" }), {
      target: { value: "draft belonging to the renamed session" },
    });
    const renameButton = screen.getByRole("button", { name: "Rename tmux session" });
    await waitFor(() => expect(renameButton).toBeEnabled());
    fireEvent.click(renameButton);
    fireEvent.change(screen.getByRole("textbox", { name: "Native tmux name" }), {
      target: { value: "renamed-session" },
    });
    fireEvent.click(screen.getByRole("button", { name: "Rename session" }));
    await waitFor(() => expect(renameSession)
      .toHaveBeenCalledWith("test", "renamed-session"));

    vi.mocked(listSessions).mockResolvedValue([session(null, "other-session")]);
    view.rerender(
      <ThemeProvider>
        <ConsoleScreen
          sessionName="other-session"
          onBack={vi.fn()}
          onSessionRenamed={onSessionRenamed}
        />
      </ThemeProvider>,
    );
    const otherDraft = screen.getByRole("textbox", { name: "Staged input" });
    fireEvent.input(otherDraft, {
      target: { value: "draft belonging to the newly active session" },
    });

    await act(async () => {
      pendingRename.resolve({
        previousSession: "test",
        session: "renamed-session",
        warnings: [],
      });
      await pendingRename.promise;
    });
    await waitFor(() => expect(onSessionRenamed)
      .toHaveBeenCalledWith("test", "renamed-session", "$1", []));

    vi.mocked(listSessions).mockResolvedValue([session(null, "renamed-session")]);
    view.rerender(
      <ThemeProvider>
        <ConsoleScreen
          sessionName="renamed-session"
          onBack={vi.fn()}
          onSessionRenamed={onSessionRenamed}
        />
      </ThemeProvider>,
    );
    await waitFor(() => expect(screen.getByRole("textbox", { name: "Staged input" }))
      .toHaveValue("draft belonging to the renamed session"));
    expect(screen.getByText(/could not be saved on this device/i)).toBeVisible();
    storageSet.mockRestore();
  });

  it("forwards rename warnings and renders the App-owned notice after routing", async () => {
    vi.mocked(listSessions).mockResolvedValue([session("Display alias")]);
    vi.mocked(renameSession).mockResolvedValue({
      previousSession: "test",
      session: "renamed-session",
      warnings: ["Queued memoranda could not be migrated."],
    });
    const onSessionRenamed = vi.fn();
    const onDismissRenameWarning = vi.fn();
    const view = renderWithTheme(
      <ConsoleScreen
        sessionName="test"
        onBack={vi.fn()}
        onSessionRenamed={onSessionRenamed}
      />,
    );

    await screen.findByRole("heading", { name: "Display alias" });
    const renameButton = screen.getByRole("button", { name: "Rename tmux session" });
    await waitFor(() => expect(renameButton).toBeEnabled());
    fireEvent.click(renameButton);
    fireEvent.change(screen.getByRole("textbox", { name: "Native tmux name" }), {
      target: { value: "renamed-session" },
    });
    fireEvent.click(screen.getByRole("button", { name: "Rename session" }));

    await waitFor(() => expect(onSessionRenamed)
      .toHaveBeenCalledWith(
        "test",
        "renamed-session",
        "$1",
        ["Queued memoranda could not be migrated."],
      ));
    expect(screen.queryByRole("alert")).not.toBeInTheDocument();

    vi.mocked(listSessions).mockResolvedValue([
      session("Display alias", "renamed-session"),
    ]);
    view.rerender(
      <ThemeProvider>
        <ConsoleScreen
          sessionName="renamed-session"
          onBack={vi.fn()}
          onSessionRenamed={onSessionRenamed}
          renameWarning={{
            sessionId: "$1",
            sessionName: "renamed-session",
            messages: ["Queued memoranda could not be migrated."],
          }}
          onDismissRenameWarning={onDismissRenameWarning}
        />
      </ThemeProvider>,
    );

    const warning = await screen.findByRole("status");
    expect(warning).toHaveTextContent("Tmux session renamed with warnings");
    expect(warning).toHaveTextContent("Queued memoranda could not be migrated.");
    fireEvent.click(within(warning).getByRole("button", {
      name: "Dismiss rename warning",
    }));
    expect(onDismissRenameWarning).toHaveBeenCalledWith("$1");

    view.rerender(
      <ThemeProvider>
        <ConsoleScreen
          sessionName="renamed-session"
          onBack={vi.fn()}
          onSessionRenamed={onSessionRenamed}
        />
      </ThemeProvider>,
    );
    expect(screen.queryByRole("status")).not.toBeInTheDocument();
  });

  it("keeps the native rename dialog open when the API rejects the name", async () => {
    vi.mocked(listSessions).mockResolvedValue([session("Display alias")]);
    vi.mocked(renameSession).mockRejectedValue(new Error("session name already exists"));
    const onSessionRenamed = vi.fn();
    renderWithTheme(
      <ConsoleScreen
        sessionName="test"
        onBack={vi.fn()}
        onSessionRenamed={onSessionRenamed}
      />,
    );

    await screen.findByRole("heading", { name: "Display alias" });
    const renameButton = screen.getByRole("button", { name: "Rename tmux session" });
    await waitFor(() => expect(renameButton).toBeEnabled());
    fireEvent.click(renameButton);
    fireEvent.change(screen.getByRole("textbox", { name: "Native tmux name" }), {
      target: { value: "occupied" },
    });
    fireEvent.click(screen.getByRole("button", { name: "Rename session" }));

    expect(await screen.findByRole("alert")).toHaveTextContent("session name already exists");
    expect(screen.getByRole("dialog", { name: "Rename tmux session" })).toBeVisible();
    expect(screen.getByRole("textbox", { name: "Native tmux name" })).toHaveValue("occupied");
    expect(screen.getByRole("button", { name: "Rename session" })).toBeEnabled();
    expect(onSessionRenamed).not.toHaveBeenCalled();
    expect(updateSessionTitle).not.toHaveBeenCalled();
  });

  it("removes a queued memorandum after its unchanged staged input is acknowledged", async () => {
    const queuedMemo = {
      id: "memo-1",
      text: "Review the latest test failure",
      state: "queued" as const,
      createdAt: 1_700_000_000_000,
      updatedAt: 1_700_000_000_000,
      position: 0,
    };
    const loadedSession = { ...session(), memorandumCount: 1, queuedMessageCount: 1 };
    const onSessionUpdate = vi.fn();
    vi.mocked(listSessions).mockResolvedValue([loadedSession]);
    vi.mocked(listQueuedMessages).mockResolvedValue({
      session: "test",
      messages: [queuedMemo],
    });
    vi.mocked(updateQueuedMessage).mockResolvedValue({ ...queuedMemo, state: "note" });
    vi.mocked(deleteQueuedMessage).mockResolvedValue(undefined);
    liveTerminalHandle.submit.mockResolvedValue(true);
    renderWithTheme(
      <ConsoleScreen
        sessionName="test"
        onBack={vi.fn()}
        onSessionUpdate={onSessionUpdate}
      />,
    );

    await screen.findByRole("heading", { name: "test" });
    act(() => liveTerminalState.onStateChange?.("live"));
    fireEvent.click(screen.getByRole("button", { name: "Open memoranda, 1 queued" }));
    expect(await screen.findByText("Review the latest test failure")).toBeVisible();
    fireEvent.click(screen.getByRole("button", { name: "Stage" }));

    await waitFor(() => expect(screen.queryByRole("dialog", { name: "Memo" })).not.toBeInTheDocument());
    expect(screen.getByRole("textbox", { name: "Staged input" })).toHaveValue("Review the latest test failure");
    expect(updateQueuedMessage).toHaveBeenCalledWith("test", "memo-1", { state: "note" });

    fireEvent.click(screen.getByRole("button", { name: "Send + Enter" }));

    await waitFor(() => expect(liveTerminalHandle.submit).toHaveBeenCalledWith(
      queuedMemo.text,
      "enter",
    ));
    await waitFor(() => expect(deleteQueuedMessage).toHaveBeenCalledWith("test", "memo-1"));
    expect(screen.getByRole("textbox", { name: "Staged input" })).toHaveValue("");
    expect(onSessionUpdate).toHaveBeenLastCalledWith({
      ...loadedSession,
      memorandumCount: 0,
      queuedMessageCount: 0,
    });
  });

  it("queues staged input without a live PTY and updates the memo count immediately", async () => {
    const loadedSession = { ...session(), memorandumCount: 2, queuedMessageCount: 2 };
    const onSessionUpdate = vi.fn();
    vi.mocked(listSessions).mockResolvedValue([loadedSession]);
    vi.mocked(createQueuedMessage).mockResolvedValue({
      id: "memo-3",
      text: "  keep this for later\n",
      state: "queued",
      createdAt: 1_700_000_000_000,
      updatedAt: 1_700_000_000_000,
      position: 2,
    });
    renderWithTheme(
      <ConsoleScreen
        sessionName="test"
        onBack={vi.fn()}
        onSessionUpdate={onSessionUpdate}
      />,
    );

    await screen.findByRole("heading", { name: "test" });
    const textarea = screen.getByRole("textbox", { name: "Staged input" });
    fireEvent.input(textarea, { target: { value: "  keep this for later\n" } });
    const addButton = screen.getByRole("button", { name: "Queue in memo" });
    expect(addButton).toBeEnabled();
    expect(screen.getByRole("button", { name: "Send + Enter" })).toBeDisabled();

    fireEvent.click(addButton);

    await waitFor(() => expect(createQueuedMessage).toHaveBeenCalledWith(
      "test",
      "  keep this for later\n",
      "queued",
    ));
    await waitFor(() => expect(textarea).toHaveValue(""));
    const memoButton = screen.getByRole("button", { name: "Open memoranda, 3 queued" });
    expect(within(memoButton).getByText("Memo")).toBeVisible();
    expect(within(memoButton).getByText("Q 3")).toBeVisible();
    expect(onSessionUpdate).toHaveBeenCalledWith({
      ...loadedSession,
      memorandumCount: 3,
      queuedMessageCount: 3,
    });
  });
});
