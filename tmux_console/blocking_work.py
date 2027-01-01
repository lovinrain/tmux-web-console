"""Bound synchronous work without sharing the service's default executor."""

from __future__ import annotations

import asyncio
import contextlib
import threading
import time
from collections.abc import Callable
from concurrent.futures import Future
from contextvars import copy_context
from functools import partial
from queue import SimpleQueue
from typing import Any, TypeVar

T = TypeVar("T")


class BlockingWorkUnavailable(RuntimeError):
    """A worker pool is busy or missed its deadline."""


class BlockingWork:
    """Run blocking calls on at most ``capacity`` threads.

    Up to ``backlog`` more calls wait their turn, in order. ``timeout`` covers
    the wait as well as the call.
    """

    def __init__(self, name: str, *, capacity: int, timeout: float, backlog: int = 0) -> None:
        self._name = name
        self._capacity = capacity
        self._backlog = backlog
        self._timeout = timeout
        self._queue: SimpleQueue[Callable[[], None] | None] = SimpleQueue()
        self._jobs: dict[Future[Any], dict[str, Any]] = {}
        self._workers = 0
        self._closed = False

    def _worker(self) -> None:
        while (job := self._queue.get()) is not None:
            job()

    async def run(self, function: Callable[..., T], /, *args: Any, **kwargs: Any) -> T:
        # Expired calls stay queued until a worker skips them. Counting those
        # too refuses new calls at once when every worker is stuck.
        waiting = max(len(self._jobs), self._queue.qsize())
        if self._closed or waiting >= self._capacity + self._backlog:
            raise BlockingWorkUnavailable(f"{self._name} workers are busy")
        if self._workers < self._capacity and self._workers <= len(self._jobs):
            threading.Thread(
                target=self._worker, name=f"muxdeck-{self._name}-{self._workers}", daemon=True,
            ).start()
            self._workers += 1

        future: Future[T] = Future()
        operation = {"name": getattr(function, "__name__", type(function).__name__),
                     "queuedAt": time.monotonic(), "threadId": None}
        self._jobs[future] = operation
        loop = asyncio.get_running_loop()
        function_call = partial(copy_context().run, function, *args, **kwargs)

        def finish(done: Future[T]) -> None:
            with contextlib.suppress(RuntimeError):
                loop.call_soon_threadsafe(self._jobs.pop, done, None)

        # Register before asyncio.wrap_future() so a completed slot is
        # returned before the waiting request can submit its next operation.
        future.add_done_callback(finish)

        def invoke() -> None:
            if future.set_running_or_notify_cancel():
                operation["threadId"] = threading.get_native_id()
                try:
                    future.set_result(function_call())
                except BaseException as error:  # noqa: BLE001 - resolve every submitted future
                    future.set_exception(error)

        self._queue.put(invoke)
        try:
            async with asyncio.timeout(self._timeout):
                return await asyncio.wrap_future(future)
        except TimeoutError as error:
            raise BlockingWorkUnavailable(f"{self._name} work timed out") from error

    def diagnostics(self) -> dict[str, Any]:
        now = time.monotonic()
        return {
            "capacity": self._capacity,
            "backlog": self._backlog,
            "jobs": [
                {"name": job["name"], "threadId": job["threadId"],
                 "ageSeconds": round(now - job["queuedAt"], 3)}
                for job in self._jobs.values()
            ],
        }

    def close(self) -> None:
        if self._closed:
            return
        self._closed = True
        for future in self._jobs:
            future.cancel()
        # Running functions own their resources until they finish. Daemon
        # workers also let the process stop if a native call stays wedged.
        for _ in range(self._workers):
            self._queue.put(None)
