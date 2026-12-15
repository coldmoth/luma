#!/usr/bin/env python3
"""On-demand LUMA Art-Net preview server for macOS launchd socket activation.

Starts automatically when the browser opens http://localhost:8080 and exits
after all browser tabs disconnect (0 active WebSockets + idle grace period).
"""
from __future__ import annotations

import argparse
import asyncio
import ctypes
import os
import socket
import sys
import time
from pathlib import Path

import uvicorn

ROOT = Path(__file__).resolve().parents[1]
if str(ROOT) not in sys.path:
    sys.path.insert(0, str(ROOT))

from ma2panel.anzhee_import import parse_anzhee_show
from ma2panel.artnet_server import create_artnet_app


def _activate_launchd_sockets(name: str = "Listeners") -> list[socket.socket]:
    if sys.platform != "darwin":
        return []
    libc = ctypes.CDLL("libSystem.B.dylib")
    libc.launch_activate_socket.argtypes = [
        ctypes.c_char_p,
        ctypes.POINTER(ctypes.POINTER(ctypes.c_int)),
        ctypes.POINTER(ctypes.c_size_t),
    ]
    libc.launch_activate_socket.restype = ctypes.c_int
    libc.free.argtypes = [ctypes.c_void_p]

    fds_ptr = ctypes.POINTER(ctypes.c_int)()
    count = ctypes.c_size_t(0)
    err = libc.launch_activate_socket(name.encode("utf-8"), ctypes.byref(fds_ptr), ctypes.byref(count))
    if err != 0 or count.value == 0:
        return []
    try:
        fds = [fds_ptr[i] for i in range(count.value)]
    finally:
        libc.free(fds_ptr)

    sockets: list[socket.socket] = []
    for fd in fds:
        sock = socket.socket(fileno=fd)
        sock.setblocking(False)
        sockets.append(sock)
    return sockets


class _IdleTrackerApp:
    """ASGI wrapper that tracks open WebSockets and HTTP activity."""

    def __init__(self, app):
        self.app = app
        self.active_ws = 0
        self.active_http = 0
        self.saw_ws = False
        self.last_activity = time.monotonic()

    async def __call__(self, scope, receive, send):
        scope_type = scope.get("type")
        if scope_type == "websocket":
            self.active_ws += 1
            self.saw_ws = True
            self.last_activity = time.monotonic()
            try:
                await self.app(scope, receive, send)
            finally:
                self.active_ws = max(0, self.active_ws - 1)
                self.last_activity = time.monotonic()
        elif scope_type == "http":
            self.active_http += 1
            self.last_activity = time.monotonic()
            try:
                await self.app(scope, receive, send)
            finally:
                self.active_http = max(0, self.active_http - 1)
                self.last_activity = time.monotonic()
        else:
            await self.app(scope, receive, send)


class _AutoShutdownServer(uvicorn.Server):
    def __init__(self, config: uvicorn.Config, tracker: _IdleTrackerApp, idle_seconds: float, http_only_idle: float):
        super().__init__(config)
        self._tracker = tracker
        self._idle_seconds = idle_seconds
        self._http_only_idle = http_only_idle
        self._idle_task: asyncio.Task | None = None

    async def startup(self, sockets=None):
        await super().startup(sockets=sockets)
        self._idle_task = asyncio.create_task(self._watch_idle())

    async def shutdown(self, sockets=None):
        if self._idle_task is not None:
            self._idle_task.cancel()
            try:
                await self._idle_task
            except asyncio.CancelledError:
                pass
        await super().shutdown(sockets=sockets)

    async def _watch_idle(self):
        while not self.should_exit:
            await asyncio.sleep(1.0)
            if self._tracker.active_ws == 0 and self._tracker.active_http == 0:
                limit = self._idle_seconds if self._tracker.saw_ws else self._http_only_idle
                if time.monotonic() - self._tracker.last_activity >= limit:
                    self.should_exit = True
                    return


def _load_plan(show_path: Path | None):
    if show_path and show_path.is_file():
        return parse_anzhee_show(show_path, max_scenes=24)
    return None


def main(argv: list[str] | None = None) -> int:
    parser = argparse.ArgumentParser(description="LUMA on-demand localhost preview server")
    parser.add_argument("--port", type=int, default=8080)
    parser.add_argument("--host", default="127.0.0.1")
    parser.add_argument("--idle-seconds", type=float, default=float(os.environ.get("LUMA_IDLE_SECONDS", "15")))
    parser.add_argument("--http-only-idle", type=float, default=float(os.environ.get("LUMA_HTTP_IDLE_SECONDS", "25")))
    parser.add_argument("--show", type=Path, default=Path.home() / "Desktop" / "soboreeeee.pro")
    parser.add_argument("--socket-name", default="Listeners")
    args = parser.parse_args(argv)

    static_dir = (ROOT / "luma-lab" / "dist").resolve()
    plan = _load_plan(args.show)
    app = create_artnet_app(
        plan,
        target_host="127.0.0.1",
        protocol="artnet",
        dry_run=True,
        static_dir=static_dir,
        bind_host=args.host,
    )
    tracker = _IdleTrackerApp(app)
    sockets = _activate_launchd_sockets(args.socket_name)

    if sockets:
        config = uvicorn.Config(tracker, log_level="warning")
    else:
        config = uvicorn.Config(tracker, host=args.host, port=args.port, log_level="warning")

    server = _AutoShutdownServer(config, tracker, args.idle_seconds, args.http_only_idle)
    try:
        asyncio.run(server.serve(sockets=sockets or None))
    finally:
        for sock in sockets:
            try:
                sock.close()
            except OSError:
                pass
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
