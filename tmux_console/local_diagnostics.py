"""Private process diagnostics independent of the HTTP authentication path."""

from __future__ import annotations

import asyncio
import contextlib
import faulthandler
import json
import os
import signal
import stat
import tempfile
from collections.abc import AsyncIterator, Callable
from pathlib import Path
from typing import Any


@contextlib.asynccontextmanager
async def local_diagnostics(
    directory: Path, payload: Callable[[], dict[str, Any]],
) -> AsyncIterator[None]:
    directory.mkdir(mode=0o700, parents=True, exist_ok=True)
    info = directory.lstat()
    if not stat.S_ISDIR(info.st_mode) or info.st_uid != os.geteuid() or info.st_mode & 0o077:
        raise ValueError("Muxdeck diagnostics directory must be owner-only")
    pid = os.getpid()
    socket_path = directory / f"tasks-{pid}.sock"
    threads_path = directory / f"threads-{pid}.log"
    marker = directory / "diagnostics.json"

    async def serve(_: asyncio.StreamReader, writer: asyncio.StreamWriter) -> None:
        try:
            writer.write(json.dumps(payload()).encode() + b"\n")
            async with asyncio.timeout(0.5):
                await writer.drain()
        except (ConnectionError, TimeoutError):
            pass
        finally:
            writer.close()

    descriptor = os.open(threads_path, os.O_WRONLY | os.O_CREAT | os.O_EXCL, 0o600)
    with os.fdopen(descriptor, "wb", buffering=0) as threads:
        # Withdrawal of the marker must also be safe for a watchdog that has
        # already opened this process's pidfd.
        signal.signal(signal.SIGUSR1, signal.SIG_IGN)
        faulthandler.register(signal.SIGUSR1, file=threads, all_threads=True)
        try:
            socket_path.unlink(missing_ok=True)
            server = await asyncio.start_unix_server(serve, path=socket_path)
            try:
                socket_path.chmod(0o600)
                raw = Path("/proc/self/stat").read_text()
                ticks = int(raw[raw.rindex(")") + 2:].split()[19])
                with tempfile.NamedTemporaryFile(mode="w", dir=directory, delete=False) as out:
                    json.dump({
                        "pid": pid, "startTicks": ticks,
                        "bootId": Path("/proc/sys/kernel/random/boot_id").read_text().strip(),
                    }, out)
                    out.write("\n")
                    out.flush()
                    Path(out.name).replace(marker)
                yield
            finally:
                with contextlib.suppress(OSError, ValueError):
                    if json.loads(marker.read_text()).get("pid") == pid:
                        marker.unlink()
                server.close()
                await server.wait_closed()
                socket_path.unlink(missing_ok=True)
        finally:
            faulthandler.unregister(signal.SIGUSR1)
            threads_path.unlink(missing_ok=True)
