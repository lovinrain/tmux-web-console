from __future__ import annotations

import asyncio
import json
import time
from collections.abc import Callable
from dataclasses import replace
from typing import Literal
from unittest.mock import AsyncMock
from urllib.parse import quote

import pytest
from aiohttp import ClientResponse
from aiohttp.test_utils import TestClient, TestServer

from tmux_console import app as app_module
from tmux_console import session_control
from tmux_console.agent_reference import AgentReference
from tmux_console.app import (
    CALLBACK_STREAM_BROKER_KEY,
    SESSION_RENAME_LOCK_KEY,
    SESSION_SNAPSHOTS_KEY,
    SESSION_STREAM_BROKER_KEY,
    WORKSPACE_STREAM_BROKER_KEY,
    SessionSnapshotBuilder,
    create_app,
)
from tmux_console.messages import SessionMessageStore
from tmux_console.metadata import SessionTitleStore
from tmux_console.session_registry import (
    RecoveryRecordNotFoundError,
    SessionRegistry,
)
from tmux_console.status import AgentState, AgentStateDetector
from tmux_console.tmux import (
    CreatedSession,
    HistoryCapture,
    Pane,
    Session,
    TmuxClient,
    TmuxError,
    TmuxRenameUnverifiedError,
    TmuxSessionIdentityChangedError,
    TmuxSessionNotFoundError,
)
from tmux_console.workspaces import (
    MAX_WORKSPACE_TABS,
    WorkspaceStore,
    scoped_note_revision,
)

SESSION_CREATED = 1_700_000_000
SERVER_STARTED = 1_699_999_900
SERVER_PID = 4242


def note_payload(note, *, pages=None):
    notebook = {
        "pages": pages
        or [{"id": "main", "name": "Page 1", "content": note}]
    }
    return {"note": notebook["pages"][0]["content"], "notebook": notebook,
            "revision": scoped_note_revision(notebook)}


def termination_payload(
    session_id: object = "$1",
    session_created: object = SESSION_CREATED,
    server_started: object = SERVER_STARTED,
    server_pid: object = SERVER_PID,
) -> dict[str, object]:
    return {
        "sessionId": session_id,
        "sessionCreated": session_created,
        "serverStarted": server_started,
        "serverPid": server_pid,
    }


def make_session(name: str = "agent-one") -> Session:
    return Session(
        name=name,
        id="$1",
        windows=1,
        attached=0,
        created=SESSION_CREATED,
        server_started=SERVER_STARTED,
        server_pid=SERVER_PID,
        activity=1_700_000_100,
    )


def make_recreated_session(name: str = "agent-one") -> Session:
    session = make_session(name)
    session.id = "$2"
    return session


def add_active_pane(session: Session, directory: str, command: str = "codex") -> Session:
    session.panes = [
        Pane(
            id="%1",
            index=0,
            window_index=0,
            window_name="main",
            window_active=True,
            active=True,
            command=command,
            path=directory,
            title=command,
            width=100,
            height=30,
            history_size=0,
            history_limit=2000,
            alternate_on=False,
            dead=False,
            activity=SESSION_CREATED,
        )
    ]
    return session


class FakeTmux(TmuxClient):
    def __init__(
        self, snapshots: list[list[Session] | TmuxError], delay: float = 0
    ) -> None:
        self._snapshots = iter(snapshots)
        self._last_snapshot: list[Session] = []
        self._delay = delay
        self.list_calls = 0
        self.active_calls = 0
        self.max_active_calls = 0

    async def capture_history_slice(self, pane, start, end):
        return HistoryCapture(pane, [])

    async def list_sessions(self) -> list[Session]:
        self.list_calls += 1
        self.active_calls += 1
        self.max_active_calls = max(self.max_active_calls, self.active_calls)
        try:
            if self._delay:
                await asyncio.sleep(self._delay)
            try:
                snapshot = next(self._snapshots)
            except StopIteration:
                pass
            else:
                if isinstance(snapshot, TmuxError):
                    raise snapshot
                self._last_snapshot = snapshot
            return list(self._last_snapshot)
        finally:
            self.active_calls -= 1


class CreatingFakeTmux(FakeTmux):
    def __init__(self, result: CreatedSession | TmuxError) -> None:
        super().__init__([[]])
        self.result = result
        self.create_calls: list[str | None] = []
        self.create_theme_calls: list[str | None] = []
        self.create_directory_calls: list[str | None] = []

    async def create_session(
        self,
        requested_name: str | None = None,
        theme: str | None = None,
        *,
        start_directory: str | None = None,
    ) -> CreatedSession:
        self.create_calls.append(requested_name)
        self.create_theme_calls.append(theme)
        self.create_directory_calls.append(start_directory)
        if isinstance(self.result, TmuxError):
            raise self.result
        return self.result

    async def create_shell_session(self, name, directory, theme=None):
        return await self.create_session(name, theme, start_directory=directory)


class CopyingFakeTmux(FakeTmux):
    def __init__(self, result: CreatedSession | Exception) -> None:
        super().__init__([[]])
        self.result = result
        self.copy_calls: list[tuple[str, str, str | None]] = []

    async def copy_session(
        self,
        source_name: str,
        source_id: str,
        theme: str | None = None,
    ) -> CreatedSession:
        self.copy_calls.append((source_name, source_id, theme))
        if isinstance(self.result, Exception):
            raise self.result
        return self.result


class TerminatingFakeTmux(FakeTmux):
    def __init__(
        self,
        sessions: list[Session] | TmuxError,
        result: TmuxError | None = None,
    ) -> None:
        super().__init__([sessions])
        self.result = result
        self.terminate_calls: list[tuple[str, int, int, int]] = []

    async def terminate_session(
        self,
        session_id: str,
        session_created: int,
        server_started: int,
        server_pid: int,
    ) -> None:
        self.terminate_calls.append(
            (session_id, session_created, server_started, server_pid)
        )
        if self.result is not None:
            raise self.result


class RenamingFakeTmux(FakeTmux):
    def __init__(
        self,
        sessions: list[Session] | TmuxError,
        result: str | TmuxError | None = None,
    ) -> None:
        super().__init__([sessions])
        self.result = result
        self.rename_calls: list[tuple[str, str]] = []
        self.rename_session_ids: list[str | None] = []

    async def rename_session(
        self,
        current_name: str,
        new_name: str,
        *,
        session_id: str | None = None,
    ) -> str:
        self.rename_calls.append((current_name, new_name))
        self.rename_session_ids.append(session_id)
        if isinstance(self.result, TmuxError):
            raise self.result
        return self.result or new_name


class ObservableLock(asyncio.Lock):
    def __init__(self) -> None:
        super().__init__()
        self.waiting = asyncio.Event()

    async def acquire(self) -> Literal[True]:
        if self.locked():
            self.waiting.set()
        return await super().acquire()


class OverlappingRenamingFakeTmux(TmuxClient):
    def __init__(self, sessions: list[Session]) -> None:
        self._sessions = {session.name: session for session in sessions}
        self.list_calls = 0
        self.rename_calls: list[tuple[str, str]] = []
        self.first_tmux_mutated = asyncio.Event()
        self.release_first_rename = asyncio.Event()

    async def list_sessions(self) -> list[Session]:
        self.list_calls += 1
        return list(self._sessions.values())

    async def rename_session(
        self,
        current_name: str,
        new_name: str,
        *,
        session_id: str | None = None,
    ) -> str:
        del session_id
        self.rename_calls.append((current_name, new_name))
        if current_name not in self._sessions:
            raise TmuxError(f"tmux session not found: {current_name}")
        if new_name in self._sessions:
            raise TmuxError(f"duplicate session: {new_name}")

        session = self._sessions.pop(current_name)
        session.name = new_name
        self._sessions[new_name] = session
        if current_name == "A":
            self.first_tmux_mutated.set()
            await self.release_first_rename.wait()
        return new_name


class FakeAgentStateDetector(AgentStateDetector):
    def __init__(self, snapshots: list[dict[str, AgentState]]) -> None:
        self._snapshots = iter(snapshots)
        self._last_snapshot: dict[str, AgentState] = {}

    async def detect_sessions(
        self, tmux: TmuxClient, sessions: list[Session]
    ) -> dict[str, AgentState]:
        del tmux
        try:
            self._last_snapshot = next(self._snapshots)
        except StopIteration:
            pass
        return {session.name: self._last_snapshot[session.name] for session in sessions}


def sequence_clock(*values: float) -> Callable[[], float]:
    iterator = iter(values)
    return lambda: next(iterator)


async def read_sse_record(response: ClientResponse) -> str:
    record = await asyncio.wait_for(response.content.readuntil(b"\n\n"), timeout=1)
    return record.decode("utf-8")


async def wait_until(predicate: Callable[[], bool], timeout: float = 1) -> None:
    deadline = asyncio.get_running_loop().time() + timeout
    while not predicate():
        if asyncio.get_running_loop().time() >= deadline:
            raise AssertionError("condition was not met before timeout")
        await asyncio.sleep(0.005)


def event_payload(record: str) -> dict:
    lines = record.rstrip().splitlines()
    assert lines[0] == "event: sessions"
    assert lines[1].startswith("data: ")
    return json.loads(lines[1].removeprefix("data: "))


def callback_event_payload(record: str) -> dict:
    lines = record.rstrip().splitlines()
    assert lines[0] == "event: callbacks"
    assert lines[1].startswith("data: ")
    return json.loads(lines[1].removeprefix("data: "))


@pytest.mark.asyncio
async def test_create_session_api_returns_created_native_name():
    tmux = CreatingFakeTmux(CreatedSession("muxdeck-abc123def456", "$12"))
    client = TestClient(TestServer(create_app(tmux=tmux, base_path="")))

    try:
        await client.start_server()
        response = await client.post("/api/sessions", json={})

        assert response.status == 201
        assert await response.json() == {
            "session": "muxdeck-abc123def456",
            "sessionId": "$12",
            "launchMode": "default",
        }
        assert tmux.create_calls == [None]
        assert tmux.create_theme_calls == [None]
        assert tmux.create_directory_calls == [None]
    finally:
        await client.close()


@pytest.mark.asyncio
async def test_create_session_api_preserves_a_requested_native_name():
    requested_name = "  work/name #1  "
    tmux = CreatingFakeTmux(CreatedSession(requested_name, "$13"))
    client = TestClient(TestServer(create_app(tmux=tmux, base_path="")))

    try:
        await client.start_server()
        response = await client.post("/api/sessions", json={"name": requested_name})

        assert response.status == 201
        assert await response.json() == {
            "session": requested_name,
            "sessionId": "$13",
            "launchMode": "default",
        }
        assert tmux.create_calls == [requested_name]
        assert tmux.create_theme_calls == [None]
        assert tmux.create_directory_calls == [None]
    finally:
        await client.close()


@pytest.mark.parametrize(("theme", "session_id"), [("dark", "$14"), ("light", "$15")])
@pytest.mark.asyncio
async def test_create_session_api_passes_the_requested_theme(
    theme: str, session_id: str
):
    tmux = CreatingFakeTmux(CreatedSession("themed-work", session_id))
    client = TestClient(TestServer(create_app(tmux=tmux, base_path="")))

    try:
        await client.start_server()
        response = await client.post(
            "/api/sessions", json={"name": "themed-work", "theme": theme}
        )

        assert response.status == 201
        assert await response.json() == {
            "session": "themed-work",
            "sessionId": session_id,
            "launchMode": "default",
        }
        assert tmux.create_calls == ["themed-work"]
        assert tmux.create_theme_calls == [theme]
        assert tmux.create_directory_calls == [None]
    finally:
        await client.close()


@pytest.mark.asyncio
async def test_create_session_api_passes_an_exact_working_directory(tmp_path):
    working_directory = tmp_path / "project one"
    working_directory.mkdir()
    tmux = CreatingFakeTmux(CreatedSession("directory-work", "$16"))
    client = TestClient(TestServer(create_app(tmux=tmux, base_path="")))

    try:
        await client.start_server()
        response = await client.post(
            "/api/sessions",
            json={"name": "directory-work", "directory": str(working_directory)},
        )

        assert response.status == 201
        assert await response.json() == {
            "session": "directory-work",
            "sessionId": "$16",
            "launchMode": "default",
        }
        assert tmux.create_calls == ["directory-work"]
        assert tmux.create_theme_calls == [None]
        assert tmux.create_directory_calls == [str(working_directory)]
    finally:
        await client.close()


@pytest.mark.asyncio
async def test_create_session_api_rejects_invalid_bodies_and_fields(tmp_path):
    tmux = CreatingFakeTmux(CreatedSession("unused", "$14"))
    client = TestClient(TestServer(create_app(tmux=tmux, base_path="")))

    try:
        await client.start_server()

        malformed = await client.post(
            "/api/sessions",
            data="{",
            headers={"Content-Type": "application/json"},
        )
        assert malformed.status == 400
        assert await malformed.json() == {"error": "request body must be JSON"}

        non_object = await client.post("/api/sessions", json=[])
        assert non_object.status == 400
        assert await non_object.json() == {"error": "request body must be an object"}

        unknown = await client.post(
            "/api/sessions", json={"name": "work", "launch": "shell"}
        )
        assert unknown.status == 400
        assert await unknown.json() == {"error": "unknown field: launch"}

        for value in (None, 7, True, []):
            wrong_type = await client.post("/api/sessions", json={"name": value})
            assert wrong_type.status == 400
            assert await wrong_type.json() == {"error": "name must be a string"}

        for value in (None, 7, True, []):
            wrong_type = await client.post("/api/sessions", json={"theme": value})
            assert wrong_type.status == 400
            assert await wrong_type.json() == {"error": "theme must be a string"}

        for theme in ("", "auto", "Dark", "groknight"):
            invalid_theme = await client.post("/api/sessions", json={"theme": theme})
            assert invalid_theme.status == 400
            assert await invalid_theme.json() == {
                "error": "theme must be dark or light"
            }

        for value in (None, 7, True, []):
            wrong_type = await client.post(
                "/api/sessions", json={"directory": value}
            )
            assert wrong_type.status == 400
            assert await wrong_type.json() == {
                "error": "directory must be a string"
            }

        regular_file = tmp_path / "README.md"
        regular_file.write_text("not a directory", encoding="utf-8")
        invalid_directories = {
            "": "working directory is required",
            "relative/project": "working directory must be an absolute path",
            "/tmp/line\nbreak": "working directory cannot contain control characters",
            str(tmp_path / "missing"): "working directory does not exist",
            str(regular_file): "working directory is not a directory",
        }
        for directory, message in invalid_directories.items():
            invalid = await client.post(
                "/api/sessions", json={"directory": directory}
            )
            assert invalid.status == 400
            assert await invalid.json() == {"error": message}

        invalid_names = {
            "": "session name is required",
            "   ": "session name is required",
            "bad:name": "session name cannot contain ':' or '.'",
            "bad.name": "session name cannot contain ':' or '.'",
            "bad\\name": "session name cannot contain '\\'",
            "bad;": "session name cannot end with ';'",
            "line\nbreak": "session name cannot contain control characters",
            "left\u2028right": "session name cannot contain Unicode line separators",
            "\ud800": "session name contains invalid Unicode",
            "x" * 257: "session name must be 256 characters or fewer",
        }
        for name, message in invalid_names.items():
            invalid = await client.post("/api/sessions", json={"name": name})
            assert invalid.status == 400
            assert await invalid.json() == {"error": message}

        assert tmux.create_calls == []
        assert tmux.create_theme_calls == []
        assert tmux.create_directory_calls == []
    finally:
        await client.close()


@pytest.mark.asyncio
async def test_create_session_api_reports_tmux_failures_as_unavailable():
    tmux = CreatingFakeTmux(TmuxError("permission denied", returncode=1))
    client = TestClient(TestServer(create_app(tmux=tmux, base_path="")))

    try:
        await client.start_server()
        response = await client.post("/api/sessions", json={})

        assert response.status == 503
        assert await response.json() == {"error": "permission denied"}
        assert tmux.create_calls == [None]
        assert tmux.create_theme_calls == [None]
    finally:
        await client.close()


@pytest.mark.asyncio
async def test_create_session_api_reports_an_atomic_name_conflict():
    tmux = CreatingFakeTmux(TmuxError("duplicate session: existing", returncode=1))
    client = TestClient(TestServer(create_app(tmux=tmux, base_path="")))

    try:
        await client.start_server()
        response = await client.post("/api/sessions", json={"name": "existing"})

        assert response.status == 409
        assert await response.json() == {"error": "duplicate session: existing"}
        assert tmux.create_calls == ["existing"]
        assert tmux.create_theme_calls == [None]
    finally:
        await client.close()


@pytest.mark.asyncio
async def test_copy_session_api_preserves_the_source_identity_and_theme():
    source_name = "work/name #1"
    tmux = CopyingFakeTmux(CreatedSession(f"{source_name}_2", "$18"))
    client = TestClient(TestServer(create_app(tmux=tmux, base_path="")))

    try:
        await client.start_server()
        response = await client.post(
            f"/api/sessions/{quote(source_name, safe='')}/copy",
            json={"sessionId": "$7", "theme": "light"},
        )

        assert response.status == 201
        assert await response.json() == {
            "session": f"{source_name}_2",
            "sessionId": "$18",
        }
        assert tmux.copy_calls == [(source_name, "$7", "light")]
    finally:
        await client.close()


@pytest.mark.asyncio
async def test_copy_session_api_rejects_invalid_bodies_without_calling_tmux():
    tmux = CopyingFakeTmux(CreatedSession("unused_1", "$18"))
    client = TestClient(TestServer(create_app(tmux=tmux, base_path="")))

    try:
        await client.start_server()
        malformed = await client.post(
            "/api/sessions/work/copy",
            data="{",
            headers={"Content-Type": "application/json"},
        )
        assert malformed.status == 400
        assert await malformed.json() == {"error": "request body must be JSON"}

        for body, message in [
            ([], "request body must be an object"),
            ({}, "sessionId is required"),
            ({"sessionId": 7}, "sessionId must be a string"),
            ({"sessionId": "7"}, "invalid tmux session id"),
            ({"sessionId": "$7", "theme": "auto"}, "theme must be dark or light"),
            ({"sessionId": "$7", "extra": True}, "unknown field: extra"),
        ]:
            response = await client.post("/api/sessions/work/copy", json=body)
            assert response.status == 400
            assert await response.json() == {"error": message}

        assert tmux.copy_calls == []
    finally:
        await client.close()


@pytest.mark.parametrize(
    ("error", "status"),
    [
        (TmuxSessionNotFoundError("tmux session not found: work"), 404),
        (
            TmuxSessionIdentityChangedError("tmux session identity changed"),
            409,
        ),
        (TmuxError("permission denied", returncode=1), 503),
    ],
)
@pytest.mark.asyncio
async def test_copy_session_api_maps_tmux_failures(error: Exception, status: int):
    tmux = CopyingFakeTmux(error)
    client = TestClient(TestServer(create_app(tmux=tmux, base_path="")))

    try:
        await client.start_server()
        response = await client.post(
            "/api/sessions/work/copy",
            json={"sessionId": "$7"},
        )

        assert response.status == status
        assert await response.json() == {"error": str(error)}
        assert tmux.copy_calls == [("work", "$7", None)]
    finally:
        await client.close()


@pytest.mark.asyncio
async def test_sessions_api_lists_missing_recovery_metadata_as_reference_only(tmp_path):
    registry = SessionRegistry(tmp_path / "sessions.sqlite3", id_factory=lambda: "saved-id")
    saved = add_active_pane(make_session("saved-work"), str(tmp_path))
    registry.reconcile(
        [saved],
        {"saved-work": AgentReference("codex", "agent-reference-id")},
        observed_at=100,
    )
    tmux = FakeTmux([[]])
    client = TestClient(TestServer(create_app(
        tmux=tmux,
        session_registry=registry,
        base_path="",
    )))

    try:
        await client.start_server()
        response = await client.get("/api/sessions")

        assert response.status == 200
        payload = await response.json()
        assert payload["sessions"] == []
        assert payload["recoverableSessions"] == [{
            "id": "saved-id",
            "name": "saved-work",
            "directory": str(tmp_path),
            "agentType": "codex",
            "agentSessionId": "agent-reference-id",
            "firstSeenAt": 100,
            "lastSeenAt": 100,
            "directoryAvailable": True,
        }]
        assert tmux.list_calls == 1
    finally:
        await client.close()


@pytest.mark.asyncio
async def test_recreate_session_api_starts_only_a_fresh_shell_at_saved_cwd(tmp_path):
    registry = SessionRegistry(tmp_path / "sessions.sqlite3", id_factory=lambda: "saved-id")
    saved = add_active_pane(make_session("saved-work"), str(tmp_path))
    registry.reconcile(
        [saved],
        {"saved-work": AgentReference("codex", "agent-reference-id")},
        observed_at=100,
    )
    tmux = CreatingFakeTmux(CreatedSession("saved-work", "$new"))
    client = TestClient(TestServer(create_app(
        tmux=tmux,
        session_registry=registry,
        base_path="",
    )))

    try:
        await client.start_server()
        response = await client.post(
            "/api/recoverable-sessions/saved-id/recreate",
            json={},
        )

        assert response.status == 201
        assert await response.json() == {
            "session": "saved-work",
            "sessionId": "$new",
        }
        assert tmux.create_calls == ["saved-work"]
        assert tmux.create_directory_calls == [str(tmp_path)]
        assert tmux.create_theme_calls == [None]
        # Captured agent data remains reference metadata; no resume command is
        # accepted by or sent through this endpoint.
        recovered = registry.get_recoverable("saved-id")
        assert recovered.agent_type == "codex"
        assert recovered.agent_session_id == "agent-reference-id"
    finally:
        await client.close()


@pytest.mark.asyncio
async def test_recreate_session_api_refuses_name_and_directory_conflicts(tmp_path):
    missing_directory = tmp_path / "gone"
    missing_registry = SessionRegistry(
        tmp_path / "missing.sqlite3",
        id_factory=lambda: "missing-id",
    )
    missing_registry.record_created(
        CreatedSession("missing-work", "$old"),
        str(missing_directory),
    )
    missing_tmux = CreatingFakeTmux(CreatedSession("missing-work", "$new"))
    missing_client = TestClient(TestServer(create_app(
        tmux=missing_tmux,
        session_registry=missing_registry,
        base_path="",
    )))

    try:
        await missing_client.start_server()
        unavailable = await missing_client.post(
            "/api/recoverable-sessions/missing-id/recreate",
            json={},
        )
        assert unavailable.status == 409
        assert (await unavailable.json())["error"].startswith(
            "saved working directory is unavailable:"
        )
        assert missing_tmux.create_calls == []
    finally:
        await missing_client.close()

    conflict_registry = SessionRegistry(
        tmp_path / "conflict.sqlite3",
        id_factory=lambda: "conflict-id",
    )
    conflict_registry.record_created(
        CreatedSession("existing", "$old"),
        str(tmp_path),
    )
    conflict_tmux = CreatingFakeTmux(CreatedSession("existing", "$new"))
    conflict_tmux._snapshots = iter([[make_session("existing")]])
    conflict_client = TestClient(TestServer(create_app(
        tmux=conflict_tmux,
        session_registry=conflict_registry,
        base_path="",
    )))

    try:
        await conflict_client.start_server()
        conflict = await conflict_client.post(
            "/api/recoverable-sessions/conflict-id/recreate",
            json={},
        )
        assert conflict.status == 409
        assert await conflict.json() == {
            "error": "tmux session already exists: existing"
        }
        assert conflict_tmux.create_calls == []
    finally:
        await conflict_client.close()


@pytest.mark.asyncio
async def test_forget_recoverable_session_removes_registry_and_workspace_references(tmp_path):
    registry = SessionRegistry(tmp_path / "sessions.sqlite3", id_factory=lambda: "saved-id")
    registry.record_created(CreatedSession("saved-work", "$old"), str(tmp_path))
    workspaces = WorkspaceStore(tmp_path / "workspaces.json", id_factory=lambda: "project")
    workspaces.create_workspace(
        name="Project",
        tabs=["saved-work", "other"],
        active_session="saved-work",
        callback_sessions=["saved-work"],
    )
    tmux = FakeTmux([[]])
    application = create_app(
        tmux=tmux,
        session_registry=registry,
        workspaces=workspaces,
        base_path="",
    )
    workspace_broker = application[WORKSPACE_STREAM_BROKER_KEY]
    callback_broker = application[CALLBACK_STREAM_BROKER_KEY]
    client = TestClient(TestServer(application))

    try:
        await client.start_server()
        workspace_queue = await workspace_broker.subscribe(
            "project", workspaces.get_workspace("project"),
            workspaces.get_global_callback_sessions(),
        )
        callback_queue = await callback_broker.subscribe()
        await workspace_queue.get()
        await callback_queue.get()
        response = await client.delete("/api/recoverable-sessions/saved-id")

        assert response.status == 200
        forgotten = await response.json()
        assert isinstance(forgotten["undoToken"], str)
        assert 29_000 <= forgotten["expiresAt"] - int(app_module.time.time() * 1000) <= 30_000
        with pytest.raises(RecoveryRecordNotFoundError):
            registry.get_recoverable("saved-id")
        assert workspaces.get_workspace("project")["tabs"] == ["other"]
        assert workspaces.get_workspace("project").get("callbackSessions", []) == []
        assert json.loads(workspace_queue.get_nowait())["workspace"] == (
            workspaces.get_workspace("project")
        )
        assert json.loads(callback_queue.get_nowait())["callbackSessions"] == []
        assert tmux.list_calls == 1

        repeated = await client.delete("/api/recoverable-sessions/saved-id")
        assert repeated.status == 404
        assert workspace_queue.empty()
        assert callback_queue.empty()
    finally:
        await client.close()


@pytest.mark.asyncio
async def test_forget_undo_restores_identity_and_workspace_and_publishes_changes(tmp_path):
    registry = SessionRegistry(tmp_path / "sessions.sqlite3", id_factory=lambda: "saved-id")
    registry.record_created(CreatedSession("saved-work", "$old"), str(tmp_path))
    original_record = registry.get_recoverable("saved-id")
    workspaces = WorkspaceStore(tmp_path / "workspaces.json", id_factory=lambda: "project")
    workspaces.create_workspace(
        name="Project", tabs=["first", "saved-work", "last"],
        active_session="saved-work", callback_sessions=["saved-work"],
        separators=["saved-work"],
    )
    tmux = FakeTmux([[]])
    application = create_app(tmux=tmux, session_registry=registry, workspaces=workspaces, base_path="/console")
    client = TestClient(TestServer(application))
    try:
        await client.start_server()
        forgotten_response = await client.delete("/console/api/recoverable-sessions/saved-id")
        assert forgotten_response.status == 200
        forgotten = await forgotten_response.json()
        queue = await application[WORKSPACE_STREAM_BROKER_KEY].subscribe(
            "project", workspaces.get_workspace("project"),
            workspaces.get_global_callback_sessions(),
        )
        await queue.get()
        # An unrelated edit while the toast is visible must survive Undo.
        workspaces.update_workspace("project", name="Renamed project", update_name=True)
        undo_response = await client.post(
            "/console/api/recoverable-sessions/saved-id/undo-forget",
            json={"undoToken": forgotten["undoToken"]},
        )
        assert undo_response.status == 200
        restored = await undo_response.json()
        assert registry.get_recoverable("saved-id") == original_record
        assert restored["recovery"] == original_record.to_dict()
        assert restored["workspaces"] == [workspaces.get_workspace("project")]
        assert restored["workspaces"][0]["tabs"] == ["first", "saved-work", "last"]
        assert restored["workspaces"][0]["separators"] == ["saved-work"]
        assert restored["workspaces"][0]["name"] == "Renamed project"
        assert json.loads(queue.get_nowait())["workspace"] == restored["workspaces"][0]
        repeated = await client.post(
            "/console/api/recoverable-sessions/saved-id/undo-forget",
            json={"undoToken": forgotten["undoToken"]},
        )
        assert repeated.status == 404
        assert tmux.list_calls == 2
    finally:
        await client.close()


@pytest.mark.asyncio
async def test_forget_undo_expires_and_cannot_resurrect_the_record(tmp_path, monkeypatch):
    monkeypatch.setattr(app_module, "FORGET_UNDO_SECONDS", 0.02)
    registry = SessionRegistry(tmp_path / "sessions.sqlite3", id_factory=lambda: "saved-id")
    registry.record_created(CreatedSession("saved-work", "$old"), str(tmp_path))
    workspaces = WorkspaceStore(tmp_path / "workspaces.json", id_factory=lambda: "project")
    workspaces.create_workspace(name="Project", tabs=["saved-work"], active_session="saved-work")
    tmux = FakeTmux([[]])
    client = TestClient(TestServer(create_app(
        tmux=tmux, session_registry=registry, workspaces=workspaces, base_path="",
    )))
    try:
        await client.start_server()
        response = await client.delete("/api/recoverable-sessions/saved-id")
        forgotten = await response.json()
        await asyncio.sleep(0.03)
        response = await client.post(
            "/api/recoverable-sessions/saved-id/undo-forget",
            json={"undoToken": forgotten["undoToken"]},
        )
        assert response.status == 410
        with pytest.raises(RecoveryRecordNotFoundError):
            registry.get_recoverable("saved-id")
        assert workspaces.get_workspace("project")["tabs"] == []
        assert tmux.list_calls == 1
    finally:
        await client.close()


@pytest.mark.asyncio
async def test_forget_undo_rejects_reused_live_name_without_consuming_token(tmp_path):
    registry = SessionRegistry(tmp_path / "sessions.sqlite3", id_factory=lambda: "saved-id")
    registry.record_created(CreatedSession("saved-work", "$old"), str(tmp_path))
    workspaces = WorkspaceStore(tmp_path / "workspaces.json", id_factory=lambda: "project")
    workspaces.create_workspace(name="Project", tabs=["saved-work"], active_session="saved-work")
    tmux = FakeTmux([[], [make_session("saved-work")], []])
    client = TestClient(TestServer(create_app(
        tmux=tmux, session_registry=registry, workspaces=workspaces, base_path="",
    )))
    try:
        await client.start_server()
        response = await client.delete("/api/recoverable-sessions/saved-id")
        forgotten = await response.json()
        undo_url = "/api/recoverable-sessions/saved-id/undo-forget"
        payload = {"undoToken": forgotten["undoToken"]}
        response = await client.post(undo_url, json=payload)
        assert response.status == 409
        assert workspaces.get_workspace("project")["tabs"] == []
        response = await client.post(undo_url, json=payload)
        assert response.status == 200
        assert workspaces.get_workspace("project")["tabs"] == ["saved-work"]
    finally:
        await client.close()


@pytest.mark.asyncio
@pytest.mark.parametrize("payload", [None, [], {}, {"undoToken": ""}, {"undoToken": True}, {"undoToken": "a", "extra": 1}])
async def test_forget_undo_validates_request(tmp_path, payload):
    registry = SessionRegistry(tmp_path / "sessions.sqlite3")
    client = TestClient(TestServer(create_app(
        tmux=FakeTmux([[]]), session_registry=registry,
        workspaces=WorkspaceStore(tmp_path / "workspaces.json"), base_path="",
    )))
    try:
        await client.start_server()
        response = await client.post(
            "/api/recoverable-sessions/saved-id/undo-forget", json=payload,
        )
        assert response.status == 400
    finally:
        await client.close()


@pytest.mark.asyncio
async def test_forget_workspace_write_failure_restores_registry(tmp_path, monkeypatch):
    registry = SessionRegistry(tmp_path / "sessions.sqlite3", id_factory=lambda: "saved-id")
    original_record = registry.record_created(CreatedSession("saved-work", "$old"), str(tmp_path))
    workspaces = WorkspaceStore(tmp_path / "workspaces.json", id_factory=lambda: "project")
    original_workspace = workspaces.create_workspace(
        name="Project", tabs=["saved-work"], active_session="saved-work",
    )

    def fail_write(*_args, **_kwargs):
        raise OSError("disk full")

    monkeypatch.setattr(workspaces, "_persist", fail_write)
    client = TestClient(TestServer(create_app(
        tmux=FakeTmux([[]]), session_registry=registry, workspaces=workspaces, base_path="",
    )))
    try:
        await client.start_server()
        response = await client.delete("/api/recoverable-sessions/saved-id")
        assert response.status == 503
        assert registry.get_recoverable("saved-id") == original_record
        assert workspaces.get_workspace("project") == original_workspace
    finally:
        await client.close()


@pytest.mark.asyncio
@pytest.mark.parametrize("error", [OSError("disk full"), ValueError("workspace tabs are full")])
async def test_forget_undo_failure_rolls_back_registry_and_allows_retry(tmp_path, monkeypatch, error):
    registry = SessionRegistry(tmp_path / "sessions.sqlite3", id_factory=lambda: "saved-id")
    registry.record_created(CreatedSession("saved-work", "$old"), str(tmp_path))
    workspaces = WorkspaceStore(tmp_path / "workspaces.json", id_factory=lambda: "project")
    workspaces.create_workspace(name="Project", tabs=["saved-work"], active_session="saved-work")
    client = TestClient(TestServer(create_app(
        tmux=FakeTmux([[]]), session_registry=registry, workspaces=workspaces, base_path="",
    )))
    try:
        await client.start_server()
        response = await client.delete("/api/recoverable-sessions/saved-id")
        forgotten = await response.json()
        restore = workspaces.restore_forgotten_session

        def fail_restore(_snapshot):
            raise error

        monkeypatch.setattr(workspaces, "restore_forgotten_session", fail_restore)
        undo_url = "/api/recoverable-sessions/saved-id/undo-forget"
        payload = {"undoToken": forgotten["undoToken"]}
        response = await client.post(undo_url, json=payload)
        assert response.status == (503 if isinstance(error, OSError) else 409)
        with pytest.raises(RecoveryRecordNotFoundError):
            registry.get_recoverable("saved-id")
        assert workspaces.get_workspace("project")["tabs"] == []
        monkeypatch.setattr(workspaces, "restore_forgotten_session", restore)
        response = await client.post(undo_url, json=payload)
        assert response.status == 200
        assert workspaces.get_workspace("project")["tabs"] == ["saved-work"]
    finally:
        await client.close()


@pytest.mark.asyncio
async def test_terminate_session_api_uses_the_exact_stable_id():
    session_name = "agent one"
    tmux = TerminatingFakeTmux([make_session(session_name)])
    client = TestClient(TestServer(create_app(tmux=tmux, base_path="")))

    try:
        await client.start_server()
        response = await client.delete(
            f"/api/sessions/{quote(session_name, safe='')}",
            json=termination_payload(),
        )

        assert response.status == 204
        assert await response.read() == b""
        assert tmux.terminate_calls == [
            ("$1", SESSION_CREATED, SERVER_STARTED, SERVER_PID)
        ]
    finally:
        await client.close()


@pytest.mark.asyncio
async def test_terminate_session_api_marks_the_exact_identity_nonrecoverable(tmp_path):
    live = add_active_pane(make_session("intentional-end"), str(tmp_path))
    registry = SessionRegistry(tmp_path / "sessions.sqlite3")
    registry.reconcile([live], observed_at=100)
    tmux = TerminatingFakeTmux([live])
    client = TestClient(TestServer(create_app(
        tmux=tmux,
        session_registry=registry,
        base_path="",
    )))

    try:
        await client.start_server()
        response = await client.delete(
            "/api/sessions/intentional-end",
            json=termination_payload(),
        )

        assert response.status == 204
        assert registry.reconcile([], observed_at=110) == []
    finally:
        await client.close()


@pytest.mark.asyncio
async def test_failed_termination_keeps_the_session_recoverable(tmp_path):
    live = add_active_pane(make_session("failed-end"), str(tmp_path))
    registry = SessionRegistry(tmp_path / "sessions.sqlite3")
    registry.reconcile([live], observed_at=100)
    tmux = TerminatingFakeTmux([live], TmuxError("tmux unavailable"))
    client = TestClient(TestServer(create_app(
        tmux=tmux,
        session_registry=registry,
        base_path="",
    )))

    try:
        await client.start_server()
        response = await client.delete(
            "/api/sessions/failed-end",
            json=termination_payload(),
        )

        assert response.status == 503
        assert registry.reconcile([], observed_at=110)[0].name == "failed-end"
    finally:
        await client.close()


@pytest.mark.asyncio
@pytest.mark.parametrize(("method", "suffix"), [("DELETE", ""), ("POST", "/pre-archive")])
async def test_terminate_session_api_validates_the_exact_payload_and_path(method, suffix):
    tmux = TerminatingFakeTmux([make_session("agent-one")])
    client = TestClient(TestServer(create_app(tmux=tmux, base_path="")))

    try:
        await client.start_server()
        malformed = await client.request(method,
            f"/api/sessions/agent-one{suffix}",
            data="{",
            headers={"Content-Type": "application/json"},
        )
        assert malformed.status == 400
        assert await malformed.json() == {"error": "request body must be JSON"}

        invalid_payloads = [
            ([], "request body must be an object"),
            ({}, "sessionId is required"),
            ({"sessionId": "$1"}, "sessionCreated is required"),
            (
                {"sessionId": "$1", "sessionCreated": SESSION_CREATED},
                "serverStarted is required",
            ),
            (
                {
                    "sessionId": "$1",
                    "sessionCreated": SESSION_CREATED,
                    "serverStarted": SERVER_STARTED,
                },
                "serverPid is required",
            ),
            (
                {
                    **termination_payload(),
                    "force": True,
                },
                "unknown field: force",
            ),
            (
                termination_payload(session_id=1),
                "sessionId must be a string",
            ),
        ]
        for payload, message in invalid_payloads:
            response = await client.request(method,
                f"/api/sessions/agent-one{suffix}", json=payload
            )
            assert response.status == 400
            assert await response.json() == {"error": message}

        for session_id in ("", "7", "$", "$7x", " $$7"):
            response = await client.request(method,
                f"/api/sessions/agent-one{suffix}",
                json=termination_payload(session_id=session_id),
            )
            assert response.status == 400
            assert await response.json() == {"error": "invalid tmux session id"}

        for session_created in (None, True, 0, -1, 1.5, "1700000000"):
            response = await client.request(method,
                f"/api/sessions/agent-one{suffix}",
                json=termination_payload(session_created=session_created),
            )
            assert response.status == 400
            assert await response.json() == {
                "error": "sessionCreated must be a positive integer"
            }

        for server_started in (None, True, 0, -1, 1.5, "1699999900"):
            response = await client.request(method,
                f"/api/sessions/agent-one{suffix}",
                json=termination_payload(server_started=server_started),
            )
            assert response.status == 400
            assert await response.json() == {
                "error": "serverStarted must be a positive integer"
            }

        for server_pid in (None, True, 0, -1, 1.5, "4242"):
            response = await client.request(method,
                f"/api/sessions/agent-one{suffix}",
                json=termination_payload(server_pid=server_pid),
            )
            assert response.status == 400
            assert await response.json() == {
                "error": "serverPid must be a positive integer"
            }

        invalid_path = await client.request(method,
            f"/api/sessions/invalid.name{suffix}",
            json=termination_payload(),
        )
        assert invalid_path.status == 400
        assert await invalid_path.json() == {
            "error": "session name cannot contain ':' or '.'"
        }
        assert tmux.terminate_calls == []
    finally:
        await client.close()


@pytest.mark.asyncio
async def test_terminate_session_api_accepts_an_already_absent_target():
    tmux = TerminatingFakeTmux([make_recreated_session("other")])
    client = TestClient(TestServer(create_app(tmux=tmux, base_path="")))

    try:
        await client.start_server()
        response = await client.delete(
            "/api/sessions/missing",
            json=termination_payload(),
        )

        assert response.status == 204
        assert await response.read() == b""
        assert tmux.terminate_calls == []
    finally:
        await client.close()


@pytest.mark.asyncio
@pytest.mark.parametrize(("method", "suffix"), [("DELETE", ""), ("POST", "/pre-archive")])
async def test_terminate_session_api_rejects_the_exact_identity_under_a_new_name(method, suffix):
    tmux = TerminatingFakeTmux([make_session("renamed-agent")])
    client = TestClient(TestServer(create_app(tmux=tmux, base_path="")))

    try:
        await client.start_server()
        response = await client.request(method,
            f"/api/sessions/old-name{suffix}",
            json=termination_payload(),
        )

        assert response.status == 409
        assert await response.json() == {
            "error": "tmux session identity changed; refresh before terminating it"
        }
        assert tmux.terminate_calls == []
    finally:
        await client.close()


@pytest.mark.asyncio
@pytest.mark.parametrize(("method", "suffix"), [("DELETE", ""), ("POST", "/pre-archive")])
async def test_terminate_session_api_rejects_a_recreated_same_name_session(method, suffix):
    tmux = TerminatingFakeTmux([make_recreated_session("agent-one")])
    client = TestClient(TestServer(create_app(tmux=tmux, base_path="")))

    try:
        await client.start_server()
        response = await client.request(method,
            f"/api/sessions/agent-one{suffix}",
            json=termination_payload(),
        )

        assert response.status == 409
        assert await response.json() == {
            "error": (
                "tmux session identity changed; refresh before terminating it"
            )
        }
        assert tmux.terminate_calls == []
    finally:
        await client.close()


@pytest.mark.parametrize(
    ("field", "replacement"),
    [
        ("created", SESSION_CREATED + 1),
        ("server_started", SERVER_STARTED + 1),
        ("server_pid", SERVER_PID + 1),
    ],
)
@pytest.mark.asyncio
@pytest.mark.parametrize(("method", "suffix"), [("DELETE", ""), ("POST", "/pre-archive")])
async def test_terminate_session_api_rejects_each_reused_identity_component(
    method, suffix, field: str,
    replacement: int,
):
    recreated = make_session("agent-one")
    setattr(recreated, field, replacement)
    tmux = TerminatingFakeTmux([recreated])
    client = TestClient(TestServer(create_app(tmux=tmux, base_path="")))

    try:
        await client.start_server()
        response = await client.request(method,
            f"/api/sessions/agent-one{suffix}",
            json=termination_payload(),
        )

        assert response.status == 409
        assert await response.json() == {
            "error": "tmux session identity changed; refresh before terminating it"
        }
        assert tmux.terminate_calls == []
    finally:
        await client.close()


@pytest.mark.parametrize(
    ("sessions", "terminate_error", "message", "expected_calls"),
    [
        (TmuxError("inventory unavailable"), None, "inventory unavailable", []),
        (
            [make_session("agent-one")],
            TmuxError("kill denied", returncode=1),
            "kill denied",
            [("$1", SESSION_CREATED, SERVER_STARTED, SERVER_PID)],
        ),
    ],
)
@pytest.mark.asyncio
async def test_terminate_session_api_reports_tmux_failures_as_unavailable(
    sessions: list[Session] | TmuxError,
    terminate_error: TmuxError | None,
    message: str,
    expected_calls: list[tuple[str, int, int, int]],
):
    tmux = TerminatingFakeTmux(sessions, terminate_error)
    client = TestClient(TestServer(create_app(tmux=tmux, base_path="")))

    try:
        await client.start_server()
        response = await client.delete(
            "/api/sessions/agent-one", json=termination_payload()
        )

        assert response.status == 503
        assert await response.json() == {"error": message}
        assert tmux.terminate_calls == expected_calls
    finally:
        await client.close()


@pytest.mark.asyncio
@pytest.mark.parametrize(("method", "suffix"), [("DELETE", ""), ("POST", "/pre-archive")])
async def test_terminate_session_api_reports_an_atomic_identity_race_as_conflict(method, suffix):
    tmux = TerminatingFakeTmux(
        [make_session("agent-one")],
        TmuxSessionIdentityChangedError(
            "tmux session identity changed; refresh before terminating it"
        ),
    )
    client = TestClient(TestServer(create_app(tmux=tmux, base_path="")))

    try:
        await client.start_server()
        response = await client.request(method,
            f"/api/sessions/agent-one{suffix}",
            json=termination_payload(),
        )

        assert response.status == 409
        assert await response.json() == {
            "error": "tmux session identity changed; refresh before terminating it"
        }
    finally:
        await client.close()


@pytest.mark.parametrize(
    ("starred", "ignored"),
    [(True, False), (False, True)],
)
@pytest.mark.asyncio
async def test_terminate_session_api_preserves_persistent_session_state(
    tmp_path, starred: bool, ignored: bool
):
    session_name = "agent-one"
    tmux = TerminatingFakeTmux([make_session(session_name)])
    titles_path = tmp_path / "titles.json"
    messages_path = tmp_path / "messages.json"
    workspaces_path = tmp_path / "workspaces.json"
    titles = SessionTitleStore(titles_path)
    messages = SessionMessageStore(
        messages_path,
        clock=lambda: 1_700_000_000,
        id_factory=lambda: "message-id",
    )
    workspaces = WorkspaceStore(
        workspaces_path,
        clock=lambda: 1_700_000_000,
        id_factory=lambda: "workspace-id",
    )
    titles.set_title(session_name, "Human alias")
    titles.set_starred(session_name, starred)
    titles.set_ignored(session_name, ignored)
    titles.set_tags(session_name, ["work", "background"])
    memo = messages.add_message(session_name, "Keep this scratch", state="note")
    workspace = workspaces.create_workspace(
        name="Release room",
        tabs=[session_name],
        active_session=session_name,
    )
    client = TestClient(
        TestServer(
            create_app(
                tmux=tmux,
                titles=titles,
                messages=messages,
                workspaces=workspaces,
                base_path="",
            )
        )
    )

    try:
        await client.start_server()
        response = await client.delete(
            f"/api/sessions/{session_name}", json=termination_payload()
        )

        assert response.status == 204
        reloaded_titles = SessionTitleStore(titles_path)
        assert reloaded_titles.get_title(session_name) == "Human alias"
        assert reloaded_titles.is_starred(session_name) is starred
        assert reloaded_titles.is_ignored(session_name) is ignored
        assert reloaded_titles.get_tags(session_name) == ["work", "background"]
        assert SessionMessageStore(messages_path).list_messages(session_name) == [memo]
        assert WorkspaceStore(workspaces_path).get_workspace("workspace-id") == workspace
    finally:
        await client.close()


@pytest.mark.asyncio
async def test_session_quick_links_api_isolates_live_sessions_and_persists(tmp_path):
    first_name = "agent-#{one}"
    second_name = "agent-two"
    tmux = FakeTmux([[make_session(first_name), make_session(second_name)]])
    path = tmp_path / "workspaces.json"
    workspaces = WorkspaceStore(path)
    client = TestClient(
        TestServer(create_app(tmux=tmux, workspaces=workspaces, base_path=""))
    )
    links = [
        {"id": "trace", "label": "Trace", "url": "https://trace.test/run"}
    ]

    try:
        await client.start_server()
        first_endpoint = f"/api/sessions/{quote(first_name, safe='')}/quick-links"
        response = await client.get(first_endpoint)
        assert response.status == 200
        assert await response.json() == {"links": []}

        response = await client.put(
            first_endpoint,
            json={"links": links},
        )
        assert response.status == 200
        assert await response.json() == {"links": links}
        assert await (
            await client.get(first_endpoint)
        ).json() == {"links": links}
        assert await (
            await client.get(f"/api/sessions/{second_name}/quick-links")
        ).json() == {"links": []}
    finally:
        await client.close()

    reloaded = WorkspaceStore(path)
    assert reloaded.get_session_quick_links(first_name) == links
    assert reloaded.get_session_quick_links(second_name) == []


@pytest.mark.asyncio
async def test_session_quick_links_api_validates_requests_and_live_session(tmp_path):
    session_name = "agent-one"
    tmux = FakeTmux([[make_session(session_name)]])
    client = TestClient(
        TestServer(
            create_app(
                tmux=tmux,
                workspaces=WorkspaceStore(tmp_path / "workspaces.json"),
                base_path="",
            )
        )
    )
    endpoint = f"/api/sessions/{session_name}/quick-links"

    try:
        await client.start_server()
        malformed = await client.put(endpoint, data="{")
        assert malformed.status == 400
        assert await malformed.json() == {"error": "request body must be JSON"}

        invalid_requests = [
            ([], "request body must be an object"),
            ({}, "links is required"),
            ({"links": [], "extra": True}, "unknown field: extra"),
            ({"links": "bad"}, "links must be an array"),
            (
                {
                    "links": [
                        {
                            "id": "bad",
                            "label": "Bad",
                            "url": "javascript:alert(1)",
                        }
                    ]
                },
                "valid HTTP or HTTPS URL",
            ),
        ]
        for payload, message in invalid_requests:
            response = await client.put(endpoint, json=payload)
            assert response.status == 400
            assert message in (await response.json())["error"]

        missing = await client.get("/api/sessions/missing/quick-links")
        assert missing.status == 404
        assert await missing.json() == {"error": "tmux session not found: missing"}
        missing = await client.put(
            "/api/sessions/missing/quick-links",
            json={"links": []},
        )
        assert missing.status == 404
        assert await missing.json() == {"error": "tmux session not found: missing"}

        invalid_name = await client.get(
            f"/api/sessions/{quote('x' * 257, safe='')}/quick-links"
        )
        assert invalid_name.status == 400
        assert "session name must be 256 characters or fewer" in (
            await invalid_name.json()
        )["error"]
    finally:
        await client.close()


@pytest.mark.asyncio
async def test_session_quick_links_api_reports_tmux_and_persistence_failures(
    tmp_path,
    monkeypatch,
):
    unavailable_tmux = FakeTmux(
        [TmuxError("tmux unavailable"), TmuxError("tmux unavailable")]
    )
    unavailable_client = TestClient(
        TestServer(
            create_app(
                tmux=unavailable_tmux,
                workspaces=WorkspaceStore(tmp_path / "unavailable.json"),
                base_path="",
            )
        )
    )
    try:
        await unavailable_client.start_server()
        invalid_response = await unavailable_client.put(
            "/api/sessions/agent-one/quick-links",
            json={"links": "bad"},
        )
        assert invalid_response.status == 400
        assert await invalid_response.json() == {"error": "links must be an array"}
        assert unavailable_tmux.list_calls == 0

        get_response = await unavailable_client.get(
            "/api/sessions/agent-one/quick-links"
        )
        put_response = await unavailable_client.put(
            "/api/sessions/agent-one/quick-links",
            json={"links": []},
        )
        assert get_response.status == 503
        assert await get_response.json() == {"error": "tmux unavailable"}
        assert put_response.status == 503
        assert await put_response.json() == {"error": "tmux unavailable"}
    finally:
        await unavailable_client.close()

    workspaces = WorkspaceStore(tmp_path / "read-only.json")

    def fail_persist(
        _workspaces,
        _session_rename_revision,
        _common_quick_links,
        _session_quick_links,
        _notes,
        _pinned_sessions,
    ):
        raise OSError("read-only filesystem")

    monkeypatch.setattr(workspaces, "_persist", fail_persist)
    persistence_client = TestClient(
        TestServer(
            create_app(
                tmux=FakeTmux([[make_session("agent-one")]]),
                workspaces=workspaces,
                base_path="",
            )
        )
    )
    try:
        await persistence_client.start_server()
        response = await persistence_client.put(
            "/api/sessions/agent-one/quick-links",
            json={
                "links": [
                    {
                        "id": "trace",
                        "label": "Trace",
                        "url": "https://trace.test/run",
                    }
                ]
            },
        )
        assert response.status == 500
        assert await response.json() == {
            "error": "unable to save session quick links"
        }
        assert workspaces.get_session_quick_links("agent-one") == []
    finally:
        await persistence_client.close()


@pytest.mark.asyncio
async def test_session_note_api_isolates_live_sessions_and_persists(tmp_path):
    first_name = "agent-one"
    second_name = "agent-two"
    tmux = FakeTmux([[make_session(first_name), make_session(second_name)]])
    path = tmp_path / "workspaces.json"
    workspaces = WorkspaceStore(path)
    client = TestClient(
        TestServer(create_app(tmux=tmux, workspaces=workspaces, base_path=""))
    )

    try:
        await client.start_server()
        response = await client.get(f"/api/sessions/{first_name}/note")
        assert response.status == 200
        assert await response.json() == note_payload("")

        response = await client.put(
            f"/api/sessions/{first_name}/note",
            json={"note": "Handoff\r\nnext step"},
        )
        assert response.status == 200
        assert await response.json() == note_payload("Handoff\nnext step")
        assert await (
            await client.get(f"/api/sessions/{first_name}/note")
        ).json() == note_payload("Handoff\nnext step")
        assert await (
            await client.get(f"/api/sessions/{second_name}/note")
        ).json() == note_payload("")
    finally:
        await client.close()

    reloaded = WorkspaceStore(path)
    assert reloaded.get_session_note(first_name) == "Handoff\nnext step"
    assert reloaded.get_session_note(second_name) == ""


@pytest.mark.asyncio
async def test_session_note_api_validates_payload_and_live_session(tmp_path):
    session_name = "agent-one"
    tmux = FakeTmux([[make_session(session_name)]])
    workspaces = WorkspaceStore(tmp_path / "workspaces.json")
    client = TestClient(
        TestServer(create_app(tmux=tmux, workspaces=workspaces, base_path=""))
    )
    endpoint = f"/api/sessions/{session_name}/note"

    try:
        await client.start_server()
        malformed = await client.put(endpoint, data="{")
        assert malformed.status == 400
        assert await malformed.json() == {"error": "request body must be JSON"}

        invalid_requests = [
            ([], "request body must be an object"),
            ({}, "note or notebook is required"),
            ({"note": "", "extra": True}, "unknown field: extra"),
            ({"note": 7}, "note must be a string"),
            ({"note": "unsafe\x00note"}, "cannot contain control characters"),
        ]
        for payload, message in invalid_requests:
            response = await client.put(endpoint, json=payload)
            assert response.status == 400
            assert message in (await response.json())["error"]

        missing = await client.get("/api/sessions/missing/note")
        assert missing.status == 404
        assert await missing.json() == {"error": "tmux session not found: missing"}
        missing = await client.put(
            "/api/sessions/missing/note",
            json={"note": "No session"},
        )
        assert missing.status == 404
        assert await missing.json() == {"error": "tmux session not found: missing"}

        invalid_name = await client.get(
            f"/api/sessions/{quote('x' * 257, safe='')}/note"
        )
        assert invalid_name.status == 400
        assert "session name must be 256 characters or fewer" in (
            await invalid_name.json()
        )["error"]
    finally:
        await client.close()


@pytest.mark.asyncio
async def test_session_note_api_reports_tmux_and_persistence_failures(
    tmp_path,
    monkeypatch,
):
    unavailable_tmux = FakeTmux(
        [TmuxError("tmux unavailable"), TmuxError("tmux unavailable")]
    )
    unavailable_client = TestClient(
        TestServer(
            create_app(
                tmux=unavailable_tmux,
                workspaces=WorkspaceStore(tmp_path / "unavailable-notes.json"),
                base_path="",
            )
        )
    )
    try:
        await unavailable_client.start_server()
        invalid = await unavailable_client.put(
            "/api/sessions/agent-one/note",
            json={"note": 7},
        )
        assert invalid.status == 400
        assert unavailable_tmux.list_calls == 0

        get_response = await unavailable_client.get("/api/sessions/agent-one/note")
        put_response = await unavailable_client.put(
            "/api/sessions/agent-one/note",
            json={"note": "Handoff"},
        )
        assert get_response.status == 503
        assert await get_response.json() == {"error": "tmux unavailable"}
        assert put_response.status == 503
        assert await put_response.json() == {"error": "tmux unavailable"}
    finally:
        await unavailable_client.close()

    workspaces = WorkspaceStore(tmp_path / "read-only-notes.json")

    def fail_persist(
        _workspaces,
        _session_rename_revision,
        _common_quick_links,
        _session_quick_links,
        _notes,
        _pinned_sessions,
    ):
        raise OSError("read-only filesystem")

    monkeypatch.setattr(workspaces, "_persist", fail_persist)
    persistence_client = TestClient(
        TestServer(
            create_app(
                tmux=FakeTmux([[make_session("agent-one")]]),
                workspaces=workspaces,
                base_path="",
            )
        )
    )
    try:
        await persistence_client.start_server()
        response = await persistence_client.put(
            "/api/sessions/agent-one/note",
            json={"note": "Handoff"},
        )
        assert response.status == 500
        assert await response.json() == {"error": "unable to save session note"}
        assert workspaces.get_session_note("agent-one") == ""
    finally:
        await persistence_client.close()


@pytest.mark.asyncio
async def test_rename_session_api_renames_tmux_and_migrates_persistent_state(tmp_path):
    old_name = "agent-old"
    new_name = "agent-new"
    tmux = RenamingFakeTmux([make_session(old_name)])
    titles_path = tmp_path / "titles.json"
    messages_path = tmp_path / "messages.json"
    workspaces_path = tmp_path / "workspaces.json"
    titles = SessionTitleStore(titles_path)
    messages = SessionMessageStore(messages_path, id_factory=lambda: "message-id")
    titles.set_title(old_name, "Human alias")
    titles.set_ignored(old_name, True)
    titles.set_tags(old_name, ["work", "urgent"])
    titles.set_title(new_name, "Stale alias")
    titles.set_starred(new_name, True)
    titles.set_tags(new_name, ["blocked"])
    old_message = messages.add_message(old_name, "Continue the task")
    messages.add_message(new_name, "Stale queue")
    workspaces = WorkspaceStore(
        workspaces_path,
        clock=lambda: 1_700_000_000,
        id_factory=lambda: "workspace-id",
    )
    saved_workspace = workspaces.create_workspace(
        name="Project",
        tabs=[old_name, "other", new_name],
        groups=[
            {
                "id": "primary",
                "name": "Primary",
                "color": "blue",
                "collapsed": False,
                "tabs": [old_name, "other"],
            }
        ],
        active_session=old_name,
    )
    source_links = [
        {
            "id": "trace",
            "label": "Source trace",
            "url": "https://trace.test/source",
        }
    ]
    workspaces.replace_session_quick_links(old_name, source_links)
    workspaces.replace_session_quick_links(
        new_name,
        [{"id": "stale", "label": "Stale", "url": "https://trace.test/stale"}],
    )
    workspaces.replace_session_note(old_name, "Source handoff")
    workspaces.replace_session_note(new_name, "Stale handoff")
    client = TestClient(
        TestServer(
            create_app(
                tmux=tmux,
                titles=titles,
                messages=messages,
                workspaces=workspaces,
                base_path="",
            )
        )
    )

    try:
        await client.start_server()
        response = await client.put(
            "/api/session-name", json={"session": old_name, "name": new_name}
        )

        assert response.status == 200
        assert await response.json() == {
            "previousSession": old_name,
            "session": new_name,
        }
        assert tmux.rename_calls == [(old_name, new_name)]
        assert tmux.rename_session_ids == ["$1"]

        reloaded_titles = SessionTitleStore(titles_path)
        assert reloaded_titles.get_title(old_name) is None
        assert reloaded_titles.is_ignored(old_name) is False
        assert reloaded_titles.get_title(new_name) == "Human alias"
        assert reloaded_titles.is_ignored(new_name) is True
        assert reloaded_titles.is_starred(new_name) is False
        assert reloaded_titles.get_tags(old_name) == []
        assert reloaded_titles.get_tags(new_name) == ["work", "urgent"]
        reloaded_messages = SessionMessageStore(messages_path)
        assert reloaded_messages.list_messages(old_name) == []
        assert reloaded_messages.list_messages(new_name) == [old_message]
        reloaded_workspace = WorkspaceStore(workspaces_path).get_workspace(
            "workspace-id"
        )
        assert reloaded_workspace["tabs"] == [new_name, "other"]
        assert reloaded_workspace["groups"] == [
            {
                "id": "primary",
                "name": "Primary",
                "color": "blue",
                "collapsed": False,
                "tabs": [new_name, "other"],
            }
        ]
        assert reloaded_workspace["activeSession"] == new_name
        assert reloaded_workspace["lastActiveAt"] == saved_workspace["lastActiveAt"]
        assert reloaded_workspace["updatedAt"] > saved_workspace["updatedAt"]
        assert reloaded_workspace["sessionRevision"] == 1
        reloaded_workspaces = WorkspaceStore(workspaces_path)
        assert reloaded_workspaces.get_session_quick_links(old_name) == []
        assert reloaded_workspaces.get_session_quick_links(new_name) == source_links
        assert reloaded_workspaces.get_session_note(old_name) == ""
        assert reloaded_workspaces.get_session_note(new_name) == "Source handoff"

        stale_activity = await client.post(
            "/api/workspaces/workspace-id/activity",
            json={
                "tabs": [old_name, "other"],
                "activeSession": old_name,
                "sessionRevision": saved_workspace["sessionRevision"],
            },
        )
        assert stale_activity.status == 409
        assert "reload the workspace" in (await stale_activity.json())["error"]
        assert workspaces.get_workspace("workspace-id") == reloaded_workspace

        current_activity = await client.post(
            "/api/workspaces/workspace-id/activity",
            json={
                "tabs": [new_name, "ended-but-preserved"],
                "activeSession": "ended-but-preserved",
                "sessionRevision": reloaded_workspace["sessionRevision"],
            },
        )
        assert current_activity.status == 200
        current_workspace = (await current_activity.json())["workspace"]
        assert current_workspace["tabs"] == [new_name, "ended-but-preserved"]
        assert current_workspace["groups"][0]["tabs"] == [new_name]
        assert current_workspace["activeSession"] == "ended-but-preserved"
        assert current_workspace["sessionRevision"] == 1
    finally:
        await client.close()


@pytest.mark.asyncio
async def test_rename_session_api_invalidates_a_stale_removed_tab_snapshot(tmp_path):
    old_name = "agent-old"
    new_name = "agent-new"
    workspaces = WorkspaceStore(
        tmp_path / "workspaces.json",
        clock=lambda: 1_700_000_000,
        id_factory=lambda: "workspace-id",
    )
    created = workspaces.create_workspace(
        name="Project",
        tabs=[old_name, "keep"],
        active_session=old_name,
    )
    current_before_rename = workspaces.record_activity(
        "workspace-id",
        tabs=["keep"],
        active_session="keep",
        session_revision=created["sessionRevision"],
    )
    client = TestClient(
        TestServer(
            create_app(
                tmux=RenamingFakeTmux([make_session(old_name)]),
                workspaces=workspaces,
                base_path="",
            )
        )
    )

    try:
        await client.start_server()
        renamed = await client.put(
            "/api/session-name", json={"session": old_name, "name": new_name}
        )
        assert renamed.status == 200
        after_rename = workspaces.get_workspace("workspace-id")
        assert after_rename["tabs"] == ["keep"]
        assert after_rename["sessionRevision"] == 1

        stale_activity = await client.post(
            "/api/workspaces/workspace-id/activity",
            json={
                "tabs": [old_name, "keep"],
                "activeSession": old_name,
                "sessionRevision": current_before_rename["sessionRevision"],
            },
        )
        assert stale_activity.status == 409
        assert workspaces.get_workspace("workspace-id") == after_rename
    finally:
        await client.close()


@pytest.mark.asyncio
async def test_rename_session_api_uses_the_verified_native_result(tmp_path):
    old_name = "agent-old"
    actual_name = "tmux-result"
    tmux = RenamingFakeTmux([make_session(old_name)], result=actual_name)
    titles = SessionTitleStore(tmp_path / "titles.json")
    titles.set_title(old_name, "Human alias")
    client = TestClient(TestServer(create_app(tmux=tmux, titles=titles, base_path="")))

    try:
        await client.start_server()
        response = await client.put(
            "/api/session-name",
            json={"session": old_name, "name": "requested-name"},
        )

        assert response.status == 200
        assert await response.json() == {
            "previousSession": old_name,
            "session": actual_name,
            "warnings": ["tmux returned a different session name than requested"],
        }
        assert titles.get_title(old_name) is None
        assert titles.get_title(actual_name) == "Human alias"
        assert tmux.rename_session_ids == ["$1"]
    finally:
        await client.close()


@pytest.mark.asyncio
async def test_rename_session_api_migrates_state_when_verification_fails(tmp_path):
    old_name = "agent-old"
    new_name = "agent-new"
    verification_error = TmuxError("verification timed out")
    tmux = RenamingFakeTmux(
        [make_session(old_name)],
        result=TmuxRenameUnverifiedError(new_name, verification_error),
    )
    titles_path = tmp_path / "titles.json"
    messages_path = tmp_path / "messages.json"
    titles = SessionTitleStore(titles_path)
    titles.set_title(old_name, "Human alias")
    titles.set_ignored(old_name, True)
    messages = SessionMessageStore(messages_path, id_factory=lambda: "message-id")
    queued_message = messages.add_message(old_name, "Keep moving")
    client = TestClient(
        TestServer(
            create_app(
                tmux=tmux,
                titles=titles,
                messages=messages,
                base_path="",
            )
        )
    )

    try:
        await client.start_server()
        response = await client.put(
            "/api/session-name", json={"session": old_name, "name": new_name}
        )

        assert response.status == 200
        assert await response.json() == {
            "previousSession": old_name,
            "session": new_name,
            "warnings": [
                "tmux rename succeeded but its final session name could not be verified"
            ],
        }
        assert tmux.rename_session_ids == ["$1"]

        reloaded_titles = SessionTitleStore(titles_path)
        assert reloaded_titles.get_title(old_name) is None
        assert reloaded_titles.is_ignored(old_name) is False
        assert reloaded_titles.get_title(new_name) == "Human alias"
        assert reloaded_titles.is_ignored(new_name) is True
        reloaded_messages = SessionMessageStore(messages_path)
        assert reloaded_messages.list_messages(old_name) == []
        assert reloaded_messages.list_messages(new_name) == [queued_message]
    finally:
        await client.close()


@pytest.mark.asyncio
async def test_overlapping_session_renames_keep_each_sessions_persistent_state(tmp_path):
    session_a = make_session("A")
    session_c = make_recreated_session("C")
    tmux = OverlappingRenamingFakeTmux([session_a, session_c])
    titles_path = tmp_path / "titles.json"
    messages_path = tmp_path / "messages.json"
    titles = SessionTitleStore(titles_path)
    titles.set_title("A", "Alias A", identity=session_a.identity)
    titles.set_starred("A", True)
    titles.set_title("C", "Alias C", identity=session_c.identity)
    titles.set_ignored("C", True)
    message_ids = iter(("message-a", "message-c"))
    messages = SessionMessageStore(
        messages_path, id_factory=lambda: next(message_ids)
    )
    message_a = messages.add_message("A", "Prompt A")
    message_c = messages.add_message("C", "Prompt C")
    application = create_app(
        tmux=tmux,
        titles=titles,
        messages=messages,
        base_path="",
    )
    rename_lock = ObservableLock()
    application[SESSION_RENAME_LOCK_KEY] = rename_lock
    client = TestClient(TestServer(application))
    first_request: asyncio.Task[ClientResponse] | None = None
    second_request: asyncio.Task[ClientResponse] | None = None

    try:
        await client.start_server()
        first_request = asyncio.create_task(
            client.put("/api/session-name", json={"session": "A", "name": "B"})
        )
        await asyncio.wait_for(tmux.first_tmux_mutated.wait(), timeout=1)

        second_request = asyncio.create_task(
            client.put("/api/session-name", json={"session": "C", "name": "A"})
        )
        await asyncio.wait_for(rename_lock.waiting.wait(), timeout=1)

        # C -> A cannot preflight against tmux until A -> B finishes migrating.
        assert tmux.list_calls == 1
        assert tmux.rename_calls == [("A", "B")]
        tmux.release_first_rename.set()

        first_response, second_response = await asyncio.gather(
            first_request, second_request
        )
        assert first_response.status == 200
        assert await first_response.json() == {
            "previousSession": "A",
            "session": "B",
        }
        assert second_response.status == 200
        assert await second_response.json() == {
            "previousSession": "C",
            "session": "A",
        }
        assert tmux.rename_calls == [("A", "B"), ("C", "A")]

        reloaded_titles = SessionTitleStore(titles_path)
        assert reloaded_titles.get_title("B") == "Alias A"
        assert reloaded_titles.is_starred("B") is True
        assert reloaded_titles.is_ignored("B") is False
        assert reloaded_titles.get_title("A") == "Alias C"
        assert reloaded_titles.is_ignored("A") is True
        assert reloaded_titles.is_starred("A") is False
        assert reloaded_titles.get_title("C") is None

        reloaded_messages = SessionMessageStore(messages_path)
        assert reloaded_messages.list_messages("B") == [message_a]
        assert reloaded_messages.list_messages("A") == [message_c]
        assert reloaded_messages.list_messages("C") == []
    finally:
        tmux.release_first_rename.set()
        pending_requests = [
            request
            for request in (first_request, second_request)
            if request is not None and not request.done()
        ]
        if pending_requests:
            await asyncio.gather(*pending_requests, return_exceptions=True)
        await client.close()


@pytest.mark.parametrize(
    ("mutation", "endpoint", "payload"),
    [
        (
            "title",
            "/api/session-title",
            {"session": "A", "title": "Stale alias"},
        ),
        (
            "starred",
            "/api/session-star",
            {"session": "A", "starred": False},
        ),
        (
            "ignored",
            "/api/session-ignored",
            {"session": "A", "ignored": False},
        ),
        (
            "tags",
            "/api/session-tags",
            {"session": "A", "tags": ["urgent"]},
        ),
        (
            "details",
            "/api/session-details",
            {"session": "A", "title": "Stale alias", "tags": ["urgent"]},
        ),
    ],
)
@pytest.mark.asyncio
async def test_session_metadata_writes_wait_for_rename_and_reject_stale_name(
    tmp_path, mutation: str, endpoint: str, payload: dict[str, object]
):
    tmux = OverlappingRenamingFakeTmux([make_session("A")])
    titles_path = tmp_path / "titles.json"
    titles = SessionTitleStore(titles_path)
    if mutation == "title":
        titles.set_title("A", "Alias A")
    elif mutation == "starred":
        titles.set_starred("A", True)
    elif mutation == "ignored":
        titles.set_ignored("A", True)
    elif mutation == "details":
        titles.set_details("A", "Alias A", ["work"])
    else:
        titles.set_tags("A", ["work"])

    application = create_app(tmux=tmux, titles=titles, base_path="")
    rename_lock = ObservableLock()
    application[SESSION_RENAME_LOCK_KEY] = rename_lock
    client = TestClient(TestServer(application))
    rename_request: asyncio.Task[ClientResponse] | None = None
    writer_request: asyncio.Task[ClientResponse] | None = None

    try:
        await client.start_server()
        rename_request = asyncio.create_task(
            client.put("/api/session-name", json={"session": "A", "name": "B"})
        )
        await asyncio.wait_for(tmux.first_tmux_mutated.wait(), timeout=1)

        writer_request = asyncio.create_task(client.put(endpoint, json=payload))
        await asyncio.wait_for(rename_lock.waiting.wait(), timeout=1)

        # The stale writer cannot touch A while its metadata is still migrating.
        if mutation == "title":
            assert titles.get_title("A") == "Alias A"
        elif mutation == "starred":
            assert titles.is_starred("A") is True
        elif mutation == "ignored":
            assert titles.is_ignored("A") is True
        elif mutation == "details":
            assert titles.get_title("A") == "Alias A"
            assert titles.get_tags("A") == ["work"]
        else:
            assert titles.get_tags("A") == ["work"]
        assert titles.get_title("B") is None
        assert titles.is_starred("B") is False
        assert titles.is_ignored("B") is False
        assert titles.get_tags("B") == []

        tmux.release_first_rename.set()
        rename_response, writer_response = await asyncio.gather(
            rename_request, writer_request
        )

        assert rename_response.status == 200
        assert writer_response.status == 404
        assert await writer_response.json() == {
            "error": "tmux session not found: A"
        }

        reloaded = SessionTitleStore(titles_path)
        assert reloaded.get_title("A") is None
        assert reloaded.is_starred("A") is False
        assert reloaded.is_ignored("A") is False
        if mutation == "title":
            assert reloaded.get_title("B") == "Alias A"
        elif mutation == "starred":
            assert reloaded.is_starred("B") is True
        elif mutation == "ignored":
            assert reloaded.is_ignored("B") is True
        elif mutation == "details":
            assert reloaded.get_title("B") == "Alias A"
            assert reloaded.get_tags("B") == ["work"]
        else:
            assert reloaded.get_tags("B") == ["work"]
    finally:
        tmux.release_first_rename.set()
        pending_requests = [
            request
            for request in (rename_request, writer_request)
            if request is not None and not request.done()
        ]
        if pending_requests:
            await asyncio.gather(*pending_requests, return_exceptions=True)
        await client.close()


@pytest.mark.asyncio
async def test_session_snapshot_replays_consistent_metadata_during_rename(tmp_path):
    tmux = OverlappingRenamingFakeTmux([make_session("A")])
    titles = SessionTitleStore(tmp_path / "titles.json")
    titles.set_tags("A", ["work", "urgent"])
    application = create_app(
        tmux=tmux,
        titles=titles,
        agent_states=FakeAgentStateDetector(
            [{name: AgentState("working", "session is active") for name in ("A", "B")}]
        ),
        base_path="",
    )
    client = TestClient(TestServer(application))
    rename_request: asyncio.Task[ClientResponse] | None = None
    try:
        await client.start_server()
        before = await (await client.get("/api/sessions")).json()
        assert before["sessions"][0]["name"] == "A"
        assert before["sessions"][0]["tags"] == ["work", "urgent"]
        rename_request = asyncio.create_task(
            client.put("/api/session-name", json={"session": "A", "name": "B"})
        )
        await asyncio.wait_for(tmux.first_tmux_mutated.wait(), timeout=1)
        during = await asyncio.wait_for(client.get("/api/sessions"), 1)
        assert during.status == 200
        assert await during.json() == before

        tmux.release_first_rename.set()
        rename_response = await rename_request
        snapshot_response = await client.get("/api/sessions")
        assert rename_response.status == 200
        assert snapshot_response.status == 200
        snapshot = await snapshot_response.json()
        assert snapshot["sessions"][0]["name"] == "B"
        assert snapshot["sessions"][0]["tags"] == ["work", "urgent"]
    finally:
        tmux.release_first_rename.set()
        if rename_request is not None:
            await asyncio.gather(rename_request, return_exceptions=True)
        await client.close()


async def test_live_session_lookup_observes_create_and_rename_while_inventory_is_blocked(tmp_path, monkeypatch):
    tmux = OverlappingRenamingFakeTmux([make_session("before")])
    titles = SessionTitleStore(tmp_path / "titles.json")
    titles.set_title("before", "Existing terminal")
    started, release = asyncio.Event(), asyncio.Event()

    class SlowAgentStatus(FakeAgentStateDetector):
        async def detect_sessions(self, tmux, sessions):
            started.set()
            await release.wait()
            return {item.name: AgentState("other", "shell") for item in sessions}

    async def create_session(name, **kwargs):
        tmux._sessions[name] = make_recreated_session(name)
        return CreatedSession(name, "$2", str(tmp_path))

    monkeypatch.setattr(tmux, "create_session", create_session)
    application = create_app(
        tmux=tmux, titles=titles, agent_states=SlowAgentStatus([]), base_path="",
    )
    async with TestClient(TestServer(application)) as client:
        inventory = asyncio.create_task(client.get("/api/sessions"))
        try:
            await asyncio.wait_for(started.wait(), 1)
            created = await client.post("/api/sessions", json={"name": "new"})
            assert created.status == 201
            record = await asyncio.wait_for(client.get("/api/sessions/new/snapshot"), 1)
            assert (await record.json())["session"]["id"] == "$2"

            renamed = await client.put("/api/session-name", json={"session": "before", "name": "after"})
            assert renamed.status == 200
            record = await asyncio.wait_for(client.get("/api/sessions/after/snapshot"), 1)
            after = (await record.json())["session"]
            assert (after["id"], after["customTitle"]) == ("$1", "Existing terminal")
            assert (await (await client.get("/api/sessions/before/snapshot")).json()) == {"session": None}
            assert not inventory.done()
        finally:
            release.set()
            await inventory


async def test_stalled_input_fails_health_and_bounds_waiters_while_reads_continue(
    tmp_path, monkeypatch, caplog,
):
    monkeypatch.setattr(session_control, "SESSION_LOCK_WAIT_SECONDS", 0.1)
    monkeypatch.setattr(session_control, "SESSION_LOCK_WARN_SECONDS", 0.02)
    monkeypatch.setattr(session_control, "SLOW_REQUEST_SECONDS", 0.03)
    session = add_active_pane(make_session(), str(tmp_path), command="bash")
    session.panes = [replace(session.panes[0], process_pid=SERVER_PID + 1)]
    pane = session.active_pane
    assert pane is not None
    identity = {**termination_payload(), "paneId": pane.id, "panePid": pane.process_pid}
    tmux = FakeTmux([[session]])
    started, release = asyncio.Event(), asyncio.Event()

    async def stalled_input(*args, **kwargs):
        started.set()
        await release.wait()
        return {"ok": True}

    monkeypatch.setattr(tmux, "send_pane_input", stalled_input)
    monkeypatch.setattr(tmux, "capture_pane", AsyncMock(return_value={"text": "visible"}))
    application = create_app(tmux=tmux, base_path="")
    lock = application[SESSION_RENAME_LOCK_KEY]
    async with TestClient(TestServer(application)) as client:
        pending = asyncio.create_task(client.post(
            f"/api/sessions/{session.name}/input", json={**identity, "text": "private text"},
        ))
        try:
            await asyncio.wait_for(started.wait(), 1)
            # No previous inventory is available. The read can still serve
            # native identities without reconciling persistent history.
            inventory = await asyncio.wait_for(client.get("/api/sessions"), 1)
            assert (await inventory.json())["sessions"][0]["name"] == session.name
            capture = await asyncio.wait_for(client.get(
                f"/api/sessions/{session.name}/capture",
                params={name: str(value) for name, value in identity.items()},
            ), 1)
            assert await capture.json() == {"text": "visible"}

            title = {"session": session.name, "title": "After release"}
            refused = await asyncio.wait_for(client.put("/api/session-title", json=title), 1)
            assert refused.status == 503
            assert refused.headers["Retry-After"] == "5"
            assert (await refused.json())["code"] == "session_control_busy"
            assert lock.diagnostics()["waiters"] == 0

            health = await client.get("/api/health")
            assert health.status == 503
            assert (await health.json())["tmuxOk"] is True
            diagnosis = await (await client.get("/api/session-control/diagnostics")).json()
            holder = diagnosis["mutationLock"]
            assert holder["operation"] == "POST /api/sessions/{session}/input"
            assert holder["acquiredAt"] is not None and holder["heldSeconds"] >= 0.02
            assert any("stalled_input" in frame for frame in holder["stack"])
            assert any(task["name"] == holder["owner"] for task in diagnosis["tasks"])
            assert "Session mutation lock held too long" in caplog.text
            assert "Request still waiting for response headers" in caplog.text
            assert "private text" not in caplog.text
        finally:
            release.set()
            await pending

        assert (await client.get("/api/health")).status == 200
        assert (await client.put("/api/session-title", json=title)).status == 200


@pytest.mark.asyncio
async def test_new_name_metadata_write_waits_until_rename_migration_finishes(tmp_path):
    tmux = OverlappingRenamingFakeTmux([make_session("A")])
    titles_path = tmp_path / "titles.json"
    titles = SessionTitleStore(titles_path)
    titles.set_title("A", "Alias A")
    application = create_app(
        tmux=tmux,
        titles=titles,
        messages=SessionMessageStore(tmp_path / "messages.json"),
        base_path="",
    )
    rename_lock = ObservableLock()
    application[SESSION_RENAME_LOCK_KEY] = rename_lock
    client = TestClient(TestServer(application))
    rename_request: asyncio.Task[ClientResponse] | None = None
    writer_request: asyncio.Task[ClientResponse] | None = None

    try:
        await client.start_server()
        rename_request = asyncio.create_task(
            client.put("/api/session-name", json={"session": "A", "name": "B"})
        )
        await asyncio.wait_for(tmux.first_tmux_mutated.wait(), timeout=1)

        writer_request = asyncio.create_task(
            client.put(
                "/api/session-title",
                json={"session": "B", "title": "Updated alias"},
            )
        )
        await asyncio.wait_for(rename_lock.waiting.wait(), timeout=1)

        assert writer_request.done() is False
        assert titles.get_title("A") == "Alias A"
        assert titles.get_title("B") is None

        tmux.release_first_rename.set()
        rename_response, writer_response = await asyncio.gather(
            rename_request, writer_request
        )

        assert rename_response.status == 200
        assert writer_response.status == 200
        assert await writer_response.json() == {
            "session": "B",
            "customTitle": "Updated alias",
        }
        reloaded = SessionTitleStore(titles_path)
        assert reloaded.get_title("A") is None
        assert reloaded.get_title("B") == "Updated alias"
    finally:
        tmux.release_first_rename.set()
        pending_requests = [
            request
            for request in (rename_request, writer_request)
            if request is not None and not request.done()
        ]
        if pending_requests:
            await asyncio.gather(*pending_requests, return_exceptions=True)
        await client.close()


@pytest.mark.parametrize("mutation", ["add", "update", "delete"])
@pytest.mark.asyncio
async def test_session_message_writes_wait_for_rename_and_reject_stale_name(
    tmp_path, mutation: str
):
    tmux = OverlappingRenamingFakeTmux([make_session("A")])
    messages_path = tmp_path / "messages.json"
    message_ids = iter(("message-a", "stale-message"))
    messages = SessionMessageStore(
        messages_path, id_factory=lambda: next(message_ids)
    )
    original_message = messages.add_message("A", "Prompt A")
    application = create_app(tmux=tmux, messages=messages, base_path="")
    rename_lock = ObservableLock()
    application[SESSION_RENAME_LOCK_KEY] = rename_lock
    client = TestClient(TestServer(application))
    rename_request: asyncio.Task[ClientResponse] | None = None
    writer_request: asyncio.Task[ClientResponse] | None = None

    try:
        await client.start_server()
        rename_request = asyncio.create_task(
            client.put("/api/session-name", json={"session": "A", "name": "B"})
        )
        await asyncio.wait_for(tmux.first_tmux_mutated.wait(), timeout=1)

        collection = "/api/sessions/A/messages"
        if mutation == "add":
            writer_request = asyncio.create_task(
                client.post(collection, json={"text": "Stale prompt"})
            )
        elif mutation == "update":
            writer_request = asyncio.create_task(
                client.patch(
                    f"{collection}/{original_message['id']}",
                    json={"text": "Stale edit"},
                )
            )
        else:
            writer_request = asyncio.create_task(
                client.delete(f"{collection}/{original_message['id']}")
            )
        await asyncio.wait_for(rename_lock.waiting.wait(), timeout=1)

        assert messages.list_messages("A") == [original_message]
        assert messages.list_messages("B") == []

        tmux.release_first_rename.set()
        rename_response, writer_response = await asyncio.gather(
            rename_request, writer_request
        )

        assert rename_response.status == 200
        assert writer_response.status == 404
        assert await writer_response.json() == {
            "error": "tmux session not found: A"
        }

        reloaded = SessionMessageStore(messages_path)
        assert reloaded.list_messages("A") == []
        assert reloaded.list_messages("B") == [original_message]
    finally:
        tmux.release_first_rename.set()
        pending_requests = [
            request
            for request in (rename_request, writer_request)
            if request is not None and not request.done()
        ]
        if pending_requests:
            await asyncio.gather(*pending_requests, return_exceptions=True)
        await client.close()


@pytest.mark.asyncio
async def test_rename_session_api_validates_exact_payload_and_native_name(tmp_path):
    tmux = RenamingFakeTmux([make_session("agent-old")])
    client = TestClient(
        TestServer(
            create_app(
                tmux=tmux,
                titles=SessionTitleStore(tmp_path / "titles.json"),
                messages=SessionMessageStore(tmp_path / "messages.json"),
                base_path="",
            )
        )
    )

    try:
        await client.start_server()
        malformed = await client.put(
            "/api/session-name",
            data="{",
            headers={"Content-Type": "application/json"},
        )
        assert malformed.status == 400
        assert await malformed.json() == {"error": "request body must be JSON"}

        invalid_requests = [
            ([], "request body must be an object"),
            ({"session": "agent-old"}, "name is required"),
            (
                {"session": "agent-old", "name": "agent-new", "extra": True},
                "unknown field: extra",
            ),
            ({"session": 7, "name": "agent-new"}, "session must be a string"),
            ({"session": "agent-old", "name": 7}, "name must be a string"),
            ({"session": "agent-old", "name": "   "}, "session name is required"),
            (
                {"session": "agent-old", "name": "invalid:name"},
                "session name cannot contain ':' or '.'",
            ),
            (
                {"session": "agent-old", "name": "invalid.name"},
                "session name cannot contain ':' or '.'",
            ),
            (
                {"session": "agent-old", "name": "trailing;"},
                "session name cannot end with ';'",
            ),
            (
                {"session": "agent-old", "name": "line\nbreak"},
                "session name cannot contain control characters",
            ),
            (
                {"session": "agent-old", "name": "x" * 257},
                "session name must be 256 characters or fewer",
            ),
            (
                {"session": "agent-old", "name": "agent-old"},
                "new session name must differ from current session name",
            ),
        ]
        for payload, error in invalid_requests:
            response = await client.put("/api/session-name", json=payload)
            assert response.status == 400
            assert await response.json() == {"error": error}

        assert tmux.rename_calls == []
    finally:
        await client.close()


@pytest.mark.asyncio
async def test_rename_session_api_rejects_missing_or_existing_sessions(tmp_path):
    old_session = make_session("agent-old")
    new_session = make_session("agent-new")
    tmux = RenamingFakeTmux([old_session, new_session])
    client = TestClient(
        TestServer(
            create_app(
                tmux=tmux,
                titles=SessionTitleStore(tmp_path / "titles.json"),
                base_path="",
            )
        )
    )

    try:
        await client.start_server()
        missing = await client.put(
            "/api/session-name", json={"session": "missing", "name": "available"}
        )
        assert missing.status == 404
        assert await missing.json() == {"error": "tmux session not found: missing"}

        conflict = await client.put(
            "/api/session-name",
            json={"session": "agent-old", "name": "agent-new"},
        )
        assert conflict.status == 409
        assert await conflict.json() == {
            "error": "tmux session already exists: agent-new"
        }
        assert tmux.rename_calls == []
    finally:
        await client.close()


@pytest.mark.parametrize(
    ("tmux_error", "status"),
    [
        ("rename denied", 503),
        ("duplicate session: agent-new", 409),
        ("can't find session: agent-old", 404),
    ],
)
@pytest.mark.asyncio
async def test_rename_session_api_reports_tmux_failure_without_migrating_state(
    tmp_path, tmux_error: str, status: int
):
    old_name = "agent-old"
    tmux = RenamingFakeTmux(
        [make_session(old_name)], TmuxError(tmux_error, returncode=1)
    )
    titles = SessionTitleStore(tmp_path / "titles.json")
    titles.set_title(old_name, "Keep me")
    client = TestClient(TestServer(create_app(tmux=tmux, titles=titles, base_path="")))

    try:
        await client.start_server()
        response = await client.put(
            "/api/session-name",
            json={"session": old_name, "name": "agent-new"},
        )

        assert response.status == status
        assert await response.json() == {"error": tmux_error}
        assert titles.get_title(old_name) == "Keep me"
        assert titles.get_title("agent-new") is None
    finally:
        await client.close()


@pytest.mark.asyncio
async def test_rename_session_api_returns_success_when_metadata_migration_fails(
    tmp_path, monkeypatch
):
    old_name = "agent-old"
    new_name = "agent-new"
    tmux = RenamingFakeTmux([make_session(old_name)])
    titles = SessionTitleStore(tmp_path / "titles.json")
    messages = SessionMessageStore(
        tmp_path / "messages.json", id_factory=lambda: "message-id"
    )
    message = messages.add_message(old_name, "Keep moving")

    def fail_metadata_migration(_current_name: str, _new_name: str) -> None:
        raise OSError("disk full")

    monkeypatch.setattr(titles, "rename_session", fail_metadata_migration)
    client = TestClient(
        TestServer(
            create_app(
                tmux=tmux,
                titles=titles,
                messages=messages,
                base_path="",
            )
        )
    )

    try:
        await client.start_server()
        response = await client.put(
            "/api/session-name", json={"session": old_name, "name": new_name}
        )

        assert response.status == 200
        assert await response.json() == {
            "previousSession": old_name,
            "session": new_name,
            "warnings": ["unable to migrate session metadata"],
        }
        assert tmux.rename_calls == [(old_name, new_name)]
        assert messages.list_messages(old_name) == []
        assert messages.list_messages(new_name) == [message]
    finally:
        await client.close()


@pytest.mark.asyncio
async def test_rename_session_api_returns_success_when_message_migration_fails(
    tmp_path, monkeypatch
):
    old_name = "agent-old"
    new_name = "agent-new"
    tmux = RenamingFakeTmux([make_session(old_name)])
    titles = SessionTitleStore(tmp_path / "titles.json")
    titles.set_title(old_name, "Human alias")
    titles.set_starred(old_name, True)
    messages = SessionMessageStore(
        tmp_path / "messages.json", id_factory=lambda: "message-id"
    )
    old_message = messages.add_message(old_name, "Keep moving")

    def fail_message_migration(_current_name: str, _new_name: str) -> None:
        raise OSError("disk full")

    monkeypatch.setattr(messages, "rename_session", fail_message_migration)
    client = TestClient(
        TestServer(
            create_app(
                tmux=tmux,
                titles=titles,
                messages=messages,
                base_path="",
            )
        )
    )

    try:
        await client.start_server()
        response = await client.put(
            "/api/session-name", json={"session": old_name, "name": new_name}
        )

        assert response.status == 200
        assert await response.json() == {
            "previousSession": old_name,
            "session": new_name,
            "warnings": ["unable to migrate memo entries"],
        }
        assert tmux.rename_calls == [(old_name, new_name)]
        assert titles.get_title(old_name) is None
        assert titles.get_title(new_name) == "Human alias"
        assert titles.is_starred(new_name) is True
        assert messages.list_messages(old_name) == [old_message]
        assert messages.list_messages(new_name) == []
    finally:
        await client.close()


@pytest.mark.asyncio
async def test_copilot_turn_creates_one_unread_ready_event(tmp_path):
    session = add_active_pane(make_session("copilot-one"), str(tmp_path), command="copilot")
    session.panes[0] = replace(session.panes[0], activity=int(time.time()), title="GitHub Copilot")
    tmux = FakeTmux([[session]])
    capture = AsyncMock()
    tmux.capture_visible = capture
    application = create_app(tmux=tmux, agent_states=AgentStateDetector(cache_seconds=0), base_path="")
    working = "◎ Working · 200 B ctrl+c interrupt    Gemini 4 Carbon · High · 936K context"
    idle = "← open sidebar · Interactive · Allow All · / commands · ? help · tab next tab"

    async with TestClient(TestServer(application)) as client:
        for footer, state, ready_event in [
            (idle, "waiting_human", 0),
            (working, "working", 0),
            (idle, "waiting_human", 1),
            (idle, "waiting_human", 1),
        ]:
            capture.return_value = f"❯ \n{footer}"
            response = await client.get("/api/sessions")
            assert response.status == 200
            snapshot = (await response.json())["sessions"][0]
            assert snapshot["agentState"] == state
            assert snapshot["readyAttention"] == {
                "latestReadyEvent": ready_event, "lastCheckedEvent": 0,
            }


@pytest.mark.asyncio
async def test_sessions_api_tracks_state_changes_and_prunes_absent_sessions(tmp_path):
    session = make_session()
    tmux = FakeTmux([[session], [session], [session], [], [session]])
    detector = FakeAgentStateDetector(
        [
            {session.name: AgentState("working", "first observation")},
            {session.name: AgentState("working", "same state, new reason")},
            {session.name: AgentState("waiting_human", "needs input")},
            {},
            {session.name: AgentState("waiting_human", "seen again")},
        ]
    )
    titles = SessionTitleStore(tmp_path / "titles.json")
    application = create_app(
        tmux=tmux,
        titles=titles,
        agent_states=detector,
        base_path="",
    )
    application[SESSION_SNAPSHOTS_KEY] = SessionSnapshotBuilder(
        tmux,
        titles,
        detector,
        clock=sequence_clock(100.9, 200.1, 300.8, 400.2, 500.7),
    )
    client = TestClient(TestServer(application))

    try:
        await client.start_server()
        first = (await (await client.get("/api/sessions")).json())["sessions"][0]
        unchanged = (await (await client.get("/api/sessions")).json())["sessions"][0]
        changed = (await (await client.get("/api/sessions")).json())["sessions"][0]
        absent = await (await client.get("/api/sessions")).json()
        reappeared = (await (await client.get("/api/sessions")).json())["sessions"][0]

        assert first["agentStateChangedAt"] == 100
        assert isinstance(first["agentStateChangedAt"], int)
        assert unchanged["agentState"] == "working"
        assert unchanged["agentStateReason"] == "same state, new reason"
        assert unchanged["agentStateChangedAt"] == 100
        assert changed["agentState"] == "waiting_human"
        assert changed["agentStateChangedAt"] == 300
        assert absent["sessions"] == []
        assert reappeared["agentStateChangedAt"] == 500
    finally:
        await client.close()


@pytest.mark.asyncio
async def test_session_snapshot_builder_serializes_concurrent_samples(tmp_path):
    session = make_session()
    tmux = FakeTmux([[session]], delay=0.02)
    detector = FakeAgentStateDetector([{session.name: AgentState("working", "active")}])
    builder = SessionSnapshotBuilder(
        tmux,
        SessionTitleStore(tmp_path / "titles.json"),
        detector,
        clock=lambda: 100,
    )

    first, second = await asyncio.gather(builder.build(), builder.build())

    assert tmux.list_calls == 2
    assert tmux.max_active_calls == 1
    assert first["inventoryVersion"] == second["inventoryVersion"]
    assert first["inventoryVersion"]["revision"] == 1


@pytest.mark.asyncio
async def test_inventory_versions_order_http_and_stream_content_changes(tmp_path, monkeypatch):
    monkeypatch.setattr(app_module, "SESSION_STREAM_SAMPLE_SECONDS", 60)
    session = make_session()
    tmux = FakeTmux([[session]])
    titles = SessionTitleStore(tmp_path / "titles.json")
    application = create_app(tmux=tmux, titles=titles, base_path="")
    broker = application[SESSION_STREAM_BROKER_KEY]
    client = TestClient(TestServer(application))
    try:
        await client.start_server()
        response = await client.get("/api/sessions/stream")
        initial = event_payload(await read_sse_record(response))
        repeated = await (await client.get("/api/sessions")).json()
        assert repeated["inventoryVersion"] == initial["inventoryVersion"]
        titles.set_title(session.name, "New title", identity=session.identity)
        changed = await (await client.get("/api/sessions")).json()
        assert changed["inventoryVersion"] == {
            "epoch": initial["inventoryVersion"]["epoch"],
            "revision": initial["inventoryVersion"]["revision"] + 1,
        }
        broker.notify_change()
        streamed = event_payload(await asyncio.wait_for(read_sse_record(response), 2))
        assert streamed["inventoryVersion"] == changed["inventoryVersion"]
        assert streamed["sessions"][0]["customTitle"] == "New title"
        response.close()
    finally:
        await client.close()


@pytest.mark.asyncio
async def test_replacement_session_starts_untitled_and_preserves_previous_history(tmp_path):
    child = make_session("parent_1")
    replacement = replace(child, server_pid=child.server_pid + 1)
    tmux = FakeTmux([[child]])
    registry = SessionRegistry(tmp_path / "sessions.sqlite3")
    app = create_app(tmux=tmux, session_registry=registry, base_path="")
    async with TestClient(TestServer(app)) as client:
        response = await client.put(
            "/api/session-title", json={"session": child.name, "title": "Original child"},
        )
        assert response.status == 200
        route = f"/api/sessions/{child.name}/snapshot"
        original = (await (await client.get(route)).json())["session"]
        assert original["customTitle"] == "Original child"

        # An external replacement can happen between two inventory samples and
        # reuse even the native ID when the tmux server changes.
        tmux._last_snapshot = [replacement]
        direct = (await (await client.get(route)).json())["session"]
        inventory = (await (await client.get("/api/sessions")).json())["sessions"]
        assert direct["identity"] == inventory[0]["identity"] == replacement.identity
        assert direct["customTitle"] is inventory[0]["customTitle"] is None

        previous = registry.history_for_identity(
            child.id, child.created, child.server_started, child.server_pid,
        )
        assert previous is not None
        assert previous["title"] == "Original child"


@pytest.mark.asyncio
async def test_copy_wakes_inventory_for_every_subscriber_without_waiting_for_poll(tmp_path, monkeypatch):
    monkeypatch.setattr(app_module, "SESSION_STREAM_SAMPLE_SECONDS", 60)
    source = make_session("source")
    copied = make_recreated_session("source_1")
    tmux = CopyingFakeTmux(CreatedSession(copied.name, copied.id))
    tmux._last_snapshot = [source]
    tmux._snapshots = iter([[source]])

    async def copy_session(*args, **kwargs):
        tmux._last_snapshot = [source, copied]
        return tmux.result

    tmux.copy_session = AsyncMock(side_effect=copy_session)
    client = TestClient(TestServer(create_app(tmux=tmux, base_path="")))
    responses = []
    try:
        await client.start_server()
        responses = await asyncio.gather(
            client.get("/api/sessions/stream"), client.get("/api/sessions/stream"),
        )
        initial = [event_payload(await read_sse_record(response)) for response in responses]
        created = await client.post("/api/sessions/source/copy", json={"sessionId": source.id})
        assert created.status == 201
        for before, response in zip(initial, responses, strict=True):
            changed = event_payload(await asyncio.wait_for(read_sse_record(response), 2))
            assert {item["name"] for item in changed["sessions"]} == {source.name, copied.name}
            assert changed["inventoryVersion"]["revision"] > before["inventoryVersion"]["revision"]
    finally:
        for response in responses:
            response.close()
        await client.close()


@pytest.mark.asyncio
async def test_session_snapshot_builder_resets_timestamp_for_recreated_session(
    tmp_path,
):
    original = make_session()
    recreated = make_recreated_session()
    tmux = FakeTmux([[original], [recreated]])
    detector = FakeAgentStateDetector(
        [
            {original.name: AgentState("working", "active")},
            {recreated.name: AgentState("working", "still active")},
        ]
    )
    builder = SessionSnapshotBuilder(
        tmux,
        SessionTitleStore(tmp_path / "titles.json"),
        detector,
        clock=sequence_clock(100, 200),
    )

    first = (await builder.build())["sessions"][0]
    second = (await builder.build())["sessions"][0]

    assert first["agentStateChangedAt"] == 100
    assert second["agentStateChangedAt"] == 200


@pytest.mark.asyncio
async def test_session_ignored_api_persists_and_updates_session_payload(tmp_path):
    session = make_session("ignored-session")
    tmux = FakeTmux([[session]])
    detector = FakeAgentStateDetector(
        [{session.name: AgentState("other", "long-running process")}]
    )
    metadata_path = tmp_path / "titles.json"
    application = create_app(
        tmux=tmux,
        titles=SessionTitleStore(metadata_path),
        agent_states=detector,
        base_path="",
    )
    client = TestClient(TestServer(application))

    try:
        await client.start_server()
        listed = await (await client.get("/api/sessions")).json()
        assert listed["sessions"][0]["ignored"] is False

        response = await client.put(
            "/api/session-star",
            json={"session": session.name, "starred": True},
        )
        assert response.status == 200
        assert await response.json() == {
            "session": session.name,
            "starred": True,
            "ignored": False,
        }

        response = await client.put(
            "/api/session-ignored",
            json={"session": session.name, "ignored": True},
        )
        assert response.status == 200
        assert await response.json() == {
            "session": session.name,
            "starred": False,
            "ignored": True,
        }
        assert SessionTitleStore(metadata_path).is_ignored(session.name) is True
        assert SessionTitleStore(metadata_path).is_starred(session.name) is False

        listed = await (await client.get("/api/sessions")).json()
        assert listed["sessions"][0]["ignored"] is True
        assert listed["sessions"][0]["starred"] is False

        response = await client.put(
            "/api/session-star",
            json={"session": session.name, "starred": True},
        )
        assert response.status == 200
        assert await response.json() == {
            "session": session.name,
            "starred": True,
            "ignored": False,
        }
        assert SessionTitleStore(metadata_path).is_ignored(session.name) is False

        response = await client.put(
            "/api/session-ignored",
            json={"session": session.name, "ignored": False},
        )
        assert response.status == 200
        assert await response.json() == {
            "session": session.name,
            "starred": True,
            "ignored": False,
        }
        assert SessionTitleStore(metadata_path).is_ignored(session.name) is False
    finally:
        await client.close()


@pytest.mark.asyncio
async def test_session_ignored_api_validates_payload_and_existing_session(tmp_path):
    session = make_session()
    application = create_app(
        tmux=FakeTmux([[session]]),
        titles=SessionTitleStore(tmp_path / "titles.json"),
        agent_states=FakeAgentStateDetector(
            [{session.name: AgentState("working", "active")}]
        ),
        base_path="",
    )
    client = TestClient(TestServer(application))

    try:
        await client.start_server()

        response = await client.put(
            "/api/session-ignored", json={"session": session.name, "ignored": "yes"}
        )
        assert response.status == 400
        assert await response.json() == {"error": "ignored must be a boolean"}

        response = await client.put(
            "/api/session-ignored", json={"session": "missing", "ignored": True}
        )
        assert response.status == 404
        assert await response.json() == {"error": "tmux session not found: missing"}
    finally:
        await client.close()


@pytest.mark.asyncio
async def test_session_workspace_pin_api_updates_snapshots_and_workspaces(tmp_path):
    session = make_session("shared-agent")
    workspaces = WorkspaceStore(
        tmp_path / "workspaces.json",
        id_factory=iter(["explicit", "inherited"]).__next__,
    )
    workspaces.create_workspace(
        name="Explicit",
        tabs=[session.name],
        active_session=session.name,
    )
    workspaces.create_workspace(
        name="Inherited",
        tabs=["other"],
        active_session="other",
    )
    application = create_app(
        tmux=FakeTmux([[session]]),
        workspaces=workspaces,
        agent_states=FakeAgentStateDetector(
            [
                {session.name: AgentState("working", "active")},
                {session.name: AgentState("working", "active")},
            ]
        ),
        base_path="",
    )
    client = TestClient(TestServer(application))

    try:
        await client.start_server()
        before = await (await client.get("/api/sessions")).json()
        assert before["sessions"][0]["workspacePinned"] is False

        response = await client.put(
            "/api/session-workspace-pin",
            json={"session": session.name, "pinned": True},
        )
        assert response.status == 200
        assert await response.json() == {
            "session": session.name,
            "workspacePinned": True,
            "sessionRevision": 1,
        }
        assert workspaces.get_workspace("explicit")["tabs"] == [session.name]
        assert workspaces.get_workspace("inherited")["tabs"] == ["other", session.name]

        repeated = await client.put(
            "/api/session-workspace-pin",
            json={"session": session.name, "pinned": True},
        )
        assert repeated.status == 200
        assert (await repeated.json())["sessionRevision"] == 1
        assert workspaces.get_workspace("inherited")["tabs"].count(session.name) == 1

        listed = await (await client.get("/api/sessions")).json()
        assert listed["sessions"][0]["workspacePinned"] is True

        response = await client.put(
            "/api/session-workspace-pin",
            json={"session": session.name, "pinned": False},
        )
        assert response.status == 200
        assert (await response.json())["sessionRevision"] == 2
        assert workspaces.get_workspace("explicit")["tabs"] == [session.name]
        assert workspaces.get_workspace("inherited")["tabs"] == ["other"]
    finally:
        await client.close()


@pytest.mark.asyncio
async def test_session_workspace_pin_api_validates_live_session_and_capacity(tmp_path):
    session = make_session("shared-agent")
    workspaces = WorkspaceStore(
        tmp_path / "workspaces.json",
        id_factory=lambda: "full",
    )
    full_tabs = [f"session-{index}" for index in range(MAX_WORKSPACE_TABS)]
    workspaces.create_workspace(
        name="Full workspace",
        tabs=full_tabs,
        active_session=full_tabs[0],
    )
    client = TestClient(
        TestServer(
            create_app(
                tmux=FakeTmux([[session]]),
                workspaces=workspaces,
                base_path="",
            )
        )
    )

    try:
        await client.start_server()
        invalid = await client.put(
            "/api/session-workspace-pin",
            json={"session": session.name, "pinned": "yes"},
        )
        assert invalid.status == 400
        assert await invalid.json() == {"error": "pinned must be a boolean"}

        missing = await client.put(
            "/api/session-workspace-pin",
            json={"session": "missing", "pinned": True},
        )
        assert missing.status == 404

        full = await client.put(
            "/api/session-workspace-pin",
            json={"session": session.name, "pinned": True},
        )
        assert full.status == 409
        assert (
            f"already has {MAX_WORKSPACE_TABS} sessions"
            in (await full.json())["error"]
        )
        assert workspaces.list_pinned_sessions() == ()
    finally:
        await client.close()


@pytest.mark.asyncio
async def test_session_workspace_pin_api_reports_persistence_failure(tmp_path, monkeypatch):
    session = make_session("shared-agent")
    workspaces = WorkspaceStore(tmp_path / "workspaces.json")

    def fail_persist(
        _workspaces,
        _session_revision,
        _common_links,
        _session_links,
        _notes,
        _pinned_sessions,
    ):
        raise OSError("read-only filesystem")

    monkeypatch.setattr(workspaces, "_persist", fail_persist)
    client = TestClient(
        TestServer(
            create_app(
                tmux=FakeTmux([[session]]),
                workspaces=workspaces,
                base_path="",
            )
        )
    )

    try:
        await client.start_server()
        response = await client.put(
            "/api/session-workspace-pin",
            json={"session": session.name, "pinned": True},
        )
        assert response.status == 500
        assert await response.json() == {
            "error": "unable to save session workspace pin"
        }
        assert workspaces.list_pinned_sessions() == ()
    finally:
        await client.close()


@pytest.mark.asyncio
async def test_session_workspace_transfer_api_copies_then_moves_without_duplicates(
    tmp_path,
):
    session = make_session("shared-agent")
    workspaces = WorkspaceStore(
        tmp_path / "workspaces.json",
        id_factory=iter(["source", "destination"]).__next__,
    )
    workspaces.create_workspace(
        name="Source",
        tabs=[session.name, "sidecar"],
        active_session=session.name,
    )
    workspaces.create_workspace(
        name="Destination",
        tabs=["review"],
        active_session="review",
    )
    client = TestClient(
        TestServer(
            create_app(
                tmux=FakeTmux([[session]]),
                workspaces=workspaces,
                base_path="",
            )
        )
    )

    try:
        await client.start_server()
        copied_response = await client.post(
            "/api/session-workspace-transfer",
            json={
                "session": session.name,
                "sourceWorkspaceId": "source",
                "destinationWorkspaceId": "destination",
                "operation": "copy",
                "sessionRevision": 0,
            },
        )
        assert copied_response.status == 200
        copied = await copied_response.json()
        assert copied["destinationAdded"] is True
        assert copied["sourceRemoved"] is False
        assert copied["destinationWorkspace"]["tabs"] == ["review", session.name]
        assert copied["sessionRevision"] == 1

        moved_response = await client.post(
            "/api/session-workspace-transfer",
            json={
                "session": session.name,
                "sourceWorkspaceId": "source",
                "destinationWorkspaceId": "destination",
                "operation": "move",
                "sessionRevision": 1,
            },
        )
        assert moved_response.status == 200
        moved = await moved_response.json()
        assert moved["destinationAlreadyContained"] is True
        assert moved["destinationAdded"] is False
        assert moved["sourceRemoved"] is True
        assert moved["sourceWorkspace"]["tabs"] == ["sidecar"]
        assert moved["destinationWorkspace"]["tabs"].count(session.name) == 1
        assert moved["sessionRevision"] == 2
    finally:
        await client.close()


@pytest.mark.asyncio
async def test_session_workspace_bulk_transfer_is_atomic_and_accepts_saved_session_refs(
    tmp_path,
):
    live_session = make_session("live-session")
    workspaces = WorkspaceStore(
        tmp_path / "workspaces.json",
        id_factory=iter(["source", "destination"]).__next__,
    )
    workspaces.create_workspace(
        name="Source",
        tabs=["ended-a", "ended-b", "ended-c"],
        active_session="ended-a",
    )
    workspaces.create_workspace(
        name="Destination",
        tabs=["review", "ended-b"],
        active_session="review",
    )
    client = TestClient(
        TestServer(
            create_app(
                tmux=FakeTmux([[live_session]]),
                workspaces=workspaces,
                base_path="",
            )
        )
    )

    try:
        await client.start_server()
        response = await client.post(
            "/api/session-workspace-transfer/bulk",
            json={
                "sessions": ["ended-a", "ended-b", "ended-c"],
                "sourceWorkspaceId": "source",
                "destinationWorkspaceId": "destination",
                "operation": "copy",
                "sessionRevision": 0,
            },
        )
        assert response.status == 200
        result = await response.json()
        assert result["sessions"] == ["ended-a", "ended-b", "ended-c"]
        assert result["destinationAlreadyContained"] == ["ended-b"]
        assert result["destinationAdded"] == ["ended-a", "ended-c"]
        assert result["destinationWorkspace"]["tabs"] == [
            "review",
            "ended-b",
            "ended-a",
            "ended-c",
        ]
        assert result["sessionRevision"] == 1

        invalid = await client.post(
            "/api/session-workspace-transfer/bulk",
            json={
                "sessions": ["ended-a", "ended-a"],
                "sourceWorkspaceId": "source",
                "destinationWorkspaceId": "destination",
                "operation": "move",
                "sessionRevision": 1,
            },
        )
        assert invalid.status == 400
        assert await invalid.json() == {
            "error": "sessions contains duplicate session: ended-a"
        }
        assert workspaces.get_workspace("source")["tabs"] == [
            "ended-a",
            "ended-b",
            "ended-c",
        ]
    finally:
        await client.close()


@pytest.mark.asyncio
async def test_session_workspace_transfer_api_validates_request_and_live_session(
    tmp_path,
):
    session = make_session("shared-agent")
    workspaces = WorkspaceStore(
        tmp_path / "workspaces.json",
        id_factory=iter(["source", "destination"]).__next__,
    )
    workspaces.create_workspace(name="Source", tabs=[], active_session=None)
    workspaces.create_workspace(name="Destination", tabs=[], active_session=None)
    client = TestClient(
        TestServer(
            create_app(
                tmux=FakeTmux([[session]]),
                workspaces=workspaces,
                base_path="",
            )
        )
    )

    try:
        await client.start_server()
        invalid = await client.post(
            "/api/session-workspace-transfer",
            json={
                "session": session.name,
                "sourceWorkspaceId": "source",
                "destinationWorkspaceId": "destination",
                "operation": "teleport",
                "sessionRevision": 0,
            },
        )
        assert invalid.status == 400
        assert await invalid.json() == {"error": "operation must be copy or move"}

        same_workspace = await client.post(
            "/api/session-workspace-transfer",
            json={
                "session": session.name,
                "sourceWorkspaceId": "source",
                "destinationWorkspaceId": "source",
                "operation": "copy",
                "sessionRevision": 0,
            },
        )
        assert same_workspace.status == 400

        missing_session = await client.post(
            "/api/session-workspace-transfer",
            json={
                "session": "missing",
                "destinationWorkspaceId": "destination",
                "operation": "copy",
                "sessionRevision": 0,
            },
        )
        assert missing_session.status == 404
    finally:
        await client.close()


@pytest.mark.asyncio
async def test_session_tags_api_replaces_persistent_tags_and_updates_session_payload(
    tmp_path,
):
    session = make_session("tagged-work")
    metadata_path = tmp_path / "titles.json"
    client = TestClient(
        TestServer(
            create_app(
                tmux=FakeTmux([[session]]),
                titles=SessionTitleStore(metadata_path),
                agent_states=FakeAgentStateDetector(
                    [{session.name: AgentState("working", "active")}]
                ),
                base_path="",
            )
        )
    )

    try:
        await client.start_server()
        listed = await (await client.get("/api/sessions")).json()
        assert listed["sessions"][0]["tags"] == []

        response = await client.put(
            "/api/session-tags",
            json={
                "session": session.name,
                "tags": ["background", "work", "review", "work"],
            },
        )
        assert response.status == 200
        assert await response.json() == {
            "session": session.name,
            "tags": ["work", "review", "background"],
        }
        assert SessionTitleStore(metadata_path).get_tags(session.name) == [
            "work",
            "review",
            "background",
        ]

        listed = await (await client.get("/api/sessions")).json()
        assert listed["sessions"][0]["tags"] == [
            "work",
            "review",
            "background",
        ]

        response = await client.put(
            "/api/session-tags", json={"session": session.name, "tags": []}
        )
        assert response.status == 200
        assert await response.json() == {"session": session.name, "tags": []}
        assert SessionTitleStore(metadata_path).get_tags(session.name) == []
    finally:
        await client.close()


@pytest.mark.asyncio
async def test_session_details_api_updates_title_and_tags_in_one_persist(tmp_path):
    session = make_session("details-work")
    metadata_path = tmp_path / "titles.json"
    titles = SessionTitleStore(metadata_path)
    client = TestClient(
        TestServer(
            create_app(tmux=FakeTmux([[session]]), titles=titles, base_path="")
        )
    )

    try:
        await client.start_server()
        response = await client.put(
            "/api/session-details",
            json={
                "session": session.name,
                "title": "  Release review  ",
                "tags": ["urgent", "work", "urgent"],
            },
        )

        assert response.status == 200
        assert await response.json() == {
            "session": session.name,
            "customTitle": "Release review",
            "tags": ["work", "urgent"],
        }
        reloaded = SessionTitleStore(metadata_path)
        assert reloaded.get_title(session.name, identity=session.identity) == "Release review"
        assert reloaded.get_tags(session.name) == ["work", "urgent"]
    finally:
        await client.close()


@pytest.mark.parametrize(
    ("payload", "message"),
    [
        ({"tags": []}, "session is required"),
        ({"session": "agent-one"}, "tags is required"),
        ({"session": 7, "tags": []}, "session must be a string"),
        ({"session": "agent-one", "tags": "work"}, "tags must be an array"),
        (
            {"session": "agent-one", "tags": ["work", 7]},
            "tags must contain only strings",
        ),
        (
            {"session": "agent-one", "tags": ["invented"]},
            "unknown session tag: invented",
        ),
        (
            {"session": "agent-one", "tags": [], "extra": True},
            "unknown field: extra",
        ),
    ],
)
@pytest.mark.asyncio
async def test_session_tags_api_validates_exact_payload(
    tmp_path, payload: object, message: str
):
    session = make_session()
    titles = SessionTitleStore(tmp_path / "titles.json")
    client = TestClient(
        TestServer(create_app(tmux=FakeTmux([[session]]), titles=titles, base_path=""))
    )

    try:
        await client.start_server()
        response = await client.put("/api/session-tags", json=payload)
        assert response.status == 400
        assert await response.json() == {"error": message}
        assert titles.get_tags(session.name) == []
    finally:
        await client.close()


@pytest.mark.asyncio
async def test_session_tags_api_rejects_missing_session_without_persisting(tmp_path):
    metadata_path = tmp_path / "titles.json"
    titles = SessionTitleStore(metadata_path)
    client = TestClient(
        TestServer(create_app(tmux=FakeTmux([[]]), titles=titles, base_path=""))
    )

    try:
        await client.start_server()
        response = await client.put(
            "/api/session-tags",
            json={"session": "missing", "tags": ["work"]},
        )
        assert response.status == 404
        assert await response.json() == {"error": "tmux session not found: missing"}
        assert titles.get_tags("missing") == []
        assert metadata_path.exists() is False
    finally:
        await client.close()


@pytest.mark.asyncio
async def test_session_tags_api_reports_tmux_inventory_failure_as_unavailable(tmp_path):
    titles = SessionTitleStore(tmp_path / "titles.json")
    client = TestClient(
        TestServer(
            create_app(
                tmux=FakeTmux([TmuxError("tmux inventory unavailable")]),
                titles=titles,
                base_path="",
            )
        )
    )

    try:
        await client.start_server()
        response = await client.put(
            "/api/session-tags",
            json={"session": "agent-one", "tags": ["work"]},
        )

        assert response.status == 503
        assert await response.json() == {"error": "tmux inventory unavailable"}
        assert titles.get_tags("agent-one") == []
    finally:
        await client.close()


@pytest.mark.asyncio
async def test_session_tags_api_reports_storage_failure_without_mutating_state(
    tmp_path, monkeypatch
):
    session = make_session()
    titles = SessionTitleStore(tmp_path / "titles.json")
    titles.set_tags(session.name, ["work"])

    def fail_persist(*_args):
        raise OSError("disk full")

    monkeypatch.setattr(titles, "_persist", fail_persist)
    client = TestClient(
        TestServer(
            create_app(tmux=FakeTmux([[session]]), titles=titles, base_path="")
        )
    )

    try:
        await client.start_server()
        response = await client.put(
            "/api/session-tags",
            json={"session": session.name, "tags": ["urgent"]},
        )
        assert response.status == 500
        assert await response.json() == {"error": "unable to save session tags"}
        assert titles.get_tags(session.name) == ["work"]
    finally:
        await client.close()


@pytest.mark.asyncio
async def test_callback_stream_fans_out_initial_and_mutated_snapshots(tmp_path):
    store = WorkspaceStore(
        tmp_path / "workspaces.json",
        id_factory=iter(["workspace-one"]).__next__,
    )
    application = create_app(workspaces=store, base_path="")
    broker = application[CALLBACK_STREAM_BROKER_KEY]
    client = TestClient(TestServer(application))

    try:
        await client.start_server()
        first_response, second_response = await asyncio.gather(
            client.get("/api/callback-sessions/stream"),
            client.get("/api/callback-sessions/stream"),
        )
        first_initial, second_initial = await asyncio.gather(
            read_sse_record(first_response),
            read_sse_record(second_response),
        )
        assert callback_event_payload(first_initial) == callback_event_payload(second_initial)
        assert callback_event_payload(first_initial)["callbackSessions"] == []
        assert broker.subscriber_count == 2

        response = await client.post(
            "/api/workspaces",
            json={
                "name": "Follow up",
                "tabs": ["agent-one"],
                "activeSession": "agent-one",
                "callbackSessions": ["agent-one"],
            },
        )
        assert response.status == 201
        first_changed, second_changed = await asyncio.gather(
            read_sse_record(first_response),
            read_sse_record(second_response),
        )
        first_payload = callback_event_payload(first_changed)
        second_payload = callback_event_payload(second_changed)
        assert first_payload == second_payload
        assert first_payload["callbackSessions"] == ["agent-one"]
        assert first_payload["workspaceCallbacks"] == [{
            "workspaceId": "workspace-one",
            "workspaceName": "Follow up",
            "sessions": ["agent-one"],
        }]

        first_response.close()
        second_response.close()
        await wait_until(lambda: broker.subscriber_count == 0)
    finally:
        await client.close()


@pytest.mark.asyncio
async def test_sessions_stream_shares_one_sampler_across_clients_and_stops_last(
    tmp_path, monkeypatch
):
    monkeypatch.setattr(app_module, "SESSION_STREAM_SAMPLE_SECONDS", 60)
    monkeypatch.setattr(app_module, "SESSION_STREAM_HEARTBEAT_SECONDS", 0.01)
    session = make_session()
    tmux = FakeTmux([[session]])
    release_snapshot = asyncio.Event()
    list_sessions = tmux.list_sessions

    async def deferred_snapshot():
        await release_snapshot.wait()
        return await list_sessions()

    async def read_session_event(response):
        async with asyncio.timeout(1):
            record = await read_sse_record(response)
            while record.startswith(":"):
                record = await read_sse_record(response)
            return record

    monkeypatch.setattr(tmux, "list_sessions", deferred_snapshot)
    detector = FakeAgentStateDetector([{session.name: AgentState("working", "active")}])
    application = create_app(
        tmux=tmux,
        titles=SessionTitleStore(tmp_path / "titles.json"),
        agent_states=detector,
        base_path="",
    )
    broker = application[SESSION_STREAM_BROKER_KEY]
    client = TestClient(TestServer(application))

    try:
        await client.start_server()
        first_response, second_response = await asyncio.gather(
            client.get("/api/sessions/stream"),
            client.get("/api/sessions/stream"),
        )
        # A slow initial snapshot legitimately sends heartbeats before data.
        heartbeats = await asyncio.gather(read_sse_record(first_response), read_sse_record(second_response))
        assert heartbeats == [": heartbeat\n\n", ": heartbeat\n\n"]
        release_snapshot.set()
        first, second = await asyncio.gather(
            read_session_event(first_response),
            read_session_event(second_response),
        )

        assert event_payload(first) == event_payload(second)
        assert tmux.list_calls == 1
        assert broker.subscriber_count == 2
        sampler = broker.sampler_task
        assert sampler is not None
        assert not sampler.done()

        first_response.close()
        await wait_until(lambda: broker.subscriber_count == 1)
        assert broker.sampler_task is sampler
        assert not sampler.done()

        second_response.close()
        await wait_until(lambda: broker.subscriber_count == 0)
        assert broker.sampler_task is None
        assert sampler.done()
        calls_after_disconnect = tmux.list_calls
        await asyncio.sleep(0.03)
        assert tmux.list_calls == calls_after_disconnect
    finally:
        release_snapshot.set()
        await client.close()


@pytest.mark.asyncio
async def test_read_and_unread_updates_wake_session_stream_for_every_client(tmp_path, monkeypatch):
    monkeypatch.setattr(app_module, "SESSION_STREAM_SAMPLE_SECONDS", 60)
    monkeypatch.setattr(app_module, "SESSION_STREAM_HEARTBEAT_SECONDS", 10)
    session = make_session()
    tmux = FakeTmux([[session]])
    tmux.get_session = AsyncMock(return_value=session)
    detector = FakeAgentStateDetector([{session.name: AgentState("working", "active")}])
    client = TestClient(TestServer(create_app(
        tmux=tmux, titles=SessionTitleStore(tmp_path / "titles.json"),
        session_registry=SessionRegistry(tmp_path / "registry.sqlite3"),
        agent_states=detector, base_path="",
    )))
    try:
        await client.start_server()
        responses = await asyncio.gather(
            client.get("/api/sessions/stream"), client.get("/api/sessions/stream"),
        )
        for response in responses:
            initial = event_payload(await read_sse_record(response))
            assert initial["sessions"][0]["readyAttention"] == {
                "latestReadyEvent": 0, "lastCheckedEvent": 0,
            }
        identity = termination_payload()
        for action, observed, expected in [
            ("unread", 0, {"latestReadyEvent": 1, "lastCheckedEvent": 0}),
            ("read", 1, {"latestReadyEvent": 1, "lastCheckedEvent": 1}),
        ]:
            result = await client.post(f"/api/sessions/{session.name}/attention", json={
                **identity, "action": action, "latestReadyEvent": observed,
            })
            assert result.status == 200
            assert await result.json() == {"readyAttention": expected}
            for response in responses:
                snapshot = event_payload(await asyncio.wait_for(read_sse_record(response), 2))
                assert snapshot["sessions"][0]["readyAttention"] == expected
                assert snapshot["sessions"][0]["agentState"] == "working"
        for response in responses:
            response.close()
    finally:
        await client.close()


@pytest.mark.asyncio
async def test_sessions_stream_recovers_after_tmux_error(tmp_path, monkeypatch):
    monkeypatch.setattr(app_module, "SESSION_STREAM_SAMPLE_SECONDS", 0.01)
    monkeypatch.setattr(app_module, "SESSION_STREAM_HEARTBEAT_SECONDS", 1)
    session = make_session()
    tmux = FakeTmux([TmuxError("temporary tmux failure"), [session]])
    detector = FakeAgentStateDetector(
        [{session.name: AgentState("waiting_human", "needs input")}]
    )
    application = create_app(
        tmux=tmux,
        titles=SessionTitleStore(tmp_path / "titles.json"),
        agent_states=detector,
        base_path="",
    )
    client = TestClient(TestServer(application))

    try:
        await client.start_server()
        response = await client.get("/api/sessions/stream")

        payload = event_payload(await read_sse_record(response))
        assert response.status == 200
        assert payload["sessions"][0]["agentState"] == "waiting_human"
        assert tmux.list_calls >= 2
        response.close()
        await wait_until(
            lambda: application[SESSION_STREAM_BROKER_KEY].sampler_task is None
        )
    finally:
        await client.close()


@pytest.mark.asyncio
async def test_application_cleanup_cancels_active_session_sampler(
    tmp_path, monkeypatch
):
    monkeypatch.setattr(app_module, "SESSION_STREAM_SAMPLE_SECONDS", 10)
    monkeypatch.setattr(app_module, "SESSION_STREAM_HEARTBEAT_SECONDS", 10)
    session = make_session()
    tmux = FakeTmux([[session]])
    detector = FakeAgentStateDetector([{session.name: AgentState("working", "active")}])
    application = create_app(
        tmux=tmux,
        titles=SessionTitleStore(tmp_path / "titles.json"),
        agent_states=detector,
        base_path="",
    )
    broker = application[SESSION_STREAM_BROKER_KEY]
    client = TestClient(TestServer(application))
    await client.start_server()
    response = await client.get("/api/sessions/stream")
    event_payload(await read_sse_record(response))
    sampler = broker.sampler_task
    assert sampler is not None

    try:
        # Leave the client connected so only the server shutdown can close it.
        await asyncio.wait_for(client.server.close(), 1)
        assert await asyncio.wait_for(response.content.read(), 1) == b""
    finally:
        await client.close()

    assert broker.closed
    assert broker.subscriber_count == 0
    assert broker.sampler_task is None
    assert sampler.done()
    assert not any(
        task.get_name() == "muxdeck-session-sampler" and not task.done()
        for task in asyncio.all_tasks()
    )


@pytest.mark.asyncio
@pytest.mark.parametrize(
    ("initial_state", "changed_state"),
    [
        (AgentState("working", "active"), AgentState("waiting_human", "needs input")),
        (AgentState("working", "active"), AgentState("running_command", "command active")),
        (AgentState("running_command", "command active"), AgentState("waiting_human", "command finished")),
    ],
)
async def test_sessions_stream_sends_initial_and_changed_snapshots(
    tmp_path, monkeypatch, initial_state, changed_state
):
    monkeypatch.setattr(app_module, "SESSION_STREAM_SAMPLE_SECONDS", 0.01)
    monkeypatch.setattr(app_module, "SESSION_STREAM_HEARTBEAT_SECONDS", 1)
    session = make_session()
    tmux = FakeTmux([[session]])
    detector = FakeAgentStateDetector(
        [
            {session.name: initial_state},
            {session.name: changed_state},
        ]
    )
    titles = SessionTitleStore(tmp_path / "titles.json")
    titles.set_tags(session.name, ["review", "urgent"])
    client = TestClient(
        TestServer(
            create_app(
                tmux=tmux,
                titles=titles,
                agent_states=detector,
                base_path="",
            )
        )
    )

    try:
        await client.start_server()
        response = await client.get("/api/sessions/stream")

        assert response.status == 200
        assert response.headers["Content-Type"].startswith("text/event-stream")
        assert response.headers["Cache-Control"] == "no-cache, no-transform"
        assert response.headers["X-Accel-Buffering"] == "no"

        initial = event_payload(await read_sse_record(response))
        changed = event_payload(await read_sse_record(response))
        assert initial["sessions"][0]["agentState"] == initial_state.name
        assert initial["sessions"][0]["tags"] == ["review", "urgent"]
        assert changed["sessions"][0]["agentState"] == changed_state.name
        assert changed["sessions"][0]["tags"] == ["review", "urgent"]
        assert (
            changed["sessions"][0]["agentStateChangedAt"]
            >= initial["sessions"][0]["agentStateChangedAt"]
        )
        response.close()
        await asyncio.sleep(0.03)
        calls_after_disconnect = tmux.list_calls
        await asyncio.sleep(0.03)
        assert tmux.list_calls == calls_after_disconnect
    finally:
        await client.close()


@pytest.mark.asyncio
async def test_sessions_stream_suppresses_unchanged_events_and_heartbeats(
    tmp_path, monkeypatch
):
    monkeypatch.setattr(app_module, "SESSION_STREAM_SAMPLE_SECONDS", 0.01)
    monkeypatch.setattr(app_module, "SESSION_STREAM_HEARTBEAT_SECONDS", 0.04)
    session = make_session()
    tmux = FakeTmux([[session]])
    detector = FakeAgentStateDetector([{session.name: AgentState("working", "active")}])
    client = TestClient(
        TestServer(
            create_app(
                tmux=tmux,
                titles=SessionTitleStore(tmp_path / "titles.json"),
                agent_states=detector,
                base_path="",
            )
        )
    )

    try:
        await client.start_server()
        response = await client.get("/api/sessions/stream")

        event_payload(await read_sse_record(response))
        heartbeat = await read_sse_record(response)
        assert heartbeat == ": heartbeat\n\n"
        assert tmux.list_calls >= 2
        response.close()
    finally:
        await client.close()
