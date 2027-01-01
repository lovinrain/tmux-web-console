from __future__ import annotations

import asyncio
import contextlib
import os
import re
import shutil
import signal
import subprocess
import textwrap
import time
from unittest.mock import AsyncMock

import pytest

from tmux_console.pty_bridge import PtyBridge
from tmux_console.tmux import TmuxClient, TmuxError


class RecordingScrollTmux(TmuxClient):
    def __init__(self, *, reject: bool = False) -> None:
        super().__init__()
        self.calls: list[list[str]] = []
        self.reject = reject

    async def run(self, args) -> str:
        self.calls.append(list(args))
        if args[0] == "list-clients":
            return "4321\t/dev/pts/7\t$7\n"
        if args[0] == "list-buffers":
            # Report every private buffer this dispatch has named so far, so
            # cleanup resolves the exact buffer instead of a prefix match.
            names = {
                match
                for call in self.calls
                for arg in call
                for match in re.findall(r"muxdeck-scroll-[0-9a-f]+(?:-before)?", arg)
            }
            return "".join(f"{name}\n" for name in sorted(names))
        if list(args[:2]) == ["show-options", "-gv"]:
            return "rejected:4321:$7:%12\n" if self.reject else "ok:4321:$7:%12:\n"
        if args[0] == "display-message":
            return "1:1:11:\n"
        if args[0] == "show-buffer":
            return "/ T R A N S C R I P T\n"
        return ""


@pytest.mark.parametrize(
    ("direction", "profile", "button"),
    [
        ("up", "wheel", 64),
        ("down", "wheel", 65),
        ("up", "alt-wheel", 72),
        ("down", "alt-wheel", 73),
        ("up", "codex", 64),
        ("down", "codex", 65),
    ],
)
async def test_application_scroll_encodes_only_allowed_wheel_profiles(
    monkeypatch, direction, profile, button
):
    monkeypatch.setattr("tmux_console.tmux.secrets.token_hex", lambda _: "abc123")
    tmux = RecordingScrollTmux()

    assert (
        await tmux.navigate_application_scroll(4321, "$7", direction, profile) == "%12"
    )

    dispatch = [call for call in tmux.calls if "if-shell" in call][-1]
    command_index = dispatch.index("if-shell") + 2
    condition, command = dispatch[command_index:command_index + 2]
    if profile == "codex":
        assert "#{==:#{pane_current_command},codex}" in condition
        assert "#{alternate_on}" in condition
        assert "#{mouse_any_flag}" not in condition
        assert "#{mouse_sgr_flag}" not in condition
        assert "#{pane_width}" not in command
        assert f"\\033[<{button};1;#{{?#{{>:#{{pane_height}},1}},2,1}}M" in command
    else:
        assert "#{mouse_any_flag}" in condition
        assert "#{mouse_sgr_flag}" in condition
        assert "#{pane_width}" in command
    assert "#{pane_input_off}" in condition
    assert "#{pane_dead}" in condition
    assert "copy-mode" in condition
    assert f"\\033[<{button};" in command
    assert "#{pane_height}" in command
    assert "run-shell -C" in command
    assert "paste-buffer -r -d -b muxdeck-scroll-abc123" in command
    assert " -p " not in command
    assert "send-keys -H" not in command
    assert ["delete-buffer", "-b", "muxdeck-scroll-abc123"] in tmux.calls
    if profile == "codex":
        assert "#{==:#{pane_id},%12}" in condition
        assert ["delete-buffer", "-b", "muxdeck-scroll-abc123-codex-view"] in tmux.calls


@pytest.mark.parametrize(
    ("client_pid", "session_id", "direction", "profile"),
    [
        (False, "$7", "up", "wheel"),
        (0, "$7", "up", "wheel"),
        (4321, "name", "up", "wheel"),
        (4321, "$7", "UP", "wheel"),
        (4321, "$7", ["up"], "wheel"),
        (4321, "$7", "up", "raw"),
        (4321, "$7", "up", ["wheel"]),
        (4321, "$7", "live", "grok"),  # Missing the pinned pane.
        (4321, "$7", "live", "wheel"),
    ],
)
async def test_application_scroll_rejects_invalid_requests_before_tmux(
    client_pid, session_id, direction, profile
):
    tmux = RecordingScrollTmux()
    with pytest.raises(ValueError):
        await tmux.navigate_application_scroll(
            client_pid, session_id, direction, profile
        )
    assert tmux.calls == []


@pytest.mark.parametrize(("screens", "pages"), [
    (["▲\noutput\n▼", "▲\nlatest"], [8, 32]),
    (["header\none", "header\ntwo", "header\ntwo"], [8, 32, 128]),
])
async def test_grok_live_pages_only_the_attached_grok_until_following(monkeypatch, screens, pages):
    monkeypatch.setattr("tmux_console.tmux.GROK_SCROLL_SETTLE_SECONDS", 0)

    class GrokTmux(RecordingScrollTmux):
        async def run(self, args):
            if args[0] == "capture-pane":
                assert args == ["capture-pane", "-p", "-t", "%12"]
                return screens.pop(0)
            return await super().run(args)

    tmux = GrokTmux()
    load = AsyncMock(return_value="")
    monkeypatch.setattr(tmux, "_run_command", load)
    assert await tmux.navigate_application_scroll(
        4321, "$7", "live", "grok", expected_pane="%12",
    ) == "%12"
    assert [call.kwargs["input_data"] for call in load.await_args_list] == [
        b"\x1b[6~" * count for count in pages
    ]
    dispatches = [call for call in tmux.calls if "if-shell" in call]
    assert len(dispatches) == len(pages)
    for call in dispatches:
        index = call.index("if-shell") + 2
        condition, command = call[index:index + 2]
        for guard in ("#{pane_id},%12", "#{pane_current_command},grok", "#{alternate_on}",
                      "#{pane_input_off}", "#{pane_dead}", "#{client_pid},4321", "#{session_id},$7"):
            assert guard in condition
        assert command.index("send-keys -X cancel") < command.index("paste-buffer -r -d")


async def test_grok_live_stops_if_a_menu_takes_the_page_keys(monkeypatch):
    monkeypatch.setattr("tmux_console.tmux.GROK_SCROLL_SETTLE_SECONDS", 0)

    class BlockedGrok(RecordingScrollTmux):
        async def run(self, args):
            if args[0] == "capture-pane":
                return "header\nunchanged\n▼"
            return await super().run(args)

    tmux = BlockedGrok()
    load = AsyncMock(return_value="")
    monkeypatch.setattr(tmux, "_run_command", load)
    with pytest.raises(TmuxError, match="did not reach"):
        await tmux.navigate_application_scroll(4321, "$7", "live", "grok", expected_pane="%12")
    assert load.await_count == 2


async def test_application_scroll_rejection_cleans_private_resources(monkeypatch):
    monkeypatch.setattr("tmux_console.tmux.secrets.token_hex", lambda _: "abc123")
    tmux = RecordingScrollTmux(reject=True)
    with pytest.raises(TmuxError, match="SGR mouse reporting"):
        await tmux.navigate_application_scroll(4321, "$7", "up")
    assert tmux.calls[-1] == ["delete-buffer", "-b", "muxdeck-scroll-abc123"]
    # The private option is always unset, and the buffer is confirmed by exact
    # name first so cleanup cannot prefix-match a longer buffer still in use.
    assert ["set-option", "-gu", "@muxdeck-history-abc123"] in [
        call[-3:] for call in tmux.calls
    ]
    assert tmux.calls[-2][0] == "list-buffers"


@pytest.mark.parametrize("changed", [False, True])
async def test_claude_retries_only_when_transcript_body_does_not_move(
    monkeypatch, changed
):
    monkeypatch.setattr("tmux_console.tmux.secrets.token_hex", lambda _: "abc123")
    monkeypatch.setattr("tmux_console.tmux.CLAUDE_SCROLL_SETTLE_SECONDS", 0)
    before_lines = [f"row {index}" for index in range(35)]
    after_lines = before_lines.copy()
    # Header/composer/status changes do not count as transcript movement.
    after_lines[0] = "new header"
    after_lines[-1] = "new status"
    if changed:
        after_lines[10] = "new transcript row"

    class ClaudeTmux(RecordingScrollTmux):
        async def run(self, args):
            if args[0] == "show-buffer":
                self.calls.append(list(args))
                return "\n".join(before_lines) + "\n"
            if args[0] == "capture-pane":
                self.calls.append(list(args))
                return "\n".join(after_lines) + "\n"
            return await super().run(args)

    tmux = ClaudeTmux()
    assert await tmux.navigate_application_scroll(4321, "$7", "up", "claude") == "%12"
    dispatches = [call for call in tmux.calls if "if-shell" in call]
    assert len(dispatches) == (1 if changed else 2)
    command_index = dispatches[0].index("if-shell") + 2
    assert "capture-pane -b muxdeck-scroll-abc123-before" in dispatches[0][command_index + 1]
    if not changed:
        retry_index = dispatches[1].index("if-shell") + 2
        assert "#{==:#{pane_id},%12}" in dispatches[1][retry_index]
        assert "capture-pane" not in dispatches[1][retry_index + 1]
    assert tmux.calls[-1] == ["delete-buffer", "-b", "muxdeck-scroll-abc123-before"]


async def test_claude_continuation_checks_the_same_pane_without_repaint_waits(monkeypatch):
    sleep = AsyncMock()
    monkeypatch.setattr("tmux_console.tmux.asyncio.sleep", sleep)
    tmux = RecordingScrollTmux()
    assert await tmux.navigate_application_scroll(
        4321, "$7", "up", "claude", expected_pane="%12", verify_movement=False,
    ) == "%12"
    sleep.assert_not_awaited()
    dispatch = next(call for call in tmux.calls if "if-shell" in call)
    index = dispatch.index("if-shell") + 2
    condition, command = dispatch[index:index + 2]
    for guard in ["#{pane_id},%12", "#{pane_dead}", "#{pane_input_off}",
                  "#{mouse_any_flag}", "#{mouse_sgr_flag}", "#{client_pid},4321", "#{session_id},$7"]:
        assert guard in condition
    assert "paste-buffer -r -d" in command
    assert "capture-pane" not in command
    assert not any(call[0] in {"capture-pane", "show-buffer"} for call in tmux.calls)


@pytest.mark.parametrize(("expected_pane", "verify_movement", "error_type"), [
    (None, False, ValueError), ("bad", False, ValueError),
    ("%12 ; display-message", False, ValueError), (True, False, ValueError),
    ("%12", "no", TypeError),
])
async def test_fast_scrolling_requires_a_valid_pinned_pane(expected_pane, verify_movement, error_type):
    tmux = RecordingScrollTmux()
    with pytest.raises(error_type):
        await tmux.navigate_application_scroll(
            4321, "$7", "up", "claude", expected_pane=expected_pane,
            verify_movement=verify_movement,
        )
    assert tmux.calls == []


def tmux_supports_client_key_dispatch() -> bool:
    """Whether the installed tmux can dispatch a key into a client's context.

    `send-keys -K` arrived after tmux 3.2. Without it Muxdeck falls back to
    acting on the window's active pane, which cannot distinguish two consoles
    focused on different panes of the same window.
    """
    if shutil.which("tmux") is None:
        return False
    usage = subprocess.run(
        ["tmux", "list-commands", "send-keys"],
        capture_output=True,
        text=True,
        check=False,
    ).stdout
    groups = re.findall(r"\[-([A-Za-z]+)\]", usage)
    return any("K" in group for group in groups) if groups else True


@pytest.mark.skipif(shutil.which("tmux") is None, reason="tmux is not installed")
@pytest.mark.skipif(not tmux_supports_client_key_dispatch(), reason="tmux predates send-keys -K")
@pytest.mark.parametrize(("command", "column"), [("opencode", 30), ("other-agent", 89)])
async def test_wheel_lands_where_the_application_scrolls(tmp_path, command, column):
    # OpenCode has its scrollbar and sidebar on the right, and ignores the wheel there.
    socket_name = f"muxdeck-wheel-column-{os.getpid()}-{time.time_ns()}"
    tmux = ["tmux", "-L", socket_name, "-f", "/dev/null"]
    log = tmp_path / "input.bin"
    log.touch()
    script = (
        "import os, sys, tty; tty.setraw(0); os.write(1, b'\\x1b[?1000h\\x1b[?1006h');"
        "log = open(sys.argv[1], 'ab', buffering=0)\nwhile data := os.read(0, 4096): log.write(data)"
    )

    def run(*args):
        return subprocess.check_output([*tmux, *args], text=True).strip()

    bridge = drain = None
    try:
        pane = run(
            "new-session", "-d", "-P", "-F", "#{pane_id}", "-x", "90", "-y", "20",
            "bash", "-c", 'exec -a "$0" python3 -c "$@"', command, script, str(log),
        )
        session_id = run("display-message", "-p", "-t", pane, "#{session_id}")
        client = TmuxClient(socket_name=socket_name)
        bridge = await PtyBridge.attach(client.command_prefix, session_id, 90, 21)

        async def read_output():
            while await bridge.read() is not None:
                pass

        drain = asyncio.create_task(read_output())
        async with asyncio.timeout(4):
            while run("display-message", "-p", "-t", pane, "#{pane_current_command}:#{mouse_sgr_flag}") != f"{command}:1":
                await asyncio.sleep(0.02)
        assert await client.navigate_application_scroll(bridge.client_pid, session_id, "up") == pane
        async with asyncio.timeout(2):
            while not log.read_bytes():
                await asyncio.sleep(0.02)
        assert log.read_bytes() == f"\x1b[<64;{column};10M".encode()
    finally:
        if bridge is not None:
            await bridge.close()
        if drain is not None:
            await drain
        subprocess.run([*tmux, "kill-server"], capture_output=True, check=False)


@pytest.mark.skipif(shutil.which("tmux") is None, reason="tmux is not installed")
@pytest.mark.skipif(
    not tmux_supports_client_key_dispatch(),
    reason="tmux predates send-keys -K; independent client panes are unavailable",
)
@pytest.mark.parametrize("profile", ["wheel", "alt-wheel", "claude", "codex"])
async def test_real_application_scroll_uses_client_pane_without_leaking_input(
    tmp_path, monkeypatch, profile
):
    socket_name = f"muxdeck-native-test-{os.getpid()}-{time.time_ns()}"
    command = ["tmux", "-L", socket_name, "-f", "/dev/null"]
    fixture = tmp_path / "record_input.py"
    fixture.write_text(
        "import ctypes, os, signal, sys, tty\n"
        "tty.setraw(0)\n"
        "codex = sys.argv[2] == 'codex'\n"
        "def legacy(*_): os.write(1, b'\\x1b[?1049l' if codex else b'\\x1b[?1006l')\n"
        "def disabled(*_): os.write(1, b'\\x1b[H/ T R A N S C R I P T\\r\\n' if codex else b'\\x1b[?1000l')\n"
        "signal.signal(signal.SIGUSR1, legacy)\n"
        "signal.signal(signal.SIGUSR2, disabled)\n"
        "if codex:\n"
        " ctypes.CDLL(None).prctl(15, b'codex', 0, 0, 0)\n"
        " signal.signal(signal.SIGURG, lambda *_: os.write(1, b'\\x1b[?1000h\\x1b[?1006h'))\n"
        " signal.signal(signal.SIGCONT, lambda *_: os.write(1, b'\\x1b[?1000l\\x1b[?1006l'))\n"
        " os.write(1, b'\\x1b[?1049h\\x1b[?2004h')\n"
        "else: os.write(1, b'\\x1b[?1000h\\x1b[?1006h\\x1b[?2004h')\n"
        "os.write(1, b'\\r\\n'.join(b'HISTORY '+str(i).encode() "
        "for i in range(100)) + b'\\r\\nREADY\\r\\n')\n"
        "with open(sys.argv[1], 'ab', buffering=0) as log:\n"
        " while True:\n"
        "  data = os.read(0, 4096)\n"
        "  if not data: break\n"
        "  log.write(data)\n"
    )
    global_log = tmp_path / "global.bin"
    target_log = tmp_path / "target.bin"

    def tmux_run(*args):
        return subprocess.check_output([*command, *args], text=True).strip()

    async def wait_for(predicate):
        deadline = asyncio.get_running_loop().time() + 3
        while not predicate():
            if asyncio.get_running_loop().time() >= deadline:
                raise AssertionError("timed out waiting for isolated tmux fixture")
            await asyncio.sleep(0.01)

    async def select_client_pane(key, pane):
        tmux_run("set-option", "-gu", "@selected")
        await bridge.write(b"\x01" + key)
        deadline = asyncio.get_running_loop().time() + 3
        while tmux_run("show-options", "-gqv", "@selected") != pane:
            if asyncio.get_running_loop().time() >= deadline:
                raise AssertionError("timed out selecting isolated tmux client pane")
            # A key queued in the same read as select-pane can still have the
            # previous pane's command context. Poll through a separate binding.
            await bridge.write(b"\x01x")
            await asyncio.sleep(0.01)

    bridge = None
    drain = None
    try:
        global_pane = tmux_run(
            "new-session",
            "-d",
            "-P",
            "-F",
            "#{pane_id}",
            "-s",
            "native",
            "-x",
            "100",
            "-y",
            "40",
            "python3",
            str(fixture),
            str(global_log),
            "other",
        )
        target_command = ["python3", str(fixture), str(target_log), profile]
        if profile == "codex":
            target_command = [
                "bash", "--noprofile", "--norc", "-c",
                'exec -a codex python3 "$1" "$2" codex',
                "fixture", str(fixture), str(target_log),
            ]
        target_pane = tmux_run(
            "split-window",
            "-d",
            "-P",
            "-F",
            "#{pane_id}",
            "-t",
            global_pane,
            *target_command,
        )
        tmux_run("set-option", "-g", "prefix", "C-a")
        tmux_run("bind-key", "-T", "prefix", "o", "select-pane", "-t", target_pane)
        tmux_run("bind-key", "-T", "prefix", "p", "select-pane", "-t", global_pane)
        tmux_run(
            "bind-key",
            "-T",
            "prefix",
            "x",
            "set-option",
            "-gF",
            "@selected",
            "#{pane_id}",
        )
        tmux_run("bind-key", "-T", "root", "WheelUpPane", "send-keys", "WRONG_ROUTE")
        tmux_run("set-buffer", "-b", "user-buffer", "saved user text")
        bridge = await PtyBridge.attach(command, "=native", 100, 40)

        async def drain_output():
            while await bridge.read() is not None:
                pass

        drain = asyncio.create_task(drain_output())
        await wait_for(lambda: global_log.exists() and target_log.exists())
        await wait_for(
            lambda: (
                str(bridge.client_pid)
                in tmux_run("list-clients", "-F", "#{client_pid}")
            )
        )
        await select_client_pane(b"o", target_pane)
        assert (
            tmux_run(
                "list-panes",
                "-t",
                "=native",
                "-f",
                "#{pane_active}",
                "-F",
                "#{pane_id}",
            )
            == global_pane
        )
        session_id = tmux_run(
            "display-message", "-p", "-t", target_pane, "#{session_id}"
        )
        tmux = TmuxClient(socket_name=socket_name)
        width, height = map(
            int,
            tmux_run(
                "display-message",
                "-p",
                "-t",
                target_pane,
                "#{pane_width},#{pane_height}",
            ).split(","),
        )

        async def expect_wheel(direction):
            before = target_log.read_bytes()
            button = (64 if direction == "up" else 65) + (
                8 if profile == "alt-wheel" else 0
            )
            column, row = (1, min(2, height)) if profile == "codex" else (max(1, width - 1), max(1, height // 2))
            expected = f"\x1b[<{button};{column};{row}M".encode()
            if profile == "claude":
                # This recording app keeps the viewport unchanged, so the
                # production Claude path must perform its one allowed retry.
                expected *= 2
            assert (
                await tmux.navigate_application_scroll(
                    bridge.client_pid, session_id, direction, profile
                )
                == target_pane
            )
            await wait_for(
                lambda: len(target_log.read_bytes()) >= len(before) + len(expected)
            )
            assert target_log.read_bytes() == before + expected
            assert global_log.read_bytes() == b""

        if profile == "codex":
            # The new TUI only starts reporting after it samples the session's
            # mouse option. Do not deliver early, even to a second caller.
            pid = int(tmux_run("display-message", "-p", "-t", target_pane, "#{pane_pid}"))

            def local_mouse():
                return tmux_run("show-options", "-qv", "-t", session_id, "mouse")

            def owner():
                return tmux_run("show-options", "-qv", "-t", session_id, "@muxdeck-codex-mouse")

            def scroll_up():
                return asyncio.create_task(tmux.navigate_application_scroll(
                    bridge.client_pid, session_id, "up", profile
                ))

            assert local_mouse() == ""
            monkeypatch.setattr("tmux_console.tmux.CODEX_MOUSE_IDLE_SECONDS", 1.5)
            first = scroll_up()
            await wait_for(lambda: local_mouse() == "on")
            first_owner = owner()
            second = scroll_up()
            await wait_for(lambda: owner() != first_owner)
            assert tmux_run("show-options", "-gv", "mouse") == "off"
            assert target_log.read_bytes() == b""
            os.kill(pid, signal.SIGURG)
            assert await asyncio.gather(first, second) == [target_pane, target_pane]
            await wait_for(lambda: target_log.read_bytes() == b"\x1b[<64;1;2M" * 2)
            await wait_for(lambda: local_mouse() == "")
            assert owner() == ""
            os.kill(pid, signal.SIGCONT)
            await wait_for(lambda: tmux_run(
                "display-message", "-p", "-t", target_pane, "#{mouse_any_flag}"
            ) == "0")
            # A disconnected caller must not strand a session-local override
            # or cause an old reset to undo the user's subsequent change.
            pending = scroll_up()
            await wait_for(lambda: local_mouse() == "on")
            pending.cancel()
            with pytest.raises(asyncio.CancelledError):
                await pending
            tmux_run("set-option", "-t", session_id, "mouse", "off")
            await wait_for(lambda: owner() == "")
            assert local_mouse() == "off"
            assert target_log.read_bytes() == b"\x1b[<64;1;2M" * 2
            tmux_run("set-option", "-ut", session_id, "mouse")
            # Exercise the legacy raw-wheel fallback without a full poll delay.
            monkeypatch.setattr("tmux_console.tmux.CODEX_MOUSE_WAIT_SECONDS", 0.05)

        for mouse in ("off", "on"):
            tmux_run("set-option", "-g", "mouse", mouse)
            await expect_wheel("up")
            await expect_wheel("down")
            if profile == "codex" and mouse == "off":
                await wait_for(lambda: local_mouse() == "")

        for mode_keys in ("vi", "emacs"):
            tmux_run("set-option", "-w", "-t", target_pane, "mode-keys", mode_keys)
            tmux_run("copy-mode", "-u", "-t", target_pane)
            assert (
                tmux_run("display-message", "-p", "-t", target_pane, "#{pane_in_mode}")
                == "1"
            )
            await expect_wheel("up")
            assert (
                tmux_run("display-message", "-p", "-t", target_pane, "#{pane_in_mode}")
                == "0"
            )

        # Raw mouse input must not become bracketed-paste text or be broadcast
        # into the other pane when users have synchronized typing enabled.
        tmux_run("set-option", "-w", "-t", target_pane, "synchronize-panes", "on")
        await expect_wheel("down")
        assert tmux_run("show-buffer", "-b", "user-buffer") == "saved user text"
        assert tmux_run("list-buffers", "-F", "#{buffer_name}") == "user-buffer"
        assert "muxdeck-history-" not in tmux_run("list-keys", "-a")

        if profile == "claude":
            before_switch = target_log.read_bytes()
            first_dispatch_done = asyncio.Event()
            pane_switched = asyncio.Event()
            original_run = tmux.run

            async def pause_before_retry(args):
                result = await original_run(args)
                if args[0] == "show-buffer":
                    # The first dispatch has cleaned up its temporary key table.
                    # Hold the retry until tmux confirms the pane switch instead
                    # of racing the production 220ms delay on a busy CI runner.
                    first_dispatch_done.set()
                    await pane_switched.wait()
                return result

            with monkeypatch.context() as patch:
                patch.setattr(tmux, "run", pause_before_retry)
                in_flight = asyncio.create_task(
                    tmux.navigate_application_scroll(
                        bridge.client_pid, session_id, "up", "claude"
                    )
                )
                try:
                    await asyncio.wait_for(first_dispatch_done.wait(), timeout=3)
                    await select_client_pane(b"p", global_pane)
                    pane_switched.set()
                    with pytest.raises(TmuxError, match="retry cancelled"):
                        await in_flight
                finally:
                    in_flight.cancel()
                    await asyncio.gather(in_flight, return_exceptions=True)
            one_packet = f"\x1b[<64;{max(1, width - 1)};{max(1, height // 2)}M".encode()
            assert target_log.read_bytes() == before_switch + one_packet
            assert global_log.read_bytes() == b""
            await select_client_pane(b"o", target_pane)

            before_fast_scroll = target_log.read_bytes()
            assert await tmux.navigate_application_scroll(
                bridge.client_pid, session_id, "up", "claude",
                expected_pane=target_pane, verify_movement=False,
            ) == target_pane
            await wait_for(lambda: len(target_log.read_bytes()) > len(before_fast_scroll))
            assert target_log.read_bytes() == before_fast_scroll + one_packet
            await select_client_pane(b"p", global_pane)
            with pytest.raises(TmuxError, match="SGR mouse reporting"):
                await tmux.navigate_application_scroll(
                    bridge.client_pid, session_id, "up", "claude",
                    expected_pane=target_pane, verify_movement=False,
                )
            assert target_log.read_bytes() == before_fast_scroll + one_packet
            assert global_log.read_bytes() == b""
            await select_client_pane(b"o", target_pane)

        before = target_log.read_bytes()
        tmux_run("select-pane", "-d", "-t", target_pane)
        rejection = "foreground Codex" if profile == "codex" else "SGR mouse reporting"
        with pytest.raises(TmuxError, match=rejection):
            await tmux.navigate_application_scroll(
                bridge.client_pid, session_id, "up", profile
            )
        tmux_run("select-pane", "-e", "-t", target_pane)
        pid = int(tmux_run("display-message", "-p", "-t", target_pane, "#{pane_pid}"))
        if profile == "codex":
            # Mouse-disabled Codex works; a stale Codex profile must not send
            # anything to another program or a Codex inline view.
            assert tmux_run("display-message", "-p", "-t", target_pane, "#{mouse_any_flag}:#{mouse_sgr_flag}") == "0:0"
            await select_client_pane(b"p", global_pane)
            with pytest.raises(TmuxError, match=rejection):
                await tmux.navigate_application_scroll(bridge.client_pid, session_id, "up", profile)
            await select_client_pane(b"o", target_pane)
            os.kill(pid, signal.SIGUSR1)
            await wait_for(lambda: tmux_run("display-message", "-p", "-t", target_pane, "#{alternate_on}") == "0")
            with pytest.raises(TmuxError, match=rejection):
                await tmux.navigate_application_scroll(bridge.client_pid, session_id, "up", profile)
            assert target_log.read_bytes() == before
            assert global_log.read_bytes() == b""
            assert tmux_run("list-buffers", "-F", "#{buffer_name}") == "user-buffer"
            # --no-alt-screen also keeps Codex's full Ctrl+T transcript on
            # the normal screen. Recognize that view without toggling it.
            os.kill(pid, signal.SIGUSR2)
            await wait_for(lambda: tmux_run("capture-pane", "-p", "-t", target_pane).startswith("/ T R A N S C R I P T"))
            await expect_wheel("down")
            assert tmux_run("display-message", "-p", "-t", target_pane, "#{alternate_on}") == "0"
            return
        os.kill(pid, signal.SIGUSR1)
        await wait_for(
            lambda: (
                tmux_run(
                    "display-message", "-p", "-t", target_pane, "#{mouse_sgr_flag}"
                )
                == "0"
            )
        )
        with pytest.raises(TmuxError, match="SGR mouse reporting"):
            await tmux.navigate_application_scroll(
                bridge.client_pid, session_id, "up", profile
            )
        os.kill(pid, signal.SIGUSR2)
        await wait_for(
            lambda: (
                tmux_run(
                    "display-message", "-p", "-t", target_pane, "#{mouse_any_flag}"
                )
                == "0"
            )
        )
        with pytest.raises(TmuxError, match="SGR mouse reporting"):
            await tmux.navigate_application_scroll(
                bridge.client_pid, session_id, "up", profile
            )
        assert target_log.read_bytes() == before
        assert global_log.read_bytes() == b""
        assert tmux_run("list-buffers", "-F", "#{buffer_name}") == "user-buffer"
    finally:
        if bridge is not None:
            await bridge.close()
        if drain is not None:
            await drain
        with contextlib.suppress(subprocess.CalledProcessError):
            tmux_run("kill-server")


@pytest.mark.skipif(shutil.which("tmux") is None, reason="tmux is not installed")
async def test_claude_waits_for_pending_page_redraw_before_measuring_scroll(tmp_path):
    socket_name = f"muxdeck-page-redraw-test-{os.getpid()}-{time.time_ns()}"
    command = ["tmux", "-L", socket_name, "-f", "/dev/null"]
    state = tmp_path / "position.txt"
    events = tmp_path / "events.txt"
    fixture = tmp_path / "delayed_page.py"
    fixture.write_text(
        textwrap.dedent(r"""
        import os, pathlib, select, sys, time, tty
        tty.setraw(0)
        state, events = map(pathlib.Path, sys.argv[1:])
        position, pending, wheel_count = 100, None, 0
        def record(event):
            with events.open('a') as log:
                log.write(event + '\n')
        def render():
            os.write(1, f'\x1b[6;1HPOSITION {position:03d}\x1b[K'.encode())
            state.write_text(str(position))
        os.write(1, b'\x1b[?1000h\x1b[?1006h\x1b[2J')
        render()
        while True:
            ready, _, _ = select.select([0], [], [], .005)
            if ready:
                data = os.read(0, 4096)
                if b'\x1b[5~' in data:
                    pending = time.monotonic() + .10
                    record('page-received')
                for _ in range(data.count(b'\x1b[<64;')):
                    wheel_count += 1
                    record('wheel')
                    # Like Claude, discard the first direction-change packet.
                    if wheel_count > 1:
                        position -= 1
                        render()
            if pending is not None and time.monotonic() >= pending:
                position, pending = 76, None
                render()
                record('page-painted')
    """)
    )

    def tmux_run(*args):
        return subprocess.check_output([*command, *args], text=True).strip()

    async def wait_for(predicate):
        deadline = asyncio.get_running_loop().time() + 3
        while not predicate():
            assert asyncio.get_running_loop().time() < deadline
            await asyncio.sleep(0.005)

    bridge = None
    drain = None
    try:
        pane_id, session_id = tmux_run(
            "new-session",
            "-d",
            "-P",
            "-F",
            "#{pane_id}\t#{session_id}",
            "-s",
            "redraw",
            "-x",
            "100",
            "-y",
            "35",
            "python3",
            str(fixture),
            str(state),
            str(events),
        ).split("\t")
        bridge = await PtyBridge.attach(command, "=redraw", 100, 36)

        async def drain_output():
            while await bridge.read() is not None:
                pass

        drain = asyncio.create_task(drain_output())
        await wait_for(lambda: state.exists())
        await wait_for(
            lambda: (
                str(bridge.client_pid)
                in tmux_run("list-clients", "-F", "#{client_pid}")
            )
        )
        await bridge.write(b"\x1b[5~")
        await wait_for(
            lambda: events.exists() and "page-received" in events.read_text()
        )
        assert state.read_text() == "100"
        assert (
            await TmuxClient(socket_name=socket_name).navigate_application_scroll(
                bridge.client_pid, session_id, "up", "claude"
            )
            == pane_id
        )
        assert state.read_text() == "75"
        assert events.read_text().splitlines() == [
            "page-received",
            "page-painted",
            "wheel",
            "wheel",
        ]
        assert tmux_run("list-buffers", "-F", "#{buffer_name}") == ""
    finally:
        if bridge is not None:
            await bridge.close()
        if drain is not None:
            await drain
        with contextlib.suppress(subprocess.CalledProcessError):
            tmux_run("kill-server")
