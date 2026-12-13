"""Standalone DMX mixing and IPv4 output. Fixture and engine universes start at one."""
from contextlib import suppress
import json
import math
from pathlib import Path
import socket
import struct
import time
import uuid


ARTNET = b"Art-Net\0"
SCENE_KINDS = {"scene", "layer", "flash"}
DIMMERS = {"dimmer", "dimmer2"}
RGB = ("red", "green", "blue")
INTENSITIES = {*RGB, "white", "amber", "uv"}
ATTRS = {"white": "w", "shutter": "strobe", "strobe": "strobe",
         "pan": "pan", "tilt": "tilt", "focus": "focus", "zoom": "zoom"}


def build_artdmx_packet(universe_0based: int, dmx512: bytes, sequence: int) -> bytes:
    if len(dmx512) != 512 or not 0 <= universe_0based <= 32767 or not 1 <= sequence <= 255:
        raise ValueError("Invalid ArtDMX frame")
    return (ARTNET + struct.pack("<H", 0x5000) + struct.pack(">HBB", 14, sequence, 0)
            + struct.pack("<H", universe_0based) + b"\x02\x00" + bytes(dmx512))


def build_sacn_packet(universe_1based: int, dmx512: bytes, sequence: int, cid: bytes,
                      source_name: str = "LUMA", priority: int = 100) -> bytes:
    if (len(dmx512) != 512 or len(cid) != 16 or not 1 <= universe_1based <= 63999
            or not 0 <= priority <= 200 or not 0 <= sequence <= 255):
        raise ValueError("Invalid sACN frame")
    source = source_name.encode()[:63].decode(errors="ignore").encode()
    root = struct.pack(">HH12sHI16s", 16, 0, b"ASC-E1.17\0\0\0", 0x7000 | 622, 4, cid)
    framing = struct.pack(">HI64sBHBBH", 0x7000 | 600, 2, source, priority, 0, sequence, 0, universe_1based)
    dmp = struct.pack(">HBBHHHB", 0x7000 | 523, 2, 0xa1, 0, 1, 513, 0)
    return root + framing + dmp + bytes(dmx512)


def build_artpoll_packet() -> bytes:
    return ARTNET + b"\x00\x20\x00\x0e\x00\x10"


def parse_artpoll_reply(data: bytes, addr: tuple[str, int]) -> dict | None:
    if len(data) < 207 or not data.startswith(ARTNET + b"\x00\x21"):
        return None

    def name(field):
        return field.partition(b"\0")[0].decode(errors="replace").strip()

    return {"ip": socket.inet_ntoa(data[10:14]) if any(data[10:14]) else addr[0],
            "port": int.from_bytes(data[14:16], "little") or addr[1],
            "short_name": name(data[26:44]), "long_name": name(data[44:108]),
            "num_ports": int.from_bytes(data[172:174], "big"),
            "bind_index": data[211] if len(data) > 211 else 0}


class ArtNetTransport:
    def __init__(self, target_host: str, port: int = 6454, protocol: str = "artnet",
                 fps: float = 35.0, dry_run: bool = False, broadcast: bool = False):
        if protocol not in {"artnet", "sacn", "both"} or not math.isfinite(fps) or fps <= 0:
            raise ValueError("Invalid output protocol or frame rate")
        self.target_host, self.port, self.protocol = target_host, port, protocol
        self.fps, self.dry_run, self.broadcast = fps, dry_run, broadcast
        self.cid = uuid.uuid4().bytes
        self._counter = 0
        self._socket = None

    def send_frame(self, universes: dict[int, bytes]) -> bool:
        if self.dry_run or not universes:
            return True
        try:
            self._send(universes)
        except OSError:
            with suppress(OSError):
                self.close()
            return False
        return True

    def _send(self, universes):
        if self._socket is None:
            self._socket = socket.socket(socket.AF_INET, socket.SOCK_DGRAM)
            if self.broadcast:
                self._socket.setsockopt(socket.SOL_SOCKET, socket.SO_BROADCAST, 1)
            self._socket.setblocking(False)
        # A partial send may have reached some receivers. Retry with a new sequence.
        sequence = self._counter
        self._counter += 1
        for universe, data in universes.items():
            if self.protocol != "sacn":
                packet = build_artdmx_packet(universe - 1, data, sequence % 255 + 1)
                self._socket.sendto(packet, (self.target_host, self.port))
            if self.protocol != "artnet":
                packet = build_sacn_packet(universe, data, sequence % 256, self.cid)
                self._socket.sendto(packet, (self.target_host, 5568))

    def discover_nodes(self, timeout: float = 1.5) -> list[dict]:
        if self.dry_run:
            return []
        nodes = {}
        with socket.socket(socket.AF_INET, socket.SOCK_DGRAM) as poll:
            poll.setsockopt(socket.SOL_SOCKET, socket.SO_BROADCAST, 1)
            poll.bind(("", self.port))
            poll.sendto(build_artpoll_packet(), (self.target_host, self.port))
            deadline = time.monotonic() + timeout
            while (remaining := deadline - time.monotonic()) > 0:
                poll.settimeout(remaining)
                try:
                    node = parse_artpoll_reply(*poll.recvfrom(1024))
                except TimeoutError:
                    break
                if node:
                    nodes[node["ip"], node["bind_index"]] = node
        return list(nodes.values())

    def close(self):
        if self._socket is not None:
            sock, self._socket = self._socket, None
            sock.close()


def number(value, low=0, high=100):
    if type(value) not in (int, float) or not low <= value <= high:
        raise ValueError(f"Expected a number in {low}..{high}")
    return float(value)


def _percent(byte):
    return round(byte * 100 / 255, 2)


def _byte(percent):
    return round(percent * 255 / 100)


def _patch(fixture):
    universe, start = int(fixture["universe"]), int(fixture["address"]) - 1
    channels = fixture["channels"]
    width = int(fixture.get("channel_count", len(channels)))
    if not 1 <= universe <= 63999 or start < 0 or width <= 0 or start + width > 512:
        raise ValueError(f"Invalid patch for fixture {fixture['id']}")
    roles = ["other"] * width
    offsets = [int(ch.get("offset", i)) for i, ch in enumerate(channels)]
    base = 1 if offsets and min(offsets) == 1 and max(offsets) == width else 0
    for offset, ch in zip(offsets, channels):
        if not 0 <= offset - base < width:
            raise ValueError("Invalid channel offset")
        roles[offset - base] = ch.get("role", "other")
    return universe, start, roles, bool(DIMMERS.intersection(roles))


class DMXEngine:
    def __init__(self, plan: dict, state_path: Path | None = None):
        self.state_path = Path(state_path) if state_path else None
        self.plan = json.loads(json.dumps(plan, allow_nan=False))
        self.plan.setdefault("groups", [])
        self.plan.setdefault("scenes", [])
        self.plan.setdefault("scene_fade", 1.0)
        self.fixtures = {int(f["id"]): f for f in self.plan["fixtures"]}
        self.patch = {fid: _patch(f) for fid, f in self.fixtures.items()}
        if len(self.patch) != len(self.plan["fixtures"]):
            raise ValueError("Duplicate fixture ID")
        if self.state_path and self.state_path.exists():
            saved = json.loads(self.state_path.read_text(encoding="utf-8"))
            if saved["show_name"] != self.show_name or saved["patch"] != self.patch_key():
                raise ValueError("State belongs to a different show or patch")
            self.plan.update({k: saved[k] for k in ("groups", "scenes", "scene_fade")})
            for fid, pos in saved["positions"].items():
                self.fixtures[int(fid)].update(pos)
        self.master, self.bpm = 100.0, 120.0
        self.blackout, self.blackout_epoch = False, 1
        self.manual = {}
        self.scene_faders, self.scene_targets, self.scene_running = {}, {}, {}
        self.flashing = {}
        self._order = 0
        self._manual_order, self._scene_order, self._flash_order = {}, {}, {}
        self._ramps = {}
        self.scenes = {}
        for scene in self.plan["scenes"]:
            self._register(scene)

    @property
    def show_name(self):
        return self.plan.get("show_name") or self.plan.get("show") or "LUMA"

    def patch_key(self):
        return {str(fid): [universe, start, roles] for fid, (universe, start, roles, _) in self.patch.items()}

    def save(self):
        if not self.state_path:
            return
        state = {k: self.plan[k] for k in ("groups", "scenes", "scene_fade")}
        state.update(show_name=self.show_name, patch=self.patch_key(),
                     positions={str(fid): {k: f[k] for k in ("x", "y", "z", "rot") if k in f}
                                for fid, f in self.fixtures.items()})
        self.state_path.parent.mkdir(parents=True, exist_ok=True)
        temp = self.state_path.with_name(f".{self.state_path.name}.{uuid.uuid4().hex}.tmp")
        try:
            temp.write_text(json.dumps(state, ensure_ascii=False, allow_nan=False), encoding="utf-8")
            temp.replace(self.state_path)
        finally:
            temp.unlink(missing_ok=True)

    def _register(self, scene):
        sid = str(scene["id"])
        if sid in self.scenes:
            raise ValueError("Duplicate scene ID")
        for fid, data in scene["dmx_channels"].items():
            if len(data) != len(self.patch[int(fid)][2]) or any(type(v) is not int or not 0 <= v <= 255 for v in data):
                raise ValueError(f"Invalid DMX snapshot for fixture {fid}")
        scene["id"] = sid
        scene.setdefault("label", sid)
        scene.setdefault("kind", "scene")
        scene.setdefault("identity", uuid.uuid4().hex)
        self.scenes[sid] = scene
        self.scene_targets[sid] = self.scene_faders[sid] = 0.0
        self.scene_running[sid] = False

    def delete_scene(self, sid):
        scene = self.scenes[sid]
        index = self.plan["scenes"].index(scene)
        self.plan["scenes"].pop(index)
        try:
            self.save()
        except Exception:
            self.plan["scenes"].insert(index, scene)
            raise
        for mapping in (self.scenes, self.scene_targets, self.scene_faders, self.scene_running,
                        self._scene_order, self._flash_order, self.flashing):
            mapping.pop(sid, None)
        self._ramps.pop((sid, "scene"), None)

    def _ramp(self, key, start, target, fade, now):
        self._ramps[key] = (now, fade, start, target)

    def tick(self, now=None):
        now = time.monotonic() if now is None else now
        for sid, expiry in list(self.flashing.items()):
            if now >= expiry:
                self.scene_flash_stop(sid)
        for key, (begin, duration, start, end) in list(self._ramps.items()):
            ident, attr = key
            t = min(1., max(0., (now - begin) / duration)) if duration else 1.
            if t == 1:
                del self._ramps[key]
                value = end
            elif attr == "rgb":
                value = [a + (b - a) * t for a, b in zip(start, end)]
            else:
                value = start + (end - start) * t
            if attr == "scene":
                self.scene_faders[ident] = value
                self.scene_running[ident] = value > 0 or end > 0
            else:
                self.manual[ident][attr] = value

    def _level(self, sid, level, fade, now, activate):
        now = time.monotonic() if now is None else now
        level, fade = number(level), number(fade, 0, 3600)
        self.tick(now)
        start = self.scene_faders[sid]
        if level and (activate or not start):
            self._order += 1
            self._scene_order[sid] = self._order
        self.scene_targets[sid] = level
        self._ramp((sid, "scene"), start, level, fade, now)
        self.tick(now)

    def scene_go(self, sid, fade=None, now=None):
        if fade is None:
            fade = self.scenes[sid].get("fade_s")
        self._level(sid, 100, self.plan["scene_fade"] if fade is None else fade, now, True)

    def scene_off(self, sid, fade=None, now=None):
        self._level(sid, 0, self.plan["scene_fade"] if fade is None else fade, now, False)

    def scene_fader(self, sid, level, now=None):
        self._level(sid, level, 0, now, False)

    def set_blackout(self, active: bool):
        if active:
            self.flashing.clear()
            self._flash_order.clear()
        if active != self.blackout:
            self.blackout = active
            self.blackout_epoch += 1

    def scene_flash_start(self, sid, now=None):
        if self.blackout:
            raise ValueError("Flash disabled during blackout")
        if sid not in self.scenes:
            raise ValueError("Unknown scene")
        self._order += 1
        self._flash_order[sid] = self._order
        self.flashing[sid] = (time.monotonic() if now is None else now) + 3

    def scene_flash_ping(self, sid, now=None):
        if self.blackout:
            return
        now = time.monotonic() if now is None else now
        if self.flashing.get(sid, -1) > now:
            self.flashing[sid] = now + 3

    def scene_flash_stop(self, sid):
        self.flashing.pop(sid, None)
        self._flash_order.pop(sid, None)

    def set_manual(self, ids, attr, value, fade=0, now=None):
        now = time.monotonic() if now is None else now
        fade = number(fade, 0, 3600)
        if attr == "rgb":
            if not isinstance(value, (list, tuple)) or len(value) != 3:
                raise ValueError("Expected RGB triplet")
            value = [number(v) for v in value]
        elif attr in {"dim", *ATTRS.values()}:
            span = {"pan": 270, "tilt": 135}.get(attr)
            value = number(value, -span, span) if span else number(value)
        else:
            raise ValueError("Unknown attribute")
        if not ids or any(fid not in self.fixtures for fid in ids):
            raise ValueError("Select known fixtures")
        self.tick(now)
        current = self._values(self._render(False)) if fade else {}
        self._order += 1
        for fid in ids:
            self.manual.setdefault(fid, {})
            start = current.get(str(fid), {}).get(attr, value)
            self._manual_order[fid, attr] = self._order
            self._ramp((fid, attr), start, value, fade, now)
        self.tick(now)

    def programmer_clear(self):
        self.manual.clear()
        self._manual_order.clear()
        self._ramps = {k: v for k, v in self._ramps.items() if k[1] == "scene"}

    def _render(self, output):
        frames = {u: bytearray(512) for u in {p[0] for p in self.patch.values()}}
        active = []
        for sid, scene in self.scenes.items():
            level = 100 if sid in self.flashing else self.scene_faders[sid]
            if level > 0:
                order = self._flash_order.get(sid, self._scene_order.get(sid, 0))
                active.append((order, level / 100, scene["dmx_channels"]))
        active.sort(key=lambda item: item[0])
        master = (0 if self.blackout else self.master / 100) if output else 1
        for fid, (universe, start, roles, has_dim) in self.patch.items():
            manual = self.manual.get(fid, {})
            key = str(fid)
            layers = [(order, scale, data[key]) for order, scale, data in active if key in data]
            order, level, raw = layers[-1] if layers else (-1, 1, None)
            for i, role in enumerate(roles):
                if role in DIMMERS:
                    htp = max((data[i] * scale for _, scale, data in layers), default=0)
                    value = max(htp, manual.get("dim", 0) * 255 / 100) * master
                else:
                    value = raw[i] if raw else 0
                    attr = "rgb" if role in RGB else ATTRS.get(role)
                    override = attr in manual and self._manual_order.get((fid, attr), self._order + 1) > order
                    if override:
                        v = manual[attr]
                        if attr == "rgb":
                            v = v[RGB.index(role)]
                        if attr in ("pan", "tilt"):
                            v = 50 + v * 50 / (270 if attr == "pan" else 135)
                        value = _byte(v)
                    if role in INTENSITIES:
                        if not has_dim:
                            scale = 1 if override else level
                            if "dim" in manual and self._manual_order.get((fid, "dim"), self._order + 1) > order:
                                scale = manual["dim"] / 100
                            value *= scale * master
                        elif output and self.blackout:
                            value = 0
                frames[universe][start + i] = round(value)
        return frames

    def render_universes(self, now=None) -> dict[int, bytearray]:
        if now is not None:
            self.tick(now)
        return self._render(True)

    def _values(self, frames):
        values = {}
        for fid, (universe, start, roles, has_dim) in self.patch.items():
            data = dict(zip(roles, frames[universe][start:start + len(roles)]))
            rgb = [_percent(data.get(k, 0)) for k in RGB]
            dim = max((data.get(k, 0) for k in DIMMERS)) if has_dim else max(data.get(k, 0) for k in INTENSITIES)
            values[str(fid)] = {"dim": _percent(dim), "rgb": rgb, "w": _percent(data.get("white", 0)),
                                "focus": _percent(data.get("focus", 0)), "zoom": _percent(data.get("zoom", 0)),
                                "strobe": _percent(data.get("strobe", data.get("shutter", 0)))}
        return values

    def build_live_values(self, frames=None) -> tuple[dict, dict]:
        values = self._values(frames if frames is not None else self.render_universes())
        meta = {"source": "artnet", "freshness": "fresh", "updated_at": time.time()}
        return values, {"live": meta, "master": meta}

    def capture_scene(self, label: str, scope: str, selected_ids: list[int], kind: str = "scene") -> dict:
        if scope not in {"selected", "all"} or kind not in SCENE_KINDS or not label.strip():
            raise ValueError("Invalid scene")
        ids = selected_ids if scope == "selected" else list(self.fixtures)
        if not ids or any(fid not in self.patch for fid in ids):
            raise ValueError("Select known fixtures")
        # Store playback levels before the output-only grand master and blackout.
        frames = self._render(False)
        values = self._values(frames)
        raw = {}
        for fid in ids:
            universe, start, roles, _ = self.patch[fid]
            raw[str(fid)] = list(frames[universe][start:start + len(roles)])
            # Imported snapshots use byte RGB, while the live LUMA controls use percentages.
            values[str(fid)]["rgb"] = [_byte(v) for v in values[str(fid)]["rgb"]]
        scene = {"id": uuid.uuid4().hex, "identity": uuid.uuid4().hex, "label": label.strip(),
                 "kind": kind, "storage": "local", "exec": None, "fade_s": self.plan["scene_fade"],
                 "snapshot": {k: values[k] for k in raw}, "dmx_channels": raw}
        self.plan["scenes"].append(scene)
        try:
            self.save()
        except Exception:
            self.plan["scenes"].pop()
            raise
        self._register(scene)
        return scene
