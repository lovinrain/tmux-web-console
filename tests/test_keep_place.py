"""Bring a full-screen agent back to the text it showed before a message."""
from __future__ import annotations

import asyncio
import contextlib
import json
import os
import shutil
import subprocess
import sys
import time
from collections.abc import AsyncIterator
from pathlib import Path

import pytest

from tests.test_native_scroll import tmux_supports_client_key_dispatch
from tmux_console import keep_place
from tmux_console.keep_place import (
    PAGE_DOWN,
    PAGE_UP,
    PlaceKeeper,
    find,
    line_keys,
    read_rows,
)
from tmux_console.pty_bridge import PtyBridge
from tmux_console.tmux import TmuxClient

AGENT = Path(__file__).with_name("fullscreen_agent.py")


def screen(*lines: str) -> list[keep_place.Row]:
    return read_rows("\n".join(lines))


def test_find_measures_how_far_text_moved():
    text = screen("one alpha", "two beta", "- ok", "three gamma", "four delta", "- ok")
    assert find(text, text) == (0, 1.0, 6, 5)
    lower = find(text, screen("new", "other", "one alpha", "two beta", "- ok", "three gamma"))
    assert lower is not None
    assert lower.distance == -2
    higher = find(text, screen("three gamma", "four delta", "- ok", "five", "six", "seven"))
    assert higher is not None
    assert higher.distance == 3


def test_find_needs_different_text_and_most_of_the_rows():
    text = screen("- ok", "one alpha", "- ok", "two beta", "- ok", "three gamma")
    # Repeated lines line up in many places without saying where the text is.
    assert find(text, screen("- ok", "unrelated", "- ok", "another", "- ok", "else")) is None
    assert find(text, screen("", "one alpha", "x is", "different", "text", "here")) is None
    assert find(text, screen("blank")) is None


def test_find_ignores_the_frame_around_the_conversation():
    text = screen("header 10%", "one alpha", "two beta", "three gamma", "> Ask anything", "? for help")
    now = screen("header 12%", "nothing", "else", "one alpha", ">", "esc to stop")
    assert find(text, now) is None
    # Two columns on a row count separately, so a sidebar does not hide the text.
    assert read_rows("left text   right side") == [((0, "left text"), (12, "right side"))]
    wide = screen("one alpha      10 tokens", "two beta", "three gamma      idle")
    match = find(wide, screen("one alpha      90 tokens", "two beta", "three gamma      busy"))
    assert match is not None
    assert match.distance == 0


def test_line_keys_follow_each_agent():
    assert line_keys("codex", 3, 80, 24) == b"\x1b[<64;1;2M" * 3
    assert line_keys("grok", -2, 80, 24) == b"\x1b[<65;79;12M" * 2
    assert line_keys("opencode", 2, 80, 24) == b"\x1b\x19" * 2
    assert line_keys("opencode", -1, 80, 24) == b"\x1b\x05"
    # Claude moves further than one row per step in a longer burst.
    assert [line_keys("claude", rows, 80, 24).count(b"<64;") for rows in (1, 3, 7, 8, 25, 26, 90)] == [
        1, 3, 3, 6, 6, 12, 12,
    ]


class Agent:
    """A full-screen agent without a terminal. Rows scroll between a header and a footer."""

    def __init__(self, *, page: int = 15, body: int = 15, top: int = 60, rows: int = 200) -> None:
        self.rows = [f"row {row} text {row * 7919 % 1009}" if row % 4 else "- ok" for row in range(rows)]
        self.page, self.body, self.top = page, body, top
        self.question = ["> question", "thinking"]
        self.answers = True
        self.delay = 0
        self.glides = False
        self.shifts: list[int] = []
        self.waiting: list[tuple[int, int]] = []
        self.jumps = True
        self.stuck = False
        self.skips_turns = False
        self.turned = 0
        self.keys: list[bytes] = []
        self.busy = False
        self.looks = 0

    @property
    def last(self) -> int:
        return len(self.rows) - self.body

    async def look(self) -> str:
        self.looks += 1
        while self.waiting and self.waiting[0][0] <= self.looks:
            self.top = min(self.last, max(0, self.top + self.waiting.pop(0)[1]))
        if self.busy and self.answers and self.looks % 5 == 0:
            self.rows.append(f"new {len(self.rows)}")
            if self.follows:
                self.top = self.last
        status = ["> ", f"esc to stop, {self.looks // 4} s"] if self.busy else ["> Ask anything", "? for help"]
        tokens = f"{self.looks // 4 * 31} tokens" if self.busy else "no tokens"
        return "\n".join([
            f"agent {tokens}", tokens, *self.rows[self.top:self.top + self.body], "=====", *status, tokens,
        ])

    def submit(self) -> None:
        self.busy = True
        self.follows = self.jumps
        if self.jumps:
            self.rows += self.question
            self.top = self.last

    async def scroll(self, keys: bytes) -> bool:
        self.keys.append(keys)
        if self.stuck:
            return True
        move = self.page * (keys.count(PAGE_DOWN) - keys.count(PAGE_UP)) - keys.count(b"<64;") + keys.count(b"<65;")
        if keys.count(b"<64;") and self.shifts:
            move -= self.shifts.pop(0)
        if move and self.skips_turns and keys.count(PAGE_UP) == 0 and self.turned != (move > 0):
            self.turned = move > 0
            return True
        self.follows = False
        if self.glides and keys.count(PAGE_UP) > 1:
            self.waiting += [(self.looks + 1 + 4 * page, -self.page) for page in range(keys.count(PAGE_UP))]
        else:
            self.waiting.append((self.looks + 1 + self.delay, move))
        return True

    async def keep(self) -> bool:
        before = await self.look()
        keeper = PlaceKeeper(before, lambda rows: line_keys("codex", rows, 80, 20), self.look, self.scroll)
        self.submit()
        return await keeper.restore()


@pytest.fixture(autouse=True)
def quick(monkeypatch: pytest.MonkeyPatch) -> None:
    monkeypatch.setattr(keep_place, "FRAME_SECONDS", 0.001)
    monkeypatch.setattr(keep_place, "PAGE_SECONDS", 0.05)
    monkeypatch.setattr(keep_place, "LINE_SECONDS", 0.03)
    monkeypatch.setattr(keep_place, "JUMP_SECONDS", 0.1)
    monkeypatch.setattr(keep_place, "SLOW_JUMP_SECONDS", 0.15)
    monkeypatch.setattr(keep_place, "SEARCH_SECONDS", 1.0)


@pytest.mark.parametrize(("page", "body", "top"), [
    (15, 15, 60),  # a page shows no row twice
    (7, 15, 3),  # half a screen per page
    (9, 12, 101),  # a short screen, where the frame is a large part
    (40, 44, 150),
    (15, 15, 184),  # one row above the latest output
])
async def test_the_same_rows_return_whatever_the_page_size(page, body, top):
    agent = Agent(page=page, body=body, top=top)
    assert await agent.keep()
    assert agent.top == top


async def test_a_busy_frame_is_not_mistaken_for_a_scrolled_page():
    # Its counters change in four rows before the agent gets to the Page Up.
    agent = Agent(page=9, body=12, top=61)
    agent.delay = 6
    assert await agent.keep()
    assert agent.top == 61


async def test_a_place_that_was_passed_is_found_on_the_way_back():
    # OpenCode can shift by a screen when it loads older rows.
    agent = Agent(page=13, body=15, top=75)
    agent.shifts = [40]
    assert await agent.keep()
    assert agent.top == 75
    assert PAGE_DOWN in agent.keys


async def test_two_pages_that_are_painted_one_by_one_are_waited_for():
    agent = Agent(page=7, body=15, top=90)
    agent.glides = True
    assert await agent.keep()
    assert agent.top == 90
    assert PAGE_UP * 2 in agent.keys


async def test_half_page_steps_are_doubled():
    agent = Agent(page=7, body=15, top=20)
    assert await agent.keep()
    assert agent.top == 20
    assert PAGE_UP * 2 in agent.keys
    assert PAGE_UP * 3 not in agent.keys


async def test_an_agent_that_skips_a_step_after_turning_round_is_kept():
    agent = Agent(page=13, body=15, top=75)
    agent.skips_turns = True
    assert await agent.keep()
    assert agent.top == 75


async def test_a_short_jump_through_repeated_borders_is_noticed():
    agent = Agent(page=7)
    agent.rows = [["├─────┼─────┤", "- ok", f"│ cell {row} │"][row % 3] for row in range(200)]
    agent.question = ["> question", "", "thinking"]
    agent.answers = False
    agent.top = reading = agent.last
    assert await agent.keep()
    assert agent.top == reading


async def test_an_agent_that_does_not_jump_is_left_alone():
    agent = Agent(top=40)
    agent.jumps = False
    assert await agent.keep()
    assert agent.keys == []


async def test_a_place_that_cannot_be_reached_is_reported():
    agent = Agent()
    agent.stuck = True
    assert not await agent.keep()

    # The text is gone, for example because the agent started a new conversation.
    agent = Agent(top=60)
    before = await agent.look()
    agent.rows = [f"fresh {row}" for row in range(50)]
    keeper = PlaceKeeper(before, lambda rows: line_keys("codex", rows, 80, 20), agent.look, agent.scroll)
    agent.submit()
    assert not await keeper.restore()
    assert PAGE_DOWN in agent.keys


async def test_scrolling_stops_when_the_pane_refuses_it():
    agent = Agent()

    async def refuse(keys: bytes) -> bool:
        agent.keys.append(keys)
        return False

    keeper = PlaceKeeper(await agent.look(), lambda rows: b"", agent.look, refuse)
    agent.submit()
    assert not await keeper.restore()
    assert len(agent.keys) == 1


class Console:
    """A Muxdeck attachment to the stand-in agent in a real tmux."""

    def __init__(self, directory: Path) -> None:
        self.directory = directory
        self.socket = f"muxdeck-keep-place-{os.getpid()}-{time.time_ns()}"
        self.client = TmuxClient(socket_name=self.socket)
        self.pane = ""

    def tmux(self, *args: str) -> str:
        return subprocess.check_output(["tmux", "-L", self.socket, "-f", "/dev/null", *args], text=True).strip()

    def start(self, name: str, *options: str) -> str:
        log = self.directory / f"{name}.jsonl"
        log.touch()
        return self.tmux(
            "new-session", "-d", "-P", "-F", "#{pane_id}", "-s", name, "-x", "90", "-y", "30",
            "bash", "-c", 'exec -a "$0" "$@"', "claude", sys.executable, str(AGENT), str(log), *options,
        )

    async def attach(self, name: str) -> None:
        self.pane = self.tmux("list-panes", "-t", f"={name}", "-F", "#{pane_id}")
        self.session = self.tmux("display-message", "-p", "-t", self.pane, "#{session_id}")
        await self.until(lambda: "Ask anything" in self.capture())
        self.bridge = await PtyBridge.attach(self.client.command_prefix, self.session, 90, 31)
        self.drain = asyncio.create_task(self._drain())
        await self.until(lambda: str(self.bridge.client_pid) in self.tmux("list-clients", "-F", "#{client_pid}"))

    async def _drain(self) -> None:
        while await self.bridge.read() is not None:
            pass

    async def close(self) -> None:
        with contextlib.suppress(AttributeError):
            await self.bridge.close()
            await self.drain
        with contextlib.suppress(subprocess.CalledProcessError):
            self.tmux("kill-server")

    async def until(self, condition) -> None:
        async with asyncio.timeout(4):
            while not condition():
                await asyncio.sleep(0.02)

    def capture(self) -> str:
        return self.tmux("capture-pane", "-p", "-t", self.pane)

    def conversation(self) -> list[str]:
        return [row for row in self.capture().splitlines() if row.startswith("  ")]

    def messages(self, name: str) -> list[str]:
        return [json.loads(line) for line in (self.directory / f"{name}.jsonl").read_text().splitlines()]

    async def submit(self, text: str, agent: str = "claude"):
        return await self.client.submit_keeping_place(
            self.bridge.client_pid, self.session, text.encode(), "enter", agent,
        )


@pytest.fixture
async def console(tmp_path: Path, monkeypatch: pytest.MonkeyPatch) -> AsyncIterator[Console]:
    monkeypatch.undo()  # Real screens need the real waits.
    console = Console(tmp_path)
    try:
        yield console
    finally:
        await console.close()


@pytest.mark.skipif(shutil.which("tmux") is None, reason="tmux is not installed")
@pytest.mark.skipif(not tmux_supports_client_key_dispatch(), reason="tmux predates send-keys -K")
@pytest.mark.parametrize("agent", ["claude", "opencode"])
async def test_a_real_screen_returns_to_the_same_text_while_the_agent_answers(console: Console, agent: str):
    console.start("target")
    await console.attach("target")
    console.start("other")  # The most recently used session must not receive anything.
    await console.client._run_command(
        [*console.client.command_prefix, "load-buffer", "-b", "page", "-"], input_data=PAGE_UP * 3 + b"\x1b[<64;1;1M",
    )
    console.tmux("paste-buffer", "-d", "-r", "-b", "page", "-t", console.pane)
    await console.until(lambda: "Line 239" not in console.capture())
    reading = console.conversation()

    submitted = await console.submit("please continue\nwith the tests", agent)
    assert not submitted.in_history
    assert submitted.keeper is not None
    assert await submitted.keeper.restore()

    assert console.conversation() == reading
    assert console.messages("target") == ["please continue\nwith the tests"]
    assert console.messages("other") == []
    await asyncio.sleep(0.3)
    assert "working" in console.capture()
    assert console.conversation() == reading
    assert console.tmux("list-buffers", "-F", "#{buffer_name}") == ""


@pytest.mark.skipif(shutil.which("tmux") is None, reason="tmux is not installed")
@pytest.mark.skipif(not tmux_supports_client_key_dispatch(), reason="tmux predates send-keys -K")
async def test_an_unknown_full_screen_program_gets_the_message_but_no_scrolling(console: Console):
    console.start("target")
    await console.attach("target")
    submitted = await console.submit("hello", "other")
    assert submitted == (False, None)
    await console.until(lambda: console.messages("target") == ["hello"])


@pytest.mark.skipif(shutil.which("tmux") is None, reason="tmux is not installed")
@pytest.mark.skipif(not tmux_supports_client_key_dispatch(), reason="tmux predates send-keys -K")
async def test_an_agent_that_exits_is_not_sent_scroll_keys(console: Console):
    console.start("target")
    await console.attach("target")
    submitted = await console.submit("hello")
    assert submitted.keeper is not None
    received = console.directory / "after.txt"
    console.tmux("respawn-pane", "-k", "-t", console.pane, f"cat -v > {received}")
    assert not await submitted.keeper.restore()
    console.tmux("send-keys", "-t", console.pane, "done", "Enter")
    await console.until(lambda: received.read_text() == "done\n")
