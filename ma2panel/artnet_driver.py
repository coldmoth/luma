from .color_palette import normalize_custom_colors
"""Standalone DMX mixing and IPv4 output. Fixture and engine universes start at one."""
from contextlib import suppress
import copy
import json
import math
from pathlib import Path
import socket
import struct
from threading import RLock
import time
import uuid


from .artnet_effects import evaluate_effect, validate_effect
from .group_masters import (normalize_group_master_value, compute_fixture_group_multipliers,
                            build_group_masters_map, sanitize_desk_pages)

ARTNET = b"Art-Net\0"
SCENE_KINDS = {"scene", "layer", "flash", "chaser"}
DIMMERS = {"dimmer", "dimmer2"}
RGB = ("red", "green", "blue")
INTENSITIES = {*RGB, "white", "amber", "uv"}
MUTED_ROLES = DIMMERS | INTENSITIES | {"strobe", "shutter"}
_UNSET = object()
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


def parse_artpoll_reply(data: bytes, addr: tuple[str, int], *, include_universes=False) -> dict | None:
    if len(data) < 207 or not data.startswith(ARTNET + b"\x00\x21"):
        return None

    def name(field):
        return field.partition(b"\0")[0].decode(errors="replace").strip()

    node = {"ip": socket.inet_ntoa(data[10:14]) if any(data[10:14]) else addr[0],
            "port": int.from_bytes(data[14:16], "little") or addr[1],
            "short_name": name(data[26:44]), "long_name": name(data[44:108]),
            "num_ports": int.from_bytes(data[172:174], "big"),
            "bind_index": data[211] if len(data) > 211 else 0}
    if include_universes:
        base = (data[18] & 127) << 8 | (data[19] & 15) << 4
        ports = range(min(4, node["num_ports"]))
        node["out_universes"] = [base + (data[190 + i] & 15) for i in ports if data[174 + i] & 128]
        node["in_universes"] = [base + (data[186 + i] & 15) for i in ports if data[174 + i] & 64]
    return node


class ArtNetTransport:
    def __init__(self, target_host: str, port: int = 6454, protocol: str = "artnet",
                 fps: float = 35.0, dry_run: bool = False, broadcast: bool = False,
                 universe_offset: int = 0):
        if protocol not in {"artnet", "sacn", "both"} or not math.isfinite(fps) or fps <= 0:
            raise ValueError("Invalid output protocol or frame rate")
        if type(universe_offset) is not int or not -16 <= universe_offset <= 32767:
            raise ValueError("Invalid universe offset")
        self.target_host, self.port, self.protocol = target_host, port, protocol
        self.fps, self.dry_run, self.broadcast = fps, dry_run, broadcast
        self.universe_offset = universe_offset
        self.cid = uuid.uuid4().bytes
        self._counter = 0
        self._socket = None

    def configure(self, *, target_host: str | None = None, protocol: str | None = None,
                  dry_run: bool | None = None, broadcast: bool | None = None,
                  universe_offset: int | None = None):
        next_host = self.target_host if target_host is None else str(target_host).strip()
        if not next_host:
            raise ValueError("Target host is required")
        next_proto = self.protocol if protocol is None else protocol
        if next_proto not in {"artnet", "sacn", "both"}:
            raise ValueError("Invalid output protocol")
        next_offset = self.universe_offset if universe_offset is None else universe_offset
        if type(next_offset) is not int or not -16 <= next_offset <= 32767:
            raise ValueError("Invalid universe offset")
        next_dry = self.dry_run if dry_run is None else bool(dry_run)
        next_bcast = next_host.endswith(".255") if broadcast is None else bool(broadcast)
        changed_socket = (next_bcast != self.broadcast) or (next_dry and not self.dry_run)
        self.target_host = next_host
        self.protocol = next_proto
        self.dry_run = next_dry
        self.broadcast = next_bcast
        self.universe_offset = next_offset
        if changed_socket:
            with suppress(OSError):
                self.close()

    def send_frame(self, universes: dict[int, bytes]) -> bool:
        if self.dry_run or not universes:
            return True
        try:
            return self._send(universes)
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
        sent = 0
        for universe, data in universes.items():
            if self.protocol != "sacn":
                art_u = universe - 1 + self.universe_offset
                if 0 <= art_u <= 32767:
                    packet = build_artdmx_packet(art_u, data, sequence % 255 + 1)
                    self._socket.sendto(packet, (self.target_host, self.port))
                    sent += 1
            if self.protocol != "artnet":
                sacn_u = universe + self.universe_offset
                if 1 <= sacn_u <= 63999:
                    packet = build_sacn_packet(sacn_u, data, sequence % 256, self.cid)
                    self._socket.sendto(packet, (self.target_host, 5568))
                    sent += 1
        return sent > 0

    def discover_nodes(self, timeout: float = 1.5, *, force: bool = False) -> list[dict]:
        if self.dry_run and not force:
            return []
        nodes = {}
        with socket.socket(socket.AF_INET, socket.SOCK_DGRAM) as poll:
            poll.setsockopt(socket.SOL_SOCKET, socket.SO_BROADCAST, 1)
            with suppress(OSError):
                poll.setsockopt(socket.SOL_SOCKET, socket.SO_REUSEADDR, 1)
            if hasattr(socket, "SO_REUSEPORT"):
                with suppress(OSError):
                    poll.setsockopt(socket.SOL_SOCKET, socket.SO_REUSEPORT, 1)
            try:
                poll.bind(("", self.port))
            except OSError:
                poll.bind(("", 0))
            targets = [self.target_host]
            if force and "255.255.255.255" not in targets:
                targets.append("255.255.255.255")
            pkt = build_artpoll_packet()
            for host in targets:
                with suppress(OSError):
                    poll.sendto(pkt, (host, self.port))
            deadline = time.monotonic() + timeout
            while (remaining := deadline - time.monotonic()) > 0:
                poll.settimeout(remaining)
                try:
                    node = parse_artpoll_reply(*poll.recvfrom(1024), include_universes=True)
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


def _scene_fade_fields(fade_in_s=_UNSET, fade_out_s=_UNSET):
    changes = {}
    if fade_in_s is not _UNSET:
        value = None if fade_in_s is None else number(fade_in_s, 0, 3600)
        # Clear the legacy fallback too so an explicit reset can reach the show default.
        changes.update(fade_in_s=value, fade_s=value)
    if fade_out_s is not _UNSET:
        changes["fade_out_s"] = None if fade_out_s is None else number(fade_out_s, 0, 3600)
    return changes


def _white_amber(rgb, emitters):
    red, green, blue = rgb
    peak = max(red, green, blue)
    if not peak:
        return dict.fromkeys(emitters, 0)
    level = max(1, _byte(peak))
    if len(emitters) == 1:
        return dict.fromkeys(emitters, level)
    amber = round(level * (peak + red - blue) / (2 * peak))
    if red > blue:
        amber = max(amber, level // 2 + 1)
    else:
        amber = min(amber, (level - 1) // 2)
    return {"white": level - amber, "amber": amber}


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
    def save_custom_colors(self, raw):
        colors = normalize_custom_colors(raw, strict=True)
        previous = self.plan.get("custom_colors", [])
        self.plan["custom_colors"] = colors
        try:
            self.save()
        except Exception:
            self.plan["custom_colors"] = previous
            raise
        return colors

    def __init__(self, plan: dict, state_path: Path | None = None):
        self.state_path = Path(state_path) if state_path else None
        self.plan = json.loads(json.dumps(plan, allow_nan=False))
        self.plan.setdefault("groups", [])
        self.plan["desk_pages"] = sanitize_desk_pages(self.plan.get("desk_pages", []))
        self.plan["custom_colors"] = normalize_custom_colors(self.plan.get("custom_colors"))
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
            self.plan["desk_pages"] = sanitize_desk_pages(saved.get("desk_pages", self.plan["desk_pages"]))
            self.plan["custom_colors"] = normalize_custom_colors(saved.get("custom_colors", self.plan["custom_colors"]))
            if "locked_fixtures" in saved:
                self.plan["locked_fixtures"] = saved["locked_fixtures"]
            if "source" in saved:
                self.plan["source"] = saved["source"]
            for fid, pos in saved["positions"].items():
                self.fixtures[int(fid)].update(pos)
        self._group_masters = {}
        self.master, self.bpm = 100.0, 120.0
        self.speed_master = 1.0
        self.beat_phase = 0.0
        self._effect_phase_bias: dict[str, float] = {}
        self.elapsed_s = 0.0
        self._last_tick_now = None
        self._tap_times = []
        self.blackout, self.blackout_epoch = False, 1
        self._manual_lock = RLock()
        self.manual = {}
        self._fixture_test = None
        self._muted: set[str] = set()
        self._locked = self._valid_locks(self.plan, self.patch)
        self.scene_faders, self.scene_targets, self.scene_running = {}, {}, {}
        self.flashing = {}
        self.flash_levels: dict[str, float] = {}
        self._flash_modes: dict[str, str] = {}
        self._order = 0
        self._manual_order, self._scene_order, self._flash_order = {}, {}, {}
        self._ramps = {}
        self._live_effects = {}
        self.scenes = {}
        for scene in self.plan["scenes"]:
            self._register(scene)

    @staticmethod
    def _valid_locks(plan, patch):
        locks = plan.get("locked_fixtures")
        if not isinstance(locks, dict):
            return {}
        return {str(fid): list(locks[str(fid)]) for fid, (_, _, roles, _) in patch.items()
                if str(fid) in locks and isinstance(locks[str(fid)], list)
                and len(locks[str(fid)]) == len(roles)
                and all(type(v) is int and 0 <= v <= 255 for v in locks[str(fid)])}

    def load_plan(self, plan: dict, *, persist: bool = True):
        """Hot-swap the active show plan (patch, 2D layout, groups, scenes, effects)."""
        next_plan = json.loads(json.dumps(plan, allow_nan=False))
        next_plan.setdefault("groups", [])
        next_plan["desk_pages"] = sanitize_desk_pages(next_plan.get("desk_pages", []))
        next_plan["custom_colors"] = normalize_custom_colors(next_plan.get("custom_colors"))
        next_plan.setdefault("scenes", [])
        next_plan.setdefault("scene_fade", 1.0)
        next_fixtures = {int(f["id"]): f for f in next_plan["fixtures"]}
        next_patch = {fid: _patch(f) for fid, f in next_fixtures.items()}
        if len(next_patch) != len(next_plan["fixtures"]):
            raise ValueError("Duplicate fixture ID")
        # Validate all scenes before committing the swap.
        seen_ids = set()
        for scene in next_plan["scenes"]:
            sid = str(scene["id"])
            if sid in seen_ids:
                raise ValueError("Duplicate scene ID")
            seen_ids.add(sid)
            if scene.get("effect") is not None:
                validate_effect(scene["effect"], next_patch, None)
            else:
                for fid, data in scene["dmx_channels"].items():
                    if len(data) != len(next_patch[int(fid)][2]) or any(type(v) is not int or not 0 <= v <= 255 for v in data):
                        raise ValueError(f"Invalid DMX snapshot for fixture {fid}")
            if "effects" in scene:
                if not isinstance(scene["effects"], list):
                    raise ValueError("Invalid effects list")
                scene["effects"] = [validate_effect(effect, next_patch, None) for effect in scene["effects"]]
            if "effect_levels" in scene:
                levels = scene["effect_levels"]
                if not isinstance(levels, list) or len(levels) != len(scene.get("effects", [])):
                    raise ValueError("Invalid effect_levels list")
                scene["effect_levels"] = [number(v, 0, 100) for v in levels]
        self.plan = next_plan
        self.fixtures = next_fixtures
        self.programmer_clear()
        self.patch = next_patch
        self._locked = self._valid_locks(next_plan, next_patch)
        self.scene_faders.clear()
        self.scene_targets.clear()
        self.scene_running.clear()
        self.flashing.clear()
        self.flash_levels.clear()
        self._flash_modes.clear()
        self._scene_order.clear()
        self._flash_order.clear()
        self._ramps.clear()
        self._live_effects.clear()
        self.scenes.clear()
        self.reset_effect_phase()
        for scene in self.plan["scenes"]:
            self._register(scene)
        if persist:
            self.save()

    def export_show(self) -> dict:
        """Return a self-contained portable LUMA show JSON (patch + 2D + groups + scenes + effects)."""
        data = {
            "format": "luma.show.v1",
            "show_name": self.show_name,
            "hall": self.plan.get("hall", {"w": 18, "d": 24, "stage": "top", "stageDepth": 4}),
            "plan": self.plan.get("plan", {}),
            "dmx_map": self.plan.get("dmx_map", {}),
            "scene_fade": self.plan["scene_fade"],
            "locked_fixtures": {k: v.copy() for k, v in self._locked.items()},
            "fixtures": json.loads(json.dumps(self.plan["fixtures"])),
            "groups": json.loads(json.dumps(self.plan["groups"])),
            "desk_pages": json.loads(json.dumps(self.plan.get("desk_pages", []))),
            "custom_colors": list(self.plan.get("custom_colors", [])),
            "scenes": json.loads(json.dumps(self.plan["scenes"])),
        }
        if "source" in self.plan:
            data["source"] = json.loads(json.dumps(self.plan["source"]))
        return data

    @property
    def show_name(self):
        return self.plan.get("show_name") or self.plan.get("show") or "LUMA"

    def patch_key(self):
        return {str(fid): [universe, start, roles] for fid, (universe, start, roles, _) in self.patch.items()}

    def save(self):
        if not self.state_path:
            return
        state = {k: self.plan[k] for k in ("groups", "scenes", "scene_fade")}
        state["desk_pages"] = self.plan.get("desk_pages", [])
        state["custom_colors"] = self.plan.get("custom_colors", [])
        if "source" in self.plan:
            state["source"] = self.plan["source"]
        state["locked_fixtures"] = {k: v.copy() for k, v in self._locked.items()}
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
        if "effects" in scene:
            if not isinstance(scene["effects"], list):
                raise ValueError("Invalid effects list")
            scene["effects"] = [validate_effect(effect, self.patch, None) for effect in scene["effects"]]
        if "effect_levels" in scene:
            levels = scene["effect_levels"]
            if not isinstance(levels, list) or len(levels) != len(scene.get("effects", [])):
                raise ValueError("Invalid effect_levels list")
            scene["effect_levels"] = [number(v, 0, 100) for v in levels]
        if scene.get("effect") is not None:
            scene["effect"] = validate_effect(scene["effect"], self.patch, None)
            scene.setdefault("dmx_channels", {})
            scene.setdefault("snapshot", {})
        else:
            for fid, data in scene["dmx_channels"].items():
                if len(data) != len(self.patch[int(fid)][2]) or any(type(v) is not int or not 0 <= v <= 255 for v in data):
                    raise ValueError(f"Invalid DMX snapshot for fixture {fid}")
        scene["id"] = sid
        scene.setdefault("label", sid)
        scene.setdefault("kind", "chaser" if scene.get("effect") else "scene")
        scene.setdefault("identity", uuid.uuid4().hex)
        self.scenes[sid] = scene
        self.scene_targets[sid] = self.scene_faders[sid] = 0.0
        self.scene_running[sid] = False

    def has_active_effects(self) -> bool:
        for sid, scene in self.scenes.items():
            if (scene.get("effect") is not None or scene.get("effects")) and (sid in self.flashing or self.flash_levels.get(sid, 0) > 0 or self.scene_faders.get(sid, 0) > 0):
                return True
        return False

    def set_speed_master(self, value: float):
        self.speed_master = number(value, 0.1, 4.0)

    def reset_effect_phase(self):
        self.beat_phase = 0.0
        self._effect_phase_bias.clear()

    def _compensate_effect_phase(self, sid: str, old_mult: float, new_mult: float):
        if old_mult > 0 and new_mult > 0 and old_mult != new_mult:
            old_cycles = (self.beat_phase + self._effect_phase_bias.get(sid, 0.0)) * old_mult
            self._effect_phase_bias[sid] = old_cycles / new_mult - self.beat_phase

    def tap_tempo(self, now=None) -> float:
        now = time.monotonic() if now is None else now
        if self._tap_times and now - self._tap_times[-1] > 2.5:
            self._tap_times.clear()
        self._tap_times.append(now)
        if len(self._tap_times) > 6:
            self._tap_times = self._tap_times[-6:]
        if len(self._tap_times) >= 2:
            intervals = [b - a for a, b in zip(self._tap_times, self._tap_times[1:]) if b - a > 0.15]
            if intervals:
                avg = sum(intervals) / len(intervals)
                self.bpm = round(max(30.0, min(300.0, 60.0 / avg)), 1)
        return self.bpm

    def delete_scene(self, sid):
        scene = self.scenes[sid]
        for other_id, other in self.scenes.items():
            if other_id != sid and sid in ((other.get("effect") or {}).get("source_scene_ids") or ()):
                raise ValueError("Scene is used by a chaser")
        index = self.plan["scenes"].index(scene)
        self.plan["scenes"].pop(index)
        try:
            self.save()
        except Exception:
            self.plan["scenes"].insert(index, scene)
            raise
        for mapping in (self.scenes, self.scene_targets, self.scene_faders, self.scene_running,
                        self._scene_order, self._flash_order, self.flashing, self._effect_phase_bias,
                        self._live_effects, self.flash_levels, self._flash_modes):
            mapping.pop(sid, None)
        self._ramps.pop((sid, "scene"), None)
        self._ramps.pop((sid, "flash"), None)

    def _ramp(self, key, start, target, fade, now):
        self._ramps[key] = (now, fade, start, target)

    def tick(self, now=None):
        now = time.monotonic() if now is None else now
        expired = self._fixture_test is not None and now >= self._fixture_test["expires_at"]
        if expired:
            self._fixture_test = None
        if self._last_tick_now is not None:
            dt = max(0.0, now - self._last_tick_now)
            self.elapsed_s += dt
            self.beat_phase += dt * (self.bpm / 60.0) * self.speed_master
        self._last_tick_now = now
        for sid, expiry in list(self.flashing.items()):
            if now >= expiry:
                self.scene_flash_stop(sid, now=now)
        with self._manual_lock:
            self._tick_ramps(now)
        return expired

    def _tick_ramps(self, now):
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
            elif attr == "flash":
                self.flash_levels[ident] = value
                if t == 1 and value <= 0 and ident not in self.flashing:
                    self.flash_levels.pop(ident, None)
                    self._flash_order.pop(ident, None)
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
        scene = self.scenes[sid]
        if fade is None:
            fade = scene.get("fade_in_s")
        if fade is None:
            effect = scene.get("effect")
            if effect and effect.get("type") == "blinder":
                fade = effect.get("attack_s", 0.05)
            else:
                fade = scene.get("fade_s")
        effective_fade = self.plan["scene_fade"] if fade is None else fade
        if (scene.get("effect") or {}).get("type") == "step_chaser" and (
                self.scene_faders.get(sid, 0) <= 0 and self.scene_targets.get(sid, 0) <= 0):
            self.tick(time.monotonic() if now is None else now)
            self._effect_phase_bias[sid] = -self.beat_phase
        if (scene.get("kind") or "scene") == "scene":
            self.tick(time.monotonic() if now is None else now)
            for other_id, other in self.scenes.items():
                if other_id != sid and (other.get("kind") or "scene") == "scene" and (
                    self.scene_faders.get(other_id, 0) > 0 or self.scene_targets.get(other_id, 0) > 0 or other_id in self.flashing or self.flash_levels.get(other_id, 0) > 0
                ):
                    if other_id in self.flashing or self.flash_levels.get(other_id, 0) > 0:
                        self.scene_faders[other_id] = max(self.scene_faders[other_id], self.flash_levels.get(other_id, 0))
                        self._scene_order[other_id] = max(self._scene_order.get(other_id, 0), self._flash_order.get(other_id, 0))
                    self.flashing.pop(other_id, None)
                    self.flash_levels.pop(other_id, None)
                    self._flash_modes.pop(other_id, None)
                    self._ramps.pop((other_id, "flash"), None)
                    self._flash_order.pop(other_id, None)
                    self._level(other_id, 0, effective_fade, now, False)
        self._level(sid, 100, effective_fade, now, True)

    def scene_off(self, sid, fade=None, now=None):
        t = time.monotonic() if now is None else now
        self.tick(t)
        flash_level = self.flash_levels.get(sid, 0)
        if sid in self.flashing or flash_level > 0:
            self.scene_faders[sid] = max(self.scene_faders.get(sid, 0), flash_level)
            self._scene_order[sid] = max(self._scene_order.get(sid, 0), self._flash_order.get(sid, 0))
        self.flashing.pop(sid, None)
        self.flash_levels.pop(sid, None)
        self._flash_modes.pop(sid, None)
        self._ramps.pop((sid, "flash"), None)
        self._flash_order.pop(sid, None)
        if fade is None and self.scene_targets.get(sid) == 0 and (sid, "scene") in self._ramps:
            fade = 0  # repeated Stop while already fading out: snap off
        if fade is None:
            fade = self.scenes[sid].get("fade_out_s")
        if fade is None:
            effect = self.scenes[sid].get("effect")
            if effect and effect.get("type") == "blinder":
                fade = effect.get("release_s", 0.35)
        self._level(sid, 0, self.plan["scene_fade"] if fade is None else fade, t, False)

    def scene_fader(self, sid, level, now=None):
        self._level(sid, level, 0, now, False)

    def set_blackout(self, active: bool):
        if active:
            self.flashing.clear()
            self.flash_levels.clear()
            self._flash_modes.clear()
            self._ramps = {k: v for k, v in self._ramps.items() if k[1] != "flash"}
            self._flash_order.clear()
        if active != self.blackout:
            self.blackout = active
            self.blackout_epoch += 1

    def scene_flash_start(self, sid, now=None, *, mode=None):
        if self.blackout:
            raise ValueError("Flash disabled during blackout")
        if sid not in self.scenes:
            raise ValueError("Unknown scene")
        scene = self.scenes[sid]
        mode = mode if mode is not None else scene.get("flash_mode") or "flash"
        if mode not in {"temp", "flash"}:
            raise ValueError("Invalid flash mode")
        now = time.monotonic() if now is None else now
        self.tick(now)
        self._order += 1
        self._flash_order[sid] = self._order
        self.flashing[sid] = now + 3
        self._flash_modes[sid] = mode
        self._ramps.pop((sid, "flash"), None)
        start = max(self.flash_levels.get(sid, 0.0), self.scene_faders.get(sid, 0.0))
        fade = scene.get("fade_in_s")
        if fade is None:
            fade = scene.get("fade_s")
        if fade is None:
            fade = self.plan["scene_fade"]
        self.flash_levels[sid] = start if mode == "temp" and fade > 0 and start < 100 else 100.0
        if mode == "temp" and fade > 0 and start < 100:
            self._ramp((sid, "flash"), start, 100.0, fade, now)

    def scene_flash_ping(self, sid, now=None):
        if self.blackout:
            return
        now = time.monotonic() if now is None else now
        if self.flashing.get(sid, -1) > now:
            self.flashing[sid] = now + 3

    def scene_flash_stop(self, sid, now=None):
        now = time.monotonic() if now is None else now
        was_flashing = self.flashing.pop(sid, None) is not None
        scene = self.scenes.get(sid)
        mode = self._flash_modes.pop(sid, None) or (scene.get("flash_mode") if scene else None) or "flash"
        if mode == "temp":
            if was_flashing and scene:
                self._tick_ramps(now)
                effect = scene.get("effect") or {}
                fade = scene.get("fade_out_s")
                if fade is None:
                    fade = effect.get("release_s", 0) if effect.get("type") == "blinder" and effect.get("release_s", 0) > 0 else self.plan["scene_fade"]
                cur = self.flash_levels.get(sid, 100.0)
                if fade > 0 and cur > 0:
                    self._ramp((sid, "flash"), cur, 0.0, fade, now)
                else:
                    self._ramps.pop((sid, "flash"), None)
                    self.flash_levels.pop(sid, None)
                    self._flash_order.pop(sid, None)
            return
        self._ramps.pop((sid, "flash"), None)
        self.flash_levels.pop(sid, None)
        self._flash_order.pop(sid, None)
        if was_flashing and scene:
            effect = scene.get("effect")
            if effect and effect.get("type") == "blinder" and effect.get("release_s", 0) > 0 and self.scene_faders.get(sid, 0) == 0:
                self._order += 1
                self._scene_order[sid] = self._order
                self.scene_faders[sid] = 100.0
                self.scene_running[sid] = True
                self.scene_targets[sid] = 0.0
                self._ramp((sid, "scene"), 100.0, 0.0, float(effect["release_s"]), now)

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
        fids = self.fixture_ids(ids)
        with self._manual_lock:
            ids = [fid for fid in fids if str(fid) not in self._locked]
            if not ids:
                raise ValueError("Selected fixtures are locked")
            self.tick(now)
            scene_orders = {}
            current = self._values(
                self._render_layers(False, scene_orders, apply_mutes=False, scale_dimless=(attr == "dim"))
            ) if fade else {}
            self._order += 1
            for fid in ids:
                if attr == "dim" and value > 0:
                    self._muted.discard(str(fid))
                self.manual.setdefault(fid, {})
                manual_order = self._manual_order.get((fid, attr), -1)
                manual_on_top = manual_order >= scene_orders.get((fid, attr), -1)
                start = (self.manual[fid][attr] if attr in self.manual[fid] and manual_on_top
                         else current.get(str(fid), {}).get(attr, value))
                self._manual_order[fid, attr] = self._order
                self._ramp((fid, attr), start, value, fade, now)
            self.tick(now)

    def fixture_ids(self, ids: list[int | str]) -> list[int]:
        if not isinstance(ids, list) or not ids:
            raise ValueError("Select known fixtures")
        known = {str(fid): fid for fid in self.fixtures}
        if any(type(fid) not in (int, str) or str(fid) not in known for fid in ids):
            raise ValueError("Expected known fixture IDs")
        return list(dict.fromkeys(known[str(fid)] for fid in ids))

    def locked_fixture_ids(self) -> list[str]:
        with self._manual_lock:
            return sorted(self._locked)

    def set_fixture_lock(self, ids: list[int | str], locked: bool = True, *, frames=None) -> list[str]:
        if type(locked) is not bool:
            raise ValueError("Expected boolean locked")
        fids = self.fixture_ids(ids)
        with self._manual_lock:
            old_locks = {k: v.copy() for k, v in self._locked.items()}
            old_plan = self.plan.get("locked_fixtures")
            had_plan = "locked_fixtures" in self.plan
            old_ramps = self._ramps.copy()
            try:
                if locked:
                    source_frames = frames if frames is not None else self._render_layers(False)
                    for fid in fids:
                        universe, start, roles, _ = self.patch[fid]
                        if str(fid) not in self._locked:
                            self._locked[str(fid)] = list(source_frames[universe][start:start + len(roles)])
                    self._ramps = {k: v for k, v in self._ramps.items() if k[1] == "scene" or k[0] not in fids}
                else:
                    for fid in fids:
                        self._locked.pop(str(fid), None)
                self.plan["locked_fixtures"] = {k: v.copy() for k, v in self._locked.items()}
                self.save()
            except Exception:
                self._locked = old_locks
                self._ramps = old_ramps
                if had_plan:
                    self.plan["locked_fixtures"] = old_plan
                else:
                    self.plan.pop("locked_fixtures", None)
                raise
            return sorted(self._locked)

    def set_fixture_mute(self, ids: list[int | str], muted: bool = True):
        if type(muted) is not bool:
            raise ValueError("Expected boolean muted")
        fids = self.fixture_ids(ids)
        with self._manual_lock:
            fids = {str(fid) for fid in fids if str(fid) not in self._locked}
            if not fids:
                raise ValueError("Selected fixtures are locked")
            if muted:
                self._muted.update(fids)
            else:
                self._muted.difference_update(fids)

    def release_fixtures(self, ids: list[int | str]) -> int:
        fids = set(self.fixture_ids(ids))
        with self._manual_lock:
            fids = {fid for fid in fids if str(fid) not in self._locked}
            if not fids:
                raise ValueError("Selected fixtures are locked")
            keys = {str(fid) for fid in fids}
            released = sum(fid in self.manual or str(fid) in self._muted for fid in fids)
            for fid in fids:
                self.manual.pop(fid, None)
            self._muted.difference_update(keys)
            self._manual_order = {key: order for key, order in self._manual_order.items() if key[0] not in fids}
            self._ramps = {key: ramp for key, ramp in self._ramps.items()
                           if key[1] == "scene" or key[0] not in fids}
        return released

    def manual_override_state(self) -> tuple[list[str], list[str]]:
        with self._manual_lock:
            return sorted({str(fid) for fid in self.manual} | self._muted), sorted(self._muted)

    def programmer_clear(self):
        with self._manual_lock:
            self.manual.clear()
            self._muted.clear()
            self._manual_order.clear()
            self._ramps = {k: v for k, v in self._ramps.items() if k[1] in ("scene", "flash")}

    def start_fixture_test(self, fixture_id: int | str, dim: int = 50, ttl_s: float = 20.0, now: float | None = None) -> dict:
        if isinstance(fixture_id, bool):
            raise ValueError("Invalid fixture ID")
        fid = int(fixture_id)
        if fid not in self.patch:
            raise ValueError("Unknown fixture")
        if type(dim) not in (int, float) or not math.isfinite(dim):
            raise ValueError("Invalid test dim")
        if type(ttl_s) not in (int, float) or not math.isfinite(ttl_s):
            raise ValueError("Invalid test TTL")
        dim = round(max(1, min(100, dim)))
        ttl_s = max(1.0, min(60.0, ttl_s))
        now = time.monotonic() if now is None else now
        self._fixture_test = {"fixture_id": fid, "dim": dim, "expires_at": now + ttl_s}
        return self.fixture_test_state(now)

    def stop_fixture_test(self, fixture_id: int | str | None = None) -> bool:
        if self._fixture_test is None or (fixture_id is not None and int(fixture_id) != self._fixture_test["fixture_id"]):
            return False
        self._fixture_test = None
        return True

    def fixture_test_state(self, now: float | None = None) -> dict | None:
        now = time.monotonic() if now is None else now
        test = self._fixture_test
        if test is None:
            return None
        if now >= test["expires_at"]:
            self._fixture_test = None
            return None
        return {"fixture_id": test["fixture_id"], "dim": test["dim"],
                "remaining_s": round(test["expires_at"] - now, 1)}

    def apply_blackout(self, frames: dict[int, bytearray]) -> dict[int, bytearray]:
        if self.blackout:
            for universe, start, roles, _ in self.patch.values():
                if universe in frames:
                    for index, role in enumerate(roles, start):
                        if role in MUTED_ROLES and index < len(frames[universe]):
                            frames[universe][index] = 0
        return frames

    def apply_fixture_mutes(self, frames):
        with self._manual_lock:
            for fid in self._muted:
                if fid in self._locked:
                    continue
                universe, start, roles, _ = self.patch[int(fid)]
                frame = frames[universe]
                for index, role in enumerate(roles, start):
                    if role in MUTED_ROLES:
                        frame[index] = 0
        return frames

    def apply_fixture_locks(self, frames, local_frames):
        with self._manual_lock:
            for fid in self._locked:
                universe, start, roles, _ = self.patch[int(fid)]
                frames[universe][start:start + len(roles)] = local_frames[universe][start:start + len(roles)]
        return frames

    def apply_group_masters(self, frames):
        with self._manual_lock:
            multipliers = compute_fixture_group_multipliers(self.plan["groups"], self._group_masters)
            test = self._fixture_test
            for fid, multiplier in multipliers.items():
                if fid not in self.patch or (test and test["fixture_id"] == fid):
                    continue
                universe, start, roles, has_dim = self.patch[fid]
                frame = frames.get(universe)
                if frame is None:
                    continue
                for index, role in enumerate(roles, start):
                    if role in DIMMERS or (not has_dim and role in INTENSITIES):
                        frame[index] = round(frame[index] * multiplier)
        return frames

    def _render(self, output, apply_group_masters=True):
        with self._manual_lock:
            frames = self._render_layers(output, apply_group_masters=apply_group_masters)
            test = self._fixture_test
            if test and test["fixture_id"] in self.patch and not (output and self.blackout):
                universe, start, roles, has_dim = self.patch[test["fixture_id"]]
                frame = frames[universe]
                for i, role in enumerate(roles, start):
                    if role in DIMMERS:
                        frame[i] = max(frame[i], _byte(test["dim"]))
                emitters = [i for i, role in enumerate(roles, start) if role in INTENSITIES]
                if emitters and (not has_dim or not any(frame[i] for i in emitters)):
                    available = [role for role in ("white", "amber", *RGB, "uv") if role in roles]
                    if available:
                        rgb_avail = [r for r in available if r in RGB]
                        chosen = available[:1] if available[0] in ("white", "amber") else (rgb_avail or available[:1])
                        for role in chosen:
                            i = start + roles.index(role)
                            frame[i] = max(frame[i], _byte(test["dim"]) if not has_dim else 255)
            return frames

    def _active_scene_entries(self):
        entries = []
        for sid, scene in self.scenes.items():
            level = max(self.flash_levels.get(sid, 0.0), self.scene_faders[sid])
            if level <= 0:
                continue
            tier = 2 if self.flash_levels.get(sid, 0.0) > 0 else 0 if (scene.get("kind") or "scene") == "scene" else 1
            order = self._flash_order.get(sid, 0) if tier == 2 else self._scene_order.get(sid, 0)
            entries.append((tier, order, sid, scene, level))
        return sorted(entries, key=lambda entry: (entry[0], entry[1]))

    def set_group_master(self, group_id, value):
        with self._manual_lock:
            self._group_masters[str(group_id)] = normalize_group_master_value(value)

    def reset_group_masters(self):
        with self._manual_lock:
            self._group_masters.clear()

    def prune_group_masters(self, valid_ids):
        valid = {str(group_id) for group_id in valid_ids}
        with self._manual_lock:
            self._group_masters = {key: value for key, value in self._group_masters.items() if key in valid}

    def get_group_masters(self, groups):
        with self._manual_lock:
            return build_group_masters_map(groups, self._group_masters)

    def _render_layers(self, output, scene_orders=None, apply_mutes=True, scale_dimless=True, include_effects=True, apply_group_masters=True):
        frames = {u: bytearray(512) for u in {p[0] for p in self.patch.values()}}
        active = []
        for tier, order, sid, scene, level in self._active_scene_entries():
            if scene.get("effect") is None and scene.get("dmx_channels"):
                active.append((order, level / 100, scene["dmx_channels"], None))
            if include_effects:
                effect_entries = []
                if scene.get("effect") is not None:
                    effect_entries.append((self._live_effects.get(sid, scene["effect"]), 1.0))
                eff_levels = scene.get("effect_levels") or []
                for idx, effect in enumerate(scene.get("effects", [])):
                    eff_scale = (eff_levels[idx] / 100.0) if idx < len(eff_levels) else 1.0
                    effect_entries.append((effect, eff_scale))
                for effect, eff_scale in effect_entries:
                    layer_map = evaluate_effect(
                        effect,
                        beat_phase=self.beat_phase + self._effect_phase_bias.get(sid, 0.0),
                        elapsed_s=self.elapsed_s,
                        patch=self.patch,
                        scenes=self.scenes,
                    )
                    active.append((order, (level / 100) * eff_scale, layer_map, effect))
        master_scale = (0 if self.blackout else self.master / 100) if output else 1
        multipliers = compute_fixture_group_multipliers(self.plan["groups"], self._group_masters) if output and apply_group_masters else {}
        for fid, (universe, start, roles, has_dim) in self.patch.items():
            master = master_scale * multipliers.get(fid, 1.0)
            manual = self.manual.get(fid, {})
            key = str(fid)
            if key in self._locked:
                saved = self._locked[key]
                levels = []
                for role, value in zip(roles, saved):
                    if output and (role in DIMMERS or (role in INTENSITIES and not has_dim)):
                        value = round(value * master)
                    elif output and self.blackout and (role in INTENSITIES or role in ("strobe", "shutter")):
                        value = 0
                    levels.append(value)
                frames[universe][start:start + len(roles)] = bytes(levels)
                continue
            fixture_layers = []
            for order, scale, data, effect in active:
                if key not in data:
                    continue
                if effect is not None:
                    entry = data[key]
                    channels = entry["channels"]
                    if "dimmer2" in roles and "source_scene_ids" not in effect:
                        channels = [None if role == "dimmer2" else ch for role, ch in zip(roles, channels)]
                    fixture_layers.append((order, scale, channels, entry.get("dim_override")))
                else:
                    fixture_layers.append((order, scale, data[key], None))

            if scene_orders is not None:
                for order, _, channels, dim_ov in fixture_layers:
                    for role, channel in zip(roles, channels):
                        attr = "dim" if role in DIMMERS else "rgb" if role in RGB else ATTRS.get(role)
                        if attr is not None and (channel is not None or (role == "dimmer" and dim_ov is not None)):
                            scene_orders[fid, attr] = max(scene_orders.get((fid, attr), -1), order)

            # Track active dim_override (e.g. software strobe cutting through active scenes).
            last_dim_override = None
            for order, scale, _, dim_ov in fixture_layers:
                if dim_ov is not None:
                    last_dim_override = (order, scale, dim_ov)

            emitters = {"white", "amber"}.intersection(roles) if not set(RGB).issubset(roles) else set()
            color = _white_amber(manual["rgb"], emitters) if emitters and "rgb" in manual else {}
            levels = []
            for i, role in enumerate(roles):
                if role in DIMMERS:
                    htp = 0.0
                    for _, scale, ch, dim_ov in fixture_layers:
                        if dim_ov is not None and role == "dimmer":
                            htp = htp * (1.0 - scale) + (dim_ov * 255.0) * scale
                        elif ch[i] is not None:
                            htp = max(htp, ch[i] * scale)
                    max_dim_order = max((order for order, _, ch, dim_ov in fixture_layers
                                         if ch[i] is not None or dim_ov is not None), default=-1)
                    if "dim" in manual and self._manual_order.get((fid, "dim"), -1) > max_dim_order:
                        value = (manual["dim"] * 255 / 100 if role == "dimmer" else
                                 0 if manual["dim"] == 0 else htp) * master
                    else:
                        value = htp * master
                else:
                    # LTP among layers that explicitly touch channel i.
                    ch_order, ch_scale, ch_val = -1, 1.0, 0
                    for order, scale, ch, _ in fixture_layers:
                        if ch[i] is not None:
                            ch_order, ch_scale, ch_val = order, scale, ch[i]
                    ch_order = max((order for order, _, ch, dim_ov in fixture_layers
                                    if ch[i] is not None or (role in INTENSITIES and dim_ov is not None)), default=-1)
                    value = ch_val
                    attr = "rgb" if role in RGB else ATTRS.get(role)
                    override = attr in manual and self._manual_order.get((fid, attr), self._order + 1) > ch_order
                    if role in color and self._manual_order[fid, "rgb"] > ch_order and (
                        not override or self._manual_order[fid, "rgb"] > self._manual_order[fid, attr]
                    ):
                        value, override = color[role], True
                    elif override:
                        v = manual[attr]
                        if attr == "rgb":
                            v = v[RGB.index(role)]
                        if attr in ("pan", "tilt"):
                            v = 50 + v * 50 / (270 if attr == "pan" else 135)
                        value = _byte(v)
                    if role in INTENSITIES:
                        if not has_dim and scale_dimless:
                            scale = 1 if override else ch_scale
                            if "dim" in manual and self._manual_order.get((fid, "dim"), self._order + 1) > ch_order:
                                scale = manual["dim"] / 100
                            value *= scale
                            if last_dim_override is not None and self._manual_order.get((fid, "dim"), -1) < last_dim_override[0]:
                                _, ov_scale, dim_ov = last_dim_override
                                base_col = value if value > 0 else 255.0
                                value = value * (1.0 - ov_scale) + (base_col * dim_ov) * ov_scale
                            value *= master
                        elif output and self.blackout:
                            value = 0
                levels.append(max(0, min(255, round(value))))
            newer_black = (
                (color and not any(color.values()) and (
                    self._manual_order[fid, "rgb"] > self._manual_order.get((fid, "dim"), -1)
                ))
                or ("w" in manual and manual["w"] == 0 and (
                    self._manual_order.get((fid, "w"), -1) > self._manual_order.get((fid, "dim"), -1)
                ))
            )
            if emitters and manual.get("dim", 0) > 0 and not newer_black and not (output and self.blackout):
                if not any(value for role, value in zip(roles, levels) if role in emitters):
                    fallback = roles.index("white" if "white" in emitters else "amber")
                    levels[fallback] = 255 if has_dim else round(manual["dim"] * 255 / 100 * master)
            frames[universe][start:start + len(roles)] = bytes(levels)
        return self.apply_fixture_mutes(frames) if apply_mutes else frames

    def render_universes(self, now=None, *, apply_group_masters=True) -> dict[int, bytearray]:
        if now is not None:
            self.tick(now)
        return self._render(True, apply_group_masters=apply_group_masters)

    def _values(self, frames):
        values = {}
        for fid, (universe, start, roles, has_dim) in self.patch.items():
            data = dict(zip(roles, frames[universe][start:start + len(roles)]))
            rgb = [_percent(data.get(k, 0)) for k in RGB]
            dim = data.get("dimmer", data.get("dimmer2", 0)) if has_dim else max(
                (data.get(k, 0) for k in INTENSITIES), default=0
            )
            entry = {"dim": _percent(dim), "rgb": rgb, "w": _percent(data.get("white", 0)),
                     "focus": _percent(data.get("focus", 0)), "zoom": _percent(data.get("zoom", 0)),
                     "strobe": _percent(data.get("strobe", data.get("shutter", 0)))}
            if "pan" in data:
                entry["pan"] = round((data["pan"] / 255.0 - 0.5) * 540.0, 1)
            if "tilt" in data:
                entry["tilt"] = round((data["tilt"] / 255.0 - 0.5) * 270.0, 1)
            values[str(fid)] = entry
        return values

    def build_live_values(self, frames=None) -> tuple[dict, dict]:
        with self._manual_lock:
            values = self._values(frames if frames is not None else self.render_universes())
            for fid, entry in values.items():
                entry.update(manual=int(fid) in self.manual or fid in self._muted, muted=fid in self._muted, locked=fid in self._locked)
        meta = {"source": "artnet", "freshness": "fresh", "updated_at": time.time()}
        return values, {"live": meta, "master": meta}

    def capture_scene(self, label: str, scope: str | None = None, selected_ids: list[int] | None = None, kind: str = "scene", *,
                      fade_in_s=_UNSET, fade_out_s=_UNSET, include_effects: bool | None = None, page_id=None) -> dict:
        selected_ids = selected_ids or []
        if scope is None:
            scope = "selected" if kind == "layer" and selected_ids else "all"
        if include_effects is None:
            include_effects = kind == "scene"
        if not isinstance(include_effects, bool):
            raise ValueError("Invalid include_effects")
        if scope not in {"selected", "all"} or kind not in SCENE_KINDS or not label.strip():
            raise ValueError("Invalid scene")
        ids = selected_ids if scope == "selected" else list(self.fixtures)
        if not ids or any(fid not in self.patch for fid in ids):
            raise ValueError("Select known fixtures")
        # Store playback levels before the output-only grand master and blackout.
        captured_effects = []
        captured_levels = []
        if include_effects and kind == "scene":
            selected_set = set(ids) if scope == "selected" else None
            selected_keys = {str(fid) for fid in ids} if scope == "selected" else None

            def _scope_effect(eff):
                copied = copy.deepcopy(eff)
                if selected_set is None:
                    return copied
                if "fixture_ids" in copied:
                    filtered = [fid for fid in copied["fixture_ids"] if int(fid) in selected_set]
                    if not filtered:
                        return None
                    copied["fixture_ids"] = filtered
                    return copied
                if copied.get("type") == "step_chaser":
                    if "steps" in copied:
                        steps = [{k: v for k, v in step.items() if str(k) in selected_keys} for step in copied["steps"]]
                        if not any(steps):
                            return None
                        copied["steps"] = steps
                        return copied
                    if "source_scene_ids" in copied:
                        touched = set()
                        for src_id in copied["source_scene_ids"]:
                            src = self.scenes.get(str(src_id))
                            if src:
                                touched.update(str(k) for k in src.get("dmx_channels", {}))
                        return copied if touched and touched.issubset(selected_keys) else None
                return None

            for _, _, sid, active_scene, active_level in self._active_scene_entries():
                candidates = []
                if active_scene.get("effect") is not None:
                    candidates.append((self._live_effects.get(sid, active_scene["effect"]), float(active_level)))
                sub_levels = active_scene.get("effect_levels") or []
                for idx, sub_eff in enumerate(active_scene.get("effects", [])):
                    sub_lvl = float(sub_levels[idx]) if idx < len(sub_levels) else 100.0
                    candidates.append((sub_eff, float(active_level) * sub_lvl / 100.0))
                for eff, eff_lvl in candidates:
                    scoped = _scope_effect(eff)
                    if scoped is not None and eff_lvl > 0:
                        captured_effects.append(scoped)
                        captured_levels.append(round(eff_lvl, 2))
        with self._manual_lock:
            frames = self._render_layers(False, include_effects=not bool(captured_effects))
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
        if page_id is not None:
            scene["page_id"] = page_id
        if captured_effects:
            scene["effects"] = captured_effects
            if any(lvl < 100.0 for lvl in captured_levels):
                scene["effect_levels"] = captured_levels
        scene.update(_scene_fade_fields(fade_in_s, fade_out_s))
        self.plan["scenes"].append(scene)
        try:
            self.save()
        except Exception:
            self.plan["scenes"].pop()
            raise
        self._register(scene)
        return scene

    def update_local_scene(self, sid: str) -> dict:
        if sid not in self.scenes:
            raise ValueError("Unknown scene")
        scene = self.scenes[sid]
        if scene.get("effect") is not None:
            raise ValueError("Cannot capture snapshot onto an effect scene")
        ids = [int(k) for k in scene.get("dmx_channels", {}) if int(k) in self.patch] or list(self.fixtures)
        frames = self._render(False)
        values = self._values(frames)
        raw = {}
        for fid in ids:
            universe, start, roles, _ = self.patch[fid]
            raw[str(fid)] = list(frames[universe][start:start + len(roles)])
            values[str(fid)]["rgb"] = [_byte(v) for v in values[str(fid)]["rgb"]]
        prev_dmx, prev_snap = scene["dmx_channels"], scene.get("snapshot", {})
        scene["dmx_channels"] = raw
        scene["snapshot"] = {k: values[k] for k in raw}
        try:
            self.save()
        except Exception:
            scene["dmx_channels"], scene["snapshot"] = prev_dmx, prev_snap
            raise
        return scene

    def _chaser_meta(self, effect: dict) -> dict | None:
        if effect["type"] == "step_chaser":
            steps = effect.get("source_scene_ids") or effect.get("steps") or []
            return {
                "direction": effect["direction"],
                "step_fade": effect["step_fade"],
                "speed_mult": effect["speed_mult"],
                "steps": len(steps),
            }
        return None

    def create_effect_scene(self, label: str, effect: dict, kind: str = "chaser",
                            fade_s: float | None = None, *, fade_in_s=_UNSET, fade_out_s=_UNSET) -> dict:
        if kind not in SCENE_KINDS or not isinstance(label, str) or not label.strip():
            raise ValueError("Invalid effect scene")
        norm = validate_effect(effect, self.patch, self.scenes)
        fade = self.plan["scene_fade"] if fade_s is None else number(fade_s, 0, 3600)
        scene = {
            "id": uuid.uuid4().hex,
            "identity": uuid.uuid4().hex,
            "label": label.strip(),
            "kind": kind,
            "storage": "local",
            "exec": None,
            "fade_s": fade,
            "snapshot": {},
            "dmx_channels": {},
            "effect": norm,
        }
        scene.update(_scene_fade_fields(fade_in_s, fade_out_s))
        chaser_meta = self._chaser_meta(norm)
        if chaser_meta is not None:
            scene["chaser"] = chaser_meta
        self.plan["scenes"].append(scene)
        try:
            self.save()
        except Exception:
            self.plan["scenes"].pop()
            raise
        self._register(scene)
        return scene

    def scene_view(self, sid: str) -> dict:
        scene = self.scenes[sid]
        view = {"fade_s": None, "fade_in_s": None, "fade_out_s": None, **scene}
        live = self._live_effects.get(sid)
        if live is None:
            return view
        view["effect"] = live
        chaser_meta = self._chaser_meta(live)
        if chaser_meta is not None:
            view["chaser"] = chaser_meta
        else:
            view.pop("chaser", None)
        return view

    def scenes_for_client(self) -> list[dict]:
        return [self.scene_view(scene["id"]) for scene in self.plan["scenes"]]

    def set_scene_fade(self, sid: str, fade_in_s=_UNSET, fade_out_s=_UNSET) -> dict | None:
        scene = self.scenes.get(sid)
        if scene is None:
            return None
        changes = _scene_fade_fields(fade_in_s, fade_out_s)
        previous = scene.copy()
        scene.update(changes)
        try:
            self.save()
        except Exception:
            scene.clear()
            scene.update(previous)
            raise
        return scene

    def update_effect_scene(self, sid: str, *, label: str | None = None,
                            effect: dict | None = None, kind: str | None = None,
                            fade_s: float | None = None, fade_in_s=_UNSET, fade_out_s=_UNSET,
                            persist: bool = True) -> dict:
        if sid not in self.scenes:
            raise ValueError("Unknown scene")
        scene = self.scenes[sid]
        old_effect = self._live_effects.get(sid, scene.get("effect"))
        if old_effect is None and effect is None:
            raise ValueError("Scene is not an effect")
        norm = validate_effect(effect, self.patch, self.scenes) if effect is not None else None
        changes = {}
        if label is not None:
            if not isinstance(label, str) or not label.strip():
                raise ValueError("Missing label")
            changes["label"] = label.strip()
        if kind is not None:
            if kind not in SCENE_KINDS:
                raise ValueError("Invalid scene kind")
            changes["kind"] = kind
        if fade_s is not None:
            changes["fade_s"] = number(fade_s, 0, 3600)
        changes.update(_scene_fade_fields(fade_in_s, fade_out_s))

        if not persist and not changes and norm is not None:
            new_mult = norm.get("speed_mult", 0.0)
            if new_mult > 0:
                self._compensate_effect_phase(sid, (old_effect or {}).get("speed_mult", 0.0), new_mult)
            else:
                self._effect_phase_bias.pop(sid, None)
            self._live_effects[sid] = norm
            return self.scene_view(sid)

        snapshot_before = scene.copy()
        bias_before = self._effect_phase_bias.get(sid)
        live_before = self._live_effects.get(sid)
        scene.update(changes)
        if norm is not None:
            new_mult = norm.get("speed_mult", 0.0)
            if new_mult > 0:
                self._compensate_effect_phase(sid, (old_effect or {}).get("speed_mult", 0.0), new_mult)
            else:
                self._effect_phase_bias.pop(sid, None)
            scene["effect"] = norm
            self._live_effects.pop(sid, None)
            chaser_meta = self._chaser_meta(norm)
            if chaser_meta is not None:
                scene["chaser"] = chaser_meta
            else:
                scene.pop("chaser", None)
        try:
            if persist:
                self.save()
        except Exception:
            scene.clear()
            scene.update(snapshot_before)
            if bias_before is None:
                self._effect_phase_bias.pop(sid, None)
            else:
                self._effect_phase_bias[sid] = bias_before
            if live_before is None:
                self._live_effects.pop(sid, None)
            else:
                self._live_effects[sid] = live_before
            raise
        return scene

    def update_chaser(self, sid, *, direction=None, step_fade=None):
        if sid not in self.scenes:
            raise ValueError("Unknown scene")
        if direction is None and step_fade is None:
            raise ValueError("Missing chaser parameters")
        if direction is not None and direction not in {"forward", "backward", "bounce", "random"}:
            raise ValueError("Invalid direction")
        if step_fade is not None:
            step_fade = number(step_fade, 0, 100)
        scene = self.scenes[sid]
        before = scene.copy()
        live_before = self._live_effects.get(sid)
        chaser = dict(scene.get("chaser") or {})
        if direction is not None:
            chaser["direction"] = direction
        if step_fade is not None:
            chaser["step_fade"] = step_fade
        def updated(effect):
            effect = effect.copy()
            has_direction = "direction" in effect
            if direction is not None and has_direction:
                effect["direction"] = direction
            if step_fade is not None and effect.get("type") == "step_chaser":
                effect["step_fade"] = step_fade
            validated = validate_effect(effect, self.patch, self.scenes)
            if direction is not None and has_direction and validated.get("direction") != direction:
                raise ValueError(f"Direction {direction!r} is not supported by {effect.get('type')}")
            return validated
        primary = updated(self._live_effects.get(sid, scene["effect"])) if scene.get("effect") is not None else None
        effects = [updated(effect) for effect in scene.get("effects", [])]
        scene["chaser"] = chaser
        if primary is not None:
            scene["effect"] = primary
            self._live_effects.pop(sid, None)
        if "effects" in scene:
            scene["effects"] = effects
        try:
            self.save()
        except Exception:
            scene.clear()
            scene.update(before)
            if live_before is not None:
                self._live_effects[sid] = live_before
            raise
        return scene

    def tune_effect(self, sid: str, *, speed_mult=None, rate_hz=None, smoothness=None,
                    step_fade=None, persist: bool = True) -> dict:
        scene = self.scenes.get(sid)
        if scene is None or scene.get("effect") is None:
            raise ValueError("Unknown effect scene")
        effect = self._live_effects.get(sid, scene["effect"]).copy()
        etype = effect["type"]
        if speed_mult is not None and "speed_mult" in effect:
            effect["speed_mult"] = speed_mult
        if rate_hz is not None and etype == "strobe":
            effect["rate_hz"] = rate_hz
        if etype == "step_chaser":
            fade = step_fade if step_fade is not None else smoothness
            if fade is not None:
                effect["step_fade"] = fade
        elif "smoothness" in effect:
            fade = smoothness if smoothness is not None else step_fade
            if fade is not None:
                effect["smoothness"] = fade
        return self.update_effect_scene(sid, effect=effect, persist=persist)
