import asyncio
import os
import threading
import time

import pytest
from aiohttp.test_utils import TestClient, TestServer

from tmux_console.app import CONTROL_AUTH_WORK_KEY, CONTROL_TOKEN_KEY, create_app
from tmux_console.blocking_work import BlockingWork, BlockingWorkUnavailable
from tmux_console.history_worker import HistoryWorker, scrollback_work
from tmux_console.tmux import TmuxClient


class EmptyTmux(TmuxClient):
    async def list_sessions(self):
        return []


async def test_auth_deadline_fails_closed_and_shutdown_does_not_join_a_stuck_worker(tmp_path, monkeypatch):
    token_file = tmp_path / "control-token"
    token_file.write_text("test-only-auth-token-0123456789abcdef\n")
    token_file.chmod(0o600)
    application = create_app(tmux=EmptyTmux(), base_path="", control_token_file=token_file)
    application[CONTROL_AUTH_WORK_KEY] = BlockingWork("token-auth", capacity=1, timeout=0.1)
    entered, release = threading.Event(), threading.Event()

    def blocked_verify(_):
        entered.set()
        return release.wait(5)

    monkeypatch.setattr(application[CONTROL_TOKEN_KEY], "verify", blocked_verify)
    header = {"Authorization": "Bearer test-only-auth-token-0123456789abcdef"}
    try:
        async with TestClient(TestServer(application)) as client:
            stalled = asyncio.create_task(client.get("/api/health", headers=header))
            async with asyncio.timeout(1):
                while not entered.is_set():
                    await asyncio.sleep(0.001)
                response = await stalled
            assert response.status == 503
            assert (await response.json())["code"] == "worker_unavailable"
            refused = await client.get("/api/session-control/diagnostics", headers=header)
            assert refused.status == 503
            assert "busy" in (await refused.json())["error"]
            unaffected = await client.get("/api/health")
            assert unaffected.status == 200 and (await unaffected.json())["ok"]
            async with asyncio.timeout(1):
                await client.server.close()
            assert not release.is_set()
    finally:
        release.set()


async def test_history_worker_replaces_timed_out_child_and_keeps_archive_readable(tmp_path):
    worker = HistoryWorker("archive-test", timeout=3.0)
    try:
        first = await worker.run(os.getpid)
        path = tmp_path / "scrollback.sqlite3"
        assert (await worker.run(scrollback_work, path, "read", "empty"))["lines"] == []
        assert path.is_file()
        with pytest.raises(BlockingWorkUnavailable, match="timed out"):
            await worker.run(time.sleep, 10)
        async with asyncio.timeout(5):
            while True:
                try:
                    replacement = await worker.run(os.getpid)
                    break
                except BlockingWorkUnavailable as error:
                    assert "exiting" in str(error)
                    await asyncio.sleep(0.01)
        assert replacement != first
        assert (await worker.run(scrollback_work, path, "read", "empty"))["lines"] == []
    finally:
        await worker.close()
