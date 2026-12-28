"""Loopback-only macOS integration server with a deliberately cached dashboard."""

import os
import secrets
import subprocess
from pathlib import Path
from tempfile import TemporaryDirectory

from aiohttp import web

from tmux_console.app import create_app
from tmux_console.tmux import TmuxClient
from tmux_console.workspaces import WorkspaceStore


def main() -> None:
    # Never inherit the developer's service paths or default tmux socket.
    for key in list(os.environ):
        if key.startswith("MUXDECK_") or key in {"TMUX", "TMUX_PANE"}:
            del os.environ[key]
    tmux = TmuxClient(socket_name="muxdeck-mac-test-" + secrets.token_hex(8))
    with TemporaryDirectory() as state:
        os.environ["XDG_STATE_HOME"] = state
        sessions = ["native", "second"]
        store = WorkspaceStore(id_factory=lambda: "paired")
        store.create_workspace(name="Saved workspace", tabs=sessions, active_session=sessions[0])

        # Simulate WebKit having stored the dashboard before a deployment.
        # The second window and every session URL use the real, updated app.
        seeded = False

        @web.middleware
        async def warm_cache(request, handler):
            nonlocal seeded
            if not seeded and request.path == "/mux/" and request.method == "GET":
                seeded = True
                return web.FileResponse(
                    Path(__file__).with_name("window-theme.html"),
                    headers={"Cache-Control": "private, max-age=86400"},
                )
            return await handler(request)

        app = create_app(
            tmux=tmux, workspaces=store, base_path="/mux", auth_mode="none",
            trusted_origins=(), file_browser_root=state,
        )
        app.middlewares.insert(0, warm_cache)
        created = []
        try:
            for name in sessions:
                subprocess.run(
                    [*tmux.command_prefix, "-f", "/dev/null", "new-session", "-d",
                     "-s", name, "-c", state, "/bin/bash", "--noprofile", "--norc"],
                    check=True,
                )
                created.append(name)
            web.run_app(app, host="127.0.0.1", port=57484)
        finally:
            for name in created:
                subprocess.run([*tmux.command_prefix, "kill-session", "-t", f"={name}"], check=False)


if __name__ == "__main__":
    main()
