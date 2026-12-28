import { useLayoutEffect, useRef, useState, type ReactNode } from "react";
import { createPortal, flushSync } from "react-dom";
import type { DesktopWindow } from "./desktopWindow";

const HOST_EVENT = "muxdeck:control-host";
const readyChannel = (pair: string) => new BroadcastChannel(`muxdeck:control-ready:${pair}`);

export function renderInControlWindow(target: HTMLElement | null, content: ReactNode) {
  return target ? createPortal(content, target) : content;
}

// A split has two independent app roots. Only the console owns a terminal,
// draft and actions. The Navigator offers it a DOM destination for those controls.
export function useControlWindowTarget(presentation: DesktopWindow | null) {
  const [target, setTarget] = useState<HTMLElement | null>(null);
  const pair = presentation?.view === "sessions" && presentation.controlWindow ? presentation.pair : null;
  useLayoutEffect(() => {
    const native = window.muxdeckNativeWindow;
    if (!native || typeof BroadcastChannel !== "function") return;
    native.supportsControlWindow = true;
    return () => { delete native.supportsControlWindow; };
  }, []);

  useLayoutEffect(() => {
    if (!pair) return;
    const receive = (event: Event) => {
      const { host, active } = (event as CustomEvent<{ host: HTMLElement; active: boolean }>).detail;
      if (!active) {
        setTarget((previous) => previous === host ? null : previous);
        return;
      }
      const child = host.ownerDocument.defaultView;
      const other = child?.muxdeckDesktopWindow;
      if (child?.opener !== window || other?.pair !== pair || other.view !== "navigation") return;
      if (other.controlWindow && host.isConnected) setTarget(host);
    };
    // Closing a document does not unmount its React tree. Remove the live
    // portals synchronously or the other window keeps a second, stale editor.
    const detach = () => flushSync(() => setTarget(null));
    // A reload of the opener loses its reference to the child. Ask the
    // still-open Navigator to offer its host again. Only readiness is broadcast.
    const requestHost = () => {
      const channel = readyChannel(pair);
      channel.postMessage("ready");
      channel.close();
    };
    window.addEventListener(HOST_EVENT, receive);
    window.addEventListener("pagehide", detach);
    window.addEventListener("pageshow", requestHost);
    requestHost();
    return () => {
      window.removeEventListener(HOST_EVENT, receive);
      window.removeEventListener("pagehide", detach);
      window.removeEventListener("pageshow", requestHost);
      setTarget(null);
    };
  }, [pair]);
  return pair ? target : null;
}

export function ControlWindowHost({ pair, sessionName }: { pair: string; sessionName: string | null }) {
  const ref = useRef<HTMLElement>(null);
  // Either window can select a session first. Keep the portal mounted (so
  // pinned widgets and terminal layout stay put), but hide stale controls.
  useLayoutEffect(() => {
    const host = ref.current!;
    const sync = () => {
      const header = host.querySelector<HTMLElement>(":scope > [data-control-session]");
      host.toggleAttribute("data-ready", header?.dataset.controlSession === sessionName);
    };
    const observer = new MutationObserver(sync);
    observer.observe(host, { childList: true, subtree: true, attributeFilter: ["data-control-session"] });
    sync();
    return () => observer.disconnect();
  }, [sessionName]);

  useLayoutEffect(() => {
    const host = ref.current;
    if (!host || !window.opener) return;
    const offer = (active: boolean) => {
      try {
        window.opener?.dispatchEvent(new CustomEvent(HOST_EVENT, { detail: { host, active } }));
      } catch { /* An opener on a different origin cannot host a paired console. */ }
    };
    const connect = () => offer(true);
    const disconnect = () => offer(false);
    const channel = readyChannel(pair);
    channel.onmessage = connect;
    window.addEventListener("pageshow", connect);
    window.addEventListener("pagehide", disconnect);
    connect();
    return () => {
      channel.close();
      window.removeEventListener("pageshow", connect);
      window.removeEventListener("pagehide", disconnect);
      disconnect();
    };
  }, [pair]);

  return (
    <section ref={ref} className="console-shell desktop-control-panel"
      data-desktop-focus="false" data-console-header-tray="false"
      aria-label="Session controls and staged input">
      <p className="desktop-control-placeholder" role="status">
        {sessionName ? `Waiting for ${sessionName} in the sessions window…` : "Select a session to use its controls."}
      </p>
    </section>
  );
}
