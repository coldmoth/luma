"""LUMA WebSocket/HTTP frontend for a standalone Art-Net or sACN show."""
import argparse
import asyncio
from collections import deque
from contextlib import asynccontextmanager, suppress
from copy import deepcopy
from datetime import datetime, timezone
import json
import logging
import math
import os
from pathlib import Path
import re
import subprocess
import sys
import tarfile
import time
from urllib.parse import quote, urlsplit
import uuid

from fastapi import FastAPI, HTTPException, Request, WebSocket, WebSocketDisconnect
from fastapi.responses import FileResponse, JSONResponse, Response
from fastapi.staticfiles import StaticFiles

from .artnet_settings import (effective_artnet_settings, open_browser_when_ready, register_artnet_restart, register_mode_api, save_artnet_settings)
from .safety import read_settings_pair
from .artnet_diag import ArtNetDiagUploader, _sanitize_text, build_artnet_relay_report, sniff_dmx
from .artnet_driver import ArtNetTransport, DMXEngine, SCENE_KINDS, number
from .color_palette import normalize_custom_colors
from .group_masters import sanitize_desk_pages, prune_scene_pages
from .artnet_merge import ArtNetInMerger
from .artnet_plan_ops import (
    add_fixtures,
    create_empty_plan,
    delete_fixture,
    delete_focus_marker,
    delete_truss,
    list_fixture_templates,
    save_focus_marker,
    save_hall,
    save_truss,
    update_fixture,
)
from .artnet_demo import build_demo_plan
from .artnet_shows import (
    copy_show_source,
    default_empty_plan,
    delete_portable_show,
    delete_show_sources,
    discover_lan_urls,
    find_show_source,
    list_saved_shows,
    load_portable_show,
    sanitize_show_name,
    save_portable_show,
    save_show_source,
)
from .show_transfer import categories, is_chaser, select as select_transfer, merge as merge_transfer
from .show_adapters import detect_adapter, get_adapter, list_adapters
from .actions import list_action_specs
from .commands import FULL, READINESS_ACTIONS, SIMPLE
from .diagnostic_upload import UploadError
from .update import version as panel_version
from . import browser_update


PLAN_SAVES = {"hall_save": save_hall, "truss_save": save_truss, "focus_marker_save": save_focus_marker}
PLAN_DELETES = {"truss_delete": delete_truss, "focus_marker_delete": delete_focus_marker}
PLAN_EDITS = PLAN_SAVES.keys() | PLAN_DELETES.keys() | {"fixture_add", "fixture_update", "fixture_delete"}
def validate_universe_offset(universes, protocol: str, offset: int) -> list[dict]:
    errors = []
    for universe in set(universes) or {1}:
        if protocol in {"artnet", "both"} and not 0 <= universe - 1 + offset <= 32767:
            errors.append({"universe": universe, "protocol": "artnet"})
        if protocol in {"sacn", "both"} and not 1 <= universe + offset <= 63999:
            errors.append({"universe": universe, "protocol": "sacn"})
    return errors


def _check_universe_offset(universes, protocol, offset):
    errors = validate_universe_offset(universes, protocol, offset)
    if errors:
        raise ValueError(f"Universe offset out of range: {errors}")


EDITS = PLAN_EDITS | {"scene_page_set", "desk_pages_save", "custom_colors_save", "group_save", "group_delete", "fixture_pos", "layout_save", "plan_save",
         "scene_create", "scene_local_update", "scene_delete", "scene_rename", "scene_reorder",
         "scene_kind_set", "scene_fade_set", "scene_fade", "scene_set_fade",
         "chaser_create", "chaser_generate", "chaser_update", "effect_create", "effect_update"}
OUTPUT_ACTIONS = {"group_master_set", "group_masters_reset", "fixture_test_start", "fixture_test_stop", "programmer_clear", "dim", "color", "zoom", "focus", "strobe", "pan", "tilt",
                  "white", "fixture_mute", "fixture_release", "fixture_lock",
                  "master", "blackout", "blackout_clear", "scene_go", "scene_off", "scene_fader",
                  "scene_flash_start", "scene_flash_stop", "scene_delete", "effect_phase_reset", "effect_tune", "chaser_update"}
SUPPORTED = EDITS | OUTPUT_ACTIONS | {"select_fixtures", "select_group", "clear", "bpm_set",
                                     "bpm_tap", "speed_master_set", "scene_flash_ping",
                                     "plan_editing", "edit_begin", "edit_end", "undo", "all_off"}
OUTPUT_ACTIONS.update({"undo", "all_off"})
OUTPUT_ACTIONS.update({"rgb", "rgbw", "pan_tilt", "mute"})
SUPPORTED.update({"rgb", "rgbw", "pan_tilt", "mute"})
ACTIONS = {category: dict.fromkeys(sorted(names)) for category, names in READINESS_ACTIONS.items()}
ACTIONS["plan"].update(dict.fromkeys(["fixture_pos", "fixture_update", "plan_save", "scene_fade_set",
                                      "scene_set_fade", "effect_create", "effect_update"]))
ACTIONS["plan"].update(dict.fromkeys(PLAN_EDITS))
ACTIONS["plan"].update(dict.fromkeys(["chaser_update"]))
ACTIONS["light"].update(dict.fromkeys(["pan", "tilt", "effect_phase_reset", "bpm_tap", "speed_master_set", "effect_tune", "chaser_update"]))
ACTIONS["light"].update(dict.fromkeys(["white", "fixture_mute", "fixture_release", "fixture_lock"]))
ACTIONS["general"].update(dict.fromkeys(sorted((FULL | SIMPLE) - set().union(*ACTIONS.values()))))

for actions in ACTIONS.values():
    for name in actions.keys() - SUPPORTED:
        actions[name] = {"code": "unsupported", "message": "Не поддерживается в режиме Art-Net"}


def _finite(obj, _seen=None):
    if isinstance(obj, float):
        return obj if math.isfinite(obj) else 0.0
    if isinstance(obj, (dict, list, tuple)):
        _seen = set() if _seen is None else _seen
        if id(obj) in _seen:
            return None
        _seen.add(id(obj))
        try:
            if isinstance(obj, dict):
                return {k: _finite(v, _seen) for k, v in obj.items()}
            return [_finite(v, _seen) for v in obj]
        finally:
            _seen.discard(id(obj))
    return obj


def _dumps_safe(obj):
    """Compact JSON that never contains NaN/Infinity (JSON.parse would reject them)."""
    try:
        return json.dumps(obj, separators=(",", ":"), allow_nan=False)
    except (ValueError, RecursionError):
        return json.dumps(_finite(obj), separators=(",", ":"), allow_nan=False)


_TELEMETRY_KEYS = ("status", "shown", "running")


SCENE_BROADCAST_ACTIONS = frozenset({"scene_go", "scene_off", "scene_fader", "scene_flash_start", "scene_flash_stop",
                                     "scene_flash_ping", "blackout", "blackout_clear"})


def _is_loopback_request(request: Request) -> bool:
    loopback = ("127.0.0.1", "::1", "localhost")
    forwarded_for = request.headers.get("x-forwarded-for")
    return (
        request.client is not None
        and request.client.host in loopback
        and (forwarded_for is None or forwarded_for.split(",", 1)[0].strip() in loopback)
    )


def _open_folder_in_os(path: Path) -> None:
    if sys.platform == "win32":
        os.startfile(str(path))
        return
    opener = "open" if sys.platform == "darwin" else "xdg-open"
    subprocess.Popen([opener, str(path)], stdin=subprocess.DEVNULL,
                     stdout=subprocess.DEVNULL, stderr=subprocess.DEVNULL)


def _origin_allowed(headers):
    origins = headers.getlist("origin")
    if not origins:
        return True
    hosts = headers.getlist("host")
    if len(origins) != 1 or len(hosts) != 1:
        return False
    try:
        origin = urlsplit(origins[0])
        host = urlsplit("//" + hosts[0])
        if origin.scheme not in {"http", "https"}:
            return False
        for url in (origin, host):
            if (not url.hostname or url.username is not None or url.path or url.query or url.fragment
                    or url.netloc.endswith(":")):
                return False
        local = {"localhost", "127.0.0.1"}
        return ((origin.hostname, origin.port) == (host.hostname, host.port)
                or (origin.hostname in local and host.hostname in local))
    except ValueError:
        return False


def _label(msg):
    label = msg.get("label")
    if not isinstance(label, str) or not label.strip():
        raise ValueError("Missing label")
    return label.strip()


def _ids(engine, ids):
    if not isinstance(ids, list) or not ids or any(type(i) is not int or i not in engine.patch for i in ids):
        raise ValueError("Expected known fixture IDs")
    return list(dict.fromkeys(ids))


def _white_value(value):
    if type(value) not in (int, float) or (type(value) is float and not math.isfinite(value)):
        raise ValueError("Expected a finite white level")
    return max(0, min(100, value))


def _cue_fades(msg):
    return {key: msg[key] for key in ("fade_in_s", "fade_out_s") if key in msg}


def _positions(engine, msg):
    positions = msg.get("pos", msg.get("fixtures", msg.get("positions")))
    if positions is None and msg["a"] in {"fixture_pos", "fixture_update"}:
        positions = [msg.get("fixture", msg)]
    if not isinstance(positions, list) or not positions:
        raise ValueError("Expected fixture positions")
    updates = {}
    for item in positions:
        fid = item["id"]
        if type(fid) is not int or fid not in engine.fixtures:
            raise ValueError("Unknown fixture")
        coords = {k: item[k] for k in ("x", "y", "rot", "z") if k in item}
        if not coords or (("x" in coords) != ("y" in coords)) or ((coords.get("x") is None) != (coords.get("y") is None)):
            raise ValueError("Invalid fixture position")
        for key, value in coords.items():
            if value is not None:
                low, high = {"rot": (-360, 360), "z": (-1000, 1000)}.get(key, (0, 1))
                number(value, low, high)
        updates[fid] = coords
    before = {fid: dict(engine.fixtures[fid]) for fid in updates}
    for fid, coords in updates.items():
        engine.fixtures[fid].update(coords)
    try:
        engine.save()
    except Exception:
        for fid, original in before.items():
            engine.fixtures[fid].clear()
            engine.fixtures[fid].update(original)
        raise


def _edit(engine, msg, selected):
    a, sid = msg["a"], msg.get("id")
    plan = engine.plan
    if a in {"scene_create", "scene_local_update"} and "page_id" in msg:
        page_id = msg["page_id"]
        if page_id is not None and (not isinstance(page_id, str) or not any(p["id"] == page_id for p in plan.get("desk_pages", []))):
            raise ValueError("Unknown desk page")
    if a == "scene_create":
        engine.capture_scene(_label(msg), msg.get("scope"), selected, msg.get("kind", "scene"),
                             include_effects=msg.get("include_effects"), page_id=msg.get("page_id"), **_cue_fades(msg))
    elif a == "scene_set_fade":
        if engine.set_scene_fade(sid, **_cue_fades(msg)) is None:
            raise ValueError("Unknown scene")
        return {"scene": engine.scene_view(sid)}
    elif a == "scene_local_update":
        scene = engine.scenes[sid]
        before = dict(scene)
        if "page_id" in msg:
            scene["page_id"] = msg["page_id"]
        try:
            engine.update_local_scene(sid)
        except Exception:
            scene.clear()
            scene.update(before)
            raise
    elif a == "scene_delete":
        engine.delete_scene(sid)
    elif a == "chaser_create":
        effect = {
            "type": "step_chaser",
            "source_scene_ids": msg.get("source_scene_ids"),
            "direction": msg.get("direction", "forward"),
            "step_fade": msg.get("step_fade", 20),
            "speed_mult": msg.get("speed_mult", 1.0),
        }
        engine.create_effect_scene(_label(msg), effect, kind=msg.get("kind", "chaser"), fade_s=msg.get("fade_s"))
    elif a == "chaser_generate":
        effect = {
            "type": "step_chaser",
            "steps": msg.get("steps"),
            "direction": msg.get("direction", "forward"),
            "step_fade": msg.get("step_fade", 20),
            "speed_mult": msg.get("speed_mult", 1.0),
        }
        engine.create_effect_scene(_label(msg), effect, kind=msg.get("kind", "chaser"), fade_s=msg.get("fade_s"))
    elif a == "effect_create":
        engine.create_effect_scene(
            _label(msg),
            msg.get("effect"),
            kind=msg.get("kind", "chaser"),
            fade_s=msg.get("fade_s"),
            **_cue_fades(msg),
        )
    elif a == "effect_update":
        engine.update_effect_scene(
            sid,
            label=msg.get("label"),
            effect=msg.get("effect"),
            kind=msg.get("kind"),
            fade_s=msg.get("fade_s"),
            **_cue_fades(msg),
        )
    elif a in {"fixture_pos", "fixture_update", "plan_save", "layout_save"}:
        _positions(engine, msg)
    elif a == "scene_kind_set":
        if sid not in engine.scenes:
            raise ValueError("Unknown scene")
        if not any(k in msg for k in ("kind", "flash_mode", "color")):
            raise ValueError("Invalid scene kind")
        scene = engine.scenes[sid]
        snapshot = deepcopy(scene)
        try:
            if "kind" in msg:
                if msg["kind"] not in SCENE_KINDS:
                    raise ValueError("Invalid scene kind")
                scene["kind"] = msg["kind"]
            if "flash_mode" in msg:
                if msg["flash_mode"] not in ("temp", "flash"):
                    raise ValueError("Invalid flash mode")
                scene["flash_mode"] = msg["flash_mode"]
            if "color" in msg:
                color = msg["color"]
                if color is None or color == "":
                    scene.pop("color", None)
                elif isinstance(color, str) and re.fullmatch(r"#[0-9a-fA-F]{6}", color):
                    scene["color"] = color.lower()
                else:
                    raise ValueError("Invalid scene color")
            engine.save()
        except Exception:
            scene.clear()
            scene.update(snapshot)
            raise
    else:
        if a in {"scene_fade", "scene_fade_set"}:
            obj, key, value = plan, "scene_fade", number(msg.get("fade", msg.get("v")), 0, 3600)
        elif a == "scene_rename":
            obj, key, value = engine.scenes[sid], "label", _label(msg)
        elif a == "scene_reorder":
            ids = msg["ids"]
            if not isinstance(ids, list) or len(ids) != len(engine.scenes) or set(ids) != engine.scenes.keys():
                raise ValueError("Expected a permutation of scene IDs")
            obj, key, value = plan, "scenes", [engine.scenes[i] for i in ids]
        else:
            groups = list(plan["groups"])
            index = next((i for i, g in enumerate(groups) if g["id"] == sid), None)
            if a == "group_delete":
                if index is None:
                    raise ValueError("Unknown group")
                groups.pop(index)
            else:
                if sid is not None and index is None:
                    raise ValueError("Unknown group")
                group = dict(groups[index]) if index is not None else {"id": uuid.uuid4().hex}
                group.update(label=_label(msg), fixtures=_ids(engine, msg.get("ids", msg.get("fixtures"))))
                for k in ("color", "icon"):
                    if k in msg:
                        if msg[k] is not None and not isinstance(msg[k], str):
                            raise ValueError("Invalid group style")
                        group[k] = msg[k]
                if index is None:
                    groups.append(group)
                else:
                    groups[index] = group
            obj, key, value = plan, "groups", groups
        previous = obj[key]
        obj[key] = value
        try:
            engine.save()
        except Exception:
            obj[key] = previous
            raise


class _ArtNetEngine(DMXEngine):
    def __init__(self, plan, state_path=None):
        state_path = Path(state_path) if state_path else None
        if state_path and state_path.exists():
            saved = json.loads(state_path.read_text(encoding="utf-8"))
            if "artnet_plan" in saved:
                super().__init__(saved["artnet_plan"])
                self.state_path = state_path
                return
        super().__init__(plan, state_path)

    def export_show(self):
        return {**super().export_show(),
                **{key: self.plan[key] for key in ("trusses", "focus_markers", "markers") if key in self.plan}}

    def save(self):
        if not self.state_path:
            return
        # Retain the legacy overlay fields for callers that load the same patch with DMXEngine.
        state = {key: self.plan[key] for key in ("groups", "scenes", "scene_fade")}
        state["locked_fixtures"] = {k: v.copy() for k, v in self._locked.items()}
        state.update(artnet_plan=self.plan, show_name=self.show_name, patch=self.patch_key(),
                     positions={str(fid): {key: fixture[key] for key in ("x", "y", "z", "rot") if key in fixture}
                                for fid, fixture in self.fixtures.items()})
        path = self.state_path
        path.parent.mkdir(parents=True, exist_ok=True)
        temp = path.with_name(f".{path.name}.{uuid.uuid4().hex}.tmp")
        try:
            temp.write_text(json.dumps(state, ensure_ascii=False, allow_nan=False), encoding="utf-8")
            temp.replace(path)
        finally:
            temp.unlink(missing_ok=True)

    def prepare_plan(self, plan):
        prepared = _ArtNetEngine(plan)
        prepared.state_path = self.state_path
        return prepared

    def apply_plan_edit(self, prepared):
        discarded = {fid for fid, patch in self.patch.items()
                     if fid not in prepared.patch or patch[2] != prepared.patch[fid][2]}
        prepared.save()
        with self._manual_lock:
            self.flashing.clear()
            self.flash_levels.clear()
            self._flash_modes.clear()
            self._flash_order.clear()
            self._ramps = {k: v for k, v in self._ramps.items() if k[1] != "flash"}
            self._locked = {k: v.copy() for k, v in prepared._locked.items()}
            if discarded:
                self.release_fixtures(list(discarded))
            self.plan, self.fixtures, self.patch, self.scenes = (
                prepared.plan, prepared.fixtures, prepared.patch, prepared.scenes
            )


def _edit_plan(plan, msg):
    action = msg["a"]
    if action in PLAN_SAVES:
        payload = msg
        if action == "hall_save" and "hall" not in msg:
            payload = {key: value for key, value in msg.items() if key not in {"a", "request_id", "config_revision"}}
        PLAN_SAVES[action](plan, payload)
    elif action in PLAN_DELETES:
        if not PLAN_DELETES[action](plan, msg["id"]):
            raise ValueError(f"Unknown geometry ID {msg['id']!r}")
    elif action == "fixture_add":
        args = {key: msg[key] for key in ("label", "universe", "address", "count", "x", "y", "z") if key in msg}
        return {"added": add_fixtures(plan, template_id=msg["template_id"], **args)}
    else:
        fixture_id = int(msg["id"])
        if action == "fixture_update":
            update_fixture(plan, fixture_id=fixture_id, patch=msg)
        elif not delete_fixture(plan, fixture_id=fixture_id):
            raise ValueError(f"Unknown fixture ID {fixture_id}")
    return {}


class _Show:
    def __init__(self, engine, transport, merger: ArtNetInMerger | None = None):
        self.engine = engine
        self.transport = transport
        self.merger = merger if merger is not None else ArtNetInMerger(enabled=False)
        self.instance = uuid.uuid4().hex
        self.version = self.values_revision = 1
        self.nodes = []
        self.output_error = None
        self._last_sent_frames = None
        self._last_send_at = 0
        self.flash_owners = {}
        self.test_owner = None
        self.clients = {}
        self.events = deque(maxlen=100)
        self.errors = deque(maxlen=100)
        self.error_hook = None
        self.history = []
        self.history_id = 0

    def record(self, action, ok, err=None, msg=""):
        entry = {"t": time.strftime("%Y-%m-%d %H:%M:%S"), "a": _sanitize_text(action), "ok": bool(ok),
                 "err": _sanitize_text(err) if err else None, "msg": _sanitize_text(msg)}
        self.events.append(entry)
        if not ok:
            self.errors.append(entry)
        return entry

    def record_error(self, action, err, msg="", *, report=True):
        self.record(action, False, err, msg or err)
        if report and self.error_hook is not None:
            try:
                self.error_hook(f"{action}")
            except Exception:
                logging.getLogger(__name__).exception("auto diagnostics hook failed")

    @property
    def revision(self):
        return f"{self.instance}:{self.version}"

    def artnet(self):
        t = self.transport
        manual, muted = self.engine.manual_override_state()
        return {
            "host": t.target_host,
            "port": t.port,
            "protocol": t.protocol,
            "dry_run": t.dry_run,
            "universe_offset": t.universe_offset,
            "nodes": self.nodes,
            "error": self.output_error,
            "merge_in": self.merger.status(),
            "fixture_crud": True,
            "manual_fixtures": manual,
            "muted_fixtures": muted,
            "test_fixture": self.engine.fixture_test_state(time.monotonic()),
        }

    def status(self):
        e = self.engine
        return {"status": {"driver": "artnet", "ma2": "logged_in", "mock": False, "live_luma": True,
                           "hall_trial": False, "halted": False, "recovering": False,
                           "show": {"name": e.show_name, "source": "artnet"},
                           "blackout_epoch": e.blackout_epoch,
                           "blackout": {"phase": "active" if e.blackout else "idle"},
                           "artnet": {**self.artnet(), "locked_fixtures": e.locked_fixture_ids()},
                           "capabilities": {"driver": "artnet", "local_faders": True, "local_flash": True,
                                            "local_effects": True, "programmer": False, "executors": False,
                                            "fixture_release": True, "fixture_lock": True, "rgbw": True},
                           "readiness": {"connection": "ready", "show": {"state": "matched", "name": e.show_name},
                                         "actions": ACTIONS}}}

    def config(self):
        e = self.engine
        plan = e.plan
        hall = plan.get("hall", {})
        return {"config": {"fixtures": plan["fixtures"], "groups": plan["groups"], "scenes": e.scenes_for_client(),
                           "hall": hall, "dmx_map": plan.get("dmx_map", {}),
                           "revision": self.revision, "show": e.show_name, "plan": plan.get("plan", {}),
                           "attrs": {"pan": {"min": -270, "max": 270}, "tilt": {"min": -135, "max": 135}},
                           "presets": [], "pages": [1], "desk_pages": plan.get("desk_pages", []), "custom_colors": normalize_custom_colors(plan.get("custom_colors")), "scene_order_version": 1, "scene_fade": plan["scene_fade"],
                           "plans": [],
                           "focus_markers": plan.get("focus_markers", plan.get("markers",
                                                       hall.get("focus_markers", hall.get("markers", [])))),
                           "trusses": plan.get("trusses", hall.get("trusses", []))}}

    def light(self, frames=None):
        e = self.engine
        values, meta = e.build_live_values(frames)
        if self.output_error:
            for entry in meta.values():
                entry["freshness"] = "stale"
        self.values_revision += 1
        return {"values_revision": self.values_revision, "group_masters": e.get_group_masters(e.plan["groups"]), "master": e.master, "bpm": e.bpm,
                "speed_master": f"×{round(e.speed_master, 2):g}", "speed_master_factor": round(e.speed_master, 2),
                "shown": values, "tracked": {}, "page": 1, "live": values, "values_meta": meta}

    def _validate_universes(self, plan):
        _check_universe_offset([int(f.get("universe", 1)) for f in plan.get("fixtures", [])],
                               self.transport.protocol, self.transport.universe_offset)

    def switch_plan(self, plan: dict, *, persist: bool = True):
        self._validate_universes(plan)
        prepared = self.engine.prepare_plan(plan)
        if persist:
            prepared.save()
        self.engine.load_plan(prepared.plan, persist=False)
        self.engine.stop_fixture_test()
        self.engine.reset_group_masters()
        self.test_owner = None
        for selected in self.clients.values():
            selected.clear()
        self.flash_owners.clear()
        self.history.clear()
        self.version += 1
        frames = self.render_merged(time.monotonic())
        self.flush(frames, time.monotonic(), force=True)
        self.broadcast(self.status())
        self.broadcast(self.config())
        self.broadcast(self.light(frames))
        self.broadcast(self.scenes())
        self.broadcast(self.history_frame())

    def render_merged(self, now: float | None = None):
        local_frames = self.engine.render_universes(now, apply_group_masters=False)
        frames = self.merger.apply(local_frames, now)
        self.engine.apply_fixture_locks(frames, local_frames)
        self.engine.apply_group_masters(frames)
        self.engine.apply_fixture_mutes(frames)
        return self.engine.apply_blackout(frames)

    def scenes(self):
        e = self.engine
        running = {sid: on or sid in e.flashing or e.flash_levels.get(sid, 0) > 0 for sid, on in e.scene_running.items()}
        meta = {"source": "artnet", "freshness": "stale" if self.output_error else "fresh",
                "updated_at": time.time()}
        return {"running": running, "running_meta": dict.fromkeys(running, meta),
                "panel_running": {sid: True for sid, on in running.items() if on},
                "flashing": sorted(e.flashing), "faders": e.scene_faders}

    @staticmethod
    def _evict(queue):
        while not queue.empty():
            queue.get_nowait()
        queue.put_nowait(None)

    def enqueue(self, queue, text, telemetry):
        """Non-blocking enqueue; sheds oldest telemetry before touching command replies."""
        if queue.full():
            items = queue._queue
            for i, item in enumerate(items):
                if item is not None and item[0]:
                    del items[i]
                    break
            else:
                if telemetry:
                    return False
                # Sustained overflow of non-droppable frames: drop the stalled client.
                self.clients.pop(queue, None)
                self._evict(queue)
                return False
        queue.put_nowait((telemetry, text))
        return True

    def broadcast(self, message):
        if not self.clients:
            return
        text = _dumps_safe(message)
        telemetry = any(key in message for key in _TELEMETRY_KEYS)
        for queue in tuple(self.clients):
            self.enqueue(queue, text, telemetry)

    def history_frame(self):
        return {"history": [{k: v for k, v in entry.items() if not k.startswith("_")}
                            for entry in self.history]}

    def command(self, msg, selected, owner):
        e, action = self.engine, msg.get("a")
        manual = {"dim", "color", "rgb", "rgbw", "white", "zoom", "focus", "strobe", "pan", "tilt", "pan_tilt",
                  "mute", "fixture_mute", "fixture_release", "programmer_clear"}
        scenes = {"scene_go", "scene_off", "scene_fader", "all_off"}
        if action == "undo":
            latest = next ( (entry for entry in reversed(self.history) if entry["undo"] and not entry["done"]), None)
            if latest is None or type(msg.get("n")) is not int or msg["n"] != latest["n"]:
                raise ValueError("Unknown or stale undo entry")
            before = latest["_before"]
            with e._manual_lock:
                if "manual" in before:
                    e.manual = deepcopy(before["manual"])
                    e._muted = set(before["muted"])
                    e._manual_order = before["manual_order"].copy()
                    e._ramps = {k: v for k, v in e._ramps.items() if k[1] in ("scene", "flash")}
                if "scene_faders" in before:
                    for attr in ("scene_faders", "scene_targets", "scene_running", "_scene_order"):
                        setattr(e, attr, before[attr].copy())
                    e._ramps = {k: v for k, v in e._ramps.items() if k[1] != "scene"}
                now = time.monotonic()
                for key, (duration, start, target) in before.get("ramps", {}).items():
                    e._ramps[key] = (now, duration, start, target)
                if "blackout" in before:
                    e.set_blackout(before["blackout"])
            latest["done"] = True
            return
        before = None
        if action in manual | scenes | {"blackout", "blackout_clear"}:
            with e._manual_lock:
                now = time.monotonic()
                e.tick(now)
                if action in manual:
                    before = {"manual": deepcopy(e.manual), "muted": set(e._muted), "manual_order": e._manual_order.copy()}
                elif action in scenes:
                    before = {attr: getattr(e, attr).copy() for attr in ("scene_faders", "scene_targets", "scene_running", "_scene_order")}
                else:
                    before = {"blackout": e.blackout}
                if action in manual | scenes:
                    before["ramps"] = {}
                    for (ident, attr), (begin, duration, start, target) in e._ramps.items():
                        if (action in scenes and attr == "scene") or (action in manual and attr not in ("scene", "flash")):
                            value = e.scene_faders[ident] if attr == "scene" else e.manual[ident][attr]
                            before["ramps"][(ident, attr)] = (max(0, duration - (now - begin)), deepcopy(value), deepcopy(target))
        result = self._command(msg, selected, owner)
        if action in EDITS:
            self.history.clear()
        if before is not None:
            ids = msg.get("ids") if isinstance(msg.get("ids"), list) else selected
            key = (action, tuple(sorted(map(str, ids))) if action in manual else msg.get("id"))
            labels = {"dim": "Яркость", "color": "Цвет", "rgb": "Цвет", "rgbw": "Цвет",
                      "white": "Белый", "zoom": "Зум", "focus": "Фокус", "strobe": "Стробоскоп",
                      "pan": "Панорама", "tilt": "Наклон", "pan_tilt": "Положение",
                      "mute": "Приглушение", "fixture_mute": "Приглушение", "fixture_release": "Освобождение приборов",
                      "programmer_clear": "Сброс ручного управления", "scene_go": "Запуск сцены",
                      "scene_off": "Остановка сцены", "scene_fader": "Фейдер сцены", "all_off": "Остановка всех сцен",
                      "blackout": "Затемнение", "blackout_clear": "Снятие затемнения"}
            what = labels[action] + (f": {msg['id']}" if action in scenes and msg.get("id") is not None else
                                     f": {', '.join(map(str, ids))}" if action in manual and action != "programmer_clear" else "")
            now = time.monotonic()
            last = self.history[-1] if self.history else None
            if action in {"dim", "color", "rgb", "rgbw", "pan_tilt", "scene_fader"} and last and not last["done"] and last["_key"] == key and now - last["_at"] <= 1.8:
                last.update(t=time.strftime("%H:%M:%S"), what=what, _at=now)
            else:
                self.history_id += 1
                self.history.append({"n": self.history_id, "t": time.strftime("%H:%M:%S"), "a": action,
                                     "what": what,
                                     "undo": True, "done": False, "reason": "", "_before": before, "_key": key, "_at": now})
                self.history = self.history[-30:]
        return result

    def _command(self, msg, selected, owner):
        e = self.engine
        a, sid = msg["a"], msg.get("id")
        if not isinstance(a, str):
            raise ValueError("Invalid action")
        if a in EDITS and msg.get("config_revision", self.revision) != self.revision:
            raise ValueError("Stale configuration")
        if (a.startswith("scene_") or a in {"effect_update", "effect_tune", "chaser_update"}) and sid is not None and a != "scene_create":
            if sid not in e.scenes or msg.get("scene_identity", e.scenes[sid]["identity"]) != e.scenes[sid]["identity"]:
                raise ValueError("Unknown or stale scene")
        if a == "group_master_set":
            if not any(group["id"] == sid for group in e.plan["groups"]):
                raise ValueError("Unknown group")
            e.set_group_master(sid, msg["v"])
        elif a == "group_masters_reset":
            e.reset_group_masters()
        elif a == "scene_page_set":
            if sid not in e.scenes:
                raise ValueError("Unknown scene")
            page_id = msg.get("page_id")
            if "page_id" not in msg or (page_id is not None and (not isinstance(page_id, str) or not any(p["id"] == page_id for p in e.plan.get("desk_pages", [])))):
                raise ValueError("Unknown desk page")
            scene = e.scenes[sid]
            previous = dict(scene)
            scene["page_id"] = page_id
            try:
                e.save()
            except Exception:
                scene.clear()
                scene.update(previous)
                raise
            self.version += 1
        elif a == "custom_colors_save":
            colors = e.save_custom_colors(msg.get("colors"))
            self.version += 1
            return {"custom_colors": colors}
        elif a == "desk_pages_save":
            pages = sanitize_desk_pages(msg.get("pages"))
            previous_pages = e.plan.get("desk_pages", [])
            previous_scenes = deepcopy(e.plan["scenes"])
            e.plan["desk_pages"] = pages
            prune_scene_pages(e.plan["scenes"], pages)
            try:
                e.save()
            except Exception:
                e.plan["desk_pages"] = previous_pages
                for scene, previous in zip(e.plan["scenes"], previous_scenes):
                    scene.clear()
                    scene.update(previous)
                raise
            self.version += 1
        elif a == "fixture_test_start":
            e.start_fixture_test(sid, msg.get("dim", 50), msg.get("ttl_s", 20))
            self.test_owner = owner
        elif a == "fixture_test_stop":
            if e.stop_fixture_test(sid):
                self.test_owner = None
        elif a == "select_fixtures":
            selected[:] = _ids(e, msg["ids"])
        elif a == "select_group":
            group = next((g for g in e.plan["groups"] if g["id"] == sid), None)
            if not group:
                raise ValueError("Unknown group")
            selected[:] = _ids(e, group["fixtures"])
        elif a == "clear":
            selected.clear()
        elif a == "programmer_clear":
            e.programmer_clear()
        elif a in {"color", "rgb", "rgbw"}:
            ids = e.fixture_ids(msg.get("ids", selected))
            rgb = msg.get("rgb", [msg.get(k) for k in "rgb"])
            fade = msg.get("fade", 0)
            white = _white_value(msg["w"]) if msg.get("w") is not None else None
            e.set_manual(ids, "rgb", rgb, fade)
            if white is not None:
                e.set_manual(ids, "w", white, fade)
        elif a == "white":
            e.set_manual(e.fixture_ids(msg.get("ids", selected)), "w",
                         _white_value(msg.get("v", msg.get("w"))), msg.get("fade", 0))
        elif a == "fixture_lock":
            ids = msg.get("ids") if msg.get("ids") is not None else selected
            locked = msg.get("locked", True)
            capture_frames = None
            if locked is True:
                now = time.monotonic()
                e.tick(now)
                local_pre = e._render(False)
                merged_pre = self.merger.apply(local_pre, now)
                e.apply_fixture_locks(merged_pre, local_pre)
                capture_frames = e.apply_fixture_mutes(merged_pre)
            return {"locked_fixtures": e.set_fixture_lock(ids, locked, frames=capture_frames)}
        elif a in {"fixture_mute", "mute"}:
            e.set_fixture_mute(msg.get("ids", selected), msg.get("muted", True))
        elif a == "pan_tilt":
            ids = e.fixture_ids(msg.get("ids", selected))
            pan, tilt, fade = number(msg["pan"]), number(msg["tilt"]), number(msg.get("fade", 0), 0, 3600)
            e.set_manual(ids, "pan", pan, fade)
            e.set_manual(ids, "tilt", tilt, fade)
        elif a == "fixture_release":
            return {"released": e.release_fixtures(msg.get("ids", selected))}
        elif a in {"dim", "zoom", "focus", "strobe", "pan", "tilt"}:
            e.set_manual(selected, a, msg["v"], msg.get("fade", 0))
        elif a == "master":
            e.master = number(msg["v"])
        elif a == "bpm_set":
            e.bpm = number(msg.get("bpm", msg.get("v")), 1, 1000)
        elif a == "bpm_tap":
            e.tap_tempo()
        elif a == "speed_master_set":
            e.set_speed_master(msg.get("v", msg.get("factor", 1.0)))
        elif a == "effect_phase_reset":
            e.reset_effect_phase()
        elif a == "chaser_update":
            e.tick(time.monotonic())
            scene = e.update_chaser(msg["id"], direction=msg.get("direction"), step_fade=msg.get("step_fade"))
            self.version += 1
            return {"scene": scene}
        elif a == "effect_tune":
            persist = msg.get("persist", True)
            if type(persist) is not bool:
                raise ValueError("Expected boolean persist")
            e.tick(time.monotonic())
            scene = e.tune_effect(msg["id"], speed_mult=msg.get("speed_mult"), rate_hz=msg.get("rate_hz"),
                                  smoothness=msg.get("smoothness"), step_fade=msg.get("step_fade"),
                                  persist=persist)
            if persist:
                self.version += 1
            return {"scene": scene}
        elif a in {"blackout", "blackout_clear"}:
            target = msg.get("target", "restore" if msg.get("release") is True else "blackout")
            if target not in {"restore", "blackout"}:
                raise ValueError("Invalid blackout target")
            active = a == "blackout" and target == "blackout"
            if not active and msg.get("blackout_epoch", e.blackout_epoch) != e.blackout_epoch:
                raise ValueError("Stale blackout restore")
            e.set_blackout(active)
            if active:
                self.flash_owners.clear()
        elif a in {"scene_go", "scene_off"}:
            method = e.scene_go if a == "scene_go" else e.scene_off
            method(sid, msg.get("fade"))
            if a == "scene_off":
                self.flash_owners.pop(sid, None)
        elif a == "scene_fader":
            e.scene_fader(sid, msg["v"])
        elif a == "all_off":
            for scene_id in e.scenes:
                e.scene_off(scene_id, msg.get("fade"))
            self.flash_owners.clear()
        elif a in {"scene_flash_start", "scene_flash_ping", "scene_flash_stop"}:
            if e.blackout and a == "scene_flash_ping":
                raise ValueError("Flash disabled during blackout")
            token = (owner, msg.get("flash_token"))
            if a == "scene_flash_start":
                if sid not in e.scenes:
                    raise ValueError("Unknown scene")
                mode = msg.get("mode")
                if mode is None:
                    mode = e.scenes[sid].get("flash_mode") or "temp"
                if mode not in {"temp", "flash"}:
                    raise ValueError("Invalid flash mode")
                e.scene_flash_start(sid, mode=mode)
                self.flash_owners[sid] = token
            elif self.flash_owners.get(sid) == token:
                if a == "scene_flash_ping":
                    e.scene_flash_ping(sid)
                else:
                    self.flash_owners.pop(sid)
                    e.scene_flash_stop(sid)
        elif a in PLAN_EDITS and not (a == "fixture_update" and
                                     any(key in msg for key in ("pos", "fixtures", "positions", "fixture"))):
            plan = deepcopy(e.plan)
            result = _edit_plan(plan, msg)
            self._validate_universes(plan)
            e.apply_plan_edit(e.prepare_plan(plan))
            for selection in self.clients.values():
                selection[:] = [fid for fid in selection if fid in e.fixtures]
            self.version += 1
            return result
        elif a in EDITS:
            result = _edit(e, msg, selected)
            if a == "group_delete":
                e.prune_group_masters(group["id"] for group in e.plan["groups"])
            self.version += 1
            return result
        elif a not in {"plan_editing", "edit_begin", "edit_end"}:
            raise ValueError("Unsupported Art-Net action")

    def flush(self, frames, now, *, force=False):
        removed = (set(self._last_sent_frames) - set(frames)) if self._last_sent_frames else set()
        if removed:
            outgoing = {**{u: bytes(512) for u in removed}, **frames}
            force = True
        else:
            outgoing = frames
        if (not force and not self.output_error and frames == self._last_sent_frames
                and now - self._last_send_at < 1):
            return True
        sent = self.transport.send_frame(outgoing)
        if sent:
            self._last_sent_frames, self._last_send_at = frames, now
        error = None if sent else "UDP send failed"
        if error != self.output_error:
            self.output_error = error
            if error:
                self.record_error("flush", error)
            else:
                self.record("flush", True, None, "UDP send recovered")
            self.broadcast(self.status())
            self.broadcast(self.light(frames))
            self.broadcast(self.scenes())
        return sent

    async def output_loop(self):
        e = self.engine
        previous, last_update, last_light = None, 0, 0
        light_pending = False
        scene_state = None
        status_state = None
        merger_error = None
        last_merge_packets = 0
        last_loop_error = (None, 0.0)
        while True:
            try:
                now = time.monotonic()
                expired = e.tick(now)
                if self.test_owner is not None and e._fixture_test is None:
                    self.test_owner = None
                    expired = True
                for sid in self.flash_owners.keys() - e.flashing.keys():
                    self.flash_owners.pop(sid)
                frames = self.render_merged(now)
                self.flush(frames, now, force=expired)
                changed = previous != frames
                previous = frames
                state = (dict(e.scene_faders), dict(e.scene_running), set(e.flashing), dict(e.flash_levels), e.master, e.bpm, e.speed_master, e.blackout)
                mstat = self.merger.status(now)
                if mstat["error"] != merger_error:
                    merger_error = mstat["error"]
                    if merger_error:
                        self.record_error("merger", merger_error)
                current_status = (mstat["enabled"], mstat["active"], tuple(mstat["sources"]), mstat["error"],
                                  e.manual_override_state())
                status_changed = current_status != status_state
                if status_changed:
                    status_state = current_status
                scenes_due = expired or status_changed or scene_state != state or now - last_update >= 1
                light_pending = light_pending or changed
                light_due = scenes_due or (light_pending and now - last_light >= 0.08)
                if self.clients:
                    if expired or status_changed or (scenes_due and mstat["enabled"] and mstat["packets_received"] != last_merge_packets):
                        self.broadcast(self.status())
                        last_merge_packets = mstat["packets_received"]
                    if light_due:
                        self.broadcast(self.light(frames))
                        light_pending, last_light = False, now
                    if scenes_due:
                        self.broadcast(self.scenes())
                if scenes_due:
                    scene_state, last_update = state, now
            except asyncio.CancelledError:
                raise
            except Exception as exc:
                text = f"{type(exc).__name__}: {exc}"
                mono = time.monotonic()
                if last_loop_error[0] != text or mono - last_loop_error[1] >= 5:
                    logging.getLogger(__name__).exception("Art-Net output loop error")
                    self.record_error("output_loop", text)
                    last_loop_error = (text, mono)
                await asyncio.sleep(0.1)
                continue
            await asyncio.sleep(max(0, 1 / self.transport.fps - (time.monotonic() - now)))


async def _write(ws, queue):
    while (item := await queue.get()) is not None:
        await ws.send_text(item[1])
    await ws.close(code=1013)


async def _json_object(request, *, limit=None):
    raw = bytearray()
    async for chunk in request.stream():
        if limit is not None and len(raw) + len(chunk) > limit:
            raise HTTPException(400, f"Request body must be at most {limit} bytes")
        raw.extend(chunk)
    try:
        body = json.loads(raw) if raw else {}
    except ValueError as exc:
        raise HTTPException(400, "Invalid JSON") from exc
    if not isinstance(body, dict):
        raise HTTPException(400, "Expected JSON object")
    return body


def create_artnet_app(plan: dict | None = None, *, target_host: str = "127.0.0.1", protocol: str = "artnet",
                      dry_run: bool = False, universe_offset: int = 0,
                      merge_in: bool = False, merge_mode: str = "htp", merge_port: int = 6454,
                      state_path: Path | None = None, shows_dir: Path | None = None,
                      static_dir: Path | None = None, bind_host: str = "0.0.0.0",
                      settings_path: Path | None = None, hall_trial: bool = False,
                      auto_diag_upload: bool | None = None) -> FastAPI:
    active_plan = plan if plan is not None else default_empty_plan()
    engine = _ArtNetEngine(active_plan, state_path)
    _check_universe_offset([u for u, *_ in engine.patch.values()], protocol, universe_offset)
    transport = ArtNetTransport(target_host, protocol=protocol, fps=30, dry_run=dry_run,
                                broadcast=target_host.endswith(".255"), universe_offset=universe_offset)
    merger = ArtNetInMerger(enabled=merge_in, mode=merge_mode, listen_port=merge_port,
                            universe_offset=universe_offset)
    show = _Show(engine, transport, merger)
    show.error_hook = lambda reason: auto_diag_report(reason)
    library_dir = Path(shows_dir) if shows_dir else (
        Path(state_path).parent / "shows" if state_path else Path.home() / ".luma" / "artnet-shows"
    )
    diag_uploader = ArtNetDiagUploader()
    if auto_diag_upload is None:
        auto_diag_upload = True
        if settings_path is not None:
            try:
                auto_diag_upload = read_settings_pair(Path(settings_path))[0].get("auto_diag_upload", True) is not False
            except Exception:
                pass
    auto_diag_upload = bool(auto_diag_upload) and not dry_run
    auto_diag_last = [-1e9]
    diag_tasks = set()
    client_error_last = [-1e9]
    program_root = Path(__file__).resolve().parents[1]
    version_root = program_root if (program_root / "VERSION").is_file() else Path(__file__).resolve().parent
    last_sniff = None
    last_sniff_at = None
    sniff_task = None

    @asynccontextmanager
    async def lifespan(app):
        task = asyncio.create_task(show.output_loop())
        orphan = asyncio.create_task(browser_update.watch_orphan(app, program_root))
        try:
            yield
        finally:
            task.cancel()
            orphan.cancel()
            with suppress(asyncio.CancelledError):
                await orphan
            for pending in tuple(diag_tasks):
                pending.cancel()
            with suppress(asyncio.CancelledError):
                await task
            merger.close()
            transport.close()

    app = FastAPI(lifespan=lifespan)
    app.state.instance = uuid.uuid4().hex
    app.state.exit_code = 0
    app.state.updating = bool(os.environ.get('MA2_UPDATE_ID'))
    app.state.update_hold = os.environ.get('MA2_UPDATE_ID')
    app.state.server = None
    app.state.update_launch = None
    loopback = register_mode_api(app, settings_path, 'artnet', hall_trial)
    register_artnet_restart(app, loopback)

    def updating():
        if app.state.updating and app.state.update_hold:
            current = browser_update.status(program_root)
            if current.get('id') == app.state.update_hold and current['phase'] in browser_update.TERMINAL:
                app.state.updating = False
        return app.state.updating

    def update_busy():
        return bool(updating() or (sniff_task is not None and not sniff_task.done()) or diag_uploader._sending)

    async def update_gate(*, restart=False):
        if update_busy():
            return False
        app.state.updating = True  # no await between the check and closing the gate
        return True

    def update_reopen():
        app.state.updating = False
        app.state.update_hold = None

    def update_stop():
        app.state.exit_code = 0  # code 3 is the mode switch, not an external update
        if app.state.server is not None:
            app.state.server.should_exit = True

    def update_health():
        return {'version': panel_version(version_root), 'pid': os.getpid(), 'instance': app.state.instance,
                'operation': os.environ.get('MA2_UPDATE_ID', '')}

    browser_update.register(app, program_root, lambda request: bool(
        request.client and request.client.host in ('127.0.0.1', '::1')), update_gate, update_reopen, update_stop,
        update_health, lambda: app.state.update_launch, update_busy, settings_path=settings_path)
    app.state.engine, app.state.transport, app.state.merger, app.state.show = engine, transport, merger, show
    app.state.diagnostic_uploader = diag_uploader

    def auto_diag_report(reason: str):
        if dry_run or auto_diag_upload is not True or diag_uploader._sending:
            return
        now = time.monotonic()
        if now - auto_diag_last[0] < 900:
            return
        try:
            loop = asyncio.get_running_loop()
        except RuntimeError:
            return
        auto_diag_last[0] = now
        recent = "; ".join(f"{err['a']}: {err['err'] or err['msg']}" for err in list(show.errors)[-3:])
        note = f"auto:{reason} recent errors: {recent}"

        async def upload():
            try:
                frames = show.render_merged(time.monotonic())
                status_info = {**show.artnet(), "universes": {str(u): list(d) for u, d in frames.items()}}
                report = build_artnet_relay_report(
                    status=status_info, plan=engine.plan, sniff=last_sniff, note=note,
                    panel_version=panel_version(Path(__file__).resolve().parents[1]))
                await asyncio.to_thread(diag_uploader.queue, str(uuid.uuid4()), report)
            except asyncio.CancelledError:
                raise
            except Exception:
                logging.getLogger(__name__).debug("auto diagnostic upload failed", exc_info=True)

        task = loop.create_task(upload())
        diag_tasks.add(task)
        task.add_done_callback(diag_tasks.discard)

    @app.websocket("/ws")
    async def websocket(ws: WebSocket):
        if not _origin_allowed(ws.headers):
            await ws.close(code=1008)
            return
        await ws.accept()
        selected, queue = [], asyncio.Queue(maxsize=64)
        for frame in (show.status(), show.config(), show.light(), show.history_frame(), show.scenes(), {"chaser_draft": None}):
            queue.put_nowait((False, _dumps_safe(frame)))
        show.clients[queue] = selected
        writer = asyncio.create_task(_write(ws, queue))
        try:
            while queue in show.clients:
                try:
                    msg = await ws.receive_json()
                except ValueError:
                    msg = {}
                if not isinstance(msg, dict):
                    msg = {}
                if not isinstance(msg.get("a"), str):
                    msg = {**msg, "a": ""}
                ack = {"a": msg.get("a"), "request_id": msg.get("request_id")}

                def send_ack(payload):
                    if queue in show.clients:
                        show.enqueue(queue, _dumps_safe(payload), False)
                try:
                    previous_history = show.history_frame()
                    result = show.command(msg, selected, queue)
                    sent = (msg["a"] not in OUTPUT_ACTIONS
                            or show.flush(show.render_merged(time.monotonic()), time.monotonic(), force=True))
                except (KeyError, ValueError, TypeError, OSError, OverflowError) as exc:
                    ack.update(ok=False, outcome="failed", err=str(exc), code="action_failed")
                    show.record_error(str(msg.get("a")), f"{type(exc).__name__}: {exc}", report=False)
                    send_ack(ack)
                    continue
                if sent:
                    ack.update(ok=True, outcome="sent", command_evidence=["sent"])
                    if result:
                        ack.update(result)
                else:
                    ack.update(ok=False, outcome="failed", command_evidence=["failed"],
                               err=show.output_error, code="action_failed")
                    show.record_error(str(msg.get("a")), show.output_error or "send failed", report=False)
                send_ack(ack)
                if msg["a"] in SCENE_BROADCAST_ACTIONS | {"undo", "all_off"}:
                    show.broadcast(show.scenes())
                if msg["a"] == "undo":
                    show.broadcast(show.status())
                    show.broadcast(show.light(show.render_merged(time.monotonic())))
                # Local state changes survive a failed send and will be retried on the next tick.
                if msg["a"] in EDITS or msg["a"] in {"effect_tune", "chaser_update"}:
                    show.broadcast(show.config())
                if msg["a"] in PLAN_EDITS | {"scene_page_set", "desk_pages_save", "custom_colors_save"}:
                    frames = show.render_merged(time.monotonic())
                    show.broadcast(show.light(frames))
                    show.broadcast(show.scenes())
                if msg["a"] in {"group_master_set", "group_masters_reset"}:
                    show.broadcast(show.light(show.render_merged(time.monotonic())))
                if msg["a"] in {"fixture_test_start", "fixture_test_stop"}:
                    show.broadcast(show.status())
                    show.broadcast(show.light(show.render_merged(time.monotonic())))
                if msg["a"] == "fixture_lock":
                    show.broadcast(show.light(show.render_merged(time.monotonic())))
                if msg["a"] in {"blackout", "blackout_clear", "fixture_lock"}:
                    show.broadcast(show.status())
                if show.history_frame() != previous_history:
                    show.broadcast(show.history_frame())
        except WebSocketDisconnect:
            pass
        finally:
            show.clients.pop(queue, None)
            if show.test_owner is queue:
                engine.stop_fixture_test()
                show.test_owner = None
                now = time.monotonic()
                frames = show.render_merged(now)
                show.flush(frames, now, force=True)
                show.broadcast(show.status())
                show.broadcast(show.light(frames))
            for sid, (owner, _) in list(show.flash_owners.items()):
                if owner is queue:
                    engine.scene_flash_stop(sid)
                    show.flash_owners.pop(sid)
            writer.cancel()
            with suppress(asyncio.CancelledError, WebSocketDisconnect, RuntimeError):
                await writer

    @app.get("/api/actions")
    async def api_actions(midi_only: str = ""):
        return {"ok": True, "driver": "artnet",
                "actions": list_action_specs(driver="artnet", midi_only=midi_only in {"1", "true"})}

    @app.get("/api/settings")
    async def settings(request: Request):
        port = request.url.port or (443 if request.url.scheme == "https" else 80)
        return {"driver": "artnet", "network": await asyncio.to_thread(discover_lan_urls, port, bind_host=bind_host),
                "settings": {"ma2": {"host": transport.target_host}, "driver": "artnet", "artnet": show.artnet()}}

    @app.get("/api/artnet/status")
    async def status():
        frames = show.render_merged(time.monotonic())
        return {**show.artnet(), "universes": {str(u): list(data) for u, data in frames.items()}}

    @app.get("/api/artnet/templates")
    async def templates():
        return {"templates": list_fixture_templates()}

    async def capture_dmx(seconds):
        nonlocal last_sniff, last_sniff_at
        last_sniff = await asyncio.to_thread(sniff_dmx, seconds=seconds, merger=merger)
        last_sniff_at = last_sniff.get("captured_at") or datetime.now(timezone.utc).isoformat()
        return last_sniff

    @app.post("/api/artnet/sniff")
    async def sniff(request: Request):
        nonlocal sniff_task
        body = await _json_object(request)
        seconds = body.get("seconds", 4.0)
        if type(seconds) not in (int, float) or (type(seconds) is float and not math.isfinite(seconds)):
            raise HTTPException(400, "seconds must be a finite number")
        if sniff_task is not None and not sniff_task.done():
            raise HTTPException(409, "DMX capture already running")
        sniff_task = asyncio.create_task(capture_dmx(float(max(0.5, min(10.0, seconds)))))
        try:
            result = await asyncio.shield(sniff_task)
        except OSError as exc:
            raise HTTPException(503, str(exc)) from exc
        return {"ok": True, "sniff": result}

    def sniff_status():
        return {"last_sniff_at": last_sniff_at, "sniff_running": sniff_task is not None and not sniff_task.done()}

    @app.get("/api/diag")
    async def diag_summary():
        artnet_info = show.artnet()
        mode_label = "Art-Net (Offline)" if artnet_info.get("dry_run") else f"Art-Net ({artnet_info.get('host', '—')})"
        return {
            "ok": True,
            "version": panel_version(version_root),
            "ma2": mode_label,
            "driver": "artnet",
            "errors": list(show.errors),
        }

    @app.get("/api/log")
    async def diag_log():
        return list(show.events)

    @app.get("/api/diag/upload")
    async def diag_status():
        return {**diag_uploader.status(), **sniff_status(), "auto_diag_upload": auto_diag_upload}

    @app.post("/api/diag/client-error")
    async def diag_client_error(request: Request):
        if not _origin_allowed(request.headers):
            raise HTTPException(403, "Origin not allowed")
        body = await _json_object(request, limit=2048)
        now = time.monotonic()
        if now - client_error_last[0] < 5:
            raise HTTPException(429, "Too many client error reports")
        client_error_last[0] = now
        code = _sanitize_text(body.get("code"))[:64] or "unknown"
        detail = _sanitize_text(body.get("detail"))[:500]
        show.record_error(f"client:{code}", detail or code, detail or code)
        return {"ok": True}

    @app.post("/api/diag/queue")
    async def diag_queue(request: Request):
        if request.headers.get("x-diag-upload") != "1":
            raise HTTPException(403, "X-Diag-Upload: 1 required")
        body = await _json_object(request, limit=8192)
        description = body.get("description", "")
        if "report_id" not in body or not isinstance(description, str):
            raise HTTPException(400, "Expected report_id and a text description")
        report = build_artnet_relay_report(
            status=await status(), plan=engine.plan, sniff=last_sniff,
            note=description, panel_version=panel_version(Path(__file__).resolve().parents[1]),
        )
        try:
            result = await asyncio.to_thread(diag_uploader.queue, body["report_id"], report)
        except UploadError as exc:
            raise HTTPException(409 if exc.code == "busy" else 400, exc.code) from exc
        return {**result, **sniff_status(), "auto_diag_upload": auto_diag_upload}

    @app.post("/api/artnet/config")
    async def configure_artnet(request: Request):
        try:
            body = await request.json()
        except ValueError as exc:
            raise HTTPException(400, "Invalid JSON") from exc
        if not isinstance(body, dict):
            raise HTTPException(400, "Expected JSON object")
        prev_transport = {
            "target_host": transport.target_host,
            "protocol": transport.protocol,
            "dry_run": transport.dry_run,
            "universe_offset": transport.universe_offset,
        }
        prev_merge = {
            "enabled": merger.enabled,
            "mode": merger.mode,
            "listen_port": merger.listen_port,
            "timeout_s": merger.timeout_s,
            "source_filter": merger.source_filter,
            "universe_offset": merger.universe_offset,
        }

        def rollback():
            with suppress(ValueError, TypeError, OSError):
                transport.configure(**prev_transport)
            with suppress(ValueError, TypeError, OSError):
                merger.configure(**prev_merge)

        try:
            host = body.get("host", body.get("target_host"))
            proto = body.get("protocol")
            dry = body.get("dry_run")
            offset = body.get("universe_offset")
            if offset is not None:
                if type(offset) is bool:
                    raise ValueError("Invalid universe_offset")
                offset = int(offset)
            _check_universe_offset([u for u, *_ in show.engine.patch.values()],
                                   transport.protocol if proto is None else proto,
                                   transport.universe_offset if offset is None else offset)
            if any(v is not None for v in (host, proto, dry, offset)):
                transport.configure(
                    target_host=host,
                    protocol=proto,
                    dry_run=dry,
                    universe_offset=offset,
                )
                if offset is not None:
                    merger.configure(universe_offset=offset)
            merge_cfg = body.get("merge_in")
            if isinstance(merge_cfg, dict):
                merger.configure(
                    enabled=merge_cfg.get("enabled"),
                    mode=merge_cfg.get("mode"),
                    listen_port=int(merge_cfg["listen_port"]) if merge_cfg.get("listen_port") is not None else None,
                    timeout_s=float(merge_cfg["timeout_s"]) if merge_cfg.get("timeout_s") is not None else None,
                    source_filter=merge_cfg.get("source_filter"),
                )
        except (ValueError, TypeError) as exc:
            rollback()
            raise HTTPException(400, str(exc)) from exc
        if settings_path is not None:
            snap = show.artnet()
            cfg = {k: snap[k] for k in ('host', 'protocol', 'universe_offset', 'dry_run')}
            cfg['merge_in'] = {k: snap['merge_in'][k] for k in ('enabled', 'mode', 'listen_port', 'timeout_s', 'source_filter')}
            try:
                save_artnet_settings(settings_path, cfg)
            except OSError as exc:
                rollback()
                raise HTTPException(500, f"Could not save Art-Net settings: {exc}") from exc
            except (ValueError, SystemExit) as exc:
                rollback()
                raise HTTPException(400, f"Could not save Art-Net settings: {exc}") from exc
        show.output_error = None
        show._last_sent_frames = None
        now = time.monotonic()
        frames = show.render_merged(now)
        show.flush(frames, now, force=True)
        show.broadcast(show.status())
        show.broadcast(show.light(frames))
        return await status()

    @app.post("/api/artnet/discover")
    async def discover(request: Request):
        force = request.query_params.get("force") in {"1", "true", "yes"}
        with suppress(ValueError, TypeError):
            body = await request.json()
            if isinstance(body, dict) and body.get("force"):
                force = True
        try:
            show.nodes = await asyncio.to_thread(transport.discover_nodes, 1.5, force=force)
        except OSError as exc:
            raise HTTPException(503, str(exc)) from exc
        show.broadcast(show.status())
        return await status()

    @app.get("/api/artnet/network")
    async def network(request: Request):
        port = request.url.port or (443 if request.url.scheme == "https" else 80)
        return await asyncio.to_thread(discover_lan_urls, port, bind_host=bind_host)

    @app.get("/api/artnet/shows")
    async def shows_list(request: Request):
        return {"current": engine.show_name, "shows": list_saved_shows(library_dir),
                "shows_dir": str(library_dir.resolve()), "can_open_folder": _is_loopback_request(request)}

    @app.post("/api/artnet/shows/open-folder")
    async def shows_open_folder(request: Request):
        if not _is_loopback_request(request):
            raise HTTPException(403, "Opening the shows folder is only available on this computer")
        if not _origin_allowed(request.headers):
            raise HTTPException(403, "Origin not allowed")
        try:
            library_dir.mkdir(parents=True, exist_ok=True)
            path = library_dir.resolve()
            _open_folder_in_os(path)
        except OSError as exc:
            raise HTTPException(500, str(exc)) from exc
        return {"ok": True, "shows_dir": str(path)}

    @app.post("/api/artnet/shows/new")
    async def shows_new(request: Request):
        body = await _json_object(request)
        name = body.get("name", "New Show")
        if not isinstance(name, str):
            raise HTTPException(400, "Show name must be a string")
        try:
            plan = create_empty_plan(sanitize_show_name(name), hall=body.get("hall"))
            save_portable_show(library_dir, plan["show_name"], plan, overwrite=False)
            show.switch_plan(plan)
        except FileExistsError as exc:
            raise HTTPException(409, f"Show {sanitize_show_name(name)!r} already exists") from exc
        except (ValueError, OSError) as exc:
            raise HTTPException(400, str(exc)) from exc
        return {"ok": True, "current": engine.show_name, "fixtures": 0, "groups": 0, "scenes": 0,
                "shows": list_saved_shows(library_dir)}

    @app.post("/api/artnet/shows/demo")
    async def shows_demo(request: Request):
        body = await _json_object(request)
        name, save = body.get("name", "Демо-зал"), body.get("save", True)
        if not isinstance(name, str) or type(save) is not bool:
            raise HTTPException(400, "Invalid name or save flag")
        try:
            plan = build_demo_plan(sanitize_show_name(name))
            show._validate_universes(plan)
            prepared = engine.prepare_plan(plan)
            if save:
                save_portable_show(library_dir, plan["show_name"], prepared.plan)
            show.switch_plan(prepared.plan, persist=save)
        except (ValueError, KeyError, TypeError, OSError) as exc:
            raise HTTPException(400, str(exc)) from exc
        return {"ok": True, "current": engine.show_name, "fixtures": len(engine.fixtures),
                "groups": len(engine.plan["groups"]), "scenes": len(engine.scenes),
                "shows": list_saved_shows(library_dir)}

    @app.get("/api/artnet/shows/formats")
    async def shows_formats():
        formats = []
        for adapter in list_adapters():
            source_path = find_show_source(library_dir, engine.show_name, engine.plan, adapter.id)
            available, reason = adapter.check_export(engine.plan, source_path=source_path)
            formats.append({"id": adapter.id, "label": adapter.label, "extensions": adapter.extensions,
                            "can_import": adapter.can_import, "can_export": adapter.can_export,
                            "export_available": available, "export_reason": reason})
        return {"show": engine.show_name, "formats": formats}

    def show_export_args(format):
        try:
            adapter = get_adapter(format)
            filename = sanitize_show_name(engine.show_name) + adapter.extensions[0]
            plan = engine.export_show()
            source_path = find_show_source(library_dir, engine.show_name, plan, adapter.id)
            return adapter, filename, plan, source_path
        except ValueError as exc:
            raise HTTPException(400, str(exc)) from exc

    async def render_export(adapter, plan, source_path):
        try:
            return await asyncio.to_thread(adapter.export_bytes, plan, source_path=source_path)
        except (ValueError, KeyError, TypeError, OSError, tarfile.TarError, EOFError) as exc:
            raise HTTPException(400, str(exc)) from exc

    async def export_selection(request, plan, source_path):
        body = {}
        if request.method == "POST":
            with suppress(ValueError, TypeError):
                body = await request.json() or {}
        include = body.get("include", request.query_params.get("include"))
        scene_ids = body.get("scene_ids", request.query_params.get("scene_ids"))
        if isinstance(scene_ids, str):
            scene_ids = scene_ids.split(",")
        try:
            selected_categories = categories(include)
            filtered = select_transfer(plan, selected_categories, scene_ids)
        except (ValueError, TypeError) as exc:
            raise HTTPException(400, str(exc)) from exc
        is_selective = (
            selected_categories != categories(None)
            or (scene_ids is not None and len(filtered.get("scenes", [])) < len(plan.get("scenes", [])))
        )
        effective_source = None if (is_selective and filtered.get("fixtures")) else source_path
        return filtered, effective_source

    @app.get("/api/artnet/shows/export")
    @app.post("/api/artnet/shows/export")
    async def shows_export(request: Request, format: str = "luma"):
        adapter, filename, plan, source_path = show_export_args(format)
        plan, source_path = await export_selection(request, plan, source_path)
        available, reason = adapter.check_export(plan, source_path=source_path)
        if not available:
            raise HTTPException(409, reason)
        raw, _ = await render_export(adapter, plan, source_path)
        disposition = f'attachment; filename="{filename}"' if filename.isascii() else (
            "attachment; filename*=UTF-8''" + quote(filename, safe=""))
        return Response(raw, media_type="application/json" if adapter.id == "luma" else "application/x-tar",
                        headers={"Content-Disposition": disposition})

    @app.get("/api/artnet/shows/export/preview")
    @app.post("/api/artnet/shows/export/preview")
    async def shows_export_preview(request: Request, format: str = "luma"):
        adapter, filename, plan, source_path = show_export_args(format)
        plan, source_path = await export_selection(request, plan, source_path)
        available, reason = adapter.check_export(plan, source_path=source_path)
        report = None
        if available:
            try:
                _, report = await render_export(adapter, plan, source_path)
            except HTTPException as exc:
                return {"ok": False, "format": adapter.id, "filename": filename, "available": True,
                        "reason": str(exc.detail), "report": None}
        return {"ok": available, "format": adapter.id, "filename": filename, "available": available,
                "reason": reason, "report": report}

    @app.post("/api/artnet/shows/save")
    async def shows_save(request: Request):
        body = {}
        with suppress(ValueError, TypeError):
            raw = await request.json()
            if isinstance(raw, dict):
                body = raw
        try:
            name = sanitize_show_name(body.get("name") or engine.show_name)
            old_name = engine.show_name
            data = engine.export_show()
            if find_show_source(library_dir, old_name, data):
                source_path = copy_show_source(library_dir, old_name, name, plan=data)
                if source_path is not None:
                    data["source"]["source_file"] = source_path.name
            else:
                delete_show_sources(library_dir, name)
            save_portable_show(library_dir, name, data)
            engine.plan["show_name"] = name
            if "source" in data:
                engine.plan["source"] = data["source"]
            engine.save()
        except (ValueError, OSError) as exc:
            raise HTTPException(400, str(exc)) from exc
        show.version += 1
        show.broadcast(show.status())
        show.broadcast(show.config())
        return {"ok": True, "name": name, "shows": list_saved_shows(library_dir)}

    @app.post("/api/artnet/shows/switch")
    async def shows_switch(request: Request):
        try:
            body = await request.json()
            name = sanitize_show_name((body or {}).get("name"))
            plan_data = load_portable_show(library_dir, name)
            show.switch_plan(plan_data)
        except FileNotFoundError as exc:
            raise HTTPException(404, str(exc)) from exc
        except (ValueError, KeyError, TypeError, OSError) as exc:
            raise HTTPException(400, str(exc)) from exc
        return {"ok": True, "current": engine.show_name, "fixtures": len(engine.fixtures),
                "scenes": len(engine.scenes), "shows": list_saved_shows(library_dir)}

    @app.delete("/api/artnet/shows/{name}")
    async def shows_delete(name: str):
        try:
            safe = sanitize_show_name(name)
            if safe == engine.show_name:
                raise HTTPException(400, "Cannot delete the active show")
            removed = delete_portable_show(library_dir, safe)
        except ValueError as exc:
            raise HTTPException(400, str(exc)) from exc
        if not removed:
            raise HTTPException(404, "Show not found")
        return {"ok": True, "shows": list_saved_shows(library_dir)}

    import_errors = (ValueError, KeyError, TypeError, OSError, tarfile.TarError, EOFError)

    async def parse_show_upload(request: Request, format: str, name: str):
        max_bytes = 50 * 1024 * 1024
        content_length = request.headers.get("content-length")
        if content_length and content_length.isdigit() and int(content_length) > max_bytes:
            raise HTTPException(413, "Show archive exceeds 50 MB limit")
        chunks = bytearray()
        async for chunk in request.stream():
            chunks.extend(chunk)
            if len(chunks) > max_bytes:
                raise HTTPException(413, "Show archive exceeds 50 MB limit")
        raw = bytes(chunks)
        adapter = detect_adapter(name, raw) if format == "auto" else get_adapter(format)
        if not adapter.can_import:
            raise ValueError(f"Import unsupported for {adapter.id}")
        options = {}
        if adapter.id == "anzhee" and "max_scenes" in request.query_params:
            options["max_scenes"] = int(request.query_params["max_scenes"])
        filename = name or f"{adapter.id}{adapter.extensions[0]}"
        plan_data = await asyncio.to_thread(adapter.import_bytes, raw, filename, **options)
        return adapter, filename, raw, plan_data

    async def import_show(request: Request, format: str, *, legacy_luma: bool = False):
        name = request.query_params.get("name", "")
        save_copy = request.query_params.get("save", "1") not in {"0", "false"}
        try:
            adapter, _, raw, plan_data = await parse_show_upload(request, format, name)
            if adapter.id == "luma" and name and (not legacy_luma or not plan_data.get("show_name")):
                plan_data["show_name"] = sanitize_show_name(name)
            include = categories(request.query_params.get("include"))
            mode = request.query_params.get("mode", "replace")
            if mode == "merge":
                plan_data, imported = merge_transfer(engine.export_show(), plan_data, include)
            elif mode == "replace":
                plan_data = select_transfer(plan_data, include)
                imported = {"patch": len(plan_data.get("fixtures", [])), "layout": len(plan_data.get("fixtures", [])) if "layout" in include else 0,
                            "groups": len(plan_data.get("groups", [])),
                            "scenes": sum(not is_chaser(s) for s in plan_data.get("scenes", [])),
                            "chasers": sum(is_chaser(s) for s in plan_data.get("scenes", []))}
            else:
                raise ValueError("Invalid import mode")
            show._validate_universes(plan_data)
            prepared = engine.prepare_plan(plan_data)
            if adapter.id == "anzhee" and mode == "replace":
                path = save_show_source(library_dir, prepared.show_name, adapter.id, raw, ephemeral=not save_copy)
                prepared.plan["source"]["source_file"] = path.name
            if save_copy:
                save_portable_show(library_dir, prepared.show_name, prepared.export_show())
            show.switch_plan(prepared.plan, persist=save_copy)
        except import_errors as exc:
            raise HTTPException(400, str(exc)) from exc
        return {"ok": True, "format": adapter.id, "current": engine.show_name, "fixtures": len(engine.fixtures),
                "groups": len(engine.plan["groups"]), "scenes": len(engine.scenes), "imported": imported,
                "shows": list_saved_shows(library_dir)}

    @app.post("/api/artnet/shows/import/preview")
    async def shows_import_preview(request: Request, format: str = "auto", name: str = ""):
        try:
            adapter, filename, _, plan_data = await parse_show_upload(request, format, name)
            show_name = sanitize_show_name(plan_data.get("show_name") or filename)
            fixtures = plan_data.get("fixtures", [])
            layout = fixtures or plan_data.get("fixture_layout", [])
            groups = plan_data.get("groups", [])
            scenes = plan_data.get("scenes", [])
            for entries in (fixtures, layout, groups, scenes):
                if not isinstance(entries, list) or any(not isinstance(entry, dict) for entry in entries):
                    raise ValueError("Invalid show data")
            layout_count = sum(f.get("x") is not None or f.get("y") is not None for f in layout)
            if plan_data.get("has_layout"):
                layout_count = len(layout)
            chasers = sum(is_chaser(scene) for scene in scenes)
        except import_errors as exc:
            raise HTTPException(400, str(exc)) from exc
        return {
            "ok": True,
            "format": adapter.id,
            "format_label": adapter.label,
            "show_name": show_name,
            "counts": {"patch": len(fixtures), "layout": layout_count, "groups": len(groups),
                       "scenes": len(scenes) - chasers, "chasers": chasers},
            "has_layout": bool(layout_count or plan_data.get("has_layout")),
        }

    @app.post("/api/artnet/shows/import")
    async def shows_import(request: Request, format: str = "auto"):
        return await import_show(request, format)

    @app.post("/api/artnet/shows/import-anzhee")
    async def shows_import_anzhee(request: Request):
        return await import_show(request, "anzhee")

    @app.post("/api/artnet/shows/import-luma")
    async def shows_import_luma(request: Request):
        return await import_show(request, "luma", legacy_luma=True)

    root = Path(static_dir) if static_dir else Path(__file__).resolve().parents[1] / "static"
    ui = root / "luma" if (root / "luma").is_dir() else root

    @app.get("/")
    @app.get("/luma/")
    async def home():
        if not (ui / "index.html").is_file():
            raise HTTPException(404, "LUMA UI is not built")
        return FileResponse(ui / "index.html", headers={"Cache-Control": "no-cache"})

    app.mount("/assets", StaticFiles(directory=ui / "assets", check_dir=False))
    app.mount("/luma", StaticFiles(directory=ui, check_dir=False))
    return app


def run_artnet_server(argv, *, settings_path: Path | None = None):
    import sys
    import uvicorn
    parser = argparse.ArgumentParser(description="LUMA standalone Art-Net / sACN server")
    source = parser.add_mutually_exclusive_group()
    source.add_argument("--anzhee-show", type=Path)
    source.add_argument("--plan", type=Path)
    parser.add_argument("--settings", type=Path, default=None)
    parser.add_argument("--artnet-host", "--artnet-target", default=None)
    parser.add_argument("--artnet-protocol", choices=("artnet", "sacn", "both"), default=None)
    parser.add_argument("--universe-offset", type=int, default=None)
    merge = parser.add_mutually_exclusive_group()
    merge.add_argument("--merge-in", dest="merge_in", action="store_true", default=None)
    merge.add_argument("--no-merge-in", dest="merge_in", action="store_false")
    parser.add_argument("--merge-mode", choices=("htp", "ltp_luma", "ltp_external"), default=None)
    parser.add_argument("--merge-port", type=int, default=None)
    parser.add_argument("--port", type=int, default=None)
    parser.add_argument("--host", default=None)
    parser.add_argument("--max-scenes", type=int, default=24)
    parser.add_argument("--state", type=Path)
    parser.add_argument("--shows-dir", type=Path)
    dry = parser.add_mutually_exclusive_group()
    dry.add_argument("--dry-run", dest="dry_run", action="store_true", default=None)
    dry.add_argument("--live", dest="dry_run", action="store_false")
    parser.add_argument("--open-browser", action="store_true")
    args = parser.parse_args(argv)
    settings_path = args.settings if args.settings is not None else settings_path
    settings = read_settings_pair(settings_path)[0] if settings_path is not None else {}
    cfg = effective_artnet_settings(settings)
    merge_cfg = cfg['merge_in']
    pick = lambda cli, saved: cli if cli is not None else saved
    port = pick(args.port, settings.get('port', 8080))
    bind_host = pick(args.host, settings.get('bind', '0.0.0.0'))
    if args.anzhee_show:
        from .anzhee_import import parse_anzhee_show
        plan = parse_anzhee_show(args.anzhee_show, max_scenes=args.max_scenes)
    elif args.plan:
        plan = json.loads(args.plan.read_text(encoding="utf-8-sig"))
    else:
        plan = default_empty_plan()
    browser_update.recover_pending(Path(__file__).resolve().parents[1])
    app = create_artnet_app(plan, target_host=pick(args.artnet_host, cfg['host']),
        protocol=pick(args.artnet_protocol, cfg['protocol']), dry_run=pick(args.dry_run, cfg['dry_run']),
        universe_offset=pick(args.universe_offset, cfg['universe_offset']),
        merge_in=pick(args.merge_in, merge_cfg['enabled']), merge_mode=pick(args.merge_mode, merge_cfg['mode']),
        merge_port=pick(args.merge_port, merge_cfg['listen_port']), state_path=args.state, shows_dir=args.shows_dir,
        bind_host=bind_host, settings_path=settings_path, hall_trial=(Path(__file__).parent / 'HALL_TRIAL').exists())
    app.state.merger.configure(timeout_s=merge_cfg['timeout_s'], source_filter=merge_cfg['source_filter'])
    server = uvicorn.Server(uvicorn.Config(app, host=bind_host, port=port, log_level='info'))
    app.state.server = server
    app.state.update_launch = {'args': [a for a in sys.argv[1:] if a != '--open-browser'], 'ports': [port]}
    async def serve():
        task = asyncio.create_task(open_browser_when_ready(server, port, '/')) if args.open_browser and bind_host in ('127.0.0.1', '0.0.0.0', 'localhost') else None
        try:
            await server.serve()
        finally:
            if task:
                task.cancel()
                await asyncio.gather(task, return_exceptions=True)
    asyncio.run(serve())
    sys.exit(getattr(app.state, 'exit_code', 0))
