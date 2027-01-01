"""Scroll a full-screen agent back to the text it was showing.

Claude, Codex, Grok and OpenCode keep their own scroll position and jump to the
latest output when they receive a message. None of them reports where it was, so
this pages up and recognizes the text itself. They hold a position once scrolled
up, so new output does not move it afterwards.
"""

from __future__ import annotations

import asyncio
import re
from collections import Counter, defaultdict
from collections.abc import Awaitable, Callable, Collection, Sequence
from typing import NamedTuple

# Other programs may give these keys another meaning, such as moving a cursor.
RESTORABLE_AGENTS = frozenset({"claude", "codex", "grok", "opencode"})

PAGE_UP = b"\x1b[5~"
PAGE_DOWN = b"\x1b[6~"
# An agent normally jumps within 0.1 seconds. Wait longer while it has not
# reacted to the message at all, because a busy machine delays both.
JUMP_SECONDS = 0.8
SLOW_JUMP_SECONDS = 2.5
SEARCH_SECONDS = 4.0
PAGE_SECONDS = 0.4
# Claude ignores one step after each change of direction, so do not wait long.
LINE_SECONDS = 0.15
# With the time to read the screen this is longer than one frame, so two equal
# screens mean that painting has finished.
FRAME_SECONDS = 0.012

# Wide gaps separate a sidebar or a status from the conversation beside it.
PIECE = re.compile(r"\S+(?: \S+)*")
Row = tuple[tuple[int, str], ...]


def read_rows(screen: str) -> list[Row]:
    """Split every row into its pieces of text and the columns they start in."""
    return [
        tuple((piece.start(), piece.group()) for piece in PIECE.finditer(line) if len(piece.group()) > 2)
        for line in screen.split("\n")
    ]


class Match(NamedTuple):
    """Where earlier text is on a screen."""

    # How far to scroll up until the text is back in its own rows.
    distance: int
    # The share of its rows that agree, out of those that would be on screen.
    agreement: float
    # From the first to the last row that agrees.
    height: int
    # How much different text agrees.
    pieces: int


def find(text: Sequence[Row], screen: Sequence[Row], fixed: Collection[int] = ()) -> Match | None:
    """Look for text on a screen, or for the part of it that shows.

    The result is None if the text is off screen or too little of it shows to be
    sure. `fixed` rows belong to the agent's frame and never scroll.
    """
    shown: defaultdict[tuple[int, str], set[int]] = defaultdict(set)
    for row, pieces in enumerate(screen):
        if row not in fixed:
            for piece in pieces:
                shown[piece].add(row)
    wanted = {row: pieces for row, pieces in enumerate(text) if pieces and row not in fixed}
    enough = max(2, min(3, len({piece for pieces in wanted.values() for piece in pieces})))
    # Borders and lines such as "- ok" repeat and agree in many places, so
    # different text counts more than many rows.
    distances: defaultdict[int, set[tuple[int, str]]] = defaultdict(set)
    for row, pieces in wanted.items():
        for piece in pieces:
            for at in shown.get(piece, ()):
                distances[row - at].add(piece)
    for distance, agreed in sorted(distances.items(), key=lambda item: (-len(item[1]), abs(item[0])))[:5]:
        # Only rows that this distance would leave on screen can agree.
        due = {
            row: [piece for piece in pieces if row - distance in shown.get(piece, ())]
            for row, pieces in wanted.items()
            if 0 <= row - distance < len(screen) and row - distance not in fixed
        }
        rows = [row for row, found in due.items() if found]
        if 2 * len(rows) >= len(due) and len(agreed) >= enough:
            return Match(distance, len(rows) / len(due), rows[-1] - rows[0] + 1, len(agreed))
    return None


def line_keys(agent: str, rows: int, width: int, height: int) -> bytes:
    """Input that scrolls an agent up by about this many rows, or down if negative."""
    count = abs(rows)
    if agent == "opencode":
        # Ctrl+Alt+Y and Ctrl+Alt+E. Its wheel moves several rows at a time.
        return (b"\x1b\x19" if rows > 0 else b"\x1b\x05") * count
    if agent == "claude" and count > 3:
        # Claude speeds up in a burst: 6 steps move 8 rows and 12 move 26.
        count = 12 if count >= 26 else 6 if count >= 8 else 3
    column, row = (1, 2) if agent == "codex" else (max(1, width - 1), max(1, height // 2))
    return f"\x1b[<{64 if rows > 0 else 65};{column};{row}M".encode() * count


class PlaceKeeper:
    """Brings one agent back to what it showed before it received a message."""

    def __init__(
        self,
        before: str,
        keys: Callable[[int], bytes],
        look: Callable[[], Awaitable[str]],
        scroll: Callable[[bytes], Awaitable[bool]],
    ) -> None:
        self._text = read_rows(before)
        self._keys = keys
        self._read = look
        self._scroll = scroll
        self._clock = asyncio.get_running_loop().time
        self._sent = self._clock()

    async def _look(self) -> list[Row]:
        return read_rows(await self._read())

    async def restore(self) -> bool:
        """Return whether the text is back in its rows."""
        screen = await self._after_jump()
        if screen is None:
            return True
        # Text in the same place on both screens belongs to the agent's frame,
        # unless it repeats and just lines up again, like the border of a table.
        seen = Counter(piece for row in self._text for piece in row)
        self._text = [
            tuple(piece for piece in row if seen[piece] > 1 or piece not in now)
            for row, now in zip(self._text, screen, strict=False)
        ]
        fixed: set[int] | None = None
        page = 0  # How many rows one Page Up moves, once that is known
        pages = 1
        upward = True
        misses = 0
        turned = False
        deadline = self._clock() + SEARCH_SECONDS
        while self._clock() < deadline:
            if self._in_place(screen, fixed or ()):
                await asyncio.sleep(FRAME_SECONDS)
                screen = await self._look()
                if self._in_place(screen, fixed or ()):
                    return True
                continue
            match = find(self._text, screen, fixed or ())
            distance = match.distance if match else 0
            if match and distance:
                keys, step_up = self._keys(distance), distance > 0
                if match.pieces > 5 and match.agreement > 0.75:
                    # An agent can shift its rows while it loads older ones. If
                    # this text is gone after the step, look back for it. Less
                    # than this can be a similar table, so go on past it.
                    upward = not step_up
            else:
                keys, step_up = PAGE_UP * pages if upward else PAGE_DOWN, upward
            if not await self._scroll(keys):
                return False
            painted, moved = await self._after_step(
                screen, step_up, LINE_SECONDS if distance else PAGE_SECONDS,
                least=0 if distance or pages == 1 or not upward else 3 * page // 2,
            )
            if painted is None:
                # One end of the conversation, or an agent that ignores these
                # steps. Claude ignores one after each change of direction.
                misses += 1
                if misses == 3:
                    if distance or turned or fixed is None:
                        return False
                    upward, turned, misses = not upward, True, 0
                screen = await self._look()
                continue
            misses = 0
            same = {row for row, (a, b) in enumerate(zip(screen, painted, strict=False)) if a and a == b}
            fixed = same if fixed is None else fixed & same
            screen = painted
            if moved and not distance and not page and 4 * abs(moved.distance) > len(screen):
                # Some agents move half a screen per page. A step of up to 1.3
                # screens still always shows a third of the text.
                page = abs(moved.distance)
                pages = 2 if 1.3 * (moved.height + page) >= 2 * page else 1
        return False

    def _in_place(self, screen: list[Row], fixed: Collection[int]) -> bool:
        """Whether the text is back in its rows, and not just similar text."""
        # After a short step, repeated lines can pass for rows of the frame.
        matches = (find(self._text, screen, fixed), find(self._text, screen))
        return any(match and match.distance == 0 and match.agreement >= 0.6 for match in matches)

    async def _after_jump(self) -> list[Row] | None:
        """The screen after the agent moved to its latest output, or None if it stayed."""
        while True:
            screen = await self._look()
            match = find(self._text, screen)
            if not match or match.distance:
                await asyncio.sleep(FRAME_SECONDS)
                return await self._look()
            waited = self._clock() - self._sent
            if waited > (JUMP_SECONDS if screen != self._text else SLOW_JUMP_SECONDS):
                return None
            await asyncio.sleep(FRAME_SECONDS)

    async def _after_step(
        self, old: list[Row], upward: bool, patience: float, least: int,
    ) -> tuple[list[Row] | None, Match | None]:
        """The screen once a scroll step is painted, and where the old text went if it shows.

        An agent may paint a step of two pages one by one, so wait for `least`
        rows. There is no screen if nothing scrolled in this direction.
        """
        deadline = self._clock() + patience
        result: tuple[list[Row] | None, Match | None] = None, None
        while self._clock() < deadline:
            new = await self._look()
            pairs = list(enumerate(zip(old, new, strict=False)))
            still = {row for row, (a, b) in pairs if a == b}
            moved = find(old, new, still)
            if moved and moved.distance and (moved.distance < 0) == upward:
                result = new, moved
                if abs(moved.distance) >= least:
                    break
            # Without text in common, only a new page replaces most of the
            # screen. A working agent redraws a few rows of its frame, and its
            # output moves text by a few rows toward the top.
            elif 2 * (len(pairs) - len(still)) > sum(bool(a or b) for _, (a, b) in pairs) and not (
                moved and 3 * abs(moved.distance) < len(new)
            ):
                result = new, None
                break
            await asyncio.sleep(FRAME_SECONDS / 2)
        screen, moved = result
        return (await self._painted(screen) if screen else None), moved

    async def _painted(self, screen: list[Row]) -> list[Row]:
        """The screen once two looks in a row agree. Some agents glide to their new place."""
        for _ in range(20):
            await asyncio.sleep(FRAME_SECONDS)
            latest = await self._look()
            if sum(a != b for a, b in zip(screen, latest, strict=False)) <= 2:
                return latest
            screen = latest
        return screen
