import { act, renderHook } from "@testing-library/react";
import { afterEach, expect, it, vi } from "vitest";
import type { InputBarHandle } from "./components/InputBar";
import type { LiveTerminalHandle } from "./components/LiveTerminal";
import { useNativeControls } from "./useNativeControls";

const view = { view: "sessions", pair: "split", nativeControls: true } as const;

function setup(controls = false, sendControl = vi.fn().mockResolvedValue(null)) {
  const bridge: NonNullable<Window["muxdeckNativeWindow"]> = {
    id: "fixture", reportTheme: vi.fn(), sendControl,
  };
  window.muxdeckNativeWindow = bridge;
  const input = { getDraft: () => "kept", replaceDraft: vi.fn() };
  const terminal = { submit: vi.fn().mockResolvedValue(true), send: vi.fn() };
  const endpoints = {
    connection: "live" as const, ignoreSize: false, setIgnoreSize: vi.fn(), keepView: vi.fn(),
    terminal: { current: terminal as unknown as LiveTerminalHandle },
    input: { current: input as unknown as InputBarHandle },
  };
  const page = controls ? { ...view, view: "navigation" as const } : view;
  const hook = renderHook((key: string) => useNativeControls(page, key, endpoints), { initialProps: "alpha" });
  return { ...hook, bridge, input, terminal, endpoints };
}

afterEach(() => {
  delete window.muxdeckNativeWindow;
  vi.useRealTimers();
});

it("only accepts actions for the current pair, pane and visit", async () => {
  const { bridge, terminal, rerender, endpoints } = setup();
  const receive = (message: object) => bridge.receiveControl?.(message);
  const connect = { pair: view.pair, session: "alpha", from: "control", type: "connect" };
  let to!: string;
  act(() => { to = (receive(connect) as { from: string }).from; });
  const submit = { ...connect, to, type: "submit", text: "one", terminator: "enter" };
  expect(receive({ ...submit, pair: "other" })).toBeNull();
  expect(receive({ ...submit, session: "beta" })).toBeNull();
  expect(receive({ ...submit, from: "closed-control" })).toBeNull();
  expect(await receive(submit)).toBe(true);
  expect(terminal.submit).toHaveBeenCalledExactlyOnceWith("one", "enter");
  rerender("beta");
  rerender("alpha");
  act(() => { receive(connect); });
  expect(receive(submit)).toBeNull();
  expect(receive({ ...submit, type: "clear" })).toBeNull();
  expect(receive({ ...submit, type: "size", ignoreSize: true })).toBeNull();
  expect(terminal.submit).toHaveBeenCalledOnce();
  expect(terminal.send).not.toHaveBeenCalled();
  expect(endpoints.setIgnoreSize).not.toHaveBeenCalled();
});

it("recovers a missed handshake but never retries a failed terminal action", async () => {
  vi.useFakeTimers();
  const post = vi.fn().mockRejectedValueOnce(new Error("loading")).mockResolvedValueOnce({
    from: "owner", status: { connection: "live", ignoreSize: true }, draft: "from the owner",
  }).mockRejectedValue(new Error("offline"));
  const { result, input, unmount } = setup(true, post);
  expect(result.current.ready).toBe(false);
  await act(() => vi.advanceTimersByTimeAsync(300));
  expect(result.current.ready).toBe(true);
  expect(input.replaceDraft).toHaveBeenCalledExactlyOnceWith("from the owner");
  expect(await result.current.submit("do not repeat", "tab")).toBe(false);
  await act(() => vi.advanceTimersByTimeAsync(5000));
  expect(post.mock.calls.map(([message]) => message.type)).toEqual(["connect", "connect", "submit"]);
  unmount();
  expect(window.muxdeckNativeWindow?.receiveControl).toBeUndefined();
});

it("keeps live status when the initial connecting reply arrives last", async () => {
  let resolve!: (reply: unknown) => void;
  const post = vi.fn().mockReturnValue(new Promise((done) => { resolve = done; }));
  const { result, bridge } = setup(true, post);
  const [connect] = post.mock.calls[0];
  const status = { connection: "live", ignoreSize: true };
  bridge.receiveControl?.({ ...connect, type: "status", to: connect.from, from: "owner", status });
  expect(result.current.ready).toBe(false);
  await act(async () => resolve({
    from: "owner", draft: "kept", status: { connection: "connecting", ignoreSize: false },
  }));
  expect(result.current.ready).toBe(true);
  expect(result.current.status).toEqual(status);
});
