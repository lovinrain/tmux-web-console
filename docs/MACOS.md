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

Muxdeck starts with `https://la.99818888.xyz/mux/`. Sign in as usual. Windows
for the same server share the app's WebKit profile.

## Choose a server

Use **Server** in the macOS menu bar to open a server in a new window.

| Menu item | Shortcut | Address |
| --- | --- | --- |
| LA (la.99818888.xyz) | ⌥⌘1 | `https://la.99818888.xyz/mux/` |
| Localhost (port 7683) | ⌥⌘2 | `http://localhost:7683/` |
| Custom Server… | ⌘L | Enter your console URL, including any base path |

Custom addresses support HTTPS and loopback HTTP. The checked server is used
on the next launch and for **File → New Window** (⌘N). The custom dialog
remembers the last custom URL, and each open window keeps its own server.

## Work across windows and displays

1. Open a workspace session or a named pane view.
2. Choose **Window → Split Workspace Across Windows** (⇧⌘D). The current window
   shows the sessions and the new Navigator shows the workspace tabs in a
   single-column tree, with child tabs indented beneath their parents. With two
   connected displays, the Navigator opens on the other one.
3. Select a session or pane view in the navigator to show it in the paired
   window. Use macOS window controls to move, tile, or resize either window.

Choose **Window → Keep Navigator on Top** from either half of a split to keep
its Navigator above other apps’ windows on the same desktop. A checkmark shows
when the Navigator is pinned. Choose the command again to unpin it.

Press **⌥⌘N** or choose **Window → Show Navigator** to bring the paired
Navigator forward and give it keyboard focus, including when it is minimized.
Change the shortcut in **Muxdeck → Settings…** (⌘,) by pressing a Command
combination with a letter or number and choosing **Save**.

Workspace shortcuts such as `Ctrl+Shift+2` to select the second tab and
`Ctrl+Shift+;` to find a tab also work in a narrow Navigator. Use
`Ctrl+Shift+Z` to see the shortcuts available there.

**File → New Window** (⌘N) opens the Sessions dashboard. A saved workspace's
**New window** action opens it directly in an independent window. Split each
workspace separately if you want its own navigator.

From a regular window, choose **Window → Merge All Windows** to group regular
Muxdeck windows into macOS tabs. Paired Navigator and Sessions windows stay
separate.

Choose **Window → Join Workspace Windows** (⇧⌘D) to bring navigation back into
the sessions window. Closing either half restores the combined view in the
other. Closing a native window leaves its tmux sessions running.

The paired views require a server running the frontend that supports split
workspace windows.

### Put session controls and staged input on the second display

The default split keeps the header and staged input with the terminal. To
move both to the Navigator, open **Muxdeck → Settings…** (⌘,), check
**Use Control Window**, and choose **Save**. **Window → Use Control Window**
toggles the same setting. It applies to open splits and is remembered across
launches. A combined window stays combined until you split it with ⇧⌘D.

With the setting on, the **Control Window** contains the Navigator tree,
the selected session's controls, and a larger staged editor. The other
window keeps the live terminal and terminal shortcut keys. Selecting a tab
or focusing another pane changes the controls and draft together. **Shift+Enter**
sends to the selected session through its existing terminal connection.
The Control Window opens on the other display when available.

Use **Window → Show Control Window** or the existing Navigator shortcut to
bring it forward. **Keep Control Window on Top** pins it. Turn the setting
off to return the controls and draft to the sessions window while keeping
the Navigator separate. Joining or closing a window still restores one
combined view.

This option requires Muxdeck.app 0.1.7 or later and a server with Control
Window support. Earlier apps keep the original split. With an older frontend
that supports only the Navigator, the app falls back to that layout.

## Set the Navigator text size

Use **View → Navigator Text Size** to scale the Navigator. **100%** restores
its original size. The paired session window keeps its own size. Your most
recent choice becomes the default for new Navigator windows.

## Choose a theme for each window

Click the window you want to change, then choose **View → Window Theme** in
the macOS menu bar. The checkmark shows the active palette for that window.
For example, choose **Paper** for the Navigator and **Nord** for its session
window. Each window keeps its choice as you switch sessions or reload it.
