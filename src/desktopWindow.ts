import { useSyncExternalStore } from "react";
import type { ThemePaletteId } from "./themePresets";

export type DesktopWindow = {
  view: "navigation" | "sessions";
  pair: string;
  controlWindow?: boolean; // Opener-based clients (0.1.7 and 0.1.8).
  nativeControls?: boolean;
};
type WindowThemeChoice = { id: ThemePaletteId; name: string };

export const WINDOW_THEME_REQUEST_EVENT = "muxdeck:window-theme";

declare global {
  interface Window {
    muxdeckDesktopWindow?: DesktopWindow | null;
    muxdeckNativeWindow?: {
      id: string;
      supportsControlWindow?: boolean;
      sendControl?: (message: unknown) => Promise<unknown>;
      receiveControl?: (message: unknown) => unknown;
      reportTheme: (state: { selected: ThemePaletteId; choices: readonly WindowThemeChoice[]; nativeControls?: boolean }) => void;
    };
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
