import { useCallback, useLayoutEffect, useMemo, useRef, useState, type RefObject } from "react";
import type { DesktopWindow } from "./desktopWindow";
import type { InputBarHandle } from "./components/InputBar";
import type { LiveTerminalHandle } from "./components/LiveTerminal";
import { CLEAR_TERMINAL_INPUT_SEQUENCE, type TerminalSubmissionTerminator } from "./terminalInput";
import type { ConnectionState } from "./types";

interface Status {
  connection: ConnectionState;
  ignoreSize: boolean;
}
interface Endpoints extends Status {
  input: RefObject<InputBarHandle | null>;
  terminal: RefObject<LiveTerminalHandle | null>;
  keepView: LiveTerminalHandle["submit"];
  setIgnoreSize: (value: boolean) => void;
}
type Action =
  | { type: "ready" | "connect" | "leave" | "clear" }
  | { type: "status"; status: Status }
  | { type: "draft"; text: string }
  | { type: "size"; ignoreSize: boolean }
  | { type: "submit"; text: string; terminator: TerminalSubmissionTerminator; keepView: boolean };
type Message = Action & { pair: string; session: string; from: string; to?: string };
interface Peer {
  local: string;
  remote: string;
  status: Status;
}

async function post(message: Message) {
  try { return await window.muxdeckNativeWindow?.sendControl?.(message); }
  catch { return null; } // The partner can be loading, closing or already on another session.
}

/** Only the active console in each native window registers. Pair and session
 * identities fence selection changes. A fresh endpoint ID also rejects late
 * requests after leaving a pane and returning to it. */
export function useNativeControls(view: DesktopWindow | undefined, session: string | null, endpoints: Endpoints) {
  const controls = view?.view === "navigation";
  const pair = view?.pair;
  const link = useMemo(() => pair && session
    ? { pair, session, from: crypto.randomUUID() } : null, [pair, session, controls]);
  const [connected, setConnected] = useState<Peer | null>(null);
  const peer = connected?.local === link?.from ? connected : null;
  const current = useRef(endpoints);
  const applying = useRef(false);
  useLayoutEffect(() => { current.current = endpoints; });

  const applyDraft = useCallback((text: string) => {
    const input = current.current.input.current;
    if (!input || input.getDraft() === text) return;
    applying.current = true;
    try { input.replaceDraft(text); } finally { applying.current = false; }
  }, []);

  useLayoutEffect(() => {
    const bridge = window.muxdeckNativeWindow;
    if (!bridge?.sendControl || !link) return;
    let disposed = false;
    let remote: string | undefined;
    let pendingStatus: { from: string; status: Status } | undefined;
    let attempt = 0;
    let retry: number | undefined;
    const status = () => ({ connection: current.current.connection, ignoreSize: current.current.ignoreSize });
    const connect = async () => {
      window.clearTimeout(retry);
      const id = ++attempt;
      const reply = await post({ ...link, type: "connect" }) as
        { from: string; status: Status; draft: string } | null;
      if (disposed || attempt !== id) return;
      // WebKit can deliver the first message before the other page finishes
      // its navigation. Only the connection request is safe to retry.
      if (!reply?.from) {
        retry = window.setTimeout(connect, Math.min(2000, 250 * id));
        return;
      }
      remote = reply.from;
      applyDraft(reply.draft);
      // A terminal can become live while the initial reply is still in
      // transit. Prefer the update addressed to this exact visit.
      const latest = pendingStatus?.from === remote ? pendingStatus.status : reply.status;
      pendingStatus = undefined;
      setConnected({ local: link.from, remote, status: latest });
    };

    const receive = (data: unknown) => {
      const message = data as Message;
      if (!message || message.pair !== link.pair || message.session !== link.session || disposed) return null;
      if (controls && message.type === "ready") {
        if (remote !== message.from) void connect();
        return true;
      }
      if (!controls && message.type === "connect") {
        remote = message.from;
        setConnected({ local: link.from, remote, status: status() });
        return { from: link.from, status: status(), draft: current.current.input.current?.getDraft() ?? "" };
      }
      if (message.to !== link.from) return null;
      if (controls && message.type === "status" && message.from !== remote) {
        pendingStatus = { from: message.from, status: message.status };
        return true;
      }
      if (message.from !== remote) return null;
      if (message.type === "leave") {
        remote = undefined;
        setConnected(null);
        if (controls) void connect();
        return true;
      }
      if (message.type === "draft") {
        applyDraft(message.text);
        return true;
      }
      if (controls) {
        if (message.type === "status") {
          setConnected({ local: link.from, remote, status: message.status });
        }
        return true;
      }
      const owner = current.current;
      if (message.type === "size") {
        owner.setIgnoreSize(message.ignoreSize);
        return true;
      }
      const terminal = owner.terminal.current;
      if (!terminal || owner.connection !== "live") return false;
      if (message.type === "clear") return terminal.send(CLEAR_TERMINAL_INPUT_SEQUENCE);
      if (message.type === "submit") {
        const submit = message.keepView ? owner.keepView : terminal.submit;
        return submit(message.text, message.terminator);
      }
      return false;
    };
    bridge.receiveControl = receive;
    if (controls) void connect();
    else void post({ ...link, type: "ready" });
    const leave = () => {
      if (remote) void post({ ...link, type: "leave", to: remote });
    };
    window.addEventListener("pagehide", leave);
    return () => {
      disposed = true;
      window.clearTimeout(retry);
      if (bridge.receiveControl === receive) delete bridge.receiveControl;
      window.removeEventListener("pagehide", leave);
      leave();
    };
  }, [applyDraft, controls, link]);

  const request = useCallback((action: Action) => {
    if (!link || !peer) return Promise.resolve(false);
    return post({ ...link, ...action, to: peer.remote }).then((ack) => ack === true);
  }, [link, peer]);

  const { connection, ignoreSize } = endpoints;
  useLayoutEffect(() => {
    if (!controls && peer) void request({ type: "status", status: { connection, ignoreSize } });
  }, [controls, peer, request, connection, ignoreSize]);
  const edit = useCallback((text: string) => {
    if (!applying.current) void request({ type: "draft", text });
  }, [request]);
  return {
    controls,
    ready: !!peer,
    status: controls ? peer?.status : undefined,
    edit: peer ? edit : undefined,
    submit: (text: string, terminator: TerminalSubmissionTerminator, keepView = false) =>
      request({ type: "submit", text, terminator, keepView }),
    clear: () => request({ type: "clear" }),
    setSize: (ignoreSize: boolean) => request({ type: "size", ignoreSize }),
  };
}
