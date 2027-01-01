"""Send, scroll and type while a pane shows tmux history.

These use a real tmux with several sessions, because the way a command picks
its target only shows up when there is more than one session to pick from.
"""
from __future__ import annotations

import asyncio
import contextlib
import os
import subprocess
import sys
import time
from collections.abc import AsyncIterator, Callable
from pathlib import Path

import pytest

from tests.test_native_scroll import tmux_supports_client_key_dispatch
from tmux_console.pty_bridge import PtyBridge
from tmux_console.tmux import SubmittedInput, TmuxClient, TmuxError

pytestmark = pytest.mark.skipif(
    not tmux_supports_client_key_dispatch(),
    reason="tmux is missing or predates send-keys -K",
)

RECORDER = """\
import os, sys, tty
tty.setraw(0)
os.write(1, b"\\r\\n".join(b"ROW %d" % row for row in range(int(sys.argv[2]))))
os.write(1, b"\\x1b[?2004h READY")
with open(sys.argv[1], "ab", buffering=0) as log:
    while data := os.read(0, 4096):
        log.write(data)
"""


class Console:
    """A Muxdeck attachment to one of several sessions that record their input."""

    def __init__(self, directory: Path) -> None:
        self.directory = directory
        self.socket = f"muxdeck-history-input-{os.getpid()}-{time.time_ns()}"
        self.client = TmuxClient(socket_name=self.socket)
        self.bridge: PtyBridge
        self.session_id = ""
        self.pane = ""

    def tmux(self, *args: str) -> str:
        return subprocess.check_output(
            ["tmux", "-L", self.socket, "-f", "/dev/null", *args], text=True
        ).strip()

    def start(self, name: str, rows: int = 120) -> str:
        script = self.directory / "recorder.py"
        script.write_text(RECORDER)
        log = self.directory / f"{name}.bin"
        log.write_bytes(b"")
        return self.tmux(
            "new-session", "-d", "-P", "-F", "#{pane_id}", "-s", name, "-x", "80", "-y", "20",
            sys.executable, str(script), str(log), str(rows),
        )

    async def attach(self, name: str) -> None:
        self.pane = self.tmux("list-panes", "-t", f"={name}", "-F", "#{pane_id}")
        self.session_id = self.tmux("display-message", "-p", "-t", self.pane, "#{session_id}")
        await self.wait(lambda: "READY" in self.tmux("capture-pane", "-p", "-t", self.pane))
        self.bridge = await PtyBridge.attach(self.client.command_prefix, self.session_id, 80, 21)
        self.drain = asyncio.create_task(self._drain())
        await self.wait(lambda: str(self.bridge.client_pid) in self.tmux("list-clients", "-F", "#{client_pid}"))

    async def _drain(self) -> None:
        while await self.bridge.read() is not None:
            pass

    async def close(self) -> None:
        with contextlib.suppress(AttributeError):
            await self.bridge.close()
            await self.drain
        subprocess.run(["tmux", "-L", self.socket, "kill-server"], capture_output=True, check=False)

    async def wait(self, condition: Callable[[], bool]) -> None:
        async with asyncio.timeout(4):
            while not condition():
                await asyncio.sleep(0.02)

    async def type(self, text: str) -> None:
        for character in text:
            await self.bridge.write(character.encode())
            # tmux treats a faster burst as a paste rather than as keys.
            await asyncio.sleep(0.02)
        await asyncio.sleep(0.05)

    async def navigate(self, action: str) -> bool:
        return await self.client.navigate_history(self.bridge.client_pid, self.session_id, action)

    async def submit(self, text: str) -> None:
        await self.client.submit_terminal_input(
            self.bridge.client_pid, self.session_id, text.encode(), "enter"
        )

    async def keep(self, text: str, agent: str = "agy") -> SubmittedInput:
        return await self.client.submit_keeping_place(
            self.bridge.client_pid, self.session_id, text.encode(), "enter", agent,
        )

    def view(self) -> str:
        return self.tmux("display-message", "-p", "-t", self.pane, "#{pane_mode}:#{scroll_position}")

    def received(self, name: str = "target") -> bytes:
        return (self.directory / f"{name}.bin").read_bytes()


@pytest.fixture
async def console(tmp_path: Path) -> AsyncIterator[Console]:
    console = Console(tmp_path)
    try:
        console.start("target")
        # tmux picks vi or emacs keys from the environment unless told.
        console.tmux("set-option", "-g", "mode-keys", "emacs")
        console.tmux("set-option", "-g", "status-keys", "emacs")
        await console.attach("target")
        # Leave another session as the most recently used one.
        console.start("other")
        yield console
    finally:
        await console.close()


@pytest.mark.parametrize(
    ("keys", "typed"),
    [
        ("emacs", "g12"),  # (goto line), also opened by "please go on"
        ("emacs", "f"),  # takes any single key as its answer
        ("emacs", "\x13ab"),  # incremental search
        ("vi", ":12"),  # Escape would only switch this prompt's mode
    ],
)
async def test_staged_input_gets_past_a_tmux_prompt_opened_by_typing(
    console: Console, keys: str, typed: str,
) -> None:
    console.tmux("set-option", "-g", "mode-keys", keys)
    console.tmux("set-option", "-g", "status-keys", keys)
    await console.navigate("page-up")
    await console.navigate("page-up")
    await console.type(typed)
    assert console.view().startswith("copy-mode:")
    assert console.received() == b""

    await console.submit("please continue\nwith the tests")

    delivered = b"\x1b[200~please continue\rwith the tests\x1b[201~\r"
    await console.wait(lambda: console.received() == delivered)
    assert console.view() == ":"
    # The prompt is gone as well, so the live terminal takes typing again.
    await console.type("ok")
    await console.wait(lambda: console.received() == delivered + b"ok")
    assert console.received("other") == b""


async def test_scrolling_and_live_get_past_a_tmux_prompt(console: Console) -> None:
    await console.navigate("page-up")
    views = [console.view()]
    for action in ("page-up", "line-up", "page-down", "exit"):
        await console.type("g1")
        await console.navigate(action)
        views.append(console.view())
    assert views == ["copy-mode:18", "copy-mode:36", "copy-mode:37", "copy-mode:19", ":"]
    await console.type("ok")
    await console.wait(lambda: console.received() == b"ok")


async def test_closing_a_prompt_never_interrupts_the_program(console: Console) -> None:
    # Without a prompt, Ctrl+C must not reach the program or cancel history.
    await console.navigate("page-up")
    await console.navigate("page-up")
    assert console.view() == "copy-mode:36"
    # Another pane of this window being scrolled back must not matter either.
    await console.navigate("exit")
    other_pane = console.tmux("split-window", "-d", "-P", "-F", "#{pane_id}", "-t", console.pane, "cat")
    console.tmux("copy-mode", "-t", other_pane)
    await console.submit("still running")
    expected = b"\x1b[200~still running\x1b[201~\r"
    await console.wait(lambda: console.received() == expected)
    await asyncio.sleep(0.1)
    assert console.received() == expected


async def test_history_works_when_ctrl_c_is_the_tmux_prefix(console: Console) -> None:
    console.tmux("set-option", "-g", "prefix", "C-c")
    await console.navigate("page-up")
    await console.navigate("page-up")
    assert console.view() == "copy-mode:36"
    await console.navigate("exit")
    assert console.view() == ":"


async def test_scrolling_to_the_bottom_returns_to_the_live_terminal(console: Console) -> None:
    assert [await console.navigate(action) for action in ("page-up", "page-up", "page-down")] == [True] * 3
    assert console.view() == "copy-mode:18"
    assert await console.navigate("page-down") is False
    assert console.view() == ":"
    await console.type("ok")
    await console.wait(lambda: console.received() == b"ok")

    # The keyboard's own Page Down gets there as well.
    await console.navigate("page-up")
    await console.bridge.write(b"\x1b[6~")
    await console.wait(lambda: console.view() == ":")


async def test_bottom_of_history_is_left_however_it_was_entered(console: Console) -> None:
    # Without -e, as from a tmux key binding or an older Muxdeck.
    console.tmux("copy-mode", "-u", "-t", console.pane)
    assert await console.navigate("page-down") is False
    assert console.view() == ":"

    # Selecting text with tmux keys at the bottom is not interrupted.
    console.tmux("copy-mode", "-u", "-t", console.pane)
    console.tmux("send-keys", "-t", console.pane, "-X", "begin-selection")
    assert await console.navigate("page-down") is True
    assert console.view() == "copy-mode:0"


async def test_page_up_without_history_keeps_the_terminal_live(console: Console) -> None:
    console.start("short", rows=3)
    await console.bridge.close()
    await console.attach("short")
    assert await console.navigate("page-up") is False
    assert console.view() == ":"
    await console.type("ok")
    await console.wait(lambda: console.received("short") == b"ok")


async def test_settle_keeps_a_scrolled_back_view_and_leaves_the_bottom(console: Console) -> None:
    assert await console.navigate("settle") is False
    await console.navigate("page-up")
    assert await console.navigate("settle") is True
    assert console.view() == "copy-mode:18"

    # A pane can be left at the bottom of history, where it looks live.
    await console.navigate("exit")
    console.tmux("copy-mode", "-t", console.pane)
    assert console.view() == "copy-mode:0"
    assert await console.navigate("settle") is False
    assert console.view() == ":"
    assert console.received() == b""


@pytest.mark.parametrize("pages", [0, 2])
async def test_staged_input_can_leave_the_view_in_place(console: Console, pages: int) -> None:
    for _ in range(pages):
        await console.navigate("page-up")
    shown = console.tmux("capture-pane", "-p", "-t", console.pane) if not pages else console.view()

    submitted = await console.keep("please continue\nwith the tests")

    assert submitted == (True, None)
    # tmux leaves the paste markers out in copy mode, and the lines would then
    # arrive as separate messages.
    delivered = b"\x1b[200~please continue\rwith the tests\x1b[201~\r"
    await console.wait(lambda: console.received() == delivered)
    if pages:
        assert console.view() == shown == "copy-mode:36"
    else:
        assert console.view() == "copy-mode:0"
        assert console.tmux("capture-pane", "-p", "-t", console.pane) == shown
    # The view scrolls on from there, and Live still works.
    assert await console.navigate("line-up") is True
    assert console.view() == f"copy-mode:{18 * pages + 1}"
    assert await console.navigate("exit") is False
    assert console.received() == delivered
    assert console.received("other") == b""


async def test_keeping_the_view_never_sends_an_unmarked_line_break(console: Console) -> None:
    # A plain line is safe for any program. Several would run one by one.
    await console.navigate("page-up")
    assert await console.keep("ls -l", "shells") == (True, None)
    await console.wait(lambda: console.received() == b"ls -l\r")
    assert console.view() == "copy-mode:18"

    assert await console.keep("first\nsecond", "shells") == (False, None)
    await console.wait(lambda: console.received() == b"ls -l\r\x1b[200~first\rsecond\x1b[201~\r")
    assert console.view() == ":"


async def test_keeping_the_view_does_not_let_text_end_its_own_paste(console: Console) -> None:
    await console.navigate("page-up")
    assert await console.keep("one\x1b[201~\ntwo") == (True, None)
    await console.wait(lambda: console.received() == b"\x1b[200~one\rtwo\x1b[201~\r")


async def test_keeping_the_view_sends_nothing_to_a_pane_that_refuses_input(console: Console) -> None:
    await console.navigate("page-up")
    console.tmux("select-pane", "-d", "-t", console.pane)
    with pytest.raises(TmuxError):
        await console.keep("keep this draft")
    console.tmux("select-pane", "-e", "-t", console.pane)
    assert console.received() == b""
    assert console.view() == "copy-mode:18"
