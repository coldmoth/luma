"""Art-Net In receiver and HTP/LTP merger for simultaneous operation with an Anzhee desk."""
from __future__ import annotations

from contextlib import suppress
import socket
import struct
import time


ARTNET_HEADER = b"Art-Net\0"
MERGE_MODES = {"htp", "ltp_luma", "ltp_external"}


def parse_artdmx_packet(data: bytes) -> tuple[int, bytes] | None:
    """Parse an ArtDMX (OpCode 0x5000) UDP payload into (universe_1based, dmx512)."""
    if not isinstance(data, (bytes, bytearray, memoryview)) or len(data) < 20:
        return None
    raw = bytes(data)
    if not raw.startswith(ARTNET_HEADER):
        return None
    opcode = struct.unpack_from("<H", raw, 8)[0]
    if opcode != 0x5000:
        return None
    universe_0based = struct.unpack_from("<H", raw, 14)[0]
    length = struct.unpack_from(">H", raw, 16)[0]
    if length < 2 or length > 512 or len(raw) < 18 + length:
        return None
    payload = raw[18:18 + length]
    if length < 512:
        payload = payload + bytes(512 - length)
    return universe_0based + 1, payload


def merge_dmx_frames(local_frames: dict[int, bytearray | bytes],
                     external_frames: dict[int, bytes],
                     mode: str = "htp") -> dict[int, bytearray]:
    """Merge LUMA DMX frames with external Art-Net In frames (Anzhee console)."""
    if mode not in MERGE_MODES:
        raise ValueError(f"Invalid merge mode: {mode!r}")
    universes = set(local_frames) | set(external_frames)
    merged: dict[int, bytearray] = {}
    for u in universes:
        loc = local_frames.get(u)
        ext = external_frames.get(u)
        if ext is None:
            merged[u] = bytearray(loc) if loc is not None else bytearray(512)
            continue
        if loc is None:
            merged[u] = bytearray(ext)
            continue
        out = bytearray(512)
        if mode == "htp":
            for i in range(512):
                a, b = loc[i], ext[i]
                out[i] = a if a >= b else b
        elif mode == "ltp_luma":
            for i in range(512):
                a = loc[i]
                out[i] = a if a > 0 else ext[i]
        else:  # ltp_external
            for i in range(512):
                b = ext[i]
                out[i] = b if b > 0 else loc[i]
        merged[u] = out
    return merged


def _local_ipv4_addresses() -> set[str]:
    ips = {"127.0.0.1", "0.0.0.0"}
    with suppress(OSError):
        for info in socket.getaddrinfo(socket.gethostname(), None, socket.AF_INET):
            ips.add(info[4][0])
    with suppress(OSError, AttributeError):
        with socket.socket(socket.AF_INET, socket.SOCK_DGRAM) as s:
            s.connect(("192.0.2.1", 80))
            ips.add(s.getsockname()[0])
    return ips


class ArtNetInMerger:
    """Non-blocking Art-Net In listener that drains incoming packets and merges them."""

    def __init__(self, *, enabled: bool = False, mode: str = "htp",
                 listen_port: int = 6454, timeout_s: float = 3.0,
                 source_filter: str = "", ignore_self: bool = True,
                 universe_offset: int = 0):
        if mode not in MERGE_MODES:
            raise ValueError(f"Invalid merge mode: {mode!r}")
        if type(listen_port) is not int or not 1 <= listen_port <= 65535:
            raise ValueError("Invalid listen port")
        if not 0.2 <= float(timeout_s) <= 60.0:
            raise ValueError("Invalid merge timeout")
        self.enabled = bool(enabled)
        self.mode = mode
        self.listen_port = listen_port
        self.timeout_s = float(timeout_s)
        self.source_filter = str(source_filter or "").strip()
        self.ignore_self = bool(ignore_self)
        self.universe_offset = int(universe_offset)
        self._socket: socket.socket | None = None
        self._local_ips: set[str] = _local_ipv4_addresses() if (self.enabled and ignore_self) else set()
        self._frames: dict[int, tuple[bytes, float, str]] = {}
        self.packets_received = 0
        self.error: str | None = None
        if self.enabled:
            self._open()

    def _open(self):
        self.close()
        self.error = None
        try:
            sock = socket.socket(socket.AF_INET, socket.SOCK_DGRAM)
            with suppress(OSError):
                sock.setsockopt(socket.SOL_SOCKET, socket.SO_REUSEADDR, 1)
            if hasattr(socket, "SO_REUSEPORT"):
                with suppress(OSError):
                    sock.setsockopt(socket.SOL_SOCKET, socket.SO_REUSEPORT, 1)
            sock.bind(("", self.listen_port))
            sock.setblocking(False)
            self._socket = sock
        except OSError as exc:
            self.error = f"Port {self.listen_port} unavailable: {exc}"
            self._socket = None

    def configure(self, *, enabled: bool | None = None, mode: str | None = None,
                  listen_port: int | None = None, timeout_s: float | None = None,
                  source_filter: str | None = None, universe_offset: int | None = None):
        next_enabled = self.enabled if enabled is None else bool(enabled)
        next_mode = self.mode if mode is None else mode
        if next_mode not in MERGE_MODES:
            raise ValueError(f"Invalid merge mode: {next_mode!r}")
        next_port = self.listen_port if listen_port is None else listen_port
        if type(next_port) is not int or not 1 <= next_port <= 65535:
            raise ValueError("Invalid listen port")
        next_timeout = self.timeout_s if timeout_s is None else float(timeout_s)
        if not 0.2 <= next_timeout <= 60.0:
            raise ValueError("Invalid merge timeout")
        next_filter = self.source_filter if source_filter is None else str(source_filter or "").strip()
        next_offset = self.universe_offset if universe_offset is None else int(universe_offset)

        rebind = (next_enabled != self.enabled) or (next_enabled and next_port != self.listen_port)
        self.enabled = next_enabled
        self.mode = next_mode
        self.listen_port = next_port
        self.timeout_s = next_timeout
        self.source_filter = next_filter
        self.universe_offset = next_offset
        if not self.enabled:
            self.close()
            self._frames.clear()
            self.error = None
        elif rebind or self._socket is None:
            self._local_ips = _local_ipv4_addresses() if self.ignore_self else set()
            self._open()

    def ingest_packet(self, data: bytes, sender_ip: str, now: float | None = None) -> bool:
        """Process a single raw ArtDMX packet (also usable directly in tests)."""
        if not self.enabled:
            return False
        if self.ignore_self and sender_ip in self._local_ips:
            return False
        if self.source_filter and sender_ip != self.source_filter:
            return False
        parsed = parse_artdmx_packet(data)
        if parsed is None:
            return False
        universe, dmx = parsed
        # Align incoming universe with LUMA 1-based universe numbering when offset is used.
        aligned_u = universe - self.universe_offset
        if aligned_u < 1:
            return False
        t = time.monotonic() if now is None else now
        self._frames[aligned_u] = (dmx, t, sender_ip)
        self.packets_received += 1
        return True

    def drain(self, now: float | None = None, max_packets: int = 128):
        """Read all pending UDP packets without blocking."""
        if not self.enabled or self._socket is None:
            return
        t = time.monotonic() if now is None else now
        for _ in range(max_packets):
            try:
                data, addr = self._socket.recvfrom(1024)
            except BlockingIOError:
                break
            except OSError as exc:
                self.error = str(exc)
                break
            self.ingest_packet(data, addr[0], now=t)

    def active_frames(self, now: float | None = None) -> dict[int, bytes]:
        if not self.enabled:
            return {}
        t = time.monotonic() if now is None else now
        stale = [u for u, (_, seen_at, _) in self._frames.items() if t - seen_at > self.timeout_s]
        for u in stale:
            del self._frames[u]
        return {u: dmx for u, (dmx, _, _) in self._frames.items()}

    def apply(self, local_frames: dict[int, bytearray], now: float | None = None) -> dict[int, bytearray]:
        if not self.enabled:
            return local_frames
        t = time.monotonic() if now is None else now
        self.drain(now=t)
        ext = self.active_frames(now=t)
        if not ext:
            return local_frames
        return merge_dmx_frames(local_frames, ext, self.mode)

    def status(self, now: float | None = None) -> dict:
        t = time.monotonic() if now is None else now
        ext = self.active_frames(now=t) if self.enabled else {}
        sources = sorted({ip for u, (_, _, ip) in self._frames.items() if u in ext})
        return {
            "enabled": self.enabled,
            "mode": self.mode,
            "listen_port": self.listen_port,
            "timeout_s": self.timeout_s,
            "source_filter": self.source_filter,
            "active": bool(ext),
            "sources": sources,
            "universes": sorted(ext),
            "packets_received": self.packets_received,
            "error": self.error,
        }

    def close(self):
        if self._socket is not None:
            sock, self._socket = self._socket, None
            with suppress(OSError):
                sock.close()
