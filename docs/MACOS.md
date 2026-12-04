# Muxdeck for macOS

Muxdeck.app uses macOS WebKit to connect to your existing Muxdeck server. It
supports Apple silicon and Intel Macs running macOS 13 or later.

## Install and connect

Download **Muxdeck-macOS-universal** from the latest successful [macOS build](https://github.com/lovinrain/tmux-web-console/actions/workflows/macos.yml)
and extract `Muxdeck.app`. The build is ad hoc signed. If macOS blocks a
downloaded copy, build it locally with the Xcode Command Line Tools:

```bash
bash desktop/macos/build.sh
open build/macos/Muxdeck.app
```

On first launch, enter the full Muxdeck URL, including its base path, such as
`https://your-server.example/mux/`. A service reached through an SSH port forward
can use `http://127.0.0.1:7683/mux/`. Sign in as usual. Windows share the app's
sign-in, which is stored in its WebKit profile. **File → Open Muxdeck Server**
(⌘L) changes the address for future windows.

## Work across windows and displays

1. Open a workspace session or a named pane view.
2. Choose **Window → Split Workspace Across Windows** (⇧⌘D). The current window
   shows the sessions and the new navigator shows the workspace tabs and
   controls. With two connected displays, the navigator opens on the other one.
3. Select a session or pane view in the navigator to show it in the paired
   window. Use macOS window controls to move, tile, or resize either window.

**File → New Window** (⌘N) opens the Sessions dashboard. A saved workspace's
**New window** action opens it directly in an independent window. Split each
workspace separately if you want its own navigator.

Choose **Window → Join Workspace Windows** (⇧⌘D) to bring navigation back into
the sessions window. Closing either half restores the combined view in the
other. Closing a native window leaves its tmux sessions running.

The paired views require a server running the frontend that supports split
workspace windows.
