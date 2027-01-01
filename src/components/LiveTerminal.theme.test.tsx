import { act, fireEvent, render, renderHook, screen, waitFor } from "@testing-library/react";
import { createRef, useLayoutEffect } from "react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { useTerminalSelection } from "../terminalSelection";
import { DARK_TERMINAL_THEME, LIGHT_TERMINAL_THEME, TERMINAL_PALETTE_THEMES } from "../terminalTheme";
import type { ThemePaletteId } from "../themePresets";
import { LiveTerminal, type LiveTerminalHandle } from "./LiveTerminal";

interface MockTerminalInstance {
  options: Record<string, unknown>;
  buffer: {
    active: {
      viewportY: number;
      baseY: number;
      getLine: (index: number) => unknown;
      getNullCell: () => unknown;
    };
  };
  cols: number;
  rows: number;
  modes: { mouseTrackingMode: string };
  selection: string;
  emitSelectionChange: () => void;
  element?: HTMLElement;
  keyHandler?: (event: KeyboardEvent) => boolean;
  emitData: (data: string) => void;
  clearSelection: ReturnType<typeof vi.fn>;
  clearTextureAtlas: ReturnType<typeof vi.fn>;
  refresh: ReturnType<typeof vi.fn>;
  scrollLines: ReturnType<typeof vi.fn>;
  write: ReturnType<typeof vi.fn>;
  dispose: ReturnType<typeof vi.fn>;
}

interface MockWebLinksAddonInstance {
  handler: (event: MouseEvent, uri: string) => void;
  options: {
    hover?: (event: MouseEvent, uri: string) => void;
    leave?: (event: MouseEvent, uri: string) => void;
  };
}

interface MockLinkProvider {
  provideLinks: (
    bufferLineNumber: number,
    callback: (links: MockProvidedLink[] | undefined) => void,
  ) => void;
}

interface MockProvidedLink {
  text: string;
  activate: (event: MouseEvent, text: string) => void;
  hover?: (event: MouseEvent, text: string) => void;
  leave?: (event: MouseEvent, text: string) => void;
}

const terminalMocks = vi.hoisted(() => ({
  instances: [] as MockTerminalInstance[],
  fit: vi.fn(),
}));

const codexThemeMocks = vi.hoisted(() => ({
  setTheme: vi.fn(),
  dispose: vi.fn(),
  attach: vi.fn(),
}));

const themeMocks = vi.hoisted(() => ({
  context: null as { theme: "dark" | "light"; palette: ThemePaletteId } | null,
}));

vi.mock("../theme", () => ({
  useOptionalTheme: () => themeMocks.context,
}));

vi.mock("../codexComposerTheme", () => ({
  attachCodexComposerTheme: (terminal: unknown, theme: string, background?: string) => {
    codexThemeMocks.attach(terminal, theme, background);
    return { setTheme: codexThemeMocks.setTheme, dispose: codexThemeMocks.dispose };
  },
}));

const webLinkMocks = vi.hoisted(() => ({
  instances: [] as MockWebLinksAddonInstance[],
}));

const fileLinkMocks = vi.hoisted(() => ({
  instances: [] as MockLinkProvider[],
  dispose: vi.fn(),
}));

vi.mock("@xterm/xterm", () => ({
  Terminal: class MockTerminal {
    options: Record<string, unknown>;
    cols = 80;
    rows = 24;
    modes = { bracketedPasteMode: false, mouseTrackingMode: "any" };
    selection = "";
    emitSelectionChange = () => {};
    buffer = {
      active: {
        viewportY: 0,
        baseY: 0,
        getLine: () => undefined,
        getNullCell: () => ({ getChars: () => "", getWidth: () => 1 }),
      },
    };
    element: HTMLElement | undefined;
    keyHandler: ((event: KeyboardEvent) => boolean) | undefined;
    private dataHandler: ((data: string) => void) | undefined;

    constructor(options: Record<string, unknown>) {
      this.options = { ...options };
      terminalMocks.instances.push(this);
    }

    loadAddon() {}
    registerLinkProvider(provider: MockLinkProvider) {
      fileLinkMocks.instances.push(provider);
      return { dispose: fileLinkMocks.dispose };
    }
    open(parent: HTMLElement) {
      this.element = document.createElement("div");
      this.element.className = "xterm";
      const screen = document.createElement("div");
      screen.className = "xterm-screen";
      this.element.append(screen);
      parent.append(this.element);
    }
    write = vi.fn();
    writeln() {}
    paste() {}
    focus() {}
    scrollToBottom() {}
    scrollLines = vi.fn();
    clearSelection = vi.fn();
    clearTextureAtlas = vi.fn();
    refresh = vi.fn();
    dispose = vi.fn();
    attachCustomKeyEventHandler = vi.fn((handler: (event: KeyboardEvent) => boolean) => {
      this.keyHandler = handler;
    });
    emitData(data: string) { this.dataHandler?.(data); }
    onData(handler: (data: string) => void) {
      this.dataHandler = handler;
      return { dispose: vi.fn() };
    }
    onScroll() { return { dispose: vi.fn() }; }
    onSelectionChange(handler: () => void) {
      this.emitSelectionChange = handler;
      return { dispose: vi.fn() };
    }
    getSelection() { return this.selection; }
    getSelectionPosition() { return undefined; }
  },
}));

vi.mock("@xterm/addon-fit", () => ({
  FitAddon: class MockFitAddon {
    fit = terminalMocks.fit;
  },
}));

vi.mock("@xterm/addon-web-links", () => ({
  WebLinksAddon: class MockWebLinksAddon {
    constructor(
      readonly handler: (event: MouseEvent, uri: string) => void,
      readonly options: MockWebLinksAddonInstance["options"],
    ) {
      webLinkMocks.instances.push(this);
    }
  },
}));

type SocketListener = (event: Event) => void;

class MockWebSocket {
  static readonly CONNECTING = 0;
  static readonly OPEN = 1;
  static readonly CLOSING = 2;
  static readonly CLOSED = 3;

  readonly send = vi.fn();
  readonly close = vi.fn();
  readyState = MockWebSocket.CONNECTING;
  binaryType: BinaryType = "blob";
  private readonly listeners = new Map<string, SocketListener[]>();

  constructor(readonly url: string) {
    socketMocks.instances.push(this);
  }

  addEventListener(type: string, listener: SocketListener) {
    const listeners = this.listeners.get(type) ?? [];
    listeners.push(listener);
    this.listeners.set(type, listeners);
  }

  emit(type: string) {
    if (type === "open") this.readyState = MockWebSocket.OPEN;
    for (const listener of this.listeners.get(type) ?? []) listener(new Event(type));
  }

  emitMessage(data: unknown) {
    const event = { data } as MessageEvent;
    for (const listener of this.listeners.get("message") ?? []) listener(event);
  }
}

const socketMocks = {
  instances: [] as MockWebSocket[],
};

class MockResizeObserver {
  constructor(private readonly callback: ResizeObserverCallback) {
    resizeObserverMocks.instances.push(this);
  }

  observe = vi.fn();
  disconnect = vi.fn();

  emit() {
    this.callback([], this as unknown as ResizeObserver);
  }
}

const resizeObserverMocks = {
  instances: [] as MockResizeObserver[],
};

const callbacks = {
  onStateChange: vi.fn(),
  onPaneChange: vi.fn(),
};

describe("LiveTerminal workspace eviction", () => {
  it("keeps stable metadata connected, uses the latest callback, and ignores exit/input/reconnect after eviction", async () => {
    vi.useFakeTimers();
    const oldEviction = vi.fn(), latestEviction = vi.fn();
    const viewer = { id: "this-tab", scope: "workspace:one", group: "linked" };
    const view = render(<LiveTerminal session="alpha" ignoreSize={false} theme="dark"
      viewer={viewer} onViewEvicted={oldEviction} {...callbacks} />);
    view.rerender(<LiveTerminal session="alpha" ignoreSize={false} theme="dark"
      viewer={{ ...viewer }} onViewEvicted={latestEviction} {...callbacks} />);
    await act(async () => { await vi.advanceTimersByTimeAsync(20); });
    expect(socketMocks.instances).toHaveLength(1);
    const socket = socketMocks.instances[0];
    expect(new URL(socket.url).searchParams.get("viewId")).toBe("this-tab");
    act(() => {
      socket.emit("open");
      socket.emitMessage(JSON.stringify({ type: "ready", paneId: "%1" }));
    });
    const sends = socket.send.mock.calls.length;
    act(() => {
      socket.emitMessage(JSON.stringify({ type: "viewEvicted" }));
      socket.emitMessage(JSON.stringify({ type: "exit" }));
      terminalMocks.instances[0].emitData("should not be sent");
      socket.emit("close");
    });
    await act(async () => { await vi.advanceTimersByTimeAsync(10_000); });
    expect(latestEviction).toHaveBeenCalledOnce();
    expect(oldEviction).not.toHaveBeenCalled();
    expect(callbacks.onStateChange).toHaveBeenLastCalledWith("disconnected");
    expect(callbacks.onStateChange).not.toHaveBeenCalledWith("ended");
    expect(socket.send).toHaveBeenCalledTimes(sends);
    expect(socketMocks.instances).toHaveLength(1);
  });
});

function setTerminalBufferLine(terminal: MockTerminalInstance, content: string) {
  const cell = {
    chars: "",
    width: 1,
    getChars() { return this.chars; },
    getWidth() { return this.width; },
  };
  terminal.buffer.active.getNullCell = () => cell;
  terminal.buffer.active.getLine = (index: number) => (index === 0 ? {
    isWrapped: false,
    length: 80,
    translateToString: () => content,
    getCell: (column: number, target: typeof cell) => {
      target.chars = content[column] || "";
      target.width = 1;
      return target;
    },
  } : undefined);
}

function LayoutPhaseProbe({
  active,
  onLayout,
}: {
  active: boolean;
  onLayout: () => void;
}) {
  useLayoutEffect(() => {
    if (active) onLayout();
  }, [active, onLayout]);
  return null;
}

beforeEach(() => {
  themeMocks.context = null;
  terminalMocks.instances.length = 0;
  terminalMocks.fit.mockClear();
  codexThemeMocks.attach.mockClear();
  codexThemeMocks.setTheme.mockClear();
  codexThemeMocks.dispose.mockClear();
  webLinkMocks.instances.length = 0;
  fileLinkMocks.instances.length = 0;
  fileLinkMocks.dispose.mockClear();
  socketMocks.instances.length = 0;
  resizeObserverMocks.instances.length = 0;
  callbacks.onStateChange.mockClear();
  callbacks.onPaneChange.mockClear();
  vi.stubGlobal("WebSocket", MockWebSocket);
  vi.stubGlobal("ResizeObserver", MockResizeObserver);
  vi.stubGlobal("requestAnimationFrame", (callback: FrameRequestCallback) => {
    callback(0);
    return 1;
  });
  vi.stubGlobal("cancelAnimationFrame", vi.fn());
});

afterEach(() => {
  vi.useRealTimers();
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
});

describe("LiveTerminal attachment", () => {
  it("keeps processing Antigravity output during the first paint hold and reveals a continuing stream", () => {
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
    render(<LiveTerminal session="agent" ignoreSize={false} theme="dark" agentKind="agy" {...callbacks} />);
    const terminal = terminalMocks.instances[0];
    const socket = socketMocks.instances[0];
    const output = new Uint8Array([65]);

    socket.emitMessage(output.buffer);
    expect(terminal.element).toHaveAttribute("data-initial-redraw");
    expect(terminal.write).toHaveBeenCalledWith(output);
    act(() => vi.advanceTimersByTime(180));
    socket.emitMessage(output.buffer);
    expect(terminal.element).toHaveAttribute("data-initial-redraw");
    act(() => vi.advanceTimersByTime(20));
    socket.emitMessage(output.buffer);
    expect(terminal.element).not.toHaveAttribute("data-initial-redraw");
    expect(terminal.write).toHaveBeenCalledTimes(3);
  });

  it("lets another agent's initial output paint immediately", () => {
    render(<LiveTerminal session="agent" ignoreSize={false} theme="dark" agentKind="codex" {...callbacks} />);
    const terminal = terminalMocks.instances[0];
    const output = new Uint8Array([65]);
    socketMocks.instances[0].emitMessage(output.buffer);
    expect(terminal.write).toHaveBeenCalledWith(output);
    expect(terminal.element).not.toHaveAttribute("data-initial-redraw");
  });

  it("sends the new size on open when the terminal changed during the handshake", () => {
    render(<LiveTerminal session="agent" ignoreSize={false} theme="dark" {...callbacks} />);
    const terminal = terminalMocks.instances[0];
    const socket = socketMocks.instances[0];
    const query = new URL(socket.url).searchParams;
    expect(query.get("cols")).toBe("80");
    expect(query.get("rows")).toBe("24");

    terminal.cols = 100;
    terminal.rows = 40;
    socket.emit("open");
    expect(socket.send).toHaveBeenCalledExactlyOnceWith(JSON.stringify({ type: "resize", cols: 100, rows: 40 }));
  });
});

describe("LiveTerminal browser copy mode", () => {
  it("transfers browser focus on the existing socket even when terminal dimensions stay unchanged", () => {
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
    let focused = true;
    vi.spyOn(document, "hasFocus").mockImplementation(() => focused);
    const view = render(<LiveTerminal session="alpha" ignoreSize={false} theme="dark"
      viewer={{ id: "main", scope: "workspace:one", group: "linked" }} {...callbacks} />);
    const terminal = terminalMocks.instances[0];
    const socket = socketMocks.instances[0];
    act(() => {
      socket.emit("open");
      socket.emitMessage(JSON.stringify({ type: "ready" }));
    });
    expect(socket.send).toHaveBeenLastCalledWith(JSON.stringify({ type: "viewFocus", active: true }));
    socket.send.mockClear();
    focused = false;
    act(() => window.dispatchEvent(new Event("blur")));
    expect(socket.send).toHaveBeenLastCalledWith(JSON.stringify({ type: "viewFocus", active: false }));
    focused = true;
    socket.send.mockClear();
    act(() => {
      window.dispatchEvent(new Event("focus"));
      vi.advanceTimersByTime(80);
    });
    // No resize: only the focus, and a check whether the pane was scrolled back.
    expect(socket.send.mock.calls).toEqual([
      [JSON.stringify({ type: "viewFocus", active: true })],
      [JSON.stringify({ type: "history", action: "settle" })],
    ]);
    vi.spyOn(document, "visibilityState", "get").mockReturnValue("hidden");
    act(() => document.dispatchEvent(new Event("visibilitychange")));
    expect(socket.send).toHaveBeenLastCalledWith(JSON.stringify({ type: "viewFocus", active: false }));
    expect(terminalMocks.instances).toEqual([terminal]);
    expect(socketMocks.instances).toEqual([socket]);
    expect(socket.close).not.toHaveBeenCalled();
    view.unmount();
    socket.send.mockClear();
    act(() => window.dispatchEvent(new Event("focus")));
    expect(socket.send).not.toHaveBeenCalled();
  });

  it("forces xterm selection while blocking mouse frames and preserves the terminal instance", () => {
    vi.spyOn(window.navigator, "platform", "get").mockReturnValue("Linux x86_64");
    const terminalView = (browserCopyMode: boolean) => (
      <LiveTerminal
        session="agent"
        ignoreSize={false}
        browserCopyMode={browserCopyMode}
        theme="dark"
        {...callbacks}
      />
    );
    const view = render(terminalView(false));
    const terminal = terminalMocks.instances[0];
    const socket = socketMocks.instances[0];
    const terminalElement = terminal.element!;
    const terminalScreen = terminalElement.querySelector<HTMLElement>(".xterm-screen")!;
    socket.emit("open");
    socket.send.mockClear();

    const selectionMouseDowns: MouseEvent[] = [];
    const selectionMouseMoves: MouseEvent[] = [];
    terminalElement.addEventListener("mousedown", (event) => {
      selectionMouseDowns.push(event);
      terminal.emitData("\x1b[mouse-down");
      document.addEventListener("mousemove", (moveEvent) => {
        selectionMouseMoves.push(moveEvent);
        terminal.emitData("\x1b[mouse-drag");
      }, { once: true });
    });

    view.rerender(terminalView(true));
    expect(view.container.querySelector(".terminal-stage"))
      .toHaveAttribute("data-copy-mode", "true");
    terminalScreen.dispatchEvent(new MouseEvent("mousedown", {
      bubbles: true,
      cancelable: true,
      button: 0,
      buttons: 1,
      clientX: 40,
      clientY: 20,
      detail: 1,
    }));

    expect(selectionMouseDowns).toHaveLength(1);
    expect(selectionMouseDowns[0].shiftKey).toBe(true);
    expect(selectionMouseDowns[0].altKey).toBe(false);
    expect(socket.send).not.toHaveBeenCalled();

    terminalScreen.dispatchEvent(new MouseEvent("mousemove", {
      bubbles: true,
      cancelable: true,
      buttons: 1,
      clientX: 90,
      clientY: 40,
    }));
    expect(selectionMouseMoves).toHaveLength(1);
    expect(selectionMouseMoves[0].target).toBe(document);
    expect(selectionMouseMoves[0].shiftKey).toBe(true);
    expect(socket.send).not.toHaveBeenCalled();

    document.dispatchEvent(new MouseEvent("mouseup", {
      bubbles: true,
      cancelable: true,
      button: 0,
      buttons: 0,
      clientX: 90,
      clientY: 40,
    }));
    terminalScreen.dispatchEvent(new WheelEvent("wheel", {
      bubbles: true,
      cancelable: true,
      deltaMode: WheelEvent.DOM_DELTA_LINE,
      deltaY: 3,
    }));
    expect(terminal.scrollLines).toHaveBeenCalledWith(3);
    expect(socket.send).not.toHaveBeenCalled();

    expect(terminal.keyHandler?.(new KeyboardEvent("keydown", {
      key: "c",
      ctrlKey: true,
    }))).toBe(false);
    expect(terminal.keyHandler?.(new KeyboardEvent("keydown", {
      key: "v",
      ctrlKey: true,
    }))).toBe(false);
    expect(terminal.keyHandler?.(new KeyboardEvent("keydown", {
      key: "x",
      ctrlKey: true,
    }))).toBe(true);

    view.rerender(terminalView(false));
    expect(terminal.clearSelection).toHaveBeenCalledOnce();
    expect(view.container.querySelector(".terminal-stage"))
      .toHaveAttribute("data-copy-mode", "false");
    expect(terminalMocks.instances).toEqual([terminal]);
    expect(socketMocks.instances).toEqual([socket]);

    socket.send.mockClear();
    terminalScreen.dispatchEvent(new MouseEvent("mousedown", {
      bubbles: true,
      cancelable: true,
      button: 0,
      buttons: 1,
      detail: 1,
    }));
    expect(selectionMouseDowns).toHaveLength(2);
    expect(selectionMouseDowns[1].shiftKey).toBe(false);
    expect(socket.send).toHaveBeenCalledOnce();
    document.dispatchEvent(new MouseEvent("mousemove"));
  });

  it("waits for a Copy mode scroll request before sending another", async () => {
    let acknowledge!: (accepted: boolean) => void;
    const pending = new Promise<boolean>((resolve) => { acknowledge = resolve; });
    const scroll = vi.fn().mockReturnValueOnce(pending).mockResolvedValue(true);
    render(
      <LiveTerminal session="agent" ignoreSize={false} browserCopyMode
        onCopyModeScroll={scroll} theme="dark" {...callbacks} />,
    );
    const terminal = terminalMocks.instances[0];
    const screen = terminal.element!.querySelector(".xterm-screen")!;
    const wheel = (deltaY: number) => fireEvent.wheel(screen, {
      deltaY, deltaMode: WheelEvent.DOM_DELTA_LINE,
    });

    wheel(-3);
    wheel(-3);
    expect(scroll.mock.calls).toEqual([["up"]]);
    expect(terminal.scrollLines).not.toHaveBeenCalled();

    await act(async () => acknowledge(true));
    wheel(3);
    expect(scroll.mock.calls).toEqual([["up"], ["down"]]);
  });

  it("uses xterm's forced Option selection path on macOS", () => {
    vi.spyOn(window.navigator, "platform", "get").mockReturnValue("MacIntel");
    render(
      <LiveTerminal
        session="agent"
        ignoreSize={false}
        browserCopyMode
        theme="dark"
        {...callbacks}
      />,
    );
    const terminal = terminalMocks.instances[0];
    const terminalElement = terminal.element!;
    const terminalScreen = terminalElement.querySelector<HTMLElement>(".xterm-screen")!;
    let forcedMouseDown: MouseEvent | undefined;
    let macSelectionDuringDispatch: unknown;
    terminalElement.addEventListener("mousedown", (event) => {
      forcedMouseDown = event;
      macSelectionDuringDispatch = terminal.options.macOptionClickForcesSelection;
    });

    terminalScreen.dispatchEvent(new MouseEvent("mousedown", {
      bubbles: true,
      cancelable: true,
      button: 0,
      buttons: 1,
      detail: 1,
    }));

    expect(forcedMouseDown?.altKey).toBe(true);
    expect(forcedMouseDown?.shiftKey).toBe(false);
    expect(macSelectionDuringDispatch).toBe(true);
    expect(terminal.options.macOptionClickForcesSelection).toBeUndefined();
    expect(terminal.keyHandler?.(new KeyboardEvent("keydown", {
      key: "c",
      metaKey: true,
    }))).toBe(false);
    expect(terminal.keyHandler?.(new KeyboardEvent("keydown", {
      key: "c",
      ctrlKey: true,
    }))).toBe(true);
  });
});

describe("LiveTerminal selection", () => {
  it.each(["Linux x86_64", "MacIntel"])("starts a new selection on %s when the program does not read the mouse", (platform) => {
    vi.spyOn(window.navigator, "platform", "get").mockReturnValue(platform);
    render(<LiveTerminal session="agent" ignoreSize={false} browserCopyMode theme="dark" {...callbacks} />);
    const terminal = terminalMocks.instances[0];
    terminal.modes.mouseTrackingMode = "none";
    const presses: MouseEvent[] = [];
    terminal.element!.addEventListener("mousedown", (event) => presses.push(event));
    const press = (shiftKey: boolean) => terminal.element!.querySelector(".xterm-screen")!.dispatchEvent(
      new MouseEvent("mousedown", { bubbles: true, cancelable: true, button: 0, buttons: 1, detail: 1, shiftKey }),
    );

    // xterm would take Shift as a request to extend the last selection.
    press(false);
    press(true);
    expect(presses.map((event) => [event.shiftKey, event.altKey])).toEqual([[false, false], [true, false]]);
  });

  it("offers clean text of the session to the notes until the terminal closes", () => {
    const { result: selection } = renderHook(() => useTerminalSelection());
    const onSelectionChange = vi.fn();
    const view = render(<LiveTerminal session="agent" noteSession="agent" ignoreSize={false} theme="dark"
      onSelectionChange={onSelectionChange} {...callbacks} />);
    const terminal = terminalMocks.instances[0];
    terminal.selection = "  first row   \n  second row  \n\n";
    act(() => terminal.emitSelectionChange());
    expect(selection.current).toEqual({ text: "first row\nsecond row", session: "agent" });
    expect(onSelectionChange).toHaveBeenLastCalledWith("first row\nsecond row");

    view.unmount();
    expect(selection.current).toBeNull();
    expect(onSelectionChange).toHaveBeenLastCalledWith("");
  });
});

describe("LiveTerminal web links", () => {
  it("opens HTTP links only with Ctrl-click and exposes the full target on hover", () => {
    vi.spyOn(window.navigator, "platform", "get").mockReturnValue("Linux x86_64");
    const open = vi.spyOn(window, "open").mockReturnValue(null);
    render(
      <LiveTerminal
        session="agent"
        ignoreSize={false}
        theme="dark"
        {...callbacks}
      />,
    );
    const terminal = terminalMocks.instances[0];
    const links = webLinkMocks.instances[0];
    const uri = "https://example.test/review?id=42";
    const plainClick = new MouseEvent("mouseup", { button: 0 });
    const metaClick = new MouseEvent("mouseup", { button: 0, metaKey: true });
    const ctrlClick = new MouseEvent("mouseup", { button: 0, ctrlKey: true });

    links.options.hover?.(new MouseEvent("mousemove"), uri);
    expect(terminal.element).toHaveAttribute("title", `Ctrl+click to open ${uri}`);

    links.handler(plainClick, uri);
    links.handler(metaClick, uri);
    links.handler(ctrlClick, "javascript:alert(1)");
    expect(open).not.toHaveBeenCalled();

    links.handler(ctrlClick, uri);
    expect(open).toHaveBeenCalledOnce();
    expect(open).toHaveBeenCalledWith(uri, "_blank", "noopener,noreferrer");

    const oscLinkHandler = terminal.options.linkHandler as {
      activate: (event: MouseEvent, uri: string) => void;
    };
    oscLinkHandler.activate(ctrlClick, "https://osc.example.test/path");
    expect(open).toHaveBeenLastCalledWith(
      "https://osc.example.test/path",
      "_blank",
      "noopener,noreferrer",
    );

    links.options.leave?.(new MouseEvent("mouseleave"), uri);
    expect(terminal.element).not.toHaveAttribute("title");
  });

  it("uses Cmd-click on macOS", () => {
    vi.spyOn(window.navigator, "platform", "get").mockReturnValue("MacIntel");
    const open = vi.spyOn(window, "open").mockReturnValue(null);
    render(
      <LiveTerminal
        session="agent"
        ignoreSize={false}
        theme="dark"
        {...callbacks}
      />,
    );
    const terminal = terminalMocks.instances[0];
    const links = webLinkMocks.instances[0];
    const uri = "https://example.test/mac";

    links.options.hover?.(new MouseEvent("mousemove"), uri);
    expect(terminal.element).toHaveAttribute("title", `Cmd+click to open ${uri}`);
    links.handler(new MouseEvent("mouseup", { button: 0, ctrlKey: true }), uri);
    expect(open).not.toHaveBeenCalled();
    links.handler(new MouseEvent("mouseup", { button: 0, metaKey: true }), uri);
    expect(open).toHaveBeenCalledWith(uri, "_blank", "noopener,noreferrer");
  });

  it("previews detected file paths only with Ctrl-click and blocks terminal mouse input", () => {
    vi.spyOn(window.navigator, "platform", "get").mockReturnValue("Linux x86_64");
    const onOpenFilePath = vi.fn();
    render(
      <LiveTerminal
        session="agent"
        ignoreSize={false}
        theme="dark"
        onOpenFilePath={onOpenFilePath}
        {...callbacks}
      />,
    );
    const terminal = terminalMocks.instances[0];
    const socket = socketMocks.instances[0];
    const terminalElement = terminal.element!;
    const terminalScreen = terminalElement.querySelector<HTMLElement>(".xterm-screen")!;
    setTerminalBufferLine(terminal, "result: docs/report.md");
    let links: MockProvidedLink[] | undefined;
    fileLinkMocks.instances[0].provideLinks(1, (provided) => { links = provided; });
    const link = links?.[0];
    expect(link?.text).toBe("docs/report.md");

    link?.hover?.(new MouseEvent("mousemove"), link.text);
    expect(terminalElement).toHaveAttribute(
      "title",
      "Ctrl+click to preview docs/report.md",
    );
    link?.activate(new MouseEvent("mouseup", { button: 0 }), link.text);
    link?.activate(new MouseEvent("mouseup", { button: 0, metaKey: true }), link.text);
    expect(onOpenFilePath).not.toHaveBeenCalled();
    link?.activate(new MouseEvent("mouseup", { button: 0, ctrlKey: true }), link.text);
    expect(onOpenFilePath).toHaveBeenCalledOnce();

    socket.emit("open");
    socket.send.mockClear();
    onOpenFilePath.mockClear();
    terminalElement.addEventListener("mousedown", () => terminal.emitData("mouse-down"));
    terminalElement.addEventListener("mouseup", () => terminal.emitData("mouse-up"));
    terminalScreen.dispatchEvent(new MouseEvent("mousedown", {
      bubbles: true,
      cancelable: true,
      button: 0,
      buttons: 1,
      ctrlKey: true,
    }));
    terminalScreen.dispatchEvent(new MouseEvent("mouseup", {
      bubbles: true,
      cancelable: true,
      button: 0,
      ctrlKey: true,
    }));
    expect(onOpenFilePath).toHaveBeenCalledWith("docs/report.md");
    expect(socket.send).not.toHaveBeenCalled();

    link?.leave?.(new MouseEvent("mouseleave"), link.text);
    expect(terminalElement).not.toHaveAttribute("title");
  });

  it("previews JSON and CSV paths with the same conservative Ctrl-click interaction", () => {
    vi.spyOn(window.navigator, "platform", "get").mockReturnValue("Linux x86_64");
    const onOpenFilePath = vi.fn();
    render(
      <LiveTerminal
        session="agent"
        ignoreSize={false}
        theme="dark"
        onOpenFilePath={onOpenFilePath}
        {...callbacks}
      />,
    );
    const terminal = terminalMocks.instances[0];
    setTerminalBufferLine(terminal, "result: /work/config.JSON /work/report.CSV");
    let links: MockProvidedLink[] | undefined;
    fileLinkMocks.instances[0].provideLinks(1, (provided) => { links = provided; });

    expect(links?.map((link) => link.text)).toEqual([
      "/work/config.JSON",
      "/work/report.CSV",
    ]);
    links?.[0].activate(new MouseEvent("mouseup", { button: 0 }), links[0].text);
    expect(onOpenFilePath).not.toHaveBeenCalled();
    links?.[0].activate(
      new MouseEvent("mouseup", { button: 0, ctrlKey: true }),
      links[0].text,
    );
    expect(onOpenFilePath).toHaveBeenCalledWith("/work/config.JSON");
    links?.[1].activate(
      new MouseEvent("mouseup", { button: 0, ctrlKey: true }),
      links[1].text,
    );
    expect(onOpenFilePath).toHaveBeenLastCalledWith("/work/report.CSV");
  });

  it.each([
    { platform: "Linux x86_64", modifier: "ctrlKey", label: "Ctrl" },
    { platform: "MacIntel", modifier: "metaKey", label: "Cmd" },
  ])("previews absolute and relative HTML files with $label-click on $platform", ({ platform, modifier, label }) => {
    vi.spyOn(window.navigator, "platform", "get").mockReturnValue(platform);
    const onOpenFilePath = vi.fn();
    const open = vi.spyOn(window, "open").mockReturnValue(null);
    render(
      <LiveTerminal
        session="agent"
        ignoreSize={false}
        theme="dark"
        onOpenFilePath={onOpenFilePath}
        {...callbacks}
      />,
    );
    const terminal = terminalMocks.instances[0];
    setTerminalBufferLine(terminal, "open /work/report.html docs/index.htm");
    let links: MockProvidedLink[] | undefined;
    fileLinkMocks.instances[0].provideLinks(1, (provided) => { links = provided; });
    expect(links?.map((link) => link.text)).toEqual([
      "/work/report.html",
      "docs/index.htm",
    ]);

    const absolute = links?.[0];
    absolute?.hover?.(new MouseEvent("mousemove"), absolute.text);
    expect(terminal.element).toHaveAttribute(
      "title",
      `${label}+click to preview /work/report.html`,
    );
    absolute?.activate(new MouseEvent("mouseup", { button: 0 }), absolute.text);
    expect(onOpenFilePath).not.toHaveBeenCalled();
    expect(open).not.toHaveBeenCalled();

    const socket = socketMocks.instances[0];
    socket.emit("open");
    socket.send.mockClear();
    terminal.element?.addEventListener("mousedown", () => terminal.emitData("mouse-down"));
    terminal.element?.addEventListener("mouseup", () => terminal.emitData("mouse-up"));
    absolute?.hover?.(new MouseEvent("mousemove"), absolute.text);
    terminal.element?.querySelector<HTMLElement>(".xterm-screen")?.dispatchEvent(
      new MouseEvent("mousedown", {
        bubbles: true,
        cancelable: true,
        button: 0,
        buttons: 1,
        [modifier]: true,
      }),
    );
    terminal.element?.querySelector<HTMLElement>(".xterm-screen")?.dispatchEvent(
      new MouseEvent("mouseup", {
        bubbles: true,
        cancelable: true,
        button: 0,
        [modifier]: true,
      }),
    );
    expect(onOpenFilePath).toHaveBeenCalledExactlyOnceWith("/work/report.html");
    expect(open).not.toHaveBeenCalled();
    expect(socket.send).not.toHaveBeenCalled();

    const relative = links?.[1];
    onOpenFilePath.mockClear();
    relative?.activate(new MouseEvent("mouseup", { button: 0 }), relative.text);
    expect(onOpenFilePath).not.toHaveBeenCalled();
    relative?.activate(
      new MouseEvent("mouseup", { button: 0, [modifier]: true }),
      relative.text,
    );
    expect(onOpenFilePath).toHaveBeenCalledWith("docs/index.htm");
  });

  it("does not send modified link clicks into the terminal application", async () => {
    vi.spyOn(window.navigator, "platform", "get").mockReturnValue("Linux x86_64");
    const open = vi.spyOn(window, "open").mockReturnValue(null);
    render(
      <LiveTerminal
        session="agent"
        ignoreSize={false}
        theme="dark"
        {...callbacks}
      />,
    );
    const terminal = terminalMocks.instances[0];
    const socket = socketMocks.instances[0];
    const links = webLinkMocks.instances[0];
    const terminalElement = terminal.element!;
    const terminalScreen = terminalElement.querySelector<HTMLElement>(".xterm-screen")!;
    socket.emit("open");
    socket.send.mockClear();
    links.options.hover?.(new MouseEvent("mousemove"), "https://example.test/safe");
    terminalElement.addEventListener("mousedown", () => terminal.emitData("mouse-down"));
    terminalElement.addEventListener("mouseup", () => terminal.emitData("mouse-up"));

    terminalScreen.dispatchEvent(new MouseEvent("mousedown", {
      bubbles: true,
      cancelable: true,
      button: 0,
      buttons: 1,
      ctrlKey: true,
    }));
    terminalScreen.dispatchEvent(new MouseEvent("mouseup", {
      bubbles: true,
      cancelable: true,
      button: 0,
      ctrlKey: true,
    }));
    expect(socket.send).not.toHaveBeenCalled();
    expect(open).toHaveBeenCalledWith(
      "https://example.test/safe",
      "_blank",
      "noopener,noreferrer",
    );

    await act(async () => Promise.resolve());
    terminalScreen.dispatchEvent(new MouseEvent("mousedown", {
      bubbles: true,
      button: 0,
      buttons: 1,
    }));
    expect(socket.send).toHaveBeenCalledOnce();
  });
});

describe("LiveTerminal themes", () => {
  it("redraws the renderer without fitting, reconnecting, or sending terminal data", () => {
    const ref = createRef<LiveTerminalHandle>();
    const view = render(
      <LiveTerminal
        ref={ref}
        session="agent"
        ignoreSize={false}
        theme="dark"
        {...callbacks}
      />,
    );
    const terminal = terminalMocks.instances[0];
    const socket = socketMocks.instances[0];
    terminalMocks.fit.mockClear();
    socket.send.mockClear();

    let redrawn = false;
    act(() => {
      redrawn = ref.current?.redraw() ?? false;
    });

    expect(redrawn).toBe(true);
    expect(terminal.clearTextureAtlas).toHaveBeenCalledOnce();
    expect(terminalMocks.fit).not.toHaveBeenCalled();
    expect(socket.send).not.toHaveBeenCalled();
    expect(terminalMocks.instances).toEqual([terminal]);
    expect(socketMocks.instances).toEqual([socket]);
    expect(terminal.dispose).not.toHaveBeenCalled();
    expect(socket.close).not.toHaveBeenCalled();

    view.unmount();
    expect(terminal.dispose).toHaveBeenCalledOnce();
  });

  it("refits and repaints an expanded layout without recreating the terminal or socket", () => {
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
    render(
      <LiveTerminal
        session="agent"
        ignoreSize={false}
        theme="dark"
        {...callbacks}
      />,
    );
    const terminal = terminalMocks.instances[0];
    const socket = socketMocks.instances[0];
    const resizeObserver = resizeObserverMocks.instances[0];
    socket.emit("open");
    expect(socket.send).not.toHaveBeenCalled();
    terminalMocks.fit.mockClear();
    terminal.refresh.mockClear();
    socket.send.mockClear();
    terminalMocks.fit.mockImplementationOnce(() => {
      terminal.cols = 100;
      terminal.rows = 40;
    });

    act(() => {
      resizeObserver.emit();
      vi.advanceTimersByTime(80);
    });

    expect(terminalMocks.fit).toHaveBeenCalledOnce();
    expect(terminal.refresh).toHaveBeenCalledOnce();
    expect(terminal.refresh).toHaveBeenCalledWith(0, 39);
    expect(terminalMocks.fit.mock.invocationCallOrder[0])
      .toBeLessThan(terminal.refresh.mock.invocationCallOrder[0]);
    expect(socket.send).toHaveBeenCalledOnce();
    expect(socket.send).toHaveBeenCalledWith(JSON.stringify({
      type: "resize",
      cols: 100,
      rows: 40,
    }));
    expect(terminalMocks.instances).toEqual([terminal]);
    expect(socketMocks.instances).toEqual([socket]);
    expect(terminal.dispose).not.toHaveBeenCalled();
    expect(socket.close).not.toHaveBeenCalled();

    terminalMocks.fit.mockClear();
    terminal.refresh.mockClear();
    socket.send.mockClear();
    act(() => {
      resizeObserver.emit();
      vi.advanceTimersByTime(80);
    });

    expect(terminalMocks.fit).toHaveBeenCalledOnce();
    expect(terminal.refresh).toHaveBeenCalledWith(0, 39);
    expect(socket.send).not.toHaveBeenCalled();
  });

  it("refits after a committed layout-mode change without recreating the terminal or socket", () => {
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
    const terminalView = (layoutRefreshToken: string) => (
      <LiveTerminal
        session="agent"
        ignoreSize={false}
        layoutRefreshToken={layoutRefreshToken}
        theme="dark"
        {...callbacks}
      />
    );
    const view = render(terminalView("standard"));
    const terminal = terminalMocks.instances[0];
    const socket = socketMocks.instances[0];
    socket.emit("open");
    terminalMocks.fit.mockClear();
    terminal.refresh.mockClear();
    socket.send.mockClear();
    terminalMocks.fit.mockImplementationOnce(() => {
      terminal.cols = 100;
      terminal.rows = 40;
    });

    view.rerender(terminalView("terminal-focus"));
    expect(terminalMocks.fit).not.toHaveBeenCalled();

    act(() => vi.advanceTimersByTime(80));

    expect(terminalMocks.fit).toHaveBeenCalledOnce();
    expect(terminal.refresh).toHaveBeenCalledWith(0, 39);
    expect(socket.send).toHaveBeenCalledWith(JSON.stringify({
      type: "resize",
      cols: 100,
      rows: 40,
    }));
    expect(terminalMocks.instances).toEqual([terminal]);
    expect(socketMocks.instances).toEqual([socket]);
    expect(terminal.dispose).not.toHaveBeenCalled();
    expect(socket.close).not.toHaveBeenCalled();
  });

  it("suspends layout fitting without recreating the terminal or socket and fits on resume", () => {
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
    const visualViewport = new EventTarget();
    vi.stubGlobal("visualViewport", visualViewport);
    let resizeObserver: MockResizeObserver | undefined;
    const runSuspendedLayoutPhase = vi.fn(() => {
      resizeObserver?.emit();
      vi.advanceTimersByTime(80);
    });
    const terminalView = (layoutSuspended: boolean) => (
      <>
        <LiveTerminal
          session="agent"
          ignoreSize={false}
          layoutSuspended={layoutSuspended}
          theme="dark"
          {...callbacks}
        />
        <LayoutPhaseProbe
          active={layoutSuspended}
          onLayout={runSuspendedLayoutPhase}
        />
      </>
    );
    const view = render(terminalView(false));
    const terminal = terminalMocks.instances[0];
    const socket = socketMocks.instances[0];
    resizeObserver = resizeObserverMocks.instances[0];
    socket.emit("open");
    terminalMocks.fit.mockClear();
    socket.send.mockClear();

    resizeObserver.emit();
    view.rerender(terminalView(true));
    terminal.cols = 100;
    visualViewport.dispatchEvent(new Event("resize"));
    visualViewport.dispatchEvent(new Event("scroll"));
    act(() => vi.advanceTimersByTime(80));

    expect(runSuspendedLayoutPhase).toHaveBeenCalledOnce();
    expect(terminalMocks.instances).toEqual([terminal]);
    expect(socketMocks.instances).toEqual([socket]);
    expect(terminal.dispose).not.toHaveBeenCalled();
    expect(socket.close).not.toHaveBeenCalled();
    expect(terminalMocks.fit).not.toHaveBeenCalled();
    expect(socket.send).not.toHaveBeenCalled();

    view.rerender(terminalView(false));
    expect(terminalMocks.instances).toEqual([terminal]);
    expect(socketMocks.instances).toEqual([socket]);
    expect(terminal.dispose).not.toHaveBeenCalled();
    expect(socket.close).not.toHaveBeenCalled();
    expect(terminalMocks.fit).not.toHaveBeenCalled();

    act(() => vi.advanceTimersByTime(80));

    expect(terminalMocks.fit).toHaveBeenCalledOnce();
    expect(socket.send).toHaveBeenCalledOnce();
    expect(socket.send).toHaveBeenCalledWith(JSON.stringify({
      type: "resize",
      cols: 100,
      rows: 24,
    }));
  });

  it("sends typed terminal-history controls only while the socket is live", () => {
    const ref = createRef<LiveTerminalHandle>();
    render(
      <LiveTerminal
        ref={ref}
        session="agent"
        ignoreSize={false}
        theme="dark"
        {...callbacks}
      />,
    );
    const socket = socketMocks.instances[0];
    expect(ref.current?.navigateHistory("page-up")).toBe(false);
    expect(ref.current?.navigateHistory("line-up")).toBe(false);
    expect(ref.current?.navigateHistory("line-down")).toBe(false);
    expect(socket.send).not.toHaveBeenCalled();
    socket.emit("open");
    socket.send.mockClear();

    const accepted: boolean[] = [];
    act(() => {
      accepted.push(ref.current?.navigateHistory("page-up") ?? false);
      accepted.push(ref.current?.navigateHistory("page-down") ?? false);
      accepted.push(ref.current?.navigateHistory("line-up") ?? false);
      accepted.push(ref.current?.navigateHistory("line-down") ?? false);
      accepted.push(ref.current?.navigateHistory("exit") ?? false);
    });

    expect(accepted).toEqual([true, true, true, true, true]);
    expect(socket.send.mock.calls).toEqual([
      [JSON.stringify({ type: "history", action: "page-up" })],
      [JSON.stringify({ type: "history", action: "page-down" })],
      [JSON.stringify({ type: "history", action: "line-up" })],
      [JSON.stringify({ type: "history", action: "line-down" })],
      [JSON.stringify({ type: "history", action: "exit" })],
    ]);
  });

  it("stages text typed into tmux history and sends other input to the terminal", () => {
    const ref = createRef<LiveTerminalHandle>();
    const onHistoryInput = vi.fn((_text: string, _continuing: boolean) => true);
    const onHistoryNavigation = vi.fn();
    render(<LiveTerminal ref={ref} session="agent" ignoreSize={false} theme="dark" {...callbacks}
      onHistoryNavigation={onHistoryNavigation} onHistoryInput={onHistoryInput} />);
    const terminal = terminalMocks.instances[0];
    const socket = socketMocks.instances[0];
    act(() => socket.emit("open"));
    const reply = (message: object) => act(() => socket.emitMessage(JSON.stringify(message)));
    const sent = () => socket.send.mock.calls.map(([data]) => (
      typeof data === "string" ? data : new TextDecoder().decode(data as Uint8Array)
    ));
    const settle = JSON.stringify({ type: "history", action: "settle" });

    // The pane was already in history when this page opened. At its bottom it
    // would look live but stay frozen, so the page asks to leave it there.
    reply({ type: "ready", paneId: "%1", inHistory: true });
    expect(sent().at(-1)).toBe(settle);
    reply({ type: "historyAck", action: "settle", inHistory: true });
    expect(onHistoryNavigation.mock.calls).toEqual([["settle", "accepted", true]]);
    socket.send.mockClear();
    terminal.emitData("g");
    terminal.emitData("o");
    expect(sent()).toEqual([settle]);
    reply({ type: "historyAck", action: "settle", inHistory: true });
    expect(onHistoryInput.mock.calls).toEqual([["go", false]]);
    expect(onHistoryNavigation).toHaveBeenCalledOnce();

    // A send leaves history, so the next key goes straight to the terminal.
    act(() => { void ref.current?.submit("go on", "enter"); });
    reply({ type: "inputAck", id: JSON.parse(sent()[1]).id });
    terminal.emitData("a");
    expect(sent().slice(2)).toEqual(["a"]);

    // Text typed before a scroll is acknowledged is checked as well, even when
    // the reply to an earlier action arrives in between.
    socket.send.mockClear();
    act(() => { ref.current?.navigateHistory("page-down"); });
    act(() => { ref.current?.navigateHistory("page-up"); });
    reply({ type: "historyAck", action: "page-down", inHistory: false });
    terminal.emitData("b");
    reply({ type: "historyAck", action: "page-up", inHistory: false });
    reply({ type: "historyAck", action: "settle", inHistory: false });
    expect(sent()).toEqual([
      JSON.stringify({ type: "history", action: "page-down" }),
      JSON.stringify({ type: "history", action: "page-up" }), settle, "b",
    ]);
    expect(onHistoryInput).toHaveBeenCalledOnce();

    // Coming back to the page notices that another device scrolled the pane.
    socket.send.mockClear();
    vi.spyOn(document, "hasFocus").mockReturnValue(true);
    act(() => { window.dispatchEvent(new Event("focus")); });
    expect(sent()).toEqual([settle]);
    reply({ type: "historyAck", action: "settle", inHistory: true });
    terminal.emitData("c");
    reply({ type: "historyAck", action: "settle", inHistory: true });
    expect(onHistoryInput).toHaveBeenLastCalledWith("c", false);
  });

  it("paints nothing while a full-screen agent is brought back to the same place", async () => {
    const ref = createRef<LiveTerminalHandle>();
    const onHistoryNavigation = vi.fn();
    render(<LiveTerminal ref={ref} session="agent" agentKind="claude" ignoreSize={false} theme="dark" {...callbacks}
      onHistoryNavigation={onHistoryNavigation} />);
    const terminal = terminalMocks.instances[0];
    const socket = socketMocks.instances[0];
    act(() => socket.emit("open"));
    const reply = (message: object) => act(() => socket.emitMessage(JSON.stringify(message)));
    const output = (text: string) => act(() => socket.emitMessage(Uint8Array.from(text, (c) => c.charCodeAt(0)).buffer));
    const sends = () => socket.send.mock.calls.map(([data]) => JSON.parse(String(data)));
    const painted = () => terminal.write.mock.calls.map(([data]) => new TextDecoder().decode(data as Uint8Array));
    const keep = () => {
      socket.send.mockClear();
      let submission!: ReturnType<LiveTerminalHandle["submitKeepingPlace"]>;
      act(() => { submission = ref.current!.submitKeepingPlace("go on", "enter"); });
      return { submission, id: sends()[0].id as string };
    };

    const { submission, id } = keep();
    expect(sends()).toEqual([{ type: "submit", id, data: "go on", terminator: "enter", keepPlace: "claude" }]);
    output("jump ");
    reply({ type: "inputAck", id, place: "pending" });
    await expect(submission.accepted).resolves.toBe(true);
    output("and back");
    expect(painted()).toEqual([]);
    expect(screen.getByRole("status")).toHaveTextContent("Keeping your place");
    reply({ type: "placeAck", id, kept: true });
    await expect(submission.place).resolves.toBe("kept");
    // The caller may still need the earlier screen, so it decides when to go on.
    expect(painted()).toEqual([]);
    act(() => submission.resume());
    expect(painted()).toEqual(["jump and back"]);
    expect(screen.queryByText("Keeping your place…")).not.toBeInTheDocument();
    output("live");
    expect(painted().at(-1)).toBe("live");

    // An agent that cannot be brought back, and a server that does not know how.
    for (const replies of [[{ place: "pending" }, { type: "placeAck", kept: false }], [{ place: "lost" }], [{}]]) {
      const next = keep();
      replies.forEach((message) => reply({ type: "inputAck", id: next.id, ...message }));
      await expect(next.submission.place).resolves.toBe("lost");
      act(() => next.submission.resume());
    }

    // A lost connection ends the wait, and a second one does not start painting early.
    const first = keep();
    const second = keep();
    output("held");
    act(() => first.submission.resume());
    expect(painted().at(-1)).toBe("live");
    act(() => socket.emit("close"));
    await expect(second.submission.accepted).resolves.toBe(false);
    await expect(second.submission.place).resolves.toBe("disconnected");
    act(() => second.submission.resume());
    expect(painted().at(-1)).toBe("held");
  });

  it("holds a place in tmux history until the user scrolls or sends again", async () => {
    const ref = createRef<LiveTerminalHandle>();
    const onHistoryInput = vi.fn((_text: string, _continuing: boolean) => true);
    const onHistoryNavigation = vi.fn();
    render(<LiveTerminal ref={ref} session="agent" agentKind="agy" ignoreSize={false} theme="dark" {...callbacks}
      onHistoryNavigation={onHistoryNavigation} onHistoryInput={onHistoryInput} />);
    const terminal = terminalMocks.instances[0];
    const socket = socketMocks.instances[0];
    act(() => socket.emit("open"));
    const reply = (message: object) => act(() => socket.emitMessage(JSON.stringify(message)));
    const sent = () => socket.send.mock.calls.map(([data]) => JSON.parse(String(data)));
    reply({ type: "ready", paneId: "%1", inHistory: false });
    socket.send.mockClear();
    let submission!: ReturnType<LiveTerminalHandle["submitKeepingPlace"]>;
    act(() => { submission = ref.current!.submitKeepingPlace("go on", "enter"); });
    reply({ type: "inputAck", id: sent()[0].id, place: "kept" });
    await expect(submission.place).resolves.toBe("kept");
    act(() => submission.resume());
    // Live has to leave tmux history now.
    expect(onHistoryNavigation.mock.calls).toEqual([["settle", "accepted", true]]);

    // At the bottom of history, asking to settle would jump to the new output.
    vi.spyOn(document, "hasFocus").mockReturnValue(true);
    socket.send.mockClear();
    act(() => { window.dispatchEvent(new Event("focus")); });
    expect(sent()).toEqual([]);
    act(() => { ref.current?.navigateHistory("line-up"); });
    reply({ type: "historyAck", action: "line-up", inHistory: true });
    act(() => { window.dispatchEvent(new Event("focus")); });
    expect(sent().map(({ action }) => action)).toEqual(["line-up", "settle"]);
    reply({ type: "historyAck", action: "settle", inHistory: true });
    terminal.emitData("x");
    reply({ type: "historyAck", action: "settle", inHistory: true });
    expect(onHistoryInput).toHaveBeenLastCalledWith("x", false);
  });

  it("checks for a frozen view after resizing a pane that shows tmux history", () => {
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
    const ref = createRef<LiveTerminalHandle>();
    render(<LiveTerminal ref={ref} session="agent" ignoreSize={false} theme="dark" {...callbacks} />);
    const socket = socketMocks.instances[0];
    act(() => socket.emit("open"));
    const resize = (cols: number) => {
      socket.send.mockClear();
      terminalMocks.instances[0].cols = cols;
      act(() => {
        resizeObserverMocks.instances[0].emit();
        vi.advanceTimersByTime(80);
      });
      return socket.send.mock.calls.map(([data]) => JSON.parse(String(data)).type);
    };
    expect(resize(100)).toEqual(["resize"]);
    act(() => { ref.current?.navigateHistory("page-up"); });
    act(() => socket.emitMessage(JSON.stringify({ type: "historyAck", action: "page-up", inHistory: true })));
    expect(resize(120)).toEqual(["resize", "history"]);
  });

  it("types into tmux history as before where there is no staged input", () => {
    render(<LiveTerminal session="shell" ignoreSize={false} theme="dark" {...callbacks} />);
    const socket = socketMocks.instances[0];
    act(() => socket.emit("open"));
    act(() => socket.emitMessage(JSON.stringify({ type: "ready", paneId: "%1", inHistory: true })));
    socket.send.mockClear();
    terminalMocks.instances[0].emitData("q");
    expect(socket.send).toHaveBeenCalledOnce();
    expect(new TextDecoder().decode(socket.send.mock.calls[0][0] as Uint8Array)).toBe("q");
  });

  it("matches history acknowledgements to their original view and rejects pending work on disconnect", () => {
    const ref = createRef<LiveTerminalHandle>();
    const firstView = vi.fn();
    const nextView = vi.fn();
    const view = render(
      <LiveTerminal ref={ref} session="agent" ignoreSize={false} theme="dark" {...callbacks}
        onHistoryNavigation={firstView} />,
    );
    const socket = socketMocks.instances[0];
    act(() => socket.emit("open"));
    expect(ref.current?.navigateHistory("line-up")).toBe(true);
    view.rerender(
      <LiveTerminal ref={ref} session="agent" ignoreSize={false} theme="dark" {...callbacks}
        onHistoryNavigation={nextView} />,
    );
    expect(socketMocks.instances).toHaveLength(1);
    expect(ref.current?.navigateHistory("line-down")).toBe(true);
    act(() => socket.emitMessage(JSON.stringify({ type: "historyAck", action: "exit" })));
    expect(firstView).not.toHaveBeenCalled();
    expect(nextView).not.toHaveBeenCalled();
    act(() => socket.emitMessage(JSON.stringify({ type: "historyAck", action: "line-up", inHistory: true })));
    act(() => socket.emitMessage(JSON.stringify({ type: "historyNack", action: "line-down" })));
    expect(firstView.mock.calls).toEqual([["line-up", "accepted", true]]);
    expect(nextView.mock.calls).toEqual([["line-down", "rejected"]]);
    expect(ref.current?.navigateHistory("exit")).toBe(true);
    act(() => socket.emit("close"));
    expect(nextView.mock.calls).toEqual([["line-down", "rejected"], ["exit", "disconnected"]]);
    expect(ref.current?.navigateHistory("line-up")).toBe(false);
  });

  it("constructs xterm with the requested initial palette", () => {
    render(
      <LiveTerminal
        session="agent"
        ignoreSize={false}
        theme="light"
        {...callbacks}
      />,
    );

    expect(terminalMocks.instances).toHaveLength(1);
    expect(terminalMocks.instances[0].options.theme).toBe(LIGHT_TERMINAL_THEME);
  });

  it.each(["copilot", "wheel"] as const)("correlates %s scroll acknowledgements without sending raw input", async (profile) => {
    const ref = createRef<LiveTerminalHandle>();
    render(<LiveTerminal ref={ref} session="agent" ignoreSize={false} theme="dark" {...callbacks} />);
    const socket = socketMocks.instances[0];
    expect((await ref.current!.scrollApplication("up", profile)).status).toBe("disconnected");
    expect(socket.send).not.toHaveBeenCalled();
    act(() => socket.emit("open"));
    socket.send.mockClear();
    const pending = ref.current!.scrollApplication("up", profile);
    const request = JSON.parse(socket.send.mock.calls[0][0]);
    expect(request).toEqual({ type: "applicationScroll", id: expect.any(String), direction: "up", profile });
    const settled = vi.fn();
    void pending.then(settled);
    act(() => socket.emitMessage(JSON.stringify({ type: "applicationScrollAck", id: "unrelated", paneId: "%2" })));
    await Promise.resolve();
    expect(settled).not.toHaveBeenCalled();
    act(() => socket.emitMessage(JSON.stringify({ type: "applicationScrollAck", id: request.id, paneId: "%9" })));
    expect(await pending).toEqual({ status: "accepted", paneId: "%9" });
    const rejected = ref.current!.scrollApplication("down", "claude");
    const second = JSON.parse(socket.send.mock.calls[1][0]);
    act(() => socket.emitMessage(JSON.stringify({ type: "applicationScrollNack", id: second.id, message: "Mouse scrolling is off." })));
    expect(await rejected).toEqual({ status: "rejected", message: "Mouse scrolling is off." });
    expect(socket.send).toHaveBeenCalledTimes(2);
  });

  it("settles native scroll requests on timeout and session replacement", async () => {
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
    const ref = createRef<LiveTerminalHandle>();
    const view = render(<LiveTerminal ref={ref} session="first" ignoreSize={false} theme="dark" {...callbacks} />);
    const socket = socketMocks.instances[0];
    act(() => socket.emit("open"));
    const timedOut = ref.current!.scrollApplication("live", "grok", "%12");
    expect(JSON.parse(socket.send.mock.calls.at(-1)![0])).toMatchObject({
      type: "applicationScroll", direction: "live", profile: "grok", paneId: "%12",
    });
    act(() => vi.advanceTimersByTime(8_000));
    expect((await timedOut).status).toBe("rejected");
    const disconnected = ref.current!.scrollApplication("down", "grok");
    const oldRequest = JSON.parse(socket.send.mock.calls.at(-1)![0]);
    view.rerender(<LiveTerminal ref={ref} session="second" ignoreSize={false} theme="dark" {...callbacks} />);
    expect((await disconnected).status).toBe("disconnected");
    act(() => socket.emitMessage(JSON.stringify({ type: "applicationScrollAck", id: oldRequest.id, paneId: "%old" })));
    expect(socketMocks.instances[1].send).not.toHaveBeenCalled();
  });

  it("switches the palette in place without reconnecting, fitting, or sending", () => {
    const view = render(
      <LiveTerminal
        session="agent"
        ignoreSize={false}
        theme="dark"
        {...callbacks}
      />,
    );
    const terminal = terminalMocks.instances[0];
    const socket = socketMocks.instances[0];

    expect(terminal.options.theme).toBe(DARK_TERMINAL_THEME);
    expect(terminalMocks.instances).toHaveLength(1);
    expect(socketMocks.instances).toHaveLength(1);
    expect(terminalMocks.fit).toHaveBeenCalledTimes(1);

    socket.emit("open");
    expect(socket.send).not.toHaveBeenCalled();

    view.rerender(
      <LiveTerminal
        session="agent"
        ignoreSize={false}
        theme="light"
        {...callbacks}
      />,
    );

    expect(terminal.options.theme).toBe(LIGHT_TERMINAL_THEME);
    expect(terminalMocks.instances).toHaveLength(1);
    expect(socketMocks.instances).toHaveLength(1);
    expect(terminalMocks.fit).toHaveBeenCalledTimes(1);
    expect(socket.send).not.toHaveBeenCalled();
  });

  it.each([
    ["dark", "nord", "dracula"],
    ["light", "solarized-light", "github-light"],
  ] as const)("applies selected %s palettes and updates the Codex composer without reconnecting", (mode, initial, next) => {
    themeMocks.context = { theme: mode, palette: initial };
    const terminalView = (
      <LiveTerminal session="agent" ignoreSize={false} theme={mode} agentKind="codex" {...callbacks} />
    );
    const view = render(terminalView);
    const terminal = terminalMocks.instances[0];
    const socket = socketMocks.instances[0];
    act(() => socket.emit("open"));
    expect(terminal.options.theme).toBe(TERMINAL_PALETTE_THEMES[initial]);
    expect(codexThemeMocks.attach).toHaveBeenCalledWith(
      terminal, mode, TERMINAL_PALETTE_THEMES[initial].background,
    );
    const fitCount = terminalMocks.fit.mock.calls.length;
    const sentCount = socket.send.mock.calls.length;

    themeMocks.context = { theme: mode, palette: next };
    view.rerender(
      <LiveTerminal session="agent" ignoreSize={false} theme={mode} agentKind="codex" {...callbacks} />,
    );

    expect(terminal.options.theme).toBe(TERMINAL_PALETTE_THEMES[next]);
    expect(codexThemeMocks.setTheme).toHaveBeenLastCalledWith(
      mode, TERMINAL_PALETTE_THEMES[next].background,
    );
    expect(codexThemeMocks.attach).toHaveBeenCalledTimes(1);
    expect(codexThemeMocks.dispose).not.toHaveBeenCalled();
    expect(terminalMocks.instances).toHaveLength(1);
    expect(socketMocks.instances).toHaveLength(1);
    expect(socket.close).not.toHaveBeenCalled();
    expect(terminalMocks.fit).toHaveBeenCalledTimes(fitCount);
    expect(socket.send).toHaveBeenCalledTimes(sentCount);
  });

  it("honors an explicit terminal mode when it differs from the surrounding palette", () => {
    themeMocks.context = { theme: "dark", palette: "nord" };
    render(<LiveTerminal session="agent" ignoreSize={false} theme="light" {...callbacks} />);
    expect(terminalMocks.instances[0].options.theme).toBe(LIGHT_TERMINAL_THEME);
  });

  it("adapts a detected Codex composer across theme changes without reconnecting or sending input", () => {
    const view = render(
      <LiveTerminal session="agent" ignoreSize={false} theme="dark" agentKind="shells" {...callbacks} />,
    );
    const terminal = terminalMocks.instances[0];
    const socket = socketMocks.instances[0];
    act(() => socket.emit("open"));
    expect(codexThemeMocks.attach).not.toHaveBeenCalled();

    view.rerender(
      <LiveTerminal session="agent" ignoreSize={false} theme="dark" agentKind="codex" {...callbacks} />,
    );
    expect(codexThemeMocks.attach).toHaveBeenCalledWith(terminal, "dark", DARK_TERMINAL_THEME.background);
    view.rerender(
      <LiveTerminal session="agent" ignoreSize={false} theme="light" agentKind="codex" {...callbacks} />,
    );
    expect(codexThemeMocks.attach).toHaveBeenCalledTimes(1);
    expect(codexThemeMocks.setTheme).toHaveBeenLastCalledWith("light", LIGHT_TERMINAL_THEME.background);
    expect(terminalMocks.instances).toHaveLength(1);
    expect(socketMocks.instances).toHaveLength(1);
    expect(socket.send).not.toHaveBeenCalled();

    view.rerender(
      <LiveTerminal session="agent" ignoreSize={false} theme="light" agentKind="claude" {...callbacks} />,
    );
    expect(codexThemeMocks.dispose).toHaveBeenCalledTimes(1);
    expect(terminalMocks.instances).toHaveLength(1);
    expect(socket.send).not.toHaveBeenCalled();
  });

  it("ignores queued events from the disposed socket after switching sessions", async () => {
    const view = render(
      <LiveTerminal
        session="alpha"
        ignoreSize={false}
        theme="dark"
        {...callbacks}
      />,
    );
    const oldTerminal = terminalMocks.instances[0];
    const oldSocket = socketMocks.instances[0];
    let resolveLateBlob: ((data: ArrayBuffer) => void) | undefined;
    const lateBlob = new Blob();
    Object.defineProperty(lateBlob, "arrayBuffer", {
      configurable: true,
      value: vi.fn(() => new Promise<ArrayBuffer>((resolve) => {
        resolveLateBlob = resolve;
      })),
    });
    oldSocket.emitMessage(lateBlob);

    view.rerender(
      <LiveTerminal
        session="beta"
        ignoreSize={false}
        theme="dark"
        {...callbacks}
      />,
    );

    const activeSocket = socketMocks.instances[1];
    activeSocket.emit("open");
    const stateCallCount = callbacks.onStateChange.mock.calls.length;

    oldSocket.emit("open");
    oldSocket.emitMessage(JSON.stringify({ type: "ready", paneId: "%old" }));
    oldSocket.emitMessage(new ArrayBuffer(2));
    resolveLateBlob?.(new ArrayBuffer(2));
    await Promise.resolve();

    expect(oldTerminal.dispose).toHaveBeenCalledOnce();
    expect(oldTerminal.write).not.toHaveBeenCalled();
    expect(callbacks.onPaneChange).not.toHaveBeenCalled();
    expect(callbacks.onStateChange).toHaveBeenCalledTimes(stateCallCount);
    expect(activeSocket.send).not.toHaveBeenCalled();
  });
});

describe("LiveTerminal desktop attachment drops", () => {
  function attachmentTransfer(file: File) {
    return {
      items: [{ kind: "file", type: file.type }],
      files: [file],
      dropEffect: "none",
    };
  }

  it("uploads a dropped file and pastes its path without Enter", async () => {
    const onUploadAttachment = vi.fn(async (_file: File, _signal: AbortSignal) => ({
      name: "context.json",
      path: "/uploads/context.json",
      terminalText: "/uploads/context.json",
      contentType: "application/json",
      size: 12,
    }));
    render(
      <LiveTerminal
        session="agent"
        ignoreSize={false}
        theme="dark"
        onUploadAttachment={onUploadAttachment}
        {...callbacks}
      />,
    );
    const socket = socketMocks.instances[0];
    socket.emit("open");
    socket.send.mockClear();
    const stage = screen.getByRole("tabpanel", { name: "agent live terminal" });
    const transfer = attachmentTransfer(new File(['{"ok":true}'], "context.json", {
      type: "application/json",
    }));

    expect(fireEvent.dragEnter(stage, { dataTransfer: transfer })).toBe(false);
    expect(screen.getByText("Drop files into terminal input")).toBeVisible();
    expect(fireEvent.dragOver(stage, { dataTransfer: transfer })).toBe(false);
    expect(transfer.dropEffect).toBe("copy");
    expect(fireEvent.drop(stage, { dataTransfer: transfer })).toBe(false);
    expect(stage).toHaveAttribute("aria-busy", "true");

    await waitFor(() => expect(socket.send).toHaveBeenCalledOnce());
    const frame = JSON.parse(String(socket.send.mock.calls[0][0])) as {
      type: string;
      id: string;
      data: string;
    };
    expect(frame).toMatchObject({
      type: "submit",
      data: "/uploads/context.json ",
      terminator: "none",
    });
    expect(frame.data).not.toContain("\r");
    expect(onUploadAttachment).toHaveBeenCalledOnce();
    expect(onUploadAttachment.mock.calls[0][1]).toBeInstanceOf(AbortSignal);

    act(() => socket.emitMessage(JSON.stringify({ type: "inputAck", id: frame.id })));
    expect(await screen.findByText("File path pasted")).toBeVisible();
    expect(screen.getByText("Inserted at the live terminal cursor without Enter."))
      .toBeVisible();
    expect(screen.getByRole("button", { name: "Copy uploaded file path" }))
      .toHaveAttribute("title", "/uploads/context.json");
    expect(stage).toHaveAttribute("aria-busy", "false");
  });

  it("surfaces a backend rejection for an empty file", async () => {
    const onUploadAttachment = vi.fn(async () => {
      throw new Error("attachment file cannot be empty");
    });
    render(
      <LiveTerminal
        session="agent"
        ignoreSize={false}
        theme="dark"
        onUploadAttachment={onUploadAttachment}
        {...callbacks}
      />,
    );
    socketMocks.instances[0].emit("open");
    const stage = screen.getByRole("tabpanel", { name: "agent live terminal" });
    const transfer = attachmentTransfer(new File([], "empty.txt", {
      type: "text/plain",
    }));

    fireEvent.dragEnter(stage, { dataTransfer: transfer });
    fireEvent.drop(stage, { dataTransfer: transfer });

    expect(await screen.findByRole("alert")).toHaveTextContent("File upload failed");
    expect(screen.getByRole("alert")).toHaveTextContent("attachment file cannot be empty");
    expect(onUploadAttachment).toHaveBeenCalledOnce();
  });

  it("leaves terminal file drops alone in the mobile layout", () => {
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
    render(
      <LiveTerminal
        session="agent"
        ignoreSize={false}
        theme="dark"
        onUploadAttachment={onUploadAttachment}
        {...callbacks}
      />,
    );
    socketMocks.instances[0].emit("open");
    const stage = screen.getByRole("tabpanel", { name: "agent live terminal" });
    const transfer = attachmentTransfer(new File(["notes"], "mobile.txt", {
      type: "text/plain",
    }));

    expect(fireEvent.dragEnter(stage, { dataTransfer: transfer })).toBe(true);
    expect(fireEvent.drop(stage, { dataTransfer: transfer })).toBe(true);
    expect(screen.queryByText("Drop files into terminal input")).not.toBeInTheDocument();
    expect(onUploadAttachment).not.toHaveBeenCalled();
  });

  it("aborts an in-flight upload instead of pasting it into a newly selected session", async () => {
    let finishUpload: ((value: {
      name: string;
      path: string;
      terminalText: string;
      contentType: "application/octet-stream";
      size: number;
    }) => void) | undefined;
    const onUploadAttachment = vi.fn((_file: File, _signal: AbortSignal) => new Promise<{
      name: string;
      path: string;
      terminalText: string;
      contentType: "application/octet-stream";
      size: number;
    }>((resolve) => {
      finishUpload = resolve;
    }));
    const terminalView = (session: string) => (
      <LiveTerminal
        session={session}
        ignoreSize={false}
        theme="dark"
        onUploadAttachment={onUploadAttachment}
        {...callbacks}
      />
    );
    const view = render(terminalView("alpha"));
    const oldSocket = socketMocks.instances[0];
    oldSocket.emit("open");
    oldSocket.send.mockClear();
    const transfer = attachmentTransfer(new File(["archive"], "late.tar", {
      type: "application/x-tar",
    }));
    fireEvent.drop(screen.getByRole("tabpanel", { name: "alpha live terminal" }), {
      dataTransfer: transfer,
    });
    await waitFor(() => expect(onUploadAttachment).toHaveBeenCalledOnce());
    const signal = onUploadAttachment.mock.calls[0][1];

    view.rerender(terminalView("beta"));
    expect(signal.aborted).toBe(true);
    finishUpload?.({
      name: "late.tar",
      path: "/uploads/late.tar",
      terminalText: "/uploads/late.tar",
      contentType: "application/octet-stream",
      size: 7,
    });
    await act(async () => Promise.resolve());

    expect(oldSocket.send).not.toHaveBeenCalled();
    expect(socketMocks.instances[1].send).not.toHaveBeenCalledWith(expect.stringContaining("late.tar"));
    expect(screen.queryByText("File path pasted")).not.toBeInTheDocument();
  });
});
