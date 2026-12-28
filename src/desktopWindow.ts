import { useSyncExternalStore } from "react";
import type { ThemePaletteId } from "./themePresets";

export type DesktopWindow = { view: "navigation" | "sessions"; pair: string; controlWindow?: boolean };
type WindowThemeChoice = { id: ThemePaletteId; name: string };

export const WINDOW_THEME_REQUEST_EVENT = "muxdeck:window-theme";

declare global {
  interface Window {
    muxdeckDesktopWindow?: DesktopWindow | null;
    muxdeckNativeWindow?: {
      id: string;
      supportsControlWindow?: boolean;
      reportTheme: (state: { selected: ThemePaletteId; choices: readonly WindowThemeChoice[] }) => void;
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
