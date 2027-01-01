"""A stand-in for agents such as Claude and Codex, which draw the whole screen.

Usage: fullscreen_agent.py LOG [stuck]

Like them, it keeps its own scroll position, jumps to the latest output when it
receives a message, and stays put for new output once it is scrolled up. Its
header, input hint and footer change while it works. With `stuck`, it cannot be
scrolled. Each message it receives is added to the log as one JSON line.

tmux and Muxdeck recognize an agent by its command name, so start it with
`exec -a claude python3 fullscreen_agent.py LOG`.
"""

from __future__ import annotations

import json
import os
import re
import select
import sys
import time
import tty

KEYS = re.compile(
    rb"\x1b\[200~(?P<paste>.*?)\x1b\[201~|\x1b\[<(?P<wheel>6[45]);\d+;\d+M|\x1b\[(?P<page>[56])~"
    rb"|(?P<end>\x1b\[1;5F|\x1b\[F)|\x1b(?P<line>[\x19\x05])|(?P<enter>\r)|(?P<escape>\x1b\[[0-9;<]*[A-Za-z~]?)|(?P<text>.)",
    re.DOTALL,
)


def main() -> None:
    log = sys.argv[1]
    stuck = "stuck" in sys.argv[2:]
    tty.setraw(0)
    os.write(1, b"\x1b[?1049h\x1b[?1000h\x1b[?1006h\x1b[?2004h")
    transcript = [
        "- ok" if row % 7 == 3 else "" if row % 7 == 5 else f"Line {row:03d} of the first answer, side {row * 37 % 101}"
        for row in range(240)
    ]
    draft = ""
    top: int | None = None  # None follows the latest output
    answer: list[str] = []
    shown = ""
    while True:
        size = os.get_terminal_size(0)
        body = size.lines - 5
        last = max(0, len(transcript) - body)
        first = last if top is None or stuck else min(top, last)
        busy = bool(answer)
        frame = [f"agent  {len(transcript) * 3} tokens"]
        frame += [f"  {row}" for row in transcript[first:first + body]]
        frame += [""] * (body + 1 - len(frame))
        frame += [
            "=" * (size.columns - 1), f"> {draft or ('' if busy else 'Ask anything')}",
            "=" * (size.columns - 1), "esc to interrupt, working" if busy else "? for shortcuts, idle",
        ]
        painted = "\x1b[H" + "\r\n".join(row[:size.columns - 1] + "\x1b[K" for row in frame)
        if painted != shown:
            os.write(1, painted.encode())
            shown = painted
        if not select.select([0], [], [], 0.03)[0]:
            if answer:
                transcript.append(answer.pop(0))
            continue
        for key in KEYS.finditer(os.read(0, 65536)):
            move = 0
            if key["paste"] is not None:
                draft += key["paste"].decode().replace("\r", "\n")
            elif key["wheel"]:
                move = -1 if key["wheel"] == b"64" else 1
            elif key["page"]:
                move = (body // 2) * (-1 if key["page"] == b"5" else 1)
            elif key["line"]:
                move = -1 if key["line"] == b"\x19" else 1
            elif key["end"]:
                top = None
            elif key["enter"] and draft:
                with open(log, "a", encoding="utf-8") as messages:
                    messages.write(json.dumps(draft) + "\n")
                transcript += ["", *(f"> {line}" for line in draft.split("\n")), ""]
                answer += [f"Row {row:02d} about {draft[:24]!r} at {time.time_ns() % 997}" for row in range(40)]
                draft = ""
                top = None
            elif key["text"]:
                draft += key["text"].decode(errors="replace")
            if move:
                last = max(0, len(transcript) - body)
                top = max(0, (last if top is None else top) + move)
                if top >= last:
                    top = None


if __name__ == "__main__":
    main()
