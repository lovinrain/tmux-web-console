# Send and keep the reading view

**Send & keep view** sends a message and leaves the terminal where you are
reading. It is an optional action beside **Send + Enter** in the staged input on
desktop, and in the floating input used in Focus. The existing Send, Send +
Enter, Send + Tab and Shift+Enter still return to the latest output. Mobile
input keeps its existing controls.

The terminal stays live. Paging and line scrolling continue from that place,
and **Live** returns to the newest output. Other browser tabs and sessions keep
their own views.

## How a program stays in place

Programs on the normal screen, such as Antigravity, OMP and shells, scroll in
tmux history. Muxdeck sends the message without leaving history. At the latest
output it enters history in the same step, so the screen stays as it was. The
text that you then type goes to the staged input, as described in
[how live terminals work](REFERENCE.md#how-live-terminals-work).

Full-screen Claude, Codex, Grok and OpenCode jump to their latest output with
each message. Muxdeck remembers the text on screen, sends the message, and then
scrolls the agent back until that text is in the same rows. This usually takes
less than a second, or a few seconds from far up. New output and further input
wait meanwhile, so nothing moves on the screen. A short **Keeping your place…**
label appears if it takes longer.

An agent has one scroll position for everyone who looks at it. Another window or
device with the same session sees it jump and come back.

While a whole conversation still fits on the screen, there is nothing to scroll
back to, and the view follows new output as usual.

## When the place cannot be kept

Muxdeck never scrolls other full-screen programs, because the same keys can mean
something else to them. A place can also be gone, for example after `/clear`, or
too far up to reach in time. Muxdeck then covers the terminal with a picture of
the text that was on screen. The message is delivered either way.

A **View held** banner identifies the session, the time of the picture, and the
current agent/connection state. The live terminal continues behind the picture.
Further messages keep the same picture. It cannot send terminal keystrokes or
mouse input; use the input box for more questions. Choose **Back to live** (or
the existing Live control) to remove the picture, return the terminal to its
latest output, and acknowledge its current completion marker. New completion
events do not mark themselves read while the picture is up.

The picture shows the visible area only. It is not selectable terminal text, and
it scrolls if it no longer fits. Use the existing transcript/history tools for
older output and text exports. Only one is retained per console view, in browser
memory. It is released on Back to live, a workspace/session/pane identity
change, or closing/reloading the page. It is never uploaded to the note-image
store or written to localStorage, and needs no server retention or migration.

If the picture fails as well, the terminal shows its latest output and a notice
says that the message was sent. If delivery is not confirmed, the draft remains
and Muxdeck does not retry automatically. Check the terminal before sending an
uncertain message again.

The feature uses the same authenticated [terminal WebSocket](API.md#terminal-websocket)
as the regular composer. Deploy backend and frontend together: with an older
backend, every send falls back to the picture.
