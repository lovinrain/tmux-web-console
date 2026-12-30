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

Use **Download navigator PNG** in the Navigator toolbar to save the entire
scrolling navigator as one image. This also works in the Control Window and
leaves out the separate controls and draft. Expand any groups or folds you
want to show before saving.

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

### Keep a session open while you navigate

Choose **Window → Fork Window** from the Sessions window, Navigator, or
Control Window. A temporary **Single tab** window opens on the session
shown in the Sessions window. Select another session in the Navigator and
only the original pair follows. Use **Fork Window** again in the temporary
window to open another copy.

The copies show the same live tmux session. Input and output are shared,
and closing a window leaves the session running. Each copy starts with the
terminal window’s theme and can be moved, resized, and themed independently.

Outside a split, forking a workspace copies its tabs with independent
navigation. Saved workspaces and their pane layouts still share edits.
Save a temporary pane layout’s workspace before forking that layout.

### Put session controls and staged input on the second display

In a workspace session or pane view, choose **Window → Use Control Window**.
From a combined window, this opens both windows immediately. If you already
have a Navigator, it becomes the Control Window in place. A checkmark means
the current workspace is using the Control Window. Choose the command again
to return to a Navigator-only split.

**Muxdeck → Settings…** (⌘,) remembers your choice across launches. The
default is off, so ⇧⌘D still opens a Navigator by itself. Turning the setting
on and saving it applies to open splits and opens the Control Window for the
current workspace. From the dashboard, Settings sets the default for future
splits. Joining a workspace leaves the saved preference intact.

With the setting on, the **Control Window** contains the Navigator tree,
the selected session's controls, and a larger staged editor. The other
window keeps the live terminal and terminal shortcut keys. Selecting a tab
or focusing another pane changes the controls and draft together. **Shift+Enter**
sends to the selected session through its existing terminal connection.
The Control Window opens on the other display when available.

Use **Window → Show Control Window** or the existing Navigator shortcut to
bring it forward. **Keep Control Window on Top** pins it. Joining or closing
a window restores one combined view.

Use Muxdeck.app 0.1.10 or later with a current server frontend. Quit any
older running copy before opening the replacement. The Mac app creates both
windows directly, including when WebKit blocks popups. Each pair exchanges
drafts and terminal actions only for the selected live session and pane.
During a switch, Send becomes available when both windows agree on the
destination and the terminal is connected. A server with an older frontend
can still use the original Navigator split.

Version 0.1.10 requests the current dashboard when opening a window. If
one window was already open during an upgrade and only the other supports
native controls, Muxdeck refreshes the older page once at its current session.
Your saved drafts and login stay in place. In 0.1.9, if both windows show
the same session but the Control Window keeps saying **Waiting**, select
the window with the terminal and choose **View → Reload** (⌘R).

## Set the Navigator text size

Use **View → Navigator Text Size** to scale the Navigator. **100%** restores
its original size. The paired session window keeps its own size. Your most
recent choice becomes the default for new Navigator windows.

## Choose a theme for each window

Click the window you want to change, then choose **View → Window Theme** in
the macOS menu bar. The checkmark shows the active palette for that window.
For example, choose **Paper** for the Navigator and **Nord** for its session
window. Each window keeps its choice as you switch sessions or reload it.
