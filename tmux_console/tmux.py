from __future__ import annotations

import asyncio
import contextlib
import hashlib
import logging
import os
import pwd
import re
import secrets
import shlex
import stat
import unicodedata
from collections.abc import AsyncIterator, Sequence
from dataclasses import asdict, dataclass, field, replace
from pathlib import Path
from typing import NamedTuple, TypedDict
from weakref import WeakValueDictionary

from .keep_place import RESTORABLE_AGENTS, PlaceKeeper, line_keys

# tmux versions may return this separator as either the control byte or the
# literal text ``\037`` in format output.
FORMAT_FIELD_SEPARATOR = "\x1f"
OUTPUT_FIELD_SEPARATOR = r"\037"
PANE_FORMAT_FIELDS = (
    "pid",
    "start_time",
    "session_name",
    "session_id",
    "session_windows",
    "session_attached",
    "session_created",
    "window_index",
    "window_name",
    "window_active",
    "window_activity",
    "pane_index",
    "pane_id",
    "pane_active",
    "pane_current_command",
    "pane_current_path",
    "pane_title",
    "pane_width",
    "pane_height",
    "history_size",
    "history_limit",
    "alternate_on",
    "pane_dead",
    "pane_pid",
    "pane_dead_status",
    "@muxdeck_exit_status",
    "@muxdeck_end_when_finished",
)
PANE_FORMAT = FORMAT_FIELD_SEPARATOR.join(f"#{{{name}}}" for name in PANE_FORMAT_FIELDS)
CREATED_SESSION_FORMAT = "\t".join(
    f"#{{{field}}}" for field in (
        "session_name", "session_id", "pane_id", "pane_pid",
        "session_created", "start_time", "pid",
    )
)
TMUX_LAUNCH_MODES = frozenset({"default", "shell", "command"})
MAX_LAUNCH_ARGUMENTS = 128
MAX_LAUNCH_BYTES = 65_536
MAX_ENVIRONMENT_ENTRIES = 64
MAX_PANE_CAPTURE_LINES = 2000
MAX_PANE_CAPTURE_BYTES = 1_048_576
MAX_PANE_INPUT_BYTES = 65_536
MAX_PANE_INPUT_KEYS = 32
TMUX_INPUT_KEYS = frozenset({
    "Enter", "Tab", "Escape", "BSpace", "Up", "Down", "Left", "Right",
    "Home", "End", "PageUp", "PageDown", "C-c", "C-d", "C-u", "C-l",
})
PANE_IDENTITY_MISMATCH = "MUXDECK_PANE_IDENTITY_CHANGED"
PANE_INPUT_UNAVAILABLE = "MUXDECK_PANE_INPUT_UNAVAILABLE"
PANE_INPUT_PARTIAL = "MUXDECK_PANE_INPUT_PARTIAL"
CLIENT_IDENTITY_FORMAT = "#{client_pid}\t#{client_name}\t#{session_id}"
# Adds the client's current pane so a tmux without `send-keys -K` can still
# resolve a dispatch target. `list-clients` expands each row in its own
# client's context, so session and window follow that client.
CLIENT_DISPATCH_FORMAT = (
    "#{client_pid}\t#{client_name}\t#{session_id}\t#{pane_id}"
)
# tmux prints each command's accepted flags, so the dispatch strategy can be
# chosen from the running binary instead of parsing a version string such as
# "3.2a", "next-3.4" or "master".
COMMAND_FLAG_PATTERN = re.compile(r"\[-([A-Za-z]+)\]")
MAX_SESSION_NAME_LENGTH = 256
AUTOMATIC_SESSION_NAME_COMPONENT_LENGTH = 32
AUTOMATIC_SESSION_NAME_ATTEMPTS = 5
TMUX_SESSION_ID_PATTERN = re.compile(r"^\$\d+$")
TMUX_PANE_ID_PATTERN = re.compile(r"^%\d+$")
TERMINATE_IDENTITY_MISMATCH = "MUXDECK_SESSION_IDENTITY_CHANGED"
TERMINAL_HISTORY_ACTIONS = frozenset(
    {"page-up", "page-down", "line-up", "line-down", "settle", "exit"}
)
COPY_MODE_OR_LIVE = "#{||:#{==:#{pane_mode},},#{==:#{pane_mode},copy-mode}}"
CANCEL_COPY_MODE = 'if-shell -F "#{==:#{pane_mode},copy-mode}" "send-keys -X cancel"'
# At the latest output, history looks just like the live view but freezes it and
# still takes the keyboard. Leave it there, unless text is being selected.
LEAVE_HISTORY_AT_BOTTOM = (
    'if-shell -F "#{&&:#{&&:#{==:#{pane_mode},copy-mode},'
    '#{==:#{scroll_position},0}},#{!=:#{selection_present},1}}" "send-keys -X cancel"'
)
# Letters typed while a pane is scrolled back can open a tmux prompt, such as
# "(goto line)". An open prompt takes every key its client receives, including
# the private key that carries Muxdeck's own actions. Ctrl+C closes each kind of
# prompt with emacs or vi status keys; Escape does not close a vi one.
PROMPT_CLOSE_KEY = "C-c"
# Only a scrolled-back window needs it. A tmux prefix is handled before any key
# table, so leave prompts alone if Ctrl+C is the prefix.
MAY_HAVE_HISTORY_PROMPT = (
    "#{?#{m:*C-c*,#{prefix} #{prefix2}},,"
    "#{P:#{?#{==:#{pane_mode},copy-mode},1,}}}"
)
STAGED_INPUT_TERMINATORS = {"none": b"", "enter": b"\r", "tab": b"\t"}
# tmux leaves out the paste markers for a pane in copy mode and cannot tell
# whether its program wants them. These agents always do at their prompt.
MARKED_PASTE_AGENTS = RESTORABLE_AGENTS | {"agy", "omp", "pi"}
APPLICATION_SCROLL_DIRECTIONS = frozenset({"up", "down"})
APPLICATION_SCROLL_PROFILES = frozenset({"wheel", "alt-wheel", "claude", "codex"})
SGR_MOUSE_REPORTING = "#{&&:#{mouse_any_flag},#{mouse_sgr_flag}}"
CLAUDE_SCROLL_SETTLE_SECONDS = 0.22
GROK_SCROLL_SETTLE_SECONDS = 0.08
# Recent Codex releases resample tmux's mouse option every two seconds.
CODEX_MOUSE_WAIT_SECONDS = 2.6
CODEX_MOUSE_IDLE_SECONDS = 3.5
CODEX_MOUSE_OPTION = "@muxdeck-codex-mouse"
HISTORY_USER_KEY_PATTERN = re.compile(r"\bUser(\d{1,3})\b")
HISTORY_USER_OPTION_PATTERN = re.compile(r"^user-keys\[(\d{1,3})\]")
CLIENT_ATTACH_RETRY_ATTEMPTS = 20
CLIENT_ATTACH_RETRY_DELAY = 0.01
NEW_SESSION_USAGE_MARKER = "usage: new-session"
TMUX_CONNECTION_ERROR_MARKERS = (
    "no server running",
    "failed to connect",
    "error connecting",
)

LOGGER = logging.getLogger("muxdeck")


class _DispatchedPane(NamedTuple):
    pane_id: str
    in_history: bool


class _ClientView(NamedTuple):
    pane_id: str
    in_history: bool
    alternate_on: bool
    width: int
    height: int
    pane_pid: int
    screen: str


class SubmittedInput(NamedTuple):
    """Where a submission left the view that the user was reading."""

    in_history: bool
    # Brings a full-screen agent back, which jumps to its latest output.
    keeper: PlaceKeeper | None = None


class _PaneIdentity(TypedDict):
    session_id: str
    session_created: int
    server_started: int
    server_pid: int
    pane_id: str
    pane_pid: int


def _application_scroll_signature(screen: str) -> tuple[str, ...]:
    lines = screen.splitlines()
    # Ignore the header and composer/status area. Narrow/short panes have
    # less chrome, so retain their body instead of discarding all visible rows.
    end = len(lines) - 8 if len(lines) > 10 else max(2, len(lines) - 1)
    return tuple(lines[1:end] or lines)


class TmuxError(RuntimeError):
    def __init__(self, message: str, returncode: int | None = None):
        super().__init__(message)
        self.returncode = returncode


class TmuxSessionNotFoundError(TmuxError):
    pass


class TmuxRenameUnverifiedError(TmuxError):
    def __init__(self, requested_name: str, verification_error: TmuxError):
        super().__init__("tmux rename succeeded but its result could not be verified")
        self.requested_name = requested_name
        self.verification_error = verification_error


class TmuxSessionIdentityChangedError(TmuxError):
    pass


class TmuxPaneInputUnavailableError(TmuxError):
    pass


class TmuxInputDeliveryUncertainError(TmuxError):
    delivery = "uncertain"
    retryable = False


@dataclass(frozen=True)
class CreatedSession:
    name: str
    id: str
    directory: str | None = field(default=None, compare=False)
    source: Session | None = field(default=None, compare=False, repr=False)
    pane_id: str | None = field(default=None, compare=False)
    pane_pid: int = field(default=0, compare=False)
    session_created: int = field(default=0, compare=False)
    server_started: int = field(default=0, compare=False)
    server_pid: int = field(default=0, compare=False)
    launch_mode: str = field(default="default", compare=False)

    @property
    def identity(self) -> str:
        return f"{self.id}:{self.session_created}:{self.server_started}:{self.server_pid}"


def validate_tmux_session_name(value: str) -> str:
    if not value.strip():
        raise ValueError("session name is required")
    if len(value) > MAX_SESSION_NAME_LENGTH:
        raise ValueError(
            f"session name must be {MAX_SESSION_NAME_LENGTH} characters or fewer"
        )
    if any(unicodedata.category(character) == "Cc" for character in value):
        raise ValueError("session name cannot contain control characters")
    if "\u2028" in value or "\u2029" in value:
        raise ValueError("session name cannot contain Unicode line separators")
    if "\\" in value:
        # tmux doubles backslashes in format output, breaking exact inventory names.
        raise ValueError("session name cannot contain '\\'")
    if ":" in value or "." in value:
        raise ValueError("session name cannot contain ':' or '.'")
    if any(0xD800 <= ord(character) <= 0xDFFF for character in value):
        raise ValueError("session name contains invalid Unicode")
    return value


def validate_tmux_new_session_name(value: str) -> str:
    value = validate_tmux_session_name(value)
    if value.endswith(";"):
        # tmux parses a final semicolon as a command separator even with exec argv.
        raise ValueError("session name cannot end with ';'")
    return value


def _automatic_session_name(directory: str) -> str:
    path = Path(directory).resolve()
    parts = [part for part in path.parts if part != path.anchor]
    components = []
    for part in reversed(parts[-2:] or ["root"]):
        component = re.sub(r"\W+", "-", unicodedata.normalize("NFC", part)).strip("-")
        component = component[:AUTOMATIC_SESSION_NAME_COMPONENT_LENGTH].rstrip("-")
        components.append(component or "directory")
    return "--".join([*components, secrets.token_hex(4)])


def validate_tmux_start_directory(value: str) -> str:
    if not value:
        raise ValueError("working directory is required")
    if any(unicodedata.category(character) == "Cc" for character in value):
        raise ValueError("working directory cannot contain control characters")
    if "\u2028" in value or "\u2029" in value:
        raise ValueError("working directory cannot contain Unicode line separators")
    if any(0xD800 <= ord(character) <= 0xDFFF for character in value):
        raise ValueError("working directory contains invalid Unicode")

    directory = Path(value)
    if not directory.is_absolute():
        raise ValueError("working directory must be an absolute path")
    try:
        directory_mode = directory.stat().st_mode
    except FileNotFoundError as error:
        raise ValueError("working directory does not exist") from error
    except OSError as error:
        raise ValueError("working directory is not accessible") from error
    if not stat.S_ISDIR(directory_mode):
        raise ValueError("working directory is not a directory")
    return value


def validate_tmux_session_id(value: str) -> str:
    if not TMUX_SESSION_ID_PATTERN.fullmatch(value):
        raise ValueError("invalid tmux session id")
    return value


def _session_identity_condition(
    session_id: str, session_created: int, server_started: int, server_pid: int,
) -> str:
    validate_tmux_session_id(session_id)
    for name, value in (
        ("session_created", session_created),
        ("server_started", server_started),
        ("server_pid", server_pid),
    ):
        if type(value) is not int or value <= 0:
            raise ValueError(f"{name} must be a positive integer")
    return (
        f"#{{&&:#{{==:#{{session_created}},{session_created}}},"
        f"#{{&&:#{{==:#{{start_time}},{server_started}}},"
        f"#{{==:#{{pid}},{server_pid}}}}}}}"
    )


def validate_tmux_pane_id(value: str) -> str:
    if not TMUX_PANE_ID_PATTERN.fullmatch(value):
        raise ValueError("invalid tmux pane id")
    return value


def _escape_tmux_format(value: str) -> str:
    # tmux expands formats and shell substitutions in command arguments.
    return value.replace("#", "##")


def _utf8_bytes(value: str, field: str) -> int:
    try:
        return len(value.encode("utf-8"))
    except UnicodeEncodeError as error:
        raise ValueError(f"{field} must contain valid Unicode") from error


def validate_tmux_launch_options(
    launch_mode: str = "default", command: list[str] | None = None,
    environment: dict[str, str] | None = None, remain_on_exit: bool | None = None,
) -> tuple[str, list[str] | None, dict[str, str], bool | None]:
    if not isinstance(launch_mode, str) or launch_mode not in TMUX_LAUNCH_MODES:
        raise ValueError("launch mode must be default, shell, or command")
    if remain_on_exit is not None and not isinstance(remain_on_exit, bool):
        raise ValueError("remainOnExit must be a boolean")
    if launch_mode == "default" and remain_on_exit is not None:
        raise ValueError("remainOnExit requires shell or command launch mode")
    if launch_mode == "command":
        if not isinstance(command, list) or not 1 <= len(command) <= MAX_LAUNCH_ARGUMENTS:
            raise ValueError(f"command must contain 1-{MAX_LAUNCH_ARGUMENTS} arguments")
        total = 0
        for argument in command:
            if not isinstance(argument, str) or "\0" in argument:
                raise ValueError("command arguments must be strings without NUL")
            total += _utf8_bytes(argument, "command") + 1
        if not command[0].strip():
            raise ValueError("command executable cannot be blank")
        if total > MAX_LAUNCH_BYTES:
            raise ValueError(f"command must be {MAX_LAUNCH_BYTES} bytes or fewer")
        command = list(command)
    elif command is not None:
        raise ValueError("command is only allowed in command launch mode")
    if environment is None:
        environment = {}
    if not isinstance(environment, dict) or len(environment) > MAX_ENVIRONMENT_ENTRIES:
        raise ValueError(f"environment must have at most {MAX_ENVIRONMENT_ENTRIES} entries")
    total = 0
    for name, value in environment.items():
        if not isinstance(name, str) or not re.fullmatch(r"[A-Za-z_][A-Za-z0-9_]*", name):
            raise ValueError("environment names must be valid variable names")
        if name in {"TMUX", "TMUX_PANE"}:
            raise ValueError(f"environment cannot override {name}")
        if not isinstance(value, str) or "\0" in value:
            raise ValueError("environment values must be strings without NUL")
        total += _utf8_bytes(name, "environment") + _utf8_bytes(value, "environment") + 2
    if total > MAX_LAUNCH_BYTES:
        raise ValueError(f"environment must be {MAX_LAUNCH_BYTES} bytes or fewer")
    return launch_mode, command, dict(environment), (
        True if launch_mode == "command" and remain_on_exit is None else remain_on_exit
    )


def validate_tmux_input_options(
    text: str | None = None, keys: list[str] | None = None, submit: bool = False,
    allow_multiline: bool = False,
) -> tuple[str | None, list[str] | None, bool]:
    if not isinstance(submit, bool):
        raise TypeError("submit must be a boolean")
    if not isinstance(allow_multiline, bool):
        raise TypeError("allowMultiline must be a boolean")
    if (text is None) == (keys is None):
        raise ValueError("provide exactly one of text or keys")
    if text is not None:
        if not isinstance(text, str) or not text:
            raise ValueError("text must be a nonempty string")
        if _utf8_bytes(text, "text") > MAX_PANE_INPUT_BYTES:
            raise ValueError(f"text must be {MAX_PANE_INPUT_BYTES} bytes or fewer")
        if any(unicodedata.category(c) == "Cc" and c not in "\r\n\t" for c in text):
            raise ValueError("text cannot contain terminal control characters")
        if not allow_multiline and ("\r" in text or "\n" in text):
            raise ValueError(
                "multiline text requires allowMultiline: true; a receiver without bracketed paste may execute each line"
            )
    else:
        if not isinstance(keys, list) or not 1 <= len(keys) <= MAX_PANE_INPUT_KEYS:
            raise ValueError(f"keys must contain 1-{MAX_PANE_INPUT_KEYS} entries")
        if any(not isinstance(key, str) or key not in TMUX_INPUT_KEYS for key in keys):
            raise ValueError("unsupported terminal key")
        if submit:
            raise ValueError("submit is only allowed with text")
        keys = list(keys)
    return text, keys, submit


@dataclass(frozen=True)
class Pane:
    id: str
    index: int
    window_index: int
    window_name: str
    window_active: bool
    active: bool
    command: str
    path: str
    title: str
    width: int
    height: int
    history_size: int
    history_limit: int
    alternate_on: bool
    dead: bool
    activity: int
    process_pid: int = 0
    exit_status: int | None = None

    def to_dict(self) -> dict:
        record = asdict(self)
        record["processPid"] = record.pop("process_pid")
        record["panePid"] = record["processPid"]
        record["exitStatus"] = record.pop("exit_status")
        return record


@dataclass
class Session:
    name: str
    id: str
    windows: int
    attached: int
    created: int
    server_started: int = 0
    server_pid: int = 0
    activity: int = 0
    panes: list[Pane] = field(default_factory=list)
    end_when_finished: str = ""

    @property
    def identity(self) -> str:
        return f"{self.id}:{self.created}:{self.server_started}:{self.server_pid}"

    @property
    def active_pane(self) -> Pane | None:
        for pane in self.panes:
            if pane.window_active and pane.active:
                return pane
        for pane in self.panes:
            if pane.active:
                return pane
        return self.panes[0] if self.panes else None

    def to_dict(self) -> dict:
        return {
            "name": self.name,
            "id": self.id,
            "windows": self.windows,
            "attached": self.attached,
            "created": self.created,
            "serverStarted": self.server_started,
            "serverPid": self.server_pid,
            "identity": self.identity,
            "endWhenFinished": bool(self.end_when_finished),
            "activity": self.activity,
            "activePaneId": self.active_pane.id if self.active_pane else None,
            "panes": [pane.to_dict() for pane in self.panes],
        }


@dataclass(frozen=True)
class HistoryCapture:
    pane: Pane
    lines: list[str]


def _as_int(value: str, default: int = 0) -> int:
    try:
        return int(value)
    except (TypeError, ValueError):
        return default


def parse_sessions(output: str) -> list[Session]:
    sessions: dict[str, Session] = {}

    for raw_line in output.splitlines():
        if not raw_line:
            continue
        values = raw_line.split(OUTPUT_FIELD_SEPARATOR)
        if len(values) != len(PANE_FORMAT_FIELDS):
            values = raw_line.split(FORMAT_FIELD_SEPARATOR)
        if len(values) != len(PANE_FORMAT_FIELDS):
            continue
        row = dict(zip(PANE_FORMAT_FIELDS, values, strict=True))
        name = row["session_name"]
        session = sessions.get(name)
        if session is None:
            session = Session(
                name=name,
                id=row["session_id"],
                windows=_as_int(row["session_windows"]),
                attached=_as_int(row["session_attached"]),
                created=_as_int(row["session_created"]),
                server_started=_as_int(row["start_time"]),
                server_pid=_as_int(row["pid"]),
            )
            sessions[name] = session
            finish_option = row["@muxdeck_end_when_finished"]
            for mode in ("waiting", "working"):
                if finish_option == f"{session.identity}:{mode}":
                    session.end_when_finished = mode
                    break

        pane = Pane(
            id=row["pane_id"],
            index=_as_int(row["pane_index"]),
            window_index=_as_int(row["window_index"]),
            window_name=row["window_name"],
            window_active=row["window_active"] == "1",
            active=row["pane_active"] == "1",
            command=row["pane_current_command"],
            path=row["pane_current_path"],
            title=row["pane_title"],
            width=_as_int(row["pane_width"]),
            height=_as_int(row["pane_height"]),
            history_size=_as_int(row["history_size"]),
            history_limit=_as_int(row["history_limit"]),
            alternate_on=row["alternate_on"] == "1",
            dead=row["pane_dead"] == "1",
            activity=_as_int(row["window_activity"]),
            process_pid=_as_int(row["pane_pid"]),
            exit_status=_pane_exit_status(row),
        )
        session.panes.append(pane)
        session.activity = max(session.activity, pane.activity)

    return sorted(
        sessions.values(), key=lambda item: (-item.activity, item.name.lower())
    )


def _pane_exit_status(row: dict[str, str]) -> int | None:
    if row["pane_dead"] != "1":
        return None
    if row["pane_dead_status"].isdigit():
        return int(row["pane_dead_status"])
    # Some tmux versions observe PTY EOF without retaining waitpid status for
    # very short commands. The launch wrapper records its result before exit.
    # Bind the fallback to pane_pid so respawn cannot reuse an old result.
    recorded = row["@muxdeck_exit_status"].split(":")
    if len(recorded) == 2 and recorded[0] == row["pane_pid"] and recorded[1].isdigit():
        return int(recorded[1])
    return None


class TmuxClient:
    def __init__(
        self,
        binary: str | None = None,
        timeout: float = 5.0,
        socket_name: str | None = None,
    ):
        self.binary: str = binary or os.environ.get("TMUX_BIN") or "tmux"
        self.timeout = timeout
        self.socket_name = (
            socket_name
            if socket_name is not None
            else os.environ.get("MUXDECK_TMUX_SOCKET")
        )
        self._history_dispatch_lock = asyncio.Lock()
        self._legacy_codex_scroll: tuple[str, str] | None = None
        self._client_key_dispatch: bool | None = None
        self._capability_probe_lock = asyncio.Lock()
        self._session_creation_lock = asyncio.Lock()
        self._pane_input_locks: WeakValueDictionary[tuple[str, str, int], asyncio.Lock] = WeakValueDictionary()
        self._new_session_environment_supported: bool | None = None

    @property
    def command_prefix(self) -> list[str]:
        if self.socket_name:
            return [self.binary, "-L", self.socket_name]
        return [self.binary]

    async def run(self, args: Sequence[str]) -> str:
        return await self._run_command([*self.command_prefix, *args])

    async def _run_binary(self, args: Sequence[str]) -> str:
        return await self._run_command([self.binary, *args])

    async def _run_command(
        self, command: Sequence[str], *, input_data: bytes | None = None,
    ) -> str:
        loop = asyncio.get_running_loop()
        try:
            async with asyncio.timeout(self.timeout):
                transport, protocol = await loop.subprocess_exec(
                    lambda: asyncio.subprocess.SubprocessStreamProtocol(64 * 1024, loop),
                    *command,
                    stdin=asyncio.subprocess.PIPE if input_data is not None else None,
                    stdout=asyncio.subprocess.PIPE,
                    stderr=asyncio.subprocess.PIPE,
                )
                try:
                    process = asyncio.subprocess.Process(transport, protocol, loop)
                    stdout, stderr = await process.communicate(input_data)
                finally:
                    # A cancelled communicate() can leave pipes open or paused.
                    # Close them and the short-lived client. Waiting on the
                    # process again can depend on pipe EOF even after it exits.
                    transport.close()
        except TimeoutError as error:
            raise TmuxError("tmux command timed out") from error
        except OSError as error:
            raise TmuxError(f"Unable to run tmux: {error}") from error

        if process.returncode != 0:
            message = stderr.decode("utf-8", "replace").strip() or "tmux command failed"
            raise TmuxError(message, process.returncode)
        return stdout.decode("utf-8", "replace")

    @contextlib.asynccontextmanager
    async def _command_lock(self, lock: asyncio.Lock) -> AsyncIterator[None]:
        try:
            async with asyncio.timeout(self.timeout):
                await lock.acquire()
        except TimeoutError as error:
            raise TmuxError("timed out waiting for another tmux operation") from error
        try:
            yield
        finally:
            lock.release()

    async def list_sessions(self) -> list[Session]:
        try:
            output = await self.run(["list-panes", "-a", "-F", PANE_FORMAT])
        except TmuxError as error:
            message = str(error).lower()
            if any(
                marker in message
                for marker in (
                    "no server running",
                    "failed to connect",
                    "error connecting",
                )
            ):
                return []
            raise
        return parse_sessions(output)

    async def create_session(
        self,
        requested_name: str | None = None,
        theme: str | None = None,
        *,
        start_directory: str | None = None,
        launch_mode: str = "default",
        command: list[str] | None = None,
        environment: dict[str, str] | None = None,
        remain_on_exit: bool | None = None,
    ) -> CreatedSession:
        launch_mode, command, environment, remain_on_exit = validate_tmux_launch_options(
            launch_mode, command, environment, remain_on_exit,
        )
        directory = (
            validate_tmux_start_directory(start_directory)
            if start_directory is not None
            else None
        )
        async with self._command_lock(self._session_creation_lock):
            attempts = 0
            while True:
                attempts += 1
                try:
                    return await self._create_session(
                        requested_name,
                        theme=theme,
                        start_directory=directory,
                        launch_mode=launch_mode,
                        command=command,
                        environment=environment,
                        remain_on_exit=remain_on_exit,
                    )
                except TmuxError as error:
                    # tmux checks uniqueness atomically, including external creators.
                    if (
                        requested_name is not None
                        or attempts >= AUTOMATIC_SESSION_NAME_ATTEMPTS
                        or not str(error).lower().startswith("duplicate session:")
                    ):
                        raise

    async def utility_session(
        self, workspace_key: str, source_name: str, source_id: str, *, create: bool
    ) -> Session | None:
        if not re.fullmatch(r"(?:workspace:[A-Za-z0-9_-]{1,80}|temporary:[a-f0-9-]{36}|session:\$[0-9]+:[0-9]+:[0-9]+:[0-9]+)", workspace_key):
            raise ValueError("invalid utility terminal workspace key")
        marker = hashlib.sha256(workspace_key.encode()).hexdigest()
        async with self._command_lock(self._session_creation_lock):
            sessions = await self.list_sessions()
            source = next((session for session in sessions if session.name == source_name), None)
            if workspace_key.startswith("session:"):
                if source is None:
                    raise TmuxSessionNotFoundError("source session is no longer available")
                identity = f"session:{source.id}:{source.created}:{source.server_started}:{source.server_pid}"
                if source.id != source_id or identity != workspace_key:
                    raise TmuxSessionIdentityChangedError("source session identity changed")
            if sessions:
                output = await self.run([
                    "list-sessions", "-F", "#{session_id}\t#{@muxdeck-utility-workspace}",
                ])
                ids = {
                    row.split("\t", 1)[0]
                    for row in output.splitlines()
                    if row.endswith(f"\t{marker}")
                }
                existing = next((session for session in sessions if session.id in ids), None)
                if existing is not None:
                    return existing
            if not create:
                return None
            source = next((session for session in sessions if session.name == source_name), None)
            if source is None:
                raise TmuxSessionNotFoundError("source session is no longer available")
            if source.id != source_id:
                raise TmuxSessionIdentityChangedError("source session identity changed")
            if source.active_pane is None:
                raise TmuxError("source session has no active pane")
            directory = validate_tmux_start_directory(source.active_pane.path)
            # Explicitly launch a shell, even when tmux's default-command starts an agent.
            shell = (await self.run(["show-options", "-gv", "default-shell"])).strip()
            if not shell or not os.path.isabs(shell):
                raise TmuxError("tmux default-shell is not an absolute executable path")
            name = f"muxdeck-terminal-{secrets.token_hex(6)}"
            await self.run([
                "new-session", "-d", "-s", name, "-c", _escape_tmux_format(directory),
                shlex.quote(shell),
                ";", "set-option", "-t", name,
                "@muxdeck-utility-workspace", marker,
                ";", "set-option", "-t", name,
                "@muxdeck-utility-owner", workspace_key,
            ])
            return await self.get_session(name)

    async def release_utility_workspace(self, key: str, *, destination: str | None = None) -> None:
        if not re.fullmatch(r"temporary:[a-f0-9-]{36}", key):
            raise ValueError("only temporary workspace terminals can be released or transferred")
        if destination is not None and not re.fullmatch(r"workspace:[A-Za-z0-9_-]{1,80}", destination):
            raise ValueError("destination must be a saved workspace")
        async with self._command_lock(self._session_creation_lock):
            owned = await self._owned_utility_sessions()
            if destination is not None and any(owner == destination for _, owner in owned) and any(owner == key for _, owner in owned):
                raise TmuxError("destination already has a utility shell; temporary shell was kept")
            for session, owner in owned:
                if owner != key:
                    continue
                if destination is not None:
                    await self.run([
                        "set-option", "-t", session.id, "@muxdeck-utility-owner", destination,
                        ";", "set-option", "-t", session.id, "@muxdeck-utility-workspace",
                        hashlib.sha256(destination.encode()).hexdigest(),
                    ])
                else:
                    await self.terminate_session(
                        session_id=session.id, session_created=session.created,
                        server_started=session.server_started, server_pid=session.server_pid,
                    )

    async def _owned_utility_sessions(self) -> list[tuple[Session, str]]:
        sessions = await self.list_sessions()
        if not sessions:
            return []
        output = await self.run(["list-sessions", "-F", "#{session_id}\t#{@muxdeck-utility-owner}"])
        owners = dict(row.split("\t", 1) for row in output.splitlines() if "\t" in row)
        return [(session, owners[session.id]) for session in sessions if owners.get(session.id)]

    async def cleanup_utility_sessions(self, workspace_ids: set[str]) -> None:
        # Only explicitly owned utility shells are eligible; never infer ownership by name.
        async with self._command_lock(self._session_creation_lock):
            owned = await self._owned_utility_sessions()
            if not owned:
                return
            sessions = await self.list_sessions()
            identities = {
                f"session:{s.id}:{s.created}:{s.server_started}:{s.server_pid}"
                for s in sessions
            }
            for session, owner in owned:
                orphan = (owner.startswith("session:") and owner not in identities) or (
                    owner.startswith("workspace:") and owner.removeprefix("workspace:") not in workspace_ids
                )
                if orphan:
                    await self.terminate_session(
                        session_id=session.id, session_created=session.created,
                        server_started=session.server_started, server_pid=session.server_pid,
                    )

    async def copy_session(
        self,
        source_name: str,
        source_id: str,
        theme: str | None = None,
    ) -> CreatedSession:
        source_name = validate_tmux_session_name(source_name)
        source_id = validate_tmux_session_id(source_id)
        if theme is not None and theme not in {"dark", "light"}:
            raise ValueError("theme must be dark or light")

        async with self._command_lock(self._session_creation_lock):
            sessions = await self.list_sessions()
            source = next(
                (session for session in sessions if session.name == source_name),
                None,
            )
            if source is None:
                raise TmuxSessionNotFoundError(
                    f"tmux session not found: {source_name}"
                )
            if source.id != source_id:
                raise TmuxSessionIdentityChangedError(
                    "tmux session identity changed; refresh before copying it"
                )
            if source.active_pane is None or not source.active_pane.path:
                raise TmuxError("tmux session has no active pane working directory")

            existing_names = {session.name for session in sessions}
            increment = 1
            while True:
                candidate = f"{source_name}_{increment}"
                if len(candidate) > MAX_SESSION_NAME_LENGTH:
                    raise ValueError(
                        "source session name is too long to create a numbered copy"
                    )
                if candidate in existing_names:
                    increment += 1
                    continue

                try:
                    created = await self._create_session(
                        candidate,
                        theme=theme,
                        start_directory=source.active_pane.path,
                    )
                    return replace(created, source=source)
                except TmuxError as error:
                    if "duplicate session" not in str(error).lower():
                        raise
                    # A session may be created outside Muxdeck after the inventory read.
                    existing_names.add(candidate)
                    increment += 1

    async def create_shell_session(self, name: str, directory: str, theme: str | None = None) -> CreatedSession:
        directory = validate_tmux_start_directory(directory)
        async with self._command_lock(self._session_creation_lock):
            return await self._create_session(name, theme, start_directory=directory, shell_only=True)

    async def _create_session(
        self,
        requested_name: str | None = None,
        theme: str | None = None,
        *,
        start_directory: str | None = None,
        shell_only: bool = False,
        launch_mode: str = "default",
        command: list[str] | None = None,
        environment: dict[str, str] | None = None,
        remain_on_exit: bool | None = None,
    ) -> CreatedSession:
        if shell_only:
            launch_mode = "shell"
        launch_mode, command, environment, remain_on_exit = validate_tmux_launch_options(
            launch_mode, command, environment, remain_on_exit,
        )
        directory = start_directory if start_directory is not None else str(Path.home())
        requested_name = (
            _automatic_session_name(directory)
            if requested_name is None
            else validate_tmux_new_session_name(requested_name)
        )
        grok_appearance = None
        if theme is not None:
            if theme not in {"dark", "light"}:
                raise ValueError("theme must be dark or light")
            grok_appearance = theme

        args = [
            "new-session",
            "-d",
            "-P",
            "-F",
            CREATED_SESSION_FORMAT,
            "-s",
            _escape_tmux_format(requested_name),
        ]
        if environment and not await self._supports_new_session_environment():
            raise TmuxError("tmux new-session -e is required for launch environment")
        for name, value in sorted(environment.items()):
            # The suffix cannot be parsed as a tmux command separator.
            value = value[:-1] + "\\;" if value.endswith(";") else value
            args.extend(["-e", f"{name}={value}"])
        if (
            grok_appearance is not None
            and await self._supports_new_session_environment()
        ):
            args.extend(
                [
                    "-e",
                    "GROK_THEME=auto",
                    "-e",
                    f"GROK_APPEARANCE={grok_appearance}",
                ]
            )
        elif grok_appearance is not None:
            LOGGER.warning(
                "tmux new-session -e is unavailable or could not be detected; "
                "creating %r without a Grok appearance hint",
                requested_name,
            )
        args.extend(["-c", _escape_tmux_format(directory)])
        shell: str | None = None
        if launch_mode == "shell":
            try:
                shell = (await self.run(["show-options", "-gv", "default-shell"])).strip()
            except TmuxError as error:
                if not any(marker in str(error).lower() for marker in ("no server running", "error connecting", "failed to connect")):
                    raise
                shell = pwd.getpwuid(os.getuid()).pw_shell or "/bin/sh"
            if not shell or not os.path.isabs(shell):
                raise TmuxError("tmux default-shell is not an absolute executable path")
        if launch_mode == "command" or remain_on_exit is not None:
            if launch_mode == "default":
                raise ValueError("remainOnExit requires shell or command launch mode")
            if launch_mode == "command":
                assert command is not None
                target_command = command
            else:
                assert shell is not None
                target_command = [shell]
            assert target_command is not None
            control = shlex.join(self.command_prefix)
            script = ""
            if remain_on_exit is not None:
                # Set this new window's option from its own process before exec:
                # even a command that exits immediately remains inspectable.
                script = (
                    f'{control} set-option -w -t "$TMUX_PANE" remain-on-exit '
                    f'{"on" if remain_on_exit else "off"} || exit 125; '
                )
            script += (
                # Give the command its own foreground process group so tmux
                # observes the agent (rather than this wrapper) and terminal
                # interrupts reach the command naturally.
                'set -m || exit 125; "$@"; muxdeck_exit_status=$?; '
                f'{control} set-option -pF -t "$TMUX_PANE" @muxdeck_exit_status '
                '"#{pane_pid}:$muxdeck_exit_status"; exit "$muxdeck_exit_status"'
            )
            args.append(shlex.join(["/bin/sh", "-c", script, "muxdeck-launch", *target_command]))
        elif shell is not None:
            args.append(shlex.quote(shell))
        output = await self.run(args)
        # Tabs and line separators are invalid in names, so this preserves spaces.
        rows = output.splitlines()
        fields = rows[0].split("\t") if len(rows) == 1 else []
        if len(fields) != 7 or not fields[0]:
            raise TmuxError("tmux did not return the created session name")
        actual_name, session_id, pane_id, pane_pid, created, server_started, server_pid = fields
        if actual_name != requested_name:
            raise TmuxError("tmux returned an unexpected created session name")
        if not session_id.startswith("$") or not session_id[1:].isdigit():
            raise TmuxError("tmux did not return the created session id")
        if not TMUX_PANE_ID_PATTERN.fullmatch(pane_id) or any(
            not value.isdigit() or int(value) <= 0
            for value in (pane_pid, created, server_started, server_pid)
        ):
            raise TmuxError("tmux did not return the created pane identity")
        return CreatedSession(
            name=requested_name, id=session_id, directory=directory,
            pane_id=pane_id, pane_pid=int(pane_pid), session_created=int(created),
            server_started=int(server_started), server_pid=int(server_pid),
            launch_mode=launch_mode,
        )

    async def _supports_new_session_environment(self) -> bool:
        if self._new_session_environment_supported is not None:
            return self._new_session_environment_supported

        async with self._command_lock(self._capability_probe_lock):
            if self._new_session_environment_supported is not None:
                return self._new_session_environment_supported
            try:
                usage = await self._probe_command_usage(
                    "new-session", NEW_SESSION_USAGE_MARKER
                )
            except TmuxError:
                self._new_session_environment_supported = False
            else:
                self._new_session_environment_supported = bool(
                    re.search(r"\[-e\s+environment\]", usage)
                )
        return self._new_session_environment_supported

    async def _probe_command_usage(self, command: str, usage_marker: str) -> str:
        try:
            usage = await self.run([command, "-?"])
        except TmuxError as error:
            usage = str(error)
        if (
            usage_marker not in usage.lower()
            and self.socket_name is not None
            and any(
                marker in usage.lower()
                for marker in TMUX_CONNECTION_ERROR_MARKERS
            )
        ):
            # An explicit -L socket is consulted before tmux prints command usage.
            # Capabilities belong to the binary, so retry without selecting a server.
            try:
                usage = await self._run_binary([command, "-?"])
            except TmuxError as error:
                usage = str(error)
        if usage_marker not in usage.lower():
            raise TmuxError(f"tmux did not report {command} capabilities")
        return usage

    async def set_end_when_finished(self, session: Session, mode: str) -> None:
        if mode not in {"", "waiting", "working"}:
            raise ValueError("invalid end-when-finished mode")
        condition = _session_identity_condition(
            session.id, session.created, session.server_started, session.server_pid,
        )
        value = f"{session.identity}:{mode}" if mode else "off"
        output = await self.run([
            "if-shell", "-F", "-t", session.id, condition,
            f"set-option -t {session.id} @muxdeck_end_when_finished {value}",
            f"display-message -p {TERMINATE_IDENTITY_MISMATCH}",
        ])
        if output.strip() == TERMINATE_IDENTITY_MISMATCH:
            raise TmuxSessionIdentityChangedError(
                "tmux session identity changed; refresh before scheduling its end"
            )

    async def terminate_session(
        self,
        session_id: str,
        session_created: int,
        server_started: int,
        server_pid: int,
    ) -> None:
        identity_condition = _session_identity_condition(
            session_id, session_created, server_started, server_pid,
        )
        try:
            output = await self.run(
                [
                    "if-shell",
                    "-F",
                    "-t",
                    session_id,
                    identity_condition,
                    f"kill-session -t {session_id}",
                    f"display-message -p {TERMINATE_IDENTITY_MISMATCH}",
                ]
            )
            if output.strip() == TERMINATE_IDENTITY_MISMATCH:
                raise TmuxSessionIdentityChangedError(
                    "tmux session identity changed; refresh before terminating it"
                )
        except TmuxSessionIdentityChangedError:
            raise
        except TmuxError as error:
            kill_error = error
        else:
            return

        # A timed-out client may still have committed the kill server-side.
        try:
            sessions = await self.list_sessions()
        except TmuxError:
            sessions = None
        if sessions is None or any(
            session.id == session_id
            and session.created == session_created
            and session.server_started == server_started
            and session.server_pid == server_pid
            for session in sessions
        ):
            raise kill_error

    async def rename_session(
        self,
        current_name: str,
        new_name: str,
        *,
        session_id: str | None = None,
    ) -> str:
        current_name = validate_tmux_session_name(current_name)
        new_name = validate_tmux_new_session_name(new_name)
        if current_name == new_name:
            raise ValueError("new session name must differ from current session name")
        if session_id is None:
            session_id = (await self.get_session(current_name)).id
        session_id = validate_tmux_session_id(session_id)

        try:
            await self.run(
                [
                    "rename-session",
                    "-t",
                    session_id,
                    "--",
                    _escape_tmux_format(new_name),
                ]
            )
        except TmuxError:
            # A timed-out client can still leave the tmux server-side rename committed.
            try:
                actual_name = await self._session_name_by_id(session_id)
            except TmuxError:
                pass
            else:
                if actual_name != current_name:
                    return actual_name
            raise

        try:
            actual_name = await self._session_name_by_id(session_id)
        except TmuxError as error:
            raise TmuxRenameUnverifiedError(new_name, error) from error
        if actual_name == current_name:
            raise TmuxError("tmux did not apply the requested session rename")
        return actual_name

    async def _session_name_by_id(self, session_id: str) -> str:
        for session in await self.list_sessions():
            if session.id == session_id:
                return session.name
        raise TmuxError(f"tmux session not found after rename: {session_id}")

    async def get_session(self, name: str) -> Session:
        for session in await self.list_sessions():
            if session.name == name:
                return session
        raise TmuxSessionNotFoundError(f"tmux session not found: {name}")

    async def pane_in_history(self, pane_id: str) -> bool:
        validate_tmux_pane_id(pane_id)
        mode = await self.run(["display-message", "-p", "-t", pane_id, "#{pane_mode}"])
        return mode.strip() == "copy-mode"

    async def navigate_history(
        self,
        client_pid: int,
        session_id: str,
        action: str,
    ) -> bool:
        """Scroll or leave tmux history; report whether the pane still shows it."""
        if (
            isinstance(client_pid, bool)
            or not isinstance(client_pid, int)
            or client_pid <= 0
        ):
            raise ValueError("invalid tmux client pid")
        session_id = validate_tmux_session_id(session_id)
        if not isinstance(action, str) or action not in TERMINAL_HISTORY_ACTIONS:
            raise ValueError("invalid terminal history action")

        async with self._command_lock(self._history_dispatch_lock):
            return await self._navigate_history(client_pid, session_id, action)

    async def _navigate_history(
        self,
        client_pid: int,
        session_id: str,
        action: str,
    ) -> bool:
        commands = {
            # Asked before typing into a pane that may still show history.
            "settle": LEAVE_HISTORY_AT_BOTTOM,
            # -e also leaves history when the keyboard scrolls to the bottom.
            "page-up": "copy-mode -e -u",
            "page-down": "send-keys -X page-down",
            # Entering without -u preserves the position when already in copy
            # mode and avoids an initial page jump. Mode commands bypass user
            # bindings and never send arrows to the running application.
            "line-up": "copy-mode -e ; send-keys -X scroll-up",
            "line-down": "send-keys -X scroll-down",
            "exit": "send-keys -X cancel",
        }
        if action in {"page-up", "line-up", "settle"}:
            mode_condition = COPY_MODE_OR_LIVE
        else:
            mode_condition = "#{==:#{pane_mode},copy-mode}"
        command = commands[action]
        if action not in {"settle", "exit"}:
            # Covers copy mode entered without -e, and a pane with no history.
            command = f"{command} ; {LEAVE_HISTORY_AT_BOTTOM}"
        pane = await self._dispatch_client_command(
            client_pid,
            session_id,
            command,
            mode_condition,
            rejection_message="tmux client rejected the terminal history action",
        )
        return pane.in_history

    async def submit_terminal_input(
        self, client_pid: int, session_id: str, data: bytes, terminator: str,
    ) -> None:
        """Leave history and queue a staged submission in the attached pane."""
        session_id = validate_tmux_session_id(session_id)
        key = self._staged_input_key(terminator)
        # Let tmux bracket the draft according to the receiving pane. The
        # requested key follows the paste.
        await self._paste_staged_input(
            client_pid, session_id, [("-p", data.replace(b"\r\n", b"\n")), ("-r", key)],
            COPY_MODE_OR_LIVE, first=CANCEL_COPY_MODE,
        )

    async def submit_keeping_place(
        self, client_pid: int, session_id: str, data: bytes, terminator: str, agent: str,
    ) -> SubmittedInput:
        """Queue a staged submission and leave the text on screen where it is.

        tmux history holds the view of a program that prints to the normal
        screen. A full-screen agent scrolls by itself, so the result says how to
        bring it back.
        """
        session_id = validate_tmux_session_id(session_id)
        key = self._staged_input_key(terminator)
        text = data.replace(b"\r\n", b"\n")
        pane = await self._capture_client_view(client_pid, session_id)
        if pane.in_history:
            marked = agent in MARKED_PASTE_AGENTS
            if not marked and re.search(rb"[\x00-\x1f\x7f]", text):
                # Sent line by line, this could run as separate commands.
                await self.submit_terminal_input(client_pid, session_id, data, terminator)
                return SubmittedInput(in_history=False)
            if marked:
                # The text itself must not be able to end the paste.
                text = b"\x1b[200~" + text.replace(b"\x1b[201~", b"").replace(b"\n", b"\r") + b"\x1b[201~"
            await self._paste_staged_input(
                client_pid, session_id, [("-r", text + key)],
                "#{==:#{pane_mode},copy-mode}",
            )
            return SubmittedInput(in_history=True)
        live = "#{==:#{pane_mode},}"
        if not pane.alternate_on:
            # Entering history in the same command keeps the screen as it is.
            entered = await self._paste_staged_input(
                client_pid, session_id, [("-p", text), ("-r", key)], live, last="copy-mode -e",
            )
            return SubmittedInput(in_history=entered.in_history)
        sent = await self._paste_staged_input(
            client_pid, session_id, [("-p", text), ("-r", key)], live,
        )
        if agent not in RESTORABLE_AGENTS or sent.pane_id != pane.pane_id:
            return SubmittedInput(in_history=False)
        return SubmittedInput(in_history=False, keeper=self._place_keeper(pane, agent))

    def _place_keeper(self, pane: _ClientView, agent: str) -> PlaceKeeper:
        target = pane.pane_id
        # Stop if the agent exits, closes its screen or is put in copy mode.
        conditions = [
            f"#{{==:#{{pane_pid}},{pane.pane_pid}}}", "#{alternate_on}", "#{==:#{pane_mode},}",
            "#{==:#{pane_dead},0}", "#{==:#{pane_input_off},0}",
        ]
        if agent in {"claude", "grok"}:
            conditions.append(SGR_MOUSE_REPORTING)
        condition = conditions[0]
        for other in conditions[1:]:
            condition = f"#{{&&:{condition},{other}}}"

        async def look() -> str:
            return await self.run(["capture-pane", "-p", "-t", target])

        async def scroll(keys: bytes) -> bool:
            # A raw named buffer bypasses synchronized panes and mouse bindings.
            buffer = f"muxdeck-scroll-{secrets.token_hex(12)}"
            refused = await self.run([
                "set-buffer", "-b", buffer, keys.decode("ascii"), ";",
                "if-shell", "-F", "-t", target, condition,
                f"paste-buffer -r -d -b {buffer} -t {target}",
                f"delete-buffer -b {buffer} ; display-message -p refused",
            ])
            return not refused.strip()

        return PlaceKeeper(
            pane.screen, lambda rows: line_keys(agent, rows, pane.width, pane.height), look, scroll,
        )

    async def _capture_client_view(self, client_pid: int, session_id: str) -> _ClientView:
        """Read the pane that this exact client shows, including an independent one."""
        buffer = f"muxdeck-place-{secrets.token_hex(12)}"
        async with self._command_lock(self._history_dispatch_lock):
            try:
                pane = await self._dispatch_client_command(
                    client_pid, session_id, f"capture-pane -b {buffer}", COPY_MODE_OR_LIVE,
                    rejection_message="the attached tmux pane did not accept staged input",
                )
                facts = await self.run([
                    "display-message", "-p", "-t", pane.pane_id,
                    "#{alternate_on}:#{pane_width}:#{pane_height}:#{pane_pid}",
                ])
                # A tmux command can open its standard output only once.
                screen = await self.run(["show-buffer", "-b", buffer])
            finally:
                await self._delete_buffer_exact(buffer)
        alternate_on, width, height, pane_pid = facts.strip().split(":")
        return _ClientView(
            pane.pane_id, pane.in_history, alternate_on == "1", int(width), int(height), int(pane_pid), screen,
        )

    @staticmethod
    def _staged_input_key(terminator: str) -> bytes:
        if terminator not in STAGED_INPUT_TERMINATORS:
            raise ValueError("invalid staged input terminator")
        return STAGED_INPUT_TERMINATORS[terminator]

    async def _paste_staged_input(
        self, client_pid: int, session_id: str, parts: Sequence[tuple[str, bytes]],
        mode_condition: str, *, first: str = "", last: str = "",
    ) -> _DispatchedPane:
        """Paste each part with its `paste-buffer` flag, all in one tmux command."""
        accepts_input = (
            "#{&&:#{==:#{pane_dead},0},#{&&:#{==:#{pane_input_off},0},"
            "#{!=:#{@muxdeck_input_owner},stdio}}}"
        )
        name = f"muxdeck-staged-{secrets.token_hex(12)}"
        buffers = {f"{name}-{index}": part for index, part in enumerate(parts) if part[1]}
        async with self._command_lock(self._history_dispatch_lock):
            try:
                for buffer, (_, content) in buffers.items():
                    # Load the draft via stdin, which has no length limit.
                    await self._run_command(
                        [*self.command_prefix, "load-buffer", "-b", buffer, "-"], input_data=content,
                    )
                pastes = [f"paste-buffer -d {flag} -b {buffer}" for buffer, (flag, _) in buffers.items()]
                return await self._dispatch_client_command(
                    client_pid,
                    session_id,
                    " ; ".join(command for command in (first, *pastes, last) if command),
                    f"#{{&&:{mode_condition},{accepts_input}}}",
                    rejection_message="the attached tmux pane did not accept staged input",
                )
            finally:
                for buffer in buffers:
                    await self._delete_buffer_exact(buffer)

    async def _return_grok_to_live(
        self, client_pid: int, session_id: str, pane_id: str,
    ) -> str:
        # Ctrl+End moves Grok's prompt cursor. Page Down works from both the
        # prompt and the transcript, including with Vim navigation disabled.
        # Recheck the exact foreground pane on every batch. A raw named buffer
        # bypasses synchronized panes and keeps the user's clipboard intact.
        target = f"#{{&&:#{{==:#{{pane_id}},{pane_id}}},#{{==:#{{pane_current_command}},grok}}}}"
        enabled = "#{&&:#{==:#{pane_dead},0},#{==:#{pane_input_off},0}}"
        condition = f"#{{&&:{target},#{{&&:#{{alternate_on}},#{{&&:{enabled},{COPY_MODE_OR_LIVE}}}}}}}"
        previous = None
        for attempt in range(10):
            pages = min(8 * 4**attempt, 512)
            buffer = f"muxdeck-scroll-{secrets.token_hex(12)}"
            async with self._command_lock(self._history_dispatch_lock):
                try:
                    await self._run_command(
                        [*self.command_prefix, "load-buffer", "-b", buffer, "-"],
                        input_data=b"\x1b[6~" * pages,
                    )
                    await self._dispatch_client_command(
                        client_pid, session_id,
                        f"{CANCEL_COPY_MODE} ; paste-buffer -r -d -b {buffer}",
                        condition, rejection_message="Grok is no longer the active full-screen application",
                    )
                finally:
                    await self._delete_buffer_exact(buffer)
            # Grok normally shows a centered down arrow until following. With
            # that indicator turned off, stop when the transcript settles.
            await asyncio.sleep(GROK_SCROLL_SETTLE_SECONDS)
            screen = await self.run(["capture-pane", "-p", "-t", pane_id])
            indicators = {line.strip() for line in screen.splitlines()}
            body = _application_scroll_signature(screen)
            if "▼" not in indicators and ("▲" in indicators or body == previous):
                return pane_id
            if body == previous:
                # A menu can consume Page Down while the transcript stays put.
                break
            previous = body
        raise TmuxError("Grok did not reach the latest output")

    async def navigate_application_scroll(
        self,
        client_pid: int,
        session_id: str,
        direction: str,
        profile: str = "wheel",
        *,
        expected_pane: str | None = None,
        verify_movement: bool = True,
    ) -> str:
        if (
            isinstance(client_pid, bool)
            or not isinstance(client_pid, int)
            or client_pid <= 0
        ):
            raise ValueError("invalid tmux client pid")
        session_id = validate_tmux_session_id(session_id)
        if direction == "live" and profile == "grok":
            if not isinstance(expected_pane, str):
                raise ValueError("Grok Live requires an expected pane")
            return await self._return_grok_to_live(
                client_pid, session_id, validate_tmux_pane_id(expected_pane),
            )
        if (
            not isinstance(direction, str)
            or direction not in APPLICATION_SCROLL_DIRECTIONS
        ):
            raise ValueError("invalid application scroll direction")
        if not isinstance(profile, str) or profile not in APPLICATION_SCROLL_PROFILES:
            raise ValueError("invalid application scroll profile")
        if expected_pane is not None and (
            not isinstance(expected_pane, str)
            or not TMUX_PANE_ID_PATTERN.fullmatch(expected_pane)
        ):
            raise ValueError("invalid expected scroll pane")
        if not isinstance(verify_movement, bool):
            raise TypeError("invalid scroll verification mode")
        if not verify_movement and expected_pane is None:
            raise ValueError("continuous scrolling requires an expected pane")

        button = (64 if direction == "up" else 65) + (
            8 if profile == "alt-wheel" else 0
        )
        buffer_name = f"muxdeck-scroll-{secrets.token_hex(12)}"
        if profile == "codex":
            # Codex caps its transcript width and keeps the composer below it.
            # Its second row is inside both the main view and Ctrl+T overlay;
            # the right edge/midpoint can miss the transcript entirely.
            column = "1"
            row = "#{?#{>:#{pane_height},1},2,1}"
        else:
            # Copilot reserves its left columns for a sidebar. Aim inside the
            # main body using this client's pane geometry at dispatch time.
            # OpenCode ignores the wheel over its scrollbar and its sidebar,
            # which are both on the right.
            column = (
                "#{?#{==:#{pane_current_command},opencode},#{e|/:#{e|+:#{pane_width},2},3},"
                "#{?#{>:#{pane_width},1},#{e|-:#{pane_width},1},1}}"
            )
            row = "#{?#{>:#{pane_height},1},#{e|/:#{pane_height},2},1}"
        set_buffer_command = (
            f'set-buffer -b {buffer_name} "\\033[<{button};{column};{row}M"'
        )
        wheel_commands = (
            # -C runs tmux commands, without a shell. It expands the numeric
            # coordinates in the guarded client's command context.
            f"run-shell -C {shlex.quote(set_buffer_command)} ; "
            # Raw paste bypasses synchronize-panes and custom mouse bindings.
            # No -p: these are terminal input bytes, not bracketed-paste text.
            # Named buffers leave existing buffers and the clipboard intact.
            f"paste-buffer -r -d -b {buffer_name}"
        )
        if profile == "codex":
            # Only the foreground Codex TUI gets the mouse-off compatibility
            # path. Its view and the attached pane are verified below.
            receiver_ready = "#{==:#{pane_current_command},codex}"
            rejection_message = (
                "Codex scrolling requires a foreground Codex full-screen view "
                "that accepts input. Inline output uses tmux history controls."
            )
        else:
            receiver_ready = SGR_MOUSE_REPORTING
            rejection_message = (
                "Application scrolling is unavailable: the active pane must "
                "have SGR mouse reporting enabled and accept input."
            )
        input_enabled = "#{&&:#{==:#{pane_dead},0},#{==:#{pane_input_off},0}}"
        condition = f"#{{&&:{COPY_MODE_OR_LIVE},#{{&&:{receiver_ready},{input_enabled}}}}}"
        if expected_pane is not None:
            condition = f"#{{&&:{condition},#{{==:#{{pane_id}},{expected_pane}}}}}"
        capture_buffer = (
            f"{buffer_name}-before" if profile == "claude" and verify_movement else None
        )
        if profile == "codex":
            condition = await self._prepare_codex_scroll(
                client_pid, session_id, condition, rejection_message,
                f"{buffer_name}-codex-view",
            )
        commands = f"{CANCEL_COPY_MODE} ; "
        if capture_buffer is not None:
            commands += f"capture-pane -b {capture_buffer} ; "
        commands += wheel_commands
        async with self._command_lock(self._history_dispatch_lock):
            try:
                if profile == "claude" and verify_movement:
                    # Let an immediately preceding PageUp/PageDown or resize
                    # finish painting before measuring this wheel event. Its
                    # delayed repaint must not hide a dropped direction change.
                    await asyncio.sleep(CLAUDE_SCROLL_SETTLE_SECONDS)
                pane_id = (await self._dispatch_client_command(
                    client_pid,
                    session_id,
                    commands,
                    condition,
                    rejection_message=rejection_message,
                    cleanup_buffer=buffer_name,
                )).pane_id
                if capture_buffer is None:
                    return pane_id

                # Claude ignores the first wheel packet after some direction
                # changes. Wait beyond its acceleration window, and retry once
                # only when the transcript body has not changed. Captures stay
                # in memory and this private buffer; they are never persisted.
                before = await self.run(["show-buffer", "-b", capture_buffer])
                await asyncio.sleep(CLAUDE_SCROLL_SETTLE_SECONDS)
                after = await self.run(["capture-pane", "-p", "-t", pane_id])
                if _application_scroll_signature(
                    before
                ) == _application_scroll_signature(after):
                    same_pane = f"#{{==:#{{pane_id}},{pane_id}}}"
                    await self._dispatch_client_command(
                        client_pid,
                        session_id,
                        f"{CANCEL_COPY_MODE} ; {wheel_commands}",
                        f"#{{&&:{condition},{same_pane}}}",
                        rejection_message=(
                            "Application scroll retry cancelled: the active pane "
                            "or its input mode changed."
                        ),
                        cleanup_buffer=buffer_name,
                    )
                    await asyncio.sleep(CLAUDE_SCROLL_SETTLE_SECONDS)
                return pane_id
            finally:
                if capture_buffer is not None:
                    with contextlib.suppress(TmuxError):
                        await self.run(["delete-buffer", "-b", capture_buffer])

    async def _prepare_codex_scroll(
        self, client_pid: int, session_id: str, condition: str,
        rejection_message: str, view_buffer: str,
    ) -> str:
        async with self._command_lock(self._history_dispatch_lock):
            try:
                pane = (await self._dispatch_client_command(
                    client_pid, session_id, f"capture-pane -b {view_buffer} -S 0 -E 0",
                    condition, rejection_message=rejection_message,
                )).pane_id
                # Pin delivery to the pane we inspected, including clients with
                # an independent active pane. Recheck all guards at dispatch.
                condition = f"#{{&&:{condition},#{{==:#{{pane_id}},{pane}}}}}"
                state = await self.run([
                    "display-message", "-p", "-t", pane,
                    ("#{alternate_on}:#{mouse}:#{mouse_any_flag}#{mouse_sgr_flag}:"
                     f"#{{{CODEX_MOUSE_OPTION}}}"),
                ])
                alternate, mouse, reporting, owner = state.strip().split(":", 3)
                if alternate != "1":
                    # --no-alt-screen keeps the Ctrl+T transcript on the normal
                    # screen. Inline output ignores wheels and must be rejected.
                    header = await self.run(["show-buffer", "-b", view_buffer])
                    if not header.startswith("/ T R A N S C R I P T"):
                        raise TmuxError(rejection_message)
                    return condition
                condition = f"#{{&&:{condition},#{{alternate_on}}}}"
                if mouse == "1" and not owner:
                    return condition
                token = await self._enable_codex_mouse(session_id, pane, condition, mouse, owner)
            finally:
                with contextlib.suppress(TmuxError):
                    await self.run(["delete-buffer", "-b", view_buffer])

        # Codex 0.178 filters mouse events until it sees mouse=on. Do not hold
        # up input in unrelated sessions during its two-second refresh cycle.
        # Another browser can arrive during that wait. The tmux option alone
        # does not mean the pane has begun accepting wheel events.
        if reporting != "11":
            loop = asyncio.get_running_loop()
            deadline = loop.time() + CODEX_MOUSE_WAIT_SECONDS
            while self._legacy_codex_scroll != (pane, owner) and loop.time() < deadline:
                await asyncio.sleep(0.08)
                state = await self.run([
                    "display-message", "-p", "-t", pane,
                    "#{mouse}:#{mouse_any_flag}#{mouse_sgr_flag}",
                ])
                if state.strip() == "1:11":
                    break
                if not state.startswith("1:"):
                    raise TmuxError(rejection_message)
            else:
                # Older versions accept a raw wheel without ever enabling
                # reporting. Only reuse this fallback during the same burst.
                self._legacy_codex_scroll = (pane, token)
                return condition
        return f"#{{&&:{condition},{SGR_MOUSE_REPORTING}}}"

    async def _enable_codex_mouse(
        self, session_id: str, pane: str, condition: str, mouse: str, owner: str,
    ) -> str:
        # Remember whether this session inherits the global setting. An
        # explicit "off" and unsetting a local override are different restores.
        option = CODEX_MOUSE_OPTION
        if mouse == "0" and not owner:
            local = (await self.run(["show-options", "-qv", "-t", session_id, "mouse"])).strip()
            if local not in {"", "off"}:
                raise TmuxError("tmux mouse setting changed before scrolling")
            original = local or "inherit"
            expected = "#{==:#{mouse},0}"
        elif mouse == "1" and re.fullmatch(r"(inherit|off)-[0-9a-f]+", owner):
            original = owner.split("-", 1)[0]
            expected = f"#{{&&:#{{mouse}},#{{==:#{{{option}}},{owner}}}}}"
        else:
            raise TmuxError("unknown tmux scroll owner")

        # A short burst, including a held button, shares one mouse activation.
        # Let tmux run the restore even if Muxdeck or the browser disconnects.
        # Check ownership at expiry. If someone already turned mouse off,
        # leave their explicit setting (or their choice to inherit) alone.
        token = f"{original}-{secrets.token_hex(12)}"
        reset = (
            f"set-option -ut {session_id} mouse" if original == "inherit"
            else f"set-option -t {session_id} mouse off"
        )
        owned = f"#{{==:#{{{option}}},{token}}}"
        restore = (
            f'if-shell -F -t {session_id} "#{{&&:{owned},#{{mouse}}}}" "{reset}" ; '
            f'if-shell -F -t {session_id} "{owned}" "set-option -ut {session_id} {option}"'
        )
        # run-shell -C expands formats when scheduled. Defer them to if-shell.
        deferred = shlex.quote(restore.replace("#", "##"))
        guard = f"#{{&&:{condition},#{{&&:#{{==:#{{session_id}},{session_id}}},{expected}}}}}"
        activate = (
            f"run-shell -bC -d {CODEX_MOUSE_IDLE_SECONDS} -t {session_id} {deferred} ; "
            f"set-option -t {session_id} {option} {token}"
        )
        if mouse == "0":
            activate += f" ; set-option -t {session_id} mouse on"
        changed = await self.run([
            "if-shell", "-F", "-t", pane, guard, activate, "display-message -p changed",
        ])
        if changed.strip():
            raise TmuxError("Codex pane or mouse setting changed before scrolling")
        return token

    async def _attached_client_name(self, client_pid: int, session_id: str) -> str:
        matching_rows: list[list[str]] = []
        for attempt in range(CLIENT_ATTACH_RETRY_ATTEMPTS):
            output = await self.run(["list-clients", "-F", CLIENT_IDENTITY_FORMAT])
            matching_rows = []
            for row in output.splitlines():
                fields = row.split("\t")
                if len(fields) == 3 and fields[0] == str(client_pid):
                    matching_rows.append(fields)
            if matching_rows:
                break
            if attempt + 1 < CLIENT_ATTACH_RETRY_ATTEMPTS:
                await asyncio.sleep(CLIENT_ATTACH_RETRY_DELAY)
        if len(matching_rows) != 1 or matching_rows[0][2] != session_id:
            raise TmuxError("tmux client is not attached to the expected session")
        return matching_rows[0][1]

    async def _attached_client_pane(self, client_pid: int, session_id: str) -> str:
        """Return the pane the attached client is currently looking at.

        `list-clients` expands each row in its own client's context, so the
        session and window follow that client. Only the dispatch fallback needs
        this, so the narrower identity lookup above keeps its original format.
        """
        matching_rows: list[list[str]] = []
        for attempt in range(CLIENT_ATTACH_RETRY_ATTEMPTS):
            output = await self.run(["list-clients", "-F", CLIENT_DISPATCH_FORMAT])
            matching_rows = []
            for row in output.splitlines():
                fields = row.split("\t")
                if len(fields) == 4 and fields[0] == str(client_pid):
                    matching_rows.append(fields)
            if matching_rows:
                break
            if attempt + 1 < CLIENT_ATTACH_RETRY_ATTEMPTS:
                await asyncio.sleep(CLIENT_ATTACH_RETRY_DELAY)
        if len(matching_rows) != 1 or matching_rows[0][2] != session_id:
            raise TmuxError("tmux client is not attached to the expected session")
        return matching_rows[0][3]

    async def supports_client_key_dispatch(self) -> bool:
        """Report whether this tmux can send a key into a client's own context.

        `send-keys -K` arrived after tmux 3.2, and the private key table used by
        `_dispatch_client_command` depends on it. tmux prints each command's
        accepted flags, which avoids parsing version strings such as "3.2a",
        "next-3.4" or "master". Anything that cannot be read as a flag list
        keeps the long-standing key-table behaviour, so only positive evidence
        of an older tmux selects the fallback. The result is cached because the
        binary cannot change while this client object is alive.
        """
        if self._client_key_dispatch is None:
            try:
                usage = await self.run(["list-commands", "send-keys"])
            except TmuxError:
                self._client_key_dispatch = True
            else:
                groups = COMMAND_FLAG_PATTERN.findall(usage)
                self._client_key_dispatch = (
                    any("K" in group for group in groups) if groups else True
                )
        return self._client_key_dispatch

    async def set_client_ignore_size(
        self, client_pid: int, session_id: str, ignore_size: bool,
    ) -> None:
        client_name = await self._attached_client_name(client_pid, session_id)
        await self.run([
            "refresh-client", "-t", client_name,
            "-f", "ignore-size" if ignore_size else "!ignore-size",
        ])

    async def _dispatch_client_command(
        self,
        client_pid: int,
        session_id: str,
        command: str,
        mode_condition: str,
        *,
        rejection_message: str,
        cleanup_buffer: str | None = None,
    ) -> _DispatchedPane:
        if not await self.supports_client_key_dispatch():
            return await self._dispatch_pane_command(
                client_pid,
                session_id,
                command,
                mode_condition,
                rejection_message=rejection_message,
                cleanup_buffer=cleanup_buffer,
            )
        client_name = await self._attached_client_name(client_pid, session_id)
        key_bindings = await self.run(["list-keys", "-a"])
        user_keys = await self.run(["show-options", "-s", "user-keys"])
        guarded_tables = {"copy-mode", "copy-mode-vi", "prefix", "root"}
        for line in key_bindings.splitlines():
            try:
                fields = shlex.split(line)
            except ValueError:
                continue
            if "-T" in fields:
                table_index = fields.index("-T") + 1
                if table_index < len(fields):
                    guarded_tables.add(fields[table_index])
        reserved_user_keys = {
            int(match) for match in HISTORY_USER_KEY_PATTERN.findall(key_bindings)
        }
        for line in user_keys.splitlines():
            match = HISTORY_USER_OPTION_PATTERN.match(line)
            if match is not None:
                reserved_user_keys.add(int(match.group(1)))
        dispatch_key = next(
            (
                f"User{index}"
                for index in range(999, -1, -1)
                if index not in reserved_user_keys
            ),
            None,
        )
        if dispatch_key is None:
            raise TmuxError("tmux has no unused user key for terminal history")

        token = secrets.token_hex(12)
        table_name = f"muxdeck-history-{token}"
        result_option = f"@muxdeck-history-{token}"
        wait_channel = f"muxdeck-history-{token}"

        identity_condition = (
            "#{&&:"
            f"#{{==:#{{client_pid}},{client_pid}}},"
            f"#{{==:#{{session_id}},{session_id}}}"
            "}"
        )
        dispatch_condition = f"#{{&&:{identity_condition},{mode_condition}}}"
        success_commands = (
            f"{command} ; "
            f"set-option -gF {result_option} "
            "'ok:#{client_pid}:#{session_id}:#{pane_id}:#{pane_mode}' ; "
            f"wait-for -S {wait_channel}"
        )
        rejected_commands = (
            f"set-option -gF {result_option} "
            "'rejected:#{client_pid}:#{session_id}:#{pane_id}' ; "
            f"wait-for -S {wait_channel}"
        )

        installed_guards = sorted(guarded_tables)
        try:
            # Install all guards before dispatching in one tmux command queue.
            # Each queue entry keeps the same identity/mode checks as before.
            commands = [
                ["bind-key", "-T", table, dispatch_key, rejected_commands]
                for table in installed_guards
            ]
            commands.extend([
                [
                    "bind-key",
                    "-T",
                    table_name,
                    dispatch_key,
                    "if-shell",
                    "-F",
                    dispatch_condition,
                    success_commands,
                    rejected_commands,
                ],
                [
                    "bind-key",
                    "-T",
                    table_name,
                    "Any",
                    f"send-keys ; switch-client -T {table_name}",
                ],
                # Without a prompt to close, the key lands here and does nothing.
                [
                    "bind-key",
                    "-T",
                    table_name,
                    PROMPT_CLOSE_KEY,
                    f"switch-client -T {table_name}",
                ],
            ])
            # -K makes tmux dispatch the private binding in this exact client's
            # command context, where active-pane resolves its independent pane.
            commands.append(
                [
                    "switch-client",
                    "-c",
                    client_name,
                    "-T",
                    table_name,
                    ";",
                    "if-shell",
                    "-F",
                    "-t",
                    f"{session_id}:",
                    MAY_HAVE_HISTORY_PROMPT,
                    f"send-keys -K -c {shlex.quote(client_name)} {PROMPT_CLOSE_KEY}",
                    ";",
                    "send-keys",
                    "-K",
                    "-c",
                    client_name,
                    dispatch_key,
                    ";",
                    "wait-for",
                    wait_channel,
                ]
            )
            await self._run_command_queue(commands)
            result = await self.run(["show-options", "-gv", result_option])
        finally:
            cleanup = [
                ["unbind-key", "-q", "-a", "-T", table_name],
                *[
                    ["unbind-key", "-q", "-T", table, dispatch_key]
                    for table in reversed(installed_guards)
                ],
                ["set-option", "-gu", result_option],
            ]
            try:
                await self._run_command_queue(cleanup)
            except TmuxError:
                # A partial install or timed-out queue must still clean every
                # binding, even when one cleanup command cannot be applied.
                for args in cleanup:
                    with contextlib.suppress(TmuxError):
                        await self.run(args)
            if cleanup_buffer is not None:
                await self._delete_buffer_exact(cleanup_buffer)

        return self._parse_dispatch_result(
            result, client_pid, session_id, rejection_message
        )

    async def _dispatch_pane_command(
        self,
        client_pid: int,
        session_id: str,
        command: str,
        mode_condition: str,
        *,
        rejection_message: str,
        cleanup_buffer: str | None = None,
    ) -> _DispatchedPane:
        """Run a guarded client command on a tmux without `send-keys -K`.

        tmux before 3.3 cannot dispatch a key into one client's command
        context, and neither `display-message -c` nor a `list-clients` format
        exposes another client's independently focused pane. The pane the
        client is looking at is resolved first, then the command runs pinned to
        that pane so the mode and identity guards still apply at execution
        time.

        The guards are kept, only re-expressed against a pane target: the
        client's identity is verified while resolving the pane, and the pane,
        its session and its mode are re-checked atomically inside `if-shell`.
        The one behaviour this cannot reproduce is two consoles viewing the
        same window with different panes focused; that dispatch targets the
        window's active pane instead of each console's own pane.
        """
        pane_id = await self._attached_client_pane(client_pid, session_id)
        if not pane_id.startswith("%") or not pane_id[1:].isdigit():
            raise TmuxError("tmux did not return the attached client pane")

        token = secrets.token_hex(12)
        result_option = f"@muxdeck-history-{token}"
        condition = (
            "#{&&:"
            f"#{{==:#{{pane_id}},{pane_id}}},"
            "#{&&:"
            f"#{{==:#{{session_id}},{session_id}}},"
            f"{mode_condition}"
            "}}"
        )
        # client_pid and session_id are substituted literally: a pane target
        # cannot expand client formats, and both were just verified above.
        success_commands = (
            f"{command} ; "
            f"set-option -gF {result_option} "
            f"'ok:{client_pid}:{session_id}:#{{pane_id}}:#{{pane_mode}}' "
        )
        rejected_commands = (
            f"set-option -gF {result_option} "
            f"'rejected:{client_pid}:{session_id}:#{{pane_id}}'"
        )

        try:
            # if-shell without -b runs inline, so the result option is already
            # set when this returns; no wait-for round trip is needed.
            await self.run([
                "if-shell", "-F", "-t", pane_id, condition,
                success_commands, rejected_commands,
            ])
            result = await self.run(["show-options", "-gv", result_option])
        finally:
            with contextlib.suppress(TmuxError):
                await self.run(["set-option", "-gu", result_option])
            if cleanup_buffer is not None:
                await self._delete_buffer_exact(cleanup_buffer)

        return self._parse_dispatch_result(
            result, client_pid, session_id, rejection_message
        )

    @staticmethod
    def _parse_dispatch_result(
        result: str, client_pid: int, session_id: str, rejection_message: str
    ) -> _DispatchedPane:
        rows = result.splitlines()
        fields = rows[0].split(":") if len(rows) == 1 else []
        if (
            len(fields) != 5
            or fields[0] != "ok"
            or fields[1] != str(client_pid)
            or fields[2] != session_id
        ):
            raise TmuxError(rejection_message)
        pane_id, pane_mode = fields[3:]
        if not pane_id.startswith("%") or not pane_id[1:].isdigit():
            raise TmuxError("tmux did not return the attached client pane")
        return _DispatchedPane(pane_id, pane_mode == "copy-mode")

    async def _delete_buffer_exact(self, buffer_name: str) -> None:
        """Delete one tmux buffer, never a longer name that merely starts with it.

        `delete-buffer -b` resolves its argument as a prefix, so deleting
        ``muxdeck-scroll-<token>`` would also discard a still-needed
        ``muxdeck-scroll-<token>-before`` once the exact buffer is gone.
        """
        with contextlib.suppress(TmuxError):
            existing = await self.run(["list-buffers", "-F", "#{buffer_name}"])
            if buffer_name in existing.splitlines():
                await self.run(["delete-buffer", "-b", buffer_name])

    async def _run_command_queue(self, commands: Sequence[Sequence[str]]) -> str:
        args: list[str] = []
        for command in commands:
            if args:
                args.append(";")
            args.extend(command)
        return await self.run(args)

    async def get_pane(self, pane_id: str) -> Pane:
        if not pane_id.startswith("%") or not pane_id[1:].isdigit():
            raise TmuxError("invalid tmux pane id")
        for session in await self.list_sessions():
            for pane in session.panes:
                if pane.id == pane_id:
                    return pane
        raise TmuxError(f"tmux pane not found: {pane_id}")

    async def capture_visible(self, pane_id: str) -> str:
        if not pane_id.startswith("%") or not pane_id[1:].isdigit():
            raise TmuxError("invalid tmux pane id")
        return await self.run(["capture-pane", "-p", "-J", "-t", pane_id])

    async def _resolve_programmatic_pane(
        self, session: str, *, session_id: str, session_created: int,
        server_started: int, server_pid: int, pane_id: str, pane_pid: int,
    ) -> tuple[Session, Pane, str]:
        validate_tmux_session_name(session)
        validate_tmux_session_id(session_id)
        validate_tmux_pane_id(pane_id)
        for name, value in (
            ("sessionCreated", session_created), ("serverStarted", server_started),
            ("serverPid", server_pid), ("panePid", pane_pid),
        ):
            if isinstance(value, bool) or not isinstance(value, int) or value <= 0:
                raise ValueError(f"{name} must be a positive integer")
        found = next((item for item in await self.list_sessions() if item.name == session), None)
        if found is None:
            raise TmuxSessionNotFoundError(f"tmux session not found: {session}")
        pane = next((item for item in found.panes if item.id == pane_id), None)
        if (
            (found.id, found.created, found.server_started, found.server_pid)
            != (session_id, session_created, server_started, server_pid)
            or pane is None or pane.process_pid != pane_pid
        ):
            raise TmuxSessionIdentityChangedError("tmux pane identity changed; refresh before retrying")
        conditions = [
            f"#{{==:#{{{field}}},{value}}}" for field, value in (
                ("session_id", session_id), ("session_created", session_created),
                ("start_time", server_started), ("pid", server_pid),
                ("pane_id", pane_id), ("pane_pid", pane_pid),
            )
        ]
        condition = conditions.pop()
        for item in reversed(conditions):
            condition = f"#{{&&:{item},{condition}}}"
        return found, pane, condition

    @staticmethod
    def _programmatic_identity(session: Session, pane: Pane) -> dict:
        return {
            "session": session.name, "sessionId": session.id,
            "sessionCreated": session.created, "serverStarted": session.server_started,
            "serverPid": session.server_pid, "identity": session.identity,
            "paneId": pane.id, "panePid": pane.process_pid,
        }

    async def capture_pane(
        self, session: str, *, session_id: str, session_created: int,
        server_started: int, server_pid: int, pane_id: str, pane_pid: int,
        lines: int = 200,
    ) -> dict:
        if isinstance(lines, bool) or not isinstance(lines, int) or not 1 <= lines <= MAX_PANE_CAPTURE_LINES:
            raise ValueError(f"lines must be between 1 and {MAX_PANE_CAPTURE_LINES}")
        identity = _PaneIdentity(
            session_id=session_id, session_created=session_created,
            server_started=server_started, server_pid=server_pid,
            pane_id=pane_id, pane_pid=pane_pid,
        )
        found, pane, condition = await self._resolve_programmatic_pane(session, **identity)
        buffer_name = f"muxdeck-capture-{secrets.token_hex(12)}"
        marker = f"MUXDECK_CAPTURE_{secrets.token_hex(12)}"
        try:
            output = await self.run([
                "if-shell", "-F", "-t", pane.id, condition,
                f"capture-pane -J -b {buffer_name} -t {pane.id} -S -{lines} ; display-message -p {marker}",
                f"display-message -p {PANE_IDENTITY_MISMATCH}",
            ])
            if output.strip() != marker:
                raise TmuxSessionIdentityChangedError("tmux pane identity changed during capture")
            text = await self.run(["save-buffer", "-b", buffer_name, "-"])
            # A captured buffer is immutable, but do not return it under a
            # replaced/moved pane's identity. Dead panes remain readable.
            found, pane, _ = await self._resolve_programmatic_pane(session, **identity)
        finally:
            with contextlib.suppress(TmuxError):
                await self.run(["delete-buffer", "-b", buffer_name])
        captured = text.splitlines()
        limited = len(captured) > lines or pane.history_size + pane.height > lines
        captured = captured[-lines:]
        text = "\n".join(captured)
        encoded = text.encode("utf-8")
        if len(encoded) > MAX_PANE_CAPTURE_BYTES:
            text = encoded[-MAX_PANE_CAPTURE_BYTES:].decode("utf-8", "ignore")
            captured = text.splitlines()
            limited = True
        return {
            **self._programmatic_identity(found, pane),
            "text": text, "lines": captured, "byteLimit": MAX_PANE_CAPTURE_BYTES,
            "alternateOn": pane.alternate_on, "limited": limited,
            "exitStatus": pane.exit_status,
        }

    async def send_pane_input(
        self, session: str, *, session_id: str, session_created: int,
        server_started: int, server_pid: int, pane_id: str, pane_pid: int,
        text: str | None = None, keys: list[str] | None = None, submit: bool = False,
        allow_multiline: bool = False,
    ) -> dict:
        text, keys, submit = validate_tmux_input_options(text, keys, submit, allow_multiline)
        identity = _PaneIdentity(
            session_id=session_id, session_created=session_created,
            server_started=server_started, server_pid=server_pid,
            pane_id=pane_id, pane_pid=pane_pid,
        )
        lock_key = (f"{session_id}:{session_created}:{server_started}:{server_pid}", pane_id, pane_pid)
        lock = self._pane_input_locks.setdefault(lock_key, asyncio.Lock())
        async with self._command_lock(lock):
            found, pane, condition = await self._resolve_programmatic_pane(session, **identity)
            if pane.dead:
                raise TmuxPaneInputUnavailableError("terminal pane is dead")
            buffer_name = f"muxdeck-input-{secrets.token_hex(12)}"
            enter_buffer = f"muxdeck-enter-{secrets.token_hex(12)}" if submit else None
            marker = f"MUXDECK_INPUT_{secrets.token_hex(12)}"
            ready = (
                "#{&&:#{==:#{pane_dead},0},#{&&:#{==:#{pane_input_off},0},"
                "#{&&:#{==:#{pane_mode},},#{!=:#{@muxdeck_input_owner},stdio}}}}"
            )
            try:
                if text is not None:
                    # stdin avoids command parsing, shell interpolation, and
                    # exposing prompt text in the tmux client's argv.
                    assert text is not None
                    await self._run_command(
                        [*self.command_prefix, "load-buffer", "-b", buffer_name, "-"],
                        input_data=text.replace("\r\n", "\n").replace("\r", "\n").encode("utf-8"),
                    )
                    commands = f"paste-buffer -d -p -b {buffer_name} -t {pane.id}"
                    if submit:
                        # Recheck immediately before Enter: an intervening pane
                        # respawn must not submit pasted text to a replacement.
                        assert enter_buffer is not None
                        await self._run_command(
                            [*self.command_prefix, "load-buffer", "-b", enter_buffer, "-"],
                            input_data=b"\r",
                        )
                        enter = f"paste-buffer -d -r -b {enter_buffer} -t {pane.id} ; display-message -p {marker}"
                        commands += (
                            f" ; if-shell -F -t {pane.id} {shlex.quote(f'#{{&&:{condition},{ready}}}') } "
                            f"{shlex.quote(enter)} {shlex.quote(f'display-message -p {PANE_INPUT_PARTIAL}')}"
                        )
                    else:
                        commands += f" ; display-message -p {marker}"
                else:
                    assert keys is not None
                    # send-keys broadcasts under synchronize-panes, including
                    # explicit targets. Raw paste writes only the requested pane.
                    cursor_mode = (await self.run([
                        "display-message", "-p", "-t", pane.id, "#{keypad_cursor_flag}",
                    ])).strip()
                    if cursor_mode not in {"0", "1"}:
                        raise TmuxError("tmux did not report terminal cursor-key mode")
                    prefix = b"\x1bO" if cursor_mode == "1" else b"\x1b["
                    key_bytes = {
                        "Enter": b"\r", "Tab": b"\t", "Escape": b"\x1b", "BSpace": b"\x7f",
                        "C-c": b"\x03", "C-d": b"\x04", "C-u": b"\x15", "C-l": b"\x0c",
                        "Up": prefix + b"A", "Down": prefix + b"B", "Right": prefix + b"C",
                        "Left": prefix + b"D", "Home": prefix + b"H", "End": prefix + b"F",
                        "PageUp": b"\x1b[5~", "PageDown": b"\x1b[6~",
                    }
                    ready = f"#{{&&:{ready},#{{==:#{{keypad_cursor_flag}},{cursor_mode}}}}}"
                    await self._run_command(
                        [*self.command_prefix, "load-buffer", "-b", buffer_name, "-"],
                        input_data=b"".join(key_bytes[key] for key in keys),
                    )
                    commands = f"paste-buffer -d -r -b {buffer_name} -t {pane.id}"
                    commands += f" ; display-message -p {marker}"
                guarded = (
                    f"if-shell -F -t {pane.id} {shlex.quote(ready)} {shlex.quote(commands)} "
                    f"{shlex.quote(f'display-message -p {PANE_INPUT_UNAVAILABLE}') }"
                )
                try:
                    output = await self.run([
                        "if-shell", "-F", "-t", pane.id, condition, guarded,
                        f"display-message -p {PANE_IDENTITY_MISMATCH}",
                    ])
                except TmuxError as error:
                    raise TmuxInputDeliveryUncertainError(
                        "terminal input dispatch was not confirmed; delivery is uncertain; do not resend automatically"
                    ) from error
                if output.strip() == PANE_INPUT_PARTIAL:
                    raise TmuxInputDeliveryUncertainError(
                        "text was pasted but Enter was not confirmed; delivery is uncertain; do not resend automatically"
                    )
                if output.strip() == PANE_INPUT_UNAVAILABLE:
                    raise TmuxPaneInputUnavailableError(
                        "terminal input is disabled, reserved for stdio, or pane is in a tmux mode"
                    )
                if output.strip() == PANE_IDENTITY_MISMATCH:
                    raise TmuxSessionIdentityChangedError("tmux pane identity changed during input")
                if output.strip() != marker:
                    raise TmuxInputDeliveryUncertainError(
                        "terminal input receipt was not recognized; delivery is uncertain; do not resend automatically"
                    )
            finally:
                for temporary_buffer in (buffer_name, enter_buffer):
                    if temporary_buffer is None:
                        continue
                    with contextlib.suppress(TmuxError):
                        await self.run(["delete-buffer", "-b", temporary_buffer])
            return {
                **self._programmatic_identity(found, pane),
                "delivery": "delivered", "submitted": submit,
            }

    async def capture_history(self, pane_id: str) -> HistoryCapture:
        pane = await self.get_pane(pane_id)
        start = f"-{max(0, pane.history_size)}"
        output = await self.run(
            ["capture-pane", "-p", "-J", "-t", pane.id, "-S", start]
        )
        lines = output.splitlines()
        while lines and not lines[-1].strip():
            lines.pop()
        return HistoryCapture(pane=pane, lines=lines)

    async def capture_history_slice(self, pane: Pane, start: int, end: int) -> HistoryCapture:
        validate_tmux_pane_id(pane.id)
        output = await self.run([
            "capture-pane", "-p", "-J", "-t", pane.id,
            "-S", str(start), "-E", str(end),
        ])
        lines = output.splitlines()
        while lines and not lines[-1].strip():
            lines.pop()
        return HistoryCapture(pane=pane, lines=lines)
