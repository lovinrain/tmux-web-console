import asyncio
import threading
import time

import pytest

from tmux_console.blocking_work import BlockingWork, BlockingWorkUnavailable


async def test_backlog_absorbs_a_burst_in_order_without_extra_workers():
    work = BlockingWork("test", capacity=2, timeout=2, backlog=50)
    lock = threading.Lock()
    active = peak = 0
    started: list[int] = []

    def check(number: int) -> int:
        nonlocal active, peak
        with lock:
            started.append(number)
            active += 1
            peak = max(peak, active)
        time.sleep(0.002)
        with lock:
            active -= 1
        return number

    try:
        results = await asyncio.gather(*(work.run(check, number) for number in range(52)))
        assert results == list(range(52))
        assert peak <= 2
        # Two workers can swap neighbours, but nobody is overtaken by a crowd.
        assert all(abs(position - number) <= 2 for position, number in enumerate(started))
    finally:
        work.close()


async def test_without_a_backlog_a_busy_pool_still_refuses_at_once():
    work = BlockingWork("test", capacity=1, timeout=2)
    release = threading.Event()
    running = asyncio.create_task(work.run(release.wait, 2))
    try:
        await asyncio.sleep(0)
        with pytest.raises(BlockingWorkUnavailable, match="busy"):
            await work.run(int)
    finally:
        release.set()
        assert await running
        work.close()


async def test_stuck_workers_bound_the_wait_and_never_run_expired_work():
    work = BlockingWork("test", capacity=1, timeout=0.1, backlog=2)
    entered, release = threading.Event(), threading.Event()
    ran: list[int] = []

    def stuck() -> None:
        entered.set()
        release.wait(5)

    try:
        first = asyncio.create_task(work.run(stuck))
        while not entered.is_set():
            await asyncio.sleep(0.001)
        began = time.monotonic()
        waiting = [asyncio.create_task(work.run(ran.append, number)) for number in range(3)]
        outcomes = await asyncio.gather(first, *waiting, return_exceptions=True)
        assert time.monotonic() - began < 1
        assert ["timed out" in str(outcome) for outcome in outcomes] == [True, True, True, False]
        assert "busy" in str(outcomes[3])
        # Expired work still fills the queue, so requests do not pile up behind
        # a stuck worker: once it is full, later ones are refused without waiting.
        with pytest.raises(BlockingWorkUnavailable, match="timed out"):
            await work.run(ran.append, 8)
        with pytest.raises(BlockingWorkUnavailable, match="busy"):
            await work.run(ran.append, 9)
        release.set()
        async with asyncio.timeout(2):
            while True:
                try:
                    await work.run(ran.append, 10)
                    break
                except BlockingWorkUnavailable:
                    await asyncio.sleep(0.01)
        assert ran == [10]
    finally:
        release.set()
        work.close()
