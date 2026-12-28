import asyncio
import os
import re
import sys
import time
from collections.abc import Sequence
from dataclasses import replace
from pathlib import Path
from typing import cast

import pytest

from tmux_console.status import (
    AgentStateDetector,
    classify_agent_state,
    classify_agent_type,
)
from tmux_console.tmux import (
    CLIENT_IDENTITY_FORMAT,
    CREATED_SESSION_FORMAT,
    FORMAT_FIELD_SEPARATOR,
    LEAVE_HISTORY_AT_BOTTOM,
    MAX_SESSION_NAME_LENGTH,
    MAY_HAVE_HISTORY_PROMPT,
    OUTPUT_FIELD_SEPARATOR,
    PANE_FORMAT,
    PANE_FORMAT_FIELDS,
    TERMINATE_IDENTITY_MISMATCH,
    CreatedSession,
    Pane,
    Session,
    TmuxClient,
    TmuxError,
    TmuxInputDeliveryUncertainError,
    TmuxPaneInputUnavailableError,
    TmuxRenameUnverifiedError,
    TmuxSessionIdentityChangedError,
    _automatic_session_name,
    parse_sessions,
    validate_tmux_input_options,
    validate_tmux_launch_options,
    validate_tmux_new_session_name,
    validate_tmux_session_name,
    validate_tmux_start_directory,
)


@pytest.mark.skipif(not hasattr(os, "fork"), reason="requires inherited POSIX pipes")
async def test_tmux_command_deadline_closes_pipes_even_if_a_descendant_keeps_them_open():
    command = [sys.executable, "-c", "import os, time; time.sleep(2 if os.fork() == 0 else 10)"]
    # Killing the original client leaves stdout and stderr open in the
    # descendant. The command deadline must still return a TmuxError.
    async with asyncio.timeout(1):
        with pytest.raises(TmuxError, match="tmux command timed out"):
            await TmuxClient(timeout=0.25)._run_command(command)

TMUX_WITH_SESSION_ENV_USAGE = (
    "usage: new-session [-AdDEPX] [-c start-directory] [-e environment] "
    "[-F format] [-s session-name]\n"
)
TMUX_WITHOUT_SESSION_ENV_USAGE = (
    "usage: new-session [-AdDEPX] [-c start-directory] [-F format] "
    "[-s session-name]\n"
)


def pane_row(**overrides: str) -> str:
    values = {
        "pid": "4242",
        "start_time": "1699999900",
        "session_name": "agent-one",
        "session_id": "$7",
        "session_windows": "1",
        "session_attached": "2",
        "session_created": "1700000000",
        "window_index": "0",
        "window_name": "claude",
        "window_active": "1",
        "window_activity": "1700000100",
        "pane_index": "0",
        "pane_id": "%12",
        "pane_active": "1",
        "pane_current_command": "claude",
        "pane_current_path": "/work/project",
        "pane_title": "Review changes",
        "pane_width": "120",
        "pane_height": "40",
        "history_size": "0",
        "history_limit": "2000",
        "alternate_on": "1",
        "pane_dead": "0",
        "pane_pid": "4321",
        "pane_dead_status": "",
        "@muxdeck_exit_status": "",
        "@muxdeck_end_when_finished": "",
    }
    values.update(overrides)
    return OUTPUT_FIELD_SEPARATOR.join(values[field] for field in PANE_FORMAT_FIELDS)


@pytest.mark.parametrize("option,mode", [
    ("$7:1700000000:1699999900:4242:waiting", "waiting"),
    ("$7:1700000000:1699999900:4242:working", "working"),
    ("off", ""), ("working", ""),
    ("$8:1700000000:1699999900:4242:working", ""),
    ("$7:1700000001:1699999900:4242:working", ""),
    ("$7:1700000000:1699999901:4242:working", ""),
    ("$7:1700000000:1699999900:4243:working", ""),
])
def test_completion_request_is_bound_to_every_native_identity_field(option, mode):
    session = parse_sessions(pane_row(**{"@muxdeck_end_when_finished": option}))[0]
    assert session.end_when_finished == mode
    assert session.to_dict()["endWhenFinished"] is bool(mode)


@pytest.mark.asyncio
@pytest.mark.parametrize("mode", ["waiting", "working", ""])
async def test_completion_option_is_set_under_an_atomic_identity_guard(mode):
    client = RecordingRunTmux("")
    session = parse_sessions(pane_row())[0]
    await client.set_end_when_finished(session, mode)
    command = client.calls[0]
    assert command[:4] == ["if-shell", "-F", "-t", "$7"]
    assert command[4] == (
        "#{&&:#{==:#{session_created},1700000000},"
        "#{&&:#{==:#{start_time},1699999900},#{==:#{pid},4242}}}"
    )
    value = f"{session.identity}:{mode}" if mode else "off"
    assert command[5] == f"set-option -t $7 @muxdeck_end_when_finished {value}"
    assert command[6] == f"display-message -p {TERMINATE_IDENTITY_MISMATCH}"


@pytest.mark.asyncio
async def test_completion_option_reports_an_atomic_identity_race():
    client = RecordingRunTmux(TERMINATE_IDENTITY_MISMATCH)
    with pytest.raises(TmuxSessionIdentityChangedError):
        await client.set_end_when_finished(parse_sessions(pane_row())[0], "working")


@pytest.mark.asyncio
@pytest.mark.parametrize("ignored", [False, True])
async def test_client_size_policy_changes_only_the_verified_attach_client(ignored):
    client = RecordingRunTmux("123\t/dev/pts/7\t$1\n999\t/dev/pts/8\t$2")
    await client.set_client_ignore_size(123, "$1", ignored)
    assert client.calls == [
        ["list-clients", "-F", CLIENT_IDENTITY_FORMAT],
        ["refresh-client", "-t", "/dev/pts/7", "-f", "ignore-size" if ignored else "!ignore-size"],
    ]


@pytest.mark.asyncio
async def test_client_size_policy_rejects_a_client_that_changed_sessions():
    client = RecordingRunTmux("123\t/dev/pts/7\t$2")
    with pytest.raises(TmuxError, match="expected session"):
        await client.set_client_ignore_size(123, "$1", False)
    assert client.calls == [["list-clients", "-F", CLIENT_IDENTITY_FORMAT]]


def test_parse_sessions_groups_panes_and_selects_active_pane():
    output = "\n".join(
        [
            pane_row(pane_id="%11", pane_active="0", pane_index="0"),
            pane_row(pane_id="%12", pane_active="1", pane_index="1"),
            pane_row(
                session_name="agent-two",
                session_id="$8",
                pane_id="%13",
                pane_current_command="codex",
                alternate_on="0",
                history_size="800",
                window_activity="1700000200",
            ),
        ]
    )

    sessions = parse_sessions(output)

    assert [session.name for session in sessions] == ["agent-two", "agent-one"]
    agent_one = sessions[1]
    assert len(agent_one.panes) == 2
    assert agent_one.active_pane is not None
    assert agent_one.active_pane.id == "%12"
    assert agent_one.to_dict()["activePaneId"] == "%12"


def test_parse_sessions_ignores_malformed_records():
    sessions = parse_sessions(
        f"broken\n{pane_row()}\nmissing{OUTPUT_FIELD_SEPARATOR}fields"
    )
    assert len(sessions) == 1
    assert sessions[0].panes[0].alternate_on is True


def test_parse_sessions_accepts_raw_control_separator():
    sessions = parse_sessions(
        pane_row().replace(OUTPUT_FIELD_SEPARATOR, FORMAT_FIELD_SEPARATOR)
    )

    assert [session.name for session in sessions] == ["agent-one"]


def test_parse_sessions_preserves_tabs_inside_pane_titles():
    sessions = parse_sessions(pane_row(pane_title="Codex\tworking"))

    assert sessions[0].panes[0].title == "Codex\tworking"


class RecordingRunTmux(TmuxClient):
    def __init__(self, output: str | TmuxError | list[str | TmuxError]) -> None:
        super().__init__(binary="unused-tmux", socket_name="isolated-test")
        self.output = output
        self.calls: list[list[str]] = []

    async def run(self, args: Sequence[str]) -> str:
        if args[0] == "list-commands":
            # Capability probe. Answered out of band so the scripted outputs
            # still line up with the dispatch commands under test, and reports
            # a tmux that has `send-keys -K`.
            return (
                "send-keys (send) [-FHKlMRX] [-N repeat-count] "
                "[-t target-pane] key ...\n"
            )
        self.calls.append(list(args))
        result = self.output.pop(0) if isinstance(self.output, list) else self.output
        if isinstance(result, TmuxError):
            raise result
        if args[0] == "new-session" and len(result.rstrip("\n").split("\t")) == 2:
            # Creation fixtures predate the full initial-pane identity format.
            result = result.rstrip("\n") + "\t%12\t4321\t1700000000\t1699999900\t4242\n"
        return result


async def test_capture_history_slice_reads_only_requested_rows_without_changing_tmux():
    tmux = RecordingRunTmux("first\n\nlast\n \n\n")
    pane = parse_sessions(pane_row())[0].panes[0]
    capture = await tmux.capture_history_slice(pane, -2000, -1)
    assert tmux.calls == [["capture-pane", "-p", "-J", "-t", pane.id, "-S", "-2000", "-E", "-1"]]
    assert capture.lines == ["first", "", "last"]
    with pytest.raises(ValueError, match="invalid tmux pane id"):
        await tmux.capture_history_slice(replace(pane, id="other;command"), 0, 20)
    assert len(tmux.calls) == 1


def guarded_terminate_call(
    session_id: str = "$7",
    session_created: int = 1_700_000_000,
    server_started: int = 1_699_999_900,
    server_pid: int = 4242,
) -> list[str]:
    return [
        "if-shell",
        "-F",
        "-t",
        session_id,
        (
            f"#{{&&:#{{==:#{{session_created}},{session_created}}},"
            f"#{{&&:#{{==:#{{start_time}},{server_started}}},"
            f"#{{==:#{{pid}},{server_pid}}}}}}}"
        ),
        f"kill-session -t {session_id}",
        f"display-message -p {TERMINATE_IDENTITY_MISMATCH}",
    ]


PANE_IDENTITY = {
    "session_id": "$7", "session_created": 1_700_000_000,
    "server_started": 1_699_999_900, "server_pid": 4242, "pane_id": "%12", "pane_pid": 4321,
}


class ProgrammaticPaneTmux(RecordingRunTmux):
    def __init__(self, *, rejection: str | None = None, **pane_overrides: str):
        super().__init__("")
        self.rejection = rejection
        self.pane_overrides = pane_overrides
        self.loaded: list[bytes] = []

    async def run(self, args: Sequence[str]) -> str:
        self.calls.append(list(args))
        if args[0] == "list-panes":
            return pane_row(**self.pane_overrides)
        if args[0] == "if-shell":
            return self.rejection or re.search(
                r"MUXDECK_(?:INPUT|CAPTURE)_[0-9a-f]+", args[-2],
            ).group(0)
        if args[0] == "save-buffer":
            return "old\nfirst\nsecond\nthird\n"
        if args[0] == "display-message":
            return "0"
        return ""

    async def _run_command(self, command: Sequence[str], *, input_data=None) -> str:
        self.calls.append(list(command))
        self.loaded.append(input_data)
        return ""


def test_launch_validation_bounds_literal_argv_and_environment():
    argv = ["fake-agent", "$(touch /never)", ";", "", "line\nnext"]
    assert validate_tmux_launch_options("command", argv, {"TASK": "literal;"}) == (
        "command", argv, {"TASK": "literal;"}, True,
    )
    for options in (
        ("invalid", None, None, None), ("shell", argv, None, None),
        ("command", [], None, None), ("command", [""], None, None),
        ("command", ["fake", "\0"], None, None),
        ("command", ["fake", "x" * 65536], None, None),
        ("shell", None, {"TMUX_PANE": "%12"}, None),
        ("shell", None, {"BAD-NAME": "value"}, None),
        ("shell", None, {"OK": "\ud800"}, None),
        ("default", None, None, True), ("shell", None, None, "yes"),
    ):
        with pytest.raises(ValueError):
            validate_tmux_launch_options(*options)


def test_input_validation_rejects_control_sequences_and_unsafe_keys():
    assert validate_tmux_input_options("quotes ' $ ;\nnext\tline", None, True, True)[2]
    assert validate_tmux_input_options(None, ["C-c", "Enter"], False)[1] == ["C-c", "Enter"]
    for options in (
        (None, None, False), ("text", ["Enter"], False), ("", None, False),
        ("\x1b[201~", None, False), ("\0", None, False),
        ("\ud800", None, False), ("é" * 32769, None, False),
        ("first\nsecond", None, False), ("first\rsecond", None, False),
        (None, ["Enter; kill-server"], False), (None, [], False),
        (None, ["Enter"], True), ("text", None, "false"),
    ):
        with pytest.raises((ValueError, TypeError)):
            validate_tmux_input_options(*options)


async def test_programmatic_capture_is_bounded_and_fences_dead_pane_identity():
    tmux = ProgrammaticPaneTmux(pane_dead="1", pane_dead_status="17")
    result = await tmux.capture_pane("agent-one", **PANE_IDENTITY, lines=2)
    assert result["lines"] == ["second", "third"]
    assert result["text"] == "second\nthird"
    assert result["limited"] is True
    assert result["exitStatus"] == 17
    assert result["panePid"] == 4321
    dispatch = next(call for call in tmux.calls if call[0] == "if-shell")
    assert "#{pane_pid},4321" in dispatch[4]
    assert "#{session_id},$7" in dispatch[4]
    assert "capture-pane -J -b muxdeck-capture-" in dispatch[5]
    assert tmux.calls[-1][0] == "delete-buffer"


async def test_capture_byte_bound_preserves_utf8_and_marks_truncation(monkeypatch):
    class UnicodeCaptureTmux(ProgrammaticPaneTmux):
        async def run(self, args: Sequence[str]) -> str:
            if args[0] == "save-buffer":
                return "old" + "✅" * 10 + "尾"
            return await super().run(args)

    monkeypatch.setattr("tmux_console.tmux.MAX_PANE_CAPTURE_BYTES", 10)
    result = await UnicodeCaptureTmux().capture_pane("agent-one", **PANE_IDENTITY)
    assert result["text"] == "✅✅尾"
    assert result["lines"] == ["✅✅尾"]
    assert result["limited"] is True
    assert result["byteLimit"] == 10


async def test_programmatic_input_uses_stdin_and_scoped_guarded_paste():
    tmux = ProgrammaticPaneTmux()
    result = await tmux.send_pane_input(
        "agent-one", **PANE_IDENTITY, text="literal $(never);\r\nsecond", submit=True, allow_multiline=True,
    )
    assert tmux.loaded == [b"literal $(never);\nsecond", b"\r"]
    assert result["delivery"] == "delivered"
    assert result["submitted"] is True
    dispatch = next(call for call in tmux.calls if call[0] == "if-shell")
    assert "paste-buffer -d -p" in dispatch[5]
    assert "paste-buffer -d -r -b muxdeck-enter-" in dispatch[5]
    assert "pane_input_off" in dispatch[5]
    assert tmux.calls[-1][0] == "delete-buffer"


@pytest.mark.parametrize("change", [{"pane_pid": "999"}, {"pid": "999"}, {"session_created": "1"}])
async def test_programmatic_input_rejects_replacement_before_loading_buffer(change):
    tmux = ProgrammaticPaneTmux(**change)
    with pytest.raises(TmuxSessionIdentityChangedError):
        await tmux.send_pane_input("agent-one", **PANE_IDENTITY, text="do not send")
    assert tmux.loaded == []


@pytest.mark.parametrize("rejection,error", [
    ("MUXDECK_PANE_IDENTITY_CHANGED", TmuxSessionIdentityChangedError),
    ("MUXDECK_PANE_INPUT_UNAVAILABLE", TmuxPaneInputUnavailableError),
    ("MUXDECK_PANE_INPUT_PARTIAL", TmuxInputDeliveryUncertainError),
])
async def test_programmatic_input_cleans_buffer_after_atomic_rejection(rejection, error):
    tmux = ProgrammaticPaneTmux(rejection=rejection)
    with pytest.raises(error):
        await tmux.send_pane_input("agent-one", **PANE_IDENTITY, text="guard me")
    assert tmux.calls[-1][0] == "delete-buffer"


async def test_dispatch_timeout_reports_uncertainty_without_repeating_input():
    class TimeoutTmux(ProgrammaticPaneTmux):
        async def run(self, args: Sequence[str]) -> str:
            if args[0] == "if-shell":
                self.calls.append(list(args))
                raise TmuxError("tmux command timed out")
            return await super().run(args)

    tmux = TimeoutTmux()
    with pytest.raises(TmuxInputDeliveryUncertainError) as failure:
        await tmux.send_pane_input("agent-one", **PANE_IDENTITY, text="exactly one attempt")
    assert failure.value.delivery == "uncertain"
    assert failure.value.retryable is False
    assert sum(call[0] == "if-shell" for call in tmux.calls) == 1


async def test_command_launch_returns_full_identity_and_fails_closed_without_env_support():
    tmux = RecordingRunTmux([TMUX_WITH_SESSION_ENV_USAGE, "agent\t$9\n"])
    created = await tmux.create_session(
        "agent", launch_mode="command", command=["fake-agent", "$(literal)", ";"],
        environment={"TASK": "task;"},
    )
    assert created.identity == "$9:1700000000:1699999900:4242"
    assert created.pane_id == "%12" and created.pane_pid == 4321
    assert created.launch_mode == "command"
    assert "remain-on-exit" in tmux.calls[-1][-1]
    assert "muxdeck_exit_status=$?" in tmux.calls[-1][-1]
    legacy = RecordingRunTmux(TMUX_WITHOUT_SESSION_ENV_USAGE)
    with pytest.raises(TmuxError, match="-e is required"):
        await legacy.create_session("agent", launch_mode="shell", environment={"TASK": "x"})
    assert legacy.calls == [["new-session", "-?"]]


@pytest.mark.parametrize("dead,recorded,expected", [
    ("1", "4321:17", 17), ("1", "4322:17", None), ("0", "4321:17", None),
])
def test_recorded_exit_status_is_fenced_against_respawn(dead, recorded, expected):
    session = parse_sessions(pane_row(pane_dead=dead, **{"@muxdeck_exit_status": recorded}))[0]
    assert session.active_pane.exit_status == expected


@pytest.mark.parametrize(
    ("directory", "prefix"),
    [
        ("/root/projects/acme/backend", "backend--acme"),
        ("/root/tmux-web-console", "tmux-web-console--root"),
        ("/srv/payments/api", "api--payments"),
        ("/root", "root"),
        ("/", "root"),
        ("//", "root"),
        ("/srv/Acme Team/api.v2/", "api-v2--Acme-Team"),
        ("/srv/project_2/.config", "config--project_2"),
        ("/srv/a--b/c---d", "c-d--a-b"),
        ("/srv/研发/机器人", "机器人--研发"),
        ("/srv/cafe\u0301/backend", "backend--café"),
        ("/srv/###/...", "directory--directory"),
        ("/srv/project/subdir/../backend", "backend--project"),
        (f"/srv/{'p' * 80}/{'l' * 80}", f"{'l' * 32}--{'p' * 32}"),
    ],
)
def test_automatic_session_name_uses_two_safe_reversed_path_components(
    monkeypatch, directory, prefix,
):
    def identifier(byte_count):
        assert byte_count == 4
        return "7f3a91c2"

    monkeypatch.setattr("tmux_console.tmux.secrets.token_hex", identifier)

    name = _automatic_session_name(directory)

    assert name == f"{prefix}--7f3a91c2"
    assert validate_tmux_new_session_name(name) == name


async def test_create_session_uses_the_home_path_name_and_default_shell(
    monkeypatch,
):
    monkeypatch.setattr("tmux_console.tmux.Path.home", lambda: Path("/home/developer"))
    monkeypatch.setattr("tmux_console.tmux.secrets.token_hex", lambda _: "7f3a91c2")
    tmux = RecordingRunTmux("developer--home--7f3a91c2\t$9\n")

    created = await tmux.create_session()

    assert created == CreatedSession(name="developer--home--7f3a91c2", id="$9")
    assert created.directory == "/home/developer"
    assert tmux.calls == [
        [
            "new-session",
            "-d",
            "-P",
            "-F",
            CREATED_SESSION_FORMAT,
            "-s",
            "developer--home--7f3a91c2",
            "-c",
            "/home/developer",
        ],
    ]


async def test_create_session_names_the_resolved_start_directory(monkeypatch, tmp_path):
    directory = tmp_path / "Acme project" / "api.v2"
    directory.mkdir(parents=True)
    alias = tmp_path / "workspace-link"
    alias.symlink_to(directory, target_is_directory=True)
    monkeypatch.setattr("tmux_console.tmux.secrets.token_hex", lambda _: "7f3a91c2")
    tmux = RecordingRunTmux("api-v2--Acme-project--7f3a91c2\t$9\n")

    created = await tmux.create_session(start_directory=str(alias))

    assert created.name == "api-v2--Acme-project--7f3a91c2"
    assert created.directory == str(alias)
    assert tmux.calls[0][-2:] == ["-c", str(alias)]


async def test_create_session_uses_fresh_ids_and_retries_generated_collisions(
    monkeypatch, tmp_path,
):
    directory = tmp_path / "acme" / "backend"
    directory.mkdir(parents=True)
    identifiers = iter(["11111111", "22222222", "33333333"])
    monkeypatch.setattr("tmux_console.tmux.secrets.token_hex", lambda _: next(identifiers))
    tmux = RecordingRunTmux([
        TmuxError("duplicate session: backend--acme--11111111", returncode=1),
        "backend--acme--22222222\t$9\n",
        "backend--acme--33333333\t$10\n",
    ])

    first = await tmux.create_session(start_directory=str(directory))
    second = await tmux.create_session(start_directory=str(directory))

    assert first == CreatedSession("backend--acme--22222222", "$9")
    assert second == CreatedSession("backend--acme--33333333", "$10")
    assert [call[call.index("-s") + 1] for call in tmux.calls] == [
        "backend--acme--11111111", "backend--acme--22222222", "backend--acme--33333333",
    ]
    assert all(call[-2:] == ["-c", str(directory)] for call in tmux.calls)


@pytest.mark.parametrize(
    ("requested_name", "message", "attempts"),
    [
        (None, "duplicate session: generated-name", 5),
        ("custom-name", "duplicate session: custom-name", 1),
        (None, "server exited unexpectedly", 1),
    ],
)
async def test_create_session_limits_retries_to_generated_name_conflicts(
    requested_name, message, attempts,
):
    tmux = RecordingRunTmux(TmuxError(message, returncode=1))

    with pytest.raises(TmuxError, match=re.escape(message)):
        await tmux.create_session(requested_name)

    assert len(tmux.calls) == attempts


async def test_create_session_preserves_a_requested_name_exactly():
    requested_name = "  work/name #1  "
    tmux = RecordingRunTmux(f"{requested_name}\t$12\n")

    created = await tmux.create_session(requested_name)

    assert created == CreatedSession(name=requested_name, id="$12")
    assert tmux.calls == [
        [
            "new-session",
            "-d",
            "-P",
            "-F",
            CREATED_SESSION_FORMAT,
            "-s",
            "  work/name ##1  ",
            "-c",
            str(Path.home()),
        ]
    ]


async def test_create_session_uses_an_exact_requested_working_directory(tmp_path):
    working_directory = tmp_path / "project #one"
    working_directory.mkdir()
    tmux = RecordingRunTmux("directory-work\t$13\n")

    created = await tmux.create_session(
        "directory-work",
        start_directory=str(working_directory),
    )

    assert created == CreatedSession(name="directory-work", id="$13")
    assert tmux.calls == [
        [
            "new-session",
            "-d",
            "-P",
            "-F",
            CREATED_SESSION_FORMAT,
            "-s",
            "directory-work",
            "-c",
            str(working_directory).replace("#", "##"),
        ]
    ]


def test_validate_tmux_start_directory_requires_an_existing_absolute_directory(
    tmp_path,
):
    working_directory = tmp_path / "project one"
    working_directory.mkdir()
    regular_file = tmp_path / "README.md"
    regular_file.write_text("not a directory", encoding="utf-8")

    assert validate_tmux_start_directory(str(working_directory)) == str(
        working_directory
    )
    invalid_directories = {
        "": "working directory is required",
        "relative/project": "working directory must be an absolute path",
        "/tmp/line\nbreak": "working directory cannot contain control characters",
        "/tmp/left\u2028right": (
            "working directory cannot contain Unicode line separators"
        ),
        str(tmp_path / "missing"): "working directory does not exist",
        str(regular_file): "working directory is not a directory",
    }
    for directory, message in invalid_directories.items():
        with pytest.raises(ValueError, match=re.escape(message)):
            validate_tmux_start_directory(directory)


async def test_copy_session_uses_the_active_pane_directory_and_next_name():
    inventory = "\n".join(
        [
            pane_row(
                session_name="work",
                session_id="$7",
                pane_current_path="/srv/current project",
            ),
            pane_row(session_name="work_1", session_id="$8", pane_id="%13"),
            pane_row(session_name="work_3", session_id="$9", pane_id="%14"),
        ]
    )
    tmux = RecordingRunTmux([inventory, "work_2\t$10\n"])

    created = await tmux.copy_session("work", "$7")

    assert created == CreatedSession(name="work_2", id="$10")
    assert created.source is not None
    assert created.source.name == "work"
    assert created.source.id == "$7"
    assert created.source.active_pane.path == "/srv/current project"
    assert tmux.calls == [
        ["list-panes", "-a", "-F", PANE_FORMAT],
        [
            "new-session",
            "-d",
            "-P",
            "-F",
            CREATED_SESSION_FORMAT,
            "-s",
            "work_2",
            "-c",
            "/srv/current project",
        ],
    ]


async def test_copy_session_retries_a_name_claimed_after_the_inventory_read():
    inventory = pane_row(session_name="work", session_id="$7")
    tmux = RecordingRunTmux(
        [
            inventory,
            TmuxError("duplicate session: work_1", returncode=1),
            "work_2\t$10\n",
        ]
    )

    created = await tmux.copy_session("work", "$7")

    assert created == CreatedSession(name="work_2", id="$10")
    create_calls = [call for call in tmux.calls if call[0] == "new-session"]
    assert [call[6] for call in create_calls] == ["work_1", "work_2"]


async def test_copy_session_rejects_a_reused_source_name_before_creation():
    tmux = RecordingRunTmux(
        pane_row(session_name="work", session_id="$replacement")
    )

    with pytest.raises(
        TmuxSessionIdentityChangedError,
        match="identity changed",
    ):
        await tmux.copy_session("work", "$7")

    assert tmux.calls == [["list-panes", "-a", "-F", PANE_FORMAT]]


@pytest.mark.parametrize("theme", ["dark", "light"])
async def test_create_session_sets_a_grok_appearance_hint(theme: str):
    tmux = RecordingRunTmux(
        [
            TmuxError(TMUX_WITH_SESSION_ENV_USAGE, returncode=1),
            "themed-work\t$13\n",
        ]
    )

    created = await tmux.create_session("themed-work", theme=theme)

    assert created == CreatedSession(name="themed-work", id="$13")
    assert tmux.calls == [
        ["new-session", "-?"],
        [
            "new-session",
            "-d",
            "-P",
            "-F",
            CREATED_SESSION_FORMAT,
            "-s",
            "themed-work",
            "-e",
            "GROK_THEME=auto",
            "-e",
            f"GROK_APPEARANCE={theme}",
            "-c",
            str(Path.home()),
        ],
    ]


async def test_create_session_falls_back_without_an_appearance_hint_before_tmux_3_2(
    caplog,
):
    tmux = RecordingRunTmux(
        [
            TmuxError(TMUX_WITHOUT_SESSION_ENV_USAGE, returncode=1),
            "legacy-work\t$14\n",
        ]
    )

    created = await tmux.create_session("legacy-work", theme="light")

    assert created == CreatedSession(name="legacy-work", id="$14")
    assert tmux.calls == [
        ["new-session", "-?"],
        [
            "new-session",
            "-d",
            "-P",
            "-F",
            CREATED_SESSION_FORMAT,
            "-s",
            "legacy-work",
            "-c",
            str(Path.home()),
        ],
    ]
    assert "without a Grok appearance hint" in caplog.text


async def test_create_session_caches_the_new_session_environment_capability():
    tmux = RecordingRunTmux(
        [
            TmuxError(TMUX_WITH_SESSION_ENV_USAGE, returncode=1),
            "first\t$14\n",
            "second\t$15\n",
        ]
    )

    await tmux.create_session("first", theme="dark")
    await tmux.create_session("second", theme="light")

    assert [call for call in tmux.calls if call == ["new-session", "-?"]] == [
        ["new-session", "-?"]
    ]


async def test_create_session_probes_binary_when_explicit_socket_has_no_server(
    monkeypatch,
):
    tmux = RecordingRunTmux(
        [
            TmuxError("error connecting to isolated socket", returncode=1),
            "themed-work\t$13\n",
        ]
    )
    binary_probe_calls: list[list[str]] = []

    async def run_binary(args: Sequence[str]) -> str:
        binary_probe_calls.append(list(args))
        raise TmuxError(TMUX_WITH_SESSION_ENV_USAGE, returncode=1)

    monkeypatch.setattr(tmux, "_run_binary", run_binary)

    created = await tmux.create_session("themed-work", theme="dark")

    assert created == CreatedSession(name="themed-work", id="$13")
    assert binary_probe_calls == [["new-session", "-?"]]
    assert tmux.calls == [
        ["new-session", "-?"],
        [
            "new-session",
            "-d",
            "-P",
            "-F",
            CREATED_SESSION_FORMAT,
            "-s",
            "themed-work",
            "-e",
            "GROK_THEME=auto",
            "-e",
            "GROK_APPEARANCE=dark",
            "-c",
            str(Path.home()),
        ],
    ]


async def test_create_session_falls_back_when_tmux_capabilities_cannot_be_detected(
    caplog,
):
    tmux = RecordingRunTmux(
        [
            TmuxError("permission denied", returncode=1),
            "work\t$16\n",
        ]
    )

    created = await tmux.create_session("work", theme="dark")

    assert created == CreatedSession(name="work", id="$16")
    assert tmux.calls == [
        ["new-session", "-?"],
        [
            "new-session",
            "-d",
            "-P",
            "-F",
            CREATED_SESSION_FORMAT,
            "-s",
            "work",
            "-c",
            str(Path.home()),
        ],
    ]
    assert "could not be detected" in caplog.text


async def test_create_session_rejects_an_unknown_theme_before_running_tmux():
    tmux = RecordingRunTmux("")

    with pytest.raises(ValueError, match="theme must be dark or light"):
        await tmux.create_session(theme="auto")

    assert tmux.calls == []


async def test_create_session_validates_a_requested_name_before_running_tmux():
    tmux = RecordingRunTmux("")

    with pytest.raises(ValueError, match="cannot contain"):
        await tmux.create_session("invalid.name")

    assert tmux.calls == []


@pytest.mark.parametrize("output", ["", "\n", "0\n1\n"])
async def test_create_session_rejects_missing_or_ambiguous_name(output: str):
    tmux = RecordingRunTmux(output)

    with pytest.raises(TmuxError, match="tmux did not return the created session name"):
        await tmux.create_session()


async def test_create_session_rejects_an_unexpected_returned_name(monkeypatch):
    monkeypatch.setattr("tmux_console.tmux.secrets.token_hex", lambda _: "7f3a91c2")
    tmux = RecordingRunTmux("some-other-session\t$1\n")

    with pytest.raises(TmuxError, match="unexpected created session name"):
        await tmux.create_session()


async def test_create_session_rejects_an_invalid_returned_id(monkeypatch):
    monkeypatch.setattr("tmux_console.tmux.Path.home", lambda: Path("/root"))
    monkeypatch.setattr("tmux_console.tmux.secrets.token_hex", lambda _: "7f3a91c2")
    tmux = RecordingRunTmux("root--7f3a91c2\tnot-an-id\n")

    with pytest.raises(TmuxError, match="created session id"):
        await tmux.create_session()


async def test_terminate_session_targets_the_exact_stable_id():
    tmux = RecordingRunTmux("")

    await tmux.terminate_session("$7", 1_700_000_000, 1_699_999_900, 4242)

    assert tmux.calls == [guarded_terminate_call()]


@pytest.mark.parametrize("session_id", ["", "7", "$", "$7x", " $$7"])
async def test_terminate_session_rejects_invalid_ids_without_running_tmux(
    session_id: str,
):
    tmux = RecordingRunTmux("")

    with pytest.raises(ValueError, match="invalid tmux session id"):
        await tmux.terminate_session(session_id, 1_700_000_000, 1_699_999_900, 4242)

    assert tmux.calls == []


@pytest.mark.parametrize(
    ("session_created", "server_started", "server_pid", "message"),
    [
        (0, 1_699_999_900, 4242, "session_created"),
        (True, 1_699_999_900, 4242, "session_created"),
        (1_700_000_000, 0, 4242, "server_started"),
        (1_700_000_000, True, 4242, "server_started"),
        (1_700_000_000, 1_699_999_900, 0, "server_pid"),
        (1_700_000_000, 1_699_999_900, True, "server_pid"),
    ],
)
async def test_terminate_session_rejects_invalid_identity_numbers_without_tmux(
    session_created: int,
    server_started: int,
    server_pid: int,
    message: str,
):
    tmux = RecordingRunTmux("")

    with pytest.raises(ValueError, match=message):
        await tmux.terminate_session(
            "$7", session_created, server_started, server_pid
        )

    assert tmux.calls == []


async def test_terminate_session_rejects_an_atomic_identity_mismatch():
    tmux = RecordingRunTmux(f"{TERMINATE_IDENTITY_MISMATCH}\n")

    with pytest.raises(TmuxSessionIdentityChangedError, match="identity changed"):
        await tmux.terminate_session("$7", 1_700_000_000, 1_699_999_900, 4242)

    assert tmux.calls == [guarded_terminate_call()]


async def test_terminate_session_recovers_when_a_timed_out_kill_was_committed():
    tmux = RecordingRunTmux(
        [
            TmuxError("tmux command timed out"),
            pane_row(session_name="other", session_id="$8"),
        ]
    )

    await tmux.terminate_session("$7", 1_700_000_000, 1_699_999_900, 4242)

    assert tmux.calls == [
        guarded_terminate_call(),
        ["list-panes", "-a", "-F", PANE_FORMAT],
    ]


async def test_terminate_session_does_not_mistake_a_reused_id_for_the_target():
    tmux = RecordingRunTmux(
        [
            TmuxError("tmux command timed out"),
            pane_row(session_id="$7", pid="9999"),
        ]
    )

    await tmux.terminate_session("$7", 1_700_000_000, 1_699_999_900, 4242)

    assert tmux.calls == [
        guarded_terminate_call(),
        ["list-panes", "-a", "-F", PANE_FORMAT],
    ]


async def test_terminate_session_reraises_the_kill_error_when_verification_fails():
    kill_error = TmuxError("tmux command timed out")
    tmux = RecordingRunTmux([kill_error, TmuxError("inventory unavailable")])

    with pytest.raises(TmuxError) as raised:
        await tmux.terminate_session("$7", 1_700_000_000, 1_699_999_900, 4242)

    assert raised.value is kill_error
    assert tmux.calls == [
        guarded_terminate_call(),
        ["list-panes", "-a", "-F", PANE_FORMAT],
    ]


async def test_terminate_session_reraises_the_kill_error_when_target_remains():
    kill_error = TmuxError("kill denied", returncode=1)
    tmux = RecordingRunTmux([kill_error, pane_row(session_id="$7")])

    with pytest.raises(TmuxError) as raised:
        await tmux.terminate_session("$7", 1_700_000_000, 1_699_999_900, 4242)

    assert raised.value is kill_error
    assert tmux.calls == [
        guarded_terminate_call(),
        ["list-panes", "-a", "-F", PANE_FORMAT],
    ]


@pytest.mark.parametrize(
    ("action", "command", "mode_condition"),
    [
        (
            "page-up",
            f"copy-mode -e -u ; {LEAVE_HISTORY_AT_BOTTOM}",
            "#{||:#{==:#{pane_mode},},#{==:#{pane_mode},copy-mode}}",
        ),
        (
            "page-down",
            f"send-keys -X page-down ; {LEAVE_HISTORY_AT_BOTTOM}",
            "#{==:#{pane_mode},copy-mode}",
        ),
        (
            "line-up",
            f"copy-mode -e ; send-keys -X scroll-up ; {LEAVE_HISTORY_AT_BOTTOM}",
            "#{||:#{==:#{pane_mode},},#{==:#{pane_mode},copy-mode}}",
        ),
        (
            "line-down",
            f"send-keys -X scroll-down ; {LEAVE_HISTORY_AT_BOTTOM}",
            "#{==:#{pane_mode},copy-mode}",
        ),
        ("exit", "send-keys -X cancel", "#{==:#{pane_mode},copy-mode}"),
    ],
)
@pytest.mark.parametrize("pane_mode", ["copy-mode", ""])
async def test_navigate_history_dispatches_in_the_exact_client_context(
    monkeypatch,
    action: str,
    command: str,
    mode_condition: str,
    pane_mode: str,
):
    monkeypatch.setattr("tmux_console.tmux.secrets.token_hex", lambda _: "abc123")
    tmux = RecordingRunTmux(
        [
            "12\t/dev/pts/2\t$2\n4321\t/dev/pts/7\t$7\n",
            *([""] * 3),
            f"ok:4321:$7:%12:{pane_mode}\n",
            "",
        ]
    )

    in_history = await tmux.navigate_history(4321, "$7", action)

    assert in_history is (pane_mode == "copy-mode")
    table_name = "muxdeck-history-abc123"
    result_option = "@muxdeck-history-abc123"
    identity_condition = "#{&&:#{==:#{client_pid},4321},#{==:#{session_id},$7}}"
    rejected_commands = (
        f"set-option -gF {result_option} "
        "'rejected:#{client_pid}:#{session_id}:#{pane_id}' ; "
        f"wait-for -S {table_name}"
    )
    expected_calls = [
        ["list-clients", "-F", CLIENT_IDENTITY_FORMAT],
        ["list-keys", "-a"],
        ["show-options", "-s", "user-keys"],
        *[
            ["bind-key", "-T", guarded_table, "User999", rejected_commands]
            for guarded_table in ("copy-mode", "copy-mode-vi", "prefix", "root")
        ],
        [
            "bind-key",
            "-T",
            table_name,
            "User999",
            "if-shell",
            "-F",
            f"#{{&&:{identity_condition},{mode_condition}}}",
            (
                f"{command} ; set-option -gF {result_option} "
                "'ok:#{client_pid}:#{session_id}:#{pane_id}:#{pane_mode}' ; "
                f"wait-for -S {table_name}"
            ),
            rejected_commands,
        ],
        [
            "bind-key",
            "-T",
            table_name,
            "Any",
            f"send-keys ; switch-client -T {table_name}",
        ],
        ["bind-key", "-T", table_name, "C-c", f"switch-client -T {table_name}"],
        [
            "switch-client",
            "-c",
            "/dev/pts/7",
            "-T",
            table_name,
            ";",
            "if-shell",
            "-F",
            "-t",
            "$7:",
            MAY_HAVE_HISTORY_PROMPT,
            "send-keys -K -c /dev/pts/7 C-c",
            ";",
            "send-keys",
            "-K",
            "-c",
            "/dev/pts/7",
            "User999",
            ";",
            "wait-for",
            table_name,
        ],
        ["show-options", "-gv", result_option],
        ["unbind-key", "-a", "-T", table_name],
        *[
            ["unbind-key", "-T", guarded_table, "User999"]
            for guarded_table in ("root", "prefix", "copy-mode-vi", "copy-mode")
        ],
        ["set-option", "-gu", result_option],
    ]

    assert tmux.calls[:3] == expected_calls[:3]
    setup = [argument for call in expected_calls[3:11] for argument in [*call, ";"]][:-1]
    assert tmux.calls[3] == setup
    assert tmux.calls[4] == expected_calls[11]
    cleanup = [
        ["unbind-key", "-q", "-a", "-T", table_name],
        *[["unbind-key", "-q", "-T", table, "User999"]
          for table in ("root", "prefix", "copy-mode-vi", "copy-mode")],
        ["set-option", "-gu", result_option],
    ]
    assert tmux.calls[5] == [argument for call in cleanup for argument in [*call, ";"]][:-1]
    assert len(tmux.calls) == 6


async def test_navigate_history_rejects_a_client_context_mismatch_and_cleans_up(
    monkeypatch,
):
    monkeypatch.setattr("tmux_console.tmux.secrets.token_hex", lambda _: "abc123")
    tmux = RecordingRunTmux(
        [
            "4321\t/dev/pts/7\t$7\n",
            *([""] * 3),
            "rejected:4321:$7:%12\n",
            "",
        ]
    )

    with pytest.raises(TmuxError, match="rejected"):
        await tmux.navigate_history(4321, "$7", "exit")

    cleanup = [
        ["unbind-key", "-q", "-a", "-T", "muxdeck-history-abc123"],
        ["unbind-key", "-q", "-T", "root", "User999"],
        ["unbind-key", "-q", "-T", "prefix", "User999"],
        ["unbind-key", "-q", "-T", "copy-mode-vi", "User999"],
        ["unbind-key", "-q", "-T", "copy-mode", "User999"],
        ["set-option", "-gu", "@muxdeck-history-abc123"],
    ]

    assert tmux.calls[-1] == [argument for call in cleanup for argument in [*call, ";"]][:-1]


@pytest.mark.parametrize("cleanup_fails", [False, True])
async def test_navigate_history_cleans_a_guard_after_bind_reports_failure(
    monkeypatch,
    cleanup_fails,
):
    monkeypatch.setattr("tmux_console.tmux.secrets.token_hex", lambda _: "abc123")
    bind_failure = TmuxError("tmux command timed out")
    tmux = RecordingRunTmux(
        [
            "4321\t/dev/pts/7\t$7\n",
            "",
            "",
            bind_failure,
            TmuxError("partial cleanup") if cleanup_fails else "",
            *([""] * 6),
        ]
    )

    with pytest.raises(TmuxError, match="timed out") as raised:
        await tmux.navigate_history(4321, "$7", "page-up")

    assert raised.value is bind_failure
    cleanup = [
        ["unbind-key", "-q", "-a", "-T", "muxdeck-history-abc123"],
        *[["unbind-key", "-q", "-T", table, "User999"]
          for table in ("root", "prefix", "copy-mode-vi", "copy-mode")],
        ["set-option", "-gu", "@muxdeck-history-abc123"],
    ]
    if cleanup_fails:
        assert tmux.calls[-6:] == cleanup
    else:
        assert tmux.calls[-1] == [argument for call in cleanup for argument in [*call, ";"]][:-1]


@pytest.mark.parametrize(
    "output",
    ["4321\t/dev/pts/7\t$8\n", "12\t/dev/pts/7\t$7\n", ""],
)
async def test_navigate_history_rejects_wrong_or_missing_client(output: str):
    tmux = RecordingRunTmux(output)

    with pytest.raises(TmuxError):
        await tmux.navigate_history(4321, "$7", "page-up")


@pytest.mark.parametrize(
    ("client_pid", "session_id", "action", "message"),
    [
        (0, "$7", "page-up", "invalid tmux client pid"),
        (True, "$7", "page-up", "invalid tmux client pid"),
        (4321, "agent", "page-up", "invalid tmux session id"),
        (4321, "$7", "PAGE-UP", "invalid terminal history action"),
        (4321, "$7", " page-up", "invalid terminal history action"),
    ],
)
async def test_navigate_history_rejects_invalid_targets_and_actions_without_tmux(
    client_pid: int,
    session_id: str,
    action: str,
    message: str,
):
    tmux = RecordingRunTmux("")

    with pytest.raises(ValueError, match=message):
        await tmux.navigate_history(client_pid, session_id, action)

    assert tmux.calls == []


async def test_rename_session_uses_exact_target_and_safe_argv_separator():
    tmux = RecordingRunTmux(
        ["", pane_row(session_name="-renamed;work", session_id="$7")]
    )

    renamed = await tmux.rename_session(
        "work/name #1", "-renamed;work", session_id="$7"
    )

    assert renamed == "-renamed;work"
    assert tmux.calls == [
        [
            "rename-session",
            "-t",
            "$7",
            "--",
            "-renamed;work",
        ],
        ["list-panes", "-a", "-F", PANE_FORMAT],
    ]


async def test_rename_session_returns_verified_native_name():
    tmux = RecordingRunTmux(["", pane_row(session_name="tmux-result", session_id="$7")])

    renamed = await tmux.rename_session("work", "requested", session_id="$7")

    assert renamed == "tmux-result"


async def test_rename_session_escapes_tmux_format_expansion_in_the_name():
    requested_name = "literal-#{pid}-#(not-a-command)"
    tmux = RecordingRunTmux(
        ["", pane_row(session_name=requested_name, session_id="$7")]
    )

    renamed = await tmux.rename_session("work", requested_name, session_id="$7")

    assert renamed == requested_name
    assert tmux.calls[0] == [
        "rename-session",
        "-t",
        "$7",
        "--",
        "literal-##{pid}-##(not-a-command)",
    ]


async def test_rename_session_reports_success_when_result_verification_fails():
    verification_error = TmuxError("verification timed out")
    tmux = RecordingRunTmux(["", verification_error])

    with pytest.raises(TmuxRenameUnverifiedError) as raised:
        await tmux.rename_session("work", "renamed", session_id="$7")

    assert raised.value.requested_name == "renamed"
    assert raised.value.verification_error is verification_error
    assert raised.value.__cause__ is verification_error


async def test_rename_session_recovers_a_committed_timeout():
    timeout = TmuxError("tmux command timed out")
    tmux = RecordingRunTmux(
        [timeout, pane_row(session_name="renamed", session_id="$7")]
    )

    renamed = await tmux.rename_session("work", "renamed", session_id="$7")

    assert renamed == "renamed"


async def test_rename_session_preserves_a_definite_command_failure():
    failure = TmuxError("rename denied", returncode=1)
    tmux = RecordingRunTmux([failure, pane_row(session_name="work", session_id="$7")])

    with pytest.raises(TmuxError, match="rename denied") as raised:
        await tmux.rename_session("work", "renamed", session_id="$7")

    assert raised.value is failure


@pytest.mark.parametrize(
    ("name", "message"),
    [
        ("", "required"),
        ("   ", "required"),
        ("line\nbreak", "control"),
        ("next\x85line", "control"),
        ("left\u2028right", "line separators"),
        ("left\u2029right", "line separators"),
        (r"path\name", "cannot contain"),
        ("has:colon", "cannot contain"),
        ("has.period", "cannot contain"),
        ("\ud800", "invalid Unicode"),
        ("x" * (MAX_SESSION_NAME_LENGTH + 1), "256 characters"),
    ],
)
def test_tmux_session_name_validation_rejects_invalid_names(name: str, message: str):
    with pytest.raises(ValueError, match=message):
        validate_tmux_session_name(name)


def test_new_tmux_session_name_rejects_a_trailing_command_separator():
    with pytest.raises(ValueError, match="cannot end"):
        validate_tmux_new_session_name("trailing;")

    assert validate_tmux_new_session_name("embedded;semicolon") == "embedded;semicolon"


async def test_rename_session_rejects_an_unchanged_name_without_running_tmux():
    tmux = RecordingRunTmux("")

    with pytest.raises(ValueError, match="must differ"):
        await tmux.rename_session("work", "work", session_id="$7")

    assert tmux.calls == []


def agent_pane(**overrides: object) -> Pane:
    pane = Pane(
        id="%42",
        index=0,
        window_index=0,
        window_name="agent",
        window_active=True,
        active=True,
        command="codex",
        path="/work",
        title="workspace",
        width=100,
        height=30,
        history_size=0,
        history_limit=2000,
        alternate_on=False,
        dead=False,
        activity=990,
    )
    return replace(pane, **overrides)


def test_agent_state_distinguishes_work_input_and_command_waits():
    working = agent_pane(title="\u2838 repo")

    assert classify_agent_state(working, now=1000).name == "working"
    assert (
        classify_agent_state(
            working,
            visible_screen="Waiting for background terminal (2m; esc to interrupt)",
            now=1000,
        ).name
        == "running_command"
    )
    assert (
        classify_agent_state(
            agent_pane(command="claude", title="\u2733 Task"), now=1000
        ).name
        == "waiting_human"
    )
    assert (
        classify_agent_state(agent_pane(title="repo"), now=1000).name == "waiting_human"
    )


@pytest.mark.parametrize("command", ["codex", "grok", "agent", "cursor-agent"])
def test_explicit_terminal_wait_is_separate_from_agent_wait(command: str):
    pane = agent_pane(command=command, title="⠸ repository")

    def screen(message: str) -> str:
        if command in {"agent", "cursor-agent"}:
            return f"{message}\n→ Add a follow-up · ctrl+c to stop"
        return message

    assert classify_agent_state(
        pane,
        visible_screen=screen("• Waiting for background terminal (2m · esc to interrupt)"),
        now=1000,
    ).name == "running_command"
    assert classify_agent_state(
        pane, visible_screen=screen("Waiting for agents"), now=1000
    ).name == "waiting_command"
    assert classify_agent_state(
        replace(pane, activity=900),
        visible_screen=screen("Waiting for background terminal"),
        now=1000,
    ).name == "unknown"


@pytest.mark.parametrize(
    "message",
    [
        'The docs say "Waiting for background terminal".',
        "Waiting for background terminal is an example",
        "• Waited for background terminal",
        "• Ran sleep 10",
    ],
)
def test_terminal_wait_ignores_completed_or_quoted_output(message: str):
    assert classify_agent_state(
        agent_pane(title="⠸ repository"), visible_screen=message, now=1000
    ).name == "working"


def test_terminal_wait_does_not_classify_a_plain_shell_as_agent_activity():
    assert classify_agent_state(
        agent_pane(command="bash"),
        visible_screen="Waiting for background terminal",
        now=1000,
    ).name == "other"


def test_claude_circle_spinner_titles_are_working_signals():
    for title in (
        "\u25d0 Implement the sample dashboard",
        "\u25d3 Claude Code",
        "\u25d1 Claude Code",
        "\u25d2 Claude Code",
    ):
        assert (
            classify_agent_state(
                agent_pane(command="claude", title=title), now=1000
            ).name
            == "working"
        )

    working = agent_pane(command="claude", title="\u25d0 Claude Code")
    assert (
        classify_agent_state(
            working,
            visible_screen="\u273b Waiting for background terminal",
            now=1000,
        ).name
        == "running_command"
    )
    assert (
        classify_agent_state(replace(working, activity=900), now=1000).name == "unknown"
    )
    assert (
        classify_agent_state(
            agent_pane(command="bash", title="\u25d0 Claude Code"), now=1000
        ).name
        == "other"
    )


CLAUDE_RUNNING_SCREEN = (
    "\u2736 Effecting\u2026 (9m 10s \u00b7 \u2193 43.3k tokens)\n"
    "\n"
    "\u276f \n"
    "\u23f5\u23f5 bypass permissions on (shift+tab to cycle) \u00b7 "
    "esc to interrupt \u00b7 \u2190 4 agents"
)


CLAUDE_RUNNING_WITH_TYPED_FOLLOW_UP_SCREEN = (
    "\u25cf Running 1 shell command\u2026\n"
    "\n"
    "\u2722 Forging\u2026 (9m 39s \u00b7 \u2193 29.4k tokens)\n"
    "  \u2714 Update installed \u00b7 Restart to update\n"
    "\u276f keep the same behavior in both annotation views\n"
    "  and collapse both sidebars\n"
    "\u23f5\u23f5 bypass permissions on (shift+tab to cycle)"
)


CLAUDE_IDLE_SCREEN = (
    "\u25cf Finished the requested update.\n"
    "\n"
    "\u276f \n"
    "\u23f5\u23f5 bypass permissions on (shift+tab to cycle)"
)


def test_claude_plain_title_uses_the_visible_idle_prompt():
    pane = agent_pane(command="claude", title="my-greencloud-la")

    state = classify_agent_state(pane, visible_screen=CLAUDE_IDLE_SCREEN, now=1000)

    assert state.name == "waiting_human"
    assert state.reason == "Claude is paused at its input prompt"


def test_claude_plain_title_uses_the_visible_active_footer():
    pane = agent_pane(command="claude", title="my-greencloud-la")

    state = classify_agent_state(pane, visible_screen=CLAUDE_RUNNING_SCREEN, now=1000)

    assert state.name == "working"
    assert state.reason == "Claude is running a turn"


def test_claude_plain_title_stays_unknown_without_a_claude_screen_signal():
    pane = agent_pane(command="claude", title="my-greencloud-la")

    state = classify_agent_state(
        pane,
        visible_screen="A shell command printed a line containing \u276f.",
        now=1000,
    )

    assert state.name == "unknown"


def test_claude_ambiguous_title_uses_the_active_footer_signal():
    pane = agent_pane(command="claude", title="\u2733 Active task")

    state = classify_agent_state(pane, visible_screen=CLAUDE_RUNNING_SCREEN, now=1000)

    assert state.name == "working"
    assert state.reason == "Claude is running a turn"


def test_claude_turn_survives_a_follow_up_typed_mid_turn():
    pane = agent_pane(command="claude", title="\u2733 Active task")

    assert "esc to interrupt" not in CLAUDE_RUNNING_WITH_TYPED_FOLLOW_UP_SCREEN
    state = classify_agent_state(
        pane,
        visible_screen=CLAUDE_RUNNING_WITH_TYPED_FOLLOW_UP_SCREEN,
        now=1000,
    )

    assert state.name == "running_command"
    assert state.reason == "Claude is running a terminal command"


def test_claude_ambiguous_title_without_an_active_footer_is_waiting_for_input():
    pane = agent_pane(command="claude", title="\u2733 Finished task")
    idle_screen = (
        "\u25cf Finished the requested update.\n"
        "\n"
        "\u276f \n"
        "\u23f5\u23f5 bypass permissions on (shift+tab to cycle)"
    )

    state = classify_agent_state(pane, visible_screen=idle_screen, now=1000)

    assert state.name == "waiting_human"


def test_claude_ambiguous_title_reports_active_background_work():
    pane = agent_pane(
        command="claude", title="\u2733 Coordinating agents", activity=900
    )
    screen = (
        "\u25cf Started a workflow\n\n"
        "\u273b Waiting for 1 dynamic workflow to finish\n\n"
        "\u276f \n"
        "\u23f5\u23f5 bypass permissions on (shift+tab to cycle) \u00b7 "
        "esc to interrupt"
    )

    state = classify_agent_state(pane, visible_screen=screen, now=1000)

    assert state.name == "working"
    assert state.reason == "Claude has active background work"


def test_claude_ambiguous_title_requires_fresh_activity_for_a_live_footer():
    pane = agent_pane(command="claude", title="\u2733 Active task", activity=900)

    state = classify_agent_state(pane, visible_screen=CLAUDE_RUNNING_SCREEN, now=1000)

    assert state.name == "unknown"


def test_claude_ambiguous_title_ignores_interrupt_text_outside_the_footer():
    pane = agent_pane(command="claude", title="\u2733 Finished task")
    screen = (
        'The prompt quotes "esc to interrupt" during a turn.\n'
        "\u23f5\u23f5 bypass permissions on (shift+tab to cycle)"
    )

    state = classify_agent_state(pane, visible_screen=screen, now=1000)

    assert state.name == "waiting_human"


def test_claude_ambiguous_title_ignores_old_status_rows_above_the_prompt():
    pane = agent_pane(command="claude", title="\u2733 Finished task")
    screen = (
        "\u2722 Forging\u2026 (2m 1s \u00b7 \u2193 8.2k tokens)\n"
        "\u25cf Finished the requested update.\n"
        "  Detail one\n"
        "  Detail two\n"
        "  Detail three\n"
        "  Detail four\n"
        "\u276f "
    )

    state = classify_agent_state(pane, visible_screen=screen, now=1000)

    assert state.name == "waiting_human"


@pytest.mark.parametrize(
    "headline",
    [
        "\u273b Waiting for 1 background agent to finish",
        "\u273d Waiting for 4 background agents to finish",
        "\u2736 Waiting for 1 dynamic workflow to finish",
        "\u2733 Waiting for 3 dynamic workflows to finish",
        "\u273b Waiting for 2 background agents and 1 dynamic workflow to finish",
    ],
)
def test_claude_numbered_background_work_banners_are_active_work(
    headline: str,
):
    working = agent_pane(command="claude", title="\u25d0 Claude Code")
    screen = (
        "\u25cf Phase 2 agents started\n\n"
        f"{headline}\n\n"
        "  5 tasks (0 done, 1 in progress, 4 open)\n"
        "  \u25fc Foundation build"
    )

    state = classify_agent_state(working, visible_screen=screen, now=1000)

    assert state.name == "working"
    assert state.reason == "Claude has active background work"
    assert (
        classify_agent_state(
            replace(working, activity=900), visible_screen=screen, now=1000
        ).name
        == "working"
    )


def test_claude_background_work_banner_can_wrap_across_terminal_lines():
    screen = (
        "\u273b Waiting for 2 background agents and 3 dynamic\n"
        "  workflows to finish\n\n"
        "  5 tasks (0 done, 1 in progress, 4 open)"
    )

    assert (
        classify_agent_state(
            agent_pane(command="claude", title="\u25d1 Claude Code"),
            visible_screen=screen,
            now=1000,
        ).name
        == "working"
    )


def test_claude_background_work_banner_survives_a_dense_visible_task_panel():
    working = agent_pane(command="claude", title="\u25d1 Claude Code")
    screen = "\u273b Waiting for 1 dynamic workflow to finish\n\n" + "\n".join(
        f"  task or agent row {index}" for index in range(24)
    )

    for pane in (working, replace(working, activity=900)):
        assert (
            classify_agent_state(pane, visible_screen=screen, now=1000).name
            == "working"
        )


def test_claude_uses_only_the_latest_activity_headline_for_background_work():
    working = agent_pane(command="claude", title="\u25d1 Claude Code")
    resumed = (
        "\u273b Waiting for 1 dynamic workflow to finish\n\n"
        "\u25cf Workflow returned successfully\n\n"
        "\u273d Writing integration tests"
    )
    waiting_again = (
        f"{resumed}\n\n"
        "\u273b Waiting for 2 dynamic workflows to finish\n\n"
        "  3 tasks (1 done, 2 in progress)"
    )

    assert (
        classify_agent_state(working, visible_screen=resumed, now=1000).name
        == "working"
    )
    assert (
        classify_agent_state(working, visible_screen=waiting_again, now=1000).name
        == "working"
    )


def test_claude_ignores_indented_headline_glyphs_in_nested_output():
    working = agent_pane(command="claude", title="\u25d1 Claude Code")

    assert (
        classify_agent_state(
            working,
            visible_screen=(
                "\u25cf Implementing parser\n\n"
                "  \u273b Waiting for 1 dynamic workflow to finish"
            ),
            now=1000,
        ).name
        == "working"
    )
    assert (
        classify_agent_state(
            working,
            visible_screen=(
                "\u273b Waiting for 1 dynamic workflow to finish\n\n"
                "  \u25cf fixture output"
            ),
            now=1000,
        ).name
        == "working"
    )


@pytest.mark.parametrize(
    "screen",
    [
        "The docs quote: Waiting for 1 dynamic workflow to finish",
        "\u273b Waiting for 0 dynamic workflows to finish",
        "\u273b Waiting for 1 dynamic workflow",
    ],
)
def test_claude_does_not_guess_background_work_from_non_current_prose(screen: str):
    assert (
        classify_agent_state(
            agent_pane(command="claude", title="\u25d0 Claude Code"),
            visible_screen=screen,
            now=1000,
        ).name
        == "working"
    )


def test_agent_state_is_conservative_for_stale_or_unknown_signals():
    assert (
        classify_agent_state(
            agent_pane(title="\u2838 repo", activity=900), now=1000
        ).name
        == "unknown"
    )
    assert (
        classify_agent_state(agent_pane(command="claude", title=""), now=1000).name
        == "unknown"
    )
    assert classify_agent_state(agent_pane(dead=True), now=1000).name == "unknown"
    assert classify_agent_state(agent_pane(command="bash"), now=1000).name == "other"


GROK_IDLE_SCREEN = (
    "  ╭─────────────────────────╮\n"
    "  │ ❯                      │\n"
    "  ╰──── Grok 4.7 Fast ──────╯\n"
    "  Shift+Tab:mode  │  Ctrl+.:shortcuts\n"
)
GROK_IDLE_SCREEN_WITHOUT_SHORTCUTS = (
    "  ╭─────────────────────────╮\n"
    "  │ ❯                      │\n"
    "  ╰─────────── grok-4.5 ────╯\n"
)
GROK_IDLE_SCREEN_BROWSE_MODE = (
    "  ╭───────────────────────────────────────────────────╮\n"
    "  │ ❯ Build anything                                  │\n"
    "  ╰──── Grok 4.7 Fast (xhigh) · always-approve ─────────╯\n\n"
    "  Space:prompt  │  Enter:open  │  Ctrl+e:expand thinking  │  Ctrl+.:shortcuts\n"
)
GROK_COMMAND_SCREEN = (
    "  ◆ Task started: Deploy sample service\n\n"
    "  ⠸ Deploy sample service… 37s       5m13s ⇣192k [stop]\n"
    "  Help improve Grok                 [Opt out] [Opt in]\n"
    "  Off by default. Change anytime via settings.\n"
    "  Read Terms and Privacy Policy.\n"
    "  ▾ Tasks 1\n"
    "  ⁙ Run Deploy sample service 39s\n"
    + GROK_IDLE_SCREEN
)


def test_grok_agent_state_uses_live_titles_and_captured_idle_prompts():
    working = agent_pane(
        command="grok", title="\u2839 - Waiting for response\u2026 - grok"
    )

    assert classify_agent_state(working, now=1000).name == "working"
    assert classify_agent_state(
        working, visible_screen=GROK_IDLE_SCREEN_WITHOUT_SHORTCUTS, now=1000,
    ).name == "working"
    assert (
        classify_agent_state(
            working,
            visible_screen="Waiting for background terminal",
            now=1000,
        ).name
        == "running_command"
    )
    assert (
        classify_agent_state(replace(working, activity=900), now=1000).name == "unknown"
    )
    for idle_title in ("grok", "Review Grok support - grok"):
        assert (
            classify_agent_state(
                agent_pane(command="grok", title=idle_title),
                visible_screen=GROK_IDLE_SCREEN,
                now=1000,
            ).name
            == "waiting_human"
        )
    assert (
        classify_agent_state(
            agent_pane(command="grok", title="root@host: ~/repo"), now=1000
        ).name
        == "unknown"
    )
    assert (
        classify_agent_state(agent_pane(command="grok", title=""), now=1000).name
        == "unknown"
    )


@pytest.mark.parametrize("footer", ["", "  Grok Build  1.0.62\n"])
def test_grok_idle_composer_without_shortcuts_reports_ready(footer: str):
    state = classify_agent_state(
        agent_pane(command="grok", title="Review Grok support - grok"),
        visible_screen=GROK_IDLE_SCREEN_WITHOUT_SHORTCUTS + footer,
        now=1000,
    )

    assert state.name == "waiting_human"


@pytest.mark.parametrize("screen", [
    "  Help improve Grok                 [Opt out] [Opt in]\n"
    "  Off by default. Change anytime via settings.\n"
    "  Read Terms and Privacy Policy.\n\n" + GROK_IDLE_SCREEN_BROWSE_MODE,
    GROK_IDLE_SCREEN_BROWSE_MODE.replace("  │  ", "\n  │  ") + "\n" * 40,
], ids=["consent-notice", "wrapped-footer"])
def test_grok_idle_browse_mode_composer_reports_ready(screen: str):
    state = classify_agent_state(
        agent_pane(command="grok", title="Review sample service - grok"),
        visible_screen=screen,
        now=1000,
    )

    assert state.name == "waiting_human"


@pytest.mark.parametrize("frame", ["⋅", ":", "⸬", "⁙"])
@pytest.mark.parametrize("input_screen", [
    GROK_IDLE_SCREEN, GROK_IDLE_SCREEN_WITHOUT_SHORTCUTS, GROK_IDLE_SCREEN_BROWSE_MODE,
], ids=["input-mode", "no-shortcuts", "browse-mode"])
def test_grok_running_terminal_tasks_outrank_a_settled_title(frame: str, input_screen: str):
    # Observed live: Grok settles its title and removes Ctrl+C while the Run
    # task, its elapsed counter, and the current [stop] spinner remain active.
    state = classify_agent_state(
        agent_pane(command="grok", title="Deploy sample service - grok"),
        visible_screen=GROK_COMMAND_SCREEN.replace("⁙ Run", f"{frame} Run").replace(
            GROK_IDLE_SCREEN, input_screen,
        ),
        now=1000,
    )

    assert state.name == "running_command"
    assert state.reason == "Grok has a running terminal task"


def test_grok_dense_task_panel_does_not_hide_a_running_command():
    tasks = "  ▾ Tasks 41\n  ⁙ Run Deploy sample service 39s\n" + "".join(
        f"  ● Run Completed task {index} 1s\n" for index in range(40)
    )
    state = classify_agent_state(
        agent_pane(command="grok", title="Deploy sample service - grok"),
        visible_screen=tasks + GROK_IDLE_SCREEN + "\n" * 40,
        now=1000,
    )

    assert state.name == "running_command"


def test_grok_background_agent_tasks_remain_working():
    state = classify_agent_state(
        agent_pane(command="grok", title="Review sample service - grok"),
        visible_screen="  ▾ Tasks 1\n  ⁙ Agent Review sample service 39s\n" + GROK_IDLE_SCREEN,
        now=1000,
    )

    assert state.name == "working"


def test_grok_activity_footer_keeps_a_collapsed_task_panel_working():
    state = classify_agent_state(
        agent_pane(command="grok", title="Deploy sample service - grok"),
        visible_screen=GROK_COMMAND_SCREEN.replace(
            "  ▾ Tasks 1\n  ⁙ Run Deploy sample service 39s\n", "  ▸ Tasks 1\n"
        ),
        now=1000,
    )

    assert state.name == "working"


@pytest.mark.parametrize("control", ["Ctrl+c:cancel", "Enter:queue"])
def test_grok_running_input_controls_outrank_a_settled_title(control: str):
    state = classify_agent_state(
        agent_pane(command="grok", title="Review sample service - grok"),
        visible_screen=GROK_IDLE_SCREEN.replace("Shift+Tab:mode", f"{control} │ Shift+Tab:mode"),
        now=1000,
    )

    assert state.name == "working"


def test_grok_completed_tasks_and_quoted_activity_do_not_hide_an_idle_prompt():
    state = classify_agent_state(
        agent_pane(command="grok", title="Review sample service - grok"),
        visible_screen=(
            "  ◆ Older transcript quotes the UI\n"
            "  ⠸ Deploy sample service… 37s       5m13s ⇣192k [stop]\n"
            "  Shift+Tab:mode  │  Ctrl+c:cancel  │  Ctrl+.:shortcuts\n"
            "  ◆ Finished the review\n"
            "  ▾ Tasks 1\n  ● Run Deploy sample service 40s\n"
            + GROK_IDLE_SCREEN
        ),
        now=1000,
    )

    assert state.name == "waiting_human"


@pytest.mark.parametrize("screen", [
    None, "", "Task complete",
    GROK_IDLE_SCREEN_WITHOUT_SHORTCUTS.split("\n", 1)[1],
    GROK_IDLE_SCREEN_WITHOUT_SHORTCUTS.replace("grok-4.5", "a quoted box"),
    GROK_IDLE_SCREEN_WITHOUT_SHORTCUTS + "  ◆ More transcript after a quoted prompt\n",
    GROK_IDLE_SCREEN_BROWSE_MODE.split("  ╭", 1)[1].split("\n", 1)[1],
    GROK_IDLE_SCREEN_BROWSE_MODE.replace("Grok 4.7 Fast", "a quoted box"),
    GROK_IDLE_SCREEN_BROWSE_MODE + "  ◆ More transcript after a quoted prompt\n",
])
def test_grok_requires_a_recognized_screen_before_reporting_ready(screen: str | None):
    state = classify_agent_state(
        agent_pane(command="grok", title="Review sample service - grok"),
        visible_screen=screen,
        now=1000,
    )

    assert state.name == "unknown"


def test_grok_stale_command_activity_stays_unclear_instead_of_ready():
    state = classify_agent_state(
        agent_pane(command="grok", title="Deploy sample service - grok", activity=900),
        visible_screen=GROK_COMMAND_SCREEN,
        now=1000,
    )

    assert state.name == "unknown"


@pytest.mark.parametrize(
    "title",
    [
        "GitHub Copilot",
        "Review status detection - GitHub Copilot",
        "\u2839 Working - GitHub Copilot",
    ],
)
@pytest.mark.parametrize(
    "footer",
    [
        "◎ Working · 5.1 KiB esc interrupt    Auto -> gpt-5.6-luna",
        "◎ Working ctrl+c interrupt    Gemini 4 Carbon · 936K context",
        "○ Working · 200 B ctrl+c interrupt    Gemini 4 Carbon · 936K context",
        "● Working ctrl+c interrupt    Gemini 4 Carbon · High · 936K context",
    ],
)
def test_copilot_uses_its_visible_footer_to_distinguish_work_and_input(title: str, footer: str):
    pane = agent_pane(command="copilot", title=title)

    working = classify_agent_state(
        pane,
        visible_screen=f"● Streaming the response\n\n❯ \n {footer}",
        now=1000,
    )
    idle = classify_agent_state(
        pane,
        visible_screen=(
            "\u25cf Finished the response\n\n"
            "\u276f \n"
            "← open sidebar · Interactive · Allow All · / commands · ? help · tab next tab\n"
            "Auto -> gpt-5.6-luna"
        ),
        now=1000,
    )

    assert working.name == "working"
    assert working.reason == "Copilot is running a turn"
    assert idle.name == "waiting_human"
    assert idle.reason == "Copilot is idle at its input prompt"


@pytest.mark.parametrize(
    "title",
    [
        "GitHub Copilot",
        "Review status detection - GitHub Copilot",
        "Repository - Investigate tests - GitHub Copilot",
        "repository - github copilot",
    ],
)
def test_npm_copilot_is_recognized_from_its_exact_node_title_suffix(title: str):
    state = classify_agent_state(
        agent_pane(command="node", title=title),
        visible_screen=(
            "\u276f \n"
            "\u25c9 Working \u00b7 111 B esc interrupt    Auto -> gpt-5.6-luna"
        ),
        now=1000,
    )

    assert state.name == "working"


@pytest.mark.parametrize("command", ["dsh-tui", "dst", "node", "dsh"])
@pytest.mark.parametrize(
    ("frame", "expected"),
    [("✦", "waiting_human"), ("⠂", "working"), ("⠐", "working")],
)
def test_dsh_tui_uses_its_branded_title_for_agent_type_and_turn_state(
    command: str, frame: str, expected: str,
):
    pane = agent_pane(command=command, title=f"{frame} 🐋 Review fixture")

    assert classify_agent_type(pane) == "dsh-tui"
    assert classify_agent_state(pane, now=1000).name == expected


@pytest.mark.parametrize("command", ["dsh-tui", "dst"])
def test_dsh_tui_without_a_known_title_is_an_agent_with_unclear_state(command: str):
    pane = agent_pane(command=command, title="host")

    assert classify_agent_type(pane) == "dsh-tui"
    assert classify_agent_state(pane, now=1000).name == "unknown"


def test_dsh_tui_stale_spinner_and_dead_pane_do_not_report_live_work():
    pane = agent_pane(command="node", title="⠐ 🐋 Review fixture", activity=900)
    assert classify_agent_state(pane, now=1000).name == "unknown"
    ended = replace(pane, dead=True)
    assert classify_agent_state(ended, now=1000).name == "unknown"
    assert classify_agent_type(ended) is None


@pytest.mark.parametrize(
    ("command", "title"),
    [
        ("node", "dsh-tui"),
        ("node", "✦ 🐋ish"),
        ("node", "🐋 Review fixture"),
        ("node", "⠸ 🐋 Review fixture"),
        ("node", "✦ Review 🐋 fixture"),
        ("bash", "✦ 🐋 Previous agent"),
        ("dsh", "Another profile"),
        ("dsh-tui-helper", "✦ 🐋 Review fixture"),
    ],
)
def test_dsh_tui_recognition_does_not_claim_unrelated_processes(
    command: str, title: str,
):
    pane = agent_pane(command=command, title=title)
    assert classify_agent_type(pane) is None
    assert classify_agent_state(pane, now=1000).name == "other"


def test_copilot_detects_selection_prompts_as_needing_input():
    screen = (
        "\u2502 Do you want to run this command? \u2502\n"
        "\u2502 \u276f 1. Yes                     \u2502\n"
        "\u2502 \u2191/\u2193 to navigate \u00b7 enter to select \u00b7 esc to cancel \u2502\n"
        "\u2570\u2500\u2500\u2500\u2500\u2500\u256f"
    )

    state = classify_agent_state(
        agent_pane(command="copilot", title="GitHub Copilot"),
        visible_screen=screen,
        now=1000,
    )

    assert state.name == "waiting_human"
    assert state.reason == "Copilot is waiting on a selection"


@pytest.mark.parametrize("interrupt_hint", ["esc", "ctrl+c"])
def test_copilot_requires_a_fresh_specific_footer_signal(interrupt_hint: str):
    pane = agent_pane(command="copilot", title="GitHub Copilot")
    working_footer = f"○ Working · 1.2 KiB {interrupt_hint} interrupt    Auto -> gpt-5.6-luna"

    unavailable = classify_agent_state(pane, now=1000)
    stale = classify_agent_state(
        replace(pane, activity=900), visible_screen=f"❯ \n{working_footer}", now=1000
    )
    ambiguous = classify_agent_state(
        pane,
        visible_screen="The docs say Thinking... Esc to interrupt.",
        now=1000,
    )
    old_status_above_idle_prompt = classify_agent_state(
        pane,
        visible_screen=(
            f"{working_footer}\n"
            "\u25cf That was the previous status line.\n\n"
            "\u276f \n"
            "\u2190 open sidebar \u00b7 / commands \u00b7 ? help \u00b7 tab next tab"
        ),
        now=1000,
    )

    assert unavailable.name == "unknown"
    assert unavailable.reason == "Copilot screen capture is unavailable"
    assert stale.name == "unknown"
    assert stale.reason == "Agent activity indicator is stale"
    assert ambiguous.name == "unknown"
    assert ambiguous.reason == "Copilot footer state signal is not recognized"
    assert old_status_above_idle_prompt.name == "waiting_human"


@pytest.mark.parametrize(
    "title",
    [
        "",
        "api server",
        "Not GitHub Copilot",
        "Repository-GitHub Copilot",
        "Repository - GitHub Copilot CLI",
        "Repository - GitHub Copilot!",
        "GitHub Copilot ",
    ],
)
def test_arbitrary_node_and_deceptive_copilot_titles_are_not_agents(title: str):
    state = classify_agent_state(agent_pane(command="node", title=title), now=1000)

    assert state.name == "other"


def test_copilot_recognition_requires_the_exact_foreground_command():
    for command in ("copilot-cli", "github-copilot", "my-copilot"):
        state = classify_agent_state(agent_pane(command=command), now=1000)

        assert state.name == "other"


def test_dead_copilot_pane_keeps_the_existing_exited_state():
    state = classify_agent_state(
        agent_pane(command="copilot", dead=True),
        visible_screen="Thinking... Esc to interrupt",
        now=1000,
    )

    assert state.name == "unknown"
    assert state.reason == "The active pane has exited"


CURSOR_RUNNING_SCREEN = (
    '    Grepped "sample_module" in .\n'
    " \u2818\u2823 Running  30.77k tokens\n"
    "\n"
    "  \u2192 Add a follow-up                                 ctrl+c to stop\n"
    "\n"
    "  Opus 5 1M Max Fast \u00b7 MAX \u00b7 13.5%                  Run Everything\n"
    "  ~/work \u00b7 main"
)
CURSOR_IDLE_SCREEN = (
    "    reply with only the word pong\n"
    "    pong\n"
    "\n"
    "  \u2192 Add a follow-up\n"
    "  Opus 5 1M Max Fast \u00b7 MAX \u00b7 6.5%\n"
    "  ~/work \u00b7 main"
)


def cursor_pane(**overrides: object) -> Pane:
    defaults: dict[str, object] = {
        "command": "agent",
        "title": "Example conversation",
    }
    return agent_pane(**{**defaults, **overrides})


class RecordingTmux:
    def __init__(self, screens: dict[str, str]) -> None:
        self.screens = screens
        self.captured: list[str] = []

    async def capture_visible(self, pane_id: str) -> str:
        self.captured.append(pane_id)
        return self.screens[pane_id]


def test_cursor_agent_state_comes_from_the_footer_interrupt_hint():
    # Cursor names the pane after the conversation, so the title carries no state.
    for command in ("agent", "cursor-agent"):
        pane = cursor_pane(command=command)
        assert (
            classify_agent_state(
                pane, visible_screen=CURSOR_RUNNING_SCREEN, now=1000
            ).name
            == "working"
        )
        assert (
            classify_agent_state(pane, visible_screen=CURSOR_IDLE_SCREEN, now=1000).name
            == "waiting_human"
        )

    waiting_screen = CURSOR_RUNNING_SCREEN.replace(
        'Grepped "sample_module" in .', "Waiting for background terminal"
    )
    assert (
        classify_agent_state(
            cursor_pane(), visible_screen=waiting_screen, now=1000
        ).name
        == "running_command"
    )


def test_cursor_turn_survives_a_pane_taller_than_its_transcript():
    # Cursor draws inline, so its footer sits far above the pane floor until the
    # transcript is long enough to fill the pane.
    padded = "\n".join([CURSOR_RUNNING_SCREEN, *([""] * 40)])

    assert (
        classify_agent_state(cursor_pane(), visible_screen=padded, now=1000).name
        == "working"
    )


def test_cursor_turn_survives_a_follow_up_typed_mid_turn():
    # The interrupt hint is a placeholder, so typing hides it while the turn runs.
    typed = CURSOR_RUNNING_SCREEN.replace(
        "Add a follow-up                                 ctrl+c to stop",
        "also check the retry path",
    )

    assert "ctrl+c to stop" not in typed
    assert (
        classify_agent_state(cursor_pane(), visible_screen=typed, now=1000).name
        == "working"
    )


def test_cursor_approval_prompt_outranks_the_running_spinner():
    # Cursor keeps spinning while a tool approval blocks the turn on an answer.
    pending = CURSOR_RUNNING_SCREEN.replace(
        "Add a follow-up                                 ctrl+c to stop",
        "Waiting for decision (y/n/p)...",
    )

    assert (
        classify_agent_state(cursor_pane(), visible_screen=pending, now=1000).name
        == "waiting_human"
    )


def test_cursor_agent_state_requires_a_fresh_screen_capture():
    assert classify_agent_state(cursor_pane(), now=1000).name == "unknown"
    assert (
        classify_agent_state(
            cursor_pane(activity=900), visible_screen=CURSOR_RUNNING_SCREEN, now=1000
        ).name
        == "unknown"
    )

    # A hint scrolled up into the transcript must not read as a live turn.
    scrolled_away = "\n".join(["  ctrl+c to stop", *([""] * 12), CURSOR_IDLE_SCREEN])
    assert (
        classify_agent_state(cursor_pane(), visible_screen=scrolled_away, now=1000).name
        == "waiting_human"
    )

    # Neither must a spinner that is no longer sitting above the input prompt.
    stale_spinner = "\n".join(
        [" \u2818\u2823 Running", *([""] * 4), CURSOR_IDLE_SCREEN]
    )
    assert (
        classify_agent_state(cursor_pane(), visible_screen=stale_spinner, now=1000).name
        == "waiting_human"
    )


async def test_detect_sessions_captures_the_screen_for_cursor_panes():
    cursor = cursor_pane(activity=int(time.time()))
    idle_codex = agent_pane(id="%43", title="repo")
    tmux = RecordingTmux({cursor.id: CURSOR_RUNNING_SCREEN})
    sessions = [
        Session(
            name="cursor-one", id="$1", windows=1, attached=0, created=1, panes=[cursor]
        ),
        Session(
            name="codex-one",
            id="$2",
            windows=1,
            attached=0,
            created=1,
            panes=[idle_codex],
        ),
    ]

    states = await AgentStateDetector().detect_sessions(
        cast(TmuxClient, tmux), sessions
    )

    assert states["cursor-one"].name == "working"
    assert states["codex-one"].name == "waiting_human"
    assert tmux.captured == [cursor.id]


async def test_detect_sessions_keeps_active_claude_background_work_after_activity_stales():
    claude = agent_pane(
        id="%44",
        command="claude",
        title="\u25d1 Claude Code",
        activity=int(time.time()) - 120,
    )
    tmux = RecordingTmux(
        {
            claude.id: (
                "\u25cf Phase 2 agents started\n\n"
                "\u273b Waiting for 1 dynamic workflow to finish\n\n"
                "  5 tasks (0 done, 1 in progress, 4 open)"
            )
        }
    )
    sessions = [
        Session(
            name="claude-working",
            id="$3",
            windows=1,
            attached=0,
            created=1,
            panes=[claude],
        )
    ]

    states = await AgentStateDetector().detect_sessions(
        cast(TmuxClient, tmux), sessions
    )

    assert states["claude-working"].name == "working"
    assert tmux.captured == [claude.id]


async def test_detect_sessions_captures_ambiguous_claude_titles():
    claude = agent_pane(
        id="%48",
        command="claude",
        title="\u2733 Active task",
        activity=int(time.time()),
    )
    tmux = RecordingTmux({claude.id: CLAUDE_RUNNING_SCREEN})
    sessions = [
        Session(
            name="claude-ambiguous",
            id="$6",
            windows=1,
            attached=0,
            created=1,
            panes=[claude],
        )
    ]

    states = await AgentStateDetector().detect_sessions(
        cast(TmuxClient, tmux), sessions
    )

    assert states["claude-ambiguous"].name == "working"
    assert tmux.captured == [claude.id]


async def test_detect_sessions_captures_plain_title_claude_panes():
    claude = agent_pane(
        id="%49",
        command="claude",
        title="my-greencloud-la",
        activity=int(time.time()),
    )
    tmux = RecordingTmux({claude.id: CLAUDE_IDLE_SCREEN})
    sessions = [
        Session(
            name="claude-attached",
            id="$7",
            windows=1,
            attached=0,
            created=1,
            panes=[claude],
        )
    ]

    states = await AgentStateDetector().detect_sessions(
        cast(TmuxClient, tmux), sessions
    )

    assert states["claude-attached"].name == "waiting_human"
    assert tmux.captured == [claude.id]


async def test_detect_sessions_captures_grok_panes_even_after_their_titles_settle():
    working = agent_pane(
        id="%45",
        command="grok",
        title="\u2839 - Waiting for response\u2026 - grok",
        activity=int(time.time()),
    )
    idle = agent_pane(id="%46", command="grok", title="Grok task - grok")
    command = agent_pane(
        id="%50", command="grok", title="Deploy sample service - grok",
        activity=int(time.time()),
    )
    tmux = RecordingTmux({
        working.id: "Waiting for background terminal",
        idle.id: GROK_IDLE_SCREEN,
        command.id: GROK_COMMAND_SCREEN,
    })
    sessions = [
        Session(
            name="grok-working",
            id="$3",
            windows=1,
            attached=0,
            created=1,
            panes=[working],
        ),
        Session(
            name="grok-idle",
            id="$4",
            windows=1,
            attached=0,
            created=1,
            panes=[idle],
        ),
        Session(
            name="grok-command",
            id="$8",
            windows=1,
            attached=0,
            created=1,
            panes=[command],
        ),
    ]

    states = await AgentStateDetector().detect_sessions(
        cast(TmuxClient, tmux), sessions
    )

    assert states["grok-working"].name == "running_command"
    assert states["grok-idle"].name == "waiting_human"
    assert states["grok-command"].name == "running_command"
    assert tmux.captured == [working.id, idle.id, command.id]


async def test_detect_sessions_grok_capture_failure_does_not_report_ready():
    class UnavailableTmux:
        async def capture_visible(self, pane_id: str) -> str:
            raise TmuxError("capture unavailable")

    sessions = [Session(
        name="grok-command", id="$8", windows=1, attached=0, created=1,
        panes=[agent_pane(command="grok", title="Deploy sample service - grok")],
    )]

    states = await AgentStateDetector().detect_sessions(cast(TmuxClient, UnavailableTmux()), sessions)

    assert states["grok-command"].name == "unknown"


@pytest.mark.parametrize("command", ["copilot", "node"])
@pytest.mark.parametrize("interrupt_hint", ["esc", "ctrl+c"])
async def test_detect_sessions_captures_copilot_footers(
    command: str, interrupt_hint: str,
):
    copilot = agent_pane(
        id="%47",
        command=command,
        title="Review status detection - GitHub Copilot",
        activity=int(time.time()),
    )
    tmux = RecordingTmux(
        {
            copilot.id: (
                f"❯ \n◎ Working · 697 B {interrupt_hint} interrupt    Gemini 4 Carbon · 936K context"
            )
        }
    )
    sessions = [
        Session(
            name="copilot-work",
            id="$5",
            windows=1,
            attached=0,
            created=1,
            panes=[copilot],
        )
    ]

    states = await AgentStateDetector().detect_sessions(
        cast(TmuxClient, tmux), sessions
    )

    assert states["copilot-work"].name == "working"
    assert states["copilot-work"].reason == "Copilot is running a turn"
    assert tmux.captured == [copilot.id]


class LegacyDispatchTmux(TmuxClient):
    """A tmux whose `send-keys` predates `-K`, as on tmux 3.2 and earlier."""

    def __init__(self, *, pane: str = "%12", result: str | None = None) -> None:
        super().__init__(binary="unused-tmux", socket_name="isolated-test")
        self.calls: list[list[str]] = []
        self.pane = pane
        self.result = result
        self.buffers: list[str] = []

    async def run(self, args: Sequence[str]) -> str:
        self.calls.append(list(args))
        if args[0] == "list-commands":
            return (
                "send-keys (send) [-FHlMRX] [-N repeat-count] "
                "[-t target-pane] key ...\n"
            )
        if args[0] == "list-clients":
            return f"4321\t/dev/pts/7\t$7\t{self.pane}\n"
        if args[0] == "list-buffers":
            return "".join(f"{name}\n" for name in self.buffers)
        if list(args[:2]) == ["show-options", "-gv"]:
            return self.result if self.result is not None else f"ok:4321:$7:{self.pane}:copy-mode\n"
        return ""


async def test_capability_probe_reads_the_send_keys_flag_list():
    modern = RecordingRunTmux("")
    assert await modern.supports_client_key_dispatch() is True

    legacy = LegacyDispatchTmux()
    assert await legacy.supports_client_key_dispatch() is False
    # The answer is cached, so the probe runs once per client object.
    assert await legacy.supports_client_key_dispatch() is False
    assert [call for call in legacy.calls if call[0] == "list-commands"] == [
        ["list-commands", "send-keys"]
    ]


async def test_capability_probe_keeps_the_key_table_when_flags_are_unreadable():
    class Unreadable(LegacyDispatchTmux):
        async def run(self, args: Sequence[str]) -> str:
            if args[0] == "list-commands":
                self.calls.append(list(args))
                return "unexpected output"
            return await super().run(args)

    assert await Unreadable().supports_client_key_dispatch() is True

    class Failing(LegacyDispatchTmux):
        async def run(self, args: Sequence[str]) -> str:
            if args[0] == "list-commands":
                raise TmuxError("unknown command")
            return await super().run(args)

    assert await Failing().supports_client_key_dispatch() is True


async def test_legacy_tmux_pins_the_guarded_command_to_the_client_pane(monkeypatch):
    monkeypatch.setattr("tmux_console.tmux.secrets.token_hex", lambda _: "abc123")
    tmux = LegacyDispatchTmux()

    assert await tmux.navigate_history(4321, "$7", "page-up") is True

    dispatch = next(call for call in tmux.calls if call[0] == "if-shell")
    assert dispatch[:4] == ["if-shell", "-F", "-t", "%12"]
    # The pane, its session and the requested mode are all re-checked by tmux
    # at execution time rather than trusted from the earlier lookup.
    assert "#{==:#{pane_id},%12}" in dispatch[4]
    assert "#{==:#{session_id},$7}" in dispatch[4]
    assert "#{==:#{pane_mode},copy-mode}" in dispatch[4]
    assert dispatch[5].startswith("copy-mode -e -u ; ")
    assert "'ok:4321:$7:#{pane_id}:#{pane_mode}'" in dispatch[5]
    assert dispatch[6].startswith("set-option -gF @muxdeck-history-abc123 'rejected:")
    # No key table is installed, so no user key or binding needs cleaning up.
    assert not [call for call in tmux.calls if call[0] in {"bind-key", "unbind-key"}]
    assert not [call for call in tmux.calls if call[0] == "send-keys"]
    assert ["set-option", "-gu", "@muxdeck-history-abc123"] in tmux.calls


async def test_legacy_tmux_rejects_a_guarded_command_that_did_not_run(monkeypatch):
    monkeypatch.setattr("tmux_console.tmux.secrets.token_hex", lambda _: "abc123")
    tmux = LegacyDispatchTmux(result="rejected:4321:$7:%12\n")

    with pytest.raises(TmuxError, match="rejected the terminal history action"):
        await tmux.navigate_history(4321, "$7", "page-up")

    assert ["set-option", "-gu", "@muxdeck-history-abc123"] in tmux.calls


async def test_private_buffer_cleanup_never_deletes_a_longer_buffer_name():
    # tmux resolves `delete-buffer -b` as a prefix, so an exact match must be
    # confirmed before deleting or a still-needed capture would be discarded.
    tmux = LegacyDispatchTmux()
    tmux.buffers = ["muxdeck-scroll-abc123-before"]

    await tmux._delete_buffer_exact("muxdeck-scroll-abc123")
    assert not [call for call in tmux.calls if call[0] == "delete-buffer"]

    tmux.buffers.append("muxdeck-scroll-abc123")
    await tmux._delete_buffer_exact("muxdeck-scroll-abc123")
    assert ["delete-buffer", "-b", "muxdeck-scroll-abc123"] in tmux.calls
