from __future__ import annotations

import asyncio
import contextlib
import errno
import ipaddress
import json
import logging
import math
import os
import secrets
import sqlite3
import time
from collections.abc import AsyncIterator, Callable, Iterable, Sequence
from dataclasses import dataclass
from functools import partial
from pathlib import Path
from typing import Any
from urllib.parse import SplitResult, quote, urlsplit

from aiohttp import WSMsgType, web

from muxpilot.fencing import receiver_middleware

from .agent_reference import AgentReference, AgentReferenceDetector
from .agent_reference_recovery import AgentReferenceRecovery
from .agent_sources import EXTENDED_TRANSCRIPT_AGENTS
from .agent_transcripts import AgentTranscriptReader, TranscriptChangedError
from .auth import (
    AuthConfigurationError,
    AuthMode,
    AuthPersistenceError,
    AuthStore,
    BasicAuthVerifier,
    RememberedDevice,
    default_auth_path,
    resolve_auth_mode,
)
from .auth_views import (
    describe_browser,
    render_account_page,
    render_auth_mode_page,
    render_login_page,
)
from .blocking_work import BlockingWork, BlockingWorkUnavailable
from .callback_auth import CallbackTokenVerifier, callback_token_allows
from .callback_groups import (
    MAX_CALLBACK_GROUP_MEMBERS,
    MAX_CALLBACK_GROUP_NAME_LENGTH,
    MAX_CALLBACK_GROUPS_PER_SCOPE,
    CallbackGroupConflict,
    CallbackGroupNotFound,
)
from .callback_messages import (
    MAX_CALLBACK_MESSAGE_LENGTH,
    MAX_PENDING_CALLBACK_MESSAGES,
    CallbackMessageConflict,
    CallbackMessageNotFound,
    CallbackMessageStore,
    CallbackMessageStoreUnavailable,
    default_callback_messages_path,
)
from .clipboard_upload import (
    ClipboardFile,
    ClipboardUploader,
    ClipboardUploadError,
    prepare_clipboard_file,
)
from .control_auth import (
    ControlTokenVerifier,
    control_token_allows,
    control_token_conflicts_with_callback,
)
from .file_browser import (
    ENTRY_KINDS,
    MAX_FILE_UPLOAD_BYTES,
    MAX_TEXT_WRITE_BODY_BYTES,
    MAX_TEXT_WRITE_BYTES,
    FileBrowserArchive,
    FileBrowserArchiveLimitError,
    FileBrowserConflictError,
    FileBrowserContentTooLargeError,
    FileBrowserDestinationExistsError,
    FileBrowserDirectoryNotEmptyError,
    FileBrowserDownload,
    FileBrowserHtmlPreview,
    FileBrowserHtmlTooLargeError,
    FileBrowserImagePreview,
    FileBrowserImageTooLargeError,
    FileBrowserPartialDeleteError,
    FileBrowserPathOutsideRootError,
    FileBrowserPdfPreview,
    FileBrowserPdfTooLargeError,
    FileBrowserSvgPreview,
    FileBrowserSvgTooLargeError,
    FileBrowserUnsupportedFileError,
    FileBrowserUnsupportedHtmlError,
    FileBrowserUnsupportedImageError,
    FileBrowserUnsupportedPdfError,
    FileBrowserUnsupportedSvgError,
    copy_entry,
    create_download_archive,
    create_entry,
    delete_entry,
    list_directory,
    move_entry,
    preview_file,
    resolve_browse_boundary,
    resolve_browse_root,
    resolve_browse_target,
    resolve_file_download,
    resolve_file_html_preview,
    resolve_file_image_preview,
    resolve_file_pdf_preview,
    resolve_file_svg_preview,
    search_files,
    upload_file,
    write_text_file,
)
from .fold_recovery import register_fold_recovery_routes
from .history import SnapshotStore
from .history_worker import HistoryWorker, scrollback_work, submitted_work
from .host_metrics import (
    HOST_METRIC_RANGES,
    HostMetricsSampler,
    HostMetricsUnavailableError,
)
from .html_preview import (
    HtmlPreviewAsset,
    HtmlPreviewGrant,
    HtmlPreviewGrantStore,
    resolve_html_preview_asset,
)
from .launch_requests import (
    MAX_LAUNCH_REQUESTS,
    LaunchRequestConflictError,
    LaunchRequestFailedError,
    LaunchRequestStore,
    LaunchRequestUnavailableError,
    LaunchRequestUncertainError,
    validate_request_id,
)
from .local_diagnostics import local_diagnostics
from .messages import (
    MessageNotFoundError,
    SessionMessageStore,
    validate_message_state,
    validate_message_text,
    validate_session_name,
)
from .metadata import SessionTitleStore, normalize_tags, normalize_title
from .note_capture_api import (
    NoteCaptureService,
    create_note_capture_service,
    register_note_capture_routes,
)
from .notes_api import note_api_capabilities, register_note_routes
from .pty_bridge import PtyBridge, clamp_size
from .scrollback import (
    ScrollbackRecorder,
    ScrollbackStore,
    ScrollbackStoreUnavailable,
    default_scrollback_path,
    session_identity,
)
from .session_completion import SessionCompletionMonitor
from .session_control import (
    SESSION_CONTROL_BUSY,
    SESSION_CONTROL_STATUS_HEADER,
    SessionControlBusy,
    SessionMutationLock,
    session_control_middleware,
    session_verification,
    stop_slow_request_timer,
    task_stack,
)
from .session_registry import (
    RecoveryRecord,
    RecoveryRecordNotFoundError,
    SessionRegistry,
    SessionRegistryUnavailable,
)
from .shortcuts import (
    ShortcutRevisionConflict,
    ShortcutStore,
    ShortcutStoreUnavailable,
)
from .snippets import (
    SnippetRevisionConflict,
    SnippetStore,
    SnippetStoreUnavailable,
)
from .status import (
    AgentState,
    AgentStateDetector,
    classify_agent_state,
    classify_agent_type,
)
from .submitted_messages import (
    SubmittedMessageStore,
    SubmittedMessageStoreUnavailable,
    default_submitted_messages_path,
)
from .tmux import (
    MAX_ENVIRONMENT_ENTRIES,
    MAX_LAUNCH_ARGUMENTS,
    MAX_LAUNCH_BYTES,
    MAX_PANE_CAPTURE_BYTES,
    MAX_PANE_CAPTURE_LINES,
    MAX_PANE_INPUT_BYTES,
    MAX_PANE_INPUT_KEYS,
    TERMINAL_HISTORY_ACTIONS,
    TMUX_INPUT_KEYS,
    TMUX_LAUNCH_MODES,
    Session,
    SubmittedInput,
    TmuxClient,
    TmuxError,
    TmuxPaneInputUnavailableError,
    TmuxRenameUnverifiedError,
    TmuxSessionIdentityChangedError,
    TmuxSessionNotFoundError,
    validate_tmux_input_options,
    validate_tmux_launch_options,
    validate_tmux_new_session_name,
    validate_tmux_pane_id,
    validate_tmux_session_id,
    validate_tmux_session_name,
    validate_tmux_start_directory,
)
from .uploads import (
    MAX_ATTACHMENT_UPLOAD_BYTES,
    AttachmentStorageFullError,
    AttachmentStore,
)
from .work_links import (
    WorkLinkStore,
    WorkLinksUnavailable,
    default_work_links_path,
    work_link_capabilities,
)
from .work_links_api import register_work_link_routes
from .worker_link import resolve_worker_terminal
from .workspace_views import (
    ViewAttachment,
    WorkspaceViewRegistry,
    validate_view_id,
    validate_view_scope,
)
from .workspaces import (
    WorkspaceForgetSnapshot,
    WorkspaceNotFoundError,
    WorkspaceOrderMismatchError,
    WorkspacePinCapacityError,
    WorkspaceResourceConflictError,
    WorkspaceResourceNotFoundError,
    WorkspaceSessionRevisionConflict,
    WorkspaceStore,
    WorkspaceStoreUnavailable,
    WorkspaceTransferConflictError,
    WorkspaceUpdateConflict,
    validate_workspace_quick_links,
    workspace_api_capabilities,
)

LOGGER = logging.getLogger("muxdeck")
ROOT = Path(__file__).resolve().parent.parent
DIST = ROOT / "dist"
MAX_INPUT_BYTES = 1024 * 1024
CLAUDE_SCROLL_CONTINUATION_SECONDS = 0.75
FORGET_UNDO_SECONDS = 30.0
TMUX_KEY = web.AppKey("tmux", TmuxClient)
SNAPSHOTS_KEY = web.AppKey("snapshots", SnapshotStore)
TITLES_KEY = web.AppKey("titles", SessionTitleStore)
MESSAGES_KEY = web.AppKey("messages", SessionMessageStore)
SNIPPETS_KEY = web.AppKey("snippets", SnippetStore)
SHORTCUTS_KEY = web.AppKey("shortcuts", ShortcutStore)
WORKSPACES_KEY = web.AppKey("workspaces", WorkspaceStore)
WORKSPACE_VIEWS_KEY = web.AppKey("workspace_views", WorkspaceViewRegistry)
CALLBACK_MESSAGES_KEY = web.AppKey("callback_messages", CallbackMessageStore)
ATTACHMENTS_KEY = web.AppKey("attachments", AttachmentStore)
AGENT_STATES_KEY = web.AppKey("agent_states", AgentStateDetector)
BASE_PATH_KEY = web.AppKey("base_path", str)
TRUSTED_ORIGINS_KEY = web.AppKey("trusted_origins", frozenset)
AUTH_KEY = web.AppKey("auth", AuthStore)
AUTH_MODE_KEY = web.AppKey("auth_mode", AuthMode)
BASIC_AUTH_KEY = web.AppKey("basic_auth", BasicAuthVerifier)
CALLBACK_TOKEN_KEY = web.AppKey("callback_token", CallbackTokenVerifier)
CONTROL_TOKEN_KEY = web.AppKey("control_token", ControlTokenVerifier)
CONTROL_AUTHORIZATION_REQUEST_KEY = web.RequestKey("muxdeck_control_authorization", str)
LAUNCH_REQUESTS_KEY = web.AppKey("launch_requests", LaunchRequestStore)
LAUNCH_REQUEST_LOCK_KEY = web.AppKey("launch_request_lock", asyncio.Lock)
AUTH_COOKIE_SECURE_KEY = web.AppKey("auth_cookie_secure", bool)
LOGIN_SEMAPHORE_KEY = web.AppKey("login_semaphore", asyncio.Semaphore)
AUTH_WORK_KEY = web.AppKey("auth_work", BlockingWork)
CONTROL_AUTH_WORK_KEY = web.AppKey("control_auth_work", BlockingWork)
FILE_ARCHIVE_SEMAPHORE_KEY = web.AppKey(
    "file_archive_semaphore",
    asyncio.Semaphore,
)
AUTH_DEVICE_REQUEST_KEY = web.RequestKey("muxdeck_auth_device", RememberedDevice)
AUTH_COOKIE_VALUE_REQUEST_KEY = web.RequestKey("muxdeck_auth_cookie_value", str)
SESSION_RENAME_LOCK_KEY = web.AppKey("session_rename_lock", SessionMutationLock)
FILE_BROWSER_ROOT_KEY = web.AppKey("file_browser_root", Path)
HTML_PREVIEW_GRANTS_KEY = web.AppKey("html_preview_grants", HtmlPreviewGrantStore)
HTML_PREVIEW_GRANT_REQUEST_KEY = web.RequestKey("html_preview_grant", HtmlPreviewGrant)
HTML_PREVIEW_ROUTE_NAME = "html-preview-asset"
HOST_METRICS_KEY = web.AppKey("host_metrics", HostMetricsSampler)
SESSION_REGISTRY_KEY = web.AppKey("session_registry", SessionRegistry)
SESSION_COMPLETION_KEY = web.AppKey("session_completion", SessionCompletionMonitor)
WORK_LINKS_KEY = web.AppKey("work_links", WorkLinkStore)
NOTE_CAPTURES_KEY = web.AppKey("note_captures", NoteCaptureService)
AGENT_REFERENCES_KEY = web.AppKey("agent_references", AgentReferenceDetector)
AGENT_RECOVERY_KEY = web.AppKey("agent_recovery", AgentReferenceRecovery)
AGENT_TRANSCRIPTS_KEY = web.AppKey("agent_transcripts", AgentTranscriptReader)
CLIPBOARD_KEY = web.AppKey("clipboard_uploader", ClipboardUploader)
TRANSCRIPT_READ_LIMIT_KEY = web.AppKey("transcript_read_limit", asyncio.Semaphore)
SUBMITTED_MESSAGES_KEY = web.AppKey("submitted_messages", SubmittedMessageStore)
SCROLLBACK_KEY = web.AppKey("scrollback", ScrollbackStore)
SCROLLBACK_RECORDER_KEY = web.AppKey("scrollback_recorder", ScrollbackRecorder)
SUBMITTED_MESSAGE_POLL_SECONDS = 5.0
SESSION_STREAM_SAMPLE_SECONDS = 1.0
SESSION_STREAM_HEARTBEAT_SECONDS = 15.0
CALLBACK_STREAM_HEARTBEAT_SECONDS = 15.0
WORKSPACE_STREAM_HEARTBEAT_SECONDS = 15.0
SESSION_INVENTORY_TIMEOUT_SECONDS = 8.0
INVENTORY_REFERENCES_TIMEOUT_SECONDS = 1.0
SERVER_SHUTDOWN_TIMEOUT_SECONDS = 3.0
SAFE_HTTP_METHODS = frozenset({"GET", "HEAD", "OPTIONS"})
DEFAULT_ORIGIN_PORTS = {"http": 80, "https": 443}
AUTH_COOKIE_NAME = "muxdeck_device"
AUTH_COOKIE_MAX_AGE_SECONDS = 400 * 24 * 60 * 60
FILE_ARCHIVE_STREAM_CHUNK_BYTES = 512 * 1024
BASIC_AUTH_CHALLENGE = 'Basic realm="Muxdeck", charset="UTF-8"'
NormalizedOrigin = tuple[str, str, int | None]
NormalizedHost = tuple[str, int | None]


@dataclass(frozen=True)
class ForgottenSession:
    record: RecoveryRecord
    workspace_snapshot: WorkspaceForgetSnapshot
    expires_at: int
    deadline: float


def _file_content_disposition(
    name: str,
    disposition: str,
    *,
    fallback: str,
) -> str:
    ascii_name = name.encode("ascii", "ignore").decode("ascii")
    fallback_name = "".join(
        character
        if character.isalnum() or character in {" ", ".", "_", "-"}
        else "_"
        for character in ascii_name
    ).strip() or fallback
    return (
        f'{disposition}; filename="{fallback_name}"; '
        f"filename*=UTF-8''{quote(name, safe='')}"
    )


def _html_preview_headers(request: web.Request, grant: HtmlPreviewGrant) -> dict[str, str]:
    # A scheme-less host source inherits HTTPS at the reverse proxy. The host
    # has already passed request_security_middleware; no forwarded header is trusted.
    source = (
        f"{request.host}{quote(request.app[BASE_PATH_KEY], safe='/')}"
        f"/preview/{grant.token}/"
    )
    cdns = (
        "https://cdn.jsdelivr.net https://cdnjs.cloudflare.com "
        "https://unpkg.com https://esm.sh https://cdn.plot.ly https://d3js.org"
    )
    return {
        "Cache-Control": "private, no-store",
        "Referrer-Policy": "no-referrer",
        "Access-Control-Allow-Origin": "*",
        "Cross-Origin-Resource-Policy": "cross-origin",
        "X-Frame-Options": "DENY",
        "Content-Security-Policy": (
            "sandbox allow-scripts; default-src 'none'; base-uri 'none'; "
            "form-action 'none'; frame-ancestors 'none'; frame-src 'none'; "
            "object-src 'none'; worker-src 'none'; "
            f"script-src 'unsafe-inline' 'unsafe-eval' data: blob: {source} {cdns}; "
            f"style-src 'unsafe-inline' {source} {cdns} https://fonts.googleapis.com; "
            f"img-src {source} data: blob:; "
            f"font-src {source} data: https://fonts.gstatic.com {cdns}; "
            f"media-src {source} data: blob:; connect-src {source}"
        ),
    }


class SessionSnapshotBuilder:
    def __init__(
        self,
        tmux: TmuxClient,
        titles: SessionTitleStore,
        agent_states: AgentStateDetector,
        clock: Callable[[], float] = time.time,
        messages: SessionMessageStore | None = None,
        mutation_lock: SessionMutationLock | None = None,
        workspaces: WorkspaceStore | None = None,
        registry: SessionRegistry | None = None,
        agent_references: AgentReferenceDetector | None = None,
        work_links: WorkLinkStore | None = None,
        agent_recovery: AgentReferenceRecovery | None = None,
    ) -> None:
        self._tmux = tmux
        self._titles = titles
        self._agent_states = agent_states
        self._messages = messages
        self._mutation_lock = mutation_lock
        self._workspaces = workspaces
        self._registry = registry
        self._agent_references = agent_references
        self._agent_recovery = agent_recovery
        self._work_links = work_links
        self._clock = clock
        self._lock = asyncio.Lock()
        self._state_history: dict[str, tuple[str, str, int]] = {}
        self._inventory_epoch = secrets.token_hex(16)
        self._inventory_revision = 0
        self._last_inventory: str | None = None
        self._published: dict[str, Any] | None = None

    async def build(self, *, recover_references: bool = False) -> dict[str, Any]:
        try:
            async with asyncio.timeout(SESSION_INVENTORY_TIMEOUT_SECONDS):
                async with self._lock:
                    return await self._sample(recover_references=recover_references)
        except TimeoutError as error:
            raise TmuxError("session inventory timed out") from error

    async def _sample(self, *, recover_references: bool) -> dict[str, Any]:
        lock = self._mutation_lock
        revision = lock.revision if lock is not None else 0
        items = await self._tmux.list_sessions()
        states = await self._agent_states.detect_sessions(self._tmux, items)
        references: dict[str, AgentReference] = {}
        if self._agent_references is not None:
            if recover_references:
                references = await self._agent_references.detect_sessions(items)
            else:
                # Conversation discovery augments the inventory. A wedged
                # worker must not spend the control probe's time budget.
                try:
                    async with asyncio.timeout(INVENTORY_REFERENCES_TIMEOUT_SECONDS):
                        references = await self._agent_references.detect_sessions(items)
                except (TimeoutError, BlockingWorkUnavailable):
                    references = {
                        item.name: AgentReference(classify_agent_type(item.active_pane), None)
                        for item in items
                    }
        recovered = (await self._agent_recovery.recover_sessions(items)
                     if recover_references and self._agent_recovery is not None else {})
        reconcile = lock is None or lock.unchanged(revision)
        # A rename may have reached tmux while its name-keyed metadata is still
        # being migrated. Skip reconciliation of a raced sample and replay the
        # last complete inventory, if there has been one since startup.
        if not reconcile:
            if recover_references:
                raise TmuxError("session inventory changed during history refresh")
            if self._published is not None:
                return self._published
        payload = self._assemble(items, states, references, recovered, reconcile=reconcile)
        serialized = json.dumps(payload, ensure_ascii=False, separators=(",", ":"))
        if serialized != self._last_inventory:
            self._inventory_revision += 1
            self._last_inventory = serialized
        result = {
            **payload,
            "inventoryVersion": {
                "epoch": self._inventory_epoch,
                "revision": self._inventory_revision,
            },
        }
        if reconcile:
            self._published = result
        return result

    async def get_live_session(self, name: str) -> dict[str, Any]:
        """Resolve a terminal target without waiting for inventory sampling."""
        item = await self._tmux.get_session(name)
        state = classify_agent_state(item.active_pane)
        return self._session_record(
            item, state, int(self._clock()),
            AgentReference(classify_agent_type(item.active_pane), None),
            workspace_pins=self._workspace_pins(),
        )

    def _workspace_pins(self) -> set[str]:
        try:
            return set(self._workspaces.list_pinned_sessions()) if self._workspaces is not None else set()
        except WorkspaceStoreUnavailable:
            return set()

    def _session_record(
        self, item: Session, state: AgentState, changed_at: int, reference: AgentReference | None,
        *, workspace_pins: set[str],
    ) -> dict[str, Any]:
        record = item.to_dict()
        for pane, pane_record in zip(item.panes, record["panes"], strict=True):
            pane_agent_type = classify_agent_type(pane)
            if pane_agent_type is not None:
                pane_record["agentType"] = pane_agent_type
        record.update(
            {
                "agentState": state.name,
                "agentStateReason": state.reason,
                "agentStateChangedAt": changed_at,
                "customTitle": self._titles.get_title(item.name, identity=item.identity),
                "starred": self._titles.is_starred(item.name),
                "ignored": self._titles.is_ignored(item.name),
                "workspacePinned": item.name in workspace_pins,
                "tags": self._titles.get_tags(item.name),
                "memorandumCount": self._messages.count_messages(item.name) if self._messages is not None else 0,
                "queuedMessageCount": self._messages.count_queued_messages(item.name) if self._messages is not None else 0,
                "agentType": reference.agent_type if reference else None,
                "agentSessionId": reference.session_id if reference else None,
            }
        )
        return record

    def _assemble(
        self, items: list[Session], states: dict[str, AgentState],
        references: dict[str, AgentReference], recovered: dict[str, list[AgentReference]],
        *, reconcile: bool,
    ) -> dict[str, list[dict[str, Any]]]:
        # No awaits between checking the mutation revision and updating history.
        registry = self._registry if reconcile else None
        observed_at = int(self._clock())
        attention = (
            registry.observe_ready_attention(items, {name: state.name for name, state in states.items()})
            if registry is not None else {}
        )
        recoverable_sessions = (
            registry.reconcile(items, references, observed_at=observed_at, recovered_references=recovered)
            if registry is not None
            else []
        )
        if registry is not None and self._workspaces is not None:
            try:
                registry.sync_history_workspaces(self._workspaces.list_workspaces())
            except WorkspaceStoreUnavailable:
                pass
        if registry is not None:
            registry.record_history_titles(
                (item, self._titles.get_title(item.name, identity=item.identity)) for item in items
            )
        next_state_history: dict[str, tuple[str, str, int]] = {}
        payload: list[dict[str, Any]] = []
        work_link_snapshot = None
        if self._work_links is not None:
            try:
                work_link_snapshot = self._work_links.summary_snapshot()
            except WorkLinksUnavailable:
                # A damaged auxiliary store must not take terminals offline.
                pass
        workspace_pins = self._workspace_pins()

        for item in items:
            state = states[item.name]
            previous = self._state_history.get(item.name)
            changed_at = (
                previous[2]
                if previous is not None
                and previous[0] == item.id
                and previous[1] == state.name
                else observed_at
            )
            next_state_history[item.name] = (item.id, state.name, changed_at)

            record = self._session_record(
                item, state, changed_at, references.get(item.name), workspace_pins=workspace_pins,
            )
            if item.name in attention:
                record["readyAttention"] = attention[item.name]
            if self._work_links is not None:
                record["workLinksAvailable"] = work_link_snapshot is not None
            if work_link_snapshot is not None and self._registry is not None:
                history = self._registry.history_for_identity(
                    item.id, item.created, item.server_started, item.server_pid,
                )
                record.update({
                    "workLinksEnabled": work_link_snapshot["enabled"],
                    "workLinksRevision": work_link_snapshot["revision"],
                    "workLinks": work_link_snapshot["sessions"].get(history["id"], []) if history else [],
                })
            payload.append(record)

        # Dropping absent names makes a later reappearance a fresh observation.
        self._state_history = next_state_history
        result = {"sessions": payload}
        if self._registry is not None:
            result["recoverableSessions"] = [
                record.to_dict() for record in recoverable_sessions
            ]
        return result


SESSION_SNAPSHOTS_KEY = web.AppKey("session_snapshots", SessionSnapshotBuilder)
SessionStreamQueue = asyncio.Queue[str | None]


class SessionStreamBroker:
    def __init__(
        self,
        snapshots: SessionSnapshotBuilder,
        sample_seconds: float = SESSION_STREAM_SAMPLE_SECONDS,
    ) -> None:
        self._snapshots = snapshots
        self._sample_seconds = sample_seconds
        self._subscribers: set[SessionStreamQueue] = set()
        self._latest: str | None = None
        self._sampler: asyncio.Task[None] | None = None
        self._lock = asyncio.Lock()
        self._closed = False
        self._changed = asyncio.Event()

    @property
    def subscriber_count(self) -> int:
        return len(self._subscribers)

    @property
    def sampler_task(self) -> asyncio.Task[None] | None:
        return self._sampler

    @property
    def closed(self) -> bool:
        return self._closed

    async def subscribe(self) -> SessionStreamQueue:
        queue: SessionStreamQueue = asyncio.Queue(maxsize=1)
        async with self._lock:
            if self._closed:
                raise RuntimeError("session stream broker is closed")
            self._subscribers.add(queue)
            if self._latest is not None:
                queue.put_nowait(self._latest)
            if self._sampler is None:
                self._sampler = asyncio.create_task(
                    self._sample_loop(), name="muxdeck-session-sampler"
                )
        return queue

    async def unsubscribe(self, queue: SessionStreamQueue) -> None:
        sampler: asyncio.Task[None] | None = None
        async with self._lock:
            self._subscribers.discard(queue)
            if not self._subscribers and self._sampler is not None:
                sampler = self._sampler
                self._sampler = None
                self._latest = None
        if sampler is not None:
            sampler.cancel()
            await asyncio.gather(sampler, return_exceptions=True)

    async def close(self) -> None:
        async with self._lock:
            self._closed = True
            subscribers = tuple(self._subscribers)
            self._subscribers.clear()
            sampler = self._sampler
            self._sampler = None
            self._latest = None
            for queue in subscribers:
                self._offer_latest(queue, None)
        if sampler is not None:
            sampler.cancel()
            await asyncio.gather(sampler, return_exceptions=True)

    async def _sample_loop(self) -> None:
        current_task = asyncio.current_task()
        while True:
            self._changed.clear()
            try:
                payload = await self._snapshots.build()
            except TmuxError as error:
                LOGGER.debug("Unable to refresh session stream: %s", error)
            except Exception:
                LOGGER.exception("Unexpected session stream sampling failure")
            else:
                serialized = json.dumps(
                    payload, ensure_ascii=False, separators=(",", ":")
                )
                async with self._lock:
                    if self._sampler is not current_task or self._closed:
                        return
                    if serialized != self._latest:
                        self._latest = serialized
                        for queue in self._subscribers:
                            self._offer_latest(queue, serialized)
            try:
                await asyncio.wait_for(self._changed.wait(), timeout=self._sample_seconds)
            except TimeoutError:
                pass

    def notify_change(self) -> None:
        self._changed.set()

    @staticmethod
    def _offer_latest(queue: SessionStreamQueue, snapshot: str | None) -> None:
        if queue.full():
            queue.get_nowait()
        queue.put_nowait(snapshot)


SESSION_STREAM_BROKER_KEY = web.AppKey("session_stream_broker", SessionStreamBroker)

CallbackStreamQueue = asyncio.Queue[str | None]


class CallbackStreamBroker:
    """Fan out the latest callback snapshot to every authenticated browser tab."""

    def __init__(self) -> None:
        self._subscribers: set[CallbackStreamQueue] = set()
        self._latest: str | None = None
        self._lock = asyncio.Lock()
        self._closed = False

    @property
    def subscriber_count(self) -> int:
        return len(self._subscribers)

    @property
    def closed(self) -> bool:
        return self._closed

    def publish(self, snapshot: dict[str, Any]) -> None:
        """Offer a changed snapshot without queueing unbounded history."""
        if self._closed:
            return
        serialized = json.dumps(snapshot, ensure_ascii=False, separators=(",", ":"))
        if serialized == self._latest:
            return
        self._latest = serialized
        for queue in tuple(self._subscribers):
            self._offer_latest(queue, serialized)

    async def subscribe(self) -> CallbackStreamQueue:
        queue: CallbackStreamQueue = asyncio.Queue(maxsize=1)
        async with self._lock:
            if self._closed:
                raise RuntimeError("callback stream broker is closed")
            self._subscribers.add(queue)
            if self._latest is not None:
                queue.put_nowait(self._latest)
        return queue

    async def unsubscribe(self, queue: CallbackStreamQueue) -> None:
        async with self._lock:
            self._subscribers.discard(queue)

    async def close(self) -> None:
        async with self._lock:
            self._closed = True
            subscribers = tuple(self._subscribers)
            self._subscribers.clear()
            self._latest = None
            for queue in subscribers:
                self._offer_latest(queue, None)

    @staticmethod
    def _offer_latest(queue: CallbackStreamQueue, snapshot: str | None) -> None:
        if queue.full():
            queue.get_nowait()
        queue.put_nowait(snapshot)


CALLBACK_STREAM_BROKER_KEY = web.AppKey(
    "callback_stream_broker", CallbackStreamBroker
)


class WorkspaceStreamBroker:
    """Share workspace and callback snapshots on one bounded browser stream."""

    def __init__(self) -> None:
        self._channels: dict[str, CallbackStreamBroker] = {}
        self._closed = False

    @property
    def subscriber_count(self) -> int:
        return sum(channel.subscriber_count for channel in self._channels.values())

    @property
    def closed(self) -> bool:
        return self._closed

    async def subscribe(
        self,
        workspace_id: str,
        workspace: dict[str, Any] | None,
        callbacks: dict[str, Any],
    ) -> CallbackStreamQueue:
        if self._closed:
            raise RuntimeError("workspace stream broker is closed")
        channel = self._channels.setdefault(workspace_id, CallbackStreamBroker())
        channel.publish({"workspace": workspace, "callbacks": callbacks})
        return await channel.subscribe()

    def publish(
        self, workspaces: list[dict[str, Any]], callbacks: dict[str, Any]
    ) -> None:
        by_id = {workspace["id"]: workspace for workspace in workspaces}
        for workspace_id, channel in self._channels.items():
            channel.publish({
                "workspace": by_id.get(workspace_id), "callbacks": callbacks
            })

    async def unsubscribe(self, workspace_id: str, queue: CallbackStreamQueue) -> None:
        channel = self._channels.get(workspace_id)
        if channel is not None:
            await channel.unsubscribe(queue)
            if channel.subscriber_count == 0:
                self._channels.pop(workspace_id, None)

    async def close(self) -> None:
        self._closed = True
        channels = tuple(self._channels.values())
        self._channels.clear()
        for channel in channels:
            await channel.close()


WORKSPACE_STREAM_BROKER_KEY = web.AppKey(
    "workspace_stream_broker", WorkspaceStreamBroker
)


def normalize_base_path(value: str) -> str:
    value = "/" + value.strip("/")
    return "" if value == "/" else value


def json_error(message: str, status: int) -> web.Response:
    return web.json_response({"error": message}, status=status)


def parse_int(value: str | None, default: int) -> int:
    try:
        return int(value) if value is not None else default
    except ValueError:
        return default


def _normalized_hostname(hostname: str | None) -> str | None:
    if hostname is None:
        return None
    normalized = hostname.casefold().rstrip(".")
    if not normalized or any(character.isspace() for character in normalized):
        return None
    return normalized


def _split_origin(value: str, *, allow_path: bool = False) -> SplitResult | None:
    if not value or value != value.strip():
        return None
    try:
        parsed = urlsplit(value)
        # Accessing these properties performs urllib's bracket and port validation.
        hostname = parsed.hostname
        _ = parsed.port
    except ValueError:
        return None
    if (
        parsed.scheme.casefold() not in DEFAULT_ORIGIN_PORTS
        or hostname is None
        or parsed.username is not None
        or parsed.password is not None
        or parsed.query
        or parsed.fragment
        or (parsed.path not in {"", "/"} and not allow_path)
        or parsed.netloc.endswith(":")
    ):
        return None
    return parsed


def _normalize_origin(
    value: str, *, allow_path: bool = False
) -> NormalizedOrigin | None:
    parsed = _split_origin(value, allow_path=allow_path)
    if parsed is None:
        return None
    scheme = parsed.scheme.casefold()
    hostname = _normalized_hostname(parsed.hostname)
    if hostname is None:
        return None
    port = parsed.port
    if port == DEFAULT_ORIGIN_PORTS[scheme]:
        port = None
    return scheme, hostname, port


def _normalize_host(value: str | None) -> NormalizedHost | None:
    if value is None or not value or value != value.strip():
        return None
    try:
        parsed = urlsplit(f"//{value}")
        hostname = parsed.hostname
        port = parsed.port
    except ValueError:
        return None
    if (
        hostname is None
        or parsed.username is not None
        or parsed.password is not None
        or parsed.path
        or parsed.query
        or parsed.fragment
        or parsed.netloc.endswith(":")
    ):
        return None
    normalized_hostname = _normalized_hostname(hostname)
    if normalized_hostname is None:
        return None
    return normalized_hostname, port


def _host_matches_origin(host: NormalizedHost, origin: NormalizedOrigin) -> bool:
    scheme, origin_hostname, origin_port = origin
    host_hostname, host_port = host
    if host_hostname != origin_hostname:
        return False
    if host_port is None:
        return origin_port is None
    effective_origin_port = (
        origin_port if origin_port is not None else DEFAULT_ORIGIN_PORTS[scheme]
    )
    return host_port == effective_origin_port


def _is_loopback_host(host: NormalizedHost) -> bool:
    hostname, _ = host
    if hostname == "localhost" or hostname.endswith(".localhost"):
        return True
    try:
        address = ipaddress.ip_address(hostname.split("%", 1)[0])
    except ValueError:
        return False
    if address.is_loopback:
        return True
    return bool(
        address.version == 6 and address.ipv4_mapped and address.ipv4_mapped.is_loopback
    )


def _parse_trusted_origins(values: Iterable[str]) -> frozenset[NormalizedOrigin]:
    origins: set[NormalizedOrigin] = set()
    for raw_value in values:
        value = raw_value.strip()
        if not value:
            continue
        origin = _normalize_origin(value)
        if origin is None:
            raise ValueError(
                "MUXDECK_TRUSTED_ORIGINS entries must be absolute http(s) origins"
            )
        origins.add(origin)
    return frozenset(origins)


def _is_trusted_host(
    host: NormalizedHost,
    trusted_origins: frozenset[NormalizedOrigin],
) -> bool:
    return _is_loopback_host(host) or any(
        _host_matches_origin(host, origin) for origin in trusted_origins
    )


def _browser_origin_is_trusted(
    request: web.Request,
    host: NormalizedHost,
    trusted_origins: frozenset[NormalizedOrigin],
) -> bool:
    origin_values = request.headers.getall("Origin", [])
    if origin_values:
        if len(origin_values) != 1:
            return False
        origin = _normalize_origin(origin_values[0])
        if origin is None or not _host_matches_origin(host, origin):
            return False
        return _is_loopback_host(host) or origin in trusted_origins

    # Non-browser clients may omit Origin. If a browser does so, Fetch Metadata
    # still distinguishes same-origin navigation from a cross-site request.
    referer_values = request.headers.getall("Referer", [])
    if referer_values:
        if len(referer_values) != 1:
            return False
        referer_origin = _normalize_origin(referer_values[0], allow_path=True)
        if referer_origin is None or not _host_matches_origin(host, referer_origin):
            return False
        if not _is_loopback_host(host) and referer_origin not in trusted_origins:
            return False

    fetch_site = request.headers.get("Sec-Fetch-Site", "").casefold()
    return not fetch_site or fetch_site in {"same-origin", "none"}


def _configured_bool(value: str | None, *, default: bool) -> bool:
    if value is None:
        return default
    normalized = value.strip().casefold()
    if normalized in {"1", "true", "yes", "on"}:
        return True
    if normalized in {"0", "false", "no", "off"}:
        return False
    raise ValueError("boolean configuration must be true/false, yes/no, on/off, or 1/0")


def _auth_cookie_path(prefix: str) -> str:
    return prefix or "/"


def _set_auth_cookie(
    response: web.StreamResponse,
    value: str,
    *,
    prefix: str,
    secure: bool,
) -> None:
    response.set_cookie(
        AUTH_COOKIE_NAME,
        value,
        max_age=AUTH_COOKIE_MAX_AGE_SECONDS,
        path=_auth_cookie_path(prefix),
        secure=secure,
        httponly=True,
        samesite="Strict",
    )


def _clear_auth_cookie(
    response: web.StreamResponse, *, prefix: str, secure: bool
) -> None:
    response.del_cookie(
        AUTH_COOKIE_NAME,
        path=_auth_cookie_path(prefix),
        secure=secure,
        httponly=True,
        samesite="Strict",
    )


def _see_other(location: str) -> web.Response:
    return web.Response(status=303, headers={"Location": location})


def _default_auth_destination(prefix: str) -> str:
    return f"{prefix}/" if prefix else "/"


def _safe_auth_destination(value: object, prefix: str) -> str:
    fallback = _default_auth_destination(prefix)
    if not isinstance(value, str) or not value or len(value) > 4096:
        return fallback
    try:
        parsed = urlsplit(value)
    except ValueError:
        return fallback
    if (
        parsed.scheme
        or parsed.netloc
        or parsed.fragment
        or not parsed.path.startswith("/")
    ):
        return fallback
    if prefix and parsed.path != prefix and not parsed.path.startswith(f"{prefix}/"):
        return fallback
    public_auth_paths = {
        f"{prefix}/login",
        f"{prefix}/api/auth/login",
        f"{prefix}/logout",
    }
    if parsed.path in public_auth_paths:
        return fallback
    return value


def _request_wants_html(request: web.Request) -> bool:
    return request.method in {"GET", "HEAD"} and (
        request.headers.get("Sec-Fetch-Mode", "").casefold() == "navigate"
        or "text/html" in request.headers.get("Accept", "").casefold()
    )


@web.middleware
async def request_security_middleware(
    request: web.Request,
    handler: Callable[[web.Request], Any],
) -> web.StreamResponse:
    host_values = request.headers.getall("Host", [])
    host = _normalize_host(host_values[0]) if len(host_values) == 1 else None
    trusted_origins = request.app[TRUSTED_ORIGINS_KEY]
    if host is None or not _is_trusted_host(host, trusted_origins):
        return json_error("request host is not trusted", 403)

    is_websocket = request.headers.get("Upgrade", "").casefold() == "websocket"
    if (is_websocket or request.method not in SAFE_HTTP_METHODS) and not (
        _browser_origin_is_trusted(request, host, trusted_origins)
    ):
        return json_error("request origin is not trusted", 403)
    return await handler(request)


@web.middleware
async def authentication_middleware(
    request: web.Request,
    handler: Callable[[web.Request], Any],
) -> web.StreamResponse:
    authorization_values = request.headers.getall("Authorization", [])
    if any(value.partition(" ")[0].casefold() == "bearer" for value in authorization_values):
        verifier = request.app.get(CALLBACK_TOKEN_KEY)
        control_verifier = request.app.get(CONTROL_TOKEN_KEY)
        authenticated = (
            len(authorization_values) == 1
            and verifier is not None
            and await request.app[CONTROL_AUTH_WORK_KEY].run(verifier.verify, authorization_values[0])
        )
        control_authenticated = (
            len(authorization_values) == 1
            and control_verifier is not None
            and await request.app[CONTROL_AUTH_WORK_KEY].run(control_verifier.verify, authorization_values[0])
        )
        if authenticated and control_authenticated:
            # Rotation must not silently turn a callback-only secret into a
            # control secret, even if the files were distinct at startup.
            response = json_error("automation credential scopes conflict", 401)
        elif control_authenticated:
            if not control_token_allows(
                request.rel_url.raw_path, request.app[BASE_PATH_KEY], request.method
            ):
                response = json_error("control credential does not allow this operation", 403)
            else:
                request[CONTROL_AUTHORIZATION_REQUEST_KEY] = authorization_values[0]
                response = await handler(request)
        elif not authenticated:
            if request.app[AUTH_MODE_KEY] is AuthMode.BASIC:
                response = json_error("authentication required", 401)
                response.headers["WWW-Authenticate"] = BASIC_AUTH_CHALLENGE
            else:
                response = json_error("invalid callback credential", 401)
                response.headers["WWW-Authenticate"] = 'Bearer realm="Muxdeck callbacks"'
        elif not callback_token_allows(
            request.path, request.app[BASE_PATH_KEY], request.method
        ):
            response = json_error("callback credential does not allow this operation", 403)
        else:
            response = await handler(request)
        response.headers["Cache-Control"] = "no-store"
        return response
    if (
        request.match_info.route.name == HTML_PREVIEW_ROUTE_NAME
        and request.method in {"GET", "HEAD"}
    ):
        grant = request.app[HTML_PREVIEW_GRANTS_KEY].get(request.match_info["token"])
        if grant is None:
            response = web.Response(
                text="This webpage preview has expired. Open it again from the file browser or terminal link.",
                content_type="text/plain",
                status=410,
            )
            response.headers["Cache-Control"] = "private, no-store"
            response.headers["Referrer-Policy"] = "no-referrer"
            return response
        # Only the limited preview capability is accepted here. In particular,
        # never authenticate or renew a console cookie on an opaque-origin asset request.
        request[HTML_PREVIEW_GRANT_REQUEST_KEY] = grant
        response = await handler(request)
        response.headers["Cache-Control"] = "private, no-store"
        response.headers["Referrer-Policy"] = "no-referrer"
        return response
    prefix_root = request.app[BASE_PATH_KEY]
    if prefix_root and request.path == "/" and request.method in {"GET", "HEAD"}:
        return await handler(request)
    mode = request.app[AUTH_MODE_KEY]
    if mode is AuthMode.NONE:
        return await handler(request)
    if mode is AuthMode.BASIC:
        authorization_values = request.headers.getall("Authorization", [])
        authenticated = len(authorization_values) == 1 and await request.app[AUTH_WORK_KEY].run(
            request.app[BASIC_AUTH_KEY].verify,
            authorization_values[0],
        )
        if authenticated:
            return await handler(request)
        if _request_wants_html(request):
            response = web.Response(
                text="Authentication required.",
                content_type="text/plain",
                status=401,
            )
        else:
            response = json_error("authentication required", 401)
        response.headers["WWW-Authenticate"] = BASIC_AUTH_CHALLENGE
        response.headers["Cache-Control"] = "no-store"
        return response

    store = request.app.get(AUTH_KEY)
    if store is None:  # Defensive: secure modes must always have a store.
        return json_error("authentication is unavailable", 503)

    prefix = request.app[BASE_PATH_KEY]
    secure = request.app[AUTH_COOKIE_SECURE_KEY]
    cookie_value = request.cookies.get(AUTH_COOKIE_NAME)
    device = (
        await request.app[AUTH_WORK_KEY].run(store.authenticate_cookie, cookie_value)
        if cookie_value is not None else None
    )
    if device is not None and cookie_value is not None:
        request[AUTH_DEVICE_REQUEST_KEY] = device
        request[AUTH_COOKIE_VALUE_REQUEST_KEY] = cookie_value
        response = await handler(request)
        if AUTH_COOKIE_NAME not in response.cookies and not response.prepared:
            _set_auth_cookie(
                response,
                cookie_value,
                prefix=prefix,
                secure=secure,
            )
        return response

    public_paths = {f"{prefix}/login", f"{prefix}/api/auth/login"}
    if request.path in public_paths:
        response = await handler(request)
        if (
            cookie_value
            and AUTH_COOKIE_NAME not in response.cookies
            and not response.prepared
        ):
            _clear_auth_cookie(response, prefix=prefix, secure=secure)
        return response

    if _request_wants_html(request):
        destination = _safe_auth_destination(str(request.rel_url), prefix)
        location = f"{prefix}/login?next={quote(destination, safe='')}"
        response = _see_other(location)
    else:
        response = web.json_response(
            {
                "error": "authentication required",
                "login": f"{prefix}/login",
            },
            status=401,
        )
    response.headers["Cache-Control"] = "no-store"
    if cookie_value:
        _clear_auth_cookie(response, prefix=prefix, secure=secure)
    return response


async def add_browser_security_headers(
    _: web.Request,
    response: web.StreamResponse,
) -> None:
    response.headers.setdefault("Content-Security-Policy", "frame-ancestors 'none'")
    response.headers.setdefault("X-Frame-Options", "DENY")
    response.headers.setdefault("X-Content-Type-Options", "nosniff")
    # GET is a safe method, so the request-origin guard does not run on reads.
    # This stops another origin embedding a response and using load/error as an
    # oracle for what exists on the host.
    response.headers.setdefault("Cross-Origin-Resource-Policy", "same-origin")
    # Chromium otherwise serializes same-origin form POSTs as Origin: null,
    # which prevents the request-origin guard from authenticating the form.
    response.headers.setdefault("Referrer-Policy", "same-origin")


async def _close_terminal_bridge(sender: asyncio.Task[None], bridge: PtyBridge) -> None:
    sender.cancel()
    try:
        (outcome,) = await asyncio.gather(sender, return_exceptions=True)
        if isinstance(outcome, ConnectionError):
            LOGGER.debug("Terminal output connection closed", exc_info=outcome)
        elif isinstance(outcome, BaseException) and not isinstance(
            outcome, asyncio.CancelledError
        ):
            raise outcome
    finally:
        await bridge.close()


def create_app(
    tmux: TmuxClient | None = None,
    snapshots: SnapshotStore | None = None,
    titles: SessionTitleStore | None = None,
    agent_states: AgentStateDetector | None = None,
    base_path: str | None = None,
    messages: SessionMessageStore | None = None,
    snippets: SnippetStore | None = None,
    shortcuts: ShortcutStore | None = None,
    workspaces: WorkspaceStore | None = None,
    callback_messages: CallbackMessageStore | None = None,
    attachments: AttachmentStore | None = None,
    uploads: AttachmentStore | None = None,
    trusted_origins: Iterable[str] | str | None = None,
    auth: AuthStore | None = None,
    auth_mode: str | AuthMode | None = None,
    auth_cookie_secure: bool | None = None,
    callback_token_file: str | Path | None = None,
    control_token_file: str | Path | None = None,
    file_browser_root: str | None = None,
    host_metrics: HostMetricsSampler | None = None,
    session_registry: SessionRegistry | None = None,
    agent_references: AgentReferenceDetector | None = None,
    submitted_messages: SubmittedMessageStore | None = None,
    scrollback: ScrollbackStore | None = None,
    agent_transcripts: AgentTranscriptReader | None = None,
    clipboard: ClipboardUploader | None = None,
    work_links: WorkLinkStore | None = None,
    isolated_history: bool = False,
    diagnostics_directory: Path | None = None,
) -> web.Application:
    app = web.Application(
        client_max_size=MAX_INPUT_BYTES,
        middlewares=[session_control_middleware, request_security_middleware, authentication_middleware],
    )
    if trusted_origins is None:
        configured_origins: Iterable[str] = os.environ.get(
            "MUXDECK_TRUSTED_ORIGINS", ""
        ).split(",")
    elif isinstance(trusted_origins, str):
        configured_origins = trusted_origins.split(",")
    else:
        configured_origins = trusted_origins
    app[TRUSTED_ORIGINS_KEY] = _parse_trusted_origins(configured_origins)
    # Resolved here so a misconfigured boundary stops startup instead of
    # quietly changing how far the file browser reaches.
    app[FILE_BROWSER_ROOT_KEY] = resolve_browse_boundary(file_browser_root)
    app[HTML_PREVIEW_GRANTS_KEY] = HtmlPreviewGrantStore()
    configured_auth_path = default_auth_path()
    configured_auth_mode = (
        os.environ.get("MUXDECK_AUTH_MODE") if auth_mode is None else auth_mode
    )
    resolved_auth_mode = resolve_auth_mode(
        configured_auth_mode,
        credentials_configured=auth is not None or configured_auth_path is not None,
    )
    resolved_auth = auth if resolved_auth_mode is not AuthMode.NONE else None
    if (
        resolved_auth_mode is not AuthMode.NONE
        and resolved_auth is None
        and configured_auth_path is not None
    ):
        resolved_auth = AuthStore(configured_auth_path)
    app[AUTH_MODE_KEY] = resolved_auth_mode
    configured_callback_token = callback_token_file or os.environ.get("MUXDECK_CALLBACK_TOKEN_FILE")
    if configured_callback_token:
        app[CALLBACK_TOKEN_KEY] = CallbackTokenVerifier(Path(configured_callback_token))
    configured_control_token = control_token_file or os.environ.get("MUXDECK_CONTROL_TOKEN_FILE")
    if configured_control_token:
        app[CONTROL_TOKEN_KEY] = ControlTokenVerifier(Path(configured_control_token))
        if CALLBACK_TOKEN_KEY in app and control_token_conflicts_with_callback(
            app[CONTROL_TOKEN_KEY], app[CALLBACK_TOKEN_KEY]
        ):
            raise AuthConfigurationError("control and callback tokens must be different")
    if resolved_auth is not None:
        app[AUTH_KEY] = resolved_auth
    if resolved_auth_mode is AuthMode.BASIC:
        if resolved_auth is None:  # resolve_auth_mode already guards this path.
            raise AuthConfigurationError("basic authentication credentials are missing")
        app[BASIC_AUTH_KEY] = BasicAuthVerifier(resolved_auth)
    app[AUTH_COOKIE_SECURE_KEY] = (
        _configured_bool(os.environ.get("MUXDECK_AUTH_COOKIE_SECURE"), default=True)
        if auth_cookie_secure is None
        else auth_cookie_secure
    )
    app[LOGIN_SEMAPHORE_KEY] = asyncio.Semaphore(1)
    # Loading a page, or every open page reconnecting after a restart, sends many
    # requests at once. Each check is brief, so let them wait instead of failing.
    app[AUTH_WORK_KEY] = BlockingWork("browser-auth", capacity=4, timeout=1.5, backlog=256)
    app[CONTROL_AUTH_WORK_KEY] = BlockingWork("token-auth", capacity=4, timeout=1.5)
    login_work = BlockingWork("login", capacity=1, timeout=3.0)
    io_work = BlockingWork("local-io", capacity=8, timeout=15.0)
    archive_worker = HistoryWorker("archive", timeout=12.0) if isolated_history else None
    transcript_worker = HistoryWorker("transcript") if isolated_history and agent_transcripts is None else None
    run_transcript = transcript_worker.run if transcript_worker is not None else io_work.run
    app[FILE_ARCHIVE_SEMAPHORE_KEY] = asyncio.Semaphore(1)
    app[TMUX_KEY] = tmux or TmuxClient()
    app[SNAPSHOTS_KEY] = snapshots or SnapshotStore()
    app[TITLES_KEY] = titles or SessionTitleStore()
    app[MESSAGES_KEY] = messages or SessionMessageStore()
    app[SNIPPETS_KEY] = snippets or SnippetStore()
    app[SHORTCUTS_KEY] = shortcuts or ShortcutStore()
    app[WORKSPACES_KEY] = workspaces or WorkspaceStore()
    app[WORKSPACE_VIEWS_KEY] = WorkspaceViewRegistry(app[TMUX_KEY])

    async def close_workspace_views(application: web.Application) -> None:
        await application[WORKSPACE_VIEWS_KEY].close()

    app.on_shutdown.append(close_workspace_views)
    app[CALLBACK_MESSAGES_KEY] = callback_messages or CallbackMessageStore(
        default_callback_messages_path(app[WORKSPACES_KEY].path)
    )
    if attachments is not None and uploads is not None:
        raise ValueError("provide attachments or uploads, not both")
    app[ATTACHMENTS_KEY] = attachments or uploads or AttachmentStore()
    app[AGENT_STATES_KEY] = agent_states or AgentStateDetector()
    app[HOST_METRICS_KEY] = host_metrics or HostMetricsSampler(run_blocking=io_work.run)
    app[SESSION_REGISTRY_KEY] = session_registry or SessionRegistry()
    app[WORK_LINKS_KEY] = work_links or WorkLinkStore(default_work_links_path(app[SESSION_REGISTRY_KEY].path))
    app[NOTE_CAPTURES_KEY] = create_note_capture_service(app[SESSION_REGISTRY_KEY].path, app[WORKSPACES_KEY])
    launch_requests_path = Path(os.environ.get(
        "MUXDECK_LAUNCH_REQUESTS_FILE",
        str(app[SESSION_REGISTRY_KEY].path.with_name("launch-requests.sqlite3")),
    )).expanduser()
    app[LAUNCH_REQUESTS_KEY] = LaunchRequestStore(launch_requests_path)
    app[LAUNCH_REQUEST_LOCK_KEY] = asyncio.Lock()
    submitted_path = default_submitted_messages_path(app[SESSION_REGISTRY_KEY].path)
    scrollback_path = default_scrollback_path(app[SESSION_REGISTRY_KEY].path)
    if archive_worker is None:
        submitted_messages = submitted_messages or SubmittedMessageStore(submitted_path)
        scrollback = scrollback or ScrollbackStore(scrollback_path)
    if submitted_messages is not None:
        app[SUBMITTED_MESSAGES_KEY] = submitted_messages
    if scrollback is not None:
        app[SCROLLBACK_KEY] = scrollback

    async def submitted_operation(method: str, *args: Any, **kwargs: Any) -> Any:
        if submitted_messages is not None:
            return await io_work.run(getattr(submitted_messages, method), *args, **kwargs)
        assert archive_worker is not None
        return await archive_worker.run(submitted_work, submitted_path, method, *args, **kwargs)

    async def scrollback_operation(method: str, *args: Any, **kwargs: Any) -> Any:
        if scrollback is not None:
            return await io_work.run(getattr(scrollback, method), *args, **kwargs)
        assert archive_worker is not None
        return await archive_worker.run(scrollback_work, scrollback_path, method, *args, **kwargs)

    app[SCROLLBACK_RECORDER_KEY] = ScrollbackRecorder(
        app[TMUX_KEY], app[SESSION_REGISTRY_KEY], scrollback,
        save=partial(scrollback_operation, "save"),
    )
    history_capture_wake = asyncio.Event()
    app[AGENT_TRANSCRIPTS_KEY] = agent_transcripts or AgentTranscriptReader()
    app[AGENT_REFERENCES_KEY] = agent_references or AgentReferenceDetector(
        tmux=app[TMUX_KEY], native_roots=app[AGENT_TRANSCRIPTS_KEY].roots,
        run_blocking=run_transcript,
    )
    app[CLIPBOARD_KEY] = clipboard or ClipboardUploader(run_blocking=io_work.run)
    app[AGENT_RECOVERY_KEY] = AgentReferenceRecovery(
        app[TMUX_KEY], app[AGENT_TRANSCRIPTS_KEY], run_blocking=run_transcript,
    )
    app[TRANSCRIPT_READ_LIMIT_KEY] = asyncio.Semaphore(3)
    app[SESSION_RENAME_LOCK_KEY] = SessionMutationLock()

    async def terminate_observed_session(
        target: Session, *, preserve_recovery: bool = False,
        observed_sessions: list[Session] | None = None,
    ) -> None:
        """Shared termination path; callers hold the native-session mutation lock."""
        registry = app[SESSION_REGISTRY_KEY]
        async with session_verification():
            references = await app[AGENT_REFERENCES_KEY].detect_sessions([target])
            recovered = await app[AGENT_RECOVERY_KEY].recover_sessions([target], prune_cache=False) if preserve_recovery else None
        if observed_sessions is not None:
            registry.reconcile(observed_sessions, references, recovered_references=recovered)
        history_id = registry.observe_history(target, references.get(target.name), recovered_references=recovered)
        registry.record_history_titles([
            (target, app[TITLES_KEY].get_title(target.name, identity=target.identity))
        ])
        registry.sync_history_workspaces(app[WORKSPACES_KEY].list_workspaces())
        recovery_state_changed = registry.set_recovery_for_identity(
            target.name, target.id, target.created, target.server_started, target.server_pid, preserve_recovery,
        )
        try:
            await asyncio.wait_for(app[SCROLLBACK_RECORDER_KEY].sample([target], force=True), 3)
        except (TimeoutError, TmuxError, SessionRegistryUnavailable, ScrollbackStoreUnavailable,
                BlockingWorkUnavailable):
            LOGGER.warning("Unable to save final pane output before session termination")
        try:
            await app[TMUX_KEY].terminate_session(
                target.id, target.created, target.server_started, target.server_pid,
            )
        except (ValueError, TmuxError):
            if recovery_state_changed:
                with contextlib.suppress(SessionRegistryUnavailable):
                    registry.set_recovery_for_identity(
                        target.name, target.id, target.created, target.server_started, target.server_pid, True,
                    )
            raise
        registry.mark_history(history_id, ended=True)

    app[SESSION_COMPLETION_KEY] = SessionCompletionMonitor(app[TMUX_KEY], terminate_observed_session)
    forgotten_sessions: dict[str, ForgottenSession] = {}
    forgotten_session_timers: dict[str, asyncio.TimerHandle] = {}

    def discard_forgotten_session(token: str) -> None:
        forgotten_sessions.pop(token, None)
        timer = forgotten_session_timers.pop(token, None)
        if timer is not None:
            timer.cancel()

    app[SESSION_SNAPSHOTS_KEY] = SessionSnapshotBuilder(
        app[TMUX_KEY],
        app[TITLES_KEY],
        app[AGENT_STATES_KEY],
        messages=app[MESSAGES_KEY],
        mutation_lock=app[SESSION_RENAME_LOCK_KEY],
        workspaces=app[WORKSPACES_KEY],
        registry=app[SESSION_REGISTRY_KEY],
        agent_references=app[AGENT_REFERENCES_KEY],
        agent_recovery=app[AGENT_RECOVERY_KEY],
        work_links=app[WORK_LINKS_KEY],
    )
    app[WORKSPACE_STREAM_BROKER_KEY] = WorkspaceStreamBroker()

    def callback_snapshot(snapshot: dict[str, Any] | None = None) -> dict[str, Any]:
        result = dict(snapshot if snapshot is not None else app[WORKSPACES_KEY].get_global_callback_sessions())
        result.update(app[CALLBACK_MESSAGES_KEY].pending_snapshot(result["callbackSessions"]))
        result.update(app[CALLBACK_MESSAGES_KEY].groups_snapshot())
        result["callbackSessions"] = list(dict.fromkeys([
            *result["callbackSessions"],
            *(message["sessionName"] for message in result["callbackMessages"]),
        ]))
        return result

    def clear_unqueued_callback_holds(sessions: Sequence[str]) -> None:
        watched = app[WORKSPACES_KEY].get_global_callback_sessions()["callbackSessions"]
        app[CALLBACK_MESSAGES_KEY].clear_unqueued_holds(sessions, watched)

    @web.middleware
    async def workspace_stream_middleware(
        request: web.Request, handler: Any
    ) -> web.StreamResponse:
        try:
            return await handler(request)
        finally:
            broker = app[WORKSPACE_STREAM_BROKER_KEY]
            if request.method not in SAFE_HTTP_METHODS and broker.subscriber_count:
                try:
                    # Other routes also change saved workspaces (forget, pin,
                    # rename, transfer). Compare canonical snapshots even on
                    # errors: a multi-store operation can commit the workspace
                    # and then fail. Unchanged failed writes emit nothing.
                    broker.publish(
                        app[WORKSPACES_KEY].list_workspaces(),
                        callback_snapshot(),
                    )
                except (WorkspaceStoreUnavailable, CallbackMessageStoreUnavailable):
                    LOGGER.exception("Unable to publish the workspace stream snapshot")

    app.middlewares.append(workspace_stream_middleware)

    @web.middleware
    async def history_workspace_middleware(request: web.Request, handler: Any) -> web.StreamResponse:
        workspace_write = request.method not in SAFE_HTTP_METHODS and any(
            part in request.path for part in (
                "/api/workspaces", "/api/session-workspace", "/api/session-name",
                "/api/recoverable-sessions",
            )
        )
        callback_write = request.method not in SAFE_HTTP_METHODS and (
            workspace_write or "/api/callback-sessions" in request.path
            or "/api/callback-messages" in request.path
            or "/api/callback-groups" in request.path
        )
        if not callback_write:
            return await handler(request)
        if workspace_write:
            try:
                app[SESSION_REGISTRY_KEY].sync_history_workspaces(
                    app[WORKSPACES_KEY].list_workspaces()
                )
            except (SessionRegistryUnavailable, WorkspaceStoreUnavailable) as error:
                return json_error(str(error), 503)
        try:
            return await handler(request)
        finally:
            if workspace_write:
                try:
                    app[SESSION_REGISTRY_KEY].sync_history_workspaces(
                        app[WORKSPACES_KEY].list_workspaces()
                    )
                except (SessionRegistryUnavailable, WorkspaceStoreUnavailable):
                    LOGGER.exception(
                        "Workspace changed but history membership could not be updated"
                    )
            try:
                app[CALLBACK_STREAM_BROKER_KEY].publish(
                    callback_snapshot()
                )
            except (WorkspaceStoreUnavailable, CallbackMessageStoreUnavailable):
                # Publishing must not replace the mutation's response/error.
                LOGGER.exception("Unable to publish the callback stream snapshot")

    app.middlewares.append(history_workspace_middleware)
    app[SESSION_STREAM_BROKER_KEY] = SessionStreamBroker(
        app[SESSION_SNAPSHOTS_KEY],
        sample_seconds=SESSION_STREAM_SAMPLE_SECONDS,
    )
    callback_stream_broker = CallbackStreamBroker()
    app[CALLBACK_STREAM_BROKER_KEY] = callback_stream_broker
    try:
        callback_stream_broker.publish(
            callback_snapshot()
        )
    except (WorkspaceStoreUnavailable, CallbackMessageStoreUnavailable):
        LOGGER.warning("Unable to prime the callback stream snapshot")
    app[BASE_PATH_KEY] = normalize_base_path(
        base_path
        if base_path is not None
        else os.environ.get("MUXDECK_BASE_PATH", "/mux")
    )
    prefix = app[BASE_PATH_KEY]
    app.middlewares.append(receiver_middleware(prefix))

    async def close_session_stream_broker(application: web.Application) -> None:
        await application[SESSION_STREAM_BROKER_KEY].close()

    async def close_callback_stream_broker(application: web.Application) -> None:
        await application[CALLBACK_STREAM_BROKER_KEY].close()

    async def close_workspace_stream_broker(application: web.Application) -> None:
        await application[WORKSPACE_STREAM_BROKER_KEY].close()

    async def close_callback_messages(application: web.Application) -> None:
        application[CALLBACK_MESSAGES_KEY].close()

    async def close_session_registry(application: web.Application) -> None:
        for token in tuple(forgotten_sessions):
            discard_forgotten_session(token)
        application[SESSION_REGISTRY_KEY].close()

    async def close_launch_requests(application: web.Application) -> None:
        application[LAUNCH_REQUESTS_KEY].close()

    async def close_work_links(application: web.Application) -> None:
        application[WORK_LINKS_KEY].close()

    app.on_shutdown.extend((
        close_session_stream_broker, close_callback_stream_broker, close_workspace_stream_broker,
    ))
    app.on_cleanup.append(close_callback_messages)
    app.on_cleanup.append(close_session_registry)
    app.on_cleanup.append(close_launch_requests)
    app.on_cleanup.append(close_work_links)
    app.on_response_prepare.append(add_browser_security_headers)
    app.on_response_prepare.append(stop_slow_request_timer)

    async def bind_existing_title_identities(application: web.Application) -> None:
        titles = application[TITLES_KEY]
        if not titles.has_legacy_titles():
            return
        # Fence legacy names against the startup inventory before creating any
        # sessions through the API. Missing names stay historical after restart.
        try:
            async with asyncio.timeout(SESSION_INVENTORY_TIMEOUT_SECONDS):
                sessions = await application[TMUX_KEY].list_sessions()
            titles.bind_legacy_titles({session.name: session.identity for session in sessions})
        except (TimeoutError, TmuxError, OSError):
            LOGGER.exception("Unable to associate legacy titles with the startup session inventory")

    app.on_startup.append(bind_existing_title_identities)

    async def utility_lifecycle(application: web.Application) -> AsyncIterator[None]:
        async def monitor() -> None:
            while True:
                await asyncio.sleep(5)
                try:
                    async with application[SESSION_RENAME_LOCK_KEY]:
                        workspace_ids = {item["id"] for item in application[WORKSPACES_KEY].list_workspaces()}
                        await application[TMUX_KEY].cleanup_utility_sessions(workspace_ids)
                except SessionControlBusy:
                    continue
                except (TmuxError, WorkspaceStoreUnavailable):
                    LOGGER.exception("Unable to check utility shell owners; keeping shells running")
        task = asyncio.create_task(monitor(), name="muxdeck-utility-monitor")
        try:
            yield
        finally:
            task.cancel()
            with contextlib.suppress(asyncio.CancelledError):
                await task

    app.cleanup_ctx.append(utility_lifecycle)

    async def submitted_message_lifecycle(application: web.Application) -> AsyncIterator[None]:
        async def monitor() -> None:
            while True:
                try:
                    await asyncio.wait_for(history_capture_wake.wait(), SUBMITTED_MESSAGE_POLL_SECONDS)
                except TimeoutError:
                    pass
                history_capture_wake.clear()
                live = None
                native_references: list[dict[str, Any]] = []
                try:
                    # Keep recording even when no browser has a session stream
                    # open. Perform potentially slow discovery outside the
                    # mutation lock and discard observations raced by a writer.
                    lock = application[SESSION_RENAME_LOCK_KEY]
                    revision = lock.revision
                    async with asyncio.timeout(SESSION_INVENTORY_TIMEOUT_SECONDS):
                        live = await application[TMUX_KEY].list_sessions()
                        references = await application[AGENT_REFERENCES_KEY].detect_sessions(live)
                        other_panes = [pane for session in live for pane in session.panes
                                       if pane != session.active_pane]
                        other_references = await application[AGENT_REFERENCES_KEY].detect_panes(other_panes)
                        recovered = await application[AGENT_RECOVERY_KEY].recover_sessions(live)
                    observed = [
                        *references.values(), *other_references.values(),
                        *(reference for matches in recovered.values() for reference in matches),
                    ]
                    native_references = [
                        {"agentType": reference.agent_type, "agentSessionId": reference.session_id}
                        for reference in observed
                        if reference.agent_type in EXTENDED_TRANSCRIPT_AGENTS and reference.session_id
                    ]
                    if lock.unchanged(revision):
                        for session in live:
                            application[SESSION_REGISTRY_KEY].observe_history(
                                session, references.get(session.name),
                                pane_references=[other_references[pane.id] for pane in session.panes
                                                 if pane.id in other_references],
                                recovered_references=recovered,
                            )
                        if any(session.end_when_finished for session in live):
                            async with lock:
                                if lock.revision == revision + 1:
                                    await application[SESSION_COMPLETION_KEY].check(live)
                except SessionControlBusy:
                    pass
                except (TimeoutError, TmuxError, SessionRegistryUnavailable, WorkspaceStoreUnavailable,
                        BlockingWorkUnavailable):
                    LOGGER.warning("Unable to maintain session history and completion actions")
                if live is not None:
                    try:
                        await io_work.run(application[NOTE_CAPTURES_KEY].maintain, live)
                    except (OSError, ValueError, sqlite3.Error, BlockingWorkUnavailable):
                        LOGGER.warning("Unable to maintain note capture storage")
                    try:
                        await application[SCROLLBACK_RECORDER_KEY].sample(live)
                    except (TmuxError, SessionRegistryUnavailable, ScrollbackStoreUnavailable,
                            BlockingWorkUnavailable):
                        LOGGER.warning("Unable to capture saved scrollback")
                try:
                    known = application[SESSION_REGISTRY_KEY].list_agent_references()
                    await submitted_operation("sync", known)
                    if native_references:
                        await submitted_operation(
                            "sync_native",
                            native_references, application[AGENT_TRANSCRIPTS_KEY],
                        )
                except (SessionRegistryUnavailable, SubmittedMessageStoreUnavailable, BlockingWorkUnavailable):
                    LOGGER.warning("Unable to archive submitted messages")

        task = asyncio.create_task(monitor(), name="muxdeck-history-monitor")
        try:
            yield
        finally:
            task.cancel()
            try:
                with contextlib.suppress(asyncio.CancelledError):
                    await task
            finally:
                await asyncio.gather(*(
                    worker.close() for worker in (archive_worker, transcript_worker) if worker is not None
                ))
                for store in (submitted_messages, scrollback, application[NOTE_CAPTURES_KEY].store):
                    if store is not None:
                        with contextlib.suppress(TimeoutError, BlockingWorkUnavailable):
                            async with asyncio.timeout(0.5):
                                await io_work.run(store.close)
                for pool in (application[AUTH_WORK_KEY], application[CONTROL_AUTH_WORK_KEY], login_work, io_work):
                    pool.close()

    app.cleanup_ctx.append(submitted_message_lifecycle)

    def diagnostics_payload() -> dict[str, Any]:
        return {
            "mutationLock": app[SESSION_RENAME_LOCK_KEY].diagnostics(),
            "tasks": [
                {"name": task.get_name(), "stack": task_stack(task)}
                for task in sorted(asyncio.all_tasks(), key=lambda task: task.get_name())
            ],
            "workers": {
                "browserAuth": app[AUTH_WORK_KEY].diagnostics(),
                "tokenAuth": app[CONTROL_AUTH_WORK_KEY].diagnostics(),
                "login": login_work.diagnostics(),
                "localIO": io_work.diagnostics(),
                **({"archive": archive_worker.diagnostics()} if archive_worker else {}),
                **({"transcript": transcript_worker.diagnostics()} if transcript_worker else {}),
            },
        }

    if diagnostics_directory is not None:
        async def diagnostics_lifecycle(_: web.Application) -> AsyncIterator[None]:
            async with local_diagnostics(diagnostics_directory, diagnostics_payload):
                yield

        app.cleanup_ctx.append(diagnostics_lifecycle)

    def auth_html_response(document: str, *, status: int = 200) -> web.Response:
        response = web.Response(text=document, content_type="text/html", status=status)
        response.headers["Cache-Control"] = "no-store"
        response.headers["Content-Security-Policy"] = (
            "default-src 'none'; style-src 'unsafe-inline'; form-action 'self'; "
            "base-uri 'none'; frame-ancestors 'none'"
        )
        return response

    def auth_store() -> AuthStore | None:
        return app.get(AUTH_KEY)

    def authenticated_device(request: web.Request) -> RememberedDevice | None:
        device = request.get(AUTH_DEVICE_REQUEST_KEY)
        return device if isinstance(device, RememberedDevice) else None

    async def request_auth_still_valid(request: web.Request) -> bool:
        control_authorization = request.get(CONTROL_AUTHORIZATION_REQUEST_KEY)
        if isinstance(control_authorization, str):
            verifier = app.get(CONTROL_TOKEN_KEY)
            callback_verifier = app.get(CALLBACK_TOKEN_KEY)
            return (
                verifier is not None
                and await app[CONTROL_AUTH_WORK_KEY].run(verifier.verify, control_authorization)
                and not (callback_verifier is not None and await app[CONTROL_AUTH_WORK_KEY].run(
                    callback_verifier.verify, control_authorization
                ))
            )
        if app[AUTH_MODE_KEY] is not AuthMode.SERVER:
            return True
        store = auth_store()
        if store is None:
            return True
        cookie_value = request.get(AUTH_COOKIE_VALUE_REQUEST_KEY)
        if not isinstance(cookie_value, str):
            return False
        return (
            await app[AUTH_WORK_KEY].run(store.authenticate_cookie, cookie_value)
        ) is not None

    async def create_remembered_device(
        request: web.Request, username: object, password: object
    ) -> tuple[RememberedDevice, str] | None:
        store = auth_store()
        if store is None:
            return None
        if app[LOGIN_SEMAPHORE_KEY].locked():
            raise BlockingWorkUnavailable("login workers are busy")
        async with app[LOGIN_SEMAPHORE_KEY]:
            valid = await login_work.run(
                store.verify_credentials, username, password
            )
            if not valid:
                await asyncio.sleep(0.45)
                return None
            label = describe_browser(request.headers.get("User-Agent"))
            return await login_work.run(store.issue_device, label)

    async def login_page(request: web.Request) -> web.StreamResponse:
        if app[AUTH_MODE_KEY] is not AuthMode.SERVER:
            return _see_other(_default_auth_destination(prefix))
        store = auth_store()
        if store is None:
            return _see_other(_default_auth_destination(prefix))
        destination = _safe_auth_destination(request.query.get("next"), prefix)
        if authenticated_device(request) is not None:
            return _see_other(destination)
        return auth_html_response(
            render_login_page(prefix=prefix, next_path=destination)
        )

    async def login_form(request: web.Request) -> web.StreamResponse:
        if app[AUTH_MODE_KEY] is not AuthMode.SERVER:
            raise web.HTTPNotFound()
        store = auth_store()
        if store is None:
            raise web.HTTPNotFound()
        username: object = None
        password: object = None
        next_value: object = None
        try:
            form = await request.post()
        except (ValueError, TypeError, OSError):
            pass
        else:
            username = form.get("username")
            password = form.get("password")
            next_value = form.get("next")
        destination = _safe_auth_destination(next_value, prefix)
        try:
            issued = await create_remembered_device(request, username, password)
        except AuthPersistenceError:
            return auth_html_response(
                render_login_page(
                    prefix=prefix,
                    next_path=destination,
                    username=username if isinstance(username, str) else "",
                    error="Authentication storage is unavailable. Try again after the server state is repaired.",
                ),
                status=503,
            )
        if issued is None:
            return auth_html_response(
                render_login_page(
                    prefix=prefix,
                    next_path=destination,
                    username=username if isinstance(username, str) else "",
                    error="The username or password is not correct.",
                ),
                status=401,
            )
        _, cookie_value = issued
        response = _see_other(destination)
        response.headers["Cache-Control"] = "no-store"
        _set_auth_cookie(
            response,
            cookie_value,
            prefix=prefix,
            secure=app[AUTH_COOKIE_SECURE_KEY],
        )
        return response

    async def api_login(request: web.Request) -> web.Response:
        if app[AUTH_MODE_KEY] is not AuthMode.SERVER:
            return json_error("server authentication is not enabled", 404)
        store = auth_store()
        if store is None:
            return json_error("authentication is not configured", 404)
        try:
            payload = await request.json()
        except (ValueError, TypeError, RecursionError):
            return json_error("request body must be JSON", 400)
        if not isinstance(payload, dict) or set(payload) != {"username", "password"}:
            return json_error("request must contain username and password", 400)
        try:
            issued = await create_remembered_device(
                request, payload["username"], payload["password"]
            )
        except AuthPersistenceError:
            return json_error("authentication storage is unavailable", 503)
        if issued is None:
            return json_error("invalid username or password", 401)
        device, cookie_value = issued
        response = web.json_response(
            {
                "authenticated": True,
                "username": store.username,
                "device": device.public_dict(current=True),
            }
        )
        response.headers["Cache-Control"] = "no-store"
        _set_auth_cookie(
            response,
            cookie_value,
            prefix=prefix,
            secure=app[AUTH_COOKIE_SECURE_KEY],
        )
        return response

    async def auth_session(request: web.Request) -> web.Response:
        mode = app[AUTH_MODE_KEY]
        store = auth_store()
        device = authenticated_device(request)
        if mode is AuthMode.NONE:
            return web.json_response(
                {"mode": mode.value, "enabled": False, "authenticated": False}
            )
        if mode is AuthMode.BASIC:
            if store is None:
                return json_error("authentication is unavailable", 503)
            return web.json_response(
                {
                    "mode": mode.value,
                    "enabled": True,
                    "authenticated": True,
                    "username": store.username,
                }
            )
        if store is None:
            return json_error("authentication is unavailable", 503)
        if device is None:
            return json_error("authentication required", 401)
        return web.json_response(
            {
                "mode": mode.value,
                "enabled": True,
                "authenticated": True,
                "username": store.username,
                "device": device.public_dict(current=True),
                "devices": [
                    item.public_dict(current=item.id == device.id)
                    for item in store.list_devices()
                ],
            }
        )

    async def account_page(request: web.Request) -> web.Response:
        mode = app[AUTH_MODE_KEY]
        store = auth_store()
        device = authenticated_device(request)
        if mode is AuthMode.BASIC:
            if store is None:
                raise web.HTTPServiceUnavailable()
            return auth_html_response(
                render_auth_mode_page(
                    prefix=prefix,
                    mode=mode.value,
                    username=store.username,
                )
            )
        if mode is AuthMode.NONE:
            return auth_html_response(
                render_auth_mode_page(prefix=prefix, mode=mode.value)
            )
        if store is None or device is None:
            raise web.HTTPNotFound()
        return auth_html_response(
            render_account_page(
                prefix=prefix,
                username=store.username,
                devices=store.list_devices(),
                current_id=device.id,
            )
        )

    async def revoke_auth_device(request: web.Request) -> web.StreamResponse:
        if app[AUTH_MODE_KEY] is not AuthMode.SERVER:
            raise web.HTTPNotFound()
        store = auth_store()
        current = authenticated_device(request)
        if store is None or current is None:
            raise web.HTTPNotFound()
        device_id = request.match_info["device_id"]
        try:
            await login_work.run(store.revoke_device, device_id)
        except AuthPersistenceError:
            return web.Response(
                text="Unable to revoke the remembered browser because authentication storage is unavailable.",
                status=503,
            )
        if device_id == current.id:
            response = _see_other(f"{prefix}/login")
            _clear_auth_cookie(
                response,
                prefix=prefix,
                secure=app[AUTH_COOKIE_SECURE_KEY],
            )
            return response
        return _see_other(f"{prefix}/account")

    async def logout(request: web.Request) -> web.StreamResponse:
        if app[AUTH_MODE_KEY] is not AuthMode.SERVER:
            raise web.HTTPNotFound()
        store = auth_store()
        current = authenticated_device(request)
        if store is None or current is None:
            raise web.HTTPNotFound()
        try:
            await login_work.run(store.revoke_device, current.id)
        except AuthPersistenceError:
            return json_error("authentication storage is unavailable", 503)
        response = _see_other(f"{prefix}/login")
        response.headers["Cache-Control"] = "no-store"
        _clear_auth_cookie(
            response,
            prefix=prefix,
            secure=app[AUTH_COOKIE_SECURE_KEY],
        )
        return response

    async def api_logout(request: web.Request) -> web.Response:
        if app[AUTH_MODE_KEY] is not AuthMode.SERVER:
            return json_error("server authentication is not enabled", 404)
        store = auth_store()
        current = authenticated_device(request)
        if store is None or current is None:
            return json_error("authentication required", 401)
        try:
            await login_work.run(store.revoke_device, current.id)
        except AuthPersistenceError:
            return json_error("authentication storage is unavailable", 503)
        response = web.json_response({"authenticated": False})
        response.headers["Cache-Control"] = "no-store"
        _clear_auth_cookie(
            response,
            prefix=prefix,
            secure=app[AUTH_COOKIE_SECURE_KEY],
        )
        return response

    async def health(_: web.Request) -> web.Response:
        try:
            sessions = await app[TMUX_KEY].list_sessions()
        except TmuxError as error:
            return web.json_response({"ok": False, "error": str(error)}, status=503)
        if app[SESSION_RENAME_LOCK_KEY].overdue:
            return web.json_response({
                "ok": False, "tmuxOk": True, "sessions": len(sessions),
                "code": SESSION_CONTROL_BUSY, "error": "session mutation lock has been held too long",
            }, status=503, headers={SESSION_CONTROL_STATUS_HEADER: "busy"})
        return web.json_response({"ok": True, "sessions": len(sessions)})

    async def session_control_diagnostics(_: web.Request) -> web.Response:
        return web.json_response(diagnostics_payload(), headers={"Cache-Control": "no-store"})

    async def api_capabilities(_: web.Request) -> web.Response:
        try:
            work_links = work_link_capabilities(app[WORK_LINKS_KEY], prefix)
        except WorkLinksUnavailable as error:
            work_links = {"available": False, "error": str(error)}
        return web.json_response(
            {
                "apiVersion": 1,
                "basePath": prefix,
                "authentication": {"mode": app[AUTH_MODE_KEY].value},
                "control": {
                    "bearerConfigured": CONTROL_TOKEN_KEY in app,
                    "credentialScope": "terminal-orchestration",
                    "launchModes": sorted(TMUX_LAUNCH_MODES),
                    "launchIdempotency": "persistent-request-id",
                    "launchRequestRetention": "indefinite",
                    "inputDelivery": "tmux-dispatch-only",
                    "inputAutomaticRetry": False,
                    "multilineRequiresOptIn": True,
                    "identityFields": [
                        "sessionId", "sessionCreated", "serverStarted", "serverPid",
                        "paneId", "panePid",
                    ],
                    "inputKeys": sorted(TMUX_INPUT_KEYS),
                    "limits": {
                        "launchArguments": MAX_LAUNCH_ARGUMENTS,
                        "launchRequests": MAX_LAUNCH_REQUESTS,
                        "launchBytes": MAX_LAUNCH_BYTES,
                        "environmentEntries": MAX_ENVIRONMENT_ENTRIES,
                        "captureLines": MAX_PANE_CAPTURE_LINES,
                        "captureBytes": MAX_PANE_CAPTURE_BYTES,
                        "inputBytes": MAX_PANE_INPUT_BYTES,
                        "inputKeys": MAX_PANE_INPUT_KEYS,
                    },
                },
                "workspace": workspace_api_capabilities(),
                "notes": note_api_capabilities(),
                "workLinks": work_links,
                "callbackMessages": {
                    "persistent": True,
                    "historyRetained": True,
                    "limits": {
                        "messageCharacters": MAX_CALLBACK_MESSAGE_LENGTH,
                        "pendingMessages": MAX_PENDING_CALLBACK_MESSAGES,
                        "pageSize": 200,
                    },
                },
                "callbackGroups": {
                    "persistent": True,
                    "scopes": ["global", "workspace"],
                    "limits": {
                        "groupsPerScope": MAX_CALLBACK_GROUPS_PER_SCOPE,
                        "nameCharacters": MAX_CALLBACK_GROUP_NAME_LENGTH,
                        "membersPerGroup": MAX_CALLBACK_GROUP_MEMBERS,
                    },
                },
                "resources": {
                    "sessions": [
                        "create",
                        "copy",
                        "rename",
                        "terminate",
                        "metadata",
                        "messages",
                        "files",
                        "attachments",
                        "launch",
                        "input",
                        "capture",
                        "workLinks",
                    ],
                    "workspaces": [
                        "create",
                        "update",
                        "delete",
                        "sessions",
                        "sessionMoves",
                        "groups",
                        "separators",
                        "paneLayouts",
                        "callbackSessions",
                        "quickLinks",
                        "notes",
                    ],
                    "callback": ["global", "workspace", "messages"],
                    "callbackMessages": ["post", "list", "review", "history", "idempotency"],
                    "configuration": ["shortcuts", "snippets", "workLinks"],
                    "observability": ["sessionStream", "hostMetrics"],
                },
                "documentation": "docs/API.md",
            }
        )

    async def host_metrics_snapshot(request: web.Request) -> web.Response:
        unknown_fields = sorted(set(request.query) - {"range"})
        if unknown_fields:
            return json_error(f"unknown query field: {unknown_fields[0]}", 400)
        values = request.query.getall("range", [])
        if len(values) > 1:
            return json_error("range must appear at most once", 400)
        range_name = request.query.get("range", "15m")
        if range_name not in HOST_METRIC_RANGES:
            return json_error("range must be 15m, 1h, or 24h", 400)
        try:
            payload = await app[HOST_METRICS_KEY].collect_snapshot(range_name)
        except HostMetricsUnavailableError as error:
            return json_error(str(error), 503)
        return web.json_response(payload)

    async def sessions(_: web.Request) -> web.Response:
        try:
            payload = await app[SESSION_SNAPSHOTS_KEY].build()
        except TmuxError as error:
            return json_error(str(error), 503)
        except SessionRegistryUnavailable as error:
            return json_error(str(error), 503)
        return web.json_response(payload)

    async def live_session_snapshot(request: web.Request) -> web.Response:
        try:
            name = validate_tmux_session_name(request.match_info["session"])
            record = await app[SESSION_SNAPSHOTS_KEY].get_live_session(name)
        except ValueError as error:
            return json_error(str(error), 400)
        except TmuxSessionNotFoundError:
            record = None
        except TmuxError as error:
            return json_error(str(error), 503)
        return web.json_response({"session": record}, headers={"Cache-Control": "no-store"})

    def record_created_session(
        created_session: Any,
        requested_directory: str | None,
        *,
        registry_id: str | None = None,
        origin: str = "new",
        source: Session | None = None,
        source_history_id: str | None = None,
        source_name: str | None = None,
        placement: str | None = None,
    ) -> list[str]:
        # Capture a new session promptly, even when no browser has opened it yet.
        history_capture_wake.set()
        app[SESSION_STREAM_BROKER_KEY].notify_change()
        directory = (
            created_session.directory
            or requested_directory
            or str(Path.home())
        )
        try:
            app[SESSION_REGISTRY_KEY].record_created(
                created_session,
                directory,
                registry_id=registry_id,
                origin=origin, source=source, source_history_id=source_history_id,
                source_name=source_name, placement=placement,
            )
        except (SessionRegistryUnavailable, RecoveryRecordNotFoundError) as error:
            LOGGER.exception(
                "Session %s was created but its recovery metadata could not be saved",
                created_session.name,
                exc_info=error,
            )
            return ["session was created but recovery metadata could not be saved"]
        return []

    def created_session_payload(
        created_session: Any,
        warnings: list[str],
        *,
        launch_mode: str | None = None,
    ) -> dict[str, Any]:
        payload: dict[str, Any] = {
            "session": created_session.name,
            "sessionId": created_session.id,
        }
        if getattr(created_session, "pane_id", None) is not None:
            payload.update({
                "paneId": created_session.pane_id,
                "panePid": created_session.pane_pid,
                "sessionCreated": created_session.session_created,
                "serverStarted": created_session.server_started,
                "serverPid": created_session.server_pid,
                "identity": created_session.identity,
            })
        if launch_mode is not None:
            payload["launchMode"] = launch_mode
        if warnings:
            payload["warnings"] = warnings
        return payload

    def created_session_response(created_session: Any, warnings: list[str]) -> web.Response:
        return web.json_response(created_session_payload(created_session, warnings), status=201)

    async def create_session(request: web.Request) -> web.Response:
        try:
            payload = await request.json()
        except (ValueError, TypeError, RecursionError):
            return json_error("request body must be JSON", 400)
        if not isinstance(payload, dict):
            return json_error("request body must be an object", 400)
        unknown_fields = sorted(set(payload) - {
            "directory", "name", "theme", "launchMode", "command", "environment",
            "remainOnExit", "requestId",
        })
        if unknown_fields:
            return json_error(f"unknown field: {unknown_fields[0]}", 400)

        requested_name = payload.get("name")
        if "name" in payload:
            if not isinstance(requested_name, str):
                return json_error("name must be a string", 400)
            try:
                requested_name = validate_tmux_new_session_name(requested_name)
            except ValueError as error:
                return json_error(str(error), 400)

        requested_theme = payload.get("theme")
        if "theme" in payload:
            if not isinstance(requested_theme, str):
                return json_error("theme must be a string", 400)
            if requested_theme not in {"dark", "light"}:
                return json_error("theme must be dark or light", 400)

        requested_directory = payload.get("directory")
        if "directory" in payload and not isinstance(requested_directory, str):
            return json_error("directory must be a string", 400)

        try:
            if "command" in payload and not isinstance(payload["command"], list):
                raise ValueError("command must be an array")
            if "environment" in payload and not isinstance(payload["environment"], dict):
                raise ValueError("environment must be an object")
            if "remainOnExit" in payload and not isinstance(payload["remainOnExit"], bool):
                raise ValueError("remainOnExit must be a boolean")
            launch_mode, command, environment, remain_on_exit = validate_tmux_launch_options(
                payload.get("launchMode", "default"), payload.get("command"),
                payload.get("environment"), payload.get("remainOnExit"),
            )
            request_id = validate_request_id(payload["requestId"]) if "requestId" in payload else None
        except (ValueError, TypeError) as error:
            return json_error(str(error), 400)

        launch_payload = {
            "name": requested_name, "theme": requested_theme,
            "directory": requested_directory if requested_directory is not None else str(Path.home()),
            "launchMode": launch_mode, "command": command,
            "environment": environment, "remainOnExit": remain_on_exit,
        }

        async def perform_launch() -> web.Response:
            if request_id is not None:
                try:
                    prior = app[LAUNCH_REQUESTS_KEY].reserve(request_id, launch_payload)
                except (LaunchRequestConflictError, LaunchRequestUncertainError) as error:
                    return web.json_response({
                        "error": str(error), "requestId": request_id, "retryable": False,
                    }, status=409)
                except LaunchRequestFailedError as error:
                    return json_error(error.message, error.status)
                except LaunchRequestUnavailableError as error:
                    return json_error(str(error), 503)
                if prior is not None:
                    return web.json_response({**prior, "duplicate": True}, status=200)

            kwargs: dict[str, Any] = {
                "theme": requested_theme, "start_directory": requested_directory,
            }
            if set(payload) & {"launchMode", "command", "environment", "remainOnExit"}:
                kwargs.update({
                    "launch_mode": launch_mode, "command": command,
                    "environment": environment, "remain_on_exit": remain_on_exit,
                })
            try:
                if requested_directory is not None:
                    kwargs["start_directory"] = validate_tmux_start_directory(requested_directory)
                created_session = await app[TMUX_KEY].create_session(requested_name, **kwargs)
            except (ValueError, TmuxError) as error:
                message = str(error)
                definite = isinstance(error, ValueError) or message.lower().startswith("duplicate session:")
                status = 400 if isinstance(error, ValueError) else (409 if definite else 503)
                if request_id is not None and definite:
                    try:
                        app[LAUNCH_REQUESTS_KEY].fail(request_id, status=status, error=message)
                    except LaunchRequestUnavailableError:
                        LOGGER.exception("Unable to persist failed launch receipt")
                if request_id is not None and not definite:
                    return web.json_response({
                        "error": message, "requestId": request_id,
                        "delivery": "uncertain", "retryable": False,
                    }, status=status)
                return json_error(message, status)

            result = created_session_payload(
                created_session, record_created_session(created_session, requested_directory),
                launch_mode=launch_mode,
            )
            if request_id is not None:
                result["requestId"] = request_id
                try:
                    app[LAUNCH_REQUESTS_KEY].complete(request_id, result)
                except LaunchRequestUnavailableError:
                    LOGGER.exception("Session created but durable launch receipt could not be saved")
                    result.setdefault("warnings", []).append(
                        "session was created but its launch receipt could not be saved; do not relaunch"
                    )
            return web.json_response(result, status=201)

        if request_id is not None:
            async with app[LAUNCH_REQUEST_LOCK_KEY]:
                return await perform_launch()
        return await perform_launch()

    pane_identity_fields = {
        "sessionId", "sessionCreated", "serverStarted", "serverPid", "paneId", "panePid",
    }

    def pane_control_identity(payload: dict[str, Any], *, query: bool = False) -> dict[str, Any]:
        missing = sorted(pane_identity_fields - set(payload))
        if missing:
            raise ValueError(f"{missing[0]} is required")
        session_id = payload["sessionId"]
        pane_id = payload["paneId"]
        if not isinstance(session_id, str) or not isinstance(pane_id, str):
            raise TypeError("sessionId and paneId must be strings")
        result: dict[str, Any] = {
            "session_id": validate_tmux_session_id(session_id),
            "pane_id": validate_tmux_pane_id(pane_id),
        }
        for api_field, tmux_field in (
            ("sessionCreated", "session_created"), ("serverStarted", "server_started"),
            ("serverPid", "server_pid"), ("panePid", "pane_pid"),
        ):
            value = payload[api_field]
            if query:
                if not isinstance(value, str) or not value.isascii() or not value.isdecimal():
                    raise ValueError(f"{api_field} must be a positive integer")
                value = int(value)
            if isinstance(value, bool) or not isinstance(value, int) or value <= 0:
                raise ValueError(f"{api_field} must be a positive integer")
            result[tmux_field] = value
        return result

    async def capture_session_pane(request: web.Request) -> web.Response:
        try:
            session_name = validate_tmux_session_name(request.match_info["session"])
            unknown = sorted(set(request.query) - pane_identity_fields - {"lines"})
            if unknown:
                raise ValueError(f"unknown query field: {unknown[0]}")
            if any(len(request.query.getall(field)) != 1 for field in request.query):
                raise ValueError("query fields must appear exactly once")
            identity = pane_control_identity(dict(request.query), query=True)
            raw_lines = request.query.get("lines", "250")
            if not raw_lines.isascii() or not raw_lines.isdecimal():
                raise ValueError("lines must be a positive integer")
            lines = int(raw_lines)
            if not 1 <= lines <= MAX_PANE_CAPTURE_LINES:
                raise ValueError(f"lines must be between 1 and {MAX_PANE_CAPTURE_LINES}")
            result = await app[TMUX_KEY].capture_pane(session_name, lines=lines, **identity)
        except (TypeError, ValueError) as error:
            return json_error(str(error), 400)
        except TmuxSessionNotFoundError as error:
            return json_error(str(error), 404)
        except TmuxSessionIdentityChangedError as error:
            return json_error(str(error), 409)
        except TmuxError as error:
            return json_error(str(error), 503)
        response = web.json_response(result)
        response.headers["Cache-Control"] = "no-store"
        return response

    async def worker_terminal(request: web.Request) -> web.Response:
        try:
            allowed = pane_identity_fields | {"historyId", "runId", "providerExecutionId"}
            if set(request.query) - allowed:
                raise ValueError("unknown worker-terminal query field")
            if any(len(request.query.getall(field)) != 1 for field in request.query):
                raise ValueError("query fields must appear exactly once")
            identity = pane_control_identity(dict(request.query), query=True)
            for field in ("historyId", "runId", "providerExecutionId"):
                value = request.query.get(field)
                if value is not None and (not value or len(value) > 128 or any(
                    not (char.isascii() and (char.isalnum() or char in "_-")) for char in value
                )):
                    raise ValueError(f"invalid {field}")
            async with app[SESSION_RENAME_LOCK_KEY], session_verification():
                result = await resolve_worker_terminal(
                    app[TMUX_KEY], app[SESSION_REGISTRY_KEY], app[SCROLLBACK_RECORDER_KEY],
                    partial(scrollback_operation, "read"), identity, history_id=request.query.get("historyId"),
                )
            result.update({"runId": request.query.get("runId"),
                           "providerExecutionId": request.query.get("providerExecutionId")})
            return web.json_response(result, headers={"Cache-Control": "no-store"})
        except (TypeError, ValueError) as error:
            return json_error(str(error), 400)
        except RecoveryRecordNotFoundError:
            return json_error("worker session history not found", 404)
        except TmuxSessionIdentityChangedError as error:
            return json_error(str(error), 409)
        except (TmuxError, SessionRegistryUnavailable, ScrollbackStoreUnavailable) as error:
            return json_error(str(error), 503)

    async def input_session_pane(request: web.Request) -> web.Response:
        try:
            if request.query:
                return json_error(f"unknown query field: {min(request.query)}", 400)
            session_name = validate_tmux_session_name(request.match_info["session"])
            payload = await request.json()
        except (TypeError, ValueError, RecursionError) as error:
            return json_error(str(error), 400)
        if not isinstance(payload, dict):
            return json_error("request body must be an object", 400)
        try:
            unknown = sorted(set(payload) - pane_identity_fields - {
                "text", "keys", "submit", "allowMultiline",
            })
            if unknown:
                raise ValueError(f"unknown field: {unknown[0]}")
            identity = pane_control_identity(payload)
            if ("text" in payload) == ("keys" in payload):
                raise ValueError("provide exactly one of text or keys")
            if "text" in payload and not isinstance(payload["text"], str):
                raise ValueError("text must be a string")
            if "keys" in payload and not isinstance(payload["keys"], list):
                raise ValueError("keys must be an array")
            allow_multiline = payload.get("allowMultiline", False)
            if not isinstance(allow_multiline, bool):
                raise TypeError("allowMultiline must be a boolean")
            text, keys, submit = validate_tmux_input_options(
                payload.get("text"), payload.get("keys"), payload.get("submit", False),
                allow_multiline=allow_multiline,
            )
            async with app[SESSION_RENAME_LOCK_KEY]:
                result = await app[TMUX_KEY].send_pane_input(
                    session_name, text=text, keys=keys, submit=submit,
                    allow_multiline=allow_multiline, **identity,
                )
        except (TypeError, ValueError) as error:
            return json_error(str(error), 400)
        except TmuxSessionNotFoundError as error:
            return json_error(str(error), 404)
        except (TmuxSessionIdentityChangedError, TmuxPaneInputUnavailableError) as error:
            return json_error(str(error), 409)
        except TmuxError as error:
            # Even when the client sees a timeout, tmux may already have
            # delivered bytes. Input has no exactly-once retry guarantee.
            return web.json_response({
                "error": str(error), "delivery": "uncertain", "retryable": False,
            }, status=503)
        response = web.json_response(result)
        response.headers["Cache-Control"] = "no-store"
        return response

    async def utility_terminal(request: web.Request) -> web.Response:
        try:
            payload = await request.json()
            if not isinstance(payload, dict):
                raise TypeError("request body must be an object")
            if set(payload) != {"workspaceKey", "sourceSession", "sourceSessionId", "create"}:
                raise ValueError("workspaceKey, sourceSession, sourceSessionId and create are required")
            key = payload["workspaceKey"]
            if not isinstance(key, str):
                raise TypeError("workspaceKey must be a string")
            source = validate_tmux_session_name(payload["sourceSession"])
            source_id = validate_tmux_session_id(payload["sourceSessionId"])
            if not isinstance(payload["create"], bool):
                raise TypeError("create must be a boolean")
            async with app[SESSION_RENAME_LOCK_KEY]:
                if key.startswith("workspace:"):
                    app[WORKSPACES_KEY].get_workspace(key.removeprefix("workspace:"))
                result = await app[TMUX_KEY].utility_session(
                    key, source, source_id, create=payload["create"],
                )
            return web.json_response({"terminal": result.to_dict() if result else None})
        except (ValueError, TypeError, RecursionError) as error:
            return json_error(str(error), 400)
        except (WorkspaceNotFoundError, TmuxSessionNotFoundError) as error:
            return json_error(str(error), 404)
        except TmuxSessionIdentityChangedError as error:
            return json_error(str(error), 409)
        except (TmuxError, WorkspaceStoreUnavailable) as error:
            return json_error(str(error), 503)

    async def release_utility_terminal(request: web.Request) -> web.Response:
        try:
            payload = await request.json()
            if not isinstance(payload, dict) or set(payload) - {"workspaceKey", "destination"}:
                raise ValueError("expected workspaceKey and optional destination")
            key = payload.get("workspaceKey")
            destination = payload.get("destination")
            if not isinstance(key, str) or (destination is not None and not isinstance(destination, str)):
                raise ValueError("invalid workspace key")
            async with app[SESSION_RENAME_LOCK_KEY]:
                if destination is not None:
                    if not destination.startswith("workspace:"):
                        raise ValueError("destination must be a saved workspace")
                    app[WORKSPACES_KEY].get_workspace(destination.removeprefix("workspace:"))
                await app[TMUX_KEY].release_utility_workspace(key, destination=destination)
            return web.Response(status=204)
        except (ValueError, TypeError) as error:
            return json_error(str(error), 400)
        except WorkspaceNotFoundError as error:
            return json_error(str(error), 404)
        except (TmuxError, WorkspaceStoreUnavailable) as error:
            return json_error(str(error), 503)

    async def copy_session(request: web.Request) -> web.Response:
        source_name = request.match_info["session"]
        try:
            source_name = validate_tmux_session_name(source_name)
        except ValueError as error:
            return json_error(str(error), 400)

        try:
            payload = await request.json()
        except (ValueError, TypeError, RecursionError):
            return json_error("request body must be JSON", 400)
        if not isinstance(payload, dict):
            return json_error("request body must be an object", 400)
        unknown_fields = sorted(set(payload) - {"sessionId", "theme", "placement"})
        if unknown_fields:
            return json_error(f"unknown field: {unknown_fields[0]}", 400)
        if "sessionId" not in payload:
            return json_error("sessionId is required", 400)

        source_id = payload["sessionId"]
        if not isinstance(source_id, str):
            return json_error("sessionId must be a string", 400)
        try:
            source_id = validate_tmux_session_id(source_id)
        except ValueError as error:
            return json_error(str(error), 400)

        placement = payload.get("placement")
        if placement is not None and (not isinstance(placement, str) or placement not in {"sibling", "child"}):
            return json_error("placement must be sibling or child", 400)

        requested_theme = payload.get("theme")
        if "theme" in payload:
            if not isinstance(requested_theme, str):
                return json_error("theme must be a string", 400)
            if requested_theme not in {"dark", "light"}:
                return json_error("theme must be dark or light", 400)

        try:
            created_session = await app[TMUX_KEY].copy_session(
                source_name,
                source_id,
                theme=requested_theme,
            )
        except ValueError as error:
            return json_error(str(error), 400)
        except TmuxSessionNotFoundError as error:
            return json_error(str(error), 404)
        except TmuxSessionIdentityChangedError as error:
            return json_error(str(error), 409)
        except TmuxError as error:
            return json_error(str(error), 503)
        return created_session_response(
            created_session,
            record_created_session(created_session, created_session.directory, origin="copy",
                                   source=created_session.source, source_name=source_name, placement=placement),
        )

    async def recreate_session(request: web.Request) -> web.Response:
        registry_id = request.match_info["recovery_id"]
        try:
            payload = await request.json()
        except (ValueError, TypeError, RecursionError):
            return json_error("request body must be JSON", 400)
        if not isinstance(payload, dict):
            return json_error("request body must be an object", 400)
        unknown_fields = sorted(set(payload) - {"theme"})
        if unknown_fields:
            return json_error(f"unknown field: {unknown_fields[0]}", 400)
        requested_theme = payload.get("theme")
        if "theme" in payload:
            if not isinstance(requested_theme, str):
                return json_error("theme must be a string", 400)
            if requested_theme not in {"dark", "light"}:
                return json_error("theme must be dark or light", 400)

        try:
            record = app[SESSION_REGISTRY_KEY].get_recoverable(registry_id)
        except RecoveryRecordNotFoundError:
            return json_error("recoverable session not found", 404)
        except SessionRegistryUnavailable as error:
            return json_error(str(error), 503)
        try:
            directory = validate_tmux_start_directory(record.directory)
        except ValueError as error:
            return json_error(
                f"saved working directory is unavailable: {error}",
                409,
            )

        async with app[SESSION_RENAME_LOCK_KEY]:
            try:
                live_sessions = await app[TMUX_KEY].list_sessions()
            except TmuxError as error:
                return json_error(str(error), 503)
            if any(session.name == record.name for session in live_sessions):
                return json_error(
                    f"tmux session already exists: {record.name}",
                    409,
                )
            try:
                created_session = await app[TMUX_KEY].create_shell_session(record.name, directory, theme=requested_theme)
            except ValueError as error:
                return json_error(str(error), 400)
            except TmuxError as error:
                message = str(error)
                status = 409 if "duplicate session" in message.lower() else 503
                return json_error(message, status)

            warnings = record_created_session(
                created_session,
                directory,
                registry_id=record.id,
                origin="recreate", source_name=record.name,
            )
        return created_session_response(created_session, warnings)

    async def list_session_history(request: web.Request) -> web.Response:
        try:
            if set(request.query) - {"workspace", "q", "recycled", "offset", "session", "cursor"}:
                raise ValueError("unknown history query field")
            offset = int(request.query.get("offset", "0"))
            if not 0 <= offset <= 1_000_000:
                raise ValueError("invalid history offset")
            query = request.query.get("q", "").strip()
            if len(query) > 256:
                raise ValueError("search cannot exceed 256 characters")
            session_name = request.query.get("session", "").strip() or None
            if session_name is not None and len(session_name) > 256:
                raise ValueError("session name cannot exceed 256 characters")
            # Reconcile only from a successful full inventory, never from an error/partial result.
            await app[SESSION_SNAPSHOTS_KEY].build(recover_references=True)
            result = app[SESSION_REGISTRY_KEY].list_history(
                workspace_id=request.query.get("workspace"), query=query,
                recycled=request.query.get("recycled", "0") == "1", offset=offset,
                session_name=session_name,
                cursor=request.query.get("cursor"),
            )
            return web.json_response(result)
        except ValueError as error:
            return json_error(str(error), 400)
        except (TmuxError, SessionRegistryUnavailable) as error:
            return json_error(str(error), 503)

    async def close_history_tab(request: web.Request) -> web.Response:
        try:
            payload = await request.json()
            if not isinstance(payload, dict) or set(payload) != {"session", "sessionId"}:
                raise ValueError("session and sessionId are required")
            async with app[SESSION_RENAME_LOCK_KEY]:
                target = await app[TMUX_KEY].get_session(validate_tmux_session_name(payload["session"]))
                if target.id != payload["sessionId"]:
                    return json_error("session identity changed", 409)
                async with session_verification():
                    references = await app[AGENT_REFERENCES_KEY].detect_sessions([target])
                history_id = app[SESSION_REGISTRY_KEY].observe_history(target, references.get(target.name))
                app[SESSION_REGISTRY_KEY].record_history_titles([
                    (target, app[TITLES_KEY].get_title(target.name, identity=target.identity))
                ])
                app[SESSION_REGISTRY_KEY].sync_history_workspaces(app[WORKSPACES_KEY].list_workspaces())
                app[SESSION_REGISTRY_KEY].mark_history(history_id)
            return web.Response(status=204)
        except (ValueError, TypeError, RecursionError) as error:
            return json_error(str(error), 400)
        except TmuxSessionNotFoundError as error:
            return json_error(str(error), 404)
        except (TmuxError, SessionRegistryUnavailable, WorkspaceStoreUnavailable) as error:
            return json_error(str(error), 503)

    async def record_session_view(request: web.Request) -> web.Response:
        try:
            payload = await request.json()
            fields = {"sessionId", "sessionCreated", "serverStarted", "serverPid", "kind"}
            if not isinstance(payload, dict) or set(payload) != fields:
                raise ValueError("session identity and view kind are required")
            kind = payload["kind"]
            if not isinstance(kind, str) or kind not in {"split-workspace", "split-tab", "fork"}:
                raise ValueError("invalid view activity")
            if not isinstance(payload["sessionId"], str):
                raise TypeError("sessionId must be a string")
            validate_tmux_session_id(payload["sessionId"])
            for field in ("sessionCreated", "serverStarted", "serverPid"):
                if type(payload[field]) is not int or payload[field] < 0:
                    raise ValueError(f"{field} must be a non-negative integer")
            async with app[SESSION_RENAME_LOCK_KEY]:
                target = await app[TMUX_KEY].get_session(validate_tmux_session_name(request.match_info["session"]))
                if (target.id, target.created, target.server_started, target.server_pid) != (
                    payload["sessionId"], payload["sessionCreated"], payload["serverStarted"], payload["serverPid"],
                ):
                    return json_error("session identity changed", 409)
                app[SESSION_REGISTRY_KEY].record_view_event(target, kind)
            return web.Response(status=204)
        except (ValueError, TypeError, RecursionError) as error:
            return json_error(str(error), 400)
        except TmuxSessionNotFoundError as error:
            return json_error(str(error), 404)
        except (TmuxError, SessionRegistryUnavailable) as error:
            return json_error(str(error), 503)

    async def update_session_attention(request: web.Request) -> web.Response:
        try:
            payload = await request.json()
            fields = {
                "sessionId", "sessionCreated", "serverStarted", "serverPid",
                "action", "latestReadyEvent",
            }
            if not isinstance(payload, dict) or set(payload) != fields:
                raise ValueError("session identity, action, and latestReadyEvent are required")
            if not isinstance(payload["sessionId"], str):
                raise TypeError("sessionId must be a string")
            validate_tmux_session_id(payload["sessionId"])
            for field in ("sessionCreated", "serverStarted", "serverPid", "latestReadyEvent"):
                if type(payload[field]) is not int or not 0 <= payload[field] <= 9007199254740991:
                    raise ValueError(f"{field} must be a non-negative safe integer")
            action = payload["action"]
            if not isinstance(action, str) or action not in {"read", "unread"}:
                raise ValueError("action must be read or unread")
            async with app[SESSION_RENAME_LOCK_KEY]:
                target = await app[TMUX_KEY].get_session(
                    validate_tmux_session_name(request.match_info["session"]),
                )
                if (target.id, target.created, target.server_started, target.server_pid) != (
                    payload["sessionId"], payload["sessionCreated"],
                    payload["serverStarted"], payload["serverPid"],
                ):
                    return json_error("session identity changed", 409)
                attention = app[SESSION_REGISTRY_KEY].update_ready_attention(
                    target, action, payload["latestReadyEvent"],
                )
                app[SESSION_STREAM_BROKER_KEY].notify_change()
            return web.json_response({"readyAttention": attention})
        except (ValueError, TypeError, RecursionError) as error:
            return json_error(str(error), 400)
        except TmuxSessionNotFoundError as error:
            return json_error(str(error), 404)
        except (TmuxError, SessionRegistryUnavailable) as error:
            return json_error(str(error), 503)

    async def restore_history_session(request: web.Request) -> web.Response:
        try:
            payload = await request.json()
            if not isinstance(payload, dict) or set(payload) != {"create"} or not isinstance(payload["create"], bool):
                raise ValueError("create must be an explicit boolean")
            async with app[SESSION_RENAME_LOCK_KEY]:
                record = app[SESSION_REGISTRY_KEY].get_history(request.match_info["history_id"])
                live = await app[TMUX_KEY].list_sessions()
                async with session_verification():
                    references = await app[AGENT_REFERENCES_KEY].detect_sessions(live)
                app[SESSION_REGISTRY_KEY].reconcile(live, references)
                app[SESSION_REGISTRY_KEY].sync_history_workspaces(app[WORKSPACES_KEY].list_workspaces())
                original = next((s for s in live if (s.id, s.created, s.server_started, s.server_pid) == (
                    record["tmux_id"], record["created"], record["server_started"], record["server_pid"],
                )), None)
                if original:
                    return web.json_response({"session": original.name, "sessionId": original.id, "created": False})
                if not payload["create"]:
                    return json_error("session no longer exists; explicitly recreate its shell", 409)
                if any(s.name == record["name"] for s in live):
                    return json_error("a different live session already uses this name; it will not be replaced", 409)
                directory = validate_tmux_start_directory(record["directory"])
                created = await app[TMUX_KEY].create_shell_session(record["name"], directory)
                warnings = record_created_session(created, directory, origin="recreate", source_history_id=record["id"], source_name=record["name"])
                return web.json_response({"session": created.name, "sessionId": created.id, "created": True, "warnings": warnings}, status=201)
        except RecoveryRecordNotFoundError:
            return json_error("session history record not found", 404)
        except (ValueError, TypeError, RecursionError) as error:
            return json_error(str(error), 400)
        except (TmuxError, SessionRegistryUnavailable, WorkspaceStoreUnavailable) as error:
            return json_error(str(error), 503)

    async def forget_recoverable_session(request: web.Request) -> web.Response:
        registry_id = request.match_info["recovery_id"]
        try:
            async with app[SESSION_RENAME_LOCK_KEY]:
                record = app[SESSION_REGISTRY_KEY].get_recoverable(registry_id)
                live_sessions = await app[TMUX_KEY].list_sessions()
                if any(session.name == record.name for session in live_sessions):
                    return json_error("a live tmux session cannot be forgotten", 409)
                loop = asyncio.get_running_loop()
                snapshot = app[WORKSPACES_KEY].capture_forget_session(
                    record.name,
                    previous_snapshots=tuple(
                        pending.workspace_snapshot
                        for pending in forgotten_sessions.values()
                        if pending.deadline > loop.time()
                    ),
                )
                if not app[SESSION_REGISTRY_KEY].forget(registry_id):
                    return json_error("recoverable session not found", 404)
                try:
                    app[WORKSPACES_KEY].forget_session(record.name)
                except OSError:
                    # Both writes are synchronous while holding the identity
                    # lock. Restore the recovery row if workspace removal fails.
                    app[SESSION_REGISTRY_KEY].restore_forgotten(record)
                    raise
                expires_at = int(time.time() * 1000 + FORGET_UNDO_SECONDS * 1000)
                token = f"{expires_at}.{secrets.token_urlsafe(32)}"
                forgotten_sessions[token] = ForgottenSession(
                    record, snapshot, expires_at, loop.time() + FORGET_UNDO_SECONDS
                )
                forgotten_session_timers[token] = loop.call_later(
                    FORGET_UNDO_SECONDS, discard_forgotten_session, token
                )
        except RecoveryRecordNotFoundError:
            return json_error("recoverable session not found", 404)
        except (TmuxError, OSError) as error:
            return json_error(str(error), 503)
        return web.json_response({"undoToken": token, "expiresAt": expires_at})

    async def undo_forget_recoverable_session(request: web.Request) -> web.Response:
        registry_id = request.match_info["recovery_id"]
        try:
            payload = await request.json()
        except (ValueError, TypeError, RecursionError):
            return json_error("request body must be JSON", 400)
        if not isinstance(payload, dict):
            return json_error("request body must be an object", 400)
        unknown_fields = sorted(set(payload) - {"undoToken"})
        if unknown_fields:
            return json_error(f"unknown field: {unknown_fields[0]}", 400)
        token = payload.get("undoToken")
        if not isinstance(token, str) or not token or len(token) > 128:
            return json_error("undoToken must be a non-empty string", 400)
        try:
            async with app[SESSION_RENAME_LOCK_KEY]:
                pending = forgotten_sessions.get(token)
                if pending is None:
                    # Expiry is encoded only to report a useful error after the
                    # timer has discarded all recoverable metadata. Possession
                    # of a token without its server entry never permits undo.
                    expiry = token.partition(".")[0]
                    if expiry.isdigit() and int(expiry) <= int(time.time() * 1000):
                        return json_error("the 30-second undo period has expired", 410)
                    return json_error("forget undo token not found", 404)
                if pending.record.id != registry_id:
                    return json_error("forget undo token not found", 404)
                loop = asyncio.get_running_loop()
                if loop.time() >= pending.deadline:
                    discard_forgotten_session(token)
                    return json_error("the 30-second undo period has expired", 410)
                live_sessions = await app[TMUX_KEY].list_sessions()
                if loop.time() >= pending.deadline:
                    discard_forgotten_session(token)
                    return json_error("the 30-second undo period has expired", 410)
                if any(session.name == pending.record.name for session in live_sessions):
                    return json_error("a live tmux session already uses this name", 409)
                app[SESSION_REGISTRY_KEY].restore_forgotten(pending.record)
                try:
                    restored = app[WORKSPACES_KEY].restore_forgotten_session(
                        pending.workspace_snapshot
                    )
                except (OSError, ValueError, TypeError):
                    app[SESSION_REGISTRY_KEY].forget(pending.record.id)
                    raise
                discard_forgotten_session(token)
        except (ValueError, TypeError) as error:
            return json_error(str(error), 409)
        except (TmuxError, OSError) as error:
            return json_error(str(error), 503)
        return web.json_response({
            "recovery": pending.record.to_dict(), "workspaces": restored,
        })

    async def upload_session_attachment(request: web.Request) -> web.Response:
        session_name = request.match_info["session"]
        try:
            session_name = validate_tmux_session_name(session_name)
        except ValueError as error:
            return json_error(str(error), 400)

        unknown_fields = sorted(set(request.query) - {"filename", "sessionId"})
        if unknown_fields:
            return json_error(f"unknown query field: {unknown_fields[0]}", 400)
        if "filename" not in request.query:
            return json_error("filename is required", 400)
        if "sessionId" not in request.query:
            return json_error("sessionId is required", 400)
        if (
            len(request.query.getall("filename")) != 1
            or len(request.query.getall("sessionId")) != 1
        ):
            return json_error("filename and sessionId must appear exactly once", 400)

        filename = request.query["filename"]
        session_id = request.query["sessionId"]
        try:
            session_id = validate_tmux_session_id(session_id)
        except ValueError as error:
            return json_error(str(error), 400)

        try:
            current_session = await app[TMUX_KEY].get_session(session_name)
        except TmuxSessionNotFoundError as error:
            return json_error(str(error), 404)
        except TmuxError as error:
            return json_error(str(error), 503)
        if current_session.id != session_id:
            return json_error(
                "tmux session identity changed; refresh before uploading a file",
                409,
            )

        if (
            request.content_length is not None
            and request.content_length > MAX_ATTACHMENT_UPLOAD_BYTES
        ):
            return json_error(
                f"attachment must be {MAX_ATTACHMENT_UPLOAD_BYTES // (1024 * 1024)} MiB or smaller",
                413,
            )

        body = bytearray()
        async for chunk in request.content.iter_chunked(64 * 1024):
            if len(body) + len(chunk) > MAX_ATTACHMENT_UPLOAD_BYTES:
                return json_error(
                    f"attachment must be {MAX_ATTACHMENT_UPLOAD_BYTES // (1024 * 1024)} MiB or smaller",
                    413,
                )
            body.extend(chunk)

        try:
            uploaded = await io_work.run(
                app[ATTACHMENTS_KEY].save,
                session_name,
                filename,
                bytes(body),
                request.headers.get("Content-Type"),
            )
        except ValueError as error:
            return json_error(str(error), 400)
        except AttachmentStorageFullError as error:
            return json_error(str(error), 507)
        except OSError:
            LOGGER.exception("Unable to store an uploaded attachment")
            return json_error("unable to store attachment", 503)
        return web.json_response(uploaded.to_dict(), status=201)

    async def session_file_context(
        request: web.Request,
        *,
        allowed_fields: frozenset[str] = frozenset(
            {"sessionId", "paneId", "path", "root"}
        ),
        required_fields: tuple[str, ...] = ("sessionId", "paneId"),
    ) -> tuple[str, str, str] | web.Response:
        session_name = request.match_info["session"]
        try:
            session_name = validate_tmux_session_name(session_name)
        except ValueError as error:
            return json_error(str(error), 400)

        unknown_fields = sorted(set(request.query) - allowed_fields)
        if unknown_fields:
            return json_error(f"unknown query field: {unknown_fields[0]}", 400)
        for required_field in required_fields:
            if required_field not in request.query:
                return json_error(f"{required_field} is required", 400)
        for field in allowed_fields:
            values = request.query.getall(field, [])
            if len(values) > 1:
                return json_error(f"{field} must appear at most once", 400)

        session_id = request.query["sessionId"]
        pane_id = request.query["paneId"]
        relative_path = request.query.get("path", "")
        try:
            session_id = validate_tmux_session_id(session_id)
            pane_id = validate_tmux_pane_id(pane_id)
        except ValueError as error:
            return json_error(str(error), 400)

        try:
            current_session = await app[TMUX_KEY].get_session(session_name)
        except TmuxSessionNotFoundError as error:
            return json_error(str(error), 404)
        except TmuxError as error:
            return json_error(str(error), 503)
        if current_session.id != session_id:
            return json_error(
                "tmux session identity changed; refresh before browsing files",
                409,
            )
        pane = next(
            (
                candidate
                for candidate in current_session.panes
                if candidate.id == pane_id
            ),
            None,
        )
        if pane is None:
            return json_error(
                "tmux pane identity changed; refresh before browsing files",
                409,
            )
        if not pane.path:
            return json_error("tmux pane has no working directory", 409)

        requested_root = request.query.get("root")
        if requested_root is None:
            return pane.path, relative_path, pane_id
        # An explicit root replaces the pane working directory, so the pane
        # identity above still proves the caller is looking at a live pane while
        # the configured boundary is what confines the request.
        try:
            resolved_root = await io_work.run(
                resolve_browse_root,
                requested_root,
                app[FILE_BROWSER_ROOT_KEY],
            )
        except FileBrowserPathOutsideRootError as error:
            return json_error(str(error), 403)
        except FileNotFoundError:
            return json_error("directory no longer exists", 404)
        except PermissionError:
            return json_error("directory is not accessible", 403)
        except (NotADirectoryError, TypeError, ValueError) as error:
            return json_error(str(error), 400)
        except OSError as error:
            if error.errno in {errno.ENAMETOOLONG, errno.ELOOP}:
                return json_error("path is too long or cannot be resolved", 400)
            LOGGER.exception("Unable to resolve a requested browse root")
            return json_error("unable to browse files", 500)
        return str(resolved_root), relative_path, pane_id

    async def execute_session_file_operation(
        root_path: str,
        relative_path: str,
        pane_id: str,
        operation: Callable[[str, str], object],
    ) -> object | web.Response:
        try:
            return await io_work.run(operation, root_path, relative_path)
        except FileBrowserDestinationExistsError as error:
            return json_error(str(error), 409)
        except FileBrowserDirectoryNotEmptyError as error:
            return json_error(str(error), 409)
        except FileBrowserPartialDeleteError as error:
            return json_error(str(error), 409)
        except FileBrowserConflictError as error:
            return json_error(str(error), 409)
        except FileBrowserUnsupportedFileError as error:
            return json_error(str(error), 415)
        except (
            FileBrowserImageTooLargeError,
            FileBrowserHtmlTooLargeError,
            FileBrowserPdfTooLargeError,
            FileBrowserSvgTooLargeError,
            FileBrowserContentTooLargeError,
            FileBrowserArchiveLimitError,
        ) as error:
            return json_error(str(error), 413)
        except (
            FileBrowserUnsupportedHtmlError,
            FileBrowserUnsupportedImageError,
            FileBrowserUnsupportedPdfError,
            FileBrowserUnsupportedSvgError,
        ) as error:
            return json_error(str(error), 415)
        except FileBrowserPathOutsideRootError as error:
            return json_error(str(error), 403)
        except FileNotFoundError:
            return json_error("file or directory no longer exists", 404)
        except PermissionError:
            return json_error("file or directory is not accessible", 403)
        except (IsADirectoryError, NotADirectoryError, TypeError, ValueError) as error:
            return json_error(str(error), 400)
        except OSError as error:
            # A relative path that fits our own limits can still push the
            # absolute path past PATH_MAX, or run into a symlink loop. Those are
            # bad requests, not server faults, and must not log a traceback
            # carrying the caller's multi-kilobyte path on every attempt.
            if error.errno in {errno.ENAMETOOLONG, errno.ELOOP}:
                return json_error("path is too long or cannot be resolved", 400)
            LOGGER.exception(
                "Unable to access pane-scoped files for pane %s",
                pane_id,
            )
            return json_error("unable to browse files", 500)

    async def session_file_request(
        request: web.Request,
        operation: Callable[[str, str], object],
        *,
        path_required: bool = False,
    ) -> web.Response:
        required_fields = (
            ("sessionId", "paneId", "path")
            if path_required
            else ("sessionId", "paneId")
        )
        context = await session_file_context(
            request,
            required_fields=required_fields,
        )
        if isinstance(context, web.Response):
            return context
        root_path, relative_path, pane_id = context
        payload = await execute_session_file_operation(
            root_path,
            relative_path,
            pane_id,
            operation,
        )
        if isinstance(payload, web.Response):
            return payload
        return web.json_response(payload)

    def within_boundary(
        operation: Callable[..., object],
    ) -> Callable[[str, str], object]:
        """Bind the configured boundary to a file-browser operation.

        Each operation re-checks the boundary against its own resolution of the
        root, so a directory swapped after validation cannot redirect the work.
        """
        boundary = app[FILE_BROWSER_ROOT_KEY]
        return lambda operation_root, operation_path: operation(
            operation_root,
            operation_path,
            boundary=boundary,
        )

    async def list_session_files(request: web.Request) -> web.Response:
        return await session_file_request(request, within_boundary(list_directory))

    async def search_session_files(request: web.Request) -> web.Response:
        context = await session_file_context(
            request,
            allowed_fields=frozenset(
                {"sessionId", "paneId", "q", "hidden", "root"}
            ),
            required_fields=("sessionId", "paneId", "q"),
        )
        if isinstance(context, web.Response):
            return context
        root_path, _relative_path, pane_id = context
        hidden = request.query.get("hidden", "0")
        if hidden not in {"0", "1"}:
            return json_error("hidden must be 0 or 1", 400)
        query = request.query["q"]
        payload = await execute_session_file_operation(
            root_path,
            "",
            pane_id,
            lambda operation_root, _operation_path: search_files(
                operation_root,
                query,
                include_hidden=hidden == "1",
                boundary=app[FILE_BROWSER_ROOT_KEY],
            ),
        )
        if isinstance(payload, web.Response):
            return payload
        return web.json_response(payload)

    async def resolve_session_file_target(request: web.Request) -> web.Response:
        context = await session_file_context(
            request,
            allowed_fields=frozenset({"sessionId", "paneId", "path"}),
            required_fields=("sessionId", "paneId", "path"),
        )
        if isinstance(context, web.Response):
            return context
        root_path, absolute_path, pane_id = context
        payload = await execute_session_file_operation(
            root_path,
            absolute_path,
            pane_id,
            lambda _operation_root, operation_path: resolve_browse_target(
                operation_path,
                app[FILE_BROWSER_ROOT_KEY],
            ),
        )
        if isinstance(payload, web.Response):
            return payload
        return web.json_response(payload)

    async def preview_session_file(request: web.Request) -> web.Response:
        return await session_file_request(
            request,
            within_boundary(preview_file),
            path_required=True,
        )

    async def download_session_file(request: web.Request) -> web.StreamResponse:
        context = await session_file_context(
            request,
            required_fields=("sessionId", "paneId", "path"),
        )
        if isinstance(context, web.Response):
            return context
        root_path, relative_path, pane_id = context
        result = await execute_session_file_operation(
            root_path,
            relative_path,
            pane_id,
            within_boundary(resolve_file_download),
        )
        if isinstance(result, web.Response):
            return result
        if not isinstance(result, FileBrowserDownload):
            raise TypeError("file download operation returned an invalid result")

        return web.FileResponse(
            result.path,
            headers={
                "Cache-Control": "private, no-store",
                "Content-Disposition": _file_content_disposition(
                    result.name,
                    "attachment",
                    fallback="download",
                ),
            },
        )

    async def upload_session_file_to_clipboard(request: web.Request) -> web.Response:
        context = await session_file_context(
            request,
            required_fields=("sessionId", "paneId", "path"),
        )
        if isinstance(context, web.Response):
            return context
        root_path, relative_path, pane_id = context
        source = await execute_session_file_operation(
            root_path, relative_path, pane_id, within_boundary(prepare_clipboard_file),
        )
        if isinstance(source, web.Response):
            return source
        if not isinstance(source, ClipboardFile):
            raise TypeError("clipboard file operation returned an invalid result")
        try:
            uploaded = await app[CLIPBOARD_KEY].upload(source)
            return web.json_response(uploaded, status=201)
        except ClipboardUploadError as error:
            return json_error(str(error), error.status)
        finally:
            source.handle.close()

    async def preview_session_file_image(request: web.Request) -> web.StreamResponse:
        context = await session_file_context(
            request,
            required_fields=("sessionId", "paneId", "path"),
        )
        if isinstance(context, web.Response):
            return context
        root_path, relative_path, pane_id = context
        result = await execute_session_file_operation(
            root_path,
            relative_path,
            pane_id,
            within_boundary(resolve_file_image_preview),
        )
        if isinstance(result, web.Response):
            return result
        if not isinstance(result, FileBrowserImagePreview):
            raise TypeError("image preview operation returned an invalid result")

        return web.FileResponse(
            result.path,
            headers={
                "Cache-Control": "private, no-store",
                "Content-Disposition": _file_content_disposition(
                    result.name,
                    "inline",
                    fallback="image",
                ),
                "Content-Type": result.media_type,
                "Cross-Origin-Resource-Policy": "same-origin",
            },
        )

    async def preview_session_file_svg(request: web.Request) -> web.StreamResponse:
        context = await session_file_context(
            request,
            required_fields=("sessionId", "paneId", "path"),
        )
        if isinstance(context, web.Response):
            return context
        root_path, relative_path, pane_id = context
        result = await execute_session_file_operation(
            root_path,
            relative_path,
            pane_id,
            within_boundary(resolve_file_svg_preview),
        )
        if isinstance(result, web.Response):
            return result
        if not isinstance(result, FileBrowserSvgPreview):
            raise TypeError("SVG preview operation returned an invalid result")

        # An SVG is a document, not a bitmap: a browser runs script and fetches
        # external references inside one. The panel renders it through <img>,
        # where script never runs, but this URL is also opened directly in a new
        # tab, so it is sandboxed exactly like the untrusted HTML endpoint.
        return web.FileResponse(
            result.path,
            headers={
                "Cache-Control": "private, no-store",
                "Content-Disposition": _file_content_disposition(
                    result.name,
                    "inline",
                    fallback="image",
                ),
                "Content-Type": "image/svg+xml",
                "Content-Security-Policy": (
                    "sandbox; default-src 'none'; base-uri 'none'; "
                    "connect-src 'none'; form-action 'none'; "
                    "frame-ancestors 'none'; object-src 'none'; "
                    "script-src 'none'; style-src 'unsafe-inline'; "
                    "img-src data:; font-src data:"
                ),
                "Cross-Origin-Resource-Policy": "same-origin",
                "X-Frame-Options": "DENY",
            },
        )

    async def preview_session_file_pdf(request: web.Request) -> web.StreamResponse:
        context = await session_file_context(
            request,
            required_fields=("sessionId", "paneId", "path"),
        )
        if isinstance(context, web.Response):
            return context
        root_path, relative_path, pane_id = context
        result = await execute_session_file_operation(
            root_path,
            relative_path,
            pane_id,
            within_boundary(resolve_file_pdf_preview),
        )
        if isinstance(result, web.Response):
            return result
        if not isinstance(result, FileBrowserPdfPreview):
            raise TypeError("PDF preview operation returned an invalid result")

        return web.FileResponse(
            result.path,
            headers={
                "Cache-Control": "private, no-store",
                "Content-Disposition": _file_content_disposition(
                    result.name,
                    "inline",
                    fallback="document",
                ),
                "Content-Type": "application/pdf",
                "Content-Security-Policy": "frame-ancestors 'self'",
                "Cross-Origin-Resource-Policy": "same-origin",
                "X-Frame-Options": "SAMEORIGIN",
            },
        )

    async def preview_session_file_html(request: web.Request) -> web.StreamResponse:
        context = await session_file_context(
            request,
            required_fields=("sessionId", "paneId", "path"),
        )
        if isinstance(context, web.Response):
            return context
        root_path, relative_path, pane_id = context
        result = await execute_session_file_operation(
            root_path,
            relative_path,
            pane_id,
            within_boundary(resolve_file_html_preview),
        )
        if isinstance(result, web.Response):
            return result
        if not isinstance(result, FileBrowserHtmlPreview):
            raise TypeError("HTML preview operation returned an invalid result")

        try:
            session = await app[TMUX_KEY].get_session(request.match_info["session"])
        except TmuxSessionNotFoundError as error:
            return json_error(str(error), 404)
        except TmuxError as error:
            return json_error(str(error), 503)
        if session.id != request.query["sessionId"] or not any(
            pane.id == pane_id for pane in session.panes
        ):
            return json_error("tmux identity changed; reopen the webpage", 409)

        def issue_preview(_root: str, _path: str) -> HtmlPreviewGrant:
            return app[HTML_PREVIEW_GRANTS_KEY].issue(
                result,
                session_name=session.name,
                session_id=session.id,
                session_created=session.created,
                server_started=session.server_started,
                server_pid=session.server_pid,
                pane_id=pane_id,
            )

        grant = await execute_session_file_operation(
            root_path, relative_path, pane_id, issue_preview,
        )
        if isinstance(grant, web.Response):
            return grant
        if not isinstance(grant, HtmlPreviewGrant):
            raise TypeError("HTML preview grant operation returned an invalid result")
        response = _see_other(
            f"{prefix}/preview/{grant.token}/{quote(grant.document_name, safe='')}"
        )
        response.headers["Cache-Control"] = "private, no-store"
        response.headers["Referrer-Policy"] = "no-referrer"
        return response

    async def serve_html_preview_asset(request: web.Request) -> web.StreamResponse:
        grant = request[HTML_PREVIEW_GRANT_REQUEST_KEY]
        try:
            session = await app[TMUX_KEY].get_session(grant.session_name)
        except TmuxSessionNotFoundError:
            app[HTML_PREVIEW_GRANTS_KEY].revoke(grant.token)
            return json_error("preview session no longer exists; reopen the webpage", 410)
        except TmuxError as error:
            return json_error(str(error), 503)
        if (
            (session.id, session.created, session.server_started, session.server_pid)
            != (grant.session_id, grant.session_created, grant.server_started, grant.server_pid)
            or not any(pane.id == grant.pane_id for pane in session.panes)
        ):
            app[HTML_PREVIEW_GRANTS_KEY].revoke(grant.token)
            return json_error("preview session identity changed; reopen the webpage", 410)
        result = await execute_session_file_operation(
            str(grant.root),
            request.match_info["asset_path"],
            grant.pane_id,
            lambda _root, path: resolve_html_preview_asset(grant, path),
        )
        if isinstance(result, web.Response):
            return result
        if not isinstance(result, HtmlPreviewAsset):
            raise TypeError("HTML preview asset operation returned an invalid result")
        headers = _html_preview_headers(request, grant)
        content_type = result.media_type
        if content_type.startswith("text/") or content_type in {"application/json", "image/svg+xml"}:
            content_type += "; charset=utf-8"
        headers.update({
            "Content-Type": content_type,
            "Content-Disposition": _file_content_disposition(
                result.name, "inline", fallback="asset",
            ),
        })
        return web.FileResponse(result.path, headers=headers)

    async def upload_session_file(request: web.Request) -> web.Response:
        allowed_fields = frozenset(
            {"sessionId", "paneId", "path", "root", "filename"}
        )
        context = await session_file_context(
            request,
            allowed_fields=allowed_fields,
            required_fields=("sessionId", "paneId", "filename"),
        )
        if isinstance(context, web.Response):
            return context
        root_path, relative_path, pane_id = context
        if (
            request.content_length is not None
            and request.content_length > MAX_FILE_UPLOAD_BYTES
        ):
            return json_error(
                f"file must be {MAX_FILE_UPLOAD_BYTES // (1024 * 1024)} MiB or smaller",
                413,
            )

        body = bytearray()
        async for chunk in request.content.iter_chunked(64 * 1024):
            if len(body) + len(chunk) > MAX_FILE_UPLOAD_BYTES:
                return json_error(
                    f"file must be {MAX_FILE_UPLOAD_BYTES // (1024 * 1024)} MiB or smaller",
                    413,
                )
            body.extend(chunk)

        filename = request.query["filename"]
        result = await execute_session_file_operation(
            root_path,
            relative_path,
            pane_id,
            lambda operation_root, operation_path: upload_file(
                operation_root,
                operation_path,
                filename,
                bytes(body),
                boundary=app[FILE_BROWSER_ROOT_KEY],
            ),
        )
        if isinstance(result, web.Response):
            return result
        return web.json_response(result, status=201)

    async def session_file_mutation_body(
        request: web.Request,
        allowed_fields: frozenset[str],
        required_fields: tuple[str, ...],
        *,
        max_body_bytes: int | None = None,
        oversize_error: str = "request body is too large",
    ) -> dict[str, object] | web.Response:
        try:
            if max_body_bytes is None:
                payload = await request.json()
            else:
                # aiohttp caps request.json() at the application-wide
                # client_max_size, which is smaller than a maximum-size edit
                # once JSON escaping is applied, so this body is read directly.
                body = bytearray()
                async for chunk in request.content.iter_chunked(64 * 1024):
                    if len(body) + len(chunk) > max_body_bytes:
                        return json_error(oversize_error, 413)
                    body.extend(chunk)
                payload = json.loads(bytes(body))
        except (ValueError, TypeError, RecursionError):
            return json_error("request body must be JSON", 400)
        if not isinstance(payload, dict):
            return json_error("request body must be an object", 400)
        missing_fields = sorted(set(required_fields) - set(payload))
        if missing_fields:
            return json_error(f"{missing_fields[0]} is required", 400)
        unknown_fields = sorted(set(payload) - allowed_fields)
        if unknown_fields:
            return json_error(f"unknown field: {unknown_fields[0]}", 400)
        return payload

    async def archive_session_file_entries(
        request: web.Request,
    ) -> web.StreamResponse:
        payload = await session_file_mutation_body(
            request,
            frozenset({"names", "paths"}),
            (),
        )
        if isinstance(payload, web.Response):
            return payload
        has_names = "names" in payload
        has_paths = "paths" in payload
        if not has_names and not has_paths:
            return json_error("names is required", 400)
        if has_names and has_paths:
            return json_error("provide exactly one of names or paths", 400)
        selected = payload.get("names") if has_names else payload.get("paths")
        if not isinstance(selected, list) or any(
            not isinstance(value, str) for value in selected
        ):
            field = "names" if has_names else "paths"
            return json_error(f"{field} must be an array of strings", 400)

        context = await session_file_context(
            request,
            required_fields=("sessionId", "paneId", "path"),
        )
        if isinstance(context, web.Response):
            return context
        root_path, relative_path, pane_id = context

        async def build_archive() -> object | web.Response:
            # Compression is deliberately serialized: one bounded archive is
            # cheap, while several concurrent 256 MiB requests are not.
            async with app[FILE_ARCHIVE_SEMAPHORE_KEY]:
                if has_names:
                    archive_operation = (
                        lambda operation_root, operation_path: create_download_archive(
                            operation_root,
                            operation_path,
                            selected,
                            boundary=app[FILE_BROWSER_ROOT_KEY],
                        )
                    )
                else:
                    archive_operation = (
                        lambda operation_root, operation_path: create_download_archive(
                            operation_root,
                            operation_path,
                            paths=selected,
                            boundary=app[FILE_BROWSER_ROOT_KEY],
                        )
                    )
                return await execute_session_file_operation(
                    root_path,
                    relative_path,
                    pane_id,
                    archive_operation,
                )

        archive_task = asyncio.create_task(build_archive())
        try:
            result = await asyncio.shield(archive_task)
        except asyncio.CancelledError:
            # asyncio cannot stop a worker thread. If the browser leaves while
            # compression is running, let it finish under the semaphore and
            # remove the otherwise-unclaimed temporary archive.
            def discard_completed_archive(
                task: asyncio.Task[object | web.Response],
            ) -> None:
                if task.cancelled() or task.exception() is not None:
                    return
                abandoned = task.result()
                if isinstance(abandoned, FileBrowserArchive):
                    with contextlib.suppress(OSError):
                        abandoned.path.unlink(missing_ok=True)

            archive_task.add_done_callback(discard_completed_archive)
            raise

        if isinstance(result, web.Response):
            return result
        if not isinstance(result, FileBrowserArchive):
            raise TypeError("file archive operation returned an invalid result")

        response = web.StreamResponse(
            headers={
                "Cache-Control": "private, no-store",
                "Content-Disposition": _file_content_disposition(
                    result.name,
                    "attachment",
                    fallback="selection.zip",
                ),
                "Content-Length": str(result.size),
                "Content-Type": "application/zip",
                "X-Muxdeck-Archive-Name": quote(result.name, safe=""),
                "X-Muxdeck-Archive-Files": str(result.file_count),
                "X-Muxdeck-Archive-Directories": str(result.directory_count),
                "X-Muxdeck-Archive-Skipped": str(result.skipped_count),
                "X-Muxdeck-Archive-Uncompressed-Bytes": str(
                    result.uncompressed_size
                ),
            }
        )
        try:
            await response.prepare(request)
            with result.path.open("rb") as archive_file:
                while chunk := archive_file.read(FILE_ARCHIVE_STREAM_CHUNK_BYTES):
                    await response.write(chunk)
            await response.write_eof()
        except ConnectionError:
            # A closed download is not a server error, but its temp file still
            # needs the same cleanup as a completed transfer.
            pass
        finally:
            result.path.unlink(missing_ok=True)
        return response

    async def run_session_file_mutation(
        request: web.Request,
        operation: Callable[[str, str], object],
        *,
        path_required: bool,
        status: int = 200,
    ) -> web.Response:
        required_fields = (
            ("sessionId", "paneId", "path")
            if path_required
            else ("sessionId", "paneId")
        )
        context = await session_file_context(
            request,
            required_fields=required_fields,
        )
        if isinstance(context, web.Response):
            return context
        root_path, relative_path, pane_id = context
        result = await execute_session_file_operation(
            root_path,
            relative_path,
            pane_id,
            operation,
        )
        if isinstance(result, web.Response):
            return result
        return web.json_response(result, status=status)

    async def create_session_file_entry(request: web.Request) -> web.Response:
        payload = await session_file_mutation_body(
            request,
            frozenset({"name", "kind"}),
            ("name",),
        )
        if isinstance(payload, web.Response):
            return payload
        name = payload["name"]
        kind = payload.get("kind", "directory")
        if not isinstance(name, str):
            return json_error("name must be a string", 400)
        if not isinstance(kind, str) or kind not in ENTRY_KINDS:
            return json_error("kind must be directory or file", 400)
        return await run_session_file_mutation(
            request,
            lambda operation_root, operation_path: create_entry(
                operation_root,
                operation_path,
                name,
                kind,
                boundary=app[FILE_BROWSER_ROOT_KEY],
            ),
            path_required=False,
            status=201,
        )

    async def move_session_file_entry(request: web.Request) -> web.Response:
        payload = await session_file_mutation_body(
            request,
            frozenset({"destination"}),
            ("destination",),
        )
        if isinstance(payload, web.Response):
            return payload
        destination = payload["destination"]
        if not isinstance(destination, str):
            return json_error("destination must be a string", 400)
        return await run_session_file_mutation(
            request,
            lambda operation_root, operation_path: move_entry(
                operation_root,
                operation_path,
                destination,
                boundary=app[FILE_BROWSER_ROOT_KEY],
            ),
            path_required=True,
        )

    async def copy_session_file_entry(request: web.Request) -> web.Response:
        payload = await session_file_mutation_body(
            request,
            frozenset({"destination"}),
            ("destination",),
        )
        if isinstance(payload, web.Response):
            return payload
        destination = payload["destination"]
        if not isinstance(destination, str):
            return json_error("destination must be a string", 400)
        return await run_session_file_mutation(
            request,
            lambda operation_root, operation_path: copy_entry(
                operation_root,
                operation_path,
                destination,
                boundary=app[FILE_BROWSER_ROOT_KEY],
            ),
            path_required=True,
            status=201,
        )

    async def delete_session_file_entry(request: web.Request) -> web.Response:
        payload = await session_file_mutation_body(
            request,
            frozenset({"recursive"}),
            (),
        )
        if isinstance(payload, web.Response):
            return payload
        recursive = payload.get("recursive", False)
        if not isinstance(recursive, bool):
            return json_error("recursive must be a boolean", 400)
        return await run_session_file_mutation(
            request,
            lambda operation_root, operation_path: delete_entry(
                operation_root,
                operation_path,
                recursive=recursive,
                boundary=app[FILE_BROWSER_ROOT_KEY],
            ),
            path_required=True,
        )

    async def save_session_file_content(request: web.Request) -> web.Response:
        oversize_error = (
            f"file must be {MAX_TEXT_WRITE_BYTES // (1024 * 1024)} MiB or smaller to save"
        )
        if (
            request.content_length is not None
            and request.content_length > MAX_TEXT_WRITE_BODY_BYTES
        ):
            return json_error(oversize_error, 413)
        payload = await session_file_mutation_body(
            request,
            frozenset({"content", "expectedModified"}),
            ("content",),
            max_body_bytes=MAX_TEXT_WRITE_BODY_BYTES,
            oversize_error=oversize_error,
        )
        if isinstance(payload, web.Response):
            return payload
        content = payload["content"]
        expected_modified = payload.get("expectedModified")
        if not isinstance(content, str):
            return json_error("content must be a string", 400)
        if expected_modified is not None and (
            isinstance(expected_modified, bool)
            or not isinstance(expected_modified, (int, float))
        ):
            return json_error("expectedModified must be a number", 400)
        if isinstance(expected_modified, float) and not math.isfinite(
            expected_modified
        ):
            return json_error("expectedModified must be a number", 400)
        return await run_session_file_mutation(
            request,
            lambda operation_root, operation_path: write_text_file(
                operation_root,
                operation_path,
                content,
                expected_modified=expected_modified,
                boundary=app[FILE_BROWSER_ROOT_KEY],
            ),
            path_required=True,
        )

    async def set_session_end_when_finished(request: web.Request) -> web.Response:
        try:
            session_name = validate_tmux_session_name(request.match_info["session"])
            payload = await request.json()
            fields = {"sessionId", "sessionCreated", "serverStarted", "serverPid", "enabled"}
            if not isinstance(payload, dict) or set(payload) != fields:
                raise ValueError("session identity and enabled are required")
            if not isinstance(payload["sessionId"], str):
                raise TypeError("sessionId must be a string")
            validate_tmux_session_id(payload["sessionId"])
            for field in ("sessionCreated", "serverStarted", "serverPid"):
                if type(payload[field]) is not int or not 0 < payload[field] <= 9007199254740991:
                    raise ValueError(f"{field} must be a positive safe integer")
            if type(payload["enabled"]) is not bool:
                raise TypeError("enabled must be a boolean")
            async with app[SESSION_RENAME_LOCK_KEY]:
                target = await app[TMUX_KEY].get_session(session_name)
                if (target.id, target.created, target.server_started, target.server_pid) != (
                    payload["sessionId"], payload["sessionCreated"], payload["serverStarted"], payload["serverPid"],
                ):
                    raise TmuxSessionIdentityChangedError("session identity changed; refresh before scheduling its end")
                await app[SESSION_COMPLETION_KEY].set_enabled(target, payload["enabled"])
            history_capture_wake.set()
            return web.json_response({"endWhenFinished": payload["enabled"]})
        except (ValueError, TypeError, RecursionError) as error:
            return json_error(str(error), 400)
        except TmuxSessionNotFoundError as error:
            return json_error(str(error), 404)
        except TmuxSessionIdentityChangedError as error:
            return json_error(str(error), 409)
        except TmuxError as error:
            return json_error(str(error), 503)

    async def terminate_session(request: web.Request, *, pre_archive: bool = False) -> web.Response:
        session_name = request.match_info["session"]
        try:
            session_name = validate_tmux_session_name(session_name)
        except ValueError as error:
            return json_error(str(error), 400)

        try:
            payload = await request.json()
        except (ValueError, TypeError, RecursionError):
            return json_error("request body must be JSON", 400)
        if not isinstance(payload, dict):
            return json_error("request body must be an object", 400)
        if "sessionId" not in payload:
            return json_error("sessionId is required", 400)
        if "sessionCreated" not in payload:
            return json_error("sessionCreated is required", 400)
        if "serverStarted" not in payload:
            return json_error("serverStarted is required", 400)
        if "serverPid" not in payload:
            return json_error("serverPid is required", 400)
        unknown_fields = sorted(
            set(payload) - {"sessionId", "sessionCreated", "serverStarted", "serverPid"}
        )
        if unknown_fields:
            return json_error(f"unknown field: {unknown_fields[0]}", 400)

        session_id = payload["sessionId"]
        if not isinstance(session_id, str):
            return json_error("sessionId must be a string", 400)
        try:
            session_id = validate_tmux_session_id(session_id)
        except ValueError as error:
            return json_error(str(error), 400)

        session_created = payload["sessionCreated"]
        if (
            isinstance(session_created, bool)
            or not isinstance(session_created, int)
            or session_created <= 0
        ):
            return json_error("sessionCreated must be a positive integer", 400)

        server_started = payload["serverStarted"]
        if (
            isinstance(server_started, bool)
            or not isinstance(server_started, int)
            or server_started <= 0
        ):
            return json_error("serverStarted must be a positive integer", 400)

        server_pid = payload["serverPid"]
        if (
            isinstance(server_pid, bool)
            or not isinstance(server_pid, int)
            or server_pid <= 0
        ):
            return json_error("serverPid must be a positive integer", 400)

        async with app[SESSION_RENAME_LOCK_KEY]:
            try:
                current_sessions = await app[TMUX_KEY].list_sessions()
            except TmuxError as error:
                return json_error(str(error), 503)
            target = next(
                (
                    session
                    for session in current_sessions
                    if session.name == session_name
                ),
                None,
            )
            if target is None:
                target_was_renamed = any(
                    session.id == session_id
                    and session.created == session_created
                    and session.server_started == server_started
                    and session.server_pid == server_pid
                    for session in current_sessions
                )
                if target_was_renamed:
                    return json_error(
                        "tmux session identity changed; refresh before terminating it",
                        409,
                    )
                # Retrying a committed termination should preserve the successful
                # postcondition without risking a same-name replacement.
                try:
                    if pre_archive:
                        record = app[SESSION_REGISTRY_KEY].get_recovery_for_identity(
                            session_name, session_id, session_created, server_started, server_pid,
                        )
                        if not record.pre_archived:
                            return json_error("session is no longer live; refresh before pre-archiving it", 409)
                        return web.json_response({"recovery": record.to_dict()})
                    app[SESSION_REGISTRY_KEY].set_recovery_for_identity(
                        session_name,
                        session_id,
                        session_created,
                        server_started,
                        server_pid,
                        False,
                    )
                except RecoveryRecordNotFoundError:
                    return json_error("session is no longer live; refresh before pre-archiving it", 409)
                except SessionRegistryUnavailable as error:
                    return json_error(str(error), 503)
                return web.Response(status=204)
            if (
                target.id != session_id
                or target.created != session_created
                or target.server_started != server_started
                or target.server_pid != server_pid
            ):
                return json_error(
                    "tmux session identity changed; refresh before terminating it", 409
                )

            try:
                await terminate_observed_session(
                    target, preserve_recovery=pre_archive,
                    observed_sessions=current_sessions if pre_archive else None,
                )
                if pre_archive:
                    record = app[SESSION_REGISTRY_KEY].get_recovery_for_identity(
                        session_name, session_id, session_created, server_started, server_pid,
                    )
                    app[SESSION_STREAM_BROKER_KEY].notify_change()
                    return web.json_response({"recovery": record.to_dict()})
            except ValueError as error:
                return json_error(str(error), 400)
            except TmuxSessionIdentityChangedError as error:
                return json_error(str(error), 409)
            except (TmuxError, SessionRegistryUnavailable, WorkspaceStoreUnavailable) as error:
                return json_error(str(error), 503)
        return web.Response(status=204)

    async def pre_archive_session(request: web.Request) -> web.Response:
        return await terminate_session(request, pre_archive=True)

    async def rename_session(request: web.Request) -> web.Response:
        try:
            payload = await request.json()
        except (ValueError, TypeError, RecursionError):
            return json_error("request body must be JSON", 400)
        if not isinstance(payload, dict):
            return json_error("request body must be an object", 400)

        missing_fields = sorted({"session", "name"} - set(payload))
        if missing_fields:
            return json_error(f"{missing_fields[0]} is required", 400)
        unknown_fields = sorted(set(payload) - {"session", "name"})
        if unknown_fields:
            return json_error(f"unknown field: {unknown_fields[0]}", 400)

        current_name = payload["session"]
        new_name = payload["name"]
        if not isinstance(current_name, str):
            return json_error("session must be a string", 400)
        if not isinstance(new_name, str):
            return json_error("name must be a string", 400)
        try:
            current_name = validate_tmux_session_name(current_name)
            new_name = validate_tmux_new_session_name(new_name)
        except ValueError as error:
            return json_error(str(error), 400)
        if current_name == new_name:
            return json_error(
                "new session name must differ from current session name", 400
            )

        async with app[SESSION_RENAME_LOCK_KEY]:
            try:
                sessions_before_rename = await app[TMUX_KEY].list_sessions()
            except TmuxError as error:
                return json_error(str(error), 503)
            source_session = next(
                (
                    session
                    for session in sessions_before_rename
                    if session.name == current_name
                ),
                None,
            )
            if source_session is None:
                return json_error(f"tmux session not found: {current_name}", 404)
            if any(session.name == new_name for session in sessions_before_rename):
                return json_error(f"tmux session already exists: {new_name}", 409)

            warnings: list[str] = []
            try:
                renamed_session = await app[TMUX_KEY].rename_session(
                    current_name,
                    new_name,
                    session_id=source_session.id,
                )
            except TmuxRenameUnverifiedError as error:
                renamed_session = error.requested_name
                LOGGER.warning(
                    "Tmux renamed session %s to %s, but verification failed: %s",
                    current_name,
                    renamed_session,
                    error.verification_error,
                )
                warnings.append(
                    "tmux rename succeeded but its final session name could not be verified"
                )
            except ValueError as error:
                return json_error(str(error), 400)
            except TmuxError as error:
                message = str(error)
                lowered_message = message.lower()
                if "duplicate session" in lowered_message:
                    return json_error(message, 409)
                if any(
                    marker in lowered_message
                    for marker in (
                        "can't find session",
                        "no such session",
                        "session not found",
                    )
                ):
                    return json_error(message, 404)
                return json_error(message, 503)

            if renamed_session != new_name:
                LOGGER.warning(
                    "Tmux renamed session %s to unexpected native name %s (requested %s)",
                    current_name,
                    renamed_session,
                    new_name,
                )
                warnings.append("tmux returned a different session name than requested")
            try:
                app[TITLES_KEY].rename_session(
                    current_name, renamed_session, identity=source_session.identity,
                )
            except Exception:
                # The tmux rename is already committed, so storage errors cannot undo it.
                LOGGER.exception(
                    "Unable to migrate metadata after renaming tmux session %s to %s",
                    current_name,
                    renamed_session,
                )
                warnings.append("unable to migrate session metadata")
            try:
                app[MESSAGES_KEY].rename_session(current_name, renamed_session)
            except Exception:
                LOGGER.exception(
                    "Unable to migrate memo entries after renaming tmux session %s to %s",
                    current_name,
                    renamed_session,
                )
                warnings.append("unable to migrate memo entries")
            try:
                app[WORKSPACES_KEY].rename_session(current_name, renamed_session)
            except Exception:
                LOGGER.exception(
                    "Unable to migrate workspace, session-link, and note state after "
                    "renaming "
                    "tmux session "
                    "%s to %s",
                    current_name,
                    renamed_session,
                )
                warnings.append(
                    "unable to migrate workspace, session-link, and note state"
                )
            try:
                app[CALLBACK_MESSAGES_KEY].rename_session(current_name, renamed_session)
            except CallbackMessageStoreUnavailable:
                LOGGER.exception("Unable to migrate callback groups and holds after session rename")
                warnings.append("unable to migrate callback groups and holds")
            try:
                app[SESSION_REGISTRY_KEY].rename_identity(
                    source_session.id,
                    source_session.created,
                    source_session.server_started,
                    source_session.server_pid,
                    renamed_session,
                )
            except SessionRegistryUnavailable:
                LOGGER.exception(
                    "Unable to migrate recovery metadata after renaming tmux session "
                    "%s to %s",
                    current_name,
                    renamed_session,
                )
                warnings.append("unable to migrate session recovery metadata")

            response: dict[str, Any] = {
                "previousSession": current_name,
                "session": renamed_session,
            }
            if warnings:
                response["warnings"] = warnings
            app[SESSION_STREAM_BROKER_KEY].notify_change()
            return web.json_response(response)

    async def sessions_stream(request: web.Request) -> web.StreamResponse:
        queue = await app[SESSION_STREAM_BROKER_KEY].subscribe()
        response = web.StreamResponse(
            headers={
                "Cache-Control": "no-cache, no-transform",
                "Connection": "keep-alive",
                "Content-Type": "text/event-stream; charset=utf-8",
                "X-Accel-Buffering": "no",
            }
        )
        loop = asyncio.get_running_loop()

        try:
            await response.prepare(request)
            next_heartbeat = loop.time() + SESSION_STREAM_HEARTBEAT_SECONDS
            while True:
                transport = request.transport
                if transport is None or transport.is_closing():
                    break
                if not await request_auth_still_valid(request):
                    with contextlib.suppress(ConnectionError, RuntimeError):
                        await response.write(
                            b'event: auth\ndata: {"authenticated":false}\n\n'
                        )
                    break

                try:
                    timeout = min(
                        SESSION_STREAM_SAMPLE_SECONDS,
                        max(0.0, next_heartbeat - loop.time()),
                    )
                    serialized = await asyncio.wait_for(
                        queue.get(), timeout=max(0.001, timeout)
                    )
                except TimeoutError:
                    serialized = ""

                if serialized is None:
                    break
                if serialized:
                    await response.write(
                        f"event: sessions\ndata: {serialized}\n\n".encode()
                    )

                now = loop.time()
                if now >= next_heartbeat:
                    await response.write(b": heartbeat\n\n")
                    next_heartbeat = now + SESSION_STREAM_HEARTBEAT_SECONDS
        except asyncio.CancelledError:
            raise
        except (ConnectionError, BlockingWorkUnavailable):
            LOGGER.debug("Session stream client disconnected")
        finally:
            await app[SESSION_STREAM_BROKER_KEY].unsubscribe(queue)
            with contextlib.suppress(ConnectionError, RuntimeError):
                await response.write_eof()
        return response

    async def callback_sessions_stream(request: web.Request) -> web.StreamResponse:
        broker = app[CALLBACK_STREAM_BROKER_KEY]
        try:
            # Prime lazily as well as during app construction. This covers a
            # store that was unavailable briefly while the application started.
            broker.publish(callback_snapshot())
        except (WorkspaceStoreUnavailable, CallbackMessageStoreUnavailable) as error:
            return json_error(str(error), 503)

        queue = await broker.subscribe()
        response = web.StreamResponse(
            headers={
                "Cache-Control": "no-cache, no-transform",
                "Connection": "keep-alive",
                "Content-Type": "text/event-stream; charset=utf-8",
                "X-Accel-Buffering": "no",
            }
        )
        loop = asyncio.get_running_loop()

        try:
            await response.prepare(request)
            next_heartbeat = loop.time() + CALLBACK_STREAM_HEARTBEAT_SECONDS
            while True:
                transport = request.transport
                if transport is None or transport.is_closing():
                    break
                if not await request_auth_still_valid(request):
                    with contextlib.suppress(ConnectionError, RuntimeError):
                        await response.write(
                            b'event: auth\ndata: {"authenticated":false}\n\n'
                        )
                    break

                try:
                    timeout = max(0.001, next_heartbeat - loop.time())
                    serialized = await asyncio.wait_for(queue.get(), timeout=timeout)
                except TimeoutError:
                    serialized = ""

                if serialized is None:
                    break
                if serialized:
                    await response.write(
                        f"event: callbacks\ndata: {serialized}\n\n".encode()
                    )

                now = loop.time()
                if now >= next_heartbeat:
                    await response.write(b": heartbeat\n\n")
                    next_heartbeat = now + CALLBACK_STREAM_HEARTBEAT_SECONDS
        except asyncio.CancelledError:
            raise
        except (ConnectionError, BlockingWorkUnavailable):
            LOGGER.debug("Callback stream client disconnected")
        finally:
            await broker.unsubscribe(queue)
            with contextlib.suppress(ConnectionError, RuntimeError):
                await response.write_eof()
        return response

    def save_title_to_history(target: Session, title: str | None) -> None:
        registry = app[SESSION_REGISTRY_KEY]
        try:
            registry.observe_history(target)
            registry.record_history_titles([(target, title)])
        except SessionRegistryUnavailable:
            LOGGER.exception("Unable to record the title in session history for %s", target.name)

    async def update_session_title(request: web.Request) -> web.Response:
        try:
            payload = await request.json()
        except (json.JSONDecodeError, TypeError):
            return json_error("request body must be JSON", 400)
        if not isinstance(payload, dict):
            return json_error("request body must be an object", 400)

        session_name = payload.get("session")
        title = payload.get("title")
        if not isinstance(session_name, str) or not session_name:
            return json_error("session is required", 400)
        if not isinstance(title, str):
            return json_error("title must be a string", 400)
        try:
            session_name = validate_session_name(session_name)
            normalize_title(title)
        except ValueError as error:
            return json_error(str(error), 400)

        try:
            async with app[SESSION_RENAME_LOCK_KEY]:
                target = await app[TMUX_KEY].get_session(session_name)
                saved_title = app[TITLES_KEY].set_title(session_name, title, identity=target.identity)
                save_title_to_history(target, saved_title)
        except TmuxError as error:
            return json_error(str(error), 404)
        except ValueError as error:
            return json_error(str(error), 400)
        except OSError:
            LOGGER.exception("Unable to save title for tmux session %s", session_name)
            return json_error("unable to save session title", 500)
        return web.json_response({"session": session_name, "customTitle": saved_title})

    async def update_session_star(request: web.Request) -> web.Response:
        try:
            payload = await request.json()
        except (json.JSONDecodeError, TypeError):
            return json_error("request body must be JSON", 400)
        if not isinstance(payload, dict):
            return json_error("request body must be an object", 400)

        session_name = payload.get("session")
        starred = payload.get("starred")
        if not isinstance(session_name, str) or not session_name:
            return json_error("session is required", 400)
        if not isinstance(starred, bool):
            return json_error("starred must be a boolean", 400)
        try:
            session_name = validate_session_name(session_name)
        except ValueError as error:
            return json_error(str(error), 400)

        try:
            async with app[SESSION_RENAME_LOCK_KEY]:
                await app[TMUX_KEY].get_session(session_name)
                saved_starred = app[TITLES_KEY].set_starred(session_name, starred)
                saved_ignored = app[TITLES_KEY].is_ignored(session_name)
        except TmuxError as error:
            return json_error(str(error), 404)
        except OSError:
            LOGGER.exception("Unable to save star for tmux session %s", session_name)
            return json_error("unable to save session star", 500)
        return web.json_response(
            {
                "session": session_name,
                "starred": saved_starred,
                "ignored": saved_ignored,
            }
        )

    async def update_session_ignored(request: web.Request) -> web.Response:
        try:
            payload = await request.json()
        except (json.JSONDecodeError, TypeError):
            return json_error("request body must be JSON", 400)
        if not isinstance(payload, dict):
            return json_error("request body must be an object", 400)

        session_name = payload.get("session")
        ignored = payload.get("ignored")
        if not isinstance(session_name, str) or not session_name:
            return json_error("session is required", 400)
        if not isinstance(ignored, bool):
            return json_error("ignored must be a boolean", 400)
        try:
            session_name = validate_session_name(session_name)
        except ValueError as error:
            return json_error(str(error), 400)

        try:
            async with app[SESSION_RENAME_LOCK_KEY]:
                await app[TMUX_KEY].get_session(session_name)
                saved_ignored = app[TITLES_KEY].set_ignored(session_name, ignored)
                saved_starred = app[TITLES_KEY].is_starred(session_name)
        except TmuxError as error:
            return json_error(str(error), 404)
        except OSError:
            LOGGER.exception(
                "Unable to save ignored status for tmux session %s", session_name
            )
            return json_error("unable to save session ignored status", 500)
        return web.json_response(
            {
                "session": session_name,
                "starred": saved_starred,
                "ignored": saved_ignored,
            }
        )

    async def update_session_workspace_pin(request: web.Request) -> web.Response:
        try:
            payload = await request.json()
        except (ValueError, TypeError, RecursionError):
            return json_error("request body must be JSON", 400)
        if not isinstance(payload, dict):
            return json_error("request body must be an object", 400)

        missing_fields = sorted({"session", "pinned"} - set(payload))
        if missing_fields:
            return json_error(f"{missing_fields[0]} is required", 400)
        unknown_fields = sorted(set(payload) - {"session", "pinned"})
        if unknown_fields:
            return json_error(f"unknown field: {unknown_fields[0]}", 400)

        session_name = payload["session"]
        pinned = payload["pinned"]
        if not isinstance(session_name, str):
            return json_error("session must be a string", 400)
        if not isinstance(pinned, bool):
            return json_error("pinned must be a boolean", 400)
        try:
            session_name = validate_session_name(session_name)
        except ValueError as error:
            return json_error(str(error), 400)

        try:
            async with app[SESSION_RENAME_LOCK_KEY]:
                await app[TMUX_KEY].get_session(session_name)
                result = app[WORKSPACES_KEY].set_session_workspace_pinned(
                    session_name,
                    pinned,
                )
        except TmuxSessionNotFoundError as error:
            return json_error(str(error), 404)
        except TmuxError as error:
            return json_error(str(error), 503)
        except WorkspacePinCapacityError as error:
            return json_error(str(error), 409)
        except WorkspaceStoreUnavailable as error:
            return json_error(str(error), 503)
        except OSError:
            LOGGER.exception(
                "Unable to save global workspace pin for tmux session %s",
                session_name,
            )
            return json_error("unable to save session workspace pin", 500)
        return web.json_response(result)

    async def transfer_session_workspace(request: web.Request) -> web.Response:
        try:
            payload = await request.json()
        except (ValueError, TypeError, RecursionError):
            return json_error("request body must be JSON", 400)
        if not isinstance(payload, dict):
            return json_error("request body must be an object", 400)

        required = {
            "session",
            "destinationWorkspaceId",
            "operation",
            "sessionRevision",
        }
        missing = sorted(required - set(payload))
        if missing:
            return json_error(f"{missing[0]} is required", 400)
        allowed = required | {"sourceWorkspaceId", "sourceParents", "destinationParent"}
        unknown = sorted(str(field) for field in set(payload) - allowed)
        if unknown:
            return json_error(f"unknown field: {unknown[0]}", 400)

        session_name = payload["session"]
        if not isinstance(session_name, str):
            return json_error("session must be a string", 400)
        source_workspace_id = payload.get("sourceWorkspaceId")
        if source_workspace_id is not None and not isinstance(source_workspace_id, str):
            return json_error("sourceWorkspaceId must be a string or null", 400)
        destination_workspace_id = payload["destinationWorkspaceId"]
        if not isinstance(destination_workspace_id, str):
            return json_error("destinationWorkspaceId must be a string", 400)
        operation = payload["operation"]
        if not isinstance(operation, str):
            return json_error("operation must be a string", 400)
        try:
            session_name = validate_session_name(session_name)
            async with app[SESSION_RENAME_LOCK_KEY]:
                await app[TMUX_KEY].get_session(session_name)
                result = app[WORKSPACES_KEY].transfer_session(
                    session_name,
                    source_workspace_id=source_workspace_id,
                    source_parents=payload.get("sourceParents", {}),
                    **({"destination_parent": payload["destinationParent"]} if "destinationParent" in payload else {}),
                    destination_workspace_id=destination_workspace_id,
                    operation=operation,
                    session_revision=payload["sessionRevision"],
                )
        except TmuxSessionNotFoundError as error:
            return json_error(str(error), 404)
        except TmuxError as error:
            return json_error(str(error), 503)
        except WorkspaceNotFoundError as error:
            return json_error(str(error), 404)
        except (
            WorkspaceSessionRevisionConflict,
            WorkspaceTransferConflictError,
        ) as error:
            return json_error(str(error), 409)
        except WorkspaceStoreUnavailable as error:
            return json_error(str(error), 503)
        except (TypeError, ValueError) as error:
            return json_error(str(error), 400)
        except OSError:
            LOGGER.exception(
                "Unable to %s tmux session %s to workspace %s",
                operation,
                session_name,
                destination_workspace_id,
            )
            return json_error("unable to transfer session between workspaces", 500)
        return web.json_response(result)

    async def transfer_sessions_workspace(request: web.Request) -> web.Response:
        try:
            payload = await request.json()
        except (ValueError, TypeError, RecursionError):
            return json_error("request body must be JSON", 400)
        if not isinstance(payload, dict):
            return json_error("request body must be an object", 400)

        required = {
            "sessions",
            "destinationWorkspaceId",
            "operation",
            "sessionRevision",
        }
        missing = sorted(required - set(payload))
        if missing:
            return json_error(f"{missing[0]} is required", 400)
        allowed = required | {"sourceWorkspaceId", "sourceParents", "destinationParent"}
        unknown = sorted(str(field) for field in set(payload) - allowed)
        if unknown:
            return json_error(f"unknown field: {unknown[0]}", 400)

        sessions = payload["sessions"]
        if not isinstance(sessions, list):
            return json_error("sessions must be an array", 400)
        source_workspace_id = payload.get("sourceWorkspaceId")
        if source_workspace_id is not None and not isinstance(source_workspace_id, str):
            return json_error("sourceWorkspaceId must be a string or null", 400)
        destination_workspace_id = payload["destinationWorkspaceId"]
        if not isinstance(destination_workspace_id, str):
            return json_error("destinationWorkspaceId must be a string", 400)
        operation = payload["operation"]
        if not isinstance(operation, str):
            return json_error("operation must be a string", 400)

        try:
            async with app[SESSION_RENAME_LOCK_KEY]:
                result = app[WORKSPACES_KEY].transfer_sessions(
                    sessions,
                    source_workspace_id=source_workspace_id,
                    source_parents=payload.get("sourceParents", {}),
                    **({"destination_parent": payload["destinationParent"]} if "destinationParent" in payload else {}),
                    destination_workspace_id=destination_workspace_id,
                    operation=operation,
                    session_revision=payload["sessionRevision"],
                )
        except WorkspaceNotFoundError as error:
            return json_error(str(error), 404)
        except (
            WorkspaceSessionRevisionConflict,
            WorkspaceTransferConflictError,
        ) as error:
            return json_error(str(error), 409)
        except WorkspaceStoreUnavailable as error:
            return json_error(str(error), 503)
        except (TypeError, ValueError) as error:
            return json_error(str(error), 400)
        except OSError:
            LOGGER.exception(
                "Unable to %s %d sessions to workspace %s",
                operation,
                len(sessions),
                destination_workspace_id,
            )
            return json_error("unable to transfer sessions between workspaces", 500)
        return web.json_response(result)

    async def update_session_tags(request: web.Request) -> web.Response:
        try:
            payload = await request.json()
        except (ValueError, TypeError, RecursionError):
            return json_error("request body must be JSON", 400)
        if not isinstance(payload, dict):
            return json_error("request body must be an object", 400)

        missing_fields = sorted({"session", "tags"} - set(payload))
        if missing_fields:
            return json_error(f"{missing_fields[0]} is required", 400)
        unknown_fields = sorted(set(payload) - {"session", "tags"})
        if unknown_fields:
            return json_error(f"unknown field: {unknown_fields[0]}", 400)

        session_name = payload["session"]
        if not isinstance(session_name, str):
            return json_error("session must be a string", 400)
        try:
            session_name = validate_session_name(session_name)
            tags = normalize_tags(payload["tags"])
        except (TypeError, ValueError) as error:
            return json_error(str(error), 400)

        try:
            async with app[SESSION_RENAME_LOCK_KEY]:
                await app[TMUX_KEY].get_session(session_name)
                saved_tags = app[TITLES_KEY].set_tags(session_name, tags)
        except TmuxSessionNotFoundError as error:
            return json_error(str(error), 404)
        except TmuxError as error:
            return json_error(str(error), 503)
        except OSError:
            LOGGER.exception("Unable to save tags for tmux session %s", session_name)
            return json_error("unable to save session tags", 500)
        return web.json_response({"session": session_name, "tags": saved_tags})

    async def update_session_details(request: web.Request) -> web.Response:
        try:
            payload = await request.json()
        except (ValueError, TypeError, RecursionError):
            return json_error("request body must be JSON", 400)
        if not isinstance(payload, dict):
            return json_error("request body must be an object", 400)

        missing_fields = sorted({"session", "title", "tags"} - set(payload))
        if missing_fields:
            return json_error(f"{missing_fields[0]} is required", 400)
        unknown_fields = sorted(set(payload) - {"session", "title", "tags"})
        if unknown_fields:
            return json_error(f"unknown field: {unknown_fields[0]}", 400)

        session_name = payload["session"]
        title = payload["title"]
        if not isinstance(session_name, str):
            return json_error("session must be a string", 400)
        if not isinstance(title, str):
            return json_error("title must be a string", 400)
        try:
            session_name = validate_session_name(session_name)
            normalize_title(title)
            tags = normalize_tags(payload["tags"])
        except (TypeError, ValueError) as error:
            return json_error(str(error), 400)

        try:
            async with app[SESSION_RENAME_LOCK_KEY]:
                target = await app[TMUX_KEY].get_session(session_name)
                saved_title, saved_tags = app[TITLES_KEY].set_details(
                    session_name, title, tags, identity=target.identity,
                )
                save_title_to_history(target, saved_title)
        except TmuxSessionNotFoundError as error:
            return json_error(str(error), 404)
        except TmuxError as error:
            return json_error(str(error), 503)
        except OSError:
            LOGGER.exception("Unable to save details for tmux session %s", session_name)
            return json_error("unable to save session details", 500)
        return web.json_response(
            {
                "session": session_name,
                "customTitle": saved_title,
                "tags": saved_tags,
            }
        )

    async def list_session_messages(request: web.Request) -> web.Response:
        session_name = request.match_info["session"]
        try:
            messages = app[MESSAGES_KEY].list_messages(session_name)
        except ValueError as error:
            return json_error(str(error), 400)
        return web.json_response({"session": session_name, "messages": messages})

    async def add_session_message(request: web.Request) -> web.Response:
        session_name = request.match_info["session"]
        try:
            payload = await request.json()
        except (json.JSONDecodeError, TypeError):
            return json_error("request body must be JSON", 400)
        if not isinstance(payload, dict):
            return json_error("request body must be an object", 400)

        text = payload.get("text")
        if not isinstance(text, str):
            return json_error("text must be a string", 400)
        state = payload.get("state", "queued")
        if not isinstance(state, str):
            return json_error("state must be a string", 400)
        try:
            session_name = validate_session_name(session_name)
            text = validate_message_text(text)
            state = validate_message_state(state)
        except ValueError as error:
            return json_error(str(error), 400)
        try:
            async with app[SESSION_RENAME_LOCK_KEY]:
                await app[TMUX_KEY].get_session(session_name)
                message = app[MESSAGES_KEY].add_message(session_name, text, state=state)
        except TmuxError as error:
            return json_error(str(error), 404)
        except ValueError as error:
            return json_error(str(error), 400)
        except OSError:
            LOGGER.exception(
                "Unable to add memo entry for tmux session %s", session_name
            )
            return json_error("unable to save memo", 500)
        return web.json_response(
            {"session": session_name, "message": message}, status=201
        )

    async def update_session_message(request: web.Request) -> web.Response:
        session_name = request.match_info["session"]
        message_id = request.match_info["message_id"]
        try:
            payload = await request.json()
        except (json.JSONDecodeError, TypeError):
            return json_error("request body must be JSON", 400)
        if not isinstance(payload, dict):
            return json_error("request body must be an object", 400)

        has_text = "text" in payload
        has_position = "position" in payload
        has_state = "state" in payload
        if not has_text and not has_position and not has_state:
            return json_error("text, position, or state is required", 400)
        text: str | None = None
        if has_text:
            candidate_text = payload.get("text")
            if not isinstance(candidate_text, str):
                return json_error("text must be a string", 400)
            text = candidate_text
        position = payload.get("position")
        if has_position and (
            isinstance(position, bool) or not isinstance(position, int)
        ):
            return json_error("position must be an integer", 400)
        state: str | None = None
        if has_state:
            candidate_state = payload.get("state")
            if not isinstance(candidate_state, str):
                return json_error("state must be a string", 400)
            state = candidate_state

        try:
            session_name = validate_session_name(session_name)
            if text is not None:
                text = validate_message_text(text)
            if state is not None:
                state = validate_message_state(state)
        except ValueError as error:
            return json_error(str(error), 400)
        try:
            async with app[SESSION_RENAME_LOCK_KEY]:
                await app[TMUX_KEY].get_session(session_name)
                message = app[MESSAGES_KEY].update_message(
                    session_name,
                    message_id,
                    text=text,
                    position=position if has_position else None,
                    state=state,
                )
        except TmuxError as error:
            return json_error(str(error), 404)
        except MessageNotFoundError as error:
            return json_error(str(error), 404)
        except ValueError as error:
            return json_error(str(error), 400)
        except OSError:
            LOGGER.exception(
                "Unable to update memo entry for tmux session %s", session_name
            )
            return json_error("unable to save memo", 500)
        return web.json_response({"session": session_name, "message": message})

    async def delete_session_message(request: web.Request) -> web.Response:
        session_name = request.match_info["session"]
        message_id = request.match_info["message_id"]
        try:
            session_name = validate_session_name(session_name)
        except ValueError as error:
            return json_error(str(error), 400)
        try:
            async with app[SESSION_RENAME_LOCK_KEY]:
                await app[TMUX_KEY].get_session(session_name)
                app[MESSAGES_KEY].delete_message(session_name, message_id)
        except TmuxError as error:
            return json_error(str(error), 404)
        except MessageNotFoundError as error:
            return json_error(str(error), 404)
        except ValueError as error:
            return json_error(str(error), 400)
        except OSError:
            LOGGER.exception(
                "Unable to delete memo entry for tmux session %s", session_name
            )
            return json_error("unable to save memo", 500)
        return web.Response(status=204)

    async def list_snippets(_: web.Request) -> web.Response:
        try:
            snapshot = app[SNIPPETS_KEY].get_snapshot()
        except SnippetStoreUnavailable as error:
            return json_error(str(error), 503)
        return web.json_response(snapshot)

    async def replace_snippets(request: web.Request) -> web.Response:
        # ValueError includes malformed JSON and text decoding failures.
        try:
            payload = await request.json()
        except (ValueError, TypeError, RecursionError):
            return json_error("request body must be JSON", 400)
        if not isinstance(payload, dict):
            return json_error("request body must be an object", 400)

        missing = sorted({"revision", "tree"} - set(payload))
        if missing:
            return json_error(f"{missing[0]} is required", 400)
        unknown = sorted(str(field) for field in set(payload) - {"revision", "tree"})
        if unknown:
            return json_error(f"unknown field: {unknown[0]}", 400)

        revision = payload["revision"]
        if isinstance(revision, bool) or not isinstance(revision, int):
            return json_error("revision must be an integer", 400)
        try:
            snapshot = app[SNIPPETS_KEY].replace_tree(
                payload["tree"], expected_revision=revision
            )
        except SnippetRevisionConflict as error:
            return web.json_response(
                {"error": str(error), "revision": error.current_revision},
                status=409,
            )
        except SnippetStoreUnavailable as error:
            return json_error(str(error), 503)
        except ValueError as error:
            return json_error(str(error), 400)
        except OSError:
            LOGGER.exception("Unable to save snippet tree")
            return json_error("unable to save snippets", 500)
        return web.json_response(snapshot)

    async def list_shortcuts(_: web.Request) -> web.Response:
        try:
            snapshot = app[SHORTCUTS_KEY].get_snapshot()
        except ShortcutStoreUnavailable as error:
            return json_error(str(error), 503)
        return web.json_response(snapshot)

    async def replace_shortcuts(request: web.Request) -> web.Response:
        try:
            payload = await request.json()
        except (ValueError, TypeError, RecursionError):
            return json_error("request body must be JSON", 400)
        if not isinstance(payload, dict):
            return json_error("request body must be an object", 400)

        missing = sorted({"revision", "bindings"} - set(payload))
        if missing:
            return json_error(f"{missing[0]} is required", 400)
        unknown = sorted(
            str(field) for field in set(payload) - {"revision", "bindings"}
        )
        if unknown:
            return json_error(f"unknown field: {unknown[0]}", 400)

        revision = payload["revision"]
        if isinstance(revision, bool) or not isinstance(revision, int):
            return json_error("revision must be an integer", 400)
        try:
            snapshot = app[SHORTCUTS_KEY].replace_bindings(
                payload["bindings"], expected_revision=revision
            )
        except ShortcutRevisionConflict as error:
            return web.json_response(
                {"error": str(error), "revision": error.current_revision},
                status=409,
            )
        except ShortcutStoreUnavailable as error:
            return json_error(str(error), 503)
        except ValueError as error:
            return json_error(str(error), 400)
        except OSError:
            LOGGER.exception("Unable to save shortcut settings")
            return json_error("unable to save shortcuts", 500)
        return web.json_response(snapshot)

    async def list_workspaces(_: web.Request) -> web.Response:
        try:
            workspaces = app[WORKSPACES_KEY].list_workspaces()
        except WorkspaceStoreUnavailable as error:
            return json_error(str(error), 503)
        return web.json_response({"workspaces": workspaces})

    async def list_common_workspace_quick_links(_: web.Request) -> web.Response:
        try:
            links = app[WORKSPACES_KEY].list_common_quick_links()
        except WorkspaceStoreUnavailable as error:
            return json_error(str(error), 503)
        return web.json_response({"links": links})

    async def replace_common_workspace_quick_links(
        request: web.Request,
    ) -> web.Response:
        try:
            payload = await request.json()
        except (ValueError, TypeError, RecursionError):
            return json_error("request body must be JSON", 400)
        if not isinstance(payload, dict):
            return json_error("request body must be an object", 400)
        if "links" not in payload:
            return json_error("links is required", 400)
        unknown = sorted(str(field) for field in set(payload) - {"links"})
        if unknown:
            return json_error(f"unknown field: {unknown[0]}", 400)

        try:
            links = app[WORKSPACES_KEY].replace_common_quick_links(payload["links"])
        except WorkspaceStoreUnavailable as error:
            return json_error(str(error), 503)
        except (TypeError, ValueError) as error:
            return json_error(str(error), 400)
        except OSError:
            LOGGER.exception("Unable to save common workspace quick links")
            return json_error("unable to save workspace quick links", 500)
        return web.json_response({"links": links})




    async def get_session_quick_links(request: web.Request) -> web.Response:
        session_name = request.match_info["session"]
        try:
            session_name = validate_session_name(session_name)
        except ValueError as error:
            return json_error(str(error), 400)

        try:
            async with app[SESSION_RENAME_LOCK_KEY]:
                await app[TMUX_KEY].get_session(session_name)
                links = app[WORKSPACES_KEY].get_session_quick_links(session_name)
        except TmuxSessionNotFoundError as error:
            return json_error(str(error), 404)
        except TmuxError as error:
            return json_error(str(error), 503)
        except WorkspaceStoreUnavailable as error:
            return json_error(str(error), 503)
        return web.json_response({"links": links})

    async def replace_session_quick_links(request: web.Request) -> web.Response:
        session_name = request.match_info["session"]
        try:
            payload = await request.json()
        except (ValueError, TypeError, RecursionError):
            return json_error("request body must be JSON", 400)
        if not isinstance(payload, dict):
            return json_error("request body must be an object", 400)
        if "links" not in payload:
            return json_error("links is required", 400)
        unknown = sorted(str(field) for field in set(payload) - {"links"})
        if unknown:
            return json_error(f"unknown field: {unknown[0]}", 400)
        try:
            session_name = validate_session_name(session_name)
            validate_workspace_quick_links(payload["links"], "links")
        except (TypeError, ValueError) as error:
            return json_error(str(error), 400)

        try:
            async with app[SESSION_RENAME_LOCK_KEY]:
                await app[TMUX_KEY].get_session(session_name)
                links = app[WORKSPACES_KEY].replace_session_quick_links(
                    session_name,
                    payload["links"],
                )
        except TmuxSessionNotFoundError as error:
            return json_error(str(error), 404)
        except TmuxError as error:
            return json_error(str(error), 503)
        except WorkspaceStoreUnavailable as error:
            return json_error(str(error), 503)
        except (TypeError, ValueError) as error:
            return json_error(str(error), 400)
        except OSError:
            LOGGER.exception(
                "Unable to save quick links for tmux session %s",
                session_name,
            )
            return json_error("unable to save session quick links", 500)
        return web.json_response({"links": links})





    async def workspace_resource_payload(
        request: web.Request,
        *,
        required: set[str],
        optional: set[str] | None = None,
    ) -> tuple[dict[str, Any] | None, web.Response | None]:
        try:
            payload = await request.json()
        except (ValueError, TypeError, RecursionError):
            return None, json_error("request body must be JSON", 400)
        if not isinstance(payload, dict):
            return None, json_error("request body must be an object", 400)
        missing = sorted(required - set(payload))
        if missing:
            return None, json_error(f"{missing[0]} is required", 400)
        unknown = sorted(
            str(item) for item in set(payload) - required - (optional or set())
        )
        if unknown:
            return None, json_error(f"unknown field: {unknown[0]}", 400)
        return payload, None

    def workspace_resource_error(
        error: Exception,
        *,
        action: str,
    ) -> web.Response:
        if isinstance(error, (WorkspaceStoreUnavailable, CallbackMessageStoreUnavailable)):
            return json_error(str(error), 503)
        if isinstance(
            error,
            (WorkspaceNotFoundError, WorkspaceResourceNotFoundError),
        ):
            return json_error(str(error), 404)
        if isinstance(
            error,
            (WorkspaceSessionRevisionConflict, WorkspaceUpdateConflict, WorkspaceResourceConflictError),
        ):
            return json_error(str(error), 409)
        if isinstance(error, WorkspaceOrderMismatchError):
            return web.json_response({
                "error": str(error), "code": "E-ORDER-MISMATCH",
                "missing": error.missing, "extra": error.extra, "duplicate": error.duplicate,
            }, status=400)
        if isinstance(error, (TypeError, ValueError)):
            return json_error(str(error), 400)
        if isinstance(error, OSError):
            LOGGER.exception("Unable to %s", action)
            return json_error(f"unable to {action}", 500)
        raise error

    async def list_workspace_sessions(request: web.Request) -> web.Response:
        try:
            workspace = app[WORKSPACES_KEY].get_workspace(
                request.match_info["workspace_id"]
            )
        except (
            WorkspaceStoreUnavailable,
            WorkspaceNotFoundError,
            TypeError,
            ValueError,
        ) as error:
            return workspace_resource_error(error, action="list workspace sessions")
        return web.json_response(
            {
                "sessions": workspace["tabs"],
                "activeSession": workspace["activeSession"],
                "sessionRevision": workspace["sessionRevision"],
            }
        )

    async def add_workspace_sessions(request: web.Request) -> web.Response:
        payload, error_response = await workspace_resource_payload(
            request,
            required={"sessions", "sessionRevision"},
            optional={"position", "relativeTo", "activeSession"},
        )
        if error_response is not None:
            return error_response
        assert payload is not None
        try:
            kwargs: dict[str, Any] = {}
            if "activeSession" in payload:
                kwargs["active_session"] = payload["activeSession"]
            result = app[WORKSPACES_KEY].add_workspace_sessions(
                request.match_info["workspace_id"],
                sessions=payload["sessions"],
                session_revision=payload["sessionRevision"],
                position=payload.get("position", "end"),
                relative_to=payload.get("relativeTo"),
                **kwargs,
            )
        except (
            WorkspaceStoreUnavailable,
            WorkspaceNotFoundError,
            WorkspaceResourceNotFoundError,
            WorkspaceSessionRevisionConflict,
            WorkspaceResourceConflictError,
            TypeError,
            ValueError,
            OSError,
        ) as error:
            return workspace_resource_error(error, action="add workspace sessions")
        return web.json_response(result)

    async def move_workspace_session(request: web.Request) -> web.Response:
        payload, error_response = await workspace_resource_payload(
            request, required={"session", "direction", "sessionRevision"},
            optional={"expectedUpdatedAt"},
        )
        if error_response is not None:
            return error_response
        assert payload is not None
        try:
            kwargs: dict[str, Any] = {}
            if "expectedUpdatedAt" in payload:
                kwargs["expected_updated_at"] = payload["expectedUpdatedAt"]
            result = app[WORKSPACES_KEY].move_workspace_session(
                request.match_info["workspace_id"], session=payload["session"],
                direction=payload["direction"], session_revision=payload["sessionRevision"],
                **kwargs,
            )
        except (
            WorkspaceStoreUnavailable, WorkspaceNotFoundError,
            WorkspaceResourceNotFoundError, WorkspaceSessionRevisionConflict,
            WorkspaceUpdateConflict, TypeError, ValueError, OSError,
        ) as error:
            return workspace_resource_error(error, action="move workspace session")
        return web.json_response(result)

    async def order_workspace_children(request: web.Request) -> web.Response:
        payload, error_response = await workspace_resource_payload(
            request, required={"parent", "sessionRevision"},
            optional={"order", "sortBy", "separators", "expectedUpdatedAt"},
        )
        if error_response is not None:
            return error_response
        assert payload is not None
        try:
            kwargs: dict[str, Any] = {}
            for field, argument in (
                ("order", "order"), ("sortBy", "sort_by"),
                ("expectedUpdatedAt", "expected_updated_at"),
            ):
                if field in payload:
                    kwargs[argument] = payload[field]
            live_identities: dict[str, str] = {}
            if "sortBy" in payload:
                # Missing tabs can still sort by their saved titles. A live
                # replacement with the same name must use its own title.
                with contextlib.suppress(TmuxError):
                    sessions = await app[TMUX_KEY].list_sessions()
                    live_identities = {session.name: session.identity for session in sessions}
            result = app[WORKSPACES_KEY].order_workspace_children(
                request.match_info["workspace_id"], parent=payload["parent"],
                session_revision=payload["sessionRevision"],
                separators=payload.get("separators", False),
                title_lookup=lambda name: app[TITLES_KEY].get_title(
                    name, identity=live_identities.get(name),
                ),
                **kwargs,
            )
        except (
            WorkspaceStoreUnavailable, WorkspaceNotFoundError,
            WorkspaceResourceNotFoundError, WorkspaceSessionRevisionConflict,
            WorkspaceUpdateConflict, TypeError, ValueError, OSError,
        ) as error:
            return workspace_resource_error(error, action="order workspace children")
        return web.json_response(result)

    async def replace_workspace_sessions(request: web.Request) -> web.Response:
        payload, error_response = await workspace_resource_payload(
            request,
            required={"sessions", "sessionRevision"},
            optional={"activeSession"},
        )
        if error_response is not None:
            return error_response
        assert payload is not None
        try:
            kwargs: dict[str, Any] = {}
            if "activeSession" in payload:
                kwargs["active_session"] = payload["activeSession"]
            result = app[WORKSPACES_KEY].replace_workspace_sessions(
                request.match_info["workspace_id"],
                sessions=payload["sessions"],
                session_revision=payload["sessionRevision"],
                **kwargs,
            )
        except (
            WorkspaceStoreUnavailable,
            WorkspaceNotFoundError,
            WorkspaceSessionRevisionConflict,
            WorkspaceResourceConflictError,
            TypeError,
            ValueError,
            OSError,
        ) as error:
            return workspace_resource_error(error, action="replace workspace sessions")
        return web.json_response(result)

    async def remove_workspace_sessions(request: web.Request) -> web.Response:
        payload, error_response = await workspace_resource_payload(
            request,
            required={"sessions", "sessionRevision"},
        )
        if error_response is not None:
            return error_response
        assert payload is not None
        try:
            result = app[WORKSPACES_KEY].remove_workspace_sessions(
                request.match_info["workspace_id"],
                sessions=payload["sessions"],
                session_revision=payload["sessionRevision"],
            )
        except (
            WorkspaceStoreUnavailable,
            WorkspaceNotFoundError,
            WorkspaceSessionRevisionConflict,
            WorkspaceResourceConflictError,
            TypeError,
            ValueError,
            OSError,
        ) as error:
            return workspace_resource_error(error, action="remove workspace sessions")
        return web.json_response(result)

    async def list_workspace_callback_sessions(
        request: web.Request,
    ) -> web.Response:
        try:
            workspace = app[WORKSPACES_KEY].get_workspace(
                request.match_info["workspace_id"]
            )
        except (
            WorkspaceStoreUnavailable,
            WorkspaceNotFoundError,
            TypeError,
            ValueError,
        ) as error:
            return workspace_resource_error(
                error, action="list workspace callback sessions"
            )
        return web.json_response(
            {
                "callbackSessions": workspace.get("callbackSessions", []),
                "sessionRevision": workspace["sessionRevision"],
            }
        )

    async def list_global_callback_sessions(_: web.Request) -> web.Response:
        try:
            snapshot = callback_snapshot()
        except (WorkspaceStoreUnavailable, CallbackMessageStoreUnavailable) as error:
            return json_error(str(error), 503)
        return web.json_response(snapshot)

    def callback_message_error(error: Exception) -> web.Response:
        if isinstance(error, (CallbackMessageStoreUnavailable, WorkspaceStoreUnavailable)):
            return json_error(str(error), 503)
        if isinstance(error, CallbackMessageNotFound):
            return json_error("callback message was not found", 404)
        if isinstance(error, (CallbackGroupNotFound, WorkspaceNotFoundError)):
            return json_error(str(error), 404)
        if isinstance(error, (CallbackMessageConflict, CallbackGroupConflict)):
            return json_error(str(error), 409)
        return json_error(str(error), 400)

    async def list_callback_groups(_: web.Request) -> web.Response:
        try:
            return web.json_response(app[CALLBACK_MESSAGES_KEY].groups_snapshot())
        except CallbackMessageStoreUnavailable as error:
            return callback_message_error(error)

    async def save_callback_group(request: web.Request) -> web.Response:
        payload, error_response = await workspace_resource_payload(
            request, required={"workspaceId", "name", "sessions", "expectedRevision"},
        )
        if error_response is not None:
            return error_response
        assert payload is not None
        try:
            if payload["workspaceId"] is not None:
                app[WORKSPACES_KEY].get_workspace(payload["workspaceId"])
            group_id = app[CALLBACK_MESSAGES_KEY].save_group(
                group_id=request.match_info.get("group_id"),
                workspace_id=payload["workspaceId"], name=payload["name"],
                sessions=payload["sessions"], expected_revision=payload["expectedRevision"],
            )
            snapshot = callback_snapshot()
        except (CallbackMessageStoreUnavailable, WorkspaceStoreUnavailable, WorkspaceNotFoundError,
                CallbackGroupConflict, CallbackGroupNotFound, TypeError, ValueError) as error:
            return callback_message_error(error)
        return web.json_response({
            "group": next(group for group in snapshot["callbackGroups"] if group["id"] == group_id),
            "callbacks": snapshot,
        }, status=201 if request.method == "POST" else 200)

    async def delete_callback_group(request: web.Request) -> web.Response:
        payload, error_response = await workspace_resource_payload(
            request, required={"workspaceId", "expectedRevision"},
        )
        if error_response is not None:
            return error_response
        assert payload is not None
        try:
            if payload["workspaceId"] is not None:
                app[WORKSPACES_KEY].get_workspace(payload["workspaceId"])
            app[CALLBACK_MESSAGES_KEY].delete_group(
                request.match_info["group_id"], workspace_id=payload["workspaceId"],
                expected_revision=payload["expectedRevision"],
            )
            snapshot = callback_snapshot()
        except (CallbackMessageStoreUnavailable, WorkspaceStoreUnavailable, WorkspaceNotFoundError,
                CallbackGroupConflict, CallbackGroupNotFound, TypeError, ValueError) as error:
            return callback_message_error(error)
        return web.json_response({"callbacks": snapshot})

    async def post_callback_message(request: web.Request) -> web.Response:
        try:
            payload = await request.json()
        except (ValueError, TypeError, RecursionError):
            return json_error("request body must be JSON", 400)
        try:
            callback, duplicate = app[CALLBACK_MESSAGES_KEY].add(payload)
        except (CallbackMessageStoreUnavailable, CallbackMessageConflict, TypeError, ValueError) as error:
            return callback_message_error(error)
        return web.json_response({"callback": callback, "duplicate": duplicate}, status=200 if duplicate else 201)

    async def list_callback_messages(request: web.Request) -> web.Response:
        try:
            unknown = set(request.query) - {"status", "after", "limit"}
            if unknown:
                raise ValueError(f"unknown query parameter: {min(unknown)}")
            for field in request.query:
                if len(request.query.getall(field)) != 1:
                    raise ValueError(f"{field} must be supplied once")
            result = app[CALLBACK_MESSAGES_KEY].list_messages(
                status=request.query.get("status", "pending"),
                after=int(request.query.get("after", "0")),
                limit=int(request.query.get("limit", "100")),
            )
        except (CallbackMessageStoreUnavailable, TypeError, ValueError) as error:
            return callback_message_error(error)
        return web.json_response(result)

    async def review_callback_message(request: web.Request) -> web.Response:
        try:
            callback = app[CALLBACK_MESSAGES_KEY].review(request.match_info["message_id"])
            clear_unqueued_callback_holds([callback["sessionName"]])
            snapshot = callback_snapshot()
        except (CallbackMessageStoreUnavailable, WorkspaceStoreUnavailable, CallbackMessageNotFound) as error:
            return callback_message_error(error)
        return web.json_response({"callback": callback, "callbacks": snapshot})

    async def set_callback_session_hold(request: web.Request) -> web.Response:
        payload, error_response = await workspace_resource_payload(
            request, required={"session", "onHold"},
        )
        if error_response is not None:
            return error_response
        assert payload is not None
        try:
            app[CALLBACK_MESSAGES_KEY].set_session_hold(payload["session"], payload["onHold"])
            snapshot = callback_snapshot()
        except (CallbackMessageStoreUnavailable, WorkspaceStoreUnavailable, TypeError, ValueError) as error:
            return callback_message_error(error)
        return web.json_response(snapshot)

    async def replace_global_callback_sessions(request: web.Request) -> web.Response:
        payload, error_response = await workspace_resource_payload(
            request,
            required={"sessions", "sessionRevision"},
        )
        if error_response is not None:
            return error_response
        assert payload is not None
        try:
            previous = app[WORKSPACES_KEY].get_global_callback_sessions()["globalCallbackSessions"]
            snapshot = app[WORKSPACES_KEY].replace_global_callback_sessions(
                payload["sessions"],
                session_revision=payload["sessionRevision"],
            )
            clear_unqueued_callback_holds(previous)
            snapshot = callback_snapshot(snapshot)
        except (
            WorkspaceStoreUnavailable,
            CallbackMessageStoreUnavailable,
            WorkspaceSessionRevisionConflict,
            WorkspaceResourceConflictError,
            TypeError,
            ValueError,
            OSError,
        ) as error:
            return workspace_resource_error(
                error, action="replace global callback sessions"
            )
        return web.json_response(snapshot)

    async def add_global_callback_sessions(request: web.Request) -> web.Response:
        payload, error_response = await workspace_resource_payload(
            request,
            required={"sessions", "sessionRevision"},
        )
        if error_response is not None:
            return error_response
        assert payload is not None
        try:
            result = app[WORKSPACES_KEY].add_global_callback_sessions(
                sessions=payload["sessions"],
                session_revision=payload["sessionRevision"],
            )
            result = callback_snapshot(result)
        except (
            WorkspaceStoreUnavailable,
            CallbackMessageStoreUnavailable,
            WorkspaceSessionRevisionConflict,
            WorkspaceResourceConflictError,
            TypeError,
            ValueError,
            OSError,
        ) as error:
            return workspace_resource_error(
                error, action="add global callback sessions"
            )
        return web.json_response(result)

    async def remove_global_callback_sessions(request: web.Request) -> web.Response:
        payload, error_response = await workspace_resource_payload(
            request,
            required={"sessions", "sessionRevision"},
        )
        if error_response is not None:
            return error_response
        assert payload is not None
        try:
            result = app[WORKSPACES_KEY].remove_global_callback_sessions(
                sessions=payload["sessions"],
                session_revision=payload["sessionRevision"],
            )
            reviewed = app[CALLBACK_MESSAGES_KEY].review_sessions(payload["sessions"])
            clear_unqueued_callback_holds(payload["sessions"])
            result["removed"] = list(dict.fromkeys([*result["removed"], *reviewed]))
            result = callback_snapshot(result)
        except (
            WorkspaceStoreUnavailable,
            CallbackMessageStoreUnavailable,
            WorkspaceSessionRevisionConflict,
            WorkspaceResourceConflictError,
            TypeError,
            ValueError,
            OSError,
        ) as error:
            return workspace_resource_error(
                error, action="remove global callback sessions"
            )
        return web.json_response(result)

    async def review_callback_session(request: web.Request) -> web.Response:
        payload, error_response = await workspace_resource_payload(
            request,
            required={"session", "sessionRevision"},
        )
        if error_response is not None:
            return error_response
        assert payload is not None
        try:
            result = app[WORKSPACES_KEY].review_callback_session(
                payload["session"],
                session_revision=payload["sessionRevision"],
            )
            reviewed = app[CALLBACK_MESSAGES_KEY].review_sessions([payload["session"]])
            clear_unqueued_callback_holds([payload["session"]])
            result["removed"] = list(dict.fromkeys([*result["removed"], *reviewed]))
            result = callback_snapshot(result)
        except (
            WorkspaceStoreUnavailable,
            CallbackMessageStoreUnavailable,
            WorkspaceSessionRevisionConflict,
            WorkspaceResourceConflictError,
            TypeError,
            ValueError,
            OSError,
        ) as error:
            return workspace_resource_error(
                error, action="review callback session"
            )
        return web.json_response(result)

    async def add_workspace_callback_sessions(request: web.Request) -> web.Response:
        payload, error_response = await workspace_resource_payload(
            request,
            required={"sessions", "sessionRevision"},
        )
        if error_response is not None:
            return error_response
        assert payload is not None
        try:
            result = app[WORKSPACES_KEY].add_workspace_callback_sessions(
                request.match_info["workspace_id"],
                sessions=payload["sessions"],
                session_revision=payload["sessionRevision"],
            )
        except (
            WorkspaceStoreUnavailable,
            WorkspaceNotFoundError,
            WorkspaceSessionRevisionConflict,
            WorkspaceResourceConflictError,
            TypeError,
            ValueError,
            OSError,
        ) as error:
            return workspace_resource_error(
                error, action="add workspace callback sessions"
            )
        return web.json_response(result)

    async def remove_workspace_callback_sessions(
        request: web.Request,
    ) -> web.Response:
        payload, error_response = await workspace_resource_payload(
            request,
            required={"sessions", "sessionRevision"},
        )
        if error_response is not None:
            return error_response
        assert payload is not None
        try:
            result = app[WORKSPACES_KEY].remove_workspace_callback_sessions(
                request.match_info["workspace_id"],
                sessions=payload["sessions"],
                session_revision=payload["sessionRevision"],
            )
            clear_unqueued_callback_holds(payload["sessions"])
        except (
            WorkspaceStoreUnavailable,
            CallbackMessageStoreUnavailable,
            WorkspaceNotFoundError,
            WorkspaceSessionRevisionConflict,
            TypeError,
            ValueError,
            OSError,
        ) as error:
            return workspace_resource_error(
                error, action="remove workspace callback sessions"
            )
        return web.json_response(result)

    async def list_workspace_groups(request: web.Request) -> web.Response:
        try:
            workspace = app[WORKSPACES_KEY].get_workspace(
                request.match_info["workspace_id"]
            )
        except (
            WorkspaceStoreUnavailable,
            WorkspaceNotFoundError,
            TypeError,
            ValueError,
        ) as error:
            return workspace_resource_error(error, action="list workspace groups")
        return web.json_response(
            {
                "groups": workspace["groups"],
                "sessionRevision": workspace["sessionRevision"],
            }
        )

    async def get_workspace_group(request: web.Request) -> web.Response:
        group_id = request.match_info["group_id"]
        try:
            workspace = app[WORKSPACES_KEY].get_workspace(
                request.match_info["workspace_id"]
            )
            group = next(
                (item for item in workspace["groups"] if item["id"] == group_id),
                None,
            )
            if group is None:
                raise WorkspaceResourceNotFoundError(
                    f"workspace group not found: {group_id}"
                )
        except (
            WorkspaceStoreUnavailable,
            WorkspaceNotFoundError,
            WorkspaceResourceNotFoundError,
            TypeError,
            ValueError,
        ) as error:
            return workspace_resource_error(error, action="get workspace group")
        return web.json_response(
            {"group": group, "sessionRevision": workspace["sessionRevision"]}
        )

    async def create_workspace_group(request: web.Request) -> web.Response:
        payload, error_response = await workspace_resource_payload(
            request,
            required={"group", "sessionRevision"},
        )
        if error_response is not None:
            return error_response
        assert payload is not None
        try:
            result = app[WORKSPACES_KEY].create_workspace_group(
                request.match_info["workspace_id"],
                group=payload["group"],
                session_revision=payload["sessionRevision"],
            )
        except (
            WorkspaceStoreUnavailable,
            WorkspaceNotFoundError,
            WorkspaceSessionRevisionConflict,
            WorkspaceResourceConflictError,
            TypeError,
            ValueError,
            OSError,
        ) as error:
            return workspace_resource_error(error, action="create workspace group")
        return web.json_response(result, status=201)

    async def update_workspace_group(request: web.Request) -> web.Response:
        payload, error_response = await workspace_resource_payload(
            request,
            required={"sessionRevision"},
            optional={"name", "color", "collapsed", "tabs"},
        )
        if error_response is not None:
            return error_response
        assert payload is not None
        try:
            result = app[WORKSPACES_KEY].update_workspace_group(
                request.match_info["workspace_id"],
                request.match_info["group_id"],
                changes={
                    key: value
                    for key, value in payload.items()
                    if key != "sessionRevision"
                },
                session_revision=payload["sessionRevision"],
            )
        except (
            WorkspaceStoreUnavailable,
            WorkspaceNotFoundError,
            WorkspaceResourceNotFoundError,
            WorkspaceSessionRevisionConflict,
            TypeError,
            ValueError,
            OSError,
        ) as error:
            return workspace_resource_error(error, action="update workspace group")
        return web.json_response(result)

    async def delete_workspace_group(request: web.Request) -> web.Response:
        payload, error_response = await workspace_resource_payload(
            request,
            required={"sessionRevision"},
        )
        if error_response is not None:
            return error_response
        assert payload is not None
        try:
            result = app[WORKSPACES_KEY].delete_workspace_group(
                request.match_info["workspace_id"],
                request.match_info["group_id"],
                session_revision=payload["sessionRevision"],
            )
        except (
            WorkspaceStoreUnavailable,
            WorkspaceNotFoundError,
            WorkspaceResourceNotFoundError,
            WorkspaceSessionRevisionConflict,
            TypeError,
            ValueError,
            OSError,
        ) as error:
            return workspace_resource_error(error, action="delete workspace group")
        return web.json_response(result)

    async def list_workspace_pane_layouts(request: web.Request) -> web.Response:
        try:
            workspace = app[WORKSPACES_KEY].get_workspace(
                request.match_info["workspace_id"]
            )
        except (
            WorkspaceStoreUnavailable,
            WorkspaceNotFoundError,
            TypeError,
            ValueError,
        ) as error:
            return workspace_resource_error(
                error, action="list workspace pane layouts"
            )
        return web.json_response(
            {
                "paneLayouts": workspace["paneLayouts"],
                "sessionRevision": workspace["sessionRevision"],
            }
        )

    async def get_workspace_pane_layout(request: web.Request) -> web.Response:
        layout_id = request.match_info["layout_id"]
        try:
            workspace = app[WORKSPACES_KEY].get_workspace(
                request.match_info["workspace_id"]
            )
            layout = next(
                (
                    item
                    for item in workspace["paneLayouts"]
                    if item["id"] == layout_id
                ),
                None,
            )
            if layout is None:
                raise WorkspaceResourceNotFoundError(
                    f"workspace pane layout not found: {layout_id}"
                )
        except (
            WorkspaceStoreUnavailable,
            WorkspaceNotFoundError,
            WorkspaceResourceNotFoundError,
            TypeError,
            ValueError,
        ) as error:
            return workspace_resource_error(error, action="get workspace pane layout")
        return web.json_response(
            {
                "paneLayout": layout,
                "sessionRevision": workspace["sessionRevision"],
            }
        )

    async def create_workspace_pane_layout(request: web.Request) -> web.Response:
        payload, error_response = await workspace_resource_payload(
            request,
            required={"paneLayout", "sessionRevision"},
        )
        if error_response is not None:
            return error_response
        assert payload is not None
        try:
            result = app[WORKSPACES_KEY].create_workspace_pane_layout(
                request.match_info["workspace_id"],
                layout=payload["paneLayout"],
                session_revision=payload["sessionRevision"],
            )
        except (
            WorkspaceStoreUnavailable,
            WorkspaceNotFoundError,
            WorkspaceSessionRevisionConflict,
            WorkspaceResourceConflictError,
            TypeError,
            ValueError,
            OSError,
        ) as error:
            return workspace_resource_error(
                error, action="create workspace pane layout"
            )
        return web.json_response(result, status=201)

    async def update_workspace_pane_layout(request: web.Request) -> web.Response:
        payload, error_response = await workspace_resource_payload(
            request,
            required={"sessionRevision"},
            optional={"name", "root"},
        )
        if error_response is not None:
            return error_response
        assert payload is not None
        try:
            result = app[WORKSPACES_KEY].update_workspace_pane_layout(
                request.match_info["workspace_id"],
                request.match_info["layout_id"],
                changes={
                    key: value
                    for key, value in payload.items()
                    if key != "sessionRevision"
                },
                session_revision=payload["sessionRevision"],
            )
        except (
            WorkspaceStoreUnavailable,
            WorkspaceNotFoundError,
            WorkspaceResourceNotFoundError,
            WorkspaceSessionRevisionConflict,
            TypeError,
            ValueError,
            OSError,
        ) as error:
            return workspace_resource_error(
                error, action="update workspace pane layout"
            )
        return web.json_response(result)

    async def delete_workspace_pane_layout(request: web.Request) -> web.Response:
        payload, error_response = await workspace_resource_payload(
            request,
            required={"sessionRevision"},
        )
        if error_response is not None:
            return error_response
        assert payload is not None
        try:
            result = app[WORKSPACES_KEY].delete_workspace_pane_layout(
                request.match_info["workspace_id"],
                request.match_info["layout_id"],
                session_revision=payload["sessionRevision"],
            )
        except (
            WorkspaceStoreUnavailable,
            WorkspaceNotFoundError,
            WorkspaceResourceNotFoundError,
            WorkspaceSessionRevisionConflict,
            TypeError,
            ValueError,
            OSError,
        ) as error:
            return workspace_resource_error(
                error, action="delete workspace pane layout"
            )
        return web.json_response(result)

    async def list_workspace_separators(request: web.Request) -> web.Response:
        try:
            workspace = app[WORKSPACES_KEY].get_workspace(
                request.match_info["workspace_id"]
            )
        except (
            WorkspaceStoreUnavailable,
            WorkspaceNotFoundError,
            TypeError,
            ValueError,
        ) as error:
            return workspace_resource_error(
                error, action="list workspace separators"
            )
        return web.json_response(
            {
                "separators": {
                    "before": workspace["separatorsBefore"],
                    "after": workspace["separators"],
                },
                "sessionRevision": workspace["sessionRevision"],
            }
        )

    async def add_workspace_separator(request: web.Request) -> web.Response:
        payload, error_response = await workspace_resource_payload(
            request,
            required={"session", "placement", "sessionRevision"},
        )
        if error_response is not None:
            return error_response
        assert payload is not None
        try:
            result = app[WORKSPACES_KEY].set_workspace_separator(
                request.match_info["workspace_id"],
                session=payload["session"],
                placement=payload["placement"],
                present=True,
                session_revision=payload["sessionRevision"],
            )
        except (
            WorkspaceStoreUnavailable,
            WorkspaceNotFoundError,
            WorkspaceResourceNotFoundError,
            WorkspaceSessionRevisionConflict,
            TypeError,
            ValueError,
            OSError,
        ) as error:
            return workspace_resource_error(error, action="add workspace separator")
        return web.json_response(result)

    async def remove_workspace_separator(request: web.Request) -> web.Response:
        payload, error_response = await workspace_resource_payload(
            request,
            required={"session", "sessionRevision"},
            optional={"placement"},
        )
        if error_response is not None:
            return error_response
        assert payload is not None
        try:
            result = app[WORKSPACES_KEY].set_workspace_separator(
                request.match_info["workspace_id"],
                session=payload["session"],
                placement=payload.get("placement", "both"),
                present=False,
                session_revision=payload["sessionRevision"],
            )
        except (
            WorkspaceStoreUnavailable,
            WorkspaceNotFoundError,
            WorkspaceResourceNotFoundError,
            WorkspaceSessionRevisionConflict,
            TypeError,
            ValueError,
            OSError,
        ) as error:
            return workspace_resource_error(
                error, action="remove workspace separator"
            )
        return web.json_response(result)

    async def workspace_stream(request: web.Request) -> web.StreamResponse:
        workspace_id = request.match_info["workspace_id"]
        try:
            workspace = app[WORKSPACES_KEY].get_workspace(workspace_id)
        except WorkspaceNotFoundError:
            workspace = None
        except WorkspaceStoreUnavailable as error:
            return json_error(str(error), 503)
        except ValueError as error:
            return json_error(str(error), 400)

        try:
            callbacks = callback_snapshot()
        except (WorkspaceStoreUnavailable, CallbackMessageStoreUnavailable) as error:
            return json_error(str(error), 503)
        broker = app[WORKSPACE_STREAM_BROKER_KEY]
        # No I/O occurs between reading the snapshot and subscribing, so a
        # concurrent API write cannot disappear in a connect/subscribe gap.
        queue = await broker.subscribe(workspace_id, workspace, callbacks)
        response = web.StreamResponse(
            headers={
                "Cache-Control": "no-cache, no-transform",
                "Connection": "keep-alive",
                "Content-Type": "text/event-stream; charset=utf-8",
                "X-Accel-Buffering": "no",
            }
        )
        loop = asyncio.get_running_loop()
        try:
            await response.prepare(request)
            next_heartbeat = loop.time() + WORKSPACE_STREAM_HEARTBEAT_SECONDS
            while True:
                transport = request.transport
                if transport is None or transport.is_closing():
                    break
                try:
                    serialized = await asyncio.wait_for(
                        queue.get(),
                        timeout=max(0.001, next_heartbeat - loop.time()),
                    )
                except TimeoutError:
                    serialized = ""
                if serialized is None:
                    break
                # A device may be revoked while this stream waits for a write.
                # Revalidate after the wait, before sending the next snapshot.
                if not await request_auth_still_valid(request):
                    with contextlib.suppress(ConnectionError, RuntimeError):
                        await response.write(
                            b'event: auth\ndata: {"authenticated":false}\n\n'
                        )
                    break
                if serialized:
                    await response.write(
                        f"event: workspace\ndata: {serialized}\n\n".encode()
                    )
                now = loop.time()
                if now >= next_heartbeat:
                    await response.write(b": heartbeat\n\n")
                    next_heartbeat = now + WORKSPACE_STREAM_HEARTBEAT_SECONDS
        except asyncio.CancelledError:
            raise
        except (ConnectionError, BlockingWorkUnavailable):
            LOGGER.debug("Workspace stream client disconnected")
        finally:
            await broker.unsubscribe(workspace_id, queue)
            with contextlib.suppress(ConnectionError, RuntimeError):
                await response.write_eof()
        return response

    async def get_workspace(request: web.Request) -> web.Response:
        try:
            workspace = app[WORKSPACES_KEY].get_workspace(
                request.match_info["workspace_id"]
            )
        except WorkspaceStoreUnavailable as error:
            return json_error(str(error), 503)
        except WorkspaceNotFoundError as error:
            return json_error(str(error), 404)
        except ValueError as error:
            return json_error(str(error), 400)
        return web.json_response({"workspace": workspace})

    async def get_workspace_quick_links(request: web.Request) -> web.Response:
        try:
            links = app[WORKSPACES_KEY].get_workspace_quick_links(
                request.match_info["workspace_id"]
            )
        except WorkspaceStoreUnavailable as error:
            return json_error(str(error), 503)
        except WorkspaceNotFoundError as error:
            return json_error(str(error), 404)
        except ValueError as error:
            return json_error(str(error), 400)
        return web.json_response({"links": links})

    async def replace_workspace_quick_links(request: web.Request) -> web.Response:
        try:
            payload = await request.json()
        except (ValueError, TypeError, RecursionError):
            return json_error("request body must be JSON", 400)
        if not isinstance(payload, dict):
            return json_error("request body must be an object", 400)
        if "links" not in payload:
            return json_error("links is required", 400)
        unknown = sorted(str(field) for field in set(payload) - {"links"})
        if unknown:
            return json_error(f"unknown field: {unknown[0]}", 400)

        try:
            links = app[WORKSPACES_KEY].replace_workspace_quick_links(
                request.match_info["workspace_id"],
                payload["links"],
            )
        except WorkspaceStoreUnavailable as error:
            return json_error(str(error), 503)
        except WorkspaceNotFoundError as error:
            return json_error(str(error), 404)
        except (TypeError, ValueError) as error:
            return json_error(str(error), 400)
        except OSError:
            LOGGER.exception(
                "Unable to save quick links for workspace %s",
                request.match_info["workspace_id"],
            )
            return json_error("unable to save workspace quick links", 500)
        return web.json_response({"links": links})

    async def create_workspace(request: web.Request) -> web.Response:
        try:
            payload = await request.json()
        except (ValueError, TypeError, RecursionError):
            return json_error("request body must be JSON", 400)
        if not isinstance(payload, dict):
            return json_error("request body must be an object", 400)

        required = {"name", "tabs", "activeSession"}
        missing = sorted(required - set(payload))
        if missing:
            return json_error(f"{missing[0]} is required", 400)
        allowed = required | {
            "groups",
            "parents",
            "folds",
            "separators",
            "separatorsBefore",
            "paneLayouts",
            "callbackSessions",
        }
        unknown = sorted(str(field) for field in set(payload) - allowed)
        if unknown:
            return json_error(f"unknown field: {unknown[0]}", 400)

        try:
            workspace = app[WORKSPACES_KEY].create_workspace(
                name=payload["name"],
                tabs=payload["tabs"],
                active_session=payload["activeSession"],
                groups=payload.get("groups", []),
                parents=payload.get("parents", {}),
                folds=payload.get("folds", []),
                separators=payload.get("separators", []),
                separators_before=payload.get("separatorsBefore", []),
                pane_layouts=payload.get("paneLayouts", []),
                callback_sessions=payload.get("callbackSessions", []),
            )
        except WorkspaceStoreUnavailable as error:
            return json_error(str(error), 503)
        except (TypeError, ValueError) as error:
            return json_error(str(error), 400)
        except OSError:
            LOGGER.exception("Unable to create saved workspace")
            return json_error("unable to save workspace", 500)
        except RuntimeError:
            LOGGER.exception("Unable to generate a saved workspace id")
            return json_error("unable to create workspace", 500)
        return web.json_response({"workspace": workspace}, status=201)

    async def update_workspace(request: web.Request) -> web.Response:
        try:
            payload = await request.json()
        except (ValueError, TypeError, RecursionError):
            return json_error("request body must be JSON", 400)
        if not isinstance(payload, dict):
            return json_error("request body must be an object", 400)

        allowed = {
            "name",
            "tabs",
            "groups",
            "parents",
            "folds",
            "separators",
            "separatorsBefore",
            "paneLayouts",
            "callbackSessions",
            "activeSession",
            "sessionRevision",
            "expectedUpdatedAt",
        }
        unknown = sorted(str(field) for field in set(payload) - allowed)
        if unknown:
            return json_error(f"unknown field: {unknown[0]}", 400)
        workspace_fields = {
            "name",
            "tabs",
            "groups",
            "parents",
            "folds",
            "separators",
            "separatorsBefore",
            "paneLayouts",
            "callbackSessions",
            "activeSession",
        }
        if not set(payload) & workspace_fields:
            return json_error(
                "name, tabs, groups, parents, folds, separators, separatorsBefore, paneLayouts, "
                "callbackSessions, or activeSession is required",
                400,
            )
        if (
            set(payload)
            & {
                "tabs",
                "groups",
                "parents",
                "folds",
                "separators",
                "separatorsBefore",
                "paneLayouts",
                "callbackSessions",
                "activeSession",
            }
            and "sessionRevision" not in payload
        ):
            return json_error("sessionRevision is required", 400)

        try:
            previous_callbacks = (
                app[WORKSPACES_KEY].get_workspace(request.match_info["workspace_id"]).get("callbackSessions", [])
                if "callbackSessions" in payload else []
            )
            workspace = app[WORKSPACES_KEY].update_workspace(
                request.match_info["workspace_id"],
                name=payload.get("name"),
                tabs=payload.get("tabs"),
                groups=payload.get("groups"),
                active_session=payload.get("activeSession"),
                update_name="name" in payload,
                update_tabs="tabs" in payload,
                update_groups="groups" in payload,
                parents=payload.get("parents"),
                update_parents="parents" in payload,
                folds=payload.get("folds"),
                update_folds="folds" in payload,
                separators=payload.get("separators"),
                update_separators="separators" in payload,
                separators_before=payload.get("separatorsBefore"),
                update_separators_before="separatorsBefore" in payload,
                pane_layouts=payload.get("paneLayouts"),
                update_pane_layouts="paneLayouts" in payload,
                callback_sessions=payload.get("callbackSessions"),
                update_callback_sessions="callbackSessions" in payload,
                update_active_session="activeSession" in payload,
                session_revision=payload.get("sessionRevision"),
                **(
                    {"expected_updated_at": payload["expectedUpdatedAt"]}
                    if "expectedUpdatedAt" in payload else {}
                ),
            )
            if previous_callbacks:
                clear_unqueued_callback_holds(previous_callbacks)
        except (WorkspaceStoreUnavailable, CallbackMessageStoreUnavailable) as error:
            return json_error(str(error), 503)
        except WorkspaceNotFoundError as error:
            return json_error(str(error), 404)
        except (WorkspaceSessionRevisionConflict, WorkspaceUpdateConflict) as error:
            return json_error(str(error), 409)
        except (TypeError, ValueError) as error:
            return json_error(str(error), 400)
        except OSError:
            LOGGER.exception(
                "Unable to update saved workspace %s",
                request.match_info["workspace_id"],
            )
            return json_error("unable to save workspace", 500)
        return web.json_response({"workspace": workspace})

    async def record_workspace_activity(request: web.Request) -> web.Response:
        try:
            payload = await request.json()
        except (ValueError, TypeError, RecursionError):
            return json_error("request body must be JSON", 400)
        if not isinstance(payload, dict):
            return json_error("request body must be an object", 400)

        required = {"tabs", "activeSession", "sessionRevision"}
        missing = sorted(required - set(payload))
        if missing:
            return json_error(f"{missing[0]} is required", 400)
        allowed = required | {"groups", "parents", "folds", "expectedUpdatedAt"}
        unknown = sorted(str(field) for field in set(payload) - allowed)
        if unknown:
            return json_error(f"unknown field: {unknown[0]}", 400)

        try:
            workspace = app[WORKSPACES_KEY].record_activity(
                request.match_info["workspace_id"],
                tabs=payload["tabs"],
                active_session=payload["activeSession"],
                session_revision=payload["sessionRevision"],
                groups=payload.get("groups"),
                update_groups="groups" in payload,
                parents=payload.get("parents"),
                update_parents="parents" in payload,
                folds=payload.get("folds"),
                update_folds="folds" in payload,
                **(
                    {"expected_updated_at": payload["expectedUpdatedAt"]}
                    if "expectedUpdatedAt" in payload else {}
                ),
            )
        except WorkspaceStoreUnavailable as error:
            return json_error(str(error), 503)
        except WorkspaceNotFoundError as error:
            return json_error(str(error), 404)
        except (WorkspaceSessionRevisionConflict, WorkspaceUpdateConflict) as error:
            return json_error(str(error), 409)
        except (TypeError, ValueError) as error:
            return json_error(str(error), 400)
        except OSError:
            LOGGER.exception(
                "Unable to record saved workspace activity for %s",
                request.match_info["workspace_id"],
            )
            return json_error("unable to save workspace", 500)
        return web.json_response({"workspace": workspace})

    async def delete_workspace(request: web.Request) -> web.Response:
        try:
            previous_callbacks = app[WORKSPACES_KEY].get_workspace(
                request.match_info["workspace_id"],
            ).get("callbackSessions", [])
            app[WORKSPACES_KEY].delete_workspace(request.match_info["workspace_id"])
            app[CALLBACK_MESSAGES_KEY].delete_workspace_groups(request.match_info["workspace_id"])
            clear_unqueued_callback_holds(previous_callbacks)
        except (WorkspaceStoreUnavailable, CallbackMessageStoreUnavailable) as error:
            return json_error(str(error), 503)
        except WorkspaceNotFoundError as error:
            return json_error(str(error), 404)
        except ValueError as error:
            return json_error(str(error), 400)
        except OSError:
            LOGGER.exception(
                "Unable to delete saved workspace %s",
                request.match_info["workspace_id"],
            )
            return json_error("unable to save workspace", 500)
        return web.Response(status=204)

    async def submitted_message_history(request: web.Request) -> web.Response:
        try:
            if set(request.query) - {"before", "q", "limit", "identity"}:
                raise ValueError("unknown submitted-message query field")
            limit = int(request.query.get("limit", "50"))
            query = request.query.get("q", "").strip()
            before = request.query.get("before")
            history_id = request.match_info.get("history_id")
            if history_id is None:
                async with app[SESSION_RENAME_LOCK_KEY]:
                    session = await app[TMUX_KEY].get_session(request.match_info["session"])
                    expected = request.query.get("identity")
                    if expected is not None and expected != (
                        f"{session.id}:{session.created}:{session.server_started}:{session.server_pid}"
                    ):
                        return json_error("session identity changed", 409)
                    async with session_verification():
                        references = await app[AGENT_REFERENCES_KEY].detect_sessions([session])
                        recovered = await app[AGENT_RECOVERY_KEY].recover_sessions([session], prune_cache=False)
                    history_id = app[SESSION_REGISTRY_KEY].observe_history(
                        session, references.get(session.name), recovered_references=recovered,
                    )
            else:
                app[SESSION_REGISTRY_KEY].get_history(history_id)
            agents = app[SESSION_REGISTRY_KEY].list_session_agents(history_id)
            known = app[SESSION_REGISTRY_KEY].list_agent_references()
            await submitted_operation("sync", known)
            await submitted_operation("sync_native", agents, app[AGENT_TRANSCRIPTS_KEY])
            result = await submitted_operation(
                "list_messages", agents,
                before=before, query=query, limit=limit,
            )
            return web.json_response(result, headers={"Cache-Control": "no-store"})
        except (ValueError, TypeError) as error:
            return json_error(str(error), 400)
        except (TmuxSessionNotFoundError, RecoveryRecordNotFoundError):
            return json_error("session history not found", 404)
        except (TmuxError, SessionRegistryUnavailable, SubmittedMessageStoreUnavailable) as error:
            return json_error(str(error), 503)

    async def agent_transcript(request: web.Request) -> web.Response:
        try:
            history_id = request.match_info.get("history_id")
            allowed = {"source", "cursor", "limit", "view"}
            if history_id is None:
                allowed.add("identity")
            if set(request.query) - allowed:
                raise ValueError("unknown transcript query field")
            limit = int(request.query.get("limit", "50"))
            if not 1 <= limit <= 100:
                raise ValueError("limit must be between 1 and 100")
            live_identity: tuple[str, str, int] | None = None
            recorded_fallback = False
            if history_id is None:
                pane_id = validate_tmux_pane_id(request.match_info["pane_id"])
                async with app[SESSION_RENAME_LOCK_KEY]:
                    sessions = await app[TMUX_KEY].list_sessions()
                    match = next(((session, pane) for session in sessions for pane in session.panes if pane.id == pane_id), None)
                    if match is None:
                        return json_error("pane not found", 404)
                    session, pane = match
                    identity = session_identity(session)
                    if request.query.get("identity", identity) != identity:
                        return json_error("session identity changed", 409)
                    # Resolve the requested pane, even when another pane is active.
                    # Bypass the status cache to follow in-app resume immediately.
                    async with session_verification():
                        reference = await app[AGENT_REFERENCES_KEY].detect_pane(pane, refresh=True)
                        recovered = await app[AGENT_RECOVERY_KEY].recover_sessions([session], prune_cache=False)
                        active_reference = (reference if pane == session.active_pane
                                            else await app[AGENT_REFERENCES_KEY].detect_pane(session.active_pane))
                    live_identity = (identity, pane.id, pane.process_pid)
                    agents = [{"agentType": reference.agent_type, "agentSessionId": reference.session_id}]
                    recorded_history_id = app[SESSION_REGISTRY_KEY].observe_history(
                        session, active_reference,
                        pane_references=[reference] if pane != session.active_pane else None,
                        recovered_references=recovered,
                    )
                    # Some CLIs close their transcript descriptor while idle.
                    # Use recorded IDs for a single-pane incarnation or explicit
                    # reconnect evidence for this exact pane in a multi-pane session.
                    if not reference.session_id:
                        recorded = (app[SESSION_REGISTRY_KEY].list_session_agents(recorded_history_id)
                                    if len(session.panes) == 1 else [
                                        {"agentType": item.agent_type, "agentSessionId": item.session_id}
                                        for item in recovered.get(pane.id, [])
                                    ])
                        recorded = [item for item in recorded if item["agentSessionId"]
                                    and (reference.agent_type is None or item["agentType"] == reference.agent_type)]
                        if recorded:
                            agents, recorded_fallback = recorded, True
            else:
                app[SESSION_REGISTRY_KEY].get_history(history_id)
                agents = app[SESSION_REGISTRY_KEY].list_session_agents(history_id)
            async with app[TRANSCRIPT_READ_LIMIT_KEY]:
                result = await run_transcript(
                    app[AGENT_TRANSCRIPTS_KEY].read, agents,
                    selected=request.query.get("source"), cursor=request.query.get("cursor"), limit=limit,
                    view=request.query.get("view", "all"),
                )
            if recorded_fallback:
                result["notice"] = " ".join(filter(None, [
                    "Showing conversations previously recorded for this pane. No current conversation ID is exposed.",
                    result.get("notice"),
                ]))
            if live_identity is not None:
                sessions = await app[TMUX_KEY].list_sessions()
                if not any((session_identity(session), pane.id, pane.process_pid) == live_identity
                           for session in sessions for pane in session.panes):
                    return json_error("pane identity changed; refresh the transcript", 409)
            return web.json_response(result, headers={"Cache-Control": "no-store"})
        except TranscriptChangedError as error:
            return json_error(str(error), 409)
        except (ValueError, TypeError) as error:
            return json_error(str(error), 400)
        except RecoveryRecordNotFoundError:
            return json_error("session history not found", 404)
        except (TmuxError, SessionRegistryUnavailable) as error:
            return json_error(str(error), 503)

    async def saved_scrollback(request: web.Request) -> web.Response:
        try:
            history_id = request.match_info.get("history_id")
            allowed = {"part", "pane"} if history_id is not None else {"part", "identity"}
            if set(request.query) - allowed:
                raise ValueError("unknown saved-scrollback query field")
            part = request.query.get("part", "beginning")
            if part not in {"beginning", "recent"}:
                raise ValueError("part must be beginning or recent")
            pane = None
            if history_id is None:
                history_id, pane = await app[SCROLLBACK_RECORDER_KEY].capture_pane(
                    request.match_info["pane_id"], request.query.get("identity"),
                )
            else:
                app[SESSION_REGISTRY_KEY].get_history(history_id)
            result = await scrollback_operation(
                "read", history_id, part=part,
                record_id=request.query.get("pane"), pane=pane,
            )
            return web.json_response(result, headers={"Cache-Control": "no-store"})
        except (ValueError, TypeError) as error:
            return json_error(str(error), 400)
        except TmuxSessionIdentityChangedError as error:
            return json_error(str(error), 409)
        except RecoveryRecordNotFoundError:
            return json_error("session history not found", 404)
        except (SessionRegistryUnavailable, ScrollbackStoreUnavailable) as error:
            return json_error(str(error), 503)
        except TmuxError as error:
            return json_error(str(error), 404)

    async def create_history(request: web.Request) -> web.Response:
        pane_id = request.match_info["pane_id"]
        limit = max(20, min(parse_int(request.query.get("limit"), 250), 1000))
        try:
            capture = await app[TMUX_KEY].capture_history(pane_id)
        except TmuxError as error:
            return json_error(str(error), 404)
        snapshot = app[SNAPSHOTS_KEY].create(capture)
        return web.json_response(snapshot.page(before=None, limit=limit))

    async def history_page(request: web.Request) -> web.Response:
        snapshot = app[SNAPSHOTS_KEY].get(request.match_info["snapshot_id"])
        if snapshot is None:
            return json_error("history snapshot expired", 404)
        before = parse_int(request.query.get("before"), len(snapshot.lines))
        limit = max(20, min(parse_int(request.query.get("limit"), 250), 1000))
        return web.json_response(snapshot.page(before=before, limit=limit))

    def view_sessions(value: Any) -> list[str]:
        if (
            not isinstance(value, list) or len(value) > 256
            or not all(isinstance(name, str) and 0 < len(name) <= 256 for name in value)
            or len(set(value)) != len(value)
        ):
            raise ValueError("invalid workspace view sessions")
        return value

    async def workspace_view_snapshot(request: web.Request) -> web.Response:
        try:
            payload = await request.json()
            if not isinstance(payload, dict):
                raise TypeError("workspace view request must be an object")
            scope = validate_view_scope(payload.get("scope"))
            if scope is None:
                raise ValueError("workspace view scope is required")
            viewer = validate_view_id(payload.get("viewId"))
            names = view_sessions(payload.get("sessions", []))
        except (ValueError, TypeError) as error:
            return json_error(str(error), 400)
        return web.json_response(app[WORKSPACE_VIEWS_KEY].snapshot(scope, names, viewer))

    async def evict_workspace_view(request: web.Request) -> web.Response:
        try:
            payload = await request.json()
            if not isinstance(payload, dict):
                raise TypeError("workspace view request must be an object")
            scope = validate_view_scope(payload.get("scope"))
            target = validate_view_id(request.match_info["view_id"])
            requester = validate_view_id(payload.get("requesterId"))
            names = view_sessions(payload.get("sessions", []))
            if scope is None or target is None or requester is None:
                raise ValueError("workspace scope and browser view identifiers are required")
            if target == requester:
                raise ValueError("use the other view's disconnect button")
        except (ValueError, TypeError) as error:
            return json_error(str(error), 400)
        if not await app[WORKSPACE_VIEWS_KEY].evict(scope, names, target):
            return json_error("browser view is no longer connected to this workspace", 404)
        return web.json_response({"disconnected": True})

    async def resume_workspace_view(request: web.Request) -> web.Response:
        try:
            viewer = validate_view_id(request.match_info["view_id"])
            if viewer is None:
                raise ValueError("browser view identifier is required")
        except ValueError as error:
            return json_error(str(error), 400)
        app[WORKSPACE_VIEWS_KEY].resume(viewer)
        return web.json_response({"resumed": True})

    async def terminal(request: web.Request) -> web.StreamResponse:
        try:
            viewer = validate_view_id(request.query.get("viewId"))
            view_scope = validate_view_scope(request.query.get("viewScope"))
            view_group = validate_view_id(request.query.get("viewGroup"))
            if (view_scope is not None or view_group is not None) and viewer is None:
                raise ValueError("browser view identifier is required")
        except ValueError as error:
            return json_error(str(error), 400)
        if app[WORKSPACE_VIEWS_KEY].is_evicted(viewer):
            return json_error("This view was disconnected. Rejoin to reconnect.", 423)
        managed_size = viewer is not None
        viewer = viewer or f"legacy-{secrets.token_hex(16)}"
        session_name = request.query.get("session", "")
        try:
            session = await app[TMUX_KEY].get_session(session_name)
        except TmuxError as error:
            return json_error(str(error), 404)

        expected_identity = request.query.get("identity")
        if expected_identity is not None and expected_identity != (
            f"{session.id}:{session.created}:{session.server_started}:{session.server_pid}"
        ):
            return json_error("terminal session identity changed; reopen the terminal panel", 409)

        cols, rows = clamp_size(
            parse_int(request.query.get("cols"), 100),
            parse_int(request.query.get("rows"), 30),
        )
        ignore_size = request.query.get("ignoreSize", "0") == "1"
        websocket = web.WebSocketResponse(heartbeat=20, max_msg_size=MAX_INPUT_BYTES)
        try:
            await websocket.prepare(request)
        except ConnectionError:
            LOGGER.debug("Terminal WebSocket client disconnected during handshake")
            return web.Response(status=499)

        try:
            bridge = await PtyBridge.attach(
                app[TMUX_KEY].command_prefix,
                session.id,
                cols,
                rows,
                ignore_size=ignore_size or managed_size,
            )
        except Exception as error:
            LOGGER.exception("Failed to attach to tmux session %s", session.name)
            await websocket.send_str(
                json.dumps({"type": "error", "message": str(error)})
            )
            await websocket.close(code=1011)
            return websocket

        try:
            view_token = app[WORKSPACE_VIEWS_KEY].attach(ViewAttachment(
                view_id=viewer, scope=view_scope, group=view_group,
                session=session.name, cols=cols, rows=rows, ignore_size=ignore_size,
                websocket=websocket, bridge=bridge,
                session_id=session.id, managed_size=managed_size,
                size_ignored=ignore_size or managed_size,
            ))
        except PermissionError:
            await websocket.send_json({"type": "viewEvicted"})
            await bridge.close()
            await websocket.close(code=4004)
            return websocket

        async def send_output() -> None:
            while True:
                data = await bridge.read()
                if data is None:
                    break
                await websocket.send_bytes(data)
            if not websocket.closed and not app[WORKSPACE_VIEWS_KEY].is_evicted(viewer):
                await websocket.send_str(
                    json.dumps({"type": "exit", "code": bridge.process.poll()})
                )
                await websocket.close()

        async def close_when_auth_is_revoked() -> None:
            while not websocket.closed:
                await asyncio.sleep(1)
                try:
                    valid = await request_auth_still_valid(request)
                except BlockingWorkUnavailable:
                    await close_for_unavailable_auth()
                    return
                if not valid:
                    await websocket.close(
                        code=4003,
                        message=b"Remembered browser access was revoked",
                    )
                    return

        async def close_for_unavailable_auth() -> None:
            with contextlib.suppress(ConnectionError, TimeoutError):
                async with asyncio.timeout(1):
                    await websocket.close(code=1013, message=b"Authentication temporarily unavailable", drain=False)

        sender = asyncio.create_task(send_output())
        auth_monitor = (
            asyncio.create_task(close_when_auth_is_revoked())
            if auth_store() is not None
            else None
        )
        claude_scroll_continuation: tuple[str, str, float] | None = None
        try:
            # Keep readiness inside cleanup: a browser can disappear while its
            # PTY is attaching, before the first control frame is delivered.
            await app[WORKSPACE_VIEWS_KEY].sync_sizes()
            in_history = False
            if session.active_pane:
                # An earlier visit may have left the pane scrolled back.
                with contextlib.suppress(TmuxError):
                    in_history = await app[TMUX_KEY].pane_in_history(session.active_pane.id)
            await websocket.send_str(json.dumps({
                "type": "ready",
                "session": session.name,
                "paneId": session.active_pane.id if session.active_pane else None,
                "ignoreSize": ignore_size,
                "inHistory": in_history,
            }))
            async for message in websocket:
                if app[WORKSPACE_VIEWS_KEY].is_evicted(viewer):
                    break
                if not await request_auth_still_valid(request):
                    await websocket.close(
                        code=4003,
                        message=b"Remembered browser access was revoked",
                    )
                    break
                if message.type == WSMsgType.BINARY:
                    claude_scroll_continuation = None
                    if len(message.data) <= MAX_INPUT_BYTES:
                        await bridge.write(message.data)
                elif message.type == WSMsgType.TEXT:
                    try:
                        payload = json.loads(message.data)
                    except (json.JSONDecodeError, TypeError):
                        claude_scroll_continuation = None
                        continue
                    if not isinstance(payload, dict):
                        claude_scroll_continuation = None
                        continue
                    if payload.get("type") != "applicationScroll" or payload.get("profile") != "claude":
                        claude_scroll_continuation = None
                    if payload.get("type") == "resize":
                        resized_cols, resized_rows = clamp_size(
                            parse_int(str(payload.get("cols", "")), cols),
                            parse_int(str(payload.get("rows", "")), rows),
                        )
                        bridge.resize(resized_cols, resized_rows)
                        app[WORKSPACE_VIEWS_KEY].resize(view_token, resized_cols, resized_rows)
                    elif payload.get("type") == "viewFocus" and isinstance(payload.get("active"), bool):
                        await app[WORKSPACE_VIEWS_KEY].focus(view_token, payload["active"])
                    elif payload.get("type") in ("input", "submit"):
                        input_id = payload.get("id")
                        input_data = payload.get("data")
                        if (
                            not isinstance(input_id, str)
                            or not input_id
                            or len(input_id) > 128
                        ):
                            continue

                        accepted = False
                        submitted: SubmittedInput | None = None
                        if isinstance(input_data, str):
                            try:
                                encoded = input_data.encode("utf-8")
                            except UnicodeEncodeError:
                                pass
                            else:
                                if len(encoded) <= MAX_INPUT_BYTES:
                                    if payload["type"] == "input":
                                        accepted = await bridge.write(encoded)
                                    elif encoded and isinstance(terminator := payload.get("terminator"), str):
                                        agent = payload.get("keepPlace")
                                        try:
                                            if isinstance(agent, str):
                                                submitted = await app[TMUX_KEY].submit_keeping_place(
                                                    bridge.client_pid, session.id, encoded, terminator, agent,
                                                )
                                            else:
                                                await app[TMUX_KEY].submit_terminal_input(
                                                    bridge.client_pid, session.id, encoded, terminator,
                                                )
                                        except (TmuxError, ValueError) as error:
                                            LOGGER.debug(
                                                "Staged input failed for client %s: %s",
                                                bridge.client_pid, error,
                                            )
                                        else:
                                            accepted = True
                        receipt = {"type": "inputAck" if accepted else "inputNack", "id": input_id}
                        if submitted is not None:
                            receipt["place"] = (
                                "kept" if submitted.in_history else "pending" if submitted.keeper else "lost"
                            )
                        if not websocket.closed:
                            try:
                                await websocket.send_json(receipt)
                            except (ConnectionError, RuntimeError):
                                break
                        if submitted is not None and submitted.keeper is not None:
                            # Later input waits, so it cannot scroll the agent meanwhile.
                            kept = False
                            with contextlib.suppress(TmuxError):
                                kept = await submitted.keeper.restore()
                            if not kept:
                                LOGGER.info("Could not scroll session %s back to its place", session.name)
                            if not websocket.closed:
                                try:
                                    await websocket.send_json({"type": "placeAck", "id": input_id, "kept": kept})
                                except (ConnectionError, RuntimeError):
                                    break
                    elif payload.get("type") == "applicationScroll":
                        continuation = claude_scroll_continuation
                        claude_scroll_continuation = None
                        scroll_id = payload.get("id")
                        if not isinstance(scroll_id, str) or not scroll_id or len(scroll_id) > 128:
                            continue
                        direction = payload.get("direction")
                        profile = payload.get("profile")
                        grok_live = profile == "grok" and direction == "live"
                        profiles = {"claude": "claude", "codex": "codex", "copilot": "alt-wheel", "grok": "wheel", "wheel": "wheel"}
                        result: dict[str, object] = {
                            "type": "applicationScrollNack",
                            "id": scroll_id,
                            "message": "Invalid application scrolling request.",
                        }
                        if (
                            isinstance(direction, str)
                            and (direction in {"up", "down"} or grok_live)
                            and isinstance(profile, str)
                            and profile in profiles
                        ):
                            try:
                                if grok_live:
                                    scroll_pane = await app[TMUX_KEY].navigate_application_scroll(
                                        bridge.client_pid, session.id, direction, profile,
                                        expected_pane=payload.get("paneId"),
                                    )
                                elif (
                                    profile == "claude"
                                    and continuation is not None
                                    and continuation[0] == direction
                                    and time.monotonic() - continuation[2] < CLAUDE_SCROLL_CONTINUATION_SECONDS
                                ):
                                    scroll_pane = await app[TMUX_KEY].navigate_application_scroll(
                                        bridge.client_pid, session.id, direction, profiles[profile],
                                        expected_pane=continuation[1], verify_movement=False,
                                    )
                                else:
                                    scroll_pane = await app[TMUX_KEY].navigate_application_scroll(
                                        bridge.client_pid, session.id, direction, profiles[profile]
                                    )
                            except (TmuxError, ValueError) as error:
                                LOGGER.debug("Application scrolling failed for client %s: %s", bridge.client_pid, error)
                                result["message"] = (
                                    "Could not return to live output. Check the active Grok pane and try Live again."
                                    if grok_live else
                                    "Codex could not scroll. Use its full-screen conversation or Ctrl+T "
                                    "transcript; inline output uses the tmux controls."
                                    if profile == "codex" else
                                    "The application could not scroll. Its mouse scrolling may be disabled, "
                                    "or the active pane changed."
                                )
                            else:
                                if profile == "claude":
                                    claude_scroll_continuation = (direction, scroll_pane, time.monotonic())
                                result = {
                                    "type": "applicationScrollAck", "id": scroll_id,
                                    "paneId": scroll_pane,
                                }
                        if not websocket.closed:
                            try:
                                await websocket.send_json(result)
                            except (ConnectionError, RuntimeError):
                                break
                    elif payload.get("type") == "history":
                        action = payload.get("action")
                        reply: dict[str, object] = {"type": "historyNack", "action": action}
                        if (
                            isinstance(action, str)
                            and action in TERMINAL_HISTORY_ACTIONS
                        ):
                            try:
                                in_history = await app[TMUX_KEY].navigate_history(
                                    bridge.client_pid,
                                    session.id,
                                    action,
                                )
                            except (TmuxError, ValueError) as error:
                                LOGGER.debug(
                                    "Terminal history action %r failed for client %s: %s",
                                    action,
                                    bridge.client_pid,
                                    error,
                                )
                            else:
                                reply = {"type": "historyAck", "action": action, "inHistory": in_history}
                        if not websocket.closed:
                            try:
                                await websocket.send_json(reply)
                            except (ConnectionError, RuntimeError):
                                break
                elif message.type in (WSMsgType.CLOSE, WSMsgType.ERROR):
                    break
        except BlockingWorkUnavailable:
            await close_for_unavailable_auth()
        finally:
            app[WORKSPACE_VIEWS_KEY].detach(view_token)
            try:
                if auth_monitor is not None:
                    auth_monitor.cancel()
                    await asyncio.gather(auth_monitor, return_exceptions=True)
            finally:
                try:
                    await _close_terminal_bridge(sender, bridge)
                finally:
                    await app[WORKSPACE_VIEWS_KEY].sync_sizes()
        return websocket

    async def redirect_to_base_root(request: web.Request) -> web.StreamResponse:
        query = (
            f"?{request.rel_url.raw_query_string}"
            if request.rel_url.raw_query_string
            else ""
        )
        return web.Response(status=302, headers={"Location": f"{prefix}/{query}"})

    async def spa(request: web.Request) -> web.StreamResponse:
        tail = request.match_info.get("tail", "")
        if tail == "api" or tail.startswith("api/"):
            return json_error("not found", 404)
        index = DIST / "index.html"
        if not index.exists():
            return web.Response(
                text="Muxdeck frontend is not built. Run `npm install && npm run build`.",
                status=503,
            )
        # An older dashboard can become a session via pushState, then pair
        # with a different frontend in a newly opened window. Revalidate
        # the document on navigation. The assets have content-based names.
        return web.FileResponse(index, headers={"Cache-Control": "private, no-cache"})

    app.router.add_get(f"{prefix}/login", login_page)
    app.router.add_post(f"{prefix}/login", login_form)
    app.router.add_post(f"{prefix}/api/auth/login", api_login)
    app.router.add_get(f"{prefix}/api/auth/session", auth_session)
    app.router.add_post(f"{prefix}/api/auth/logout", api_logout)
    app.router.add_get(f"{prefix}/account", account_page)
    app.router.add_post(
        f"{prefix}/account/devices/{{device_id}}/revoke",
        revoke_auth_device,
    )
    app.router.add_post(f"{prefix}/logout", logout)
    # aiohttp's default dynamic-segment pattern excludes literal braces, even
    # though they are valid tmux session-name characters. Keep the segment
    # slash-bounded while accepting every name allowed by our validators.
    session_segment = "{session:[^/]+}"

    app.router.add_get(f"{prefix}/api/health", health)
    app.router.add_get(f"{prefix}/api/session-control/diagnostics", session_control_diagnostics)
    app.router.add_post(f"{prefix}/api/workspace-views/snapshot", workspace_view_snapshot)
    app.router.add_post(f"{prefix}/api/workspace-views/{{view_id}}/evict", evict_workspace_view)
    app.router.add_post(f"{prefix}/api/workspace-views/{{view_id}}/resume", resume_workspace_view)
    register_work_link_routes(app, prefix, app[WORK_LINKS_KEY], app[TMUX_KEY],
                              app[SESSION_REGISTRY_KEY], app[SESSION_RENAME_LOCK_KEY])
    register_note_capture_routes(app, prefix, app[NOTE_CAPTURES_KEY],
                                 app[TMUX_KEY], app[SESSION_RENAME_LOCK_KEY], run_blocking=io_work.run)
    register_fold_recovery_routes(
        app, prefix, tmux=app[TMUX_KEY], registry=app[SESSION_REGISTRY_KEY],
        workspaces=app[WORKSPACES_KEY], references=app[AGENT_REFERENCES_KEY],
        reference_recovery=app[AGENT_RECOVERY_KEY], transcripts=app[AGENT_TRANSCRIPTS_KEY],
        titles=app[TITLES_KEY], scrollback=app[SCROLLBACK_RECORDER_KEY],
        session_lock=app[SESSION_RENAME_LOCK_KEY], record_created=record_created_session,
        notify_sessions=app[SESSION_STREAM_BROKER_KEY].notify_change, run_blocking=run_transcript,
    )
    app.router.add_get(f"{prefix}/api/capabilities", api_capabilities)
    app.router.add_get(f"{prefix}/api/host-metrics", host_metrics_snapshot)
    app.router.add_get(f"{prefix}/api/sessions", sessions)
    app.router.add_post(f"{prefix}/api/sessions", create_session)
    app.router.add_get(f"{prefix}/api/sessions/{session_segment}/snapshot", live_session_snapshot)
    app.router.add_post(f"{prefix}/api/sessions/{session_segment}/input", input_session_pane)
    app.router.add_get(f"{prefix}/api/sessions/{session_segment}/capture", capture_session_pane)
    app.router.add_post(f"{prefix}/api/utility-terminal", utility_terminal)
    app.router.add_post(f"{prefix}/api/utility-terminal/release", release_utility_terminal)
    app.router.add_get(f"{prefix}/api/worker-terminal", worker_terminal)
    app.router.add_get(f"{prefix}/api/session-history", list_session_history)
    app.router.add_post(f"{prefix}/api/session-history/close-tab", close_history_tab)
    app.router.add_post(f"{prefix}/api/session-history/{{history_id}}/restore", restore_history_session)
    app.router.add_post(
        f"{prefix}/api/recoverable-sessions/{{recovery_id:[^/]+}}/recreate",
        recreate_session,
    )
    app.router.add_delete(
        f"{prefix}/api/recoverable-sessions/{{recovery_id:[^/]+}}",
        forget_recoverable_session,
    )
    app.router.add_post(
        f"{prefix}/api/recoverable-sessions/{{recovery_id:[^/]+}}/undo-forget",
        undo_forget_recoverable_session,
    )
    app.router.add_post(f"{prefix}/api/sessions/{session_segment}/copy", copy_session)
    app.router.add_post(f"{prefix}/api/sessions/{session_segment}/view-events", record_session_view)
    app.router.add_post(
        f"{prefix}/api/sessions/{session_segment}/attachments",
        upload_session_attachment,
    )
    app.router.add_post(
        f"{prefix}/api/sessions/{session_segment}/images",
        upload_session_attachment,
    )
    app.router.add_get(
        f"{prefix}/api/sessions/{session_segment}/files",
        list_session_files,
    )
    app.router.add_get(
        f"{prefix}/api/sessions/{session_segment}/files/resolve",
        resolve_session_file_target,
    )
    app.router.add_get(
        f"{prefix}/api/sessions/{session_segment}/files/search",
        search_session_files,
    )
    app.router.add_get(
        f"{prefix}/api/sessions/{session_segment}/files/preview",
        preview_session_file,
    )
    app.router.add_get(
        f"{prefix}/api/sessions/{session_segment}/files/image",
        preview_session_file_image,
    )
    app.router.add_get(
        f"{prefix}/api/sessions/{session_segment}/files/svg",
        preview_session_file_svg,
    )
    app.router.add_get(
        f"{prefix}/api/sessions/{session_segment}/files/pdf",
        preview_session_file_pdf,
    )
    app.router.add_get(
        f"{prefix}/api/sessions/{session_segment}/files/html",
        preview_session_file_html,
    )
    app.router.add_get(
        f"{prefix}/preview/{{token:[A-Za-z0-9_-]{{43}}}}/{{asset_path:.*}}",
        serve_html_preview_asset,
        name=HTML_PREVIEW_ROUTE_NAME,
    )
    app.router.add_get(
        f"{prefix}/api/sessions/{session_segment}/files/download",
        download_session_file,
    )
    app.router.add_post(
        f"{prefix}/api/sessions/{session_segment}/files/clipboard",
        upload_session_file_to_clipboard,
    )
    app.router.add_post(
        f"{prefix}/api/sessions/{session_segment}/files/archive",
        archive_session_file_entries,
    )
    app.router.add_post(
        f"{prefix}/api/sessions/{session_segment}/files/upload",
        upload_session_file,
    )
    app.router.add_post(
        f"{prefix}/api/sessions/{session_segment}/files/create",
        create_session_file_entry,
    )
    app.router.add_post(
        f"{prefix}/api/sessions/{session_segment}/files/move",
        move_session_file_entry,
    )
    app.router.add_post(
        f"{prefix}/api/sessions/{session_segment}/files/copy",
        copy_session_file_entry,
    )
    app.router.add_post(
        f"{prefix}/api/sessions/{session_segment}/files/delete",
        delete_session_file_entry,
    )
    app.router.add_put(
        f"{prefix}/api/sessions/{session_segment}/files/content",
        save_session_file_content,
    )
    app.router.add_delete(f"{prefix}/api/sessions/{session_segment}", terminate_session)
    app.router.add_post(f"{prefix}/api/sessions/{session_segment}/pre-archive", pre_archive_session)
    app.router.add_put(
        f"{prefix}/api/sessions/{session_segment}/end-when-finished", set_session_end_when_finished,
    )
    app.router.add_post(
        f"{prefix}/api/sessions/{session_segment}/attention", update_session_attention,
    )
    app.router.add_put(f"{prefix}/api/session-name", rename_session)
    app.router.add_get(f"{prefix}/api/sessions/stream", sessions_stream)
    app.router.add_get(f"{prefix}/api/callback-sessions/stream", callback_sessions_stream)
    app.router.add_get(f"{prefix}/api/callback-messages", list_callback_messages)
    app.router.add_post(f"{prefix}/api/callback-messages", post_callback_message)
    app.router.add_post(f"{prefix}/api/callback-messages/{{message_id}}/review", review_callback_message)
    app.router.add_put(f"{prefix}/api/callback-sessions/hold", set_callback_session_hold)
    app.router.add_get(
        f"{prefix}/api/sessions/{session_segment}/messages", list_session_messages
    )
    app.router.add_post(
        f"{prefix}/api/sessions/{session_segment}/messages", add_session_message
    )
    app.router.add_patch(
        f"{prefix}/api/sessions/{session_segment}/messages/{{message_id}}",
        update_session_message,
    )
    app.router.add_delete(
        f"{prefix}/api/sessions/{session_segment}/messages/{{message_id}}",
        delete_session_message,
    )
    app.router.add_get(f"{prefix}/api/snippets", list_snippets)
    app.router.add_put(f"{prefix}/api/snippets", replace_snippets)
    app.router.add_get(f"{prefix}/api/shortcuts", list_shortcuts)
    app.router.add_put(f"{prefix}/api/shortcuts", replace_shortcuts)
    app.router.add_get(
        f"{prefix}/api/workspace-quick-links",
        list_common_workspace_quick_links,
    )
    app.router.add_put(
        f"{prefix}/api/workspace-quick-links",
        replace_common_workspace_quick_links,
    )
    app.router.add_get(
        f"{prefix}/api/sessions/{session_segment}/quick-links",
        get_session_quick_links,
    )
    app.router.add_put(
        f"{prefix}/api/sessions/{session_segment}/quick-links",
        replace_session_quick_links,
    )
    register_note_routes(
        app, prefix, store=app[WORKSPACES_KEY], tmux=app[TMUX_KEY],
        rename_lock=app[SESSION_RENAME_LOCK_KEY],
        is_control=lambda request: CONTROL_AUTHORIZATION_REQUEST_KEY in request,
    )
    app.router.add_get(f"{prefix}/api/workspaces", list_workspaces)
    app.router.add_post(f"{prefix}/api/workspaces", create_workspace)
    app.router.add_get(
        f"{prefix}/api/workspaces/{{workspace_id}}/sessions",
        list_workspace_sessions,
    )
    app.router.add_post(
        f"{prefix}/api/workspaces/{{workspace_id}}/sessions",
        add_workspace_sessions,
    )
    app.router.add_put(
        f"{prefix}/api/workspaces/{{workspace_id}}/sessions",
        replace_workspace_sessions,
    )
    app.router.add_post(
        f"{prefix}/api/workspaces/{{workspace_id}}/sessions/move",
        move_workspace_session,
    )
    app.router.add_put(
        f"{prefix}/api/workspaces/{{workspace_id}}/children",
        order_workspace_children,
    )
    app.router.add_delete(
        f"{prefix}/api/workspaces/{{workspace_id}}/sessions",
        remove_workspace_sessions,
    )
    app.router.add_get(
        f"{prefix}/api/callback-sessions",
        list_global_callback_sessions,
    )
    app.router.add_get(f"{prefix}/api/callback-groups", list_callback_groups)
    app.router.add_post(f"{prefix}/api/callback-groups", save_callback_group)
    app.router.add_put(f"{prefix}/api/callback-groups/{{group_id}}", save_callback_group)
    app.router.add_delete(f"{prefix}/api/callback-groups/{{group_id}}", delete_callback_group)
    app.router.add_put(
        f"{prefix}/api/callback-sessions",
        replace_global_callback_sessions,
    )
    app.router.add_post(
        f"{prefix}/api/callback-sessions",
        add_global_callback_sessions,
    )
    app.router.add_delete(
        f"{prefix}/api/callback-sessions",
        remove_global_callback_sessions,
    )
    app.router.add_post(
        f"{prefix}/api/callback-sessions/review",
        review_callback_session,
    )
    app.router.add_get(
        f"{prefix}/api/workspaces/{{workspace_id}}/callback-sessions",
        list_workspace_callback_sessions,
    )
    app.router.add_post(
        f"{prefix}/api/workspaces/{{workspace_id}}/callback-sessions",
        add_workspace_callback_sessions,
    )
    app.router.add_delete(
        f"{prefix}/api/workspaces/{{workspace_id}}/callback-sessions",
        remove_workspace_callback_sessions,
    )
    app.router.add_get(
        f"{prefix}/api/workspaces/{{workspace_id}}/groups",
        list_workspace_groups,
    )
    app.router.add_post(
        f"{prefix}/api/workspaces/{{workspace_id}}/groups",
        create_workspace_group,
    )
    app.router.add_get(
        f"{prefix}/api/workspaces/{{workspace_id}}/groups/{{group_id}}",
        get_workspace_group,
    )
    app.router.add_patch(
        f"{prefix}/api/workspaces/{{workspace_id}}/groups/{{group_id}}",
        update_workspace_group,
    )
    app.router.add_delete(
        f"{prefix}/api/workspaces/{{workspace_id}}/groups/{{group_id}}",
        delete_workspace_group,
    )
    app.router.add_get(
        f"{prefix}/api/workspaces/{{workspace_id}}/pane-layouts",
        list_workspace_pane_layouts,
    )
    app.router.add_post(
        f"{prefix}/api/workspaces/{{workspace_id}}/pane-layouts",
        create_workspace_pane_layout,
    )
    app.router.add_get(
        f"{prefix}/api/workspaces/{{workspace_id}}/pane-layouts/{{layout_id}}",
        get_workspace_pane_layout,
    )
    app.router.add_patch(
        f"{prefix}/api/workspaces/{{workspace_id}}/pane-layouts/{{layout_id}}",
        update_workspace_pane_layout,
    )
    app.router.add_delete(
        f"{prefix}/api/workspaces/{{workspace_id}}/pane-layouts/{{layout_id}}",
        delete_workspace_pane_layout,
    )
    app.router.add_get(
        f"{prefix}/api/workspaces/{{workspace_id}}/separators",
        list_workspace_separators,
    )
    app.router.add_post(
        f"{prefix}/api/workspaces/{{workspace_id}}/separators",
        add_workspace_separator,
    )
    app.router.add_delete(
        f"{prefix}/api/workspaces/{{workspace_id}}/separators",
        remove_workspace_separator,
    )
    app.router.add_get(
        f"{prefix}/api/workspaces/{{workspace_id}}/quick-links",
        get_workspace_quick_links,
    )
    app.router.add_put(
        f"{prefix}/api/workspaces/{{workspace_id}}/quick-links",
        replace_workspace_quick_links,
    )
    app.router.add_get(f"{prefix}/api/workspaces/{{workspace_id}}/stream", workspace_stream)
    app.router.add_get(f"{prefix}/api/workspaces/{{workspace_id}}", get_workspace)
    app.router.add_patch(f"{prefix}/api/workspaces/{{workspace_id}}", update_workspace)
    app.router.add_post(
        f"{prefix}/api/workspaces/{{workspace_id}}/activity",
        record_workspace_activity,
    )
    app.router.add_delete(f"{prefix}/api/workspaces/{{workspace_id}}", delete_workspace)
    app.router.add_put(f"{prefix}/api/session-title", update_session_title)
    app.router.add_put(f"{prefix}/api/session-star", update_session_star)
    app.router.add_put(f"{prefix}/api/session-ignored", update_session_ignored)
    app.router.add_put(
        f"{prefix}/api/session-workspace-pin",
        update_session_workspace_pin,
    )
    app.router.add_post(
        f"{prefix}/api/session-workspace-transfer",
        transfer_session_workspace,
    )
    app.router.add_post(
        f"{prefix}/api/session-workspace-transfer/bulk",
        transfer_sessions_workspace,
    )
    app.router.add_put(f"{prefix}/api/session-tags", update_session_tags)
    app.router.add_put(f"{prefix}/api/session-details", update_session_details)
    app.router.add_post(f"{prefix}/api/panes/{{pane_id}}/history", create_history)
    app.router.add_get(f"{prefix}/api/history/{{snapshot_id}}", history_page)
    app.router.add_get(f"{prefix}/api/panes/{{pane_id}}/saved-scrollback", saved_scrollback)
    app.router.add_get(f"{prefix}/api/session-history/{{history_id}}/saved-scrollback", saved_scrollback)
    app.router.add_get(f"{prefix}/api/panes/{{pane_id}}/agent-transcript", agent_transcript)
    app.router.add_get(f"{prefix}/api/session-history/{{history_id}}/agent-transcript", agent_transcript)
    app.router.add_get(f"{prefix}/api/sessions/{{session}}/submitted-messages", submitted_message_history)
    app.router.add_get(f"{prefix}/api/session-history/{{history_id}}/submitted-messages", submitted_message_history)
    app.router.add_get(f"{prefix}/ws/terminal", terminal)
    if DIST.exists():
        app.router.add_static(f"{prefix}/assets/", DIST / "assets", name="assets")
    if prefix:
        app.router.add_get("/", redirect_to_base_root)
        app.router.add_get(prefix, redirect_to_base_root)
    else:
        app.router.add_get("/", spa)
    app.router.add_get(f"{prefix}/{{tail:.*}}", spa)
    return app


def main() -> None:
    logging.basicConfig(level=os.environ.get("LOG_LEVEL", "INFO"))
    host = os.environ.get("MUXDECK_HOST", "127.0.0.1")
    port = parse_int(os.environ.get("MUXDECK_PORT"), 7683)
    diagnostics = os.environ.get("MUXDECK_DIAGNOSTICS_DIR")
    web.run_app(
        create_app(isolated_history=True, diagnostics_directory=Path(diagnostics) if diagnostics else None),
        host=host, port=port, print=LOGGER.info,
        shutdown_timeout=SERVER_SHUTDOWN_TIMEOUT_SECONDS,
    )


if __name__ == "__main__":
    main()
