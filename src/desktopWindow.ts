import { useSyncExternalStore } from "react";

type DesktopWindow = { view: "navigation" | "sessions"; pair: string };

declare global {
  interface Window {
    muxdeckDesktopWindow?: DesktopWindow | null;
  }
}

function subscribe(onChange: () => void) {
  window.addEventListener("muxdeck-desktop-window", onChange);
  return () => window.removeEventListener("muxdeck-desktop-window", onChange);
}

export function desktopWindow(): DesktopWindow | null {
  return window.muxdeckDesktopWindow ?? null;
}

export function useDesktopWindow(): DesktopWindow | null {
  return useSyncExternalStore(subscribe, desktopWindow);
}
