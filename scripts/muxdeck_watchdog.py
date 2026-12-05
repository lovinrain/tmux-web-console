"""Probe and recover one systemd-managed Muxdeck instance from outside the app."""

from __future__ import annotations

import argparse
import contextlib
import datetime as dt
import fcntl
import json
import os
import re
import signal
import socket
import stat
import subprocess
import tempfile
import time
from http.client import HTTPException
from pathlib import Path
from urllib.error import HTTPError, URLError
from urllib.parse import urlsplit
from urllib.request import HTTPRedirectHandler, ProxyHandler, Request, build_opener

from check_deployment import CheckError, command, process_start_ticks, snapshot

PROBE_SECONDS = 4
CAPTURE_SECONDS = 5
FAILURES_BEFORE_RESTART = 3
RESTARTS_PER_HOUR = 2
PROC = Path("/proc")
BOOT_ID = (PROC / "sys/kernel/random/boot_id").read_text().strip()
SYSTEMCTL = "/usr/bin/systemctl"
DIAGNOSTICS = Path("/run/muxdeck-control")


class ProbeFailed(Exception):
    """The control service could not complete its authenticated probe."""


class ProbeConfigurationError(Exception):
    """Restarting the service would not repair the watchdog's credentials or URL."""


class NoRedirect(HTTPRedirectHandler):
    def redirect_request(self, *args, **kwargs):
        return None


@contextlib.contextmanager
def deadline(seconds):
    def expired(signum, frame):
        raise TimeoutError("deadline expired")

    previous = signal.signal(signal.SIGALRM, expired)
    signal.setitimer(signal.ITIMER_REAL, seconds)
    try:
        yield
    finally:
        signal.setitimer(signal.ITIMER_REAL, 0)
        signal.signal(signal.SIGALRM, previous)


def load_token(path):
    try:
        descriptor = os.open(path, os.O_RDONLY | os.O_NOFOLLOW | os.O_NONBLOCK)
        with os.fdopen(descriptor, "rb") as stream:
            info = os.fstat(stream.fileno())
            if not stat.S_ISREG(info.st_mode) or info.st_uid != os.geteuid() or info.st_mode & 0o077:
                raise ProbeConfigurationError("control token file is not a private regular file")
            value = stream.read(131).strip().decode("ascii")
    except (OSError, UnicodeError) as error:
        raise ProbeConfigurationError("control token file cannot be read") from error
    if not re.fullmatch(r"[a-zA-Z0-9_-]{32,128}", value):
        raise ProbeConfigurationError("control token file has an invalid format")
    return value


def probe(base_url, token_path):
    """Exercise auth, mutation health, and inventory within one wall-clock deadline."""
    opener = build_opener(ProxyHandler({}), NoRedirect())
    try:
        with deadline(PROBE_SECONDS):
            token = load_token(token_path)
            for route, expected in (("/api/health", "ok"), ("/api/sessions", "sessions")):
                request = Request(base_url + route, headers={"Authorization": f"Bearer {token}"})
                try:
                    with opener.open(request, timeout=PROBE_SECONDS) as response:
                        if response.status != 200:
                            raise ProbeFailed(f"{route} returned HTTP {response.status}")
                        response_body = response.read(16 * 1024 * 1024 + 1)
                    if len(response_body) > 16 * 1024 * 1024:
                        raise ProbeFailed(f"{route} returned an oversized response")
                    result = json.loads(response_body)
                except HTTPError as error:
                    error.close()
                    if error.code in {401, 403, 404} or 300 <= error.code < 400:
                        raise ProbeConfigurationError(f"{route} returned HTTP {error.code}") from error
                    raise ProbeFailed(f"{route} returned HTTP {error.code}") from error
                except (URLError, OSError, HTTPException, ValueError, RecursionError) as error:
                    raise ProbeFailed(f"{route} timed out or returned an invalid response") from error
                valid = isinstance(result, dict) and (
                    result.get(expected) is True if expected == "ok" else isinstance(result.get(expected), list)
                )
                if not valid:
                    raise ProbeFailed(f"{route} reported unhealthy")
    except TimeoutError as error:
        raise ProbeFailed("authenticated control probe exceeded its deadline") from error


def identity(service):
    value = command([SYSTEMCTL, "show", service, "-p", "MainPID", "-p", "ActiveState"])
    fields = dict(line.split("=", 1) for line in value.splitlines())
    pid = int(fields.get("MainPID", "0"))
    if fields.get("ActiveState") != "active" or pid <= 0:
        return None
    try:
        return {"pid": pid, "startTicks": process_start_ticks(pid), "bootId": BOOT_ID}
    except (OSError, CheckError):
        return None


def replace_json(path, value):
    with tempfile.NamedTemporaryFile(mode="w", dir=path.parent, delete=False) as out:
        temporary = Path(out.name)
        try:
            json.dump(value, out)
            out.write("\n")
            out.flush()
            os.fsync(out.fileno())
            temporary.replace(path)
        finally:
            temporary.unlink(missing_ok=True)


def utc_now():
    return dt.datetime.now(dt.UTC).isoformat(timespec="seconds")


def audit(directory, message, *, notice_url=None):
    record = {"at": utc_now(), "message": message}
    with (directory / "events.jsonl").open("a") as out:
        out.write(json.dumps(record) + "\n")
    if notice_url is not None:
        with tempfile.NamedTemporaryFile(
            mode="w", dir=directory / "notices", prefix="muxdeck-", suffix=".txt", delete=False,
        ) as out:
            out.write(f"{record['at']} {message}\n")
        print(f"<1>{message}", flush=True)
        try:
            with deadline(3), build_opener(ProxyHandler({}), NoRedirect()).open(
                Request(notice_url, data=message.encode(), headers={
                    "Title": "Muxdeck watchdog", "Priority": "high", "Content-Type": "text/plain; charset=utf-8",
                }), timeout=3,
            ):
                return
        except (URLError, OSError, HTTPException, ValueError):
            print("<1>Muxdeck watchdog notice delivery failed. The private notice is available locally.", flush=True)
    else:
        print(message, flush=True)


def capture(service, target, destination):
    """Read kernel and service metadata for the exact failing process."""
    with (destination / "identity.json").open("x") as out:
        json.dump(target, out)
        out.write("\n")
    pid = target["pid"]
    process = PROC / str(pid)
    try:
        with deadline(CAPTURE_SECONDS):
            if identity(service) != target:
                return
            for name in ("maps", "status", "cgroup"):
                with contextlib.suppress(OSError), (process / name).open("rb") as source:
                    (destination / name).write_bytes(source.read(2 * 1024 * 1024))
            threads = {}
            for task in (process / "task").iterdir():
                fields = {}
                for name in ("comm", "syscall", "wchan"):
                    try:
                        fields[name] = (task / name).read_text().strip()
                    except OSError as error:
                        fields[name] = f"unavailable ({error.errno})"
                threads[task.name] = fields
            (destination / "threads.json").write_text(json.dumps(threads, indent=2) + "\n")
            if service == "muxdeck.service":
                capture_registered_diagnostics(target, destination)
            with (destination / "journal.txt").open("xb") as out, contextlib.suppress(subprocess.TimeoutExpired):
                subprocess.run(
                    ["/usr/bin/journalctl", "--unit", service, "--since", "-15 minutes",
                     "--lines", "1000", "--no-pager", "--output", "short-iso-precise"],
                    stdout=out, stderr=subprocess.STDOUT, timeout=2, check=False,
                )
    except (OSError, CheckError, TimeoutError) as error:
        (destination / "capture-status.txt").write_text(f"Partial capture ({type(error).__name__})\n")


def capture_registered_diagnostics(target, destination):
    """Signal only a matching build that explicitly published its installed handler."""
    if not hasattr(os, "pidfd_open") or not hasattr(signal, "pidfd_send_signal"):
        return
    pid = target["pid"]
    try:
        if json.loads((DIAGNOSTICS / "diagnostics.json").read_text()) != target:
            return
        descriptor = os.pidfd_open(pid)
        try:
            if process_start_ticks(pid) != target["startTicks"]:
                return
            threads = DIAGNOSTICS / f"threads-{pid}.log"
            offset = threads.stat().st_size
            signal.pidfd_send_signal(descriptor, signal.SIGUSR1)
            with socket.socket(socket.AF_UNIX) as client:
                client.settimeout(0.25)
                try:
                    client.connect(str(DIAGNOSTICS / f"tasks-{pid}.sock"))
                    with client.makefile("rb") as source:
                        (destination / "tasks.json").write_bytes(source.read(1024 * 1024))
                except OSError:
                    pass
            for _ in range(5):
                if threads.stat().st_size > offset:
                    break
                time.sleep(0.05)
            with threads.open("rb") as source:
                source.seek(offset)
                (destination / "python-stacks.txt").write_bytes(source.read(1024 * 1024))
        finally:
            os.close(descriptor)
    except (OSError, ValueError, CheckError):
        pass


def restart_attempt():
    return {"at": time.time(), "bootId": BOOT_ID, "bootSeconds": time.clock_gettime(time.CLOCK_BOOTTIME)}


def recent_attempts(attempts):
    now = restart_attempt()
    return [
        item for item in attempts
        if (now["bootSeconds"] - item["bootSeconds"] if item["bootId"] == now["bootId"]
            else now["at"] - item["at"]) < 3600
    ]


def check(service, timer, url, token, directory, notice_url):
    state_file = directory / "state.json"
    try:
        state = json.loads(state_file.read_text())
    except FileNotFoundError:
        state = {"attempts": [], "failures": 0}
    if state.get("suspended"):
        return
    target = identity(service)
    target_changed = state.get("target") != target
    if target_changed:
        state.update(target=target, failures=0)
    if target is None:
        if target_changed:
            replace_json(state_file, state)
        return
    try:
        probe(url, token)
    except ProbeConfigurationError as error:
        if state.get("configurationError") != str(error):
            state.update(failures=0, configurationError=str(error))
            replace_json(state_file, state)
            audit(directory, f"Watchdog probe configuration needs attention ({error})", notice_url=notice_url)
        return
    except ProbeFailed as error:
        state.pop("configurationError", None)
        if identity(service) != target:
            state.update(target=None, failures=0)
            replace_json(state_file, state)
            return
        state["failures"] += 1
        replace_json(state_file, state)
        audit(directory, f"PID {target['pid']} probe failed ({state['failures']} consecutive): {error}")
    else:
        previously_failed = state["failures"] or state.get("configurationError")
        state.pop("configurationError", None)
        state["failures"] = 0
        if previously_failed or target_changed:
            replace_json(state_file, state)
            audit(directory, f"PID {target['pid']} passed authenticated health and inventory")
        return
    if state["failures"] < FAILURES_BEFORE_RESTART:
        return

    stamp = dt.datetime.now(dt.UTC).strftime("%Y%m%dT%H%M%SZ")
    destination = Path(tempfile.mkdtemp(prefix=f"{stamp}-{target['pid']}-", dir=directory / "incidents"))
    capture(service, target, destination)
    state["attempts"] = recent_attempts(state["attempts"])
    if len(state["attempts"]) >= RESTARTS_PER_HOUR:
        state["suspended"] = True
        replace_json(state_file, state)
        audit(directory, f"Watchdog suspended after two restart attempts in one hour. "
                         f"PID {target['pid']} still fails probes. Evidence {destination}", notice_url=notice_url)
        return
    try:
        # The shared checker verifies KillMode, tmux cgroup, ownership and socket.
        with deadline(5):
            before = snapshot(service)
        if before["mainPid"] != target["pid"] or identity(service) != target:
            audit(directory, f"PID changed during watchdog capture. Evidence {destination}")
            return
        if command([SYSTEMCTL, "is-active", timer]) != "active":
            raise CheckError("watchdog timer is inactive")
        try:
            probe(url, token)
        except ProbeFailed:
            pass
        else:
            state["failures"] = 0
            replace_json(state_file, state)
            audit(directory, f"PID {target['pid']} recovered before restart. Evidence {destination}")
            return
        if identity(service) != target or command([SYSTEMCTL, "is-active", timer]) != "active":
            raise CheckError("service identity or timer state changed")
    except (CheckError, TimeoutError, ProbeConfigurationError) as error:
        state["suspended"] = True
        replace_json(state_file, state)
        audit(directory, f"Watchdog suspended during restart safety checks ({error}). "
                         f"Evidence {destination}", notice_url=notice_url)
        return

    state["attempts"].append(restart_attempt())
    state["failures"] = 0
    replace_json(state_file, state)  # consume the attempt before asking systemd
    try:
        subprocess.run(
            [SYSTEMCTL, "--job-mode=fail", "restart", service], timeout=25, check=True,
            stdout=subprocess.DEVNULL, stderr=subprocess.DEVNULL,
        )
        result = "systemd completed the restart job"
    except (OSError, subprocess.SubprocessError):
        result = "restart job failed or exceeded its deadline"
    audit(directory, f"Automatic recovery of PID {target['pid']}: {result}. "
                     f"Evidence {destination}", notice_url=notice_url)


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--url", default="http://127.0.0.1:7683/mux")
    parser.add_argument("--token-file", type=Path, default=Path("/root/.config/muxdeck/control-token"))
    parser.add_argument("--state-dir", type=Path, default=Path("/var/lib/muxdeck-watchdog"))
    parser.add_argument("--notice-url-file", type=Path, default=Path("/etc/muxdeck-watchdog/ntfy-url"))
    parser.add_argument("--trial", action="store_true", help="target the disposable test unit only")
    parser.add_argument("--probe-only", action="store_true")
    args = parser.parse_args()
    url = args.url.rstrip("/")
    parts = urlsplit(url)
    if parts.scheme != "http" or parts.hostname != "127.0.0.1" or not parts.port or any(
        (parts.username, parts.password, parts.query, parts.fragment)
    ):
        parser.error("watchdog probes must use an explicit IPv4 loopback HTTP port")
    service = "muxdeck-watchdog-test-target.service" if args.trial else "muxdeck.service"
    timer = "muxdeck-watchdog-trial.timer" if args.trial else "muxdeck-watchdog.timer"
    if args.trial and args.state_dir == Path("/var/lib/muxdeck-watchdog"):
        parser.error("a trial needs a separate private state directory")
    if args.probe_only:
        probe(url, args.token_file)
        print("Authenticated health and inventory passed.")
        return
    with deadline(1):
        notice_url = args.notice_url_file.read_text().strip()
    notice = urlsplit(notice_url)
    if not notice.hostname or not notice.path.strip("/") or any((notice.username, notice.password, notice.fragment)):
        parser.error("notice endpoint must specify an ntfy topic")
    if args.trial:
        if notice.scheme != "http" or notice.hostname != "127.0.0.1":
            parser.error("trial notices must stay on loopback")
    elif notice.scheme != "https":
        parser.error("production notices require HTTPS")
    os.umask(0o077)
    directory = args.state_dir
    directory.mkdir(mode=0o700, parents=True, exist_ok=True)
    for subdir in ("incidents", "notices"):
        (directory / subdir).mkdir(mode=0o700, exist_ok=True)
    with (directory / "monitor.lock").open("a") as lock:
        try:
            fcntl.flock(lock, fcntl.LOCK_EX | fcntl.LOCK_NB)
        except BlockingIOError:
            return
        check(service, timer, url, args.token_file, directory, notice_url)


if __name__ == "__main__":
    main()
