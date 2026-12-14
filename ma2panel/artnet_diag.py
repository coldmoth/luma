"""Passive DMX capture and schema-1 diagnostic relay reports."""
from collections import defaultdict
from datetime import datetime, timezone
from itertools import islice
import math
import re
import selectors
import socket
import threading
import time

from .artnet_merge import parse_artdmx_packet
from .diagnostic_relay import Relay
from .diagnostic_upload import PANEL_VERSION_PATTERN, UNKNOWN, UploadError, _uuid


def _utc_now():
    return datetime.now(timezone.utc).isoformat()


def parse_artnet_dmx(data: bytes) -> tuple[int, bytes] | None:
    """Return a one-based universe and a 512-slot frame for a valid ArtDMX datagram."""
    if len(data) < 20 or data[15] & 0x80 or int.from_bytes(data[10:12], "big") < 14:
        return None
    length = int.from_bytes(data[16:18], "big")
    if length % 2 or len(data) != 18 + length:
        return None
    return parse_artdmx_packet(data)


def parse_sacn_dmx(data: bytes) -> tuple[int, bytes] | None:
    """Return a one-based universe and a 512-slot frame for E1.31 level data."""
    if not 126 <= len(data) <= 638 or data[:16] != b"\x00\x10\x00\x00ASC-E1.17\x00\x00\x00":
        return None
    if data[18:22] != b"\x00\x00\x00\x04" or data[40:44] != b"\x00\x00\x00\x02":
        return None
    for start in (16, 38, 115):
        if int.from_bytes(data[start:start + 2], "big") != (0x7000 | (len(data) - start)):
            return None
    if data[117:123] != b"\x02\xa1\x00\x00\x00\x01" or data[125] != 0:
        return None
    universe = int.from_bytes(data[113:115], "big")
    if not 1 <= universe <= 63999 or int.from_bytes(data[123:125], "big") != len(data) - 125:
        return None
    return universe, bytes(data[126:]).ljust(512, b"\x00")


def _nonzero(frame):
    return {str(channel): value for channel, value in enumerate(frame, 1) if value}


def sniff_dmx(seconds: float = 5.0, artnet_port: int = 6454, sacn_port: int = 5568,
              merger=None, deadline_fn=None) -> dict:
    """Listen on UDP without sending packets. A merger contributes its fresh cached frames.

    An optional deadline_fn returns an absolute monotonic deadline to end capture early.
    Packet counts for a shared merger count observed cached frames.
    """
    seconds = float(seconds)
    duration = 5.0 if math.isnan(seconds) else max(0.2, min(15.0, seconds))
    start = time.monotonic()
    stop = start + duration
    errors, latest, seen_merge = [], {}, {}
    sources = defaultdict(lambda: {"universes": set(), "packets": 0})

    def record(protocol, host, universe, frame, seen_at):
        source = sources[host, protocol]
        source["universes"].add(universe)
        source["packets"] += 1
        if universe not in latest or seen_at >= latest[universe][0]:
            latest[universe] = (seen_at, protocol, host, frame)

    def sample_merger():
        now = time.monotonic()
        # Read the cache without draining the owner socket or expiring its entries.
        for aligned, (frame, seen_at, host) in merger._frames.copy().items():
            if now - seen_at > merger.timeout_s or seen_merge.get(aligned) == (seen_at, host, frame):
                continue
            seen_merge[aligned] = (seen_at, host, frame)
            record("artnet", host, aligned + merger.universe_offset, frame, seen_at)

    shared = (merger is not None and merger.enabled and merger.listen_port == artnet_port)
    use_merger = shared and merger._socket is not None
    with selectors.DefaultSelector() as selector:
        for protocol, port, parse in (("artnet", artnet_port, parse_artnet_dmx),
                                      ("sacn", sacn_port, parse_sacn_dmx)):
            if protocol == "artnet" and use_merger:
                continue
            sock = None
            try:
                sock = socket.socket(socket.AF_INET, socket.SOCK_DGRAM)
                sock.bind(("", port))
                sock.setblocking(False)
                selector.register(sock, selectors.EVENT_READ, (protocol, parse))
            except OSError as exc:
                if sock is not None:
                    sock.close()
                if protocol == "artnet" and shared:
                    use_merger = True
                errors.append(f"{protocol}_error: {exc}")

        try:
            while selector.get_map() or use_merger:
                if use_merger:
                    sample_merger()
                deadline = min(stop, deadline_fn()) if deadline_fn is not None else stop
                remaining = deadline - time.monotonic()
                if remaining <= 0:
                    break
                timeout = min(remaining, 0.1) if use_merger or deadline_fn else remaining
                if not selector.get_map():
                    # Windows select() requires at least one socket.
                    time.sleep(timeout)
                    continue
                for key, _ in selector.select(timeout):
                    sock = key.fileobj
                    protocol, parse = key.data
                    try:
                        data, (host, _) = sock.recvfrom(2048)
                    except BlockingIOError:
                        continue
                    except OSError as exc:
                        errors.append(f"{protocol}_error: {exc}")
                        selector.unregister(sock)
                        sock.close()
                        continue
                    if parsed := parse(data):
                        record(protocol, host, *parsed, time.monotonic())
        finally:
            for key in list(selector.get_map().values()):
                selector.unregister(key.fileobj)
                key.fileobj.close()

    universes = {}
    for universe, (_, protocol, host, frame) in sorted(latest.items()):
        channels = _nonzero(frame)
        universes[str(universe)] = {"protocol": protocol, "source": host,
                                    "nonzero": channels, "nonzero_count": len(channels)}
    return {
        "duration_s": round(time.monotonic() - start, 3),
        "captured_at": _utc_now(),
        "packets": sum(source["packets"] for source in sources.values()),
        "sources": [{"ip": host, "protocol": protocol, "universes": sorted(source["universes"]),
                     "packets": source["packets"]} for (host, protocol), source in sorted(sources.items())],
        "universes": universes,
        "errors": errors,
    }


_SECRET_RE = re.compile(
    r"(?i)(?:bearer\s+[A-Za-z0-9._\-+/=]{6,}|(?:token|password|passwd|pwd|secret|api[_-]?key|auth)\s*[:=]\s*\S+|gh[pousr]_[A-Za-z0-9_]{8,}|github_pat_[A-Za-z0-9_]{8,})"
)
_PATH_RE = re.compile(r"(?:/(?:Users|home)/[^/\s'\"]+|(?i:[A-Z]:\\Users\\[^\\\s'\"]+))")
_IPV4_RE = re.compile(r"\b(\d{1,3}(?:\.\d{1,3}){3})\b")


def _is_lan_or_artnet_ip(ip: str) -> bool:
    parts = ip.split(".")
    if len(parts) != 4 or not all(p.isdigit() and 0 <= int(p) <= 255 for p in parts):
        return False
    a, b, *_ = (int(p) for p in parts)
    return (
        a in (2, 10, 127)
        or (a == 192 and b == 168)
        or (a == 172 and 16 <= b <= 31)
        or (a == 169 and b == 254)
        or ip == "255.255.255.255"
    )


def _sanitize_ip(value) -> str:
    text = str(value or "").strip()
    if not text or text in ("-", "?"):
        return text or "-"
    if _IPV4_RE.fullmatch(text):
        return text if _is_lan_or_artnet_ip(text) else "<public-ip>"
    return "<redacted-host>"


def _sanitize_text(value) -> str:
    raw = "" if value is None else str(value)
    text = re.sub(r"[\x00-\x1f\x7f]+", " ", raw).strip()
    text = _SECRET_RE.sub("<redacted>", text)
    text = _PATH_RE.sub("<user-path>", text)
    text = _IPV4_RE.sub(lambda m: m.group(1) if _is_lan_or_artnet_ip(m.group(1)) else "<public-ip>", text)
    return text


def _clip(value, limit):
    value = _sanitize_text(value).encode("utf-8", "replace").decode("utf-8")
    return value if len(value) <= limit else value[:limit - 1] + "…"


def _preview(items, limit=3):
    return ",".join(_clip(item, 36) for item in islice(items, limit)) or "-"


def _universe_summary(universes, *, incoming=False):
    summaries = []
    for universe, data in islice(universes.items(), 4):
        if isinstance(data, dict):
            channels = data.get("nonzero", {})
            count = data.get("nonzero_count", len(channels))
        else:
            channels = _nonzero(data)
            count = len(channels)
        pairs = channels.items()
        if incoming:
            pairs = sorted(pairs, key=lambda pair: pair[1], reverse=True)
        summaries.append(f"U{_clip(universe, 8)} {count}nz " +
                         _preview((f"{ch}={val}" for ch, val in pairs), 3))
    return "; ".join(summaries) or "-"


def summarize_artnet_diag(status: dict, plan: dict, sniff: dict | None = None, note: str = "") -> str:
    merge = status.get("merge_in") or {}
    nodes = []
    for node in (status.get("nodes") or [])[:3]:
        nodes.append(f"{_clip(_sanitize_ip(node.get('ip', '?')), 39)} {_clip(node.get('short_name', ''), 23)} "
                     f"out={_preview(node.get('out_universes') or [])} "
                     f"in={_preview(node.get('in_universes') or [])}")
    merge_sources = (_sanitize_ip(src) for src in (merge.get("sources") or []))
    lines = [
        f"[ARTNET] show={_clip(plan.get('show_name') or status.get('show_name') or 'unknown', 48)} "
        f"proto={_clip(status.get('protocol', status.get('proto', '?')), 10)} "
        f"host={_clip(_sanitize_ip(status.get('host') or '-'), 48)} dry_run={bool(status.get('dry_run'))} "
        f"universe_offset={_clip(status.get('universe_offset', 0), 8)} "
        f"error={_clip(status.get('error') or '-', 55)}",
        _clip("ArtPoll: " + ("; ".join(nodes) or "-"), 185),
        _clip(f"merge_in: mode={_clip(merge.get('mode', '-'), 16)} "
              f"rx={_clip(merge.get('packets_received', merge.get('rx', 0)), 12)} "
              f"sources={_preview(merge_sources)}", 110),
        _clip("universes: " + _universe_summary(status.get("universes") or {}), 145),
    ]
    if sniff is not None:
        source_labels = (f"{_sanitize_ip(s['ip'])}/{s['protocol']}" for s in sniff.get("sources", []))
        lines.append(_clip(f"sniff: packets={_clip(sniff.get('packets', 0), 10)} "
                           f"sources={_clip(_preview(source_labels), 78)} "
                           f"{_universe_summary(sniff.get('universes') or {}, incoming=True)}", 190))
        if sniff.get("errors"):
            lines.append(_clip("sniff_errors: " + _preview(sniff["errors"]), 65))
    summary = "\n".join(lines)
    clean_note = _sanitize_text(note)
    if clean_note:
        # Keep a share of the budget for the note even with many sources and universes.
        summary = _clip(summary, 920)
        summary += "\nnote: " + _clip(clean_note, 1000 - len(summary) - len("\nnote: "))
    return _clip(summary, 1000)


def build_artnet_relay_report(status: dict, plan: dict, sniff: dict | None = None,
                              note: str = "", panel_version: str = "unknown") -> dict:
    dry_run = bool(status.get("dry_run"))
    # Schema 1 uses the relay's localized sentinel for all unknown versions.
    if not isinstance(panel_version, str) or not re.fullmatch(PANEL_VERSION_PATTERN, panel_version):
        panel_version = UNKNOWN
    return {
        "schema": 1,
        "mock": dry_run,
        "console_version": UNKNOWN,
        "panel_version": panel_version,
        "counts": {key: min(1_000_000, len(plan.get(key, ()))) for key in ("fixtures", "groups", "scenes")},
        "ma2": UNKNOWN,
        "mode": "test" if dry_run else "full",
        "replies": [],
        "truncated": False,
        "captured_at": _utc_now(),
        "description": summarize_artnet_diag(status, plan, sniff, note),
    }


class ArtNetDiagUploader:
    """Serialize relay submissions and expose the latest result to status readers."""

    def __init__(self):
        self._lock = threading.Lock()
        self._state = dict(ok=True, configured=True, enabled=True, state="idle", report_id=None, number=None, error=None,
                           last_sniff_at=None, sniff_running=False)
        self._sending = False

    def status(self) -> dict:
        with self._lock:
            return self._state.copy()

    def queue(self, report_id: str, report: dict) -> dict:
        _uuid(report_id)
        with self._lock:
            if self._sending:
                raise UploadError("busy")
            self._sending = True
            self._state.update(state="queued", report_id=report_id, number=None, error=None)
        try:
            result = Relay().put(report_id, report)
        except UploadError as exc:
            with self._lock:
                self._state.update(state="rejected", error=exc.code)
        except Exception:
            with self._lock:
                self._state.update(state="rejected", error="network")
        else:
            with self._lock:
                self._state.update(state=result["state"], number=result.get("number"))
        finally:
            with self._lock:
                self._sending = False
                state = self._state.copy()
        return state
