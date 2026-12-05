"""Supervised subprocesses for local archive and native history operations."""

from __future__ import annotations

import asyncio
import contextlib
import ctypes
import os
import pickle
import signal
import struct
import sys
import time
from collections.abc import Callable
from functools import lru_cache
from pathlib import Path
from typing import Any, TypeVar, cast

from .blocking_work import BlockingWorkUnavailable
from .scrollback import ScrollbackStore
from .submitted_messages import SubmittedMessageStore

T = TypeVar("T")
FRAME = struct.Struct("!I")
MAX_FRAME = 32 * 1024 * 1024


class HistoryWorker:
    """Run one operation at a time and replace a child whose operation stalls."""

    def __init__(self, name: str, *, timeout: float = 6.0, capacity: int = 8) -> None:
        self._name = name
        self._timeout = timeout
        self._capacity = capacity
        self._lock = asyncio.Lock()
        self._jobs: dict[object, tuple[str, float]] = {}
        self._operation: str | None = None
        self._transport: asyncio.SubprocessTransport | None = None
        self._process: asyncio.subprocess.Process | None = None
        self._retiring: asyncio.subprocess.Process | None = None
        self._closed = False

    async def _start(self) -> asyncio.subprocess.Process:
        if self._retiring is not None and self._retiring.returncode is None:
            raise BlockingWorkUnavailable(f"{self._name} worker is still exiting")
        self._retiring = None
        loop = asyncio.get_running_loop()
        transport, protocol = await loop.subprocess_exec(
            lambda: asyncio.subprocess.SubprocessStreamProtocol(64 * 1024, loop),
            sys.executable, "-m", "tmux_console.history_worker", str(os.getpid()),
            stdin=asyncio.subprocess.PIPE, stdout=asyncio.subprocess.PIPE,
        )
        self._transport = transport
        self._process = asyncio.subprocess.Process(transport, protocol, loop)
        return self._process

    def _abort(self) -> None:
        if self._transport is not None:
            self._transport.close()
            self._retiring = self._process
        self._transport = None
        self._process = None

    async def run(self, function: Callable[..., T], /, *args: Any, **kwargs: Any) -> T:
        if self._closed or len(self._jobs) >= self._capacity:
            raise BlockingWorkUnavailable(f"{self._name} worker is busy")
        key = object()
        name = getattr(function, "__name__", type(function).__name__)
        self._jobs[key] = (name, time.monotonic())
        try:
            async with asyncio.timeout(self._timeout):
                async with self._lock:
                    return await self._exchange(function, args, kwargs, name)
        except TimeoutError as error:
            raise BlockingWorkUnavailable(f"{self._name} work timed out") from error
        finally:
            self._jobs.pop(key, None)

    async def _exchange(
        self, function: Callable[..., T], args: tuple[Any, ...], kwargs: dict[str, Any], name: str,
    ) -> T:
        self._operation = name
        try:
            process = self._process
            if process is not None and process.returncode is not None:
                self._abort()
                process = None
            if process is None:
                process = await self._start()
            assert process.stdin is not None and process.stdout is not None
            data = _encode((function, args, kwargs))
            process.stdin.write(data)
            await process.stdin.drain()
            header = await process.stdout.readexactly(FRAME.size)
            result = pickle.loads(await process.stdout.readexactly(_frame_size(header)))
        except asyncio.CancelledError:
            self._abort()
            raise
        except (OSError, EOFError, asyncio.IncompleteReadError, pickle.PickleError, ValueError) as error:
            self._abort()
            raise BlockingWorkUnavailable(f"{self._name} worker is unavailable") from error
        finally:
            self._operation = None
        succeeded, value = result
        if succeeded:
            return cast(T, value)
        assert isinstance(value, Exception)
        raise value

    def diagnostics(self) -> dict[str, Any]:
        process = self._process or self._retiring
        now = time.monotonic()
        return {
            "pid": process.pid if process else None,
            "operation": self._operation,
            "jobs": [{"name": name, "ageSeconds": round(now - queued, 3)}
                     for name, queued in self._jobs.values()],
        }

    async def close(self) -> None:
        self._closed = True
        process = self._process
        try:
            if process is not None and process.stdin is not None and not self._lock.locked():
                process.stdin.close()
                async with asyncio.timeout(0.5):
                    await process.wait()
        except (OSError, TimeoutError):
            pass
        finally:
            self._abort()


def _frame_size(header: bytes) -> int:
    (size,) = FRAME.unpack(header)
    if not 0 < size <= MAX_FRAME:
        raise ValueError("invalid history worker frame size")
    return int(size)


def _encode(value: Any) -> bytes:
    data = pickle.dumps(value, protocol=pickle.HIGHEST_PROTOCOL)
    if len(data) > MAX_FRAME:
        raise ValueError("history worker frame is too large")
    return FRAME.pack(len(data)) + data


@lru_cache(maxsize=1)
def _submitted_store(path: Path) -> SubmittedMessageStore:
    return SubmittedMessageStore(path)


@lru_cache(maxsize=1)
def _scrollback_store(path: Path) -> ScrollbackStore:
    return ScrollbackStore(path)


def submitted_work(path: Path, method: str, *args: Any, **kwargs: Any) -> Any:
    return getattr(_submitted_store(path), method)(*args, **kwargs)


def scrollback_work(path: Path, method: str, *args: Any, **kwargs: Any) -> Any:
    return getattr(_scrollback_store(path), method)(*args, **kwargs)


def _require_parent(server_pid: int) -> None:
    if sys.platform == "linux":
        # KillMode=process deliberately leaves unrelated descendants alone.
        # This owned worker should die even if the web process is SIGKILLed.
        libc = ctypes.CDLL(None, use_errno=True)
        if libc.prctl(1, signal.SIGKILL, 0, 0, 0) != 0:  # PR_SET_PDEATHSIG
            raise OSError(ctypes.get_errno(), "cannot set history worker parent-death signal")
    if os.getppid() != server_pid:
        raise SystemExit(1)


def main() -> None:
    _require_parent(int(sys.argv[1]))
    source, destination = sys.stdin.buffer, sys.stdout.buffer
    try:
        # Both ends of this private pipe are owned by the Muxdeck process.
        while header := source.read(FRAME.size):
            size = _frame_size(header)
            function, args, kwargs = pickle.loads(source.read(size))
            try:
                reply = _encode((True, function(*args, **kwargs)))
            except Exception as error:  # noqa: BLE001 - preserve operation errors over the private pipe
                reply = _encode((False, error))
            destination.write(reply)
            destination.flush()
    except (BrokenPipeError, OSError, EOFError, ValueError, struct.error):
        pass
    finally:
        for factory in (_submitted_store, _scrollback_store):
            # Connections are process-owned. Their destructors close them when
            # the last reference is dropped after EOF.
            with contextlib.suppress(Exception):
                factory.cache_clear()


if __name__ == "__main__":
    main()
