"""Bound and observe waits for native-session and metadata mutations."""

from __future__ import annotations

import asyncio
import contextlib
import logging
import time
from collections.abc import AsyncIterator, Awaitable, Callable
from contextvars import ContextVar
from typing import Any, Literal

from aiohttp import web

from .blocking_work import BlockingWorkUnavailable
from .tmux import TmuxError

LOGGER = logging.getLogger("muxdeck")
SESSION_CONTROL_BUSY = "session_control_busy"
SESSION_CONTROL_STATUS_HEADER = "X-Muxdeck-Session-Control"
SESSION_LOCK_WAIT_SECONDS = 3.0
SESSION_LOCK_WARN_SECONDS = 5.0
SLOW_REQUEST_SECONDS = 10.0

_request_operation: ContextVar[str | None] = ContextVar("request_operation", default=None)
_slow_request_timer = web.RequestKey("slow_request_timer", asyncio.TimerHandle)


class SessionControlBusy(Exception):
    """The operation could not enter the session mutation lock."""


@contextlib.asynccontextmanager
async def session_verification() -> AsyncIterator[None]:
    """Bound read-only discovery while a mutation is waiting for its result."""
    try:
        async with asyncio.timeout(5):
            yield
    except TimeoutError as error:
        raise TmuxError("session verification timed out") from error


def task_stack(task: asyncio.Task[Any]) -> list[str]:
    # Task.get_stack() stops at the outermost suspended coroutine. Follow the
    # await chain as well, without including locals, arguments or request data.
    frames: list[str] = []
    awaited: Any = task.get_coro()
    while awaited is not None:
        frame = getattr(awaited, "cr_frame", None) or getattr(awaited, "gi_frame", None)
        if frame is None:
            break
        frames.append(f"{frame.f_code.co_filename}:{frame.f_lineno} {frame.f_code.co_name}")
        awaited = getattr(awaited, "cr_await", None) or getattr(awaited, "gi_yieldfrom", None)
    return frames


class SessionMutationLock(asyncio.Lock):
    def __init__(self) -> None:
        super().__init__()
        self._owner: asyncio.Task[Any] | None = None
        self._operation: str | None = None
        self._acquired_at: float | None = None
        self._started = 0.0
        self._waiter_count = 0
        self._warning: asyncio.TimerHandle | None = None
        self.revision = 0

    def unchanged(self, revision: int) -> bool:
        """Check that an async observation can be committed synchronously."""
        return not self.locked() and self.revision == revision

    @property
    def overdue(self) -> bool:
        return self.locked() and self._held_seconds() >= SESSION_LOCK_WARN_SECONDS

    def _held_seconds(self) -> float:
        return asyncio.get_running_loop().time() - self._started if self.locked() else 0.0

    def diagnostics(self) -> dict[str, Any]:
        owner = self._owner
        return {
            "locked": self.locked(),
            "operation": self._operation,
            "acquiredAt": self._acquired_at,
            "heldSeconds": round(self._held_seconds(), 3),
            "waiters": self._waiter_count,
            "owner": owner.get_name() if owner else None,
            "stack": task_stack(owner) if owner else [],
        }

    def _warn(self) -> None:
        LOGGER.warning("Session mutation lock held too long: %s", self.diagnostics())

    async def acquire(self) -> Literal[True]:
        self._waiter_count += 1
        try:
            async with asyncio.timeout(SESSION_LOCK_WAIT_SECONDS):
                await super().acquire()
        except TimeoutError as error:
            raise SessionControlBusy("session control is busy waiting for the mutation lock") from error
        finally:
            self._waiter_count -= 1
        self.revision += 1
        loop = asyncio.get_running_loop()
        self._owner = asyncio.current_task()
        self._operation = _request_operation.get() or (self._owner.get_name() if self._owner else None)
        self._acquired_at = time.time()
        self._started = loop.time()
        self._warning = loop.call_later(SESSION_LOCK_WARN_SECONDS, self._warn)
        return True

    def release(self) -> None:
        super().release()
        if self._warning is not None:
            self._warning.cancel()
            self._warning = None
        self._owner = None
        self._operation = None
        self._acquired_at = None


@web.middleware
async def session_control_middleware(
    request: web.Request, handler: Callable[[web.Request], Awaitable[web.StreamResponse]],
) -> web.StreamResponse:
    route = request.match_info.route.resource
    operation = f"{request.method} {route.canonical if route is not None else '<unmatched>'}"
    token = _request_operation.set(operation)
    task = asyncio.current_task()

    def warn() -> None:
        LOGGER.warning("Request still waiting for response headers after %.0fs: %s %s",
                       SLOW_REQUEST_SECONDS, operation, task_stack(task) if task else [])

    timer = asyncio.get_running_loop().call_later(SLOW_REQUEST_SECONDS, warn)
    request[_slow_request_timer] = timer
    try:
        return await handler(request)
    except SessionControlBusy as error:
        return web.json_response(
            {"error": str(error), "code": SESSION_CONTROL_BUSY, "retryable": False},
            status=503, headers={
                "Cache-Control": "no-store", "Retry-After": "5",
                SESSION_CONTROL_STATUS_HEADER: "busy",
            },
        )
    except BlockingWorkUnavailable as error:
        return web.json_response(
            {"error": str(error), "code": "worker_unavailable", "retryable": False},
            status=503, headers={"Cache-Control": "no-store", "Retry-After": "2"},
        )
    finally:
        timer.cancel()
        _request_operation.reset(token)


async def stop_slow_request_timer(request: web.Request, _: web.StreamResponse) -> None:
    timer = request.get(_slow_request_timer)
    if timer is not None:
        timer.cancel()
