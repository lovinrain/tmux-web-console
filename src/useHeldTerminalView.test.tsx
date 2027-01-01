import { act, renderHook, waitFor } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { LiveTerminalHandle, TerminalPlace } from "./components/LiveTerminal";
import type { TerminalCaptureSnapshot } from "./terminalCapture";
import { useHeldTerminalView } from "./useHeldTerminalView";

const createUrl = vi.fn(() => "blob:held-view");
const revokeUrl = vi.fn();
const NativeURL = URL;

function capture(): TerminalCaptureSnapshot {
  return { canvas: { toBlob: (callback: BlobCallback) => callback(new Blob(["image"], { type: "image/png" })) } as HTMLCanvasElement,
    width: 800, height: 600, cols: 80, rows: 24, lines: ["Earlier output"], textForArea: () => "Earlier output" };
}

function setup() {
  const resume = vi.fn();
  let settle!: (place: TerminalPlace) => void;
  const target = {
    capture: vi.fn(async () => capture()),
    submit: vi.fn(async () => true),
    submitKeepingPlace: vi.fn(() => ({
      accepted: Promise.resolve(true),
      place: new Promise<TerminalPlace>((resolve) => { settle = resolve; }),
      resume,
    })),
  };
  const terminal = { current: target as unknown as LiveTerminalHandle | null };
  const hook = renderHook(({ context, enabled }) => useHeldTerminalView(terminal, context, enabled), {
    initialProps: { context: "session-1:pane-1", enabled: true },
  });
  const send = async (text: string) => {
    let accepted = false;
    await act(async () => { accepted = await hook.result.current.submitKeepingView(text, "enter"); });
    return accepted;
  };
  const place = async (value: TerminalPlace) => { await act(async () => { settle(value); }); };
  return { ...hook, target, resume, send, place };
}

beforeEach(() => {
  vi.clearAllMocks();
  vi.stubGlobal("URL", class extends NativeURL {
    static createObjectURL = createUrl;
    static revokeObjectURL = revokeUrl;
  });
});
afterEach(() => vi.unstubAllGlobals());

describe("useHeldTerminalView", () => {
  it("stays in the live terminal when the program is still at the same place", async () => {
    const { result, target, resume, send, place } = setup();
    // The draft clears as soon as the message arrives, before the place is known.
    expect(await send("first question")).toBe(true);
    expect(resume).not.toHaveBeenCalled();
    await place("kept");
    expect(resume).toHaveBeenCalledOnce();
    expect(result.current.snapshot).toBeNull();
    expect(target.capture).not.toHaveBeenCalled();
    expect(target.submitKeepingPlace).toHaveBeenCalledExactlyOnceWith("first question", "enter");
  });

  it("covers the terminal with a picture of the earlier view before it catches up", async () => {
    const { result, target, resume, send, place } = setup();
    expect(await send("first question")).toBe(true);
    await place("lost");
    await waitFor(() => expect(resume).toHaveBeenCalledOnce());
    expect(target.capture).toHaveBeenCalledOnce();
    expect(target.capture.mock.invocationCallOrder[0]).toBeLessThan(resume.mock.invocationCallOrder[0]);
    const original = result.current.snapshot;
    expect(original?.url).toBe("blob:held-view");

    // More questions keep the same picture.
    expect(await send("second question")).toBe(true);
    expect(target.submit).toHaveBeenCalledExactlyOnceWith("second question", "enter");
    expect(target.submitKeepingPlace).toHaveBeenCalledOnce();
    expect(result.current.snapshot).toBe(original);
    act(() => result.current.release());
    expect(result.current.snapshot).toBeNull();
    expect(revokeUrl).toHaveBeenCalledExactlyOnceWith("blob:held-view");
  });

  it("says that the message was sent if the picture fails, and shows the terminal", async () => {
    const { result, target, resume, send, place } = setup();
    target.capture.mockRejectedValue(new Error("Hidden terminal"));
    expect(await send("question")).toBe(true);
    await place("lost");
    await waitFor(() => expect(resume).toHaveBeenCalledOnce());
    expect(result.current.error).toContain("was sent");
    expect(result.current.snapshot).toBeNull();
  });

  it("keeps the draft and shows the terminal when a message is not confirmed", async () => {
    const { result, target, resume, rerender, send } = setup();
    target.submitKeepingPlace.mockReturnValue({
      accepted: Promise.resolve(false), place: Promise.resolve("disconnected"), resume,
    });
    expect(await send("uncertain")).toBe(false);
    expect(resume).toHaveBeenCalledOnce();
    expect(result.current.snapshot).toBeNull();
    rerender({ context: "session-1:pane-1", enabled: false });
    expect(await send("offline")).toBe(false);
    expect(target.submitKeepingPlace).toHaveBeenCalledOnce();
  });

  it.each(["another session", "Live"])("shows no picture after switching to %s meanwhile", async (change) => {
    const { result, target, resume, rerender, send, place } = setup();
    await send("question");
    if (change === "Live") act(() => result.current.release());
    else {
      rerender({ context: "session-2:pane-2", enabled: true });
      rerender({ context: "session-1:pane-1", enabled: true });
    }
    await place("lost");
    expect(resume).toHaveBeenCalledOnce();
    expect(target.capture).not.toHaveBeenCalled();
    expect(result.current.snapshot).toBeNull();
  });

  it("discards a picture when its source changes or the page closes", async () => {
    const { result, rerender, unmount, send, place } = setup();
    await send("question");
    await place("lost");
    await waitFor(() => expect(result.current.snapshot).not.toBeNull());
    rerender({ context: "session-1:pane-2", enabled: true });
    expect(result.current.snapshot).toBeNull();
    expect(revokeUrl).toHaveBeenCalledExactlyOnceWith("blob:held-view");

    await send("question");
    await place("lost");
    await waitFor(() => expect(result.current.snapshot).not.toBeNull());
    unmount();
    expect(revokeUrl).toHaveBeenCalledTimes(2);
  });
});
