"""Bridge: panels over WebSocket, one Telnet link to grandMA2."""

import argparse
import asyncio
import json
import logging
import math
import mimetypes
import os
import re
import shutil
import socket
import sys
import subprocess
import tempfile
from secrets import token_urlsafe
import time
import uuid
from contextvars import ContextVar
import xml.etree.ElementTree as ET
from collections import deque
from contextlib import asynccontextmanager
from logging.handlers import RotatingFileHandler
from pathlib import Path
from urllib.parse import urlsplit

import uvicorn
from fastapi import FastAPI, Request, WebSocket, WebSocketDisconnect
from fastapi.staticfiles import StaticFiles
from fastapi.responses import FileResponse

from .commands import (FULL, PLAN_WRITES, SIMPLE, SLIDERS, ActionError, apply_move, build, can_move, check_jog, check_move, exec_page, find, exec_verdict,
                      head_lines, is_error_reply, load_config, movers, page_number, parse_executors, parse_executors_meta, parse_label, parse_running, scale,
                      absolute, check_dmx_map, check_uid, parse_address, parse_rdm_list, parse_type_footprints, parse_type_names, patch_plan, patch_rows, type_no, DMX_CANARY, DMX_CHUNK, dmx_lua, dmx_span, dmx_intervals, dmx_read_chunks, live_from_dmx, parse_dmx,
                      parse_positions, parse_ma2_objects, group_slot_empty, mirrored, pan_flip, rel_lines, select_line, store_lines, targets, unrecognised_lines, validate_hall, validate_height_z, validate_truss_t, validate_truss_payload)
from .color_palette import normalize_custom_colors
from .group_masters import (sanitize_desk_pages, prune_scene_pages,
                            normalize_group_master_value, build_group_masters_map)
from .fixtures import merge_fixtures, parse_export, parse_group_export, save_config
from .focus import (calibration_points_for_fixture, deg_to_pct, dmx_to_head_pos, has_non_collinear,
                    head_dmx_span, interpolate_head, pct_to_deg, validate_calibration, validate_marker_payload)
from .migrations import SITE_KEYS, legacy_archive_path, migrate_config, merge_settings
from .show_plans import _plan_paths, auto_plan, read_plan, validate_auto_plan, plan_path as show_plan_path
from . import show_files
from .api import DIAG_HINTS, PROBE_COMMANDS, register as register_api  # noqa: F401 (PROBE_COMMANDS: tests)
from .link import HALTED, LOGIN_OK, NO_LINK, PROMPT, READY, STALE, UNKNOWN, VAR, MA2Link, Throttle, clean  # noqa: F401 (tests import several from here)
from .scene_recovery import generation_path, journal_path, scene_identity_state
from .scenes import canonical_exec, identify_scenes, merge_scenes, new_local_scene, new_scene, ordered_scenes, slot_candidates
from .status_evidence import Evidence
from .protocol import RequestWindow, fixture_sample_times
from .scene_runtime import (
    GrandMasterBlackout, transition_lines, store_scene, confirm_manual_scene,
    confirm_desk_scene, confirm_chaser_scene, create_chaser, finalize_chaser,
    store_chaser_step_output, store_chaser_step_prog, grand_probe_command,
)
from .actions import list_action_specs
from .commands import LINK_REQUIRED, READINESS_ACTIONS, fade_suffix, failure
from .commands import nudge_step
from .hall_trial import ENABLED as HALL_TRIAL

if not HALL_TRIAL:
    from .mock import start_mock
from .windows_asyncio import install_windows_transport_recovery
from . import exports
from . import rdm_search
from . import diagnostic_upload
from types import SimpleNamespace
from .safety import (
    validate_settings, without_passwords, DEFAULT_MA2,
    effective_master, effective_speed_master, effective_safety,
    load_secret, load_settings, make_guard, redact,
)

log = logging.getLogger("bridge")
HERE = Path(__file__).parent.parent


def _data_dir() -> Path:
    value = os.environ.get("LUMA_DATA_DIR")
    return Path(value).expanduser().resolve() if value else HERE


DATA_DIR = _data_dir()
LOOPBACK = ("127.0.0.1", "::1")
SHOW_POLL_S = 2  # ListVar while waiting for a loaded show; tests shorten it
READ_RETRY_S = 30  # back off temporary profile/Lua failures without restarting the bridge
READ_ATTEMPTS = 3
SHOW_RECONFIRM_DEADLINE_S = 4.0
SCENE_EXEC_CONFIRM_TTL_S = 5.0


def is_loopback(request: Request) -> bool:
    return (request.client.host if request.client else "") in LOOPBACK


# «История»: names, and which actions change only the desk (shown in the list, not undone by the panel)
HISTORY_NAMES = {"dim": "Яркость", "color": "Цвет", "move": "Позиция", "jog": "Позиция", "nudge": "Позиция", "aim": "Позиция",
                 "preset_go": "Пресет позиции", "focus_marker_go": "Точка фокуса", "focus_follow": "Ведение цели",
                 "zoom": "Zoom", "focus": "Focus", "strobe": "Стробоскоп", "scene_fader": "Фейдер сцены", "scene_go": "Сцена",
                 "scene_off": "Сцена выкл", "scene_flash_start": "Flash", "scene_flash_stop": "Flash выкл",
                 "scene_kind_set": "Тип сцены", "scene_reorder": "Порядок сцен", "bpm_set": "Темп (BPM)", "chaser_create": "Создание чейзера",
                 "chaser_update": "Параметры чейзера", "chaser_generate": "Генерация чейзера",
                 "chaser_draft_start": "Черновик чейзера", "chaser_draft_capture": "Шаг чейзера",
                 "chaser_draft_add_scene": "Шаг чейзера из сцены", "chaser_draft_remove_step": "Удаление шага чейзера",
                 "chaser_draft_preview": "Просмотр шага чейзера", "chaser_draft_cancel": "Отмена чейзера",
                 "chaser_draft_commit": "Сохранение чейзера",
                 "blackout": "Затемнение", "blackout_clear": "Сброс затемнения", "scene_create": "Запись сцены", "scene_rename": "Имя сцены",
                 "scene_delete": "Удаление сцены", "page_save": "Имя страницы", "group_save": "Группа", "group_delete": "Удаление группы",
                 "group_store_ma2": "Группа в MA2", "preset_save": "Пресет", "preset_delete": "Удаление пресета",
                 "focus_marker_save": "Точка фокуса", "focus_marker_delete": "Удаление точки фокуса", "focus_marker_calibrate": "Калибровка фокуса",
                 "truss_save": "Ферма", "truss_delete": "Удаление фермы", "programmer_clear": "Сброс ручного",
                 "layout_save": "Расстановка",
                 "hall_save": "Форма зала", "fixture_flag": "Прибор", "beam_home": "Луч", "beam_invert": "Луч", "dmx_map": "Каналы DMX",
                 "scenes_import": "Сцены из MA2", "fixtures_fetch": "Приборы из MA2", "ma2_import": "Группы и пресеты из MA2",
                 "show_load": "Загрузка шоу", "show_new": "Новое шоу", "show_bind": "План шоу", "plan_copy": "Копия плана", "page_go": "Страница", "undo": "Откат"}
HISTORY_LIGHT = {"dim", "color", "move", "jog", "nudge", "aim", "preset_go", "focus_marker_go", "focus_follow", "zoom", "focus", "strobe"}
def _chaser_order(steps, direction):
    if direction == "backward":
        return list(reversed(steps))
    if direction == "bounce":
        return (list(steps) + list(steps[-2:0:-1]))[:24]
    if direction == "random":
        import random as _rnd
        out = list(steps)
        if len(out) > 1:
            _rnd.Random(len(out) * 31 + 7).shuffle(out)
            if out == list(steps):
                out = out[1:] + out[:1]
        return out
    return list(steps)


SCENE_PLAYBACK = {"scene_go", "scene_off"}
LIGHT_ACTIONS = HISTORY_LIGHT | SCENE_PLAYBACK | {"scene_fader", "blackout", "master", "bpm_set", "scene_flash_start", "scene_flash_stop", "highlight", "highlight_off", "ma2_preset_go"}
HISTORY_DESK = {"scene_go", "scene_off", "blackout", "bpm_set", "scene_create", "chaser_create", "chaser_update",
                "chaser_generate", "chaser_draft_commit", "scene_rename", "page_save", "group_store_ma2", "show_load", "show_new",
                "show_bind", "plan_copy", "page_go", "programmer_clear"}
MISSING = object()


def create_app(cfg: dict, mock: bool, config_path: str, settings: dict | None = None, password: str = "",
               settings_path: str | Path | None = None, capture: bool = False, *, live_luma: bool = False) -> FastAPI:
    live_luma = (live_luma or HALL_TRIAL) and not mock
    settings_path = Path(settings_path) if settings_path is not None else Path(config_path).parent / "settings.json"
    if Path(config_path).exists():
        archive = legacy_archive_path(config_path, cfg)
        cfg, migrated_settings = migrate_config(config_path, settings_path, archive_path=archive)
        settings = merge_settings(migrated_settings, settings or {})
    def working_file():
        try:
            return Path(config_path).read_text(encoding="utf-8")
        except FileNotFoundError:
            return None

    working_revision = working_file()
    adopted_archive = None

    def save_working_plan(data, *, before_replace=None):
        nonlocal working_revision
        revision = json.dumps(data, ensure_ascii=False, indent=2)
        if before_replace is None:
            save_config(config_path, data)
        else:
            save_config(config_path, data, before_replace=before_replace)
        working_revision = revision

    scenes = identify_scenes(cfg.get("scenes", []))
    ordered = ordered_scenes(scenes, cfg.get("scene_order_version") == 1)
    if working_revision is not None and scenes != cfg.get("scenes", []):
        save_working_plan({**cfg, "scenes": scenes})
    settings = settings or {}
    cfg = {**cfg, "scenes": ordered, "scene_order_version": 1}
    lab_group_masters = {} if mock and settings.get("lab_group_masters") is True else None
    config_attrs = cfg.get("attrs", {})
    settings_path = Path(settings_path)
    original_attrs = cfg.get("attrs", {})
    cfg = {**cfg, "attrs": {k: {**original_attrs.get(k, {}), **settings.get("attrs", {}).get(k, {})}
                            for k in original_attrs.keys() | settings.get("attrs", {}).keys()}}
    features = {k: settings.get("features", {}).get(k, True)
                for k in ("dim", "color", "move", "zoom", "focus", "strobe", "scenes", "store")}
    attr_names = set()

    def get_config_attrs():
        return original_attrs

    def refresh_attr_names():
        attr_names.clear()
        attr_names.update(cfg["attrs"].get("color", {}).get("names", ["ColorRGB1", "ColorRGB2", "ColorRGB3"]))
        for spec in cfg["attrs"].values():
            for key in ("cmd", "rel_cmd"):
                attr_names.update(re.findall(r'Attribute "([^"]+)"', spec.get(key, "")))
        add_strobe_attrs(cfg.get("dmx_map", {}))

    def add_strobe_attrs(maps):
        for spec in maps.values():
            name = spec.get("strobe", {}).get("attr", "")
            if re.fullmatch(r"[A-Za-z0-9_]+", name):
                attr_names.add(name)
    refresh_attr_names()
    ma2 = {**DEFAULT_MA2, **cfg.get("ma2", {}), **settings.get("ma2", {})}
    # a config.json written for the spec's draft carries /o: on the real MA2 that export silently writes no file
    ma2["export_cmd"] = re.sub(r"\s+/o(verwrite)?\s*$", "", ma2["export_cmd"], flags=re.I)
    types_tried: set[str] = set()  # successfully read fixture types in the current context
    type_retries: dict[str, tuple[int, float]] = {}  # failed attempts and next admissible read
    export_extra: set[str] = set()  # exact export lines of one diagnostics run, see /api/diag/export_probe
    chaser_draft_execs: set[str] = set()  # confirmed-empty executors owned by an active chaser recording/generation
    chaser_draft_box: dict[str, dict | None] = {"current": None}
    normal_guard = make_guard(effective_safety(settings), attr_names, ma2["export_cmd"], export_extra,
                              rdm_extra=rdm_search.RDM_GLOBAL, chaser_draft_execs=chaser_draft_execs)

    def guard(line):
        if live_luma and re.match(r"Copy\s+Cue\b.*\s/Overwrite\b", line, re.I):
            return "перезапись Cue отключена в LUMA"
        return normal_guard(line)
    try:
        empty_re = re.compile(ma2.get("exec_empty_regex", r"(?i)no objects? found|nothing found"))
    except (re.error, TypeError) as e:
        raise SystemExit(f"неверный ma2.exec_empty_regex: {e}") from e
    cfg.get("ma2", {}).pop("password", None)  # never used, never written back into config.json (main() refuses it earlier)
    safety = effective_safety(settings)
    mode = safety["mode"]
    allowed_fixtures, allowed_scenes = set(safety["allowed_fixtures"]), {str(e) for e in safety["allowed_scenes"]}
    store_execs = {str(e) for e in safety["store_execs"]}
    rate_hz = min(10, max(1, settings.get("rate_hz", cfg.get("rate_hz", 5))))
    poll_seconds = settings.get("poll_seconds", 2)
    dmx_seconds = settings.get("dmx_seconds", 0 if mock else 2)  # read-back of the desk's output for the plan; 0 = off
    export_dir = ma2.get("export_dir") or str(Path(config_path).parent / "importexport")
    if mock and not Path(export_dir).is_dir():
        export_dir = tempfile.mkdtemp()
    scene_levels = {}
    confirmed_scene_execs = {}
    scene_cache_revision = [0]
    scene_evidence = Evidence()
    value_evidence = Evidence()
    sent_evidence = Evidence("panel")
    poll_wake = asyncio.Event()
    dmx_wake = asyncio.Event()
    broadcast_lock = asyncio.Lock()
    scene_revision: dict[str, int] = {}  # revisions of observed playback state
    scene_playbacks = {"context": None, "identities": {}, "panel_running": {}, "local_running": set()}
    blackout = GrandMasterBlackout(Path(config_path).parent / "blackout.json", save_config)
    clients: set[WebSocket] = set()
    sessions: dict[WebSocket, dict] = {}  # per tab: selection and the pan/tilt the gesture started from
    state = {"values_revision": 0, "plan_epoch": 0, "master": None, "bpm": 120.0 if mock else None, "read_freshness": {"fixtures": False, "ma2": False, "scenes": False}, "shown": {}, "tracked": True, "page": None, "show": {"name": None, "source": "unknown"}, "export_file": None, "loading": None, "live": {}, "dmx": {}, "dmx_read": None, "type_reads": {}, "rdm": None, "export_trace": None, "export_probe": None,
             "show_load": {"state": "idle", "name": None, "reason": ""}, "shows": {}, "show_dirty": False,
             "sent": {}, "no_attr": {}, "panel_pos_cache": {}, "last_follow_at": None, "follow_last_sent": {}}  # what the panels display, shared; sent: {fid: attrs the panel itself put into its programmer}
    active_flashes: dict[str, dict] = {}
    active_operations = {}
    operation = ContextVar("operation", default=None)
    bridge_epoch = uuid.uuid4().hex
    state["blackout_epoch"] = 0
    config_writes = {"scene_page_set", "desk_pages_save", "custom_colors_save", "scene_fade", "scene_kind_set", "scene_reorder", "layout_save", "hall_save", "fixture_flag", "group_save", "group_delete",
                     "preset_save", "preset_delete", "focus_marker_save", "focus_marker_delete", "focus_marker_calibrate",
                     "truss_save", "truss_delete",
                     "beam_home", "beam_invert", "dmx_map", "rdm_link",
                     "scene_create", "chaser_create", "chaser_update", "chaser_generate", "chaser_draft_commit",
                     "scene_local_update", "scene_rename", "scene_delete", "scenes_delete_batch", "page_save", "scenes_import",
                     "ma2_import", "fixtures_fetch", "import_confirm_merge", "plan_copy", "show_bind",
                     "show_open_plan", "show_load", "show_new", "show_save", "show_delete", "patch_apply", "undo"}

    def revision_token():
        # The initial show identification authenticates the catalog already
        # published at connect time. Later plan epochs invalidate that catalog.
        scene_epoch = state["plan_epoch"] - int(state.get("initial_show_identified", False))
        return f"{bridge_epoch}:{scene_epoch}:{config_revision()}"

    class ActionLock(asyncio.Lock):
        async def __aenter__(self):
            await super().__aenter__()
            op = operation.get()
            if op and op["a"] in config_writes and not op.get("revision_checked"):
                current_revision = config_revision() if op["legacy_config"] else revision_token()
                if op["revision"] != current_revision:
                    op["conflict"] = True
                    self.release()
                    raise ActionError("план изменён другим клиентом; обновите данные и повторите правку")
                op["revision_checked"] = True
            if op and op.get("revision_checked"):
                op["lock_revision"] = revision_token()
                op["lock_config"] = json.loads(json.dumps({k: v for k, v in cfg.items() if k != "attrs"}))
            return self

        async def __aexit__(self, *exc):
            if (op := operation.get()) and op.get("revision_checked"):
                snap = op.pop("lock_config")
                changed = {k: snap.get(k, MISSING) for k in (set(snap) | set(cfg)) - {"attrs"}
                           if snap.get(k, MISSING) != cfg.get(k, MISSING)}
                for key, value in changed.items():
                    op.setdefault("history_before", {}).setdefault(key, value)
                if changed:
                    op["history_context"] = history_context()
                op["result_revision"] = revision_token()
                op["result_legacy_revision"] = config_revision()
                op["local_changed"] = op.get("local_changed", False) or op["result_revision"] != op["lock_revision"]
            return await super().__aexit__(*exc)

    action_lock = ActionLock()  # validate the shared-plan revision inside the same critical section
    bg: set[asyncio.Task] = set()
    ws_workers: dict[asyncio.Task, asyncio.Queue] = {}
    journal: deque[dict] = deque(maxlen=300)  # who pressed what; sliders are left out (10 per second)
    # «История»: the last 100 changes with what undoes them. ponytail: in memory, a restart forgets it.
    history: deque[dict] = deque(maxlen=100)
    history_n = [0]

    highlight_path = Path(config_path).parent / "highlight.json"
    highlight = {"state": "idle", "owner": None}
    if highlight_path.exists():
        try:
            saved = json.loads(highlight_path.read_text(encoding="utf-8"))
            if not isinstance(saved, dict) or not isinstance(saved.get("zone"), list):
                raise ValueError("неверный журнал подсветки")
            highlight.update({k: saved.get(k) for k in ("show", "zone", "target", "t")})
            highlight.update(state="stuck", reason="подсветка ожидает снятия после входа", restore_invalid=True, release_token=uuid.uuid4().hex)
        except (OSError, ValueError) as e:
            highlight.update(state="stuck", reason=str(e), restore_invalid=True, release_token=uuid.uuid4().hex)

    def status_msg():
        return {"status": {"readiness": readiness_status(), "plan_selection": plan_selection_status(), "show_file_active": bool(state.get("show_file_active")), "show_file": state.get("show_file"), "show_dirty": bool(state.get("show_dirty")), "operations": [{"request_id": op["id"], "a": op["a"], "stage": op.get("stage", "running")} for op in active_operations.values()], "recovering": bool(state.get("recovering")), "recovery_error": state.get("recovery_error"), "ma2_read": catalogue_meta(), "read_freshness": dict(state["read_freshness"]), "show_load": state["show_load"], "highlight": highlight_status(), "show": state["show"], "features": features, "no_attr": state["no_attr"], "ma2": link.state, "login": {k: link.vars.get(k) for k in ("USER", "USERRIGHTS", "USERPROFILE", "VERSION")} if link.ready else None, "mock": mock, "hall_trial": HALL_TRIAL, "live_luma": live_luma, "halted": link.halted, "last": link.last, "manual": link.manual,
                           "rdm_search": rdm.snapshot(), "blackout": dict(blackout.state), "blackout_epoch": state["blackout_epoch"],
                           "dmx_cycle_seconds": dmx_cycle.get("seconds"), "dmx_ttl": dmx_ttl(),
                           "safety": {"mode": mode, "protect_desk": safety.get("protect_desk", False), "fixtures": sorted(allowed_fixtures), "scenes": sorted(allowed_scenes),
                                      "store": sorted(store_execs), "master": safety["allow_master"] or mode == "full",
                                      "speed": safety.get("allow_speed", False) or mode == "full",
                                      "page": safety["allow_page_change"] or mode == "full",
                                      **{k: safety[k] for k in ("allow_fixture_read", "allow_highlight", "allow_show_load", "allow_show_save", "allow_group_store", "allow_layout_import", "allow_patch", "allow_rdm")}}}}

    def config_revision():
        snapshot = json.dumps(cfg, sort_keys=True, ensure_ascii=False)
        if snapshot != state.get("config_snapshot"):
            state["config_snapshot"] = snapshot
            state["config_revision"] = state.get("config_revision", 0) + 1
        return state["config_revision"]

    def config_msg():
        config_revision()
        plans = []
        for p in sorted((Path(config_path).parent / "shows").glob("*.json")):
            try:
                name = json.loads(p.read_text(encoding="utf-8-sig")).get("show")
            except (OSError, ValueError, AttributeError):
                continue
            if isinstance(name, str) and name != cfg.get("show") and name not in plans:
                plans.append(name)
        return {"config": {**{k: cfg.get(k) for k in ("groups", "ma2groups", "ma2presets", "fixtures", "scenes", "plan", "hall", "presets", "attrs", "pages", "show", "fixtures_read", "dmx_map", "scene_order_version", "scene_fade", "ma2_layout")},
                           "desk_pages": cfg.get("desk_pages", []),
                           "custom_colors": normalize_custom_colors(cfg.get("custom_colors")),
                           "focus_markers": cfg.get("focus_markers", []),
                           "trusses": cfg.get("trusses", []),
                           "dmx_map": {k: v for k, v in cfg.get("dmx_map", {}).items() if not v.get("stale") and not v.get("unsupported")},
                           "plans": plans, "revision": revision_token(), "patch": patch_rows(cfg["fixtures"])}}

    def flashing_ids():
        return sorted({entry["id"] for entry in active_flashes.values()})

    def chaser_draft_public():
        draft = chaser_draft_box["current"]
        if not draft:
            return None
        return {
            "active": True,
            "exec": draft["exec"],
            "page": draft["page"],
            "show": draft["show"],
            "scope_mode": draft["scope_mode"],
            "scope_ids": list(draft["scope_ids"]),
            "preview_cue": draft.get("preview_cue"),
            "steps": [
                {
                    "cue": st["cue"],
                    "label": st["label"],
                    "source": st["source"],
                    "preview": list(st.get("preview") or []),
                }
                for st in draft["steps"]
            ],
        }

    def chaser_step_preview(ids):
        sim = app.state.mock.simulation_output(master=False) if (mock and hasattr(app.state, "mock") and app.state.mock.simulation is not None) else None
        out = []
        for fid in ids[:16]:
            vals = None
            if sim is not None and fid in sim:
                vals = sim[fid]
            elif fid in state["live"]:
                vals = state["live"][fid]
            elif fid in state["shown"]:
                vals = state["shown"][fid]
            elif str(fid) in state["live"]:
                vals = state["live"][str(fid)]
            elif str(fid) in state["shown"]:
                vals = state["shown"][str(fid)]
            dim = round(float(vals.get("dim", 0)), 1) if isinstance(vals, dict) and isinstance(vals.get("dim"), (int, float)) else None
            rgb = vals.get("rgb") if isinstance(vals, dict) and isinstance(vals.get("rgb"), list) and len(vals.get("rgb")) == 3 else None
            out.append({"id": fid, "dim": dim, "rgb": [round(float(c), 1) for c in rgb] if rgb else None})
        return out

    def validate_chaser_fixture_ids(raw_ids):
        if not isinstance(raw_ids, list) or not raw_ids:
            raise ActionError("нужно выбрать хотя бы один прибор")
        seen = set()
        ids = []
        for raw in raw_ids:
            if isinstance(raw, bool) or not isinstance(raw, int) or raw < 1:
                raise ActionError(f"неверный id прибора: {raw!r}")
            if raw in seen:
                continue
            f = find(cfg["fixtures"], raw)
            if f.get("missing"):
                raise ActionError(f"прибора #{raw} нет в текущем шоу")
            if mode != "full" and raw not in allowed_fixtures:
                raise ActionError(f"прибор #{raw} не разрешён (allowed_fixtures)")
            seen.add(raw)
            ids.append(raw)
        if not ids:
            raise ActionError("нужно выбрать хотя бы один прибор")
        return ids

    def build_pattern_step_commands(step):
        if not isinstance(step, dict):
            raise ActionError("шаг паттерна должен быть объектом")
        items = step.get("items")
        if not isinstance(items, list) or not items:
            raise ActionError("шаг паттерна должен содержать хотя бы одну группу приборов")
        color_spec = cfg.get("attrs", {}).get("color", {})
        color_names = color_spec.get("names", ["ColorRGB1", "ColorRGB2", "ColorRGB3"])
        is_cmy = color_spec.get("mode", "rgb") == "cmy"
        lines = []
        for item in items:
            if not isinstance(item, dict):
                raise ActionError("элемент шага должен быть объектом")
            ids = validate_chaser_fixture_ids(item.get("ids"))
            item_lines = []
            if "dim" in item and item["dim"] is not None:
                dv = item["dim"]
                if isinstance(dv, bool) or not isinstance(dv, (int, float)) or not math.isfinite(dv) or not 0 <= dv <= 100:
                    raise ActionError("dim: нужно число 0-100")
                item_lines.append(f"At {round(float(dv), 1):g}")
            if "preset" in item and item["preset"] is not None:
                pr = str(item["preset"]).strip()
                if not re.fullmatch(r"\d+\.\d+", pr):
                    raise ActionError("preset: нужен номер в формате 4.1")
                item_lines.append(f"At Preset {pr}")
            elif "rgb" in item and item["rgb"] is not None:
                rgb = item["rgb"]
                if (not isinstance(rgb, list) or len(rgb) != 3
                        or any(isinstance(c, bool) or not isinstance(c, (int, float)) or not math.isfinite(c) or not 0 <= c <= 100 for c in rgb)):
                    raise ActionError("rgb: нужен массив [r, g, b] от 0 до 100")
                vals = [100.0 - float(c) if is_cmy else float(c) for c in rgb]
                for cname, cv in zip(color_names, vals):
                    item_lines.append(f'Attribute "{cname}" At {round(cv, 1):g}')
            if not item_lines:
                raise ActionError("элемент шага должен задавать dim, rgb или preset")
            lines.append("Fixture " + " + ".join(str(fid) for fid in ids))
            lines.extend(item_lines)
        return lines

    def scenes_msg():
        values, meta = scene_evidence.snapshot(sc["id"] for sc in cfg["scenes"])
        panel_execs = panel_running_execs()
        local_running = local_running_scenes()
        panel_running = {
            sc["id"]: True
            for sc in cfg["scenes"]
            if (sc.get("storage") == "local" and sc["id"] in local_running)
            or (sc.get("exec") and panel_execs.get(sc["exec"]) == sc.get("identity"))
        }
        return {"running": values, "running_meta": meta, "panel_running": panel_running, "flashing": flashing_ids(), "faders": dict(scene_levels)}

    dmx_wall_offset = time.time() - time.monotonic()

    def values_meta():
        attrs = sent_evidence.snapshot(k for k in sent_evidence.records if k.startswith("sent:"))[1]
        records = list(attrs.values())
        summary = ({"source": "panel", "freshness": "fresh" if any(m["freshness"] == "fresh" for m in records) else "stale",
                    "updated_at": max(m["updated_at"] for m in records)} if records else
                   {"source": "unknown", "freshness": "unknown", "updated_at": None})
        master = value_evidence.snapshot(["master"])[1]["master"]
        if master["freshness"] != "fresh":
            master = sent_evidence.snapshot(["master"])[1]["master"]
        seen = fixture_sample_times(cfg["fixtures"], state["live"], dmx_cycle["seen"], 0)
        now = time.monotonic()
        return {**attrs, "shown": summary,
                "master": master,
                "live_at": {fid: stamp + dmx_wall_offset for fid, stamp in seen.items()},
                "live_age": {fid: round(max(0.0, now - stamp), 3) for fid, stamp in seen.items()},
                "live": value_evidence.snapshot(["live"], ttl=dmx_ttl())[1]["live"]}

    def known_shown():
        """Only unexpired panel-sent attributes; this is never output readback."""
        values = sent_evidence.snapshot(k for k in sent_evidence.records if k.startswith("sent:"))[0]
        known = {}
        for fid, entry in state["shown"].items():
            fresh = {attr: value for attr, value in entry.items() if values.get(f"sent:{fid}:{attr}") is not None}
            if fresh:
                known[fid] = fresh
        return known

    def invalidate_evidence():
        had_evidence = bool(scene_evidence.records or value_evidence.records or sent_evidence.records
                            or state["shown"] or state["live"] or state["dmx"] or state["master"] is not None)
        scene_evidence.invalidate()
        value_evidence.invalidate()
        sent_evidence.invalidate()
        state["shown"], state["sent"], state["live"], state["dmx"] = {}, {}, {}, {}
        state["master"], state["tracked"] = None, False
        for session in sessions.values():
            session["base"] = None
        if had_evidence:
            spawn_broadcast({**scenes_msg(), **shown_msg(), "dmx": {}})

    def shown_msg():
        state["values_revision"] += 1
        # Panel-sent values only; none of these are physical readback.
        sent = {fid: {k: v for k, v in entry.items() if k in state["sent"].get(fid, ())} for fid, entry in known_shown().items()}
        return {**({"group_masters": build_group_masters_map(cfg.get("groups", []), lab_group_masters)} if lab_group_masters is not None else {}), "values_revision": state["values_revision"], "master": state["master"], "bpm": state["bpm"], "speed_master": effective_speed_master(settings, cfg)["id"], "shown": {fid: entry for fid, entry in sent.items() if entry}, "tracked": state["tracked"], "page": state["page"], "live": state["live"], "values_meta": values_meta(),
                **({"simulation": app.state.mock.simulation_output() if link.ready else {}} if mock and hasattr(app.state, "mock") else {})}

    def session_msg(ws, msg):
        if sessions.get(ws, {}).get("simple"):
            return {**msg,
                    **({"config": {k: msg["config"].get(k) for k in ("scenes", "pages", "revision")}} if "config" in msg else {}),
                    **({"status": {k: v for k, v in msg["status"].items() if k != "readiness"}} if "status" in msg else {})}
        return msg

    async def broadcast(msg, skip=None):
        # Preserve publication order across clients, including a disconnect's invalidation.
        # A stalled browser is removed rather than holding up later snapshots indefinitely.
        async with broadcast_lock:
            for ws in list(clients):
                if ws is skip:
                    continue
                try:
                    await asyncio.wait_for(ws.send_json(session_msg(ws, msg)), timeout=.5)
                except Exception:
                    clients.discard(ws)
                    try:
                        await asyncio.wait_for(ws.close(code=1013), timeout=.5)
                    except Exception:
                        pass

    def spawn_broadcast(msg):
        task = asyncio.create_task(broadcast(msg))
        bg.add(task)
        task.add_done_callback(bg.discard)

    def history_context():
        return (state["plan_epoch"], state["show"].get("name"), cfg.get("show"), link._gen)

    def history_reason(entry, owner=False):
        if not owner and entry.get("undo_state") == "in_progress":
            return "откат выполняется"
        if entry.get("undo_error"):
            return "откат прерван: " + entry["undo_error"]
        if entry.get("kind") == "light" and entry.get("blackout_epoch", 0) != state["blackout_epoch"]:
            return "после общего гашения или восстановления связи прежний свет не восстанавливается"
        if any(sent_evidence.clock() - stamp >= 6 for stamp in entry.get("basis_times", {}).values()):
            return "прежние отправленные значения устарели"
        if entry.get("context") != history_context():
            return "изменилось шоу, план или соединение"
        if state["show"].get("name") and cfg.get("show") and state["show"]["name"] != cfg["show"]:
            return "на пульте другое шоу"
        return ""

    def history_msg():
        return {"history": [{**{k: e[k] for k in ("n", "t", "a", "what", "undo", "done")},
                             "undo": e["undo"] and not bool(history_reason(e)), "reason": history_reason(e),
                             "undo_state": e.get("undo_state"), "undo_steps": e.get("undo_steps", [])} for e in history]}

    def add_history(a, what, kind=None, before=None, ids=(), context=None, basis_times=None):
        """kind: "config" (before = changed config keys) or "light" (before = {fid: values}); None: not undoable."""
        context = history_context() if context is None else context
        basis_times = basis_times if basis_times is not None else ({f"sent:{fid}:{attr}": sent_evidence.clock()
                       for fid, values in (before or {}).items() for attr in values} if kind == "light" else {})
        last = history[-1] if history else None
        if kind == "light" and last and not last["done"] and not last.get("undo_state") and last.get("blackout_epoch", 0) == state["blackout_epoch"] and last["context"] == context and last["kind"] == "light" and last["a"] == a and last["ids"] == set(ids) and time.monotonic() - last["ts"] < 3:
            for fid, v in before.items():  # one slider drag is one change: the oldest values win
                for attr, value in v.items():
                    last["before"].setdefault(fid, {}).setdefault(attr, value)
            for key, stamp in basis_times.items():
                last["basis_times"].setdefault(key, stamp)
            last["t"], last["ts"], last["undo"], last["what"] = time.strftime("%H:%M:%S"), time.monotonic(), bool(last["before"]), what
        else:
            history_n[0] += 1
            history.append({"n": history_n[0], "t": time.strftime("%H:%M:%S"), "ts": time.monotonic(), "a": a, "what": what,
                            "kind": kind, "before": before, "ids": set(ids), "undo": bool(kind and before), "done": False, "context": context, "basis_times": basis_times,
                            "blackout_epoch": state["blackout_epoch"]})
        spawn_broadcast(history_msg())

    def light_diff(before):
        """{fid: the old values of what changed since the snapshot}; a value the panel did not know before is left out."""
        changed = {}
        for fid, now in known_shown().items():
            old = before.get(fid, {})
            if diff := {k: old[k] for k in now if k in old and old[k] != now[k]}:
                changed[fid] = diff
        return changed

    def light_what(a, action, ids):
        name = HISTORY_NAMES.get(a, a)
        detail = f" {action['v']:g} %" if a == "dim" and isinstance(action.get("v"), (int, float)) else ""
        return f"{name}{detail} · приборов: {len(ids)}" if ids else name

    async def undo_light(before, s, expected_context=None, inverse=None, stages=None, inverse_times=None, expected_basis=None):
        """Send the old values back, fixture by fixture; the first refusal stops it."""
        epoch = state["blackout_epoch"]
        for fid, v in before.items():
            steps = [(k, {"a": k, "v": v[k]}) for k in ("dim", "zoom", "focus", "strobe") if k in v]
            if "rgb" in v:
                steps.append(("color", {"a": "color", "r": v["rgb"][0], "g": v["rgb"][1], "b": v["rgb"][2]}))
            if pos := {k: v[k] for k in ("pan", "tilt") if k in v}:
                steps.append(("restore_pos", {"a": "restore_pos", "pos": {fid: pos}}))
            for a, action in steps:
                if err := await execute(a, action, s, [fid], log_history=False, expected_context=expected_context, inverse=inverse, stages=stages, inverse_times=inverse_times, expected_basis=expected_basis, expected_blackout_epoch=epoch):
                    return err
        return None


    def forget_positions():
        for entry in state["shown"].values():
            entry.pop("pan", None)
            entry.pop("tilt", None)
        state["panel_pos_cache"].clear()
        state["follow_last_sent"].clear()
        for session in sessions.values():
            session["base"] = None

    def highlight_zone():
        excluded = settings.get("highlight", {}).get("exclude", [])
        return [f["id"] for f in cfg["fixtures"] if not f.get("missing") and not f.get("service")
                and f["id"] not in excluded and (mode == "full" or f["id"] in allowed_fixtures)]

    def highlight_status():
        return {"state": highlight["state"], "zone": highlight.get("zone", []),
                "target": highlight.get("target"), "reason": highlight.get("reason", ""),
                "available": highlight_zone(), "release_token": highlight.get("release_token")}

    def highlight_stuck(reason):
        highlight.update(state="stuck", reason=reason, restore_invalid=True, release_token=uuid.uuid4().hex)
        spawn_broadcast(status_msg())

    def highlight_record(reason, err=None):
        entry = {"t": time.strftime("%H:%M:%S"), "ip": "bridge", "a": "highlight_off",
                 "what": {"reason": reason}, "ok": err is None, "err": err}
        journal.append(entry)
        log.info("action %s", json.dumps(entry, ensure_ascii=False))

    def mark_light_change():
        state["last_light_at"] = time.monotonic()
        dmx_wake.set()

    async def highlight_lines(lines):
        # Callers hold action_lock. Preflight the whole operation, including restoration templates.
        zone = highlight["zone"]
        off = "Off " + select_line(zone)
        for line in lines:
            selection = re.fullmatch(r"Fixture (\d+(?: \+ \d+)*)", line)
            in_zone = selection and all(int(fid) in zone for fid in selection[1].split(" + "))
            if not in_zone and line != off and not re.fullmatch(
                    r'At \d+(?:\.\d+)?|Attribute "[A-Za-z0-9_]+" At -?\d+(?:\.\d+)?', line):
                raise ActionError("недопустимая строка подсветки")
            if why := guard(line):
                raise ActionError(why)
        link.new_action()
        gen = link._gen
        context = (gen, link._stop_epoch, state["plan_epoch"])
        for line in lines:
            if context != (link._gen, link._stop_epoch, state["plan_epoch"]):
                raise ActionError("контекст подсветки изменился; автоматическое снятие запрещено")
            ok, reply = await link.send(line, gen=gen)
            mark_light_change()
            if context != (link._gen, link._stop_epoch, state["plan_epoch"]):
                raise ActionError("контекст подсветки изменился; результат неизвестен")
            if not ok:
                if link.last and link.last.get("status") == "unknown":
                    link.close()  # reopen the session; never retry an uncertain line here
                raise ActionError(reply.strip() or "ошибка пульта")

    async def release_highlight(reason, manual_token=None):
        """Caller holds action_lock; only the recorded zone and known panel values may leave here."""
        if highlight["state"] == "idle":
            return
        try:
            manual = manual_token is not None
            if not manual and highlight.get("context") is not None and highlight["context"] != (link._gen, link._stop_epoch, state["plan_epoch"]):
                raise ActionError("контекст прежней подсветки устарел; требуется ручное подтверждение")
            if manual and (highlight["state"] != "stuck" or manual_token != highlight.get("release_token")):
                raise ActionError("подтверждение снятия подсветки устарело; подтвердите текущее предупреждение")
            if highlight.get("restore_invalid") and not manual:
                raise ActionError("подсветка устарела: автоматические Off и восстановление запрещены; проверьте Programmer на MA2")
            current = state["show"]["name"]
            if current and highlight.get("show") and current != highlight["show"]:
                raise ActionError("на пульте другое шоу: подсветка не снята")
            zone = highlight.get("zone", [])
            if not zone or any(type(fid) is not int for fid in zone):  # the recorded zone, even if the plan changed since: guard still checks every line
                raise ActionError("зона подсветки в highlight.json повреждена")
            lines = [select_line(zone), "Off " + select_line(zone)]
            for fid in zone:
                values = {} if manual else highlight.get("restore", {}).get(fid, {})
                if "dim" in values:
                    lines += [select_line([fid])] + build({"a": "dim", "v": values["dim"]}, cfg)
                color_mode = find(cfg["fixtures"], fid).get("color", cfg["attrs"].get("color", {}).get("mode", "rgb"))
                if "rgb" in values and color_mode != "none":
                    color_lines, _ = lines_for("color", dict(a="color", **dict(zip(("r", "g", "b"), values["rgb"]))), {}, [fid])
                    lines += color_lines
                attrs = {k: v for k, v in values.items() if k in ("pan", "tilt", "zoom", "focus")}
                if attrs:
                    lines += head_lines({fid: attrs}, cfg)
                if "strobe" in values:  # the attribute and range of the fixture's type (spec 24), like the slider
                    lines += lines_for("strobe", {"a": "strobe", "v": values["strobe"]}, {}, [fid])[0]
            await highlight_lines(lines)
            highlight_path.unlink(missing_ok=True)
        except (ActionError, OSError, ValueError) as e:
            highlight_stuck(str(e))
            highlight_record(reason, str(e))
            raise ActionError(str(e)) from e
        if "restore" not in highlight:
            reason += ": прежние значения панели неизвестны и не восстановлены"
            log.warning("Подсветка снята после запуска: %s", reason)
        highlight.clear()
        highlight.update(state="idle", owner=None)
        highlight_record(reason)
        await broadcast(status_msg())

    async def highlight_action(ws, action):
        a, s = action["a"], sessions[ws]
        if rdm.active and a != "highlight_off":  # light must not queue behind the search's lock (spec «Изоляция RDM»)
            raise ActionError("идёт поиск RDM; подсветка сейчас недоступна")
        await throttle.flush_all()
        async with action_lock:
            if state["loading"]:
                raise ActionError("идёт загрузка шоу", code="show_loading")
            if a == "edit_begin":
                s["editing"] = True
            elif a == "edit_end":
                s["editing"] = False
                if highlight.get("owner") is ws:
                    await release_highlight(a)
            else:
                owner = highlight.get("owner")
                if owner is not None and owner is not ws:
                    raise ActionError("подсветкой управляет другое устройство")
                if a == "highlight_off":
                    await release_highlight(a, action.get("release_token"))
                elif a == "highlight_ping":
                    if highlight["state"] != "active" or owner is not ws or not s.get("editing"):
                        raise ActionError("нет активной подсветки этой вкладки")
                    highlight["ping"] = time.monotonic()
                else:
                    if safety["allow_highlight"] is not True:
                        raise ActionError("подсветка заблокирована: allow_highlight")
                    if not s.get("editing"):
                        raise ActionError("подсветка доступна только в редакторе плана")
                    if highlight["state"] == "stuck":
                        raise ActionError("Подсветка не снята: сначала снимите подсветку")
                    zone = highlight.get("zone") if highlight["state"] == "active" else highlight_zone()
                    fid = action.get("id")
                    if not zone or type(fid) is not int or fid not in zone:
                        raise ActionError("прибор вне зоны подсветки или зона пуста")
                    level = settings.get("highlight", {}).get("level", 100)
                    at = build({"a": "dim", "v": level}, cfg)
                    first = highlight["state"] == "idle"
                    old = [i for i in zone if i != fid] if first else [highlight["target"]]
                    lines = ([select_line(old), "At 0"] if old else []) + [select_line([fid])] + at
                    # Persist before the very first dimming line; also keep the current target on changes.
                    saved = {"show": state["show"]["name"] or cfg.get("show"), "zone": zone, "target": fid, "t": time.time()}
                    save_config(str(highlight_path), saved)
                    if first:
                        # only what the panel itself sent: a default shown for display (dim 100 after a colour) is not restored
                        highlight.update(context=(link._gen, link._stop_epoch, state["plan_epoch"]), restore={i: {k: v for k, v in known_shown().get(i, {}).items()
                                                      if k in state["sent"].get(i, ())} for i in zone})
                    highlight.update(saved, state="active", owner=ws, ping=time.monotonic())
                    try:
                        await highlight_lines(lines)
                    except ActionError as e:
                        highlight_stuck(str(e))
                        raise
            await broadcast(status_msg())
        return {"ok": True, "a": a}

    async def highlight_disconnect(ws):
        async with action_lock:
            if highlight.get("owner") is ws:
                try:
                    await release_highlight("disconnect")
                except ActionError:
                    pass
                highlight["owner"] = None

    async def highlight_lease():
        while True:
            await asyncio.sleep(.5)
            async with action_lock:
                if highlight["state"] == "active" and time.monotonic() - highlight["ping"] > settings.get("highlight", {}).get("lease_s", 10):
                    try:
                        await release_highlight("lease")
                    except ActionError:
                        pass

    def show_from(reply):
        try:
            match = re.search(ma2["showfile_regex"], reply)
            name = match[1].strip() if match else ""
            return {"name": name, "source": "ma2"} if name else {"name": None, "source": "unknown"}
        except (re.error, IndexError, TypeError):
            log.warning("имя шоу не распознано: проверьте ma2.showfile_regex")
            return {"name": None, "source": "unknown"}

    def invalidate_profiles():
        dmx_wake.set()
        state["no_attr"] = {}
        # Keep operator maps for recovery, but never use them as evidence of this context.
        state["dmx"], state["live"] = {}, {}
        value_evidence.invalidate(["live"])
        for f in cfg["fixtures"]:
            f.pop("footprint", None)
        saved = cfg.setdefault("dmx_map_saved", {}) if cfg.get("dmx_map") else {}
        for k, v in cfg.get("dmx_map", {}).items():
            if not v.get("stale"):
                versions = saved.setdefault(k, [])
                if isinstance(versions, dict):  # earlier plans may hold one saved map
                    versions = saved[k] = [versions]
                if v not in versions:
                    versions.append(dict(v))
        if "dmx_map" in cfg:
            cfg["dmx_map"] = {k: {**v, "stale": True} for k, v in cfg["dmx_map"].items()}
        types_tried.clear()
        type_retries.clear()
        state.pop("dmx_retry", None)
        state.pop("types_context", None)
        state.pop("type_names", None)
        state["dmx_read"] = None
        state.pop("last_dmx_success", None)

    def update_show(show):
        if state["show"].get("name") != show.get("name"):
            if lab_group_masters is not None:
                lab_group_masters.clear()
            if highlight["state"] != "idle":
                highlight_stuck("изменился контекст шоу")
            if state["show"].get("name") is not None or show.get("name") != cfg.get("show"):
                invalidate_profiles()
            state["plan_epoch"] += 1
            scene_levels.clear()
            if show.get("name"):
                state["initial_show_identified"] = True
            invalidate_scene_offers()
            invalidate_evidence()
            state["master"] = None
            state["show_dirty"] = False
            state["read_freshness"] = dict.fromkeys(("fixtures", "ma2", "scenes"), False)
        state["show"] = show
        if history:
            spawn_broadcast(history_msg())

    async def identify_show(recover=False, reply=None, generation=None):
        generation = link._gen if generation is None else generation
        async with action_lock:
            if not await follow_desk_show(reply=reply, generation=generation, choose=True, retry=not recover):
                return
            if recover and highlight["state"] != "idle":
                # Releasing inherited Highlight could wipe hand-set values in the Programmer.
                highlight.update(state="stuck", reason="осталась после перезапуска или обрыва связи")
        if recover:
            gen = generation
            try:
                if gen != link._gen or not link.ready:
                    return
                if not state["show"].get("name") or state["show"].get("source") != "ma2":
                    raise ActionError("текущее шоу MA2 не подтверждено")
                if state.get("was_ready"):
                    check_show()
                if state.get("was_ready") and cfg["fixtures"] and safety["allow_fixture_read"] is not True:
                    raise ActionError("для восстановления Patch включите allow_fixture_read и получите приборы заново")
                if state.get("was_ready") and safety["allow_fixture_read"] is True:
                    async with action_lock:
                        result = await fetch_fixtures()
                        if not result.get("ok"):
                            raise ActionError(result.get("err", "импорт не подтверждён"))
                if gen == link._gen and link.ready:
                    state["recovering"] = False
                    state["was_ready"] = True
                    state.pop("recovery_error", None)
            except (ActionError, ValueError, OSError) as error:
                state["recovery_error"] = str(error)
        await broadcast(config_msg())
        await broadcast(status_msg())
        poll_wake.set()
        dmx_wake.set()

    # ---- raw replies for the hall (owner 2026-10-22): main() turns this on, tests and --mock do not ------------------

    captured = {"file": None, "start": False, "execs": set()}

    async def capture_replies(cmds, title):
        """Read-only lines whose reply format the code still guesses; replies go to field-data/auto/ and diag.zip."""
        out = [f"## {title} {time.strftime('%H:%M:%S')}, пульт: {link.state}"]
        async with action_lock:
            for cmd in cmds:
                if not link.ready:
                    out.append("(связь пропала)")
                    break
                ok, reply = await link.send(cmd, quiet=True)
                out.append(f"### {cmd}  (ok={ok})\n{reply!r}")
        folder = _data_dir() / "field-data" / "auto"
        try:  # a full or read-only disk loses the capture, never the bridge
            folder.mkdir(parents=True, exist_ok=True)
            captured["file"] = captured["file"] or folder / f"{time.strftime('%Y%m%d-%H%M%S')}.txt"
            with captured["file"].open("a", encoding="utf-8") as f:
                f.write(mask("\n".join(out)) + "\n\n")
            for old in sorted(folder.glob("*.txt"))[:-20]:
                old.unlink()
        except OSError as e:
            log.warning("ответы пульта не записаны в field-data/auto: %s", e)

    def spawn_capture(cmds, title):
        task = asyncio.create_task(capture_replies(cmds, title))
        bg.add(task)
        task.add_done_callback(bg.discard)

    def on_state(new):
        # Every recovery invalidates admitted work, including a line waiting for
        # the transport lock. Authentication callbacks need not change _gen.
        link._stop_epoch += 1
        if state.get("was_ready"):
            # Reuse the existing client light barrier: a late WebSocket packet
            # must not become a new intent just because recovery has finished.
            state["blackout_epoch"] += 1
        throttle.clear()
        state["recovering"] = True
        invalidate_profiles()
        invalidate_scene_offers()
        if new in READY and capture and not captured["start"]:  # once per run: a reconnect does not repeat it
            captured["start"] = True
            execs = sorted({sc["exec"] for sc in cfg.get("scenes", []) if isinstance(sc.get("exec"), str)})[:10]
            spawn_capture([*PROBE_COMMANDS, "ListShows", *(f"List Executor {e}" for e in execs)], "старт моста")
        if new in READY:
            task = asyncio.create_task(identify_show(recover=True, reply=link.listvar, generation=link._gen))
            bg.add(task)
            task.add_done_callback(bg.discard)
            return
        invalidate_evidence()
        state["show"] = {"name": None, "source": "unknown"}
        spawn_broadcast(history_msg())
        state["master"] = None
        state["read_freshness"] = dict.fromkeys(("fixtures", "ma2", "scenes"), False)
        if highlight["state"] == "active":
            highlight_stuck("нет связи с пультом")
        if new not in READY:
            forget_positions()
            spawn_broadcast(shown_msg())
            throttle.clear()  # old movements must not reach the console after it comes back
            for s in sessions.values():
                s["base"] = None
        spawn_broadcast(status_msg())

    # ---- what a tab may do in this mode -------------------------------------------------------------------------

    def reason(code, message, **params):
        return {"code": code, "message": mask(message), **({"params": safe_data(params)} if params else {})}

    def refusal(a, why):
        return {**failure(why["message"], why["code"], why.get("params")), "a": a, "reason": why}

    def link_block():
        if not link.ready:
            return reason(link.connection_phase, NO_LINK)

    def show_file_block():
        if state["loading"]:
            return reason("show_loading", "идёт загрузка шоу")
        if state.get("show_file_active"):
            return reason("show_file_busy", "выполняется операция файла шоу; управление временно недоступно")

    def standard_block(a):
        if link.halted:
            return reason("halted", HALTED)
        return blocked(a)

    def blocked(a):
        """Admission checks shared by the dispatcher and status. The link still guards every line."""
        if a in LINK_REQUIRED:
            if why := link_block():
                return why
            if state.get("recovering"):
                if a in PLAN_WRITES | {"desk_pages_save", "custom_colors_save", "scene_page_set"} and (why := show_block()):
                    return why
                return reason("recovering", "восстанавливается контекст MA2; дождитесь чтения приборов")
        if rdm.active and a not in ("rdm_stop", "rdm_check"):
            # The search owns the desk; light/patch/show operations must not queue behind its lock (spec «Изоляция RDM»).
            return reason("rdm_active", "идёт поиск RDM; свет, патч, Identify и файлы шоу сейчас недоступны (RDM)")
        if a in ('show_load', 'show_save', 'show_new') and state.get('show_file_active'):
            return reason("show_file_busy", "выполняется операция файла шоу; дождитесь результата")
        if a == "store_scene":
            return reason("scene_overwrite_disabled", "перезапись существующей сцены отключена: запишите новую сцену в пустой executor")
        feature = {"move_start": "move", "nudge": "move", "jog": "move", "aim": "move", "preset_go": "move", "preset_save": "move",
                   "focus_marker_go": "move", "focus_follow": "move",
                   "scene_fader": "scenes", "scene_go": "scenes", "scene_off": "scenes", "scene_flash_start": "scenes", "scene_flash_stop": "scenes",
                   "scene_flash_ping": "scenes", "chaser_update": "scenes", "blackout": "scenes",
                   "scene_slot_find": "store", "scene_create": "store", "scene_local_update": "store", "chaser_create": "store",
                   "chaser_generate": "store", "chaser_draft_start": "store", "chaser_draft_capture": "store",
                   "chaser_draft_add_scene": "store", "chaser_draft_remove_step": "store",
                   "chaser_draft_preview": "store", "chaser_draft_commit": "store",
                   "store_scene": "store"}.get(a, a)
        value = features.get(feature, True)
        if value is False:
            return reason("feature_disabled", f"функция «{feature}» отключена в настройках (features.{feature})")
        if isinstance(value, str):
            return reason("feature_disabled", f"функция «{feature}» заблокирована: {value}")
        if mode == "full":
            return None
        chaser_store_actions = (
            "store_scene", "scene_local_update", "scene_create", "chaser_create", "chaser_generate",
            "chaser_draft_start", "chaser_draft_capture", "chaser_draft_add_scene",
            "chaser_draft_remove_step", "chaser_draft_preview", "chaser_draft_commit",
            "scene_slot_find",
        )
        if a in chaser_store_actions and mode == "store":
            return None
        if a in ("scene_create", "scene_rename", "scene_local_update") and safety.get("protect_desk") is True:
            return None
        if a in (*chaser_store_actions, "scene_rename", "page_save"):
            return reason("safety_denied", f"запись в пульт и служебные действия заблокированы в режиме {mode}")
        if a == "master" and not safety["allow_master"]:
            return reason("safety_denied", "общая яркость (SpecialMaster 2.1) заблокирована: allow_master в settings.json")
        if a == "bpm_set" and not safety.get("allow_speed", False):
            return reason("safety_denied", "темп (SpeedMaster) заблокирован: allow_speed в settings.json")
        if a == "page_go" and not safety["allow_page_change"]:
            return reason("safety_denied", "смена страницы пульта заблокирована: allow_page_change в settings.json")
        return None

    def blackout_block():
        if mode != "full":
            return reason("safety_denied", "глобальное затемнение требует режим full")
        if blackout.state["phase"] == "unknown":
            return reason("blackout_unknown", blackout.state.get("reason", "исход затемнения неизвестен; проверьте MA2"))

    def recovery_block(a):
        if state.get("recovering") and a in ("highlight", "highlight_off", "rdm_start"):
            return reason("recovering", "восстанавливается контекст MA2")
        if a in ("rdm_prepare", "rdm_start", "rdm_check") and safety["allow_rdm"] is not True:
            return reason("safety_denied", "заблокировано: allow_rdm в настройках")

    def readiness_status():
        update = update_block()
        show_file = show_file_block()
        binding = show_block()

        def admission(a):
            if update or a in {"halt", "resume", "link_connect", "link_drop", "show_status", "scene_slot_cancel", "chaser_draft_cancel", "plan_editing", "edit_begin", "edit_end"}:
                return update
            if show_file:
                return show_file
            if a == "blackout_clear":
                if blackout.state.get("phase") != "unknown":
                    return reason("action_blocked", "сброс затемнения доступен только при неизвестном состоянии Blackout")
                return None
            if a in {"group_master_set", "group_masters_reset"} and lab_group_masters is None:
                return reason("unsupported", "Групповые мастеры поддерживаются только в режиме Art-Net/sACN")
            if a in {"highlight_off", "highlight_ping", "rdm_stop", "rdm_check"}:
                return recovery_block(a)
            if a == "highlight":
                if why := recovery_block(a):
                    return why
                if why := standard_block(a):
                    return why
                if why := link_block():
                    return why
                if binding:
                    return binding
                if safety["allow_highlight"] is not True:
                    return reason("safety_denied", "подсветка заблокирована: allow_highlight")
                return None
            if why := standard_block(a):
                return why
            if a in {"group_master_set", "group_masters_reset"}:
                return None
            if a in PLAN_WRITES | {"desk_pages_save", "custom_colors_save", "scene_page_set"}:
                return binding
            if a == "scene_slot_find":
                return link_block()
            if a == "fixtures_fetch":
                if safety["allow_fixture_read"] is not True:
                    return reason("safety_denied", "получение приборов заблокировано: allow_fixture_read")
                return link_block()
            if a in {"show_load", "show_new"} and safety["allow_show_load"] is not True:
                return reason("safety_denied", "создание или загрузка шоу заблокирована: allow_show_load")
            if a == "show_save" and safety["allow_show_save"] is not True:
                return reason("safety_denied", "сохранение шоу заблокировано: allow_show_save")
            if safety.get("protect_desk") is True and a in {
                "show_save", "show_load", "show_new", "group_store_ma2", "patch_apply",
                "chaser_create", "chaser_update", "chaser_generate", "chaser_draft_start",
                "chaser_draft_commit", "page_save", "rdm_prepare", "rdm_start",
            }:
                return reason("protect_desk", "заблокировано режимом «Не трогать grandMA2»")
            if a == "scenes_import":
                return link_block()
            if a == "blackout":
                return blackout_block()

        confirmed = state["show"]["name"] if link.ready and state["show"].get("source") == "ma2" else None
        show_state = "pending"
        if confirmed:
            show_state = binding["code"].removeprefix("show_") if binding else "matched"
        return {"connection": link.connection_phase, "show": {"state": show_state, "name": confirmed},
                "actions": {category: {a: admission(a) for a in sorted(actions)}
                            for category, actions in READINESS_ACTIONS.items()}}

    def check_ids(ids):
        if mode == "full":
            return
        bad = [i for i in ids if i not in allowed_fixtures]
        if bad:
            raise ActionError(f"прибор {bad[0]} не разрешён: впишите его в allowed_fixtures (settings.json)", code="permission_denied")

    def check_scene(ex):
        if mode != "full" and str(ex) not in allowed_scenes:
            raise ActionError(f"сцена {ex} не разрешена: впишите её в allowed_scenes (settings.json)", code="permission_denied")

    def heads(s, ids=None):
        found = movers(s["selection"] if ids is None else ids, cfg)
        if not found:
            raise ActionError("нет подвижных приборов: отметьте головы в «Зале» (Расстановка, кнопка «Голова»)")
        return found

    def selected(s):
        if not s["selection"]:
            raise ActionError("ничего не выбрано")
        check_ids(s["selection"])
        return list(s["selection"])

    def _fixture_supports_beam(fixture, attr):
        if fixture.get("missing"):
            return False
        if fixture.get("type") in state["no_attr"].get(attr, []):
            return False
        if any(str(p).lower() == attr for p in fixture.get("params") or []):
            return True
        profile = cfg.get("dmx_map", {}).get(fixture.get("type") or "", {})
        if not profile or profile.get("stale") or profile.get("unsupported"):
            return False
        return attr in profile.get("has", []) or attr in (profile.get("pos_channels") or {})

    def remember(a, action, ids, values, s, result_meta=None):
        result_meta = result_meta or {}
        if a == "master":
            state["master"] = float(action["v"])
            value_evidence.invalidate(["master"])
            sent_evidence.observe("master", state["master"])
        elif a == "bpm_set":
            state["bpm"] = round(float(action["bpm"]), 1)
        elif a == "preset_go":
            s["selection"], s["base"] = list(values), None
        elif a in ("dim", "color"):
            for fid in ids:
                if a == "color" and find(cfg["fixtures"], fid).get("color", cfg["attrs"].get("color", {}).get("mode", "rgb")) == "none":
                    continue
                entry = state["shown"].setdefault(fid, {})  # may already hold pan/tilt from movement
                state["sent"].setdefault(fid, set()).add("dim" if a == "dim" else "rgb")
                if a == "dim":
                    entry["dim"] = float(action["v"])
                else:
                    entry["rgb"] = [action["r"], action["g"], action["b"]]
                attr = "dim" if a == "dim" else "rgb"
                sent_evidence.observe(f"sent:{fid}:{attr}", entry[attr])
            state["tracked"] = True
        elif a == "scene_go":
            # Native playback leaves Programmer intact; sent values remain independent.
            pass
        elif a == "page_go":
            state["page"] = action["n"]
        for fid, v in values.items():
            state["shown"].setdefault(fid, {}).update(v)
            state["sent"].setdefault(fid, set()).update(v)
            for attr, value in v.items():
                sent_evidence.observe(f"sent:{fid}:{attr}", value)
        # Long-lived panel position cache (does not expire after 6 s; cleared only on ClearAll / show switch / disconnect)
        if exact := result_meta.get("exact_pos"):
            for fid, pos_vals in exact.items():
                state["panel_pos_cache"].setdefault(fid, {}).update(pos_vals)
                if a == "focus_follow":
                    state["follow_last_sent"].setdefault(fid, {}).update(pos_vals)
                else:
                    state["follow_last_sent"].pop(fid, None)
        elif rel := result_meta.get("rel_update"):
            rel_ids, deltas, mirror_set = rel
            expire_dmx()
            for fid in rel_ids:
                state["follow_last_sent"].pop(fid, None)
                cache = state["panel_pos_cache"].get(fid)
                if not cache:
                    live = state["live"].get(fid, {})
                    cache = {attr: pct_to_deg(attr, live[attr], cfg) for attr in ("pan", "tilt") if attr in live}
                    if not cache:
                        continue
                    state["panel_pos_cache"][fid] = cache
                f = find(cfg["fixtures"], fid)
                flip = {"pan": pan_flip(f, mirror_set), "tilt": f.get("flip_tilt") is True}
                for attr, d in deltas.items():
                    if attr in cache and d:
                        spec = cfg["attrs"][attr]
                        signed = -d if flip[attr] else d
                        cache[attr] = round(max(spec["min"], min(spec["max"], cache[attr] + signed)), 2)
        elif a in ("move", "preset_go", "restore_pos", "zoom", "focus"):
            for fid, v in values.items():
                cache = state["panel_pos_cache"].setdefault(fid, {})
                for attr in ("pan", "tilt"):
                    if attr in v:
                        cache[attr] = pct_to_deg(attr, v[attr], cfg)
                for attr in ("zoom", "focus"):
                    if attr in v:
                        cache[attr] = round(float(v[attr]), 1)
                state["follow_last_sent"].pop(fid, None)

    def lines_for(a, action, s, ids, transition_owners=(), result_meta=None):
        """MA2 lines for the action and the head values they set: {id: {attr: 0-100}}.

        Every value line sits behind an explicit `Fixture` line built from ids: the console's own selection is never relied on.
        """
        if result_meta is None:
            result_meta = {}
        if a == "move":
            if sent_evidence.clock() >= s.get("base_expires", float("inf")):
                s["base"] = None
            if s["base"] is None:
                raise ActionError("нет move_start")
            values = apply_move(s["base"], *check_move(action))
            check_ids(values)
            return head_lines(values, cfg), values
        if a in ("nudge", "jog"):
            if a == "nudge":
                ids = heads(s, selected(s))
                build(action, cfg)  # checks attr, dir and step
                deltas = {action["attr"]: action["dir"] * nudge_step(action, cfg)}
            else:
                deltas = dict(zip(("pan", "tilt"), check_jog(action)))
            check_ids(ids)
            if type(action.get("mirror", False)) is not bool:
                raise ActionError("mirror: true или false")
            mirror = mirrored(ids, cfg) if action.get("mirror") else set()
            values = {}
            for fid in ids:  # a known position follows the step, so the plan's beam keeps up
                shown, f = known_shown().get(fid, {}), find(cfg["fixtures"], fid)
                flip = {"pan": pan_flip(f, mirror), "tilt": f.get("flip_tilt") is True}
                if "pan" in shown and "tilt" in shown:
                    values[fid] = {attr: min(100, max(0, shown[attr] + (-d if flip[attr] else d) * 100 /
                                                      (cfg["attrs"][attr]["max"] - cfg["attrs"][attr]["min"]))) for attr, d in deltas.items()}
            result_meta["rel_update"] = (list(ids), dict(deltas), set(mirror))
            s["base"] = None
            return rel_lines(ids, deltas, cfg, mirror), values
        if a == "aim":
            ids = heads(s, selected(s))
            check_ids(ids)
            lines = build(action, cfg)
            values = {fid: {attr: (action[attr] - cfg["attrs"][attr]["min"]) * 100 /
                           (cfg["attrs"][attr]["max"] - cfg["attrs"][attr]["min"]) for attr in ("pan", "tilt") if attr in action} for fid in ids}
            result_meta["exact_pos"] = {fid: {attr: round(float(action[attr]), 2) for attr in ("pan", "tilt") if attr in action} for fid in ids}
            s["base"] = None
            return [select_line(ids)] + lines, values
        if a == "color":
            check_ids(ids)
            spec = cfg["attrs"].get("color", {})
            lines = []
            for color_mode in ("rgb", "cmy"):
                group = [fid for fid in ids if find(cfg["fixtures"], fid).get("color", spec.get("mode", "rgb")) == color_mode]
                if group:
                    color_cfg = {**cfg, "attrs": {**cfg["attrs"], "color": {**spec, "mode": color_mode}}}
                    lines.extend([select_line(group)] + build(action, color_cfg))
            if not lines:
                raise ActionError("у выбранных приборов нет управляемого цвета (color: none)")
            return lines, {}
        if a in ("zoom", "focus"):
            ids = heads(s, ids)
            check_ids(ids)
            return [select_line(ids)] + build(action, cfg), {fid: {a: float(action["v"])} for fid in ids}
        if a == "strobe":  # any selected fixture, not only heads
            check_ids(ids)
            v = action.get("v")
            if isinstance(v, bool) or not isinstance(v, (int, float)) or not 0 <= v <= 100:
                raise ActionError("v: нужно число 0-100")
            groups, lines, values = {}, [], {}
            for fid in ids:
                kind = find(cfg["fixtures"], fid).get("type")
                groups.setdefault(kind, []).append(fid)
            for kind, group in groups.items():
                profile = cfg.get("dmx_map", {}).get(kind, {})
                spec = profile.get("strobe") if not profile.get("stale") and not profile.get("unsupported") else None
                if not isinstance(spec, dict) or not all(isinstance(spec.get(k), (int, float)) for k in ("open", "from", "to")) \
                        or not re.fullmatch(r"[A-Za-z0-9_]+", str(spec.get("attr", ""))):
                    continue  # unread type, or a hand-edited entry without its range
                value = spec["open"] if v == 0 else spec["from"] + (spec["to"] - spec["from"]) * (v - 1) / 99
                lines.extend([select_line(group), f'Attribute "{spec["attr"]}" At {round(value, 1):g}'])
                values.update({fid: {a: float(v)} for fid in group})
            if not lines:
                raise ActionError("у выбранных приборов нет стробоскопа (тип не прочитан или без Strobe)")
            return lines, values
        if a in ("dim", "color"):
            check_ids(ids)
            return [select_line(ids)] + build(action, cfg), {}
        if a == "restore_pos":  # undo only: not a panel action (not in FULL)
            values = action["pos"]
            check_ids(values)
            return head_lines(values, cfg), values
        if a == "preset_go":
            preset = find(cfg.get("presets", []), action.get("id"))
            present = {f["id"] for f in cfg["fixtures"] if not f.get("missing")}
            values = {int(k): v for k, v in preset["pos"].items() if int(k) in present}
            if not values:
                raise ActionError("в пульте нет приборов пресета")
            check_ids(values)  # the whole preset or nothing: no silent subset
            return head_lines(values, cfg), values
        if a == "focus_marker_go":
            marker = find(cfg.get("focus_markers", []), action.get("id"))
            include_beam = action.get("include_beam", True)
            if type(include_beam) is not bool:
                raise ActionError("include_beam: true или false")
            cals = marker.get("calibrations") or {}
            live_by_id = {f["id"]: f for f in cfg["fixtures"] if not f.get("missing")}
            req_ids = action.get("ids")
            uncalibrated = []
            if req_ids is None:
                target_ids = [f["id"] for f in cfg["fixtures"] if not f.get("missing") and can_move(f, cfg) and str(f["id"]) in cals]
                if not target_ids:
                    raise ActionError(f"на точку «{marker['label']}» ещё не откалибрована ни одна голова")
            else:
                known = {f["id"] for f in cfg["fixtures"]}
                if not isinstance(req_ids, list) or not req_ids or any(type(i) is not int or i not in known for i in req_ids):
                    raise ActionError("неизвестные приборы")
                selected_heads = [fid for fid in dict.fromkeys(req_ids) if fid in live_by_id and can_move(live_by_id[fid], cfg)]
                target_ids = [fid for fid in selected_heads if str(fid) in cals]
                uncalibrated = [fid for fid in selected_heads if str(fid) not in cals]
                if not target_ids:
                    if uncalibrated:
                        nums = ", ".join(f"#{fid}" for fid in uncalibrated)
                        raise ActionError(f"выбранные головы не откалиброваны на точку «{marker['label']}»: {nums}")
                    raise ActionError("среди выбранных приборов нет подвижных голов")
            check_ids(target_ids)
            lines, values, exact_pos = [], {}, {}
            for fid in target_ids:
                cal = validate_calibration(cals[str(fid)], cfg)
                f = live_by_id[fid]
                lines.append(select_line([fid]))
                lines.append(cfg["attrs"]["pan"]["cmd"].format(v=f"{cal['pan']:g}"))
                lines.append(cfg["attrs"]["tilt"]["cmd"].format(v=f"{cal['tilt']:g}"))
                val = {"pan": round(deg_to_pct("pan", cal["pan"], cfg), 2), "tilt": round(deg_to_pct("tilt", cal["tilt"], cfg), 2)}
                ex = {"pan": cal["pan"], "tilt": cal["tilt"]}
                if include_beam:
                    for battr in ("zoom", "focus"):
                        if battr in cal and _fixture_supports_beam(f, battr):
                            lines.append(cfg["attrs"][battr]["cmd"].format(v=scale(battr, cal[battr], cfg)))
                            val[battr] = float(cal[battr])
                            ex[battr] = float(cal[battr])
                values[fid] = val
                exact_pos[fid] = ex
            result_meta["moved"] = target_ids
            result_meta["uncalibrated"] = uncalibrated
            result_meta["exact_pos"] = exact_pos
            s["base"] = None
            return lines, values
        if a == "focus_follow":
            x, y = action.get("x"), action.get("y")
            if any(isinstance(v, bool) or not isinstance(v, (int, float)) or not 0 <= v <= 1 for v in (x, y)):
                raise ActionError("focus_follow: координаты x, y должны быть 0…1")
            include_beam = action.get("include_beam", True)
            if type(include_beam) is not bool:
                raise ActionError("include_beam: true или false")
            check_ids(ids)
            live_by_id = {f["id"]: f for f in cfg["fixtures"] if not f.get("missing")}
            markers = cfg.get("focus_markers", [])
            lines, values, exact_pos = [], {}, {}
            any_ready = False
            for fid in ids:
                f = live_by_id.get(fid)
                if not f or not can_move(f, cfg):
                    continue
                pts = calibration_points_for_fixture(markers, fid)
                target = interpolate_head(pts, float(x), float(y), include_beam=include_beam)
                if target is None:
                    continue
                any_ready = True
                prev = state["follow_last_sent"].get(fid, {})
                head_cmds = []
                sent_val = {}
                sent_ex = {}
                for attr in ("pan", "tilt"):
                    deg = target[attr]
                    if attr not in prev or abs(deg - prev[attr]) >= 0.05:
                        head_cmds.append(cfg["attrs"][attr]["cmd"].format(v=f"{deg:g}"))
                        sent_val[attr] = round(deg_to_pct(attr, deg, cfg), 2)
                        sent_ex[attr] = deg
                if include_beam:
                    for battr in ("zoom", "focus"):
                        if battr in target and _fixture_supports_beam(f, battr):
                            bv = target[battr]
                            if battr not in prev or abs(bv - prev[battr]) >= 0.5:
                                head_cmds.append(cfg["attrs"][battr]["cmd"].format(v=scale(battr, bv, cfg)))
                                sent_val[battr] = float(bv)
                                sent_ex[battr] = float(bv)
                if head_cmds:
                    lines.append(select_line([fid]))
                    lines.extend(head_cmds)
                    values[fid] = sent_val
                    exact_pos[fid] = sent_ex
            if not any_ready:
                raise ActionError("для ведения цели откалибруйте голову минимум на 3 неколлинеарные точки")
            result_meta["exact_pos"] = exact_pos
            s["base"] = None
            return lines, values
        if a in SCENE_PLAYBACK | {"scene_fader"}:
            scene = find(cfg["scenes"], action.get("id"))
            if scene.get("storage") == "local" or not scene.get("exec"):
                if a == "scene_fader":
                    raise ActionError("локальная сцена не привязана к экзекьютору MA2")
                return [], {}
            check_scene(scene["exec"])
        if a == "scene_go":
            ex = scene["exec"]
            need_fader = int(ex.split(".")[1]) < 100 and scene_levels.get(scene["id"], 0) <= 0
            if scene.get("kind") == "chaser":
                if need_fader:
                    result_meta["scene_fader_raised"] = True
                    return [f"Executor {ex} At 100", f"Go Executor {ex}"], {}
                return [f"Go Executor {ex}"], {}
            t_lines = transition_lines(action, cfg, lambda e: mode == "full" or e in allowed_scenes, transition_owners)
            if need_fader:
                result_meta["scene_fader_raised"] = True
                t_lines = [f"Executor {ex} At 100", *t_lines]
            return t_lines, {}
        if a == "blackout":
            raise ActionError("Blackout выполняется отдельной транзакцией Grand Master")
        return build(action, {**cfg, "master": effective_master(settings, cfg), "speed_master": effective_speed_master(settings, cfg)}), {}

    def read_scene_identity(ex, scene):
        try:
            return scene_identity_state(config_path, cfg.get("show"), ex, scene)
        except (OSError, ValueError) as exc:
            raise ActionError("запись восстановления сцены не прочитана; действие отменено",
                              code="action_failed", params={"executor": ex, "reason": "invalid_recovery_record"}) from exc

    def local_snapshot(action, session, raw_snap=None):
        allowed_keys = ("dim", "rgb", "w", "pan", "tilt", "zoom", "focus", "strobe")
        snapshot = {}
        if isinstance(raw_snap, dict):
            for k, v in raw_snap.items():
                if isinstance(v, dict):
                    clean_v = {ak: av for ak, av in v.items() if ak in allowed_keys and av is not None}
                    if clean_v:
                        snapshot[str(k)] = clean_v
        else:
            scope = action.get("scope", "selected" if session.get("selection") else "all")
            if scope == "selected":
                if not session.get("selection"):
                    raise ActionError("выберите приборы для сохранения локальной сцены")
                target_ids = list(session.get("selection"))
            else:
                target_ids = [
                    f["id"] for f in cfg["fixtures"] if not f.get("missing") and not f.get("service")
                ]
            shown_now = known_shown()
            live_now = state.get("live") or {}
            for fid in target_ids:
                merged_vals = {}
                if isinstance(live_now.get(fid), dict):
                    merged_vals.update(live_now[fid])
                if isinstance(shown_now.get(fid), dict):
                    merged_vals.update(shown_now[fid])
                clean_v = {ak: av for ak, av in merged_vals.items() if ak in allowed_keys and av is not None}
                if clean_v:
                    snapshot[str(fid)] = clean_v
        if not snapshot:
            raise ActionError("нет текущих параметров приборов для сохранения локальной сцены")
        return snapshot

    def local_scene_lines(scene):
        snapshot = scene.get("snapshot")
        if not isinstance(snapshot, dict) or not snapshot:
            raise ActionError("локальная сцена не содержит параметров приборов")
        attrs_cfg = cfg.get("attrs", {})
        lines = []
        for fid_key, values in snapshot.items():
            try:
                fid = int(fid_key)
            except (TypeError, ValueError) as exc:
                raise ActionError(f"некорректный id прибора в локальной сцене: {fid_key}") from exc
            if not isinstance(values, dict) or not values:
                continue
            check_ids([fid])
            fixture = next((f for f in cfg["fixtures"] if f["id"] == fid), None)
            if fixture is None or fixture.get("missing"):
                continue
            f_lines = []
            if "dim" in values and isinstance(values["dim"], (int, float)) and not isinstance(values["dim"], bool):
                v = max(0.0, min(100.0, float(values["dim"])))
                f_lines.append(f"At {round(v, 1):g}")
            if "rgb" in values and isinstance(values["rgb"], list) and len(values["rgb"]) == 3:
                color_spec = attrs_cfg.get("color", {})
                color_names = color_spec.get("names", ["ColorRGB1", "ColorRGB2", "ColorRGB3"])
                is_cmy = color_spec.get("mode", "rgb") == "cmy"
                for cname, raw in zip(color_names, values["rgb"]):
                    if isinstance(raw, (int, float)) and not isinstance(raw, bool):
                        cv = max(0.0, min(100.0, float(raw)))
                        if is_cmy:
                            cv = 100.0 - cv
                        f_lines.append(f'Attribute "{cname}" At {round(cv, 1):g}')
            if "w" in values and isinstance(values["w"], (int, float)) and not isinstance(values["w"], bool):
                wv = max(0.0, min(100.0, float(values["w"])))
                w_cmd = (attrs_cfg.get("w") or {}).get("cmd", 'Attribute "ColorRGB4" At {v}')
                f_lines.append(w_cmd.format(v=f"{round(wv, 1):g}"))
            for key in ("pan", "tilt", "zoom", "focus", "strobe"):
                if key in values and isinstance(values[key], (int, float)) and not isinstance(values[key], bool):
                    spec = attrs_cfg.get(key)
                    if not spec or "cmd" not in spec:
                        continue
                    v = float(values[key])
                    if key in ("pan", "tilt") and "min" in spec and "max" in spec:
                        # Snapshot values for pan/tilt are stored in 0..100% (same as live/shown) or deg if out of range
                        if 0.0 <= v <= 100.0:
                            v = pct_to_deg(key, v, cfg)
                        else:
                            v = max(spec["min"], min(spec["max"], v))
                    else:
                        v = max(0.0, min(100.0, v))
                    f_lines.append(spec["cmd"].format(v=f"{round(v, 2):g}"))
            if f_lines:
                lines.append(f"Fixture {fid}")
                lines.extend(f_lines)
        if not lines:
            raise ActionError("в локальной сцене нет доступных приборов для запуска")
        for line in lines:
            if why := guard(line):
                raise ActionError(why)
        return lines

    def check_scene_identity_confirmed(scene):
        if scene.get("storage") == "local" or not scene.get("exec"):
            return
        ex = scene["exec"]
        read_scene_identity(ex, scene).require_confirmed(ex)

    def owned_scene_execs():
        # Keep invalidated owners for transition feedback. They never authorize Off.
        context = (state["plan_epoch"], state["show"].get("name"), cfg.get("show"), link._gen, link._stop_epoch)
        if scene_playbacks["context"] != context:
            scene_playbacks.update(context=context, identities={}, panel_running={}, local_running=set())
        return scene_playbacks["identities"]

    def panel_running_execs():
        owned_scene_execs()
        return scene_playbacks["panel_running"]

    def local_running_scenes():
        owned_scene_execs()
        return scene_playbacks["local_running"]

    async def stop_local_scene(scene, gen):
        running = local_running_scenes()
        if scene["id"] not in running:
            return
        if not guard("ClearAll"):
            ok, reply = await link.send("ClearAll", gen=gen)
            if not ok:
                raise ActionError(reply.strip() or "ошибка пульта")
        for sc in cfg["scenes"]:
            if sc is scene or sc.get("storage") != "local" or sc["id"] not in running:
                continue
            try:
                lines = local_scene_lines(sc)
            except ActionError:
                continue
            for line in lines:
                ok, reply = await link.send(line, gen=gen)
                if not ok:
                    raise ActionError(reply.strip() or "ошибка пульта")
        running.discard(scene["id"])

    async def delete_desk_executor(scene, gen):
        check_scene_identity_confirmed(scene)
        if highlight["state"] != "idle":
            highlight_stuck("удаление сцены на MA2; прежнее снятие подсветки запрещено")
        ok, reply = await link.send(f'Delete Executor {scene["exec"]}', gen=gen)
        if not ok:
            raise ActionError(reply.strip() or "ошибка пульта")
        state["show_dirty"] = True

    async def stop_before_delete(scene):
        if scene.get("storage") == "local" and link.ready and not state["loading"] and scene["id"] in local_running_scenes():
            await stop_local_scene(scene, link._gen)
            state["last_light_at"] = time.monotonic()
            dmx_wake.set()

    def scene_release_reason(ex, identity):
        scene = next((sc for sc in cfg["scenes"] if sc["exec"] == ex), None)
        if scene is None:
            return "scene_removed"
        if scene.get("kind") not in (None, "", "scene"):
            return "scene_kind_changed"
        if scene["identity"] != identity:
            return "scene_identity_changed"
        try:
            check_scene_identity_confirmed(scene)
        except ActionError:
            return "scene_write_unconfirmed"
        observed, _ = scene_evidence.snapshot([scene["id"]])
        if observed[scene["id"]] is False:
            return "inactive"
        return None

    def action_ticket(ws):
        return (ws, sessions.get(ws), state["plan_epoch"], link._gen, link._stop_epoch, state["blackout_epoch"])

    def ticket_valid(ticket):
        ws, session, epoch, gen, stop, blackout_epoch = ticket
        return (session is not None and sessions.get(ws) is session
                and (epoch, gen, stop, blackout_epoch) == (state["plan_epoch"], link._gen, link._stop_epoch, state["blackout_epoch"]))

    def check_scene_intent(action):
        revision = action.get("config_revision")
        identity = action.get("scene_identity")
        if not isinstance(revision, str) or not isinstance(identity, str):
            raise ActionError("обновите страницу панели для запуска или выключения сцен", code="scene_context_required")
        if revision != revision_token():
            raise ActionError("контекст сцен изменился; проверьте сцену и нажмите снова", code="scene_context_changed")
        scene = next((row for row in cfg["scenes"] if row["id"] == action.get("id")), None)
        if scene is None or scene["identity"] != identity:
            raise ActionError("сцена удалена или заменена; выберите сцену заново", code="scene_target_changed")
        check_scene_identity_confirmed(scene)
        return scene

    def flash_scene(action):
        scene = find(cfg["scenes"], action.get("id"))
        if scene.get("storage") == "local" or not scene.get("exec"):
            raise ActionError("локальная сцена не поддерживает Flash")
        if action["a"] == "scene_flash_start":
            op = operation.get()
            if "config_revision" in action or "request_id" in action:
                return check_scene_intent({**action, "scene_identity": action.get("scene_identity", scene["identity"])})
            if op and op["revision"] != config_revision():
                raise ActionError("контекст сцен изменился", code="scene_context_changed")
            if action.get("scene_identity", scene["identity"]) != scene["identity"]:
                raise ActionError("сцена удалена или заменена", code="scene_target_changed")
            check_scene_identity_confirmed(scene)
        return scene

    async def execute(a, action, s, ids, log_history=True, scene_ticket=None, expected_context=None, inverse=None, stages=None, inverse_times=None, expected_basis=None, ticket=None, expected_blackout_epoch=None, skipped_off=None, result_meta=None):
        """Send the action's lines; None on success, else the error text."""
        if skipped_off is None:
            skipped_off = {}
        if result_meta is None:
            result_meta = {}
        async with action_lock:
            scene = None
            if a in SCENE_PLAYBACK:
                scene = check_scene_intent(action)
                if scene.get("storage") == "local" or not scene.get("exec"):
                    if state.get("recovering"):
                        return "восстанавливается контекст MA2; действие отменено"
                    if expected_blackout_epoch is not None and expected_blackout_epoch != state["blackout_epoch"]:
                        return "действие отменено затемнением"
                    if ticket is not None and not ticket_valid(ticket):
                        return "устаревшее действие клиента"
                    if state["loading"]:
                        return "идёт загрузка шоу"
                    link.new_action()
                    gen = link._gen
                    try:
                        await confirm_write_show(gen)
                    except ActionError as e:
                        return str(e)
                    if a == "scene_go":
                        try:
                            loc_lines = local_scene_lines(scene)
                        except ActionError as e:
                            return str(e)
                        running_set = local_running_scenes()
                        if scene.get("kind") in (None, "", "scene"):
                            other_exclusive = [
                                sc for sc in cfg["scenes"]
                                if sc is not scene and sc.get("storage") == "local"
                                and sc.get("kind") in (None, "", "scene")
                                and sc["id"] in running_set
                            ]
                            if other_exclusive:
                                if not guard("ClearAll"):
                                    ok, reply = await link.send("ClearAll", gen=gen)
                                    if not ok:
                                        return reply.strip() or "ошибка пульта"
                                for sc in other_exclusive:
                                    running_set.discard(sc["id"])
                                for sc in cfg["scenes"]:
                                    if sc is scene or sc.get("storage") != "local" or sc["id"] not in running_set:
                                        continue
                                    try:
                                        layer_lines = local_scene_lines(sc)
                                    except ActionError:
                                        continue
                                    for line in layer_lines:
                                        ok, reply = await link.send(line, gen=gen)
                                        if not ok:
                                            return reply.strip() or "ошибка пульта"
                        for line in loc_lines:
                            ok, reply = await link.send(line, gen=gen)
                            if not ok:
                                return reply.strip() or "ошибка пульта"
                        running_set.add(scene["id"])
                    else:
                        try:
                            await stop_local_scene(scene, gen)
                        except ActionError as exc:
                            return str(exc)
                    state["last_light_at"] = time.monotonic()
                    dmx_wake.set()
                    await broadcast(scenes_msg())
                    await broadcast(shown_msg())
                    return None
                action = {**action, "fade": cfg.get("scene_fade", 0)}
                if a == "scene_go":
                    swap = action.get("swap", [])
                    if (not isinstance(swap, list) or len(swap) > len(cfg["scenes"])
                            or any(type(i) is not str for i in swap) or len(set(swap)) != len(swap)):
                        raise ActionError("swap: нужен список id сцен")
                    for sid in swap:
                        check_scene(find(cfg["scenes"], sid)["exec"])
            if state.get("recovering"):
                return "восстанавливается контекст MA2; действие отменено"
            if expected_blackout_epoch is not None and expected_blackout_epoch != state["blackout_epoch"]:
                return "действие отменено затемнением"
            if ticket is not None and not ticket_valid(ticket):
                return "устаревшее действие клиента"
            if expected_basis and any(sent_evidence.clock() - stamp >= 6 for stamp in expected_basis.values()):
                return "прежние отправленные значения устарели"
            if expected_context is not None and expected_context != history_context():
                return "изменилось шоу, план или соединение"
            if state["loading"]:
                return "идёт загрузка шоу"
            before = {fid: dict(v) for fid, v in known_shown().items()} if (log_history and a in HISTORY_LIGHT) or inverse is not None else None
            basis_times = {f"sent:{fid}:{attr}": sent_evidence.records[f"sent:{fid}:{attr}"][1]
                           for fid, values_before in (before or {}).items() for attr in values_before
                           if f"sent:{fid}:{attr}" in sent_evidence.records}
            if scene_ticket is not None:
                sid = action["id"]
                if scene_ticket != (state["plan_epoch"], scene_revision.get(sid, 0), link._gen, link._stop_epoch):
                    return "устаревший переход сцены"
            link.new_action()
            gen = link._gen  # a drop and reconnect in the middle must not let the second half of the lines through
            stop_epoch = link._stop_epoch
            transition_owners = {}
            if a == "scene_go" and scene.get("kind") in (None, "", "scene"):
                owned = owned_scene_execs()
                for ex, identity in sorted(owned.items()):
                    reason = scene_release_reason(ex, identity)
                    if reason == "inactive":
                        del owned[ex]
                    elif ex != scene["exec"] and (mode == "full" or ex in allowed_scenes):
                        if reason:
                            skipped_off[ex] = reason
                        else:
                            transition_owners[ex] = identity
            try:
                if a != 'blackout':
                    lines, values = lines_for(a, action, s, ids, transition_owners, result_meta)
            except ActionError as e:
                return str(e)
            if a in PLAN_WRITES:
                try:
                    check_show()
                    if a == "focus_follow" and not poll_seconds and follow_check_remaining(time.monotonic()) <= 0:
                        previous_epoch = state["plan_epoch"]
                        if not await follow_desk_show(generation=gen, choose=True, quiet=True):
                            return "не удалось подтвердить текущее шоу"
                        spawn_broadcast(status_msg())
                        if state["plan_epoch"] != previous_epoch:
                            spawn_broadcast(config_msg())
                            return "контекст действия изменился"
                        check_show()
                    if scene is not None:
                        await confirm_write_show(gen)
                        check_scene_intent(action)
                        if a == 'scene_go':
                            async def send_probe(line):
                                check_scene_intent(action)
                                ok, reply = await link.send(line, gen=gen)
                                if not ok or (gen, stop_epoch) != (link._gen, link._stop_epoch):
                                    raise ActionError('чтение сцены прервано; запуск отменён')
                                if line == 'ListVar':
                                    update_show(show_from(reply))
                                    check_show()
                                return reply
                            kind = ("chaser" if scene.get("kind") == "chaser"
                                    else "desk" if scene.get("source") == "desk"
                                    else "manual")
                            affected = {scene['exec']}
                            affected.update(line.rsplit(' ', 1)[-1] for line in lines if line.startswith('Masterfade '))
                            scene_by_exec = {sc['exec']: sc for sc in cfg['scenes']}
                            ordered_affected = [scene['exec'], *(ex for ex in sorted(affected) if ex != scene['exec'])]
                            for ex in ordered_affected:
                                ex_sc = scene_by_exec.get(ex)
                                ex_kind = ("chaser" if ex == scene['exec'] and kind == "chaser"
                                           else "desk" if (ex_sc or {}).get("source") == "desk"
                                           else "manual")
                                key = (link._gen, link._stop_epoch, state["plan_epoch"], state["show"].get("name"), ex, ex_kind)
                                if time.monotonic() - confirmed_scene_execs.get(key, float('-inf')) < SCENE_EXEC_CONFIRM_TTL_S:
                                    continue
                                cache_revision = scene_cache_revision[0]
                                try:
                                    verifier = (confirm_chaser_scene if ex_kind == "chaser"
                                                else confirm_desk_scene if ex_kind == "desk"
                                                else confirm_manual_scene)
                                    await verifier(send_probe, ex)
                                except ActionError as exc:
                                    confirmed_scene_execs.pop(key, None)
                                    if ex == scene['exec'] and scene.get("kind") in (None, ""):
                                        try:
                                            await confirm_chaser_scene(send_probe, ex)
                                        except Exception:
                                            raise exc from None
                                        upgraded = {**scene, "kind": "chaser"}
                                        updated_scenes = [upgraded if sc["id"] == scene["id"] else sc for sc in cfg["scenes"]]
                                        save_working_plan({**cfg, "attrs": original_attrs, "scenes": updated_scenes})
                                        cfg["scenes"] = updated_scenes
                                        scene = upgraded
                                        action = {**action, "config_revision": revision_token()}
                                        if op := operation.get():
                                            op["result_revision"] = revision_token()
                                        await broadcast(config_msg())
                                        transition_owners.clear()
                                        need_fader = int(ex.split(".")[1]) < 100 and scene_levels.get(scene["id"], 0) <= 0
                                        if need_fader:
                                            result_meta["scene_fader_raised"] = True
                                            lines = [f"Executor {ex} At 100", f"Go Executor {ex}"]
                                        else:
                                            lines = [f"Go Executor {ex}"]
                                        chaser_key = (link._gen, link._stop_epoch, state["plan_epoch"], state["show"].get("name"), ex, "chaser")
                                        confirmed_scene_execs[chaser_key] = time.monotonic()
                                        break
                                    raise
                                except Exception:
                                    confirmed_scene_execs.pop(key, None)
                                    raise
                                if scene_cache_revision[0] == cache_revision:
                                    confirmed_scene_execs[key] = time.monotonic()
                            if scene.get("kind") == "chaser" and (state["bpm"] is None or state["bpm"] <= 0):
                                chaser_sm = (scene.get("chaser") or {}).get("speed_master") or effective_speed_master(settings, cfg)["id"]
                                bpm_line = f"SpecialMaster {chaser_sm} At 120"
                                if not guard(bpm_line):
                                    lines = [bpm_line, *lines]
                                    result_meta["auto_bpm"] = 120.0
                        check_scene_intent(action)
                except ActionError as e:
                    if scene is not None:
                        check_scene_intent(action)
                        if e.code:
                            raise
                    return str(e)
            if a == "blackout":
                if mode != "full":
                    return "глобальное затемнение требует режим full"
                context = (state["plan_epoch"], gen, stop_epoch, state["show"]["name"])
                async def send_blackout(line):
                    if context != (state["plan_epoch"], link._gen, link._stop_epoch, state["show"]["name"]):
                        raise ActionError("контекст затемнения изменился; оставшиеся команды отменены")
                    ok, reply = await link.send(line, gen=gen)
                    if not ok:
                        raise ActionError(reply.strip() or "ошибка MA2")
                    if line == "ListVar":
                        update_show(show_from(reply))
                    if context != (state["plan_epoch"], link._gen, link._stop_epoch, state["show"]["name"]):
                        raise ActionError("контекст затемнения изменился; оставшиеся команды отменены")
                    return reply
                try:
                    if "target" in action:
                        blackout.check_target(action["target"])
                    await release_flashes()
                    restored = blackout.previous if blackout.state['phase'] == 'active' else 0.0
                    await blackout.toggle(send_blackout, context, target=action.get("target"))
                    state["last_light_at"] = time.monotonic()
                    state['master'] = round(restored, 1)
                    value_evidence.invalidate(['master'])
                    sent_evidence.observe('master', state['master'])
                    # Optional software release on entering Blackout (LUMA UI): clears the Remote
                    # programmer and turns off configured scene executors so moving heads smoothly
                    # return to their fixture-default home position (just like lowering faders).
                    if blackout.state['phase'] == 'active' and action.get("release") is True:
                        if context == (state["plan_epoch"], link._gen, link._stop_epoch, state["show"]["name"]):
                            ok_clr, _ = await link.send("ClearAll", gen=gen)
                            if ok_clr:
                                local_running_scenes().clear()
                                state["shown"], state["sent"], state["tracked"] = {}, {}, False
                                state["panel_pos_cache"].clear()
                                state["follow_last_sent"].clear()
                                sent_evidence.invalidate([k for k in sent_evidence.records if k.startswith("sent:")])
                                for session in sessions.values():
                                    session["base"] = None
                        panel_active = panel_running_execs()
                        owned_active = owned_scene_execs()
                        exec_order = list(dict.fromkeys(
                            list(panel_active.keys()) + list(owned_active.keys())
                            + [str(sc["exec"]) for sc in cfg["scenes"] if sc.get("storage") != "local" and sc.get("exec")]
                        ))
                        for ex in exec_order:
                            if context != (state["plan_epoch"], link._gen, link._stop_epoch, state["show"]["name"]):
                                break
                            ok_off, rep_off = await link.send(f"Off Executor {ex}", gen=gen)
                            missing_exec = bool(re.search(r"no objects? found|nothing found|object does not exist|error\s*#14", rep_off or "", re.I))
                            if ok_off or missing_exec:
                                owned_active.pop(ex, None)
                                panel_active.pop(ex, None)
                                for sc in cfg["scenes"]:
                                    if sc.get("exec") and str(sc["exec"]) == ex:
                                        scene_levels.pop(sc["id"], None)
                            else:
                                log.warning("blackout release: Off Executor %s не подтверждён: %s", ex, (rep_off or "").strip())
                        scene_evidence.invalidate([sc["id"] for sc in cfg["scenes"]])
                        await broadcast(scenes_msg())
                        await broadcast(shown_msg())
                        await broadcast({"faders": dict(scene_levels)})
                    dmx_wake.set()
                    return None
                except (ActionError, OSError) as e:
                    return str(e)
                finally:
                    await broadcast(status_msg())
            # A newer mutation owns the light even when its result is partial/unknown.
            # Do not let a later release wipe it with either Off Fixture or saved At.
            if highlight["state"] != "idle" and a in HISTORY_LIGHT | {"restore_pos", "scene_go", "scene_off", "blackout", "clear", "master"}:
                highlight_stuck("новое действие со светом; прежнее снятие подсветки запрещено")
            # Invalidate before the first send: even a partially failed newer action owns the scene.
            if a in ("scene_go", "scene_off", "blackout"):
                touched = ({sc["id"] for sc in cfg["scenes"]} if a == "blackout" else
                           ({action["id"]} | {sc["id"] for sc in cfg["scenes"] if sc["exec"] in transition_owners}) if a == "scene_go" else {action["id"]})
                for sid in touched:
                    scene_revision[sid] = scene_revision.get(sid, 0) + 1
                scene_evidence.invalidate(touched)
                spawn_broadcast(scenes_msg())
            selected_ids = []
            native_context = (state["plan_epoch"], gen, stop_epoch, state["blackout_epoch"])
            def still_current():
                return (not state.get('recovering') and not state['loading']
                        and native_context == (state['plan_epoch'], link._gen, link._stop_epoch, state['blackout_epoch'])
                        and (scene is None or action['config_revision'] == revision_token())
                        and (ticket is None or ticket_valid(ticket))
                        and (expected_context is None or expected_context == history_context())
                        and (not expected_basis or all(sent_evidence.clock() - stamp < 6 for stamp in expected_basis.values())))
            for line in lines:
                if scene is not None:
                    check_scene_intent(action)
                release = (line.rsplit(' ', 1)[-1] if a == 'scene_go'
                           and line.startswith(('Masterfade ', 'Off Executor ')) else None)
                def release_reason():
                    identity = transition_owners[release]
                    if owned_scene_execs().get(release) != identity:
                        return "scene_ownership_changed"
                    return scene_release_reason(release, identity)

                reason = None
                if release and (reason := release_reason()):
                    if reason != "inactive":
                        skipped_off[release] = reason
                    continue
                if state.get("recovering"):
                    return "восстанавливается контекст MA2; оставшиеся команды отменены"
                if native_context != (state["plan_epoch"], link._gen, link._stop_epoch, state["blackout_epoch"]):
                    return "контекст действия изменился; оставшиеся команды отменены"
                if ticket is not None and not ticket_valid(ticket):
                    return "устаревшее действие клиента"
                if expected_basis and any(sent_evidence.clock() - stamp >= 6 for stamp in expected_basis.values()):
                    return "прежние отправленные значения устарели"
                if expected_context is not None and expected_context != history_context():
                    return "изменилось шоу, план или соединение"
                starting = a == 'scene_go' and (line.startswith('Goto Cue 1 Executor ') or (scene.get('kind') == 'chaser' and line.startswith('Go Executor ')))
                stopping = a in SCENE_PLAYBACK and line.startswith('Off Executor ')
                def can_send():
                    nonlocal reason
                    if not still_current():
                        return False
                    reason = release_reason()
                    return reason is None
                last_before = link.last
                if starting:
                    owned_scene_execs().pop(scene['exec'], None)
                    panel_running_execs().pop(scene['exec'], None)
                ok, reply = await link.send(line, gen=gen, valid=can_send if release else still_current)
                if a in HISTORY_LIGHT or a in ("scene_fader", "scene_go", "scene_off", "blackout", "master"):
                    mark_light_change()
                if reason:
                    if (op := operation.get()) and link.last is not last_before:
                        # The final transport gate intentionally skipped this release.
                        if op["evidence"][-1:] == ["not_sent"]:
                            op["evidence"].pop()
                    if reason != "inactive":
                        skipped_off[release] = reason
                    continue
                if stopping:
                    off_ex = line[len('Off Executor '):]
                    owned_scene_execs().pop(off_ex, None)
                    panel_running_execs().pop(off_ex, None)
                if starting and still_current():
                    last = link.last
                    uncertain = (last is not None and last is not last_before
                                 and last['cmd'] == line and last['status'] == 'unknown')
                    if ok or uncertain:
                        if scene.get('kind') in (None, '', 'scene'):
                            owned_scene_execs()[scene['exec']] = scene['identity']
                        panel_running_execs()[scene['exec']] = scene['identity']
                if not ok and scene is not None:
                    check_scene_intent(action)
                if stages is not None:
                    last = link.last or {}
                    stages.append({"cmd": line, "status": last.get("status") if last.get("cmd") == line else "sent" if ok else "error"})
                if native_context != (state["plan_epoch"], link._gen, link._stop_epoch, state["blackout_epoch"]):
                    invalidate_evidence()
                    return "соединение изменилось во время операции"
                if not ok:
                    for session in sessions.values():
                        session["base"] = None
                    await broadcast(shown_msg())
                    if a in ("zoom", "focus", "strobe") and "#14" in reply:
                        return no_attribute(a, ids)
                    return reply.strip() or "ошибка пульта"
                if line == "ClearAll":
                    # Even if the subsequent Go fails, this programmer is no longer
                    # a usable basis. Output readback is independent of ClearAll.
                    state["shown"], state["sent"], state["tracked"] = {}, {}, False
                    state["panel_pos_cache"].clear()
                    state["follow_last_sent"].clear()
                    sent_evidence.invalidate([k for k in sent_evidence.records if k.startswith("sent:")])
                    for session in sessions.values():
                        session["base"] = None
                elif re.fullmatch(r"Fixture \d+(?: \+ \d+)*", line):
                    selected_ids = [int(fid) for fid in line[8:].split(" + ")]
                elif a in HISTORY_LIGHT or a == "restore_pos":
                    if a == "strobe" and mock and app.state.mock.simulation is not None:
                        # The mock renders slider percentages, while the console receives mapped shutter values.
                        desk = app.state.mock
                        order = desk._next_sim_seq()
                        for fid in selected_ids:
                            if fid in desk.simulation:
                                desk.sim_programmer.setdefault(fid, {})["strobe"] = values[fid]["strobe"]
                                desk.sim_prog_order[(fid, "strobe")] = order
                    # A successful prefix must never leave the previous complete value
                    # available to replay if a later line fails. RGB is indivisible.
                    attrs = (["rgb"] if a == "color" else [a] if a in ("dim", "zoom", "focus", "strobe") else
                             [k for k in ("pan", "tilt", "zoom", "focus", "strobe")
                              if line.startswith(cfg["attrs"][k]["cmd"].split("{v}")[0])])
                    for fid in selected_ids:
                        for attr in attrs:
                            state["shown"].get(fid, {}).pop(attr, None)
                            state["sent"].get(fid, set()).discard(attr)
                            sent_evidence.invalidate([f"sent:{fid}:{attr}"])
            if a == "scene_fader":
                scene_levels[action["id"]] = round(float(action["v"]), 1)
                await broadcast({"faders": dict(scene_levels)})
            if result_meta.get("scene_fader_raised"):
                scene_levels[action["id"]] = 100.0
                await broadcast({"faders": dict(scene_levels)})
            if a in ("scene_go", "scene_off"):
                await broadcast(scenes_msg())
            remember(a, action, ids, values, s, result_meta)
            if result_meta.get("auto_bpm"):
                state["bpm"] = result_meta["auto_bpm"]
            if a == "bpm_set" or result_meta.get("auto_bpm"):
                await broadcast({"bpm": state["bpm"], "speed_master": effective_speed_master(settings, cfg)["id"]})
            if a == "focus_follow":
                now = time.monotonic()
                if poll_seconds and (not following_at(now) or follow_check_remaining(now) <= 0):
                    poll_wake.set()
                state["last_follow_at"] = now
            if a in ("scene_go", "scene_off", "blackout"):
                poll_wake.set()
                fade = float(action.get("fade") or 0)
                if fade > 0:
                    loop = asyncio.get_running_loop()
                    if a == "scene_off":
                        loop.call_later(fade + 0.15, poll_wake.set)
                    loop.call_later(fade + 0.15, dmx_wake.set)
            if before is not None:
                changed = light_diff(before)
                if inverse is not None:
                    for fid, values_before in changed.items():
                        for attr, value in values_before.items():
                            inverse.setdefault(fid, {}).setdefault(attr, value)
                            if inverse_times is not None:
                                key = f"sent:{fid}:{attr}"
                                inverse_times.setdefault(key, basis_times[key])
                else:
                    times = {f"sent:{fid}:{attr}": basis_times[f"sent:{fid}:{attr}"] for fid, v in changed.items() for attr in v}
                    add_history(a, light_what(a, action, changed or values or ids), "light", changed, changed or values or ids, basis_times=times)
        await broadcast(shown_msg())
        return None

    def no_attribute(a, ids):
        """Error #14 OBJECT DOES NOT EXIST on Zoom/Focus/Strobe: this fixture type has no such attribute on this console.
        Learned per type until restart, so the panel greys the slider instead of failing on every move."""
        kinds = {find(cfg["fixtures"], fid).get("type") for fid in ids}
        known = state["no_attr"].setdefault(a, [])
        if len(kinds) == 1 and None not in kinds and not kinds <= set(known):  # a mixed selection proves nothing per type
            known.append(kinds.pop())
            spawn_broadcast(status_msg())
        name = re.search(r'Attribute "([^"]+)"', cfg["attrs"][a]["cmd"])
        return (f"у выбранных приборов на пульте нет атрибута «{name[1] if name else a}» (MA2: Error #14). "
                f"Имя атрибута меняется в настройках: attrs.{a}.cmd")

    async def throttled(key, intent):
        ws = intent["ws"]
        op = intent.get("operation")
        if ws not in sessions or (op and op.get("finished")):
            if op:
                await finish_operation(op, {"ok": False, "err": "клиент отключён"})
            return
        token = operation.set(op)
        if op:
            op["stage"] = "running"
        try:
            err = await execute(intent["a"], intent["action"], sessions[ws], intent["ids"], ticket=intent["ticket"])
            reply = {"ok": not bool(err), "a": intent["a"], **({"err": err} if err else {})}
            if op and (err or not op.get("deferred")):
                if op["id"] is None and err and ws in clients:
                    await ws.send_json(operation_reply(op, reply))
                await finish_operation(op, reply)
            elif err and ws in clients:
                await ws.send_json(reply)
        except asyncio.CancelledError:
            if op:
                op["evidence"].append("unknown")
            raise
        finally:
            operation.reset(token)

    def fade_starts(a, ids):
        """[(start, ids)] for a fade the bridge plays itself, or None when a start is unknown (then the desk's Fade).
        hall 2026-10-21: `At V Fade T` is accepted by MA2 but the programmer value jumps."""
        key = "dim" if a == "dim" else "rgb"
        known = known_shown()
        if not ids or state["tracked"] is False or any(key not in known.get(fid, {}) for fid in ids):
            return None
        groups = {}
        for fid in ids:
            groups.setdefault(json.dumps(known[fid][key]), []).append(fid)
        return [(json.loads(k), v) for k, v in groups.items()]

    async def play_fade(key, ws, a, action, starts, ticket):
        """Values from each start to the target, one per throttle tick; the throttle sends them like a slider."""
        target = action["v"] if a == "dim" else [action["r"], action["g"], action["b"]]
        steps = max(1, round(action["fade"] * rate_hz))
        plain = {k: v for k, v in action.items() if k != "fade"}
        op = operation.get()
        if op:
            op.update(retain=True, deferred=True, stage="fade")
        cancelled = True
        try:
            for i in range(1, steps + 1):
                await asyncio.sleep(action["fade"] / steps)
                if not ticket_valid(ticket) or (op and op.get("finished")):
                    return
                t = i / steps
                for n, (start, ids) in enumerate(starts):
                    if a == "dim":
                        value = {"v": round(start + (target - start) * t, 1)}
                    else:
                        value = dict(zip("rgb", (round(s0 + (s1 - s0) * t, 1) for s0, s1 in zip(start, target))))
                    throttle.put(f"{key}:{n}", {"ws": ws, "a": a, "action": {**plain, **value}, "ids": ids, "operation": op, "ticket": ticket})
            for n in range(len(starts)):
                await throttle.flush(f"{key}:{n}")
            cancelled = False
        finally:
            if op and not op.get("finished"):
                await finish_operation(op, {"ok": not cancelled, **({"err": "плавный переход прерван"} if cancelled else {})})
            if throttle.fades.get(key) is asyncio.current_task():
                del throttle.fades[key]

    def layout_save(action):
        pos = parse_positions(action, cfg)
        truss_ids = {tr["id"] for tr in cfg.get("trusses", [])}
        by_id = {f["id"]: f for f in cfg["fixtures"]}
        # Local visual properties and truss bindings share the same atomic write as coordinates.
        visuals = {}
        for item in action["pos"]:
            flags = {k: item[k] for k in ("rot", "icon", "z", "truss_id", "truss_t") if k in item}
            for k, v in list(flags.items()):
                if k == "z":
                    flags[k] = validate_height_z(v)
                elif k == "truss_id":
                    if v is None:
                        flags["truss_id"] = None
                        flags["truss_t"] = None
                    elif not isinstance(v, str) or v not in truss_ids:
                        raise ActionError("layout_save: неизвестная ферма")
                elif k == "truss_t":
                    flags[k] = validate_truss_t(v)
                elif v is not None and ((type(v) not in (int, float) or not -360 <= v <= 360) if k == "rot" else
                                        v not in ("par", "bar", "head", "fresnel", "profile", "washer", "generic")):
                    raise ActionError("layout_save: неверный визуальный угол или иконка")
            if flags.get("truss_id") is not None:
                if "truss_t" not in flags:
                    existing_t = by_id.get(item["id"], {}).get("truss_t")
                    flags["truss_t"] = existing_t if existing_t is not None else 0.5
                elif flags["truss_t"] is None:
                    raise ActionError("layout_save: для привязки к ферме нужен truss_t 0–1")
            visuals[item["id"]] = flags
        fixtures = [f if f["id"] not in pos else
                    {k: v for k, v in f.items() if k not in ("x", "y", "truss_id", "truss_t")} if pos[f["id"]] is None else
                    {**f, "x": pos[f["id"]][0], "y": pos[f["id"]][1]}
                    for f in cfg["fixtures"]]
        fixtures = [{k: v for k, v in {**f, **visuals.get(f["id"], {})}.items()
                     if k not in ("rot", "icon", "z", "truss_id", "truss_t") or v is not None} for f in fixtures]
        save_working_plan({**cfg, "attrs": original_attrs, "fixtures": fixtures})
        cfg["fixtures"] = fixtures

    def new_id(items, prefix):
        nums = [int(str(i["id"])[len(prefix):]) for i in items if re.fullmatch(re.escape(prefix) + r"\d+", str(i["id"]))]
        return f"{prefix}{max(nums, default=0) + 1}"

    def mover(action):
        fixture = find(cfg["fixtures"], action.get("id"))
        if not can_move(fixture, cfg):
            raise ActionError("прибор не двигается")
        return fixture, {"home": 50, "invert": False, **fixture.get("beam", {})}

    def config_edit(a, action, s):
        """New values for the changed config keys; raises ActionError before anything changes."""
        presets, groups, fixtures = cfg.get("presets", []), cfg["groups"], cfg["fixtures"]
        if a == "preset_save":
            label = parse_label(action)
            pos = {}
            for fid in heads(s):
                shown = known_shown().get(fid, {})
                if "pan" not in shown or "tilt" not in shown:
                    raise ActionError("сначала наведите головы")
                pos[str(fid)] = {"pan": shown["pan"], "tilt": shown["tilt"]}
            old = next((p for p in presets if p["label"] == label), None)
            entry = {"id": old["id"] if old else new_id(presets, "p"), "label": label, "pos": pos}
            return {"presets": [entry if p is old else p for p in presets] + ([] if old else [entry])}
        if a == "preset_delete":
            preset = find(presets, action.get("id"))
            return {"presets": [p for p in presets if p is not preset]}
        if a == "scene_page_set":
            page_id = action.get("page_id")
            if "page_id" not in action or (page_id is not None and (not isinstance(page_id, str) or not any(p["id"] == page_id for p in cfg.get("desk_pages", [])))):
                raise ActionError("неизвестная страница")
            scenes = cfg.get("scenes", [])
            target = find(scenes, action.get("id"))
            return {"scenes": [{**scene, "page_id": page_id} if scene is target else scene for scene in scenes]}
        if a == "custom_colors_save":
            try:
                return {"custom_colors": normalize_custom_colors(action.get("colors"), strict=True)}
            except ValueError as exc:
                raise ActionError(str(exc)) from exc
        if a == "desk_pages_save":
            try:
                pages = sanitize_desk_pages(action.get("pages"))
            except ValueError as exc:
                raise ActionError(str(exc)) from exc
            scenes = [dict(scene) for scene in cfg.get("scenes", [])]
            prune_scene_pages(scenes, pages)
            return {"desk_pages": pages, "scenes": scenes}
        if a == "group_save":
            label = parse_label(action)
            old = find(groups, action["id"]) if "id" in action else None
            if old is not None and "n" in old:
                raise ActionError("группа из пульта: редактирование недоступно")
            ids = action.get("ids")
            if not isinstance(ids, list):
                raise ActionError("ids: нужен список приборов")
            if ids:
                build({"a": "select_fixtures", "ids": ids}, cfg)  # same checks as a selection
            appearance = {}
            if "color" in action:
                color = action["color"]
                if not isinstance(color, str) or not re.fullmatch(r"#[0-9a-fA-F]{6}", color):
                    raise ActionError("цвет группы: нужен #RRGGBB")
                appearance["color"] = color
            if "icon" in action:
                icon = action["icon"]
                if not isinstance(icon, str) or icon not in ("layers", "sun", "fixtures", "hall", "scenes", "layout"):
                    raise ActionError("неизвестная иконка группы")
                appearance["icon"] = icon
            entry = {**(old or {}), "id": old["id"] if old is not None else new_id(groups, "g"),
                     "label": label, "fixtures": list(dict.fromkeys(ids)), **appearance}
            return {"groups": [entry if g is old else g for g in groups] + ([] if old is not None else [entry])}
        if a == "rdm_link":  # the operator's own match of an RDM device to a plan fixture; uid null forgets it
            f = next((x for x in fixtures if x["id"] == action.get("id")), None)
            if f is None:
                raise ActionError("нет такого прибора")
            if action.get("uid") is None:
                return {"fixtures": [{k: v for k, v in x.items() if k != "rdm"} if x is f else x for x in fixtures]}
            uid = check_uid(action["uid"])
            if any((x.get("rdm") or {}).get("uid") == uid for x in fixtures if x is not f):
                raise ActionError(f"UID {uid} уже связан с другим прибором")
            seen = next((d for d in (state["rdm"] or {}).get("devices", []) if d["uid"] == uid), {})
            fp = action.get("footprint", seen.get("footprint"))
            if fp is not None and (type(fp) is not int or not 1 <= fp <= 512):
                raise ActionError("footprint: целое 1-512")
            rdm = {"uid": uid, **({"footprint": fp, "footprint_from": "RdmList" if "footprint" not in action else "оператор"} if fp else {}),
                   **({"address": seen["address"]} if "address" in seen else {})}
            return {"fixtures": [{**x, "rdm": rdm} if x is f else x for x in fixtures]}
        if a == "dmx_map":  # channel numbers of one fixture type, for the plan's read-back; {} forgets them
            kind = action.get("type")
            if not any(f.get("type") == kind for f in fixtures):
                raise ActionError("нет приборов такого типа")
            spec = check_dmx_map(action.get("map"))
            maps = {k: v for k, v in cfg.get("dmx_map", {}).items() if k != kind}
            return {"dmx_map": {**maps, kind: spec} if spec else maps}
        if a == "group_delete" and "n" in action:  # an imported MA2 group: forgotten by the panel, the desk keeps it
            n = page_number(action)
            ma2groups = cfg.get("ma2groups", [])
            if not any(g["n"] == n for g in ma2groups):
                raise ActionError("группа не импортирована из MA2")
            return {"ma2groups": [g for g in ma2groups if g["n"] != n]}
        if a == "group_delete":
            group = find(groups, action.get("id"))
            if "n" in group:
                raise ActionError("группа из пульта")
            return {"groups": [g for g in groups if g is not group]}
        fixture, beam = mover(action)
        if a == "beam_home":
            pan = known_shown().get(fixture["id"], {}).get("pan")
            if pan is None:
                raise ActionError("сначала наведите голову")
            beam["home"] = pan
        else:
            beam["invert"] = not beam["invert"]
        return {"fixtures": [{**f, "beam": beam} if f is fixture else f for f in fixtures]}

    def normalize_pages(raw):
        if isinstance(raw, list):
            return [p for p in raw if isinstance(p, dict) and type(p.get("n")) is int and p["n"] > 0]
        if isinstance(raw, dict):
            out = []
            for k, v in raw.items():
                if str(k).isdigit() and int(k) > 0:
                    label = v if isinstance(v, str) else v.get("label", "") if isinstance(v, dict) else ""
                    out.append({"n": int(k), "label": str(label)})
            return out
        return []

    def scene_pages():
        return sorted({exec_page(s["exec"]) for s in cfg["scenes"] if s.get("exec")} | {p["n"] for p in normalize_pages(cfg.get("pages"))} | {1})

    def list_cmd(page, top=250):
        return ma2.get("list_cmd", "List Executor {page}.1 Thru {page}.{top}").format(page=page, top=top)

    async def list_execs(page, context):
        """grandMA2 3.9 answers "List Executor 1.1 Thru 1.250" with Error #9: NUMBER TOO LARGE, while
        1..200 succeeds and covers faders (1..90) and buttons (101..190). Refuse only below 190."""
        top = 250
        while True:
            require_scene_context(context)
            cmd = list_cmd(page, top)
            ok, reply = await link.send(cmd, gen=context[0])
            require_scene_context(context)
            lower = [n for n in (200, 128, 100, 90, 60, 30, 15) if n < top]
            if ok or "too large" not in reply.lower() or not lower:
                if ok and top < 190:
                    raise ActionError(f"List Executor {page}: охват не подтверждён после уменьшения диапазона до {top}; "
                                      "сцены не импортированы. Нужна проверка адресов на MA2; сырой ответ — в Диагностике")
                return ok, reply
            if list_cmd(page, lower[0]) == cmd:
                return False, f"{reply.strip()}\nma2.list_cmd не меняет диапазон при уменьшении top; повторный запрос не отправлен"
            log.warning("List Executor до %s: пульт ответил NUMBER TOO LARGE, пробую до %s", top, lower[0])
            top = lower[0]

    def following_at(now):
        return state.get("last_follow_at") is not None and now - state["last_follow_at"] < 0.8

    def follow_check_remaining(now):
        return state.get("last_show_check_at", float("-inf")) + SHOW_RECONFIRM_DEADLINE_S - now

    async def poll_running():
        """One shared reader. Exact configured addresses avoid guessed range boundaries."""
        running_cap = {"gen": None, "supported": None, "next_probe": 0.0}
        while True:
            try:
                try:
                    now = time.monotonic()
                    timeout = poll_seconds
                    if following_at(now):
                        # A failed ListVar must not turn an overdue check into a busy loop.
                        timeout = min(timeout, max(0.01, follow_check_remaining(now)))
                    await asyncio.wait_for(poll_wake.wait(), timeout=timeout)
                except asyncio.TimeoutError:
                    pass
                poll_wake.clear()
                if state["loading"] or not link.ready:
                    continue
                now = time.monotonic()
                following = following_at(now)
                # Once due, queue one ListVar behind the current Follow write.
                # Skipping a busy lock every poll can otherwise starve it forever.
                if following:
                    if follow_check_remaining(now) > 0:
                        continue
                elif action_lock.locked():
                    continue
                async with action_lock:
                    if state["loading"] or not link.ready:
                        continue
                    gen = link._gen
                    if running_cap["gen"] != gen:
                        running_cap.update(gen=gen, supported=None, next_probe=0.0)
                    previous_epoch = state["plan_epoch"]
                    if not await follow_desk_show(generation=gen, choose=True, quiet=True):
                        continue
                    epoch = state["plan_epoch"]
                    if epoch != previous_epoch:
                        spawn_broadcast(config_msg())
                    spawn_broadcast(status_msg())
                    if show_block() or following:
                        continue
                    scenes = [(sc["id"], str(sc["exec"])) for sc in cfg["scenes"] if sc.get("storage") != "local" and sc.get("exec")]
                # Real grandMA2 3.9 List Executor never includes running/off columns.
                # Once confirmed for this connection, avoid flooding Telnet with 30+ List Executor
                # commands every 2 seconds — re-check occasionally instead.
                if running_cap["supported"] is False and time.monotonic() < running_cap["next_probe"]:
                    continue
                for sid, ex in scenes:
                    # Yield between reads: user actions acquire the same lock first.
                    await asyncio.sleep(0)
                    if action_lock.locked():
                        break
                    async with action_lock:
                        if (epoch != state["plan_epoch"] or gen != link._gen
                                or state["loading"] or not link.ready):
                            break
                        ok, reply = await link.send(f"List Executor {ex}", quiet=True)
                        if epoch != state["plan_epoch"] or gen != link._gen or not link.ready:
                            break
                        clean_ok = ok and not is_error_reply(reply)
                        parsed = parse_running(reply) if clean_ok else {}
                        if ex in parsed:
                            running_cap["supported"] = True
                            scene_evidence.observe(sid, parsed[ex])
                        else:
                            if not clean_ok or running_cap["supported"] is True:
                                scene_evidence.invalidate([sid])
                            if clean_ok and running_cap["supported"] is not True and any(e == ex for e, _ in parse_executors(reply)):
                                running_cap["supported"] = False
                                running_cap["next_probe"] = time.monotonic() + max(15.0, poll_seconds * 5)
                                spawn_broadcast(scenes_msg())
                                break
                        spawn_broadcast(scenes_msg())
            except Exception:
                log.exception("чтение статусов сцен не удалось")
                await asyncio.sleep(poll_seconds)

    async def expire_evidence():
        last = (scenes_msg(), values_meta(), history_msg())
        while True:
            await asyncio.sleep(.5)
            dmx_changed = expire_dmx()
            scenes = scenes_msg()
            meta = values_meta()
            if meta["live"]["freshness"] != "fresh" and not state["dmx"]:
                state["live"] = {}
            signature = (scenes, meta, history_msg())
            if signature != last or dmx_changed:
                last = signature
                await broadcast({**scenes, **shown_msg(), **history_msg(), "dmx": {} if not state["dmx"] else {
                    f["id"]: [state["dmx"].get(a + i) for i in range(f.get("footprint") or 0)]
                    for f in cfg["fixtures"] if (a := absolute(f.get("address")))}})

    async def release_flash(ex: str, *, expected_entry: dict):
        entry = active_flashes.get(ex)
        if entry is not expected_entry:
            return
        verb = "Flash" if entry["mode"] == "flash" else "Temp"
        line = f"{verb} Off Executor {ex}"
        ok = True
        if link.ready and not guard(line):
            try:
                ok, _ = await link.send(line, quiet=True)
            except Exception:
                ok = False
                log.debug("flash release failed for %s", ex, exc_info=True)
        state["last_light_at"] = time.monotonic()
        if active_flashes.get(ex) is entry:
            retries = entry.get("release_retries", 0)
            if ok or not link.ready or guard(line):
                active_flashes.pop(ex)
            elif retries >= 10:
                log.warning("flash release gave up for %s after %d retries", ex, retries)
                active_flashes.pop(ex)
            else:
                retries += 1
                entry["release_retries"] = retries
                entry["expires"] = time.monotonic() + min(2.0, 0.35 * retries)
        dmx_wake.set()
        await broadcast({"flashing": flashing_ids()})

    async def release_flashes(ws=None):
        targets = [(ex, entry) for ex, entry in list(active_flashes.items()) if ws is None or entry.get("ws") is ws]
        for ex, entry in targets:
            await release_flash(ex, expected_entry=entry)

    async def flash_disconnect(ws):
        async with action_lock:
            await release_flashes(ws)

    async def poll_flash_watchdog():
        while True:
            await asyncio.sleep(0.25)
            now = time.monotonic()
            expired = [(ex, entry) for ex, entry in list(active_flashes.items()) if now > entry.get("expires", 0)]
            for ex, entry in expired:
                async with action_lock:
                    if time.monotonic() > entry.get("expires", 0):
                        await release_flash(ex, expected_entry=entry)

    async def poll_simulation():
        previous = None
        while True:
            output = app.state.mock.simulation_output() if link.ready else {}
            if output != previous:
                await broadcast({"simulation": output})
                previous = output
            await asyncio.sleep(.05)

    async def poll_dmx():
        """What the desk outputs, read by Lua chunks with dmx_seconds idle time per sweep: the plan shows every lit fixture, not only the panel's.
        Needs allow_fixture_read; read only (getdmx). Failed reads back off; refusals have a bounded retry budget."""
        wait = dmx_seconds
        while True:
            sleeper = asyncio.create_task(asyncio.sleep(wait))
            awakened = asyncio.create_task(dmx_wake.wait())
            try:
                await asyncio.wait((sleeper, awakened), return_when=asyncio.FIRST_COMPLETED)
            finally:
                sleeper.cancel()
                awakened.cancel()
                await asyncio.gather(sleeper, awakened, return_exceptions=True)
            dmx_wake.clear()
            try:
                wait = await read_dmx()
            except Exception:  # one bad reply must not end the read-back until restart
                log.exception("чтение DMX не удалось")
                wait = 30
    async def poll_types():
        """Profile discovery remains available when live DMX readback is disabled."""
        while True:
            await asyncio.sleep(2)
            if safety["allow_fixture_read"] is not True or state["loading"] or not link.ready or action_lock.locked():
                continue
            try:
                state["background_type_read"] = True
                await read_types(max_types=1, background=True)
            except ActionError:
                pass  # a changed show/connection/config cancels this read
            except Exception:
                log.exception("чтение типов не удалось")
            finally:
                state["background_type_read"] = False

    dmx_cycle = {"key": None, "index": 0, "initial": True, "seen": {}, "started": None, "seconds": None, "retry_after": {}}

    def live_with_position(fixtures, dmx, maps):
        live = live_from_dmx(fixtures, dmx, maps)
        for fixture in fixtures:
            if fixture["id"] not in live:
                continue
            pos = dmx_to_head_pos(fixture, dmx, maps, cfg)
            if pos:
                live[fixture["id"]].update({attr: round(deg_to_pct(attr, pos[attr], cfg), 2)
                                             for attr in ("pan", "tilt")})
                live[fixture["id"]].update({attr: pos[attr] for attr in ("zoom", "focus") if attr in pos})
        return live

    def current_dmx_chunks(fixtures=None):
        items = cfg["fixtures"] if fixtures is None else fixtures
        return dmx_read_chunks(items, intervals=dmx_intervals(items))

    def dmx_ttl():
        count = len(current_dmx_chunks())
        cycle = dmx_cycle["seconds"] or 0.0
        return max(12.0, min(45.0, max(count * 2.0, cycle * 2.5 + 3.0))) if count > 4 or cycle > 3.5 else 6.0

    def expire_dmx():
        before = dict(state["dmx"])
        key = (state["plan_epoch"], link._gen, tuple(current_dmx_chunks()))
        if dmx_cycle["key"] != key:
            dmx_cycle.update(key=key, index=0, initial=True, seen={}, started=None, seconds=None, retry_after={})
            state["dmx"] = {}
        now = time.monotonic()
        for a in list(state["dmx"]):
            if now - dmx_cycle["seen"].get(a, 0) >= dmx_ttl():
                state["dmx"].pop(a, None)
                dmx_cycle["seen"].pop(a, None)
        changed = before != state["dmx"]
        if changed:
            state["live"] = live_with_position(cfg["fixtures"], state["dmx"], cfg.get("dmx_map", {}))
        return changed

    def dmx_diagnostics():
        """Local, read-only snapshot. Never treats cached/sent values as actual output."""
        now = time.monotonic()
        current = dmx_cycle["key"] == (state["plan_epoch"], link._gen, tuple(current_dmx_chunks()))
        fresh = {a: v for a, v in state["dmx"].items()
                 if current and now - dmx_cycle["seen"].get(a, float("-inf")) < dmx_ttl()}
        maps = cfg.get("dmx_map", {})
        fixtures = [f for f in cfg["fixtures"] if not f.get("missing")]
        patched = [f for f in fixtures if absolute(f.get("address"))]
        kinds = {f.get("type") or "" for f in patched}
        valid = {k for k in kinds if maps.get(k) and not maps[k].get("stale")
                 and not maps[k].get("unsupported") and not maps[k].get("color_unsupported")
                 and (all(maps[k].get(c) for c in "rgb")
                 or maps[k].get("dim") and not any(maps[k].get(c) for c in "rgb"))}
        live = live_with_position(fixtures, fresh, maps) if link.ready and not state["loading"] else {}
        read = state.get("dmx_read") or {}
        enabled = safety["allow_fixture_read"] is True and dmx_seconds > 0
        stage, reason = "output", "Свежие значения DMX доступны; отрисовка браузера отдельно не подтверждена"
        if not enabled:
            stage, reason = "disabled", "Чтение запрещено allow_fixture_read" if safety["allow_fixture_read"] is not True else "Опрос выключен: dmx_seconds=0"
        elif not link.ready:
            stage, reason = "connection", "Нет подтверждённого входа в MA2"
        elif state["loading"]:
            stage, reason = "paused", "Идёт загрузка шоу"
        elif not patched:
            stage, reason = "addresses", "В плане нет приборов с DMX-адресами"
        elif not valid:
            errors = [t for t in state["type_reads"].values()
                      if t.get("error") and t.get("context") == (state["plan_epoch"], link._gen)]
            stage = "profile_parser" if any(t.get("file") for t in errors) else "export" if errors else "dmx_map"
            reason = "Нет действующих поддерживаемых карт: проверьте экспорт типов, номер/LongName, stale и unsupported"
        elif not live:
            stage = read.get("stage") if read.get("stage") not in (None, "output") else "freshness" if state.get("last_dmx_success") else "dmx_map" if fresh else "polling"
            reason = read.get("reason") or "Нет свежего полного набора каналов прибора; проверьте footprint и карту"
        elif len(live) < len(patched):
            reason = "Выход прочитан частично; неизвестные приборы не подсвечиваются"
        cycle = dmx_cycle["seconds"]
        rows = [{"id": f["id"], "address": f.get("address"), "type": f.get("type"),
                 "map": maps.get(f.get("type") or ""), "actual": f["id"] in live,
                 "fresh_channels": sum(a <= address < a + (f.get("footprint") or 0) for address in fresh) if (a := absolute(f.get("address"))) else 0}
                for f in fixtures]
        blocks = [{"start": start, "count": count, "fresh_channels": sum(start <= a < start + count for a in fresh),
                   "retry_in": max(0, round(dmx_cycle["retry_after"].get((start, count), 0) - now, 2))}
                  for start, count in current_dmx_chunks(fixtures)]
        return {**read, "fixtures": rows, "blocks": blocks, "enabled": enabled, "allow_fixture_read": safety["allow_fixture_read"],
                "dmx_seconds": dmx_seconds, "connected": link.ready, "mock": mock,
                "patched_fixtures": len(patched), "mapped_types": len(valid), "types": len(kinds),
                "actual_fixtures": len(live), "unknown_fixtures": len(patched) - len(live),
                "fresh_values": len(fresh), "last_success": state.get("last_dmx_success"),
                "stage": stage, "summary": reason, "cycle_seconds": cycle,
                "ttl_seconds": dmx_ttl(), "capacity_exceeded": cycle is not None and cycle >= dmx_ttl(),
                "rendering": "not_observed"}

    async def read_head_dmx_once(fixture):
        """One-shot fresh getdmx for a single head's pos_channels (caller holds action_lock)."""
        if not link.ready or safety["allow_fixture_read"] is not True or state["loading"]:
            return None
        span = head_dmx_span(fixture, cfg.get("dmx_map", {}))
        if span is None:
            return None
        epoch, gen = state["plan_epoch"], link._gen
        nonce = uuid.uuid4().hex[:16]
        lines = dmx_lua(*span, nonce=nonce)
        export_extra.update(lines)
        try:
            for line in lines:
                ok, text = await link.send(line, quiet=True, gen=gen)
                if not ok or is_error_reply(text):
                    return None
            for attempt in range(5):
                if attempt and not mock:
                    await asyncio.sleep(0.10)
                if epoch != state["plan_epoch"] or gen != link._gen or not link.ready:
                    return None
                ok, listvar = await link.send("ListVar", quiet=True, gen=gen)
                if epoch != state["plan_epoch"] or gen != link._gen or not link.ready:
                    return None
                if ok and (dmx := parse_dmx(listvar, span=span, nonce=nonce)):
                    return dmx
            return None
        finally:
            export_extra.difference_update(lines)

    def rewind_dmx(span, count):
        # Retry promptly, but don't starve other chunks under sustained changes.
        rewinds = dmx_cycle.setdefault("rewinds", {})
        if not rewinds.pop(span, None):
            rewinds[span] = True
            dmx_cycle["index"] = (dmx_cycle["index"] - 1) % count
        return 0.05

    async def read_dmx():
        """One read; refusals back off and stop sending after READ_ATTEMPTS until a context reset."""
        if expire_dmx():
            await broadcast(shown_msg())
        if state.get("last_follow_at") is not None and time.monotonic() - state["last_follow_at"] < 0.8:
            return 0.4
        if safety["allow_fixture_read"] is not True or state["loading"] or not link.ready or action_lock.locked():
            return dmx_seconds
        epoch, gen = state["plan_epoch"], link._gen
        try:
            state["background_type_read"] = True
            await read_types(max_types=1, background=True)
        except ActionError:
            return dmx_seconds
        finally:
            state["background_type_read"] = False
        if epoch != state["plan_epoch"] or gen != link._gen or not link.ready:
            return dmx_seconds
        retries = state.get("dmx_retry")
        if retries is None or retries["context"] != (epoch, gen):
            retries = state["dmx_retry"] = {"context": (epoch, gen), "blocks": {}}
        intervals = current_dmx_chunks()
        if not intervals:
            return dmx_seconds
        key = (epoch, gen, tuple(intervals))
        if dmx_cycle["key"] != key:
            dmx_cycle.update(key=key, index=0, initial=True, seen={}, started=None, seconds=None, retry_after={})
            # A new show (even with identical addresses) must not inherit old output.
            state["dmx"] = {}
            state["live"] = {}
        chunks = intervals
        span = chunks[dmx_cycle["index"]]
        pause = max(.1, dmx_seconds / len(chunks))
        retry = retries["blocks"].setdefault(span, {"failures": 0, "after": 0})
        if retry["failures"] >= READ_ATTEMPTS or time.monotonic() < retry["after"]:
            dmx_cycle["index"] = (dmx_cycle["index"] + 1) % len(chunks)
            return READ_RETRY_S if len(chunks) == 1 else pause
        if time.monotonic() < dmx_cycle["retry_after"].get(span, 0):
            dmx_cycle["index"] = (dmx_cycle["index"] + 1) % len(chunks)
            return pause
        nonce = uuid.uuid4().hex[:16]
        lines = ([DMX_CANARY.format(a=span[0])] if dmx_cycle["initial"] else []) + dmx_lua(*span, nonce=nonce)
        export_extra.update(lines)
        replies, refused, dmx, listvar = [], False, {}, ""
        try:
            async with action_lock:
                if epoch != state["plan_epoch"] or gen != link._gen or state["loading"] or not link.ready:
                    return dmx_seconds
                sampled_at = time.monotonic()
                if dmx_cycle["index"] == 0:
                    if dmx_cycle["started"] is not None:
                        dmx_cycle["seconds"] = sampled_at - dmx_cycle["started"]
                    dmx_cycle["started"] = sampled_at
                dmx_cycle["initial"] = False
                dmx_cycle["index"] = (dmx_cycle["index"] + 1) % len(chunks)
                for line in lines:
                    ok, text = await link.send(line, quiet=True, gen=gen)
                    replies.append(" ".join(text.split())[-300:])
                    refused = refused or is_error_reply(text)
                    if not ok:
                        break
            if not refused and ok:
                # Lua can finish after Telnet's reply. Let manual actions use the link during that wait.
                await asyncio.sleep(.2)
                async with action_lock:
                    if epoch != state["plan_epoch"] or gen != link._gen or state["loading"] or not link.ready:
                        return dmx_seconds
                    if state.get("last_light_at", 0) > sampled_at:
                        return rewind_dmx(span, len(chunks))
                    can_gm = safety['mode'] == 'full' or safety.get('allow_master') is True
                    pending_gm = (
                        dmx_cycle.get("gm_nonce")
                        if (
                            dmx_cycle.get("gm_gen") == (epoch, gen)
                            and dmx_cycle.get("gm_blackout_epoch") == state["blackout_epoch"]
                            and state.get("last_light_at", 0) <= dmx_cycle.get("gm_sampled_at", 0)
                        )
                        else None
                    )
                    if dmx_cycle.get("gm_nonce") and pending_gm is None:
                        dmx_cycle["gm_nonce"] = None
                    gm_nonce = pending_gm
                    if can_gm and not gm_nonce and span == chunks[0]:
                        cand = uuid.uuid4().hex[:16]
                        try:
                            gm_ok, _ = await link.send(grand_probe_command(cand), quiet=True, gen=gen)
                            if gm_ok:
                                gm_nonce = cand
                                dmx_cycle["gm_nonce"] = cand
                                dmx_cycle["gm_gen"] = (epoch, gen)
                                dmx_cycle["gm_blackout_epoch"] = state["blackout_epoch"]
                                dmx_cycle["gm_sampled_at"] = time.monotonic()
                        except (ActionError, OSError):
                            log.debug('Grand Master probe failed', exc_info=True)
                    ok, listvar = await link.send("ListVar", quiet=True, gen=gen)
                    if gm_nonce and ok:
                        matches = re.findall(rf'(?m)^\s*(?:Global\s*:\s*)?\$PANELGM\s*=\s*"?{gm_nonce} (\d+(?:\.\d+)?)\s*%?"?[ \t]*\r?$', listvar)
                        if len(matches) == 1 and 0 <= float(matches[0]) <= 100:
                            state['master'] = round(float(matches[0]), 1)
                            value_evidence.observe('master', state['master'])
                            dmx_cycle["gm_nonce"] = None
                        elif pending_gm is not None:
                            # Already waited a full cycle without seeing this nonce; clear so next sweep retries.
                            dmx_cycle["gm_nonce"] = None
                    # ListVar retains other chunks indefinitely; only this chunk is evidence for this poll.
                    dmx = parse_dmx(listvar, span=span, nonce=nonce) if ok else {}
            if ok and not refused and not dmx and not re.search(
                rf'PANELDMX{span[0]}\s*=\s*"?T{nonce} {span[0]} -1(?:,-1){{{span[1] - 1}}}', listvar):
                await asyncio.sleep(.25)
                async with action_lock:
                    if epoch != state["plan_epoch"] or gen != link._gen or state["loading"] or not link.ready:
                        return dmx_seconds
                    if state.get("last_light_at", 0) > sampled_at:
                        return rewind_dmx(span, len(chunks))
                    ok, listvar = await link.send("ListVar", quiet=True, gen=gen)
                    dmx = parse_dmx(listvar, span=span, nonce=nonce) if ok else {}
            dmx_cycle.setdefault("rewinds", {}).pop(span, None)
        finally:
            export_extra.difference_update(lines)
        if epoch != state["plan_epoch"] or gen != link._gen or state["loading"] or not link.ready:
            return dmx_seconds
        now = time.monotonic()
        sample_age = now - sampled_at
        if sample_age >= dmx_ttl():
            dmx = {}
        unreadable = not dmx and re.search(
            rf'PANELDMX{span[0]}\s*=\s*"?T{nonce} {span[0]} -1(?:,-1){{{span[1] - 1}}}"?[ \t]*$', listvar, re.M)
        panel_vars = " | ".join(ln.strip()[:200] for ln in listvar.splitlines()
                                if re.search(r'\bPANEL(?:DMX\d+|ST|V)\s*=', ln))
        state["dmx_read"] = {"t": time.strftime("%H:%M:%S"), "span": span, "values": len(dmx),
                             "chunks": len(chunks), "pause_seconds": pause,
                             "read_seconds": sample_age, "cycle_seconds": dmx_cycle["seconds"],
                             "reason": "ответ DMX старше допустимого срока" if sample_age >= dmx_ttl() else "Lua/getdmx не вернул доступных байтов" if unreadable else "" if len(dmx) == span[1] else "неполный или недостоверный ответ DMX: маркер, диапазон или байты",
                             "reply": " || ".join(replies) + " || ListVar: " + (panel_vars or "нет $PANELDMX")}
        state["dmx_read"]["stage"] = ("lua" if refused else "transport" if not ok else "freshness" if sample_age >= dmx_ttl()
                                      else "getdmx" if unreadable else "output" if len(dmx) == span[1] else "dmx_parser")
        if refused:
            retry["failures"] += 1
            retry["after"] = time.monotonic() + READ_RETRY_S
            dmx_cycle["retry_after"][span] = retry["after"]
            dmx_cycle["initial"] = True
            if retry["failures"] >= READ_ATTEMPTS:
                state["dmx_read"]["reason"] = "MA2 отказал в чтении DMX трижды; переподключитесь или получите приборы заново"
                log.warning("чтение DMX приостановлено после трёх отказов MA2; ответ в диагностике")
            else:
                state["dmx_read"]["reason"] = "MA2 отказал в чтении DMX; следующая попытка не раньше чем через 30 с"
            return READ_RETRY_S if len(chunks) == 1 else pause
        if ok and not dmx and not unreadable:
            if expire_dmx():
                await broadcast(shown_msg())
            return pause
        # Missing/unreadable channels cease to be evidence. Other chunks age independently.
        for a in list(state["dmx"]):
            if span[0] <= a < span[0] + span[1] or now - dmx_cycle["seen"].get(a, 0) >= dmx_ttl():
                state["dmx"].pop(a, None)
                dmx_cycle["seen"].pop(a, None)
        dmx_cycle["seen"].update({a: sampled_at for a in dmx})
        state["dmx_read"]["max_age_seconds"] = max((now - t for t in dmx_cycle["seen"].values()), default=None)
        state["dmx"].update(dmx)
        if not dmx:
            # A bad universe backs off independently; healthy universes keep their cadence.
            dmx_cycle["retry_after"][span] = now + READ_RETRY_S
            state["live"] = live_with_position(cfg["fixtures"], state["dmx"], cfg.get("dmx_map", {}))
            await broadcast({"live": state["live"], "master": state["master"], "values_meta": values_meta()})
            return READ_RETRY_S if len(chunks) == 1 else pause
        dmx_cycle["retry_after"].pop(span, None)
        state["last_dmx_success"] = time.strftime("%Y-%m-%d %H:%M:%S")
        value_evidence.observe("live", True)
        retry.update(failures=0, after=0)
        dmx = state["dmx"]
        live = live_with_position(cfg["fixtures"], dmx, cfg.get("dmx_map", {}))
        state["live"] = live
        await broadcast({"live": live, "master": state["master"], "values_meta": values_meta()})
        await broadcast({"dmx": {f["id"]: [dmx.get(a + i) for i in range(f.get("footprint") or 0)]
                                 for f in cfg["fixtures"] if (a := absolute(f.get("address")))}})
        return pause

    def require_scene_context(context):
        if context != offer_context() or not link.ready or state["loading"]:
            state["read_freshness"]["scenes"] = False
            raise ActionError("чтение сцен отменено: изменилось соединение, шоу или план; повторите чтение явно")

    async def confirm_scene_show(context):
        require_scene_context(context)
        ok, reply = await link.send("ListVar", gen=context[0])
        require_scene_context(context)
        name = show_from(reply)["name"] if ok else None
        if not name or name != context[2] or (context[3] and name != context[3]):
            state["read_freshness"]["scenes"] = False
            raise ActionError("чтение сцен отменено: имя шоу не подтверждено или изменилось; повторите чтение явно")

    async def read_scenes(context=None):
        """Existing scenes_import reader; caller holds action_lock and saves atomically."""
        context = offer_context() if context is None else context
        state["read_freshness"]["scenes"] = False
        await broadcast(status_msg())
        await confirm_scene_show(context)
        scenes = list(cfg["scenes"])
        incoming = []
        added = 0
        unrecognised = 0
        # Pages that hold objects on the desk, not only those the plan already knows: hall 2026-10-18 `List Page` shows
        # "Page  2 2    Page         (7)" for a page with 7 objects. ponytail: only the count column is trusted.
        ok, reply = await link.send("List Page", gen=context[0])
        require_scene_context(context)
        cleaned_lines = [re.sub(r"^(?:\s*\[[^\]]*\]>\s*)+", "", ln).strip() for ln in reply.splitlines()] if ok else []
        page_rows = [ln for ln in cleaned_lines if re.match(r"^Page\s+(\d+)\b", ln)]
        filled = {int(m[1]) for ln in page_rows if (m := re.match(r"^Page\s+(\d+)\s.*\(\d+\)\s*$", ln))}
        if not ok or not page_rows:
            reason = " ".join(reply.split())[:200] or "ответ не распознан"
            raise ActionError(f"List Page: список страниц не подтверждён ({reason}); план не изменён, повторите импорт вручную")
        if filled:
            for page in sorted(set(scene_pages()) | filled):
                ok, reply = await list_execs(page, context)
                if not ok:
                    raise ActionError(reply.strip() or "ошибка пульта")
                unrecognised += unrecognised_lines(reply)
                incoming.extend(parse_executors_meta(reply))
        scenes, added = merge_scenes(scenes, incoming)
        await confirm_scene_show(context)
        return scenes, added, unrecognised

    def catalogue_meta():
        now = time.monotonic()
        return {pool: {**meta, "freshness": "fresh" if meta.get("status") in ("complete", "empty")
                      and link.ready and meta.get("context") == (state["plan_epoch"], link._gen)
                      and now - meta.get("observed", 0) < 6 else "stale"}
                for pool, meta in state.get("ma2_read_meta", {}).items()}

    async def read_ma2():
        """All pools must be complete; errors never turn a previous catalogue into empty."""
        result = {"groups": [], "colors": [], "positions": [], "raw": {}, "meta": {}}
        gen, epoch = link._gen, state["plan_epoch"]
        requests = [("groups", ma2["list_group_cmd"], "group_regex", None)]
        for kind, pool in (("color", "colors"), ("position", "positions")):
            typ = ma2["preset_types"][kind]
            requests.append((pool, ma2["list_preset_cmd"].format(type=typ), "preset_regex", typ))
        for pool, cmd, regex, typ in requests:
            ok, reply = await link.send(cmd, gen=gen)
            result["raw"][pool] = reply
            rows = parse_ma2_objects(reply, ma2[regex], typ) if ok else []
            lines = []
            for line in reply.splitlines():
                line = re.sub(r"^(?:\s*\[[^\]]*\]>\s*)+", "", line).strip()
                if not line or line == cmd or re.match(r"(?i)^Executing\s*:", line):
                    continue
                if re.fullmatch(r"(?i)No\.\s+Name(?:\s+(?:Special|Info))*", line):
                    continue
                lines.append(line)
            empty = bool(lines) and all(re.fullmatch(ma2["group_empty_regex"], ln) for ln in lines)
            matches = list(re.finditer(ma2[regex], reply))
            complete = bool(rows) and len(rows) == len(matches) and all(re.search(ma2[regex], ln) for ln in lines)
            valid = ok and not is_error_reply(reply) and gen == link._gen and epoch == state["plan_epoch"] and link.ready
            status = "empty" if valid and empty else "complete" if valid and complete else "partial" if valid and rows else "error"
            result[pool] = rows
            meta = {"status": status, "observed": time.monotonic(), "updated_at": time.time(),
                    "context": (epoch, gen), "count": len(rows),
                    "reason": "" if status in ("complete", "empty") else "ответ MA2 не распознан полностью"}
            previous = state.setdefault("ma2_read_meta", {}).get(pool, {})
            meta["last_success"] = meta["updated_at"] if status in ("complete", "empty") else previous.get("last_success")
            state["ma2_read_meta"][pool] = meta
            result["meta"][pool] = meta
        result["ok"] = all(m["status"] in ("complete", "empty") for m in result["meta"].values())
        if not result["ok"]:
            result["err"] = "ответ MA2 не распознан полностью: сырой ответ в Диагностике"
        return result

    async def send_ma2_lines(lines, gen, ticket=None):
        # Preflight the whole operation so a bad store template cannot first change selection.
        for line in lines:
            if why := guard(line):
                raise ActionError(f"заблокировано защитой: {why}")
        for line in lines:
            if ticket is not None and not ticket_valid(ticket):
                raise ActionError("действие отменено затемнением или сменой контекста")
            ok, reply = await link.send(line, gen=gen, valid=lambda: ticket is None or ticket_valid(ticket))
            if ticket is not None and not ticket_valid(ticket):
                raise ActionError("действие прервано затемнением или сменой контекста")
            if not ok:
                raise ActionError(reply.strip() or "ошибка пульта")

    async def ma2_action(a, action, s, ticket=None):
        async with action_lock:
            if ticket is not None and not ticket_valid(ticket):
                raise ActionError("действие отменено затемнением или сменой контекста")
            if state["loading"]:
                raise ActionError("идёт загрузка шоу", code="show_loading")
            link.new_action()
            gen = link._gen
            scene_context = offer_context()
            if a in ("ma2_read", "ma2_import"):
                if a == "ma2_import":
                    nums = action.get("groups", [])
                    if not isinstance(nums, list) or any(type(n) is not int or not 1 <= n <= 999 for n in nums):
                        raise ActionError("groups: нужен список номеров 1-999")
                    if any(type(action.get(k, False)) is not bool for k in ("colors", "positions", "scenes")):
                        raise ActionError("colors, positions, scenes: требуется bool")
                    await confirm_write_show(gen)
                    scene_context = offer_context()
                result = await read_ma2()
                state["read_freshness"]["ma2"] = bool(result["ok"])
                await broadcast(status_msg())
                if a == "ma2_read" or not result["ok"]:
                    return {**result, "a": a}
                if set(nums) - {g["n"] for g in result["groups"]}:
                    raise ActionError("выбранная группа не найдена в MA2")
                require_scene_context(scene_context)
                presets = cfg.get("ma2presets", {})
                old_groups = {g["n"]: g for g in cfg.get("ma2groups", [])}
                groups = [{**old_groups.get(g["n"], {}), **g} for g in result["groups"] if g["n"] in nums]
                if groups:
                    try:
                        listed = {g["n"]: g["name"] for g in result["groups"]}
                        members = await export_once(ma2["group_export_cmd"], "group", lambda text, file: parse_group_export(text, listed), "group_export_trace.json")
                        if any(g["n"] not in members for g in groups):
                            raise ActionError("экспорт содержит не все выбранные группы")
                        groups = [{**g, "ids": members[g["n"]]} for g in groups]
                    except (ActionError, ValueError) as e:
                        result["members_err"] = f"состав групп не прочитан: {e}"
                        state["read_freshness"]["ma2"] = False
                        state["ma2_read_meta"]["groups"].update(status="partial", reason=result["members_err"])
                        await broadcast(status_msg())
                        return {**result, "ok": False, "err": result["members_err"]}
                require_scene_context(scene_context)
                changes = {
                    "ma2groups": groups,
                    "ma2presets": {pool: result[pool] if action.get(pool, False) else presets.get(pool, [])
                                   for pool in ("colors", "positions")},
                }
                if action.get("scenes", False):
                    scenes, added, unrecognised = await read_scenes(scene_context)
                    require_scene_context(scene_context)
                    changes["scenes"] = scenes
                    result.update(added=added, unrecognised=unrecognised)
                save_working_plan({**cfg, "attrs": original_attrs, **changes})
                cfg.update(changes)
                if action.get("scenes", False):
                    state["read_freshness"]["scenes"] = unrecognised == 0
                    await broadcast(status_msg())
            elif a == "ma2_group_go":
                n = page_number(action)
                group = next((g for g in cfg.get("ma2groups", []) if g["n"] == n), None)
                if group is None:
                    raise ActionError("группа не импортирована из MA2")
                await confirm_write_show(gen)
                scene_context = offer_context()
                catalogue = await read_ma2()
                require_scene_context(scene_context)
                listed = {g["n"]: g["name"] for g in catalogue["groups"]}
                if not catalogue["ok"] or n not in listed:
                    raise ActionError("группа MA2 и её состав не подтверждены свежим чтением")
                members = await export_once(ma2["group_export_cmd"], "group", lambda text, file: parse_group_export(text, listed), "group_export_trace.json", gen=gen,
                                            validate=lambda: require_scene_context(scene_context))
                require_scene_context(scene_context)
                if n not in members:
                    raise ActionError("состав группы MA2 прочитан не полностью")
                ids = members[n]
                if not ids:  # Group n would select fixtures the panel cannot see or check
                    raise ActionError("состав группы MA2 не прочитан: выберите приборы в панели")
                check_ids(ids)
                if any(find(cfg["fixtures"], fid).get("missing") for fid in ids):
                    raise ActionError("приборов группы нет в шоу")
                if ticket is not None and not ticket_valid(ticket):
                    raise ActionError("действие отменено затемнением или сменой контекста")
                groups = [{**g, "name": listed[n], "ids": ids} if g["n"] == n else g for g in cfg["ma2groups"]]
                save_working_plan({**cfg, "attrs": original_attrs, "ma2groups": groups})
                cfg["ma2groups"] = groups
                await send_ma2_lines([ma2["group_go_cmd"].format(n=n)], gen, ticket=ticket)
                s["selection"], s["base"] = list(ids), None
                result = {"ok": True, "a": a}
            elif a == "ma2_preset_go":
                n, kind = page_number(action), action.get("type")
                if kind not in ("color", "position"):
                    raise ActionError("type: требуется color или position")
                if why := blocked("color" if kind == "color" else "move"):
                    raise ActionError(why["message"], code=why["code"], params=why.get("params"))
                pool = "colors" if kind == "color" else "positions"
                if not any(p["n"] == n for p in cfg.get("ma2presets", {}).get(pool, [])):
                    raise ActionError("пресет не импортирован из MA2")
                ids = selected(s)
                if any(find(cfg["fixtures"], fid).get("missing") for fid in ids):
                    raise ActionError("выбранного прибора нет в шоу")
                if highlight["state"] != "idle":
                    highlight_stuck("новый пресет MA2; прежнее снятие подсветки запрещено")
                await send_ma2_lines([select_line(ids), ma2["preset_go_cmd"].format(type=ma2["preset_types"][kind], n=n)], gen, ticket=ticket)
                mark_light_change()
                # A named preset gives no numerical feedback; forget only affected values.
                for fid in ids:
                    for key in (("rgb",) if kind == "color" else ("pan", "tilt")):
                        state["shown"].get(fid, {}).pop(key, None)
                if kind == "position":
                    forget_positions()
                result = {"ok": True, "a": a}
            else:  # group_store_ma2: the safety flag is mandatory even in full mode.
                if safety["allow_group_store"] is not True:
                    raise ActionError("запись группы заблокирована: allow_group_store")
                n = page_number(action)
                if type(action.get("confirm")) is not int or action["confirm"] != n:
                    raise ActionError("confirm должен совпасть с номером группы")
                group = find(cfg["groups"], action.get("id"))
                ids = targets({"a": "select_fixtures", "ids": group["fixtures"]}, cfg)
                check_ids(ids)
                if any(find(cfg["fixtures"], fid).get("missing") for fid in ids):
                    raise ActionError("приборов группы нет в шоу")
                name = group["label"]
                if not isinstance(name, str) or not name.strip() or re.search(r'[";\x00-\x1f\x7f-\x9f]', name):
                    raise ActionError("небезопасное имя группы")
                lines = [select_line(ids), ma2["group_store_cmd"].format(n=n, name=name)]
                for line in lines:
                    if why := guard(line):
                        raise ActionError(f"заблокировано защитой: {why}")
                ok, reply = await link.send(f"List Group {n}", gen=gen)
                if not ok or not group_slot_empty(reply, n, ma2["group_regex"], ma2["group_empty_regex"]):
                    raise ActionError("группа занята или ответ не распознан: запись отменена; сырой ответ в Диагностике")
                await send_ma2_lines(lines, gen, ticket=ticket)
                result = {"ok": True, "a": a}
        if a == "ma2_import":
            await broadcast(config_msg())
        if a == "ma2_preset_go":
            await broadcast(shown_msg())
        return {**result, "a": a}

    def invalidate_scene_offers():
        for session in sessions.values():
            session.pop("scene_offer", None)
            if job := session.get("scene_search"):
                job["cancelled"] = True

    def offer_context():
        return (link._gen, state["plan_epoch"], state["show"].get("name"), cfg.get("show"))

    async def find_scene_slot(ws, job):
        session = sessions.get(ws)
        candidates = slot_candidates(mode, store_execs, {sc["exec"] for sc in cfg["scenes"]}, page=job.get("page"))[:250]
        context = offer_context()
        deadline = time.monotonic() + 30
        async def emit(kind, **values):
            if ws in clients:
                try:
                    await ws.send_json({"scene_slot": {"request": job["request"], "state": kind,
                                                      "checked": job["checked"], "total": len(candidates), **values}})
                except (WebSocketDisconnect, RuntimeError):
                    job["cancelled"] = True
        try:
            await emit("searching")
            for ex in candidates:
                if job["cancelled"] or sessions.get(ws) is not session:
                    return
                if time.monotonic() >= deadline:
                    raise ActionError("поиск занял слишком много времени; запись не выполнялась")
                async with action_lock:
                    if job["cancelled"]:
                        return
                    if offer_context() != context or not link.ready or link.halted or state["loading"]:
                        raise ActionError("связь или шоу изменились; выполните поиск заново")
                    if why := blocked("scene_slot_find"):
                        raise ActionError(why["message"], code=why["code"], params=why.get("params"))
                    # A concurrent scene write can occupy a slot while this search yielded.
                    if ex in {sc["exec"] for sc in cfg["scenes"]}:
                        continue
                    ok, reply = await link.send(f"List Executor {ex}", gen=context[0])
                    if not ok:
                        raise ActionError(reply.strip() or "проверка места не удалась")
                    verdict, reason = exec_verdict(reply, ex, empty_re)
                    job["checked"] += 1
                    if verdict == "empty":
                        if job["cancelled"] or offer_context() != context or sessions.get(ws) is not session:
                            return
                        token = token_urlsafe(24)
                        session["scene_offer"] = {"token": token, "exec": ex, "context": context,
                                                  "expires": time.monotonic() + 60, "request": job["request"]}
                        await emit("ready", exec=ex, token=token)
                        return
                    if verdict != "occupied":
                        raise ActionError(reason)
                await emit("searching")
                await asyncio.sleep(0)
            raise ActionError("свободное место не найдено в разрешённом диапазоне")
        except (ActionError, OSError, ValueError) as error:
            if not job["cancelled"]:
                await emit("error", err=str(error))
        finally:
            if session and session.get("scene_search") is job:
                session.pop("scene_search", None)

    async def store_checked(ex, action, gen=None):
        """Check fresh console data while the caller holds action_lock, in every write mode."""
        if str(action.get("confirm")) != ex:
            raise ActionError("запись не подтверждена: confirm должен совпасть с номером executor")
        if mode == "store" and ex not in store_execs:
            raise ActionError(f"{ex} не входит в store_execs (settings.json)")
        ok, reply = await link.send(f"List Executor {ex}", gen=gen)
        if not ok:
            if reply.startswith("результат неизвестен"):
                raise ActionError("проверка места не удалась: пульт не ответил вовремя — запись отменена")
            raise ActionError(reply.strip() or "ошибка пульта")
        verdict, reason = exec_verdict(reply, ex, empty_re)
        if verdict != "empty":
            raise ActionError(reason)

    def record(ws, text, reply):
        try:
            action = json.loads(text)
        except ValueError:
            return
        if reply is None or not isinstance(action, dict):
            return
        what = {k: v for k, v in action.items() if k in ("id", "ids", "label", "on", "n", "name", "confirm", "hall", "service", "moves", "rot", "same_type", "fade", "swap", "type", "groups", "colors", "positions", "scenes", "marker_id", "fixture_id", "mode", "include_beam")}
        entry = {"t": time.strftime("%H:%M:%S"), "ip": ws.client.host if ws.client else "?", "a": action.get("a"),
                 "what": what, "ok": reply.get("ok", False), "err": reply.get("err")}
        journal.append(entry)
        log.info("action %s", json.dumps(entry, ensure_ascii=False))

    def show_name(action):
        name = action.get("name")
        if not isinstance(name, str) or not name.strip() or any(ord(c) < 32 or 127 <= ord(c) <= 159 for c in name) or '"' in name:
            raise ActionError("нужно имя шоу без кавычек и управляющих символов")
        return name

    def plan_path(name, write=False):
        return show_plan_path(Path(config_path).parent / "shows", name, write=write)

    def show_block():
        current, bound = state["show"]["name"], cfg.get("show")
        if not bound:
            return reason("show_unbound", "привяжите план к шоу")
        if not current or state["show"].get("source") != "ma2":
            return reason("show_pending", "текущее шоу не подтверждено пультом")
        if current != bound:
            return reason("show_mismatch", "на пульте другое шоу, откройте его план", deskShow=current, planShow=bound)

    def check_show():
        if why := show_block():
            raise ActionError(why["message"], code=why["code"], params=why.get("params"))

    async def confirm_write_show(gen):
        """A fresh read under action_lock before scene mutations, never auto-bind."""
        ok, reply = await link.send("ListVar", gen=gen)
        if gen != link._gen or not ok:
            raise ActionError("принадлежность текущему шоу не подтверждена; запись отменена", code="show_pending")
        update_show(show_from(reply))
        check_show()
        state["last_show_check_at"] = time.monotonic()

    def import_context():
        return (state["plan_epoch"], state["show"]["name"], link._gen, config_revision())

    def import_xml(xml_text, source, file=None):
        # Each prepare replaces the previous request, even when parsing fails.
        state.pop("pending_import", None)
        no_id = []
        found = parse_export(xml_text, no_id)
        diag = Path(config_path).parent / "diag"
        diag.mkdir(exist_ok=True)
        (diag / "last_export.xml").write_text(xml_text, encoding="utf-8")
        fixtures = merge_fixtures(cfg["fixtures"], found)
        ambiguous = [{"new_id": f["id"], "label": f.get("label", f"#{f['id']}"), "candidates": f["ambiguous_candidates"]}
                     for f in fixtures if "ambiguous_candidates" in f]
        if ambiguous:
            token = uuid.uuid4().hex
            state["pending_import"] = {"source": source, "file": file, "found": found,
                                       "no_id": no_id, "request_token": token, "context": import_context()}
            return {"ok": False, "ambiguous": ambiguous, "request_token": token,
                    "err": "Неоднозначная перепривязка: подтвердите выбор", "no_id": no_id[:50]}
        return commit_import(fixtures, found, source, file, no_id)

    def confirm_import(action):
        # Caller holds action_lock. A request cannot cross plan/show/config changes.
        pending = state.get("pending_import")
        if not pending or action.get("request_token") != pending["request_token"]:
            raise ActionError("импорт устарел: получите приборы заново")
        if state["loading"] or pending["context"] != import_context():
            state.pop("pending_import", None)
            raise ActionError("план или шоу изменились: получите приборы заново")
        check_show()
        if "choices" not in action or action["choices"] is None:
            raise ActionError("нужен явный выбор для каждого прибора")
        fixtures = merge_fixtures(cfg["fixtures"], pending["found"], choices=action["choices"])
        result = commit_import(fixtures, pending["found"], pending["source"], pending["file"], pending["no_id"])
        if result.get("ok") and link.ready:
            state["recovering"] = False
            state.pop("recovery_error", None)
        return result

    def commit_import(fixtures, found, source, file, no_id):
        moved = {f.pop("repatched_from"): f["id"] for f in fixtures if "repatched_from" in f}
        replaced = {f["id"] for f in fixtures if f.pop("identity_reset", False)} - set(moved)
        for f in fixtures:
            f.pop("ambiguous_candidates", None)  # clean up if any remain
        old_ids = {f["id"] for f in cfg["fixtures"]} | set(moved.values())  # a re-patched fixture is not new
        groups = [{**g, "fixtures": list(dict.fromkeys(moved.get(i, i) for i in g["fixtures"] if i not in replaced))} for g in cfg["groups"]]
        ma2groups = [{**g, "ids": list(dict.fromkeys(moved.get(i, i) for i in g.get("ids", []) if i not in replaced))} for g in cfg.get("ma2groups", [])]
        presets = [{**p, "pos": {str(moved.get(int(i), int(i))): v for i, v in p["pos"].items()
                               if int(i) not in replaced}} if "pos" in p else dict(p)
                   for p in cfg.get("presets", [])]
        focus_markers = [
            {**m, "calibrations": {str(moved.get(int(i), int(i))): v
                                   for i, v in (m.get("calibrations") or {}).items()
                                   if str(i).isdigit() and int(i) not in replaced}}
            for m in cfg.get("focus_markers", [])
        ]
        scenes = [{**sc, "fixtures": list(dict.fromkeys(moved.get(i, i) for i in sc["fixtures"] if i not in replaced))}
                  if "fixtures" in sc else dict(sc) for sc in cfg["scenes"]]
        saved_maps = {k: list(v) if isinstance(v, list) else [v] for k, v in cfg.get("dmx_map_saved", {}).items()}
        for kind, spec in cfg.get("dmx_map", {}).items():
            if not spec.get("stale") and spec not in saved_maps.get(kind, []):
                saved_maps.setdefault(kind, []).append(dict(spec))
        changes = {"fixtures": fixtures, "groups": groups, "ma2groups": ma2groups, "presets": presets, "focus_markers": focus_markers, "scenes": scenes, "dmx_map_saved": saved_maps, "dmx_map": {k: {**v, "stale": True} for k, v in cfg.get("dmx_map", {}).items()}, "fixtures_read": {"t": time.strftime("%Y-%m-%d %H:%M:%S"), "source": source, "count": len(found)}}
        # An unbound plan takes the console's show name, so a later show switch saves it instead of dropping it.
        if not cfg.get("show") and state["show"]["name"]:
            changes["show"] = state["show"]["name"]
        save_working_plan({**cfg, "attrs": original_attrs, **changes})
        cfg.update(changes)
        # Fixture numbers may now name different objects. Old extracted intents,
        # offers and Undo snapshots cannot cross a committed Patch import.
        state["plan_epoch"] += 1
        if lab_group_masters is not None:
            lab_group_masters.clear()
        scene_levels.clear()
        state["panel_pos_cache"].clear()
        state["follow_last_sent"].clear()
        invalidate_scene_offers()
        invalidate_profiles()
        invalidate_evidence()
        throttle.clear()
        for session in sessions.values():
            session["selection"] = [moved.get(i, i) for i in session["selection"] if i not in replaced and not next((f.get("missing") for f in fixtures if f["id"] == moved.get(i, i)), True)]
            session["base"] = None
        state.pop("pending_import", None)
        if file:
            state["export_file"] = file
        state["read_freshness"]["fixtures"] = source == "ma2"
        spawn_broadcast(status_msg())
        return {"ok": True, "added": sum(f["id"] not in old_ids for f in fixtures),
                "missing": sum(bool(f.get("missing")) for f in fixtures), "total": len(fixtures), "source": source, "file": file,
                "no_id": no_id[:50]}

    def prepare_show_plan(data):
        version = data.get("version", 3)
        if type(version) is not int or not 1 <= version <= 5:
            raise ActionError("неподдерживаемая версия плана шоу", code="plan_io")
        loaded = {k: v for k, v in data.items() if k not in SITE_KEYS}
        loaded["version"] = 5
        saved_attrs = loaded.get("attrs", {})
        attrs = {k: {**saved_attrs.get(k, {}), **settings.get("attrs", {}).get(k, {})}
                 for k in saved_attrs.keys() | settings.get("attrs", {}).keys()}
        loaded["scenes"] = identify_scenes(loaded["scenes"])
        scenes = ordered_scenes(loaded["scenes"], loaded.get("scene_order_version") == 1)
        return loaded, {**loaded, "scenes": scenes, "scene_order_version": 1, "attrs": attrs}

    def active_plan_data():
        return {**cfg, "attrs": original_attrs}

    def accept_show_plan(loaded, runtime, archive):
        nonlocal original_attrs, adopted_archive
        if highlight["state"] != "idle":
            highlight_stuck("план переключён")
        adopted_archive = archive
        if lab_group_masters is not None:
            lab_group_masters.clear()
        original_attrs = loaded.get("attrs", {})
        state["plan_epoch"] += 1
        scene_levels.clear()
        state["panel_pos_cache"].clear()
        state["follow_last_sent"].clear()
        invalidate_scene_offers()
        cfg.clear()
        cfg.update(runtime)
        invalidate_profiles()
        refresh_attr_names()
        throttle.clear()
        for session in sessions.values():
            session["selection"], session["base"] = [], None
        state.pop("pending_import", None)
        state["read_freshness"] = dict.fromkeys(("fixtures", "ma2", "scenes"), False)
        invalidate_evidence()
        state["tracked"], state["page"] = True, None
        spawn_broadcast(history_msg())

    def plan_draft_active():
        return state.get("pending_import") or any(
            s.get("editing") or s.get("plan_editing") or s.get("scene_search")
            or s.get("scene_offer", {}).get("expires", 0) > time.monotonic() for s in sessions.values())

    async def open_show_plan(name, *, create_only=False):
        target = plan_path(name)
        if create_only:
            if plan_draft_active():
                raise ActionError("сохраните или закройте черновик перед созданием плана", code="plan_draft")
            if name == cfg.get("show") or target.exists():
                raise ActionError("план уже существует; выберите его явно", code="plan_exists")
        if cfg.get("show"):
            old = plan_path(cfg["show"], write=True)
            old.parent.mkdir(exist_ok=True)
            save_config(str(old), active_plan_data())
        target = plan_path(name)  # resolve again after saving this same show
        revision, loaded = read_plan(target)
        if loaded is not None:
            if create_only:
                raise ActionError("план уже существует; выберите его явно", code="plan_exists")
            if loaded["show"] != name or any(not isinstance(loaded.get(k), list) for k in ("fixtures", "groups", "scenes", "presets")):
                raise ActionError("неверный файл плана шоу", code="plan_io")
        else:
            loaded = {**active_plan_data(), "fixtures": [], "groups": [], "ma2groups": [], "ma2presets": {"colors": [], "positions": []},
                      "scenes": [], "presets": [], "focus_markers": [], "trusses": [], "pages": [], "show": name}
        loaded, runtime = prepare_show_plan(loaded)
        save_working_plan(loaded)
        state.pop("plan_selection", None)
        accept_show_plan(loaded, runtime, (target, revision) if revision is not None else None)
        await broadcast(scenes_msg())

    def plan_selection_status():
        name = state["show"]["name"]
        if not link.authenticated_socket or state["show"]["source"] != "ma2" or not name:
            return {"state": "pending"}
        selection = state.get("plan_selection")
        if selection and selection["name"] == name and selection["bound"] == cfg.get("show"):
            return selection
        if name == cfg.get("show"):
            return {"state": "matched"}
        return {"state": "operator", **show_block()}

    async def choose_existing_plan(gen, retry=False):
        nonlocal adopted_archive
        name, bound = state["show"]["name"], cfg.get("show")
        if not name or name == bound:
            return
        if retry:
            state.pop("plan_write_failure", None)
        # A reconnect alone must not retry an auto-plan write that failed.
        failure_key = (name, bound, config_revision())
        if (failure := state.get("plan_write_failure")) and failure[0] == failure_key:
            state["plan_selection"] = failure[1]
            return
        previous = state.get("plan_selection", {})
        if previous.get("name") != name or previous.get("bound") != bound:
            state.pop("plan_selection", None)

        writing = False

        def report(code, message, **params):
            state["plan_selection"] = {"state": "operator", "name": name, "bound": bound, **reason(code, message, **params)}
            if writing:
                state["plan_write_failure"] = failure_key, state["plan_selection"]

        if not bound:
            report("plan_unbound", "У локального плана нет владельца. Выберите или привяжите план вручную.")
            return
        if (show_file_block() or updating() or rdm.active or highlight["state"] != "idle"
                or app.state.active_http or state.get("background_type_read") or throttle.fades
                or any(op["a"] not in ("show_identify", "show_status") for op in active_operations.values())):
            report("plan_busy", "Дождитесь завершения операции или снятия Highlight, затем проверьте план.")
            return
        if plan_draft_active():
            report("plan_draft", "Сохраните или закройте черновик, затем проверьте план.")
            return

        context = (gen, link._stop_epoch, state["plan_epoch"], revision_token())
        folder = Path(config_path).parent / "shows"
        try:
            target, rev, data = auto_plan(folder, name)
            if data is None:
                report("plan_missing", f"Для шоу {name} нет локального плана. Создайте или выберите план вручную.", deskShow=name)
                return
            loaded, runtime = prepare_show_plan(data)
            validate_auto_plan(loaded, runtime)
            # Use the durable operator data. Show detection invalidates transient
            # profile/readback evidence in memory before this decision.
            outgoing = active_plan_data() if working_revision is None else json.loads(working_revision)
            if outgoing.get("show") != bound:
                raise ActionError("рабочий файл принадлежит другому шоу")
            old = plan_path(bound, write=True)
            source = plan_path(bound)
            source_rev, source_data = read_plan(source)
            saved = json.dumps(outgoing, ensure_ascii=False, indent=2)

            def comparable(data, ignore_scene_identity):
                result = {k: v for k, v in data.items() if k not in SITE_KEYS and k != "version"}
                if ignore_scene_identity and "scenes" in result:
                    result["scenes"] = [{k: v for k, v in scene.items() if k != "identity"} for scene in result["scenes"]]
                return result

            if source_data is not None and (source, source_rev) != adopted_archive:
                archive_scenes = source_data.get("scenes")
                legacy_archive = isinstance(archive_scenes, list) and all(
                    isinstance(scene, dict) and "identity" not in scene for scene in archive_scenes
                )
                if comparable(source_data, legacy_archive) != comparable(outgoing, legacy_archive):
                    report("plan_archive_conflict", f"Архив плана {bound} отличается от рабочего файла. Сравните копии.")
                    return

            def verify():
                if (not link.authenticated_socket or (link._gen, link._stop_epoch, state["plan_epoch"], revision_token()) != context
                        or state["show"] != {"name": name, "source": "ma2"}):
                    raise ActionError("контекст MA2 изменился; дождитесь подтверждения шоу")
                if working_file() != working_revision:
                    raise ActionError(f"рабочая копия {bound} изменилась; сравните файлы")
                if auto_plan(folder, name)[:2] != (target, rev):
                    raise ActionError("целевая копия изменилась; проверьте её ревизию")
                if plan_path(bound) != source or read_plan(source)[0] != source_rev:
                    raise ActionError("архив текущего плана изменился; сравните копии")

            verify()
            writing = True
            if source != old or source_data != outgoing:
                old.parent.mkdir(exist_ok=True)
                save_config(str(old), outgoing, before_replace=verify)
                source, source_rev = old, saved
                adopted_archive = (old, saved)
            save_working_plan(loaded, before_replace=verify)
        except OSError as error:
            log.warning("автовыбор локального плана %r: %s", name, error)
            report("plan_io", "Не удалось прочитать или сохранить план. Проверьте файлы и повторите чтение.")
            return
        except (ActionError, AttributeError, KeyError, TypeError, ValueError) as error:
            report("plan_conflict", f"План {name}: {error}. Проверьте файлы перед открытием.", deskShow=name)
            return

        # Invalidate packets queued in the old browser context before publishing B.
        state["blackout_epoch"] += 1
        state["auto_plan_epoch"] = state["blackout_epoch"]
        accept_show_plan(loaded, runtime, (target, rev))
        state["plan_selection"] = {"state": "loaded", "name": name, "bound": name, "revision": revision_token()}
        await broadcast({**config_msg(), **status_msg(), **shown_msg(), **scenes_msg()})

    async def follow_desk_show(*, reply=None, generation=None, choose=False, quiet=False, retry=False):
        """Caller holds action_lock. Only observation paths may select a local plan."""
        gen = link._gen if generation is None else generation
        if gen != link._gen or not link.authenticated_socket:
            return False
        stop = link._stop_epoch
        ok, reply = (True, reply) if reply else await link.send("ListVar", gen=gen, quiet=quiet)
        if gen != link._gen or stop != link._stop_epoch or not link.authenticated_socket:
            return False
        show = show_from(reply) if ok and not is_error_reply(reply) else {"name": None, "source": "unknown"}
        if state["show"] != show:
            state.pop("plan_selection", None)
        update_show(show)
        if show["name"]:
            state["last_show_check_at"] = time.monotonic()
        if choose:
            await choose_existing_plan(gen, retry=retry)
        return True

    async def require_import_show():
        if not await follow_desk_show():
            raise ActionError("чтение отменено: изменилось соединение; повторите явно", code="disconnected")
        if why := show_block():
            await broadcast(status_msg())
            raise ActionError(why["message"], code=why["code"], params=why.get("params"))

    def plan_copy(action):
        """Placement and marks from another show's plan for fixtures with the same number here. Nothing goes to MA2:
        a fixture missing from this show's patch is skipped (the panel never patches)."""
        source = show_name({"name": action.get("from")})
        path = plan_path(source)
        if source == cfg.get("show") or not path.exists():
            raise ActionError(f"нет плана шоу «{source}»")
        other = json.loads(path.read_text(encoding="utf-8-sig"))
        if other.get("show") != source:
            raise ActionError("файл плана принадлежит другому шоу")
        ids = action.get("ids") or []
        if not isinstance(ids, list) or any(type(i) is not int for i in ids):
            raise ActionError("ids: список номеров приборов")
        theirs = {f["id"]: f for f in other.get("fixtures", []) if isinstance(f, dict) and type(f.get("id")) is int}
        trusses = list(cfg.get("trusses", []))
        existing_truss_by_label = {t.get("label"): t["id"] for t in trusses}
        existing_truss_ids = {t["id"] for t in trusses}
        truss_id_map = {}
        for tr in other.get("trusses", []):
            if not isinstance(tr, dict):
                continue
            src_id = tr.get("id")
            if tr.get("label") in existing_truss_by_label:
                if isinstance(src_id, str):
                    truss_id_map[src_id] = existing_truss_by_label[tr.get("label")]
                continue
            try:
                fields = validate_truss_payload(tr)
            except ActionError:
                continue
            tid = src_id if isinstance(src_id, str) and src_id.strip() and src_id not in existing_truss_ids else new_id(trusses, "t")
            trusses.append({"id": tid, **fields})
            existing_truss_by_label[fields["label"]] = tid
            existing_truss_ids.add(tid)
            if isinstance(src_id, str):
                truss_id_map[src_id] = tid
        keys = ("x", "y", "z", "label", "moves", "moves_auto", "service", "rot", "beam", "flip_pan", "flip_tilt", "dmx_invert_pan", "dmx_invert_tilt", "color")
        fixtures, copied = [], 0
        for f in cfg["fixtures"]:
            if f["id"] in theirs and (not ids or f["id"] in ids):
                src_f = theirs[f["id"]]
                f = {**{k: v for k, v in f.items() if k not in (*keys, "truss_id", "truss_t")},
                     **{k: v for k, v in src_f.items() if k in keys}}
                src_tid = src_f.get("truss_id")
                mapped_tid = truss_id_map.get(src_tid, src_tid if src_tid in existing_truss_ids else None)
                if mapped_tid is not None and src_f.get("truss_t") is not None:
                    try:
                        f["truss_id"] = mapped_tid
                        f["truss_t"] = validate_truss_t(src_f["truss_t"])
                    except ActionError:
                        f.pop("truss_id", None)
                        f.pop("truss_t", None)
                copied += 1
            fixtures.append(f)
        here = {f["id"] for f in fixtures}
        groups = list(cfg["groups"])
        for g in other.get("groups", []):
            members = [i for i in g.get("fixtures", []) if i in here and (not ids or i in ids)]
            if "n" not in g and members and g.get("label") not in {x.get("label") for x in groups}:
                groups.append({"id": new_id(groups, "g"), "label": g.get("label", "группа"), "fixtures": members})
        focus_markers = list(cfg.get("focus_markers", []))
        existing_labels = {m.get("label") for m in focus_markers}
        for m in other.get("focus_markers", []):
            if not isinstance(m, dict) or m.get("label") in existing_labels:
                continue
            cals = {str(int(k)): dict(v) for k, v in (m.get("calibrations") or {}).items()
                    if str(k).isdigit() and int(k) in here and (not ids or int(k) in ids) and isinstance(v, dict)}
            focus_markers.append({
                "id": new_id(focus_markers, "fm"),
                "label": m.get("label", "Точка"),
                "icon": m.get("icon", "target"),
                "color": m.get("color", "#f59e0b"),
                "x": m.get("x", 0.5),
                "y": m.get("y", 0.5),
                "calibrations": cals,
            })
            existing_labels.add(m.get("label"))
        skipped = [i for i in (ids or theirs) if i not in here]
        return {"fixtures": fixtures, "groups": groups, "focus_markers": focus_markers, "trusses": trusses}, copied, len(groups) - len(cfg["groups"]), skipped

    async def fetch_fixtures(validate=lambda: None, applied=lambda: None):
        if not link.ready:  # before the show check: a dropped link also forgets the show name, which would hide the real cause
            raise ActionError(f"{NO_LINK}: проверьте вход на странице диагностики", code=link.connection_phase)
        check_show()
        validate()
        def apply(text, file):
            validate()
            result = import_xml(text, "ma2", file)
            applied()  # synchronous import can bind an unbound plan to the confirmed show
            return result
        result = await export_once(ma2["export_cmd"], "fixture", apply, "export_trace.json", gen=link._gen, validate=validate)
        validate()
        if result.get("ok"):
            await read_types(force=True, validate=validate)
            validate()
        return result

    async def read_types(force=False, max_types=None, validate=lambda: None, background=False):
        """Channel numbers (dim, r, g, b) of every fixture type of the plan, from one Export FixtureType per type: the
        fixture export names no attributes. Foreground caller holds action_lock; background locks only sends. Best effort: a failure leaves the plan without colours
        and is logged; failed reads have a bounded retry budget per context."""
        def validate_editor():
            if background and any(s.get("editing") or s.get("scene_offer", {}).get("expires", 0) > time.monotonic()
                                  for s in sessions.values()):
                raise ActionError("фоновое чтение типа отложено: идёт редактирование")

        validate()
        validate_editor()
        epoch, gen = state["plan_epoch"], link._gen
        refresh = force or state.get("types_context") != (epoch, gen)
        if refresh:
            types_tried.clear()
            type_retries.clear()
        if state.get("types_context") != (epoch, gen):
            types_tried.clear()
            state["types_context"] = (epoch, gen)
        if background:
            original_validate = validate
            context = (epoch, gen, link._stop_epoch, config_revision())

            def validate():
                original_validate()
                validate_editor()
                if (context != (state["plan_epoch"], link._gen, link._stop_epoch, config_revision())
                        or not link.ready or link.halted or state["loading"] or rdm.active or updating()):
                    raise ActionError("фоновое чтение типа отменено: контекст изменился")

        async def send(line, **kwargs):
            if background:
                async with action_lock:
                    validate()
                    return await link.send(line, **kwargs)
            return await link.send(line, **kwargs)

        maps = {k: {**v, **({"stale": True} if refresh else {})} for k, v in cfg.get("dmx_map", {}).items()}
        changed = refresh
        completed = set()

        def can_retry(kind):
            attempts, after = type_retries.get(kind, (0, 0))
            return attempts < READ_ATTEMPTS and time.monotonic() >= after

        def failed(kind):
            attempts = type_retries.get(kind, (0, 0))[0] + 1
            type_retries[kind] = (attempts, time.monotonic() + READ_RETRY_S)

        kinds = sorted({f.get("type") or "" for f in cfg["fixtures"] if not f.get("missing")})
        sizes = {}

        async def read_type_table():
            validate()
            ok, reply = await send("List FixtureType", quiet=True, gen=gen)
            validate()
            if epoch != state["plan_epoch"] or gen != link._gen:
                raise ActionError("контекст чтения типов изменился")
            sizes = parse_type_footprints(reply) if ok else {}
            if sizes:
                completed.add(" list")
                type_retries.pop(" list", None)
                state["type_names"] = parse_type_names(reply)
            else:
                failed(" list")
            return sizes

        # Fixture exports may carry only the LongName, without a pool number.
        # Resolve it from this connection's table before revalidating a saved map.
        if (any(not type_no(f.get("type")) and
                (not maps.get(f.get("type")) or maps[f.get("type")].get("stale") or "footprint" not in f)
                for f in cfg["fixtures"] if not f.get("missing"))
                and (force or " list" not in types_tried and can_retry(" list"))):
            sizes = await read_type_table()
        number = lambda kind: type_no(kind) or state.get("type_names", {}).get(kind)
        attempted = 0
        for kind in kinds:
            no = number(kind)
            if not no or (not force and ("has" in maps.get(kind, {}) and not maps[kind].get("stale") or kind in types_tried or not can_retry(kind))):
                continue
            if max_types is not None and attempted >= max_types:
                break
            attempted += 1
            try:
                validate()
                spec = await export_type(int(no), gen=gen, validate=validate, send=send)
                validate()
            except (ActionError, OSError, ValueError, ET.ParseError) as e:
                validate()
                if epoch != state["plan_epoch"] or gen != link._gen:
                    return
                failed(kind)
                log.warning("каналы типа «%s» не прочитаны: %s", kind, e)
                break  # the same folder or refusal for the next type: each try holds the desk for up to export_wait
            if epoch != state["plan_epoch"] or gen != link._gen:
                return
            completed.add(kind)
            type_retries.pop(kind, None)
            if spec and maps.get(kind) != spec:
                maps[kind], changed = spec, True
        fixtures = [{k: v for k, v in f.items() if k != "footprint"} for f in cfg["fixtures"]] if refresh else cfg["fixtures"]
        if not sizes and (force or " list" not in types_tried and can_retry(" list") and any(number(f.get("type")) and "footprint" not in f for f in fixtures if not f.get("missing"))):
            sizes = await read_type_table()
        if sizes:
            new = [{**f, "footprint": sizes[number(f.get("type"))]} if number(f.get("type")) in sizes and not maps.get(f.get("type"), {}).get("unsupported") else f for f in fixtures]
            if new != fixtures:
                fixtures, changed = new, True
        def commit():
            validate()
            if changed:
                save_working_plan({**cfg, "attrs": original_attrs, "dmx_map": maps, "fixtures": fixtures})
                cfg.update(dmx_map=maps, fixtures=fixtures)
                add_strobe_attrs(maps)
            types_tried.update(completed)
            for kind in completed:
                type_retries.pop(kind, None)

        if background:
            async with action_lock:
                commit()
        else:
            commit()
        if changed:
            await broadcast(config_msg())

    def require_patch_context(context):
        if context != (*offer_context(), link._stop_epoch) or not link.ready or link.halted or state["loading"]:
            raise ActionError("контекст патча изменился: соединение, шоу, план или остановка; подготовьте новый план вручную")

    async def send_planned(line, context=None):
        """One write line of a confirmed patch/RDM plan: the guard lets out exactly this line, once."""
        export_extra.add(line)
        try:
            if context is not None:
                require_patch_context(context)
            if highlight["state"] != "idle":
                highlight_stuck("запись патча/RDM; прежнее снятие подсветки запрещено")
            previous = link.admission
            if context is not None:
                def admission():
                    require_patch_context(context)
                    return previous()
                link.admission = admission
            try:
                ok, reply = await link.send(line, gen=context[0] if context is not None else None)
            finally:
                link.admission = previous
        finally:
            export_extra.discard(line)
        return ok and not is_error_reply(reply), " ".join(reply.split())[:400]

    async def rdm_read(uid=None, context=None):
        if context is not None:
            require_patch_context(context)
        ok, reply = await link.send("RdmList" + (f" / UID = {uid}" if uid else ""), gen=context[0] if context is not None else None)
        if context is not None:
            require_patch_context(context)
        if not ok:
            raise ActionError(f"RdmList не выполнен: {' '.join(reply.split())[:200] or 'ошибка пульта'}")
        lines = [ln for ln in reply.splitlines() if ln.strip()][:400]
        devices = parse_rdm_list(reply)
        if not uid:
            state["rdm"] = {"t": time.strftime("%H:%M:%S"), "lines": lines, "devices": devices, "format": "uids" if devices else "unverified"}
            await broadcast({"rdm": state["rdm"]})
        return devices, lines

    def patch_offer(action):
        plan = patch_plan(cfg["fixtures"], action.get("id"), parse_address(action.get("address")),
                          action.get("patch") is True, action.get("physical") is True)
        context = (bridge_epoch, *offer_context(), link._stop_epoch)
        plan["token"] = uuid.uuid5(uuid.NAMESPACE_OID, repr((context, plan["token"]))).hex
        return plan

    async def patch_action(a, action):
        """Раздел «Патч» (spec 21). Every write needs its flag, a fresh plan token and the action lock; nothing is
        retried after a failure or a timeout, and both sides are read back after a write."""
        if a == "patch_plan":
            return {"ok": True, "a": a, "plan": patch_offer(action),
                    "rows": patch_rows(cfg["fixtures"])}
        if safety["allow_rdm" if a != "patch_apply" else "allow_patch"] is not True and (a != "patch_apply" or action.get("patch") is True):
            raise ActionError("заблокировано: " + ("allow_patch" if a == "patch_apply" else "allow_rdm") + " в настройках")
        if a == "patch_apply" and action.get("physical") is True and safety["allow_rdm"] is not True:
            raise ActionError("заблокировано: allow_rdm в настройках")
        if not link.ready:
            raise ActionError(NO_LINK)
        if a == "patch_apply":
            check_show()  # fixture numbers of this plan must not land in another show's patch
        context = (*offer_context(), link._stop_epoch)
        async with action_lock:
            require_patch_context(context)
            if a == "patch_apply":
                check_show()
            if a == "rdm_list":
                devices, lines = await rdm_read()
                return {"ok": True, "a": a, "devices": len(devices), "format": "uids" if devices else "unverified",
                        "note": "Формат ответа не подтверждён; отсутствие UID не доказывает отсутствие устройств. Выключите RDM на пульте, если он больше не нужен"}
            if a == "rdm_identify":
                uid = check_uid(action.get("uid"))
                on = action.get("on")
                if type(on) is not bool:
                    raise ActionError("Identify: on должен быть true/false")
                line = f"RdmSetParameter identify_device {1 if on else 0} / UID = {uid}"
                outcome = "unknown"
                try:
                    ok, reply = await send_planned(line, context)
                    last = link.last or {}
                    outcome = (last.get("status") if last.get("cmd") == line else None) or ("sent" if ok else "error")
                    require_patch_context(context)
                    if not ok:
                        raise ActionError(f"Identify не выполнен: {reply or 'нет ответа'}")
                    return {"ok": True, "a": a, "reply": reply, "status": "sent", "verified": False}
                except ActionError:
                    if context != (*offer_context(), link._stop_epoch):
                        outcome = "unknown"
                    raise
                finally:
                    add_history(a, f"RDM Identify {uid} · {'On' if on else 'Off'} · {outcome} (физическое состояние не подтверждено)")
            plan = patch_offer(action)
            if action.get("token") != plan["token"]:
                raise ActionError("план устарел: данные патча изменились, постройте план заново")
            if plan["conflicts"] and action.get("accept_conflicts") is not True:
                raise ActionError(f"пересечение с приборами {', '.join(map(str, plan['conflicts']))}: подтвердите явно")
            steps, fid = [], plan["id"]
            context_error = None
            for line in plan["lines"]:
                try:
                    ok, reply = await send_planned(line, context)
                except ActionError as e:
                    context_error = str(e)
                    break
                last = link.last or {}
                step_status = last.get("status") if last.get("cmd") == line else ("sent" if ok else "error")
                steps.append({"line": line, "ok": ok, "reply": reply, "status": step_status})
                try:
                    require_patch_context(context)
                except ActionError as e:
                    context_error = str(e)
                    break
                if not ok:
                    break  # no blind retry: the next line would act on an unknown state
            done = [st["line"] for st in steps if st["ok"]]
            check, observed, verified_sides = {}, set(), set()
            def applied():
                nonlocal context
                # The synchronous import advances the plan's own epoch. Keep
                # the admitted transport/show/stop boundaries for later reads.
                context = (context[0], state["plan_epoch"], context[2], cfg.get("show"), context[4])
            try:  # never apply readback from another operation context
                require_patch_context(context)
                if plan["physical"] and steps:
                    # Once attempted, the old address is no longer current evidence.
                    for fixture in cfg["fixtures"]:
                        if fixture["id"] == fid:
                            fixture["rdm"].pop("address", None)
                    save_working_plan({**cfg, "attrs": original_attrs})
                if plan["patch"] and safety["allow_fixture_read"] is True:
                    try:
                        fetched = await fetch_fixtures(validate=lambda: require_patch_context(context), applied=applied)
                        if not fetched.get("ok"):
                            raise ActionError(fetched.get("err") or "патч не перечитан")
                        now = next((f for f in cfg["fixtures"] if f["id"] == fid and not f.get("missing")), {})
                        check["patch"] = now.get("address")
                        if absolute(now.get("address")) is not None:
                            observed.add("patch")
                            if absolute(now["address"]) == parse_address(plan["new"]):
                                verified_sides.add("patch")
                    except (ActionError, OSError, ValueError) as e:
                        check["error"] = str(e)
                    require_patch_context(context)
                if plan["physical"]:
                    devices, lines = await rdm_read(plan["uid"], context)
                    check["rdm"] = lines[-5:]
                    device = next((d for d in devices if d["uid"] == plan["uid"]), {})
                    check["physical"] = device.get("address")
                    if "address" in device:
                        observed.add("physical")
                        if device["address"] == (parse_address(plan["new"]) - 1) % 512 + 1:
                            verified_sides.add("physical")
                        for fixture in cfg["fixtures"]:
                            if fixture["id"] == fid:
                                fixture.setdefault("rdm", {})["address"] = device["address"]
                                fixture["rdm"].pop("stale", None)
                        save_working_plan({**cfg, "attrs": original_attrs})
                require_patch_context(context)
            except (ActionError, OSError, ValueError) as e:
                check["error"] = str(e)
                context_error = str(e) if "контекст" in str(e) else context_error
            requested = {side for side in ("patch", "physical") if plan[side]}
            full_sent = len(done) == len(plan["lines"])
            uncertain = context_error or any(st["status"] == "unknown" for st in steps)
            verified = bool(full_sent and not uncertain and requested == verified_sides)
            result_status = ("verified" if verified else "unknown" if uncertain else
                             "partial" if (done and not full_sent) or verified_sides else
                             "sent" if full_sent and requested == observed else "unknown")
            check["verified"] = sorted(verified_sides) if not context_error else []
            undo = []
            if any(ln.startswith("RdmSetParameter") for ln in done) and plan["old_phys"]:
                undo.append(f"RdmSetParameter dmx_start_address {(plan['old_phys'] - 1) % 512 + 1} / UID = {plan['uid']}")
            if any(ln.startswith("Assign") for ln in done):
                undo.append(f"Assign Fixture {fid} At Dmx {plan['old']}")
            if any(ln.startswith("RdmSetParameter") for ln in done) and not plan["old_phys"]:
                undo.append("прежний физический адрес не был прочитан: вернуть его панель не может, выставьте на приборе вручную")
            if result_status == "unknown":
                undo = []  # never offer a compensating command for an uncertain operation
            add_history(a, f"Патч: прибор {fid} {plan['old']} → {plan['new']} · {result_status} ({', '.join(done) or 'нет подтверждённых отправок'})")
            log.warning("патч: %s; сделано: %s; проверка: %s", plan["lines"], done, check)
        await broadcast(config_msg())
        return {"ok": verified, "a": a, "status": result_status, "sent": full_sent, "verified": verified,
                "steps": steps, "check": check, "undo": undo, "plan": plan,
                **({} if verified else {"err": context_error or "Запись не подтверждена · " + result_status + ". Проверьте readback; автоматического повтора нет"}),
                "note": "Выключите RDM на пульте, если он больше не нужен" if plan["physical"] else None}

    def valid_shows_dir():
        host = ma2.get("host", "127.0.0.1")
        if not mock and host not in ("localhost", "127.0.0.1", "::1"):
            return None
        value = ma2.get("shows_dir")
        path = Path(value) if isinstance(value, str) and value else None
        if path is None or not path.is_absolute() or not path.is_dir() or path.is_symlink():
            return None
        resolved = path.resolve()
        if mock and not resolved.is_relative_to(Path(config_path).parent.resolve()):
            return None
        return resolved

    async def list_shows():
        # ponytail: ListShows text format is unconfirmed; tune ma2.listshows_regex in the hall.
        ok, reply = await link.send("ListShows")
        if not ok:
            raise ActionError(reply.strip() or "ошибка пульта")
        names = []
        for match in re.finditer(ma2["listshows_regex"], reply):
            name = next((v for v in match.groups() if v is not None), match[0]).strip()
            try:
                show_name({"name": name})
            except ActionError:
                continue
            if name not in names:
                names.append(name)
        folder = valid_shows_dir() or (Path(ma2["shows_dir"]) if ma2.get("shows_dir") else None)
        local = sorted(p.name[:-8] for p in folder.glob("*.show.gz")) if folder and folder.is_dir() else []
        plan_names = set()
        for path in (Path(config_path).parent / "shows").glob("*.json"):
            try:
                _, plan = read_plan(path)
                if plan and plan.get("show"):
                    plan_names.add(plan["show"])
            except (OSError, ValueError):
                continue
        if cfg.get("show"):
            plan_names.add(cfg["show"])
        state["shows"] = {
            "plan_names": sorted(plan_names),
            "shows_dir_configured": bool(ma2.get("shows_dir")),
            "can_delete_disk": valid_shows_dir() is not None,
            "names": names,
            "raw_lines": reply.splitlines(),
            "t": time.time(),
            "local_names": local,
        }
        return state["shows"]

    async def load_show(action, before=None, sent=None, verify=None, expected_gen=None):
        name = show_name(action)
        if len(name) > 100:
            raise ActionError("имя шоу: от 1 до 100 символов")
        if safety.get("protect_desk") is True:
            raise ActionError("заблокировано режимом «Не трогать grandMA2» (protect_desk)", code="protect_desk")
        if safety["allow_show_load"] is not True:
            raise ActionError("загрузка заблокирована: allow_show_load")
        if action.get("confirm_name") != name or action.get("ack_unsaved") is not True:
            raise ActionError("подтвердите имя шоу и потерю несохранённых изменений")
        async with action_lock:
            if state["loading"]:
                raise ActionError("идёт загрузка шоу", code="show_loading")
            if link.halted or not link.ready:
                raise ActionError(HALTED if link.halted else NO_LINK)
            if before:
                await before()
            if name not in (await list_shows())["names"]:
                raise ActionError("имя не найдено в свежем ListShows; загрузка отменена")
            # Finish the old highlight in its original plan context, before invalidating it.
            try:
                await release_highlight("show_load")
            except ActionError as e:
                state["show_load"].update(state="failed", name=name, reason=str(e))
                await broadcast(status_msg())
                raise
            state["plan_epoch"] += 1
            scene_levels.clear()
            invalidate_scene_offers()
            await release_flashes()
            state["master"] = None
            state["show_dirty"] = False
            state["read_freshness"] = dict.fromkeys(("fixtures", "ma2", "scenes"), False)
            state["loading"] = name
            invalidate_evidence()
            state["show_load"] = {"state": "loading", "name": name, "reason": ""}
            throttle.clear()
            for session in sessions.values():
                session["selection"], session["base"] = [], None
            await broadcast(status_msg())
            try:
                cmd = ma2["loadshow_cmd"].format(name=name)
                # The template must retain the name checked in this action's fresh ListShows.
                target = re.match(r'LoadShow "([^"\r\n]+)"(?: |$)', cmd)
                if not target or target[1] != name:
                    raise ActionError("ma2.loadshow_cmd: имя не совпадает с проверенным шоу")
                if why := guard(cmd):
                    raise ActionError(why)
                previous, gen0 = state["show"]["name"], link._gen
                if verify:
                    verify()
                ok, reply = await link.send(cmd, gen=expected_gen)
                if sent:
                    sent(not (not ok and (is_error_reply(reply) or (link.last and link.last['status'] == 'not_sent'))))
                if not ok and (is_error_reply(reply) or (link.last and link.last["cmd"] == cmd and link.last["status"] == "not_sent")):
                    raise ActionError(reply.strip() or "ошибка пульта")
            except (ActionError, ValueError, KeyError, IndexError, TypeError, OSError) as e:
                state["loading"] = None
                state["show_load"].update(state="failed", reason=str(e))
                await broadcast(status_msg())
                raise ActionError(str(e)) from e
        # No action_lock while awaiting relogin: halt/resume/link controls remain available.
        deadline = time.monotonic() + float(ma2["load_timeout"])
        login_failed = False
        try:
            while time.monotonic() < deadline:
                if link.state == "login_failed":  # may be transient while MA2 loads: keep waiting, report it at the end
                    login_failed = True
                if link.ready and not link.halted:
                    try:
                        await asyncio.wait_for(identify_show(), max(0, deadline - time.monotonic()))
                    except TimeoutError:
                        link.close()  # a cancelled read must not leave a late reply for the next action
                        break
                    current = state["show"]["name"]
                    # MA2 may still report the old show for a while; reloading the same show is accepted only after a relogin
                    if current == name and (name != previous or link._gen != gen0):
                        async with action_lock:
                            await open_show_plan(name)
                            if safety["allow_fixture_read"]:
                                try:
                                    await fetch_fixtures()
                                except (ActionError, OSError, ValueError) as e:
                                    state["show_load"]["reason"] = f"шоу загружено; приборы не получены: {e}"
                        await broadcast(config_msg())
                        await broadcast(shown_msg())
                        state["show_load"]["state"] = "done"
                        return {"ok": True, "a": "show_load"}
                    if current and current not in (name, previous):
                        raise ActionError(f"MA2 сообщает другое имя шоу: {current}")
                # ListVar every SHOW_POLL_S; while logged out look often, so a short login_failed is not missed
                await asyncio.sleep(min(SHOW_POLL_S if link.ready else .1, max(0, deadline - time.monotonic())))
            state["show_load"].update(state="unknown", reason="вход после загрузки не удался: проверьте пользователя panel в новом шоу"
                                      if login_failed else "таймаут подтверждения имени шоу через ListVar"
                                      + (" (то же имя без переподключения подтвердить нельзя)" if name == previous else ""))
            raise ActionError(state["show_load"]["reason"])
        except (ActionError, OSError, ValueError) as e:
            if state["show_load"]["state"] == "loading":
                state["show_load"].update(state="failed", reason=str(e))
            raise
        finally:
            state["loading"] = None
            await broadcast(status_msg())

    async def new_show(action):
        name = show_name(action)
        if len(name) > 100:
            raise ActionError("имя шоу: от 1 до 100 символов")
        if safety.get("protect_desk") is True:
            raise ActionError("заблокировано режимом «Не трогать grandMA2» (protect_desk)", code="protect_desk")
        if safety["allow_show_load"] is not True:
            raise ActionError("создание шоу заблокировано: allow_show_load", code="safety_denied")
        if action.get("confirm_name") != name or action.get("ack_unsaved") is not True:
            raise ActionError("подтвердите имя шоу и потерю несохранённых изменений")
        async with action_lock:
            if state["loading"]:
                raise ActionError("идёт загрузка шоу", code="show_loading")
            if link.halted or not link.ready:
                raise ActionError(HALTED if link.halted else NO_LINK)
            # Finish the old highlight in its original plan context, before invalidating it.
            try:
                await release_highlight("show_new")
            except ActionError as e:
                state["show_load"].update(state="failed", name=name, reason=str(e))
                await broadcast(status_msg())
                raise
            state["plan_epoch"] += 1
            scene_levels.clear()
            invalidate_scene_offers()
            await release_flashes()
            state["master"] = None
            state["show_dirty"] = False
            state["read_freshness"] = dict.fromkeys(("fixtures", "ma2", "scenes"), False)
            state["loading"] = name
            invalidate_evidence()
            state["show_load"] = {"state": "loading", "name": name, "reason": ""}
            throttle.clear()
            for session in sessions.values():
                session["selection"], session["base"] = [], None
            await broadcast(status_msg())
            try:
                cmd = ma2.get("newshow_cmd", 'NewShow "{name}" /noconfirm /nosave').format(name=name)
                # The template must retain the name checked in this action's fresh ListShows.
                target = re.match(r'NewShow "([^"\r\n]+)"(?: |$)', cmd)
                if not target or target[1] != name:
                    raise ActionError("ma2.newshow_cmd: имя не совпадает с проверенным шоу")
                if why := guard(cmd):
                    raise ActionError(why)
                previous, gen0 = state["show"]["name"], link._gen
                ok, reply = await link.send(cmd)
                if not ok and (is_error_reply(reply) or (link.last and link.last["cmd"] == cmd and link.last["status"] == "not_sent")):
                    raise ActionError(reply.strip() or "ошибка пульта")
            except (ActionError, ValueError, KeyError, IndexError, TypeError, OSError) as e:
                state["loading"] = None
                state["show_load"].update(state="failed", reason=str(e))
                await broadcast(status_msg())
                raise ActionError(str(e)) from e
        # No action_lock while awaiting relogin: halt/resume/link controls remain available.
        deadline = time.monotonic() + float(ma2["load_timeout"])
        login_failed = False
        try:
            while time.monotonic() < deadline:
                if link.state == "login_failed":  # may be transient while MA2 loads: keep waiting, report it at the end
                    login_failed = True
                if link.ready and not link.halted:
                    try:
                        await asyncio.wait_for(identify_show(), max(0, deadline - time.monotonic()))
                    except TimeoutError:
                        link.close()  # a cancelled read must not leave a late reply for the next action
                        break
                    current = state["show"]["name"]
                    # MA2 may still report the old show for a while; reloading the same show is accepted only after a relogin
                    if current == name and (name != previous or link._gen != gen0):
                        async with action_lock:
                            await open_show_plan(name)
                            if safety["allow_fixture_read"]:
                                try:
                                    await fetch_fixtures()
                                except (ActionError, OSError, ValueError) as e:
                                    state["show_load"]["reason"] = f"шоу загружено; приборы не получены: {e}"
                        await broadcast(config_msg())
                        await broadcast(shown_msg())
                        state["show_load"]["state"] = "done"
                        return {"ok": True, "a": "show_new", "name": name}
                    if current and current not in (name, previous):
                        raise ActionError(f"MA2 сообщает другое имя шоу: {current}")
                # ListVar every SHOW_POLL_S; while logged out look often, so a short login_failed is not missed
                await asyncio.sleep(min(SHOW_POLL_S if link.ready else .1, max(0, deadline - time.monotonic())))
            state["show_load"].update(state="unknown", reason="вход после загрузки не удался: проверьте пользователя panel в новом шоу"
                                      if login_failed else "таймаут подтверждения имени шоу через ListVar"
                                      + (" (то же имя без переподключения подтвердить нельзя)" if name == previous else ""))
            raise ActionError(state["show_load"]["reason"])
        except (ActionError, OSError, ValueError) as e:
            if state["show_load"]["state"] == "loading":
                state["show_load"].update(state="failed", reason=str(e))
            raise
        finally:
            state["loading"] = None
            await broadcast(status_msg())

    async def handle(ws, text):
        try:
            action = json.loads(text)
        except ValueError:
            return {"ok": False, "err": "не JSON"}
        if not isinstance(action, dict) or not isinstance(action.get("a"), str):
            return {"ok": False, "err": "нужен объект с полем a"}
        if action["a"] != "blackout":
            return await handle_action(ws, action)
        received = (operation.get() or {}).get("received_blackout")
        if received is not None and received != (state["blackout_epoch"], blackout.state["phase"], False):
            return refusal("blackout", reason("action_blocked", "состояние затемнения изменилось после нажатия"))
        if state.get("blackout_in_flight"):
            return refusal("blackout", reason("action_blocked", "уже выполняется операция затемнения"))
        if "target" in action:
            try:
                blackout.check_target(action["target"])
            except ActionError as exc:
                return refusal("blackout", reason("action_blocked", str(exc)))
        state["blackout_in_flight"] = True
        try:
            return await handle_action(ws, action)
        finally:
            state["blackout_in_flight"] = False

    async def handle_action(ws, action):
        nonlocal original_attrs
        error_fields = {}
        skipped_off = {}
        a = action["a"]
        if isinstance(a, str) and a in {"scene_create", "store_scene", "scene_delete", "scene_kind_set", "scene_reorder", "chaser_create", "chaser_update", "chaser_generate", "chaser_draft_commit", "show_load", "show_new", "scenes_import"}:
            confirmed_scene_execs.clear()
            scene_cache_revision[0] += 1
        s = sessions[ws]
        needs_epoch = "blackout_epoch" in action or state["blackout_epoch"] > 0 and a != "blackout"
        if a in LIGHT_ACTIONS and needs_epoch and (type(action.get("blackout_epoch")) is not int or action["blackout_epoch"] != state["blackout_epoch"]):
            return {**failure("действие устарело после затемнения или восстановления связи; начните новое управление", "action_blocked"), "a": a}
        if (a in PLAN_WRITES or a == "clear") and state.get("auto_plan_epoch") and a not in LIGHT_ACTIONS:
            epoch = action.get("blackout_epoch")
            if type(epoch) is not int or epoch < state["auto_plan_epoch"]:
                return refusal(a, reason("plan_context_changed", "План изменился; начните новое действие."))
        intent_ticket = action_ticket(ws)
        if s.get("simple") and a not in ("scene_fader", "scene_go", "scene_off", "scene_flash_start", "scene_flash_stop", "scene_flash_ping", "blackout"):
            return {**failure("в простом режиме недоступно", "permission_denied"), "a": a}
        if a == "plan_editing":
            active = action.get("active")
            if type(active) is not bool:
                return {"ok": False, "a": a, "err": "plan_editing: требуется active"}
            if active and action.get("config_revision") != revision_token():
                return refusal(a, reason("plan_revision", "План изменился; откройте редактор заново."))
            s["plan_editing"] = active
            return {"ok": True, "a": a}
        if a == "scene_slot_cancel":
            request = action.get("request")
            if (job := s.get("scene_search")) and job["request"] == request:
                job["cancelled"] = True
            if (offer := s.get("scene_offer")) and offer["request"] == request:
                s.pop("scene_offer", None)
            await ws.send_json({"scene_slot": {"request": request, "state": "cancelled"}})
            return {"ok": True, "a": a}
        if a == "halt":  # before everything else, no locks: it must work even when the console hangs
            link.halted = True
            invalidate_scene_offers()
            throttle.clear()
            await release_flashes()
            for session in sessions.values():
                session["base"] = None
            log.warning("ПЕРЕДАЧА ОСТАНОВЛЕНА (%s)", ws.client.host if ws.client else "?")
            if highlight["state"] != "idle":
                highlight_stuck(HALTED)
            await broadcast(status_msg())
            return {"ok": True, "a": a}
        if a == "resume":
            link.halted = False
            log.warning("передача возобновлена (%s)", ws.client.host if ws.client else "?")
            await broadcast(status_msg())
            return {"ok": True, "a": a}
        if live_luma and a == "scene_create" and action.get("replace") is True:
            return refusal(a, reason("scene_overwrite_disabled", "перезапись Cue отключена в LUMA"))
        if a in ("link_drop", "link_connect"):  # only this bridge's own Telnet session: the console is not touched
            throttle.clear()
            link.disconnect() if a == "link_drop" else link.connect()
            log.warning("связь с MA2 %s вручную (%s)", "разорвана" if a == "link_drop" else "включена",
                        ws.client.host if ws.client else "?")
            await broadcast(status_msg())
            return {"ok": True, "a": a}
        if a == "show_status":
            return {"ok": True, "a": a, "show": state["show"], "show_load": state["show_load"],
                    "plan_selection": plan_selection_status()}
        if why := show_file_block():
            return refusal(a, why)
        if a == "blackout_clear":
            if action.get("confirm") is not True:
                return {"ok": False, "a": a, "err": "требуется подтверждение проверки Grand Master на пульте (confirm: true)"}
            async with action_lock:
                if blackout.state.get("phase") != "unknown":
                    return refusal(a, reason("action_blocked", "сброс затемнения доступен только при неизвестном состоянии Blackout"))
                try:
                    blackout.clear()
                except (ActionError, OSError) as e:
                    return {"ok": False, "a": a, "err": str(e)}
            log.warning("состояние Blackout сброшено оператором после проверки пульта (%s)", ws.client.host if ws.client else "?")
            await broadcast(status_msg())
            return {"ok": True, "a": a}
        if a == "mock_drop" and mock:
            app.state.mock.drop()
            return {"ok": True, "a": a}
        if a in ("edit_begin", "edit_end", "highlight", "highlight_off", "highlight_ping"):
            if why := recovery_block(a):
                return refusal(a, why)
            try:
                return await highlight_action(ws, action)
            except (ActionError, OSError, ValueError) as e:
                return {"ok": False, "a": a, "err": str(e)}
        if a in ("rdm_prepare", "rdm_start", "rdm_stop", "rdm_check"):
            # RDM stop/check bypass the halted check; the coordinator owns its link checks.
            if why := recovery_block(a):
                return refusal(a, why)
            try:
                if a == "rdm_prepare":
                    return {"ok": True, "a": a, "offer": await rdm.prepare()}
                if a == "rdm_start":
                    return {**{"ok": True, "a": a}, "search": await rdm.start(action.get("token"))}
                if a == "rdm_stop":
                    return {**{"ok": True, "a": a}, "search": await rdm.stop()}
                return {**{"ok": True, "a": a}, "search": await rdm.check()}
            except ActionError as e:
                return {"ok": False, "a": a, "err": str(e), **({"search": rdm.snapshot()} if a != "rdm_prepare" else {})}
        if a not in SIMPLE | FULL | {"desk_pages_save", "custom_colors_save", "scene_page_set"}:
            return {"ok": False, "a": a, "err": "неизвестное действие"}
        if why := standard_block(a):
            return refusal(a, why)
        if a in {"group_master_set", "group_masters_reset"}:
            if lab_group_masters is None:
                return {"ok": False, "a": a, "err": "Group masters are available only in Art-Net/sACN", "code": "unsupported"}
            if a == "group_masters_reset":
                lab_group_masters.clear()
            else:
                group_id = action.get("id")
                if not any(group["id"] == group_id for group in cfg.get("groups", [])):
                    return {"ok": False, "a": a, "err": "Unknown group"}
                try:
                    lab_group_masters[group_id] = normalize_group_master_value(action.get("v"))
                except ValueError as exc:
                    return {"ok": False, "a": a, "err": str(exc)}
            await broadcast(shown_msg())
            return {"ok": True, "a": a}
        cancelled_ops = []
        blackout_denial = None
        try:
            if a == "scene_slot_find":
                request = action.get("request")
                if not isinstance(request, str) or not 1 <= len(request) <= 100:
                    raise ActionError("поиск: нужен идентификатор запроса")
                page = page_number(action, "page") if "page" in action and action["page"] is not None else None
                if why := link_block():
                    return refusal(a, why)
                if job := s.get("scene_search"):
                    job["cancelled"] = True
                s.pop("scene_offer", None)
                job = {"request": request, "checked": 0, "cancelled": False, "page": page}
                s["scene_search"] = job
                task = asyncio.create_task(find_scene_slot(ws, job))
                bg.add(task); task.add_done_callback(bg.discard)
                return {"ok": True, "a": a}
            if a == "undo":  # «История»: put back what one change replaced
                async with action_lock:
                    entry = next((e for e in history if e["n"] == action.get("n")), None)
                    if not entry or not entry["undo"] or entry["done"]:
                        raise ActionError("это изменение не откатывается" if entry else "изменения нет в истории")
                    if denied := history_reason(entry):
                        raise ActionError(denied)
                    entry["undo_state"], entry["undo_steps"] = "in_progress", []
                    spawn_broadcast(history_msg())
                undo_error = "операция прервана; результат неизвестен"
                try:
                    if entry["kind"] == "light":
                        changed, inverse_times = {}, {}
                        err = await undo_light(entry["before"], s, entry["context"], changed, entry["undo_steps"], inverse_times, entry["basis_times"])
                        if changed:
                            add_history("undo", "Откат: " + entry["what"], "light", changed, changed, context=entry["context"], basis_times=inverse_times)
                        if err:
                            undo_error = err
                            raise ActionError(err)
                    else:
                        async with action_lock:
                            if denied := history_reason(entry, owner=True):
                                raise ActionError(denied)
                            if state["loading"]:
                                raise ActionError("идёт загрузка шоу", code="show_loading")
                            restore = dict(entry["before"])
                            if "scenes" in restore:
                                current = {sc["identity"] for sc in cfg["scenes"]}
                                restore["scenes"] = [
                                    sc if sc["identity"] in current else {**sc, **new_scene(sc["exec"], sc.get("label", ""))}
                                    for sc in restore["scenes"]
                                ]
                            new = {k: v for k, v in {**cfg, **restore}.items() if v is not MISSING}
                            save_working_plan({**new, "attrs": original_attrs})
                            for k, v in restore.items():
                                cfg.pop(k, None) if v is MISSING else cfg.__setitem__(k, v)
                        await broadcast(config_msg())
                    undo_error = None
                finally:
                    entry["done"] = True
                    statuses = {step["status"] for step in entry["undo_steps"]}
                    entry["undo_state"] = ("completed" if not undo_error else "unknown" if "unknown" in statuses
                                           or undo_error == "операция прервана; результат неизвестен" else
                                           "partial" if "sent" in statuses else "failed")
                    if undo_error:
                        entry["undo_error"] = undo_error
                    spawn_broadcast(history_msg())
                return {"ok": True, "a": a}
            if a == "shows_list":
                async with action_lock:
                    if state["loading"]:
                        raise ActionError("идёт загрузка шоу", code="show_loading")
                    result = await list_shows()
                return {"ok": True, "a": a, **result}
            if a == "show_load":
                return await load_show(action)
            if a == "show_new":
                return await new_show(action)
            if a == "show_save":
                if safety.get("protect_desk") is True:
                    raise ActionError("заблокировано режимом «Не трогать grandMA2» (protect_desk)", code="protect_desk")
                if safety["allow_show_save"] is not True:
                    raise ActionError("сохранение заблокировано: allow_show_save", code="safety_denied")
                raw_target = action.get("name")
                target_name = show_name({"name": raw_target}) if isinstance(raw_target, str) and raw_target.strip() else None
                saved_as = False
                async with action_lock:
                    if state["loading"]:
                        raise ActionError("идёт загрузка шоу", code="show_loading")
                    listed, listvar = await link.send("ListVar")
                    if listed:
                        update_show(show_from(listvar))
                    current_desk = state["show"].get("name")
                    save_timeout = max(link.timeout, 8.0) if link.timeout >= 1.0 else link.timeout
                    if target_name and target_name != current_desk:
                        cmd = f'SaveShow "{target_name}"'
                        if why := guard(cmd):
                            raise ActionError(why)
                        ok, reply = await link.send(cmd, timeout=save_timeout)
                        if ok:
                            if cfg.get("show"):
                                old_p = plan_path(cfg["show"], write=True)
                                old_p.parent.mkdir(exist_ok=True)
                                save_config(str(old_p), active_plan_data())
                            copied = {**active_plan_data(), "show": target_name}
                            new_p = plan_path(target_name, write=True)
                            new_p.parent.mkdir(exist_ok=True)
                            save_config(str(new_p), copied)
                            save_working_plan(copied)
                            cfg["show"] = target_name
                            listed2, lv2 = await link.send("ListVar")
                            confirmed = show_from(lv2) if listed2 else {}
                            if confirmed.get("name"):
                                update_show(confirmed)
                            else:
                                state["show"] = {"name": target_name, "source": "ma2"}
                            state["show_dirty"] = False
                            saved_as = True
                    else:
                        ok, reply = await link.send("SaveShow", timeout=save_timeout)
                        if ok:
                            if cfg.get("show"):
                                cur_p = plan_path(cfg["show"], write=True)
                                cur_p.parent.mkdir(exist_ok=True)
                                save_config(str(cur_p), active_plan_data())
                                save_working_plan(active_plan_data())
                            state["show_dirty"] = False
                if saved_as:
                    await broadcast(config_msg())
                    await broadcast(scenes_msg())
                await broadcast(status_msg())
                return {"ok": ok, "a": a, "reply": reply, "name": state["show"]["name"], "saved_as": saved_as, **({} if ok else {"err": reply})}
            if a == "show_delete":
                name = show_name(action)
                delete_disk = action.get("delete_disk_file") is True
                plan_deleted = False
                disk_deleted = False
                async with action_lock:
                    if state["loading"]:
                        raise ActionError("идёт загрузка шоу", code="show_loading")
                    if delete_disk and link.ready:
                        listed, lv = await link.send("ListVar")
                        if not listed:
                            raise ActionError("не удалось проверить текущее шоу на пульте; удаление файла отменено")
                        update_show(show_from(lv))
                    active_names = {s.casefold() for s in (state["show"].get("name"), cfg.get("show")) if isinstance(s, str) and s}
                    if name.casefold() in active_names:
                        raise ActionError("нельзя удалить план текущего открытого шоу")
                    if delete_disk:
                        if safety.get("protect_desk") is True:
                            raise ActionError("заблокировано режимом «Не трогать grandMA2» (protect_desk)", code="protect_desk")
                        if safety["allow_show_save"] is not True and safety["allow_show_load"] is not True:
                            raise ActionError("удаление файла шоу на диске требует allow_show_save или allow_show_load", code="safety_denied")
                        shows_root = valid_shows_dir()
                        if shows_root is None:
                            raise ActionError("удаление файла .show.gz доступно только на локальном ПК с заданным ma2.shows_dir")
                        if name in (".", "..") or any(x in name for x in "/\\:\x00"):
                            raise ActionError("небезопасное имя шоу MA2")
                        disk_path = shows_root / (name + ".show.gz")
                        try:
                            show_files.regular(disk_path)
                            disk_path.unlink()
                            disk_deleted = True
                        except FileNotFoundError:
                            disk_deleted = False
                        except ValueError as exc:
                            raise ActionError(str(exc)) from exc
                    shows_plans_dir = Path(config_path).parent / "shows"
                    for candidate in set(_plan_paths(shows_plans_dir, name)):
                        if not candidate.exists():
                            continue
                        try:
                            _, plan_data = read_plan(candidate)
                        except (OSError, ValueError):
                            continue
                        if plan_data and plan_data.get("show") == name:
                            candidate.unlink(missing_ok=True)
                            plan_deleted = True
                await broadcast(status_msg())
                return {"ok": True, "a": a, "name": name, "plan_deleted": plan_deleted, "disk_deleted": disk_deleted}
            if a == "show_identify":
                await identify_show()
                return {"ok": True, "a": a}
            if a == "import_confirm_merge":
                async with action_lock:
                    result = confirm_import(action)
                await broadcast(status_msg())
                await broadcast(config_msg())
                return {**result, "a": a}
            if a in ("show_bind", "show_open_plan"):
                name = show_name(action)
                async with action_lock:
                    if state["loading"]:
                        raise ActionError("идёт загрузка шоу", code="show_loading")
                    if a == "show_bind":
                        if cfg.get("show") and cfg["show"] != name and action.get("confirm") is not True:
                            raise ActionError("подтвердите смену привязки плана (confirm: true)", code="action_blocked")
                        save_working_plan({**cfg, "attrs": original_attrs, "show": name})
                        cfg["show"] = name
                    else:
                        await open_show_plan(name, create_only=action.get("create_only") is True)
                await broadcast(config_msg())
                if a == "show_open_plan":
                    await broadcast(shown_msg())
                await broadcast(status_msg())
                return {"ok": True, "a": a}
            if a in PLAN_WRITES | {"desk_pages_save", "custom_colors_save", "scene_page_set"} and (why := show_block()):
                return refusal(a, why)
            if a == "scene_fade":
                fade_suffix(action, cfg)
                async with action_lock:
                    changes = {"scene_fade": action.get("fade", 0)}
                    save_working_plan({**cfg, "attrs": original_attrs, **changes})
                    cfg.update(changes)
                await broadcast(config_msg())
                return {"ok": True, "a": a}
            if a in SCENE_PLAYBACK:
                # Reject stale intent before it can flush unrelated, pending light values.
                check_scene_intent(action)
            if a in ("scene_flash_start", "scene_flash_ping", "scene_flash_stop"):
                flash_scene(action)
            if a in SLIDERS:
                check_move(action) if a == "move" else build(action, {**cfg, "master": effective_master(settings, cfg)})  # reject bad values now, not on the tick
                if a in ("master", "scene_fader"):
                    ids = []
                    if a == "scene_fader":
                        check_scene(find(cfg["scenes"], action.get("id"))["exec"])
                elif a == "move":
                    if s["base"] is None:
                        raise ActionError("нет move_start")
                    ids = list(s["base"])
                elif a == "focus_follow":
                    x, y = action.get("x"), action.get("y")
                    if any(isinstance(v, bool) or not isinstance(v, (int, float)) or not 0 <= v <= 1 for v in (x, y)):
                        raise ActionError("focus_follow: координаты x, y должны быть 0…1")
                    if type(action.get("include_beam", True)) is not bool:
                        raise ActionError("include_beam: true или false")
                    req_ids = action.get("ids")
                    if req_ids is not None:
                        known = {f["id"] for f in cfg["fixtures"]}
                        if not isinstance(req_ids, list) or not req_ids or any(type(i) is not int or i not in known for i in req_ids):
                            raise ActionError("неизвестные приборы")
                        ids = movers(list(dict.fromkeys(req_ids)), cfg)
                    else:
                        ids = movers(selected(s), cfg)
                    if not ids:
                        raise ActionError("нет подвижных голов для ведения цели")
                    check_ids(ids)
                    markers = cfg.get("focus_markers", [])
                    ready_ids = [fid for fid in ids if has_non_collinear(calibration_points_for_fixture(markers, fid))]
                    if not ready_ids:
                        raise ActionError("для ведения цели откалибруйте голову минимум на 3 неколлинеарные точки")
                    ids = ready_ids
                elif a in ("zoom", "focus", "jog"):
                    ids = heads(s, selected(s))
                else:
                    ids = selected(s)  # the tab's selection at this moment: a later group change cannot redirect this value
                key = f"{id(ws)}:{a}" + (f":{action['id']}" if a == "scene_fader" else "")
                if a in ("dim", "color"):
                    throttle.stop(key + ":fade")  # a new value of this tab ends its running fade
                    if action.get("fade") and (starts := fade_starts(a, ids)):
                        if op := operation.get():
                            op.update(retain=True, deferred=True, stage="fade")
                        throttle.fades[key + ":fade"] = asyncio.create_task(play_fade(key + ":fade", ws, a, action, starts, intent_ticket))
                        return None
                merged = False
                prev = throttle.pending(key) if a == "jog" else None
                total = {k: prev["action"][k] + action[k] for k in ("pan", "tilt")} if prev else {}
                if prev and prev["ids"] == ids and prev["action"].get("mirror") == action.get("mirror") and all(abs(v) <= 45 for v in total.values()):
                    # Joystick steps are relative: those waiting for the tick add up, none is dropped.
                    action = {**action, **total}
                    merged = True
                elif prev:
                    await throttle.flush(key)  # selection or mirror changed, or the sum is too big: the waiting steps go out first
                old = throttle.pending(key)
                if old and (old_op := old.get("operation")):
                    if merged and operation.get():
                        operation.get().setdefault("coalesced", []).append(old_op)
                    else:
                        await finish_operation(old_op, {"ok": False, "err": "заменено более новым значением до отправки"})
                if op := operation.get():
                    op.update(retain=True, stage="queued")
                if not ticket_valid(intent_ticket):
                    raise ActionError("действие отменено затемнением или сменой контекста")
                throttle.put(key, {"ws": ws, "a": a, "action": action, "ids": ids, "operation": operation.get(), "ticket": intent_ticket})
                return None
            if a == "blackout":
                if why := blackout_block():
                    return refusal(a, why)
                if state["loading"]:
                    raise ActionError("идёт загрузка шоу", code="show_loading")
                if state.get("recovering"):
                    return {"ok": False, "a": a, "err": "восстанавливается контекст MA2; действие отменено"}
                if why := link_block():
                    return refusal(a, why)
                # No await before the barrier: cancel queued values instead of flushing them.
                state["blackout_epoch"] += 1
                intent_ticket = action_ticket(ws)
                cancelled_ops = [op for op in active_operations.values() if op.get("retain") and op["a"] in SLIDERS]
                throttle.clear()
                invalidate_evidence()
                if highlight["state"] != "idle":
                    highlight_stuck("затемнение отменило прежнее восстановление подсветки")
                spawn_broadcast(status_msg())
            elif a in ("scene_go", "scene_off"):
                for k in list(throttle.fades):
                    throttle.stop(k)
            # Waiting slider values land before anything sent after them: a new gesture, a scene, a preset, a selection.
            await throttle.flush_all()
            if state["loading"]:
                raise ActionError("идёт загрузка шоу", code="show_loading")
            if a in ("ma2_read", "ma2_import", "ma2_group_go", "ma2_preset_go", "group_store_ma2"):
                return await ma2_action(a, action, s, ticket=intent_ticket if a in ("ma2_group_go", "ma2_preset_go", "group_store_ma2") else None)
            if a in ("select_group", "select_fixtures"):
                ids = targets(action, cfg)
                missing = [i for i in ids if next(f for f in cfg["fixtures"] if f["id"] == i).get("missing")]
                if missing:
                    raise ActionError(f"прибора {missing[0]} нет в шоу")
                check_ids(ids)
                s["selection"], s["base"] = ids, None  # bridge-side only: nothing is sent to MA2 until a value is set
                return {"ok": True, "a": a}
            if a == "clear":
                s["selection"], s["base"] = [], None
                return {"ok": True, "a": a}
            if a == "programmer_clear":
                hl_changed = False
                async with action_lock:
                    if state["loading"]:
                        raise ActionError("идёт загрузка шоу", code="show_loading")
                    if not link.ready:
                        raise ActionError(f"{NO_LINK}: проверьте вход на странице диагностики", code=link.connection_phase)
                    if highlight["state"] != "idle":
                        highlight_stuck("сброс ручного управления (ClearAll); прежнее снятие подсветки запрещено")
                        hl_changed = True
                    ok, reply = await link.send("ClearAll", gen=link._gen)
                    if not ok:
                        raise ActionError(reply.strip() or "ошибка пульта")
                    local_running_scenes().clear()
                    mark_light_change()
                    state["shown"].clear()
                    state["sent"].clear()
                    state["panel_pos_cache"].clear()
                    state["follow_last_sent"].clear()
                    sent_evidence.invalidate()
                    state["values_revision"] += 1
                    s["selection"], s["base"] = [], None
                    poll_wake.set()
                await broadcast(scenes_msg())
                await broadcast(shown_msg())
                if hl_changed:
                    await broadcast(status_msg())
                return {"ok": True, "a": a}
            if a == "move_start":
                async with action_lock:  # waits for a move the throttle is sending right now
                    ids = heads(s, selected(s))
                    s["base"] = None
                    for fid in ids:
                        if any(k not in known_shown().get(fid, {}) for k in ("pan", "tilt")):
                            raise ActionError(f"позиция головы {fid} неизвестна: пульт не сообщает текущее положение. Используйте шаги ←→↑↓ или «Задать позицию»")
                    s["base"] = {fid: {k: v for k, v in known_shown().get(fid, {}).items() if k in ("pan", "tilt")}
                                 for fid in ids}
                    s["base_expires"] = min(sent_evidence.records[f"sent:{fid}:{attr}"][1] + 6 for fid in ids for attr in ("pan", "tilt"))
                return {"ok": True, "a": a}
            if a in ("scene_page_set", "desk_pages_save", "custom_colors_save", "preset_save", "preset_delete", "group_save", "group_delete", "beam_home", "beam_invert", "dmx_map", "rdm_link"):
                async with action_lock:  # same wait: presets and beam_home read the heads' final pan/tilt
                    changes = config_edit(a, action, s)
                    save_working_plan({**cfg, "attrs": original_attrs, **changes})
                    cfg.update(changes)
                    if a == "group_delete" and "id" in action and lab_group_masters is not None:
                        lab_group_masters.pop(str(action["id"]), None)
                await broadcast(config_msg())
                return {"ok": True, "a": a, **({"custom_colors": changes["custom_colors"]} if a == "custom_colors_save" else {})}
            if a == "focus_marker_predict":
                x, y = action.get("x"), action.get("y")
                if any(isinstance(v, bool) or not isinstance(v, (int, float)) or not 0 <= v <= 1 for v in (x, y)):
                    raise ActionError("координаты x, y должны быть числами 0…1")
                fid = action.get("fixture_id")
                if type(fid) is not int:
                    raise ActionError("нужен целочисленный fixture_id")
                fixture = find(cfg["fixtures"], fid)
                if not can_move(fixture, cfg):
                    raise ActionError("прибор не является подвижной головой")
                include_beam = action.get("include_beam", True)
                if type(include_beam) is not bool:
                    raise ActionError("include_beam: true или false")
                exclude_id = action.get("exclude_marker_id")
                if exclude_id is not None and not isinstance(exclude_id, str):
                    raise ActionError("exclude_marker_id должен быть строкой")
                pts = calibration_points_for_fixture(cfg.get("focus_markers", []), fid, exclude_marker_id=exclude_id)
                pred = interpolate_head(pts, float(x), float(y), include_beam=include_beam)
                if pred is None:
                    raise ActionError("нужно минимум 3 неколлинеарные откалиброванные точки для расчёта позиции")
                return {"ok": True, "a": a, "fixture_id": fid, "prediction": pred}
            if a in ("focus_marker_save", "focus_marker_delete"):
                async with action_lock:
                    if state["loading"]:
                        raise ActionError("идёт загрузка шоу", code="show_loading")
                    markers = list(cfg.get("focus_markers", []))
                    if a == "focus_marker_save":
                        old = find(markers, action["id"]) if action.get("id") is not None else None
                        fields = validate_marker_payload(action, existing=old)
                        entry = {"id": old["id"] if old is not None else new_id(markers, "fm"), **fields}
                        updated = [entry if m is old else m for m in markers] + ([] if old is not None else [entry])
                    else:
                        target_m = find(markers, action.get("id"))
                        entry = None
                        updated = [m for m in markers if m is not target_m]
                    save_working_plan({**cfg, "attrs": original_attrs, "focus_markers": updated})
                    cfg["focus_markers"] = updated
                await broadcast(config_msg())
                return {"ok": True, "a": a, **({"marker": entry} if entry is not None else {})}
            if a == "focus_marker_calibrate":
                async with action_lock:
                    if state["loading"]:
                        raise ActionError("идёт загрузка шоу", code="show_loading")
                    markers = list(cfg.get("focus_markers", []))
                    marker = find(markers, action.get("marker_id"))
                    fid = action.get("fixture_id")
                    if type(fid) is not int:
                        raise ActionError("нужен целочисленный fixture_id")
                    cal_mode = action.get("mode")
                    if cal_mode not in ("capture", "manual", "clear"):
                        raise ActionError("mode: нужен capture, manual или clear")
                    include_beam = action.get("include_beam", True)
                    if type(include_beam) is not bool:
                        raise ActionError("include_beam: true или false")
                    fixture = next((f for f in cfg["fixtures"] if f["id"] == fid), None)
                    if cal_mode != "clear" and (fixture is None or not can_move(fixture, cfg)):
                        raise ActionError("прибор не является подвижной головой")
                    cals = dict(marker.get("calibrations") or {})
                    dmx_fallback = False
                    saved_cal = None
                    if cal_mode == "clear":
                        cals.pop(str(fid), None)
                    elif cal_mode == "manual":
                        raw = {"pan": action.get("pan"), "tilt": action.get("tilt"), "source": "manual"}
                        if include_beam:
                            for battr in ("zoom", "focus"):
                                if battr in action and action[battr] is not None:
                                    raw[battr] = action[battr]
                        saved_cal = validate_calibration(raw, cfg)
                        cals[str(fid)] = saved_cal
                    else:  # capture
                        cal = None
                        if link.ready and safety["allow_fixture_read"] is True:
                            dmx = await read_head_dmx_once(fixture)
                            dmx_fallback = not dmx and head_dmx_span(fixture, cfg.get("dmx_map", {})) is not None
                            if dmx:
                                cal = dmx_to_head_pos(fixture, dmx, cfg.get("dmx_map", {}), cfg, include_beam=include_beam)
                                if cal is not None:
                                    state["panel_pos_cache"].setdefault(fid, {}).update(
                                        {k: v for k, v in cal.items() if k in ("pan", "tilt", "zoom", "focus")}
                                    )
                        if cal is None:
                            cached = state["panel_pos_cache"].get(fid)
                            if cached and "pan" in cached and "tilt" in cached:
                                raw = {"pan": cached["pan"], "tilt": cached["tilt"], "source": "panel"}
                                if include_beam:
                                    for battr in ("zoom", "focus"):
                                        if battr in cached and _fixture_supports_beam(fixture, battr):
                                            raw[battr] = cached[battr]
                                cal = validate_calibration(raw, cfg)
                        if cal is None:
                            raise ActionError("позиция головы неизвестна: наведите её джойстиком или задайте Pan/Tilt ползунками в калибраторе")
                        saved_cal = cal
                        cals[str(fid)] = saved_cal
                    updated_marker = {**marker, "calibrations": cals}
                    updated_markers = [updated_marker if m is marker else m for m in markers]
                    save_working_plan({**cfg, "attrs": original_attrs, "focus_markers": updated_markers})
                    cfg["focus_markers"] = updated_markers
                await broadcast(config_msg())
                return {"ok": True, "a": a, "marker": updated_marker, "calibration": saved_cal,
                        **({"dmx_fallback": True} if dmx_fallback else {})}
            if a in ("truss_save", "truss_delete"):
                async with action_lock:
                    if state["loading"]:
                        raise ActionError("идёт загрузка шоу", code="show_loading")
                    trusses = list(cfg.get("trusses", []))
                    fixtures = list(cfg["fixtures"])
                    if a == "truss_save":
                        old = find(trusses, action["id"]) if action.get("id") is not None else None
                        fields = validate_truss_payload(action, existing=old)
                        entry = {"id": old["id"] if old is not None else new_id(trusses, "t"), **fields}
                        updated = [entry if t is old else t for t in trusses] + ([] if old is not None else [entry])
                        if old is not None:
                            # Atomically move all fixtures bound to this truss along its new segment (and height z).
                            x1, y1, x2, y2 = entry["x1"], entry["y1"], entry["x2"], entry["y2"]
                            has_z = "z" in entry
                            updated_fixtures = []
                            for f in fixtures:
                                if f.get("truss_id") == entry["id"]:
                                    t_val = float(f.get("truss_t", 0.5))
                                    nf = {
                                        **f,
                                        "x": round(x1 + (x2 - x1) * t_val, 5),
                                        "y": round(y1 + (y2 - y1) * t_val, 5),
                                    }
                                    if has_z:
                                        nf["z"] = entry["z"]
                                    updated_fixtures.append(nf)
                                else:
                                    updated_fixtures.append(f)
                            fixtures = updated_fixtures
                    else:
                        target_t = find(trusses, action.get("id"))
                        entry = None
                        updated = [t for t in trusses if t is not target_t]
                        # Detach fixtures from deleted truss while keeping their current x, y, z.
                        fixtures = [
                            {k: v for k, v in f.items() if k not in ("truss_id", "truss_t")}
                            if f.get("truss_id") == target_t["id"]
                            else f
                            for f in fixtures
                        ]
                    save_working_plan({**cfg, "attrs": original_attrs, "trusses": updated, "fixtures": fixtures})
                    cfg["trusses"] = updated
                    cfg["fixtures"] = fixtures
                await broadcast(config_msg())
                return {"ok": True, "a": a, **({"truss": entry} if entry is not None else {})}
            if a in ("scene_flash_start", "scene_flash_ping", "scene_flash_stop"):
                token = action.get("flash_token")
                if "flash_token" in action and (not isinstance(token, str) or not token.strip() or len(token) > 100):
                    raise ActionError("flash_token: нужна непустая строка длиной до 100 символов")
                async with action_lock:
                    sc = flash_scene(action)
                    ex = sc["exec"]
                    check_scene(ex)
                    entry = active_flashes.get(ex)
                    if a != "scene_flash_start":
                        if (not entry or entry["ws"] is not ws
                                or not (token == entry["token"] or token is None and entry["legacy"])):
                            return {"ok": True, "a": a, "ignored": True}
                        if a == "scene_flash_ping":
                            entry["expires"] = time.monotonic() + 3.0
                        else:
                            await release_flash(ex, expected_entry=entry)
                        return {"ok": True, "a": a}

                    mode_used = action.get("mode") or sc.get("flash_mode") or "temp"
                    if mode_used not in ("temp", "flash"):
                        raise ActionError("flash mode: нужен temp или flash")
                    line = f"{'Flash' if mode_used == 'flash' else 'Temp'} On Executor {ex}"
                    if why := guard(line):
                        raise ActionError(why)
                    if state["loading"]:
                        raise ActionError("идёт загрузка шоу", code="show_loading")
                    check_show()
                    if not ticket_valid(intent_ticket):
                        raise ActionError("устаревшее действие клиента")
                    if entry and entry["mode"] != mode_used:
                        await release_flash(ex, expected_entry=entry)
                        if ex in active_flashes:
                            raise ActionError("не удалось снять предыдущее удержание Flash")
                        if not ticket_valid(intent_ticket):
                            raise ActionError("устаревшее действие клиента")
                    ok, reply = await link.send(line, gen=link._gen)
                    if not ok:
                        raise ActionError(reply.strip() or "ошибка пульта")
                    token = token or uuid.uuid4().hex
                    active_flashes[ex] = {
                        "id": sc["id"], "exec": ex, "mode": mode_used, "ws": ws,
                        "token": token, "legacy": "flash_token" not in action,
                        "expires": time.monotonic() + 3.0,
                    }
                    state["last_light_at"] = time.monotonic()
                    dmx_wake.set()
                    if ws not in sessions:  # disconnected during On
                        await release_flash(ex, expected_entry=active_flashes[ex])
                await broadcast({"flashing": flashing_ids()})
                return {"ok": True, "a": a, "flash_token": token}
            if a == "scene_reorder":
                async with action_lock:
                    ids = action.get("ids")
                    by_id = {sc["id"]: sc for sc in cfg["scenes"]}
                    if (not isinstance(ids, list) or not ids or not all(isinstance(i, str) for i in ids)
                            or len(ids) != len(set(ids)) or set(ids) != set(by_id)):
                        raise ActionError("ids: нужен полный список ID сцен без повторов")
                    reordered = [by_id[i] for i in ids]
                    save_working_plan({**cfg, "attrs": original_attrs, "scenes": reordered})
                    cfg["scenes"] = reordered
                    await broadcast(config_msg())
                return {"ok": True, "a": a, "ids": ids}
            if a == "scene_kind_set":
                async with action_lock:
                    scenes = list(cfg["scenes"])
                    target_sc = find(scenes, action.get("id"))
                    updated_sc = dict(target_sc)
                    if "kind" in action:
                        if action["kind"] not in ("scene", "layer", "chaser", "flash"):
                            raise ActionError("kind: нужен scene, layer, chaser или flash")
                        updated_sc["kind"] = action["kind"]
                    if "flash_mode" in action:
                        if action["flash_mode"] not in ("temp", "flash"):
                            raise ActionError("flash_mode: нужен temp или flash")
                        updated_sc["flash_mode"] = action["flash_mode"]
                    if "color" in action:
                        color = action["color"]
                        if color is None or color == "":
                            updated_sc.pop("color", None)
                        elif isinstance(color, str) and re.fullmatch(r"#[0-9a-fA-F]{6}", color):
                            updated_sc["color"] = color.lower()
                        else:
                            raise ActionError("color: нужен #RRGGBB или пусто")
                    updated_scenes = [updated_sc if sc is target_sc else sc for sc in scenes]
                    save_working_plan({**cfg, "attrs": original_attrs, "scenes": updated_scenes})
                    cfg["scenes"] = updated_scenes
                await broadcast(config_msg())
                return {"ok": True, "a": a, "scene": updated_sc}
            if a == "chaser_create":
                label = parse_label(action)
                if '"' in label:
                    raise ActionError("в имени нельзя кавычки")
                page = page_number(action, "page")
                raw_sources = action.get("source_scene_ids")
                if not isinstance(raw_sources, list) or not 2 <= len(raw_sources) <= 24:
                    raise ActionError("чейзер: нужно от 2 до 24 исходных сцен")
                direction = action.get("direction", "forward")
                if direction not in ("forward", "backward", "bounce", "random"):
                    raise ActionError("direction: нужен forward, backward, bounce или random")
                step_fade = action.get("step_fade", 0)
                if isinstance(step_fade, bool) or not isinstance(step_fade, (int, float)) or not math.isfinite(step_fade) or not 0 <= step_fade <= 100:
                    raise ActionError("step_fade: нужно число 0-100")
                speed_master = action.get("speed_master") or effective_speed_master(settings, cfg)["id"]
                if not isinstance(speed_master, str) or not re.fullmatch(r"3\.(?:[1-9]|1[0-5])", speed_master):
                    raise ActionError("speed_master: нужен 3.1–3.15")
                async with action_lock:
                    if not ticket_valid(intent_ticket):
                        raise ActionError("контекст действия изменился; запись отменена")
                    if state["loading"]:
                        raise ActionError("идёт загрузка шоу", code="show_loading")
                    gen = link._gen
                    await confirm_write_show(gen)
                    scenes = list(cfg["scenes"])
                    source_scenes = []
                    for sid in raw_sources:
                        sc = find(scenes, sid)
                        if sc.get("kind") == "chaser":
                            raise ActionError("нельзя вложить чейзер в чейзер")
                        check_scene(sc["exec"])
                        source_scenes.append(sc)
                    source_scenes = _chaser_order(source_scenes, direction)
                    ex = canonical_exec(str(action.get("exec")))
                    if "token" in action:
                        offer = s.pop("scene_offer", None)
                        if (not offer or action.get("token") != offer["token"] or ex != offer["exec"]
                                or offer_context() != offer["context"] or time.monotonic() >= offer["expires"]):
                            raise ActionError("предложение места устарело; выполните поиск заново")
                    if str(action.get("confirm")) != ex:
                        raise ActionError("запись не подтверждена: confirm должен совпасть с номером executor")
                    if mode == "store" and ex not in store_execs:
                        raise ActionError(f"executor {ex} не в store_execs")
                    if mode == "test":
                        raise ActionError("запись чейзера заблокирована в режиме test")
                    if any(str(sc["exec"]) == ex for sc in scenes):
                        raise ActionError(f"executor {ex} уже используется в панели")
                    if exec_page(ex) != page:
                        raise ActionError("страница не совпадает с номером executor")
                    ok, reply = await link.send(f"List Executor {ex}", gen=gen)
                    if not ok:
                        raise ActionError(reply.strip() or "ошибка пульта")
                    verdict, why = exec_verdict(reply, ex, empty_re)
                    if verdict != "empty":
                        raise ActionError(why)
                    async def send_chaser(line):
                        if not ticket_valid(intent_ticket):
                            raise ActionError("контекст действия изменился; запись отменена")
                        if why_g := guard(line):
                            raise ActionError(why_g)
                        ok_l, rep_l = await link.send(line, gen=gen)
                        if not ok_l:
                            raise ActionError(rep_l.strip() or "ошибка пульта")
                        return rep_l
                    await create_chaser(
                        send_chaser,
                        ex,
                        label,
                        [sc["exec"] for sc in source_scenes],
                        speed_master=speed_master,
                        step_fade=float(step_fade),
                    )
                    if state["bpm"] is None or state["bpm"] <= 0:
                        bpm_line = f"SpecialMaster {speed_master} At 120"
                        if not guard(bpm_line):
                            await send_chaser(bpm_line)
                            state["bpm"] = 120.0
                            await broadcast({"bpm": state["bpm"], "speed_master": effective_speed_master(settings, cfg)["id"]})
                    entry = {
                        **new_scene(ex, label),
                        "named": True,
                        "kind": "chaser",
                        "flash_mode": "temp",
                        "chaser": {
                            "steps": [{"scene_id": sc["id"], "exec": sc["exec"], "label": sc["label"]} for sc in source_scenes],
                            "direction": direction,
                            "step_fade": round(float(step_fade), 1),
                            "speed_master": speed_master,
                        },
                    }
                    updated_scenes = scenes + [entry]
                    save_working_plan({**cfg, "attrs": original_attrs, "scenes": updated_scenes})
                    cfg["scenes"] = updated_scenes
                    if mock and hasattr(app.state, "mock"):
                        ch_meta = app.state.mock.chaser_execs.setdefault(
                            ex, {"steps": [], "direction": direction, "step_fade": float(step_fade), "speed_master": speed_master, "started_at": app.state.mock.clock()}
                        )
                        ch_meta["direction"] = direction
                        ch_meta["step_fade"] = float(step_fade)
                    save_extra = await maybe_save_show_after_write(action, gen)
                await broadcast(config_msg())
                await broadcast(scenes_msg())
                await broadcast(status_msg())
                return {"ok": True, "a": a, "scene": entry, **save_extra}
            if a == "chaser_update":
                async with action_lock:
                    if state["loading"]:
                        raise ActionError("идёт загрузка шоу", code="show_loading")
                    scenes = list(cfg["scenes"])
                    target_sc = find(scenes, action.get("id"))
                    if target_sc.get("kind") != "chaser":
                        raise ActionError("сцена не является чейзером")
                    ex = target_sc["exec"]
                    check_scene(ex)
                    ch = dict(target_sc.get("chaser") or {})
                    if "direction" in action:
                        if action["direction"] not in ("forward", "backward", "bounce", "random"):
                            raise ActionError("direction: нужен forward, backward, bounce или random")
                        ch["direction"] = action["direction"]
                    if "step_fade" in action:
                        sf = action["step_fade"]
                        if isinstance(sf, bool) or not isinstance(sf, (int, float)) or not math.isfinite(sf) or not 0 <= sf <= 100:
                            raise ActionError("step_fade: нужно число 0-100")
                        line = f"StepFade {round(float(sf), 1):g} Executor {ex}"
                        if why := guard(line):
                            raise ActionError(why)
                        check_show()
                        ok, reply = await link.send(line, gen=link._gen)
                        if not ok:
                            raise ActionError(reply.strip() or "ошибка пульта")
                        ch["step_fade"] = round(float(sf), 1)
                    updated_sc = {**target_sc, "chaser": ch}
                    if "color" in action:
                        color = action["color"]
                        if color is None or color == "":
                            updated_sc.pop("color", None)
                        elif isinstance(color, str) and re.fullmatch(r"#[0-9a-fA-F]{6}", color):
                            updated_sc["color"] = color.lower()
                        else:
                            raise ActionError("color: нужен #RRGGBB или пусто")
                    updated_scenes = [updated_sc if sc is target_sc else sc for sc in scenes]
                    save_working_plan({**cfg, "attrs": original_attrs, "scenes": updated_scenes})
                    cfg["scenes"] = updated_scenes
                    if mock and hasattr(app.state, "mock") and ex in app.state.mock.chaser_execs:
                        if "direction" in ch:
                            app.state.mock.chaser_execs[ex]["direction"] = ch["direction"]
                        if "step_fade" in ch:
                            app.state.mock.chaser_execs[ex]["step_fade"] = float(ch["step_fade"])
                await broadcast(config_msg())
                return {"ok": True, "a": a, "scene": updated_sc}
            if a == "chaser_generate":
                label = parse_label(action)
                if '"' in label:
                    raise ActionError("в имени нельзя кавычки")
                page = page_number(action, "page")
                raw_steps = action.get("steps")
                if not isinstance(raw_steps, list) or not 2 <= len(raw_steps) <= 24:
                    raise ActionError("чейзер: нужно от 2 до 24 шагов")
                direction = action.get("direction", "forward")
                if direction not in ("forward", "backward", "bounce", "random"):
                    raise ActionError("direction: нужен forward, backward, bounce или random")
                step_fade = action.get("step_fade", 0)
                if isinstance(step_fade, bool) or not isinstance(step_fade, (int, float)) or not math.isfinite(step_fade) or not 0 <= step_fade <= 100:
                    raise ActionError("step_fade: нужно число 0-100")
                speed_master = action.get("speed_master") or effective_speed_master(settings, cfg)["id"]
                if not isinstance(speed_master, str) or not re.fullmatch(r"3\.(?:[1-9]|1[0-5])", speed_master):
                    raise ActionError("speed_master: нужен 3.1–3.15")
                raw_steps = _chaser_order(raw_steps, direction)
                step_cmds = [build_pattern_step_commands(st) for st in raw_steps]
                step_labels = [
                    str(st.get("label") or f"Шаг {i}")[:40]
                    for i, st in enumerate(raw_steps, start=1)
                ]
                async with action_lock:
                    if not ticket_valid(intent_ticket):
                        raise ActionError("контекст действия изменился; запись отменена")
                    if state["loading"]:
                        raise ActionError("идёт загрузка шоу", code="show_loading")
                    if highlight["state"] != "idle":
                        raise ActionError("сначала снимите подсветку приборов; чейзер не записан")
                    gen = link._gen
                    await confirm_write_show(gen)
                    scenes = list(cfg["scenes"])
                    ex = canonical_exec(str(action.get("exec")))
                    if "token" in action:
                        offer = s.pop("scene_offer", None)
                        if (not offer or action.get("token") != offer["token"] or ex != offer["exec"]
                                or offer_context() != offer["context"] or time.monotonic() >= offer["expires"]):
                            raise ActionError("предложение места устарело; выполните поиск заново")
                    if str(action.get("confirm")) != ex:
                        raise ActionError("запись не подтверждена: confirm должен совпасть с номером executor")
                    if mode == "store" and ex not in store_execs:
                        raise ActionError(f"executor {ex} не в store_execs")
                    if mode == "test":
                        raise ActionError("запись чейзера заблокирована в режиме test")
                    if any(str(sc["exec"]) == ex for sc in scenes):
                        raise ActionError(f"executor {ex} уже используется в панели")
                    if exec_page(ex) != page:
                        raise ActionError("страница не совпадает с номером executor")
                    ok, reply = await link.send(f"List Executor {ex}", gen=gen)
                    if not ok:
                        raise ActionError(reply.strip() or "ошибка пульта")
                    verdict, why = exec_verdict(reply, ex, empty_re)
                    if verdict != "empty":
                        raise ActionError(why)

                    async def send_gen(line):
                        if not ticket_valid(intent_ticket):
                            raise ActionError("контекст действия изменился; запись отменена")
                        if why_g := guard(line):
                            raise ActionError(why_g)
                        ok_l, rep_l = await link.send(line, gen=gen)
                        if not ok_l:
                            raise ActionError(rep_l.strip() or "ошибка пульта")
                        return rep_l

                    chaser_draft_execs.add(ex)
                    try:
                        try:
                            await send_gen("BlindEdit On")
                            for idx, cmds in enumerate(step_cmds, start=1):
                                await store_chaser_step_prog(send_gen, ex, idx, cmds)
                        finally:
                            if link.ready and link._gen == gen:
                                for cleanup in ("ClearAll", "BlindEdit Off"):
                                    try:
                                        ok_cleanup, _ = await link.send(cleanup, gen=gen)
                                        if not ok_cleanup:
                                            log.error("Chaser cleanup failed: %s", cleanup)
                                    except Exception:
                                        log.exception("Chaser cleanup failed: %s", cleanup)
                        await finalize_chaser(
                            send_gen,
                            ex,
                            label,
                            speed_master=speed_master,
                            step_fade=float(step_fade),
                            clear_after=True,
                        )
                        if state["bpm"] is None or state["bpm"] <= 0:
                            bpm_line = f"SpecialMaster {speed_master} At 120"
                            if not guard(bpm_line):
                                await send_gen(bpm_line)
                                state["bpm"] = 120.0
                                await broadcast({"bpm": state["bpm"], "speed_master": effective_speed_master(settings, cfg)["id"]})
                    finally:
                        chaser_draft_execs.discard(ex)
                    entry = {
                        **new_scene(ex, label),
                        "named": True,
                        "kind": "chaser",
                        "flash_mode": "temp",
                        "chaser": {
                            "steps": [{"cue": i, "label": step_labels[i - 1], "source": "pattern"} for i in range(1, len(step_cmds) + 1)],
                            "direction": direction,
                            "step_fade": round(float(step_fade), 1),
                            "speed_master": speed_master,
                        },
                    }
                    updated_scenes = scenes + [entry]
                    save_working_plan({**cfg, "attrs": original_attrs, "scenes": updated_scenes})
                    cfg["scenes"] = updated_scenes
                    if mock and hasattr(app.state, "mock"):
                        ch_meta = app.state.mock.chaser_execs.setdefault(
                            ex, {"steps": [], "direction": direction, "step_fade": float(step_fade), "speed_master": speed_master, "started_at": app.state.mock.clock()}
                        )
                        ch_meta["direction"] = direction
                        ch_meta["step_fade"] = float(step_fade)
                    save_extra = await maybe_save_show_after_write(action, gen)
                await broadcast(config_msg())
                await broadcast(scenes_msg())
                await broadcast(status_msg())
                return {"ok": True, "a": a, "scene": entry, **save_extra}
            if a == "chaser_draft_start":
                page = page_number(action, "page")
                scope = action.get("scope", "selected")
                if scope not in ("all", "selected"):
                    raise ActionError('scope: нужен "all" или "selected"')
                async with action_lock:
                    if not ticket_valid(intent_ticket):
                        raise ActionError("контекст действия изменился; запись отменена")
                    if state["loading"]:
                        raise ActionError("идёт загрузка шоу", code="show_loading")
                    if highlight["state"] != "idle":
                        raise ActionError("сначала снимите подсветку приборов")
                    if chaser_draft_box["current"] is not None:
                        raise ActionError(f"уже открыт черновик чейзера на Executor {chaser_draft_box['current']['exec']}: сначала сохраните или отмените его")
                    gen = link._gen
                    await confirm_write_show(gen)
                    scenes = list(cfg["scenes"])
                    if scope == "all":
                        scope_ids = [
                            f["id"] for f in cfg["fixtures"]
                            if not f.get("missing") and not f.get("service")
                            and (mode == "full" or f["id"] in allowed_fixtures)
                        ]
                        if not scope_ids:
                            raise ActionError("в плане нет доступных приборов для записи чейзера")
                    else:
                        raw_ids = action.get("fixture_ids") if action.get("fixture_ids") is not None else selected(s)
                        scope_ids = validate_chaser_fixture_ids(raw_ids)
                    ex = canonical_exec(str(action.get("exec")))
                    if "token" in action:
                        offer = s.pop("scene_offer", None)
                        if (not offer or action.get("token") != offer["token"] or ex != offer["exec"]
                                or offer_context() != offer["context"] or time.monotonic() >= offer["expires"]):
                            raise ActionError("предложение места устарело; выполните поиск заново")
                    if str(action.get("confirm")) != ex:
                        raise ActionError("запись не подтверждена: confirm должен совпасть с номером executor")
                    if mode == "store" and ex not in store_execs:
                        raise ActionError(f"executor {ex} не в store_execs")
                    if mode == "test":
                        raise ActionError("запись чейзера заблокирована в режиме test")
                    if any(str(sc["exec"]) == ex for sc in scenes):
                        raise ActionError(f"executor {ex} уже используется в панели")
                    if exec_page(ex) != page:
                        raise ActionError("страница не совпадает с номером executor")
                    ok, reply = await link.send(f"List Executor {ex}", gen=gen)
                    if not ok:
                        raise ActionError(reply.strip() or "ошибка пульта")
                    verdict, why = exec_verdict(reply, ex, empty_re)
                    if verdict != "empty":
                        raise ActionError(why)
                    chaser_draft_execs.add(ex)
                    chaser_draft_box["current"] = {
                        "exec": ex,
                        "page": page,
                        "show": cfg.get("show"),
                        "scope_mode": scope,
                        "scope_ids": scope_ids,
                        "steps": [],
                        "next_cue": 1,
                        "touched": False,
                        "preview_cue": None,
                    }
                    draft_pub = chaser_draft_public()
                await broadcast({"chaser_draft": draft_pub})
                return {"ok": True, "a": a, "chaser_draft": draft_pub}
            if a in ("chaser_draft_capture", "chaser_draft_add_scene", "chaser_draft_remove_step", "chaser_draft_preview", "chaser_draft_commit"):
                async with action_lock:
                    if not ticket_valid(intent_ticket):
                        raise ActionError("контекст действия изменился; действие отменено")
                    if state["loading"]:
                        raise ActionError("идёт загрузка шоу", code="show_loading")
                    draft = chaser_draft_box["current"]
                    if not draft:
                        raise ActionError("черновик чейзера не открыт")
                    if draft["show"] != cfg.get("show"):
                        chaser_draft_execs.discard(draft["exec"])
                        chaser_draft_box["current"] = None
                        await broadcast({"chaser_draft": None})
                        raise ActionError("шоу изменилось; черновик чейзера сброшен")
                    gen = link._gen
                    await confirm_write_show(gen)
                    ex = draft["exec"]

                    async def send_draft(line):
                        if not ticket_valid(intent_ticket):
                            raise ActionError("контекст действия изменился; действие отменено")
                        if why_g := guard(line):
                            raise ActionError(why_g)
                        ok_l, rep_l = await link.send(line, gen=gen)
                        if not ok_l:
                            raise ActionError(rep_l.strip() or "ошибка пульта")
                        return rep_l

                    if a == "chaser_draft_capture":
                        if highlight["state"] != "idle":
                            raise ActionError("сначала снимите подсветку приборов; шаг не записан")
                        overwrite_cue = action.get("overwrite_cue")
                        if overwrite_cue is not None:
                            if isinstance(overwrite_cue, bool) or not isinstance(overwrite_cue, int):
                                raise ActionError("overwrite_cue: нужен номер шага")
                            target_step = next((st for st in draft["steps"] if st["cue"] == overwrite_cue), None)
                            if not target_step:
                                raise ActionError(f"шаг Cue {overwrite_cue} не найден в черновике")
                            cue_num = overwrite_cue
                            if draft.get("preview_cue") is not None:
                                await send_draft(f"Off Executor {ex}")
                                draft["preview_cue"] = None
                            await store_chaser_step_output(send_draft, ex, cue_num, draft["scope_ids"], overwrite=True)
                            target_step["preview"] = chaser_step_preview(draft["scope_ids"])
                            if action.get("label"):
                                target_step["label"] = str(action["label"]).strip()[:40]
                            target_step["source"] = "live"
                        else:
                            if len(draft["steps"]) >= 24 or draft["next_cue"] > 24:
                                raise ActionError("достигнут максимум 24 шага в чейзере")
                            cue_num = draft["next_cue"]
                            if draft.get("preview_cue") is not None:
                                await send_draft(f"Off Executor {ex}")
                                draft["preview_cue"] = None
                            await store_chaser_step_output(send_draft, ex, cue_num, draft["scope_ids"], overwrite=False)
                            draft["touched"] = True
                            draft["next_cue"] = cue_num + 1
                            step_label = str(action.get("label") or f"Шаг {len(draft['steps']) + 1}").strip()[:40]
                            draft["steps"].append({
                                "cue": cue_num,
                                "label": step_label,
                                "source": "live",
                                "preview": chaser_step_preview(draft["scope_ids"]),
                            })
                        draft_pub = chaser_draft_public()
                        await broadcast({"chaser_draft": draft_pub})
                        return {"ok": True, "a": a, "chaser_draft": draft_pub}

                    if a == "chaser_draft_add_scene":
                        if len(draft["steps"]) >= 24 or draft["next_cue"] > 24:
                            raise ActionError("достигнут максимум 24 шага в чейзере")
                        src_sc = find(cfg["scenes"], action.get("scene_id"))
                        if src_sc.get("kind") == "chaser":
                            raise ActionError("нельзя вложить чейзер в чейзер")
                        check_scene(src_sc["exec"])
                        cue_num = draft["next_cue"]
                        if draft.get("preview_cue") is not None:
                            await send_draft(f"Off Executor {ex}")
                            draft["preview_cue"] = None
                        await send_draft(f"Copy Cue 1 Executor {src_sc['exec']} At Cue {cue_num} Executor {ex} /CueOnly")
                        draft["touched"] = True
                        draft["next_cue"] = cue_num + 1
                        draft["steps"].append({
                            "cue": cue_num,
                            "label": (src_sc.get("label") or f"Executor {src_sc['exec']}")[:40],
                            "source": "scene",
                            "scene_id": src_sc["id"],
                            "exec": src_sc["exec"],
                            "preview": [],
                        })
                        draft_pub = chaser_draft_public()
                        await broadcast({"chaser_draft": draft_pub})
                        return {"ok": True, "a": a, "chaser_draft": draft_pub}

                    if a == "chaser_draft_remove_step":
                        cue_num = action.get("cue")
                        if isinstance(cue_num, bool) or not isinstance(cue_num, int):
                            raise ActionError("cue: нужен номер шага")
                        if not any(st["cue"] == cue_num for st in draft["steps"]):
                            raise ActionError(f"шаг Cue {cue_num} не найден в черновике")
                        if draft.get("preview_cue") == cue_num:
                            await send_draft(f"Off Executor {ex}")
                            draft["preview_cue"] = None
                        await send_draft(f"Delete Cue {cue_num} Executor {ex} /NC")
                        draft["steps"] = [st for st in draft["steps"] if st["cue"] != cue_num]
                        draft_pub = chaser_draft_public()
                        await broadcast({"chaser_draft": draft_pub})
                        return {"ok": True, "a": a, "chaser_draft": draft_pub}

                    if a == "chaser_draft_preview":
                        cue_num = action.get("cue")
                        if cue_num is None:
                            await send_draft(f"Off Executor {ex}")
                            draft["preview_cue"] = None
                        else:
                            if isinstance(cue_num, bool) or not isinstance(cue_num, int):
                                raise ActionError("cue: нужен номер шага или null")
                            if not any(st["cue"] == cue_num for st in draft["steps"]):
                                raise ActionError(f"шаг Cue {cue_num} не найден в черновике")
                            await send_draft(f"Goto Cue {cue_num} Executor {ex} Fade 0")
                            draft["preview_cue"] = cue_num
                        draft_pub = chaser_draft_public()
                        await broadcast({"chaser_draft": draft_pub})
                        return {"ok": True, "a": a, "chaser_draft": draft_pub}

                    if a == "chaser_draft_commit":
                        label = parse_label(action)
                        if '"' in label:
                            raise ActionError("в имени нельзя кавычки")
                        if len(draft["steps"]) < 2:
                            raise ActionError("чейзер: запишите минимум 2 шага")
                        direction = action.get("direction", "forward")
                        if direction not in ("forward", "backward", "bounce", "random"):
                            raise ActionError("direction: нужен forward, backward, bounce или random")
                        step_fade = action.get("step_fade", 0)
                        if isinstance(step_fade, bool) or not isinstance(step_fade, (int, float)) or not math.isfinite(step_fade) or not 0 <= step_fade <= 100:
                            raise ActionError("step_fade: нужно число 0-100")
                        speed_master = action.get("speed_master") or effective_speed_master(settings, cfg)["id"]
                        if not isinstance(speed_master, str) or not re.fullmatch(r"3\.(?:[1-9]|1[0-5])", speed_master):
                            raise ActionError("speed_master: нужен 3.1–3.15")
                        if draft.get("preview_cue") is not None:
                            await send_draft(f"Off Executor {ex}")
                            draft["preview_cue"] = None
                        await finalize_chaser(
                            send_draft,
                            ex,
                            label,
                            speed_master=speed_master,
                            step_fade=float(step_fade),
                            clear_after=True,
                        )
                        if state["bpm"] is None or state["bpm"] <= 0:
                            bpm_line = f"SpecialMaster {speed_master} At 120"
                            if not guard(bpm_line):
                                await send_draft(bpm_line)
                                state["bpm"] = 120.0
                                await broadcast({"bpm": state["bpm"], "speed_master": effective_speed_master(settings, cfg)["id"]})
                        scenes = list(cfg["scenes"])
                        entry = {
                            **new_scene(ex, label),
                            "named": True,
                            "kind": "chaser",
                            "flash_mode": "temp",
                            "chaser": {
                                "steps": [
                                    {"cue": st["cue"], "label": st["label"], "source": st["source"]}
                                    for st in draft["steps"]
                                ],
                                "direction": direction,
                                "step_fade": round(float(step_fade), 1),
                                "speed_master": speed_master,
                            },
                        }
                        updated_scenes = scenes + [entry]
                        save_working_plan({**cfg, "attrs": original_attrs, "scenes": updated_scenes})
                        cfg["scenes"] = updated_scenes
                        if mock and hasattr(app.state, "mock"):
                            ch_meta = app.state.mock.chaser_execs.setdefault(
                                ex, {"steps": [], "direction": direction, "step_fade": float(step_fade), "speed_master": speed_master, "started_at": app.state.mock.clock()}
                            )
                            ch_meta["direction"] = direction
                            ch_meta["step_fade"] = float(step_fade)
                        chaser_draft_execs.discard(ex)
                        chaser_draft_box["current"] = None
                        save_extra = await maybe_save_show_after_write(action, link._gen)
                        await broadcast(config_msg())
                        await broadcast(scenes_msg())
                        await broadcast(status_msg())
                        await broadcast({"chaser_draft": None})
                        return {"ok": True, "a": a, "scene": entry, **save_extra}
            if a == "chaser_draft_cancel":
                async with action_lock:
                    draft = chaser_draft_box["current"]
                    if not draft:
                        return {"ok": True, "a": a, "chaser_draft": None}
                    ex = draft["exec"]
                    delete_err = None
                    if draft.get("touched") and link.ready and draft.get("show") == cfg.get("show"):
                        try:
                            for line in (f"Off Executor {ex}", f"Delete Executor {ex} /NC"):
                                if not guard(line):
                                    await link.send(line, gen=link._gen)
                        except Exception as exc:
                            delete_err = str(exc)
                    chaser_draft_execs.discard(ex)
                    chaser_draft_box["current"] = None
                await broadcast({"chaser_draft": None})
                return {"ok": True, "a": a, "chaser_draft": None, **({"warning": delete_err} if delete_err else {})}
            if a == "scene_local_update":
                async with action_lock:
                    if state["loading"]:
                        raise ActionError("идёт загрузка шоу", code="show_loading")
                    scene = find(cfg["scenes"], action.get("id"))
                    if scene.get("storage") != "local":
                        raise ActionError("обновить можно только локальную сцену")
                    updated = {**scene, "snapshot": local_snapshot(action, s)}
                    if "page_id" in action:
                        page_id = action["page_id"]
                        if page_id is not None and not any(p["id"] == page_id for p in cfg.get("desk_pages", [])):
                            raise ActionError("неизвестная страница")
                        updated["page_id"] = page_id
                    scenes = [updated if sc is scene else sc for sc in cfg["scenes"]]
                    save_working_plan({**cfg, "attrs": original_attrs, "scenes": scenes})
                    cfg["scenes"] = scenes
                await broadcast(config_msg())
                await broadcast(scenes_msg())
                return {"ok": True, "a": a, "scene": updated}
            if a in ("scene_create", "page_save"):
                if a == "scene_create" and "page_id" in action:
                    page_id = action["page_id"]
                    if page_id is not None and not any(p["id"] == page_id for p in cfg.get("desk_pages", [])):
                        raise ActionError("неизвестная страница")
                if a == "scene_create" and (safety.get("protect_desk") is True or action.get("storage") == "local"):
                    kind = action.get("kind") or "scene"
                    color = action.get("color")
                    if kind not in ("scene", "layer"):
                        kind = "scene"
                    if color is not None and color != "" and (not isinstance(color, str) or not re.fullmatch(r"#[0-9a-fA-F]{6}", color)):
                        raise ActionError("color: нужен #RRGGBB или пусто")
                    label = parse_label(action)
                    if '"' in label:
                        raise ActionError("в имени нельзя кавычки")
                    async with action_lock:
                        if state["loading"]:
                            raise ActionError("идёт загрузка шоу", code="show_loading")
                        snapshot = local_snapshot(action, s, action.get("snapshot"))
                        entry = new_local_scene(label, snapshot, kind=kind, color=color or None)
                        if "page_id" in action:
                            page_id = action["page_id"]
                            if page_id is not None and not any(p["id"] == page_id for p in cfg.get("desk_pages", [])):
                                raise ActionError("неизвестная страница")
                            entry["page_id"] = page_id
                        scenes = [*cfg["scenes"], entry]
                        save_working_plan({**cfg, "attrs": original_attrs, "scenes": scenes})
                        cfg["scenes"] = scenes
                    await broadcast(config_msg())
                    await broadcast(scenes_msg())
                    await broadcast(status_msg())
                    return {"ok": True, "a": a, "scene": entry, "local": True}
                if a == "scene_create":
                    kind, flash_mode, color = action.get("kind"), action.get("flash_mode"), action.get("color")
                    if kind is not None and kind not in ("scene", "layer", "flash"):
                        raise ActionError("kind: нужен scene, layer или flash")
                    if flash_mode is not None and flash_mode not in ("temp", "flash"):
                        raise ActionError("flash_mode: нужен temp или flash")
                    if color is not None and color != "" and (not isinstance(color, str) or not re.fullmatch(r"#[0-9a-fA-F]{6}", color)):
                        raise ActionError("color: нужен #RRGGBB или пусто")
                label = parse_label(action)
                if '"' in label:
                    raise ActionError("в имени нельзя кавычки")
                page = page_number(action, "page" if a == "scene_create" else "n")
                cleared_programmer = False
                async with action_lock:
                    if not ticket_valid(intent_ticket):
                        raise ActionError("контекст действия изменился; запись отменена")
                    if state["loading"]:
                        raise ActionError("идёт загрузка шоу", code="show_loading")
                    gen = link._gen
                    await confirm_write_show(gen)
                    scenes, pages = cfg["scenes"], normalize_pages(cfg.get("pages"))
                    if a == "scene_create":
                        ex = canonical_exec(str(action.get("exec")))
                        replacing = action.get("replace") is True
                        scope = action.get("scope", "selected" if replacing else "all")
                        if scope not in ("all", "selected"):
                            raise ActionError('scope: нужен "all" или "selected"')
                        clear_after = action.get("clear_after", False)
                        if type(clear_after) is not bool:
                            raise ActionError("clear_after: нужно true или false")
                        old = None
                        if "token" in action:
                            offer = s.pop("scene_offer", None)
                            if (not offer or action.get("token") != offer["token"] or ex != offer["exec"]
                                    or offer_context() != offer["context"] or time.monotonic() >= offer["expires"]):
                                raise ActionError("предложение места устарело; выполните поиск заново")
                            if replacing:
                                raise ActionError("предложение места не предназначено для перезаписи")
                        if not re.fullmatch(r"\d+\.\d+", ex):
                            raise ActionError("executor: нужен номер в формате 1.101")
                        if scope == "all":
                            ids = [f["id"] for f in cfg["fixtures"]
                                   if not f.get("missing") and not f.get("service")
                                   and (mode == "full" or f["id"] in allowed_fixtures)]
                            if not ids:
                                raise ActionError("в плане нет доступных приборов для записи сцены")
                        else:
                            ids = selected(s)
                            if any(find(cfg['fixtures'], fid).get('missing') for fid in ids):
                                raise ActionError('выбранного прибора нет в текущем шоу')
                        if highlight['state'] != 'idle':
                            raise ActionError('сначала снимите подсветку приборов; сцена не записана')
                        old = next((sc for sc in scenes if str(sc["exec"]) == ex), None)
                        if replacing and not old:
                            raise ActionError(f"сцены {ex} нет в панели")
                        if str(action.get("confirm")) != ex:
                            raise ActionError("запись не подтверждена: confirm должен совпасть с номером executor")
                        if mode == "store" and ex not in store_execs:
                            raise ActionError(f"{ex} не входит в store_execs")
                        recovery_path = journal_path(config_path, ex)
                        generation_file = generation_path(config_path, cfg.get("show"), ex)
                        identity_state = read_scene_identity(ex, old)
                        identity_state.require_confirmed(ex)
                        generation = identity_state.generation
                        previous_write = identity_state.active
                        if previous_write and not (replacing and previous_write.get("spare")):
                            raise ActionError("осталась незавершённая подготовка записи сцены")
                        spare = None
                        if replacing:
                            # Never copy/delete the live Executor: its Cue 1 is backed up separately.
                            ok, reply = await link.send(f"List Executor {ex}", gen=gen)
                            if not ok or exec_verdict(reply, ex, empty_re)[0] != "occupied":
                                raise ActionError("предыдущая сцена не подтверждена; запись отменена")
                            candidates = slot_candidates(mode, store_execs, {sc['exec'] for sc in scenes})
                            for candidate in candidates[:250]:
                                ok, reply = await link.send(f"List Executor {candidate}", gen=gen)
                                if not ok:
                                    raise ActionError("не удалось проверить резервное место; запись отменена")
                                verdict, detail = exec_verdict(reply, candidate, empty_re)
                                if verdict == "unknown":
                                    raise ActionError(detail)
                                if verdict == "empty":
                                    spare = candidate
                                    break
                            if spare is None:
                                raise ActionError("нет подтверждённого пустого Executor для безопасного обновления")
                        else:
                            await store_checked(ex, action, gen=gen)
                        context = (state["plan_epoch"], gen, link._stop_epoch, cfg.get("show"))
                        recovery = {"target": ex, "spare": spare, "show": cfg.get("show"), "phase": "preparing",
                                    "operation": uuid.uuid4().hex}
                        if replacing:
                            recovery.update(previous_identity=old["identity"], fixtures=ids)
                        save_config(recovery_path, recovery)
                        committing = False

                        def begin_create():
                            nonlocal committing
                            committing = True
                            save_config(recovery_path, {**recovery, "phase": "committing"})

                        async def send_scene(line, *, before_write=None):
                            if not ticket_valid(intent_ticket):
                                raise ActionError("контекст действия изменился; запись отменена")
                            if context != (state["plan_epoch"], link._gen, link._stop_epoch, cfg.get("show")):
                                raise ActionError("контекст записи изменился; оставшиеся команды отменены")
                            # Detect a desk-side show change before each mutation; no retry.
                            await confirm_write_show(gen)
                            if context != (state["plan_epoch"], link._gen, link._stop_epoch, cfg.get("show")):
                                raise ActionError("контекст записи изменился; оставшиеся команды отменены")
                            if not ticket_valid(intent_ticket):
                                raise ActionError("контекст действия изменился; запись отменена")
                            hook = before_write or (begin_create if not replacing and line.startswith(f"Store Executor {ex} ") else None)
                            ok, reply = await link.send(line, gen=gen, before_write=hook,
                                                        valid=lambda: ticket_valid(intent_ticket)
                                                        and context == (state['plan_epoch'], link._gen, link._stop_epoch, cfg.get('show')))
                            if not ok:
                                raise ActionError((reply.strip() or "ошибка MA2") + "; повторно не отправлено; резерв: " + str(spare or ex))
                            if context != (state["plan_epoch"], link._gen, link._stop_epoch, cfg.get("show")):
                                raise ActionError("контекст записи изменился; оставшиеся команды отменены")
                            return reply

                        def begin_overwrite():
                            nonlocal committing
                            committing = True
                            pending = {**recovery, "phase": "committing"}
                            save_config(generation_file, pending)
                            save_config(recovery_path, pending)
                            sid = old["id"]
                            scene_revision[sid] = scene_revision.get(sid, 0) + 1
                            scene_evidence.invalidate({sid})
                            old['write_error'] = 'обновление Cue не подтверждено; проверьте резерв ' + spare
                            spawn_broadcast(config_msg())
                            spawn_broadcast(scenes_msg())
                            save_working_plan({**cfg, 'attrs': original_attrs})
                        async def overwrite(line):
                            return await send_scene(line, before_write=begin_overwrite)

                        try:
                            await store_scene(send_scene, ex, label, ids, spare=spare, send_overwrite=overwrite)
                        finally:
                            if not committing:
                                # No target write was admitted. Leave any spare on the desk.
                                recovery_path.unlink(missing_ok=True)
                        ok, reply = await link.send(f"List Executor {ex}", gen=gen)
                        if not ok or exec_verdict(reply, ex, empty_re)[0] != "occupied":
                            raise ActionError("запись не подтверждена чтением; повторно не отправлено; резерв: " + str(spare or ex))
                        await confirm_write_show(gen)
                        entry = {**new_scene(ex, old["label"] if replacing else label),
                                 "named": True, "fixtures": ids}
                        if "page_id" in action:
                            entry["page_id"] = action["page_id"]
                        elif old and "page_id" in old:
                            entry["page_id"] = old["page_id"]
                        if kind in ("layer", "flash"):
                            entry["kind"] = kind
                        if flash_mode is not None:
                            entry["flash_mode"] = flash_mode
                        if color:
                            entry["color"] = color.lower()
                        if old:
                            entry["id"] = old["id"]  # same row and position, new Cue identity
                        if spare:
                            entry["backup_exec"] = spare
                        if replacing or generation:
                            entry["cue_generation"] = entry["identity"]
                        changes = {"scenes": [entry if sc is old else sc for sc in scenes] if old else scenes + [entry]}
                        # Name updates are deliberately separate from the Cue commit.
                        lines = [f'Label Executor {ex} "{label}"'] if replacing else []
                    else:
                        lines = [f'Label Page {page} "{label}"']
                        changes = {"pages": [p for p in pages if p["n"] != page] + [{"n": page, "label": label}]}
                    label_error = None
                    for i, line in enumerate(lines):
                        if a == 'scene_create':
                            try:
                                reply = await send_scene(line)
                                ok = True
                            except ActionError as e:
                                ok, reply = False, str(e)
                        else:
                            if not ticket_valid(intent_ticket):
                                raise ActionError('контекст действия изменился; запись отменена')
                            await confirm_write_show(gen)
                            ok, reply = await link.send(line, gen=gen)
                        if not ok:
                            if a == "scene_create" and i == 0 and reply.startswith("результат неизвестен"):
                                raise ActionError(f"результат записи неизвестен: проверьте Executor {ex} на пульте. Повторно не отправлено")
                            if a == "scene_create":
                                label_error = f"сцена записана в {ex}, но имя не подтверждено: {reply.strip() or 'ошибка пульта'}"
                                break
                            raise ActionError(reply.strip() or "ошибка пульта")
                    if a == "scene_create" and not label_error:
                        entry['label'] = label
                    save_working_plan({**cfg, "attrs": original_attrs, **changes})
                    cfg.update(changes)
                    if a == "scene_create":
                        recovery_path.unlink(missing_ok=True)
                        if "cue_generation" in entry:
                            save_config(generation_file, {**recovery, "phase": "verified",
                                                          "generation": entry["cue_generation"],
                                                          "covered_archives": sorted(identity_state.covered_archives)})
                        if clear_after and (mode == "full" or ex in allowed_scenes):
                            if int(ex.split(".")[1]) < 100:
                                ok_fd, _ = await link.send(f"Executor {ex} At 100", gen=gen)
                                if ok_fd:
                                    scene_levels[entry["id"]] = 100.0
                            ok_go, _ = await link.send(f"Goto Cue 1 Executor {ex} Fade 0", gen=gen)
                            if ok_go:
                                panel_running_execs()[ex] = entry["identity"]
                                ok_clr, _ = await link.send("ClearAll", gen=gen)
                                if ok_clr:
                                    state["shown"].clear()
                                    state["sent"].clear()
                                    state["panel_pos_cache"].clear()
                                    state["follow_last_sent"].clear()
                                    sent_evidence.invalidate()
                                    state["values_revision"] += 1
                                    s["selection"], s["base"] = [], None
                                    cleared_programmer = True
                                    poll_wake.set()
                                    dmx_wake.set()
                    save_extra = await maybe_save_show_after_write(action, gen)
                await broadcast(config_msg())
                await broadcast(status_msg())
                if cleared_programmer:
                    await broadcast(scenes_msg())
                    await broadcast(shown_msg())
                return {"ok": False, "a": a, "err": label_error, **save_extra} if label_error else {"ok": True, "a": a, **save_extra}
            if a == "scenes_import":
                async with action_lock:
                    if state["loading"]:
                        raise ActionError("идёт загрузка шоу", code="show_loading")
                    gen = link._gen
                    await require_import_show()
                    if gen != link._gen:
                        state["read_freshness"]["scenes"] = False
                        raise ActionError("чтение сцен отменено: изменилось соединение; повторите чтение явно")
                    context = offer_context()
                    scenes, added, unrecognised = await read_scenes(context)
                    require_scene_context(context)
                    if scenes != cfg["scenes"]:
                        save_working_plan({**cfg, "attrs": original_attrs, "scenes": scenes})
                        cfg["scenes"] = scenes
                    state["read_freshness"]["scenes"] = unrecognised == 0
                    await broadcast(status_msg())
                await broadcast(config_msg())
                return {"ok": True, "a": a, "added": added, "unrecognised": unrecognised, "total": len(cfg["scenes"]), "switched": None}
            if a in ("scene_rename", "scene_delete"):
                async with action_lock:
                    if state["loading"]:
                        raise ActionError("идёт загрузка шоу", code="show_loading")
                    scene = find(cfg["scenes"], action.get("id"))
                    is_local_scene = scene.get("storage") == "local" or not scene.get("exec")
                    if a == "scene_rename":
                        label = parse_label(action)
                        if '"' in label:
                            raise ActionError("в имени нельзя кавычки")
                        if not is_local_scene:
                            if safety.get("protect_desk") is True:
                                raise ActionError("заблокировано режимом «Не трогать grandMA2» (protect_desk)", code="protect_desk")
                            await confirm_write_show(link._gen)
                            ok, reply = await link.send(f'Label Executor {scene["exec"]} "{label}"')
                            if not ok:
                                raise ActionError(reply.strip() or "ошибка пульта")
                            state["show_dirty"] = True
                        scenes = [{**s, "label": label, "named": True} if s is scene else s for s in cfg["scenes"]]
                    else:  # desk: true also deletes the executor on the console (owner 2026-10-21), else only the panel forgets it
                        await stop_before_delete(scene)
                        if action.get("desk") is True and not is_local_scene:
                            if safety.get("protect_desk") is True:
                                raise ActionError("заблокировано режимом «Не трогать grandMA2» (protect_desk)", code="protect_desk")
                            await confirm_write_show(link._gen)
                            if mode not in ("full", "store"):
                                raise ActionError(f"удаление на пульте заблокировано в режиме {mode}")
                            await delete_desk_executor(scene, link._gen)
                        scenes = [s for s in cfg["scenes"] if s is not scene]
                        scene_levels.pop(scene["id"], None)
                        local_running_scenes().discard(scene["id"])
                    save_working_plan({**cfg, "attrs": original_attrs, "scenes": scenes})
                    cfg["scenes"] = scenes
                await broadcast(config_msg())
                await broadcast(scenes_msg())
                await broadcast(status_msg())
                return {"ok": True, "a": a}
            if a == "scenes_delete_batch":
                ids = action.get("ids")
                if not isinstance(ids, list) or not ids or len(ids) > 500 or any(not isinstance(i, str) or not i for i in ids):
                    raise ActionError("ids: нужен непустой список идентификаторов сцен (до 500)")
                id_set = set(ids)
                desk = action.get("desk") is True
                deleted = []
                async with action_lock:
                    if state["loading"]:
                        raise ActionError("идёт загрузка шоу", code="show_loading")
                    targets_to_delete = [sc for sc in cfg["scenes"] if sc["id"] in id_set]
                    gen = link._gen
                    if desk:
                        if safety.get("protect_desk") is True:
                            raise ActionError("заблокировано режимом «Не трогать grandMA2» (protect_desk)", code="protect_desk")
                        await confirm_write_show(gen)
                        if mode not in ("full", "store"):
                            raise ActionError(f"удаление на пульте заблокировано в режиме {mode}")
                    error = None
                    for sc in targets_to_delete:
                        try:
                            await stop_before_delete(sc)
                            if desk and sc.get("storage") != "local" and sc.get("exec"):
                                await delete_desk_executor(sc, gen)
                            deleted.append(sc["id"])
                        except ActionError as exc:
                            error = exc
                            break
                    if error and not deleted:
                        raise error
                    deleted_ids = set(deleted)
                    scenes = [sc for sc in cfg["scenes"] if sc["id"] not in deleted_ids]
                    loc_run = local_running_scenes()
                    for sid in deleted:
                        scene_levels.pop(sid, None)
                        loc_run.discard(sid)
                    save_working_plan({**cfg, "attrs": original_attrs, "scenes": scenes})
                    cfg["scenes"] = scenes
                await broadcast(config_msg())
                await broadcast(scenes_msg())
                await broadcast(status_msg())
                if error:
                    raise error
                return {"ok": True, "a": a, "deleted": deleted}
            if a in ("layout_save", "hall_save", "fixture_flag"):
                async with action_lock:
                    if state["loading"]:
                        raise ActionError("идёт загрузка шоу", code="show_loading")
                    if a == "layout_save":
                        layout_save(action)
                    else:
                        if a == "hall_save":
                            changes = {"hall": validate_hall(action.get("hall"))}
                        else:
                            # service: not dimmed by the highlight; moves: the operator marks a head (the 3.9 export has no attribute names)
                            fid = action.get("id")
                            flags = {k: action[k] for k in ("service", "moves", "rot", "flip_pan", "flip_tilt", "dmx_invert_pan", "dmx_invert_tilt", "icon", "z") if k in action}
                            same_type = action.get("same_type", False)
                            if type(fid) is not int or len(flags) != 1 or type(same_type) is not bool or (same_type and "moves" not in flags):
                                raise ActionError("fixture_flag: нужен id прибора и один флаг: service, moves, flip_pan, flip_tilt, dmx_invert_pan, dmx_invert_tilt, rot, z или icon (same_type только с moves)")
                            for k, v in list(flags.items()):
                                if k == "z":
                                    flags[k] = validate_height_z(v)
                                elif k == "rot":
                                    if v is not None and (isinstance(v, bool) or type(v) not in (int, float) or not -360 <= v <= 360):
                                        raise ActionError("fixture_flag: rot должен быть числом −360…360 или null")
                                elif k == "icon":
                                    if v not in ("par", "bar", "head", "fresnel", "profile", "washer", "generic"):
                                        raise ActionError("fixture_flag: неверная иконка прибора")
                                elif type(v) is not bool:
                                    raise ActionError("fixture_flag: нужен bool для флага прибора")
                            kind = find(cfg["fixtures"], fid).get("type")
                            hit = lambda f: f["id"] == fid or (same_type and kind and f.get("type") == kind)
                            changes = {"fixtures": [{k: v for k, v in {**f, **flags}.items() if (k != "moves_auto" or "moves" not in flags) and (k not in ("rot", "z") or v is not None)} if hit(f) else f
                                                    for f in cfg["fixtures"]]}
                        save_working_plan({**cfg, "attrs": original_attrs, **changes})
                        cfg.update(changes)
                await broadcast(config_msg())
                if a == "fixture_flag":
                    await broadcast(status_msg())
                return {"ok": True, "a": a}
            if a == "plan_copy":
                async with action_lock:
                    changes, copied, groups, skipped = plan_copy(action)
                    save_working_plan({**cfg, "attrs": original_attrs, **changes})
                    cfg.update(changes)
                await broadcast(config_msg())
                return {"ok": True, "a": a, "copied": copied, "groups": groups, "skipped": skipped[:50]}
            if a in ("rdm_list", "rdm_identify", "patch_plan", "patch_apply"):
                return await patch_action(a, action)
            if a == "fixtures_fetch":
                if safety["allow_fixture_read"] is not True:
                    raise ActionError("получение приборов заблокировано: allow_fixture_read", code="safety_denied")
                async with action_lock:
                    if state["loading"]:
                        raise ActionError("идёт загрузка шоу", code="show_loading")
                    await require_import_show()
                    result = await fetch_fixtures()
                    if result.get("ok"):
                        state["recovering"] = False
                        state.pop("recovery_error", None)
                await broadcast(status_msg())
                await broadcast(config_msg())
                return {**result, "a": a, "switched": None}
            blackout_denial = blackout_block() if a == "blackout" else None
            exec_meta = {}
            err = await execute(a, action, s, [], ticket=intent_ticket, skipped_off=skipped_off, result_meta=exec_meta)
            if not err and a == "scene_go" and capture and len(captured["execs"]) < 3:  # a running scene's row: the status word is a guess
                exec_ = find(cfg["scenes"], action["id"])["exec"]
                if exec_ not in captured["execs"]:
                    captured["execs"].add(exec_)
                    spawn_capture([f"List Executor {exec_}"], f"после Go сцены {exec_}")
        except (ActionError, ValueError) as e:
            err = str(e)
            if isinstance(e, ActionError) and e.code:
                error_fields = {"code": e.code, "params": e.params or {}}
            elif isinstance(e, ValueError) and a == "show_open_plan":
                error_fields = {"code": "plan_io"}
        except OSError as e:
            log.error("config save failed: %s", e)
            err = "не удалось сохранить конфиг"
            error_fields = {"code": "plan_io"}
        for old_op in cancelled_ops:
            await finish_operation(old_op, {"ok": False, "err": "отменено затемнением"})
        warnings = {"skipped_off": [{"executor": ex, "reason": reason} for ex, reason in skipped_off.items()]} if skipped_off else {}
        if err:
            log.warning("%s rejected: %s", a, err)
            if blackout_denial and err == blackout_denial["message"]:
                return refusal(a, blackout_denial)
            return {"ok": False, "a": a, "err": err, **error_fields, **warnings}
        extra = {"moved": exec_meta.get("moved", []), "uncalibrated": exec_meta.get("uncalibrated", [])} if a == "focus_marker_go" else {}
        return {"ok": True, "a": a, **extra, **warnings}

    def on_result(entry):
        if op := operation.get():
            # Read replies do not establish that any mutation has succeeded.
            if entry.get("status") == "unknown" or not re.match(r"^(?:List|Get|Lua |cd |CD )", entry.get("cmd", "")):
                op["evidence"].append(entry["status"])
        app.state.last_send = time.monotonic()
        if not re.match(r"^(?:List|Get|Lua |cd |CD )", entry.get("cmd", "")):
            app.state.last_write = app.state.last_send
        if entry.get("status") in ("sent", "unknown") and re.match(
            r"^(?:Store|StoreLook|Copy|Delete|Label|Import|StepFade|Assign\s+(?:Executor|Cue|Fixture))\b",
            entry.get("cmd", ""),
            re.I,
        ):
            if not state.get("show_dirty"):
                state["show_dirty"] = True
                spawn_broadcast(status_msg())
        if entry.get("status") == "unknown":
            invalidate_evidence()
        spawn_broadcast({"last": entry})

    async def maybe_save_show_after_write(action, gen):
        state["show_dirty"] = True
        if action.get("save_show") is True and safety["allow_show_save"] is True:
            save_timeout = max(link.timeout, 8.0) if link.timeout >= 1.0 else link.timeout
            ok_s, rep_s = await link.send("SaveShow", gen=gen, timeout=save_timeout)
            if ok_s:
                state["show_dirty"] = False
                return {"show_saved": True}
            return {"show_saved": False, "save_warning": rep_s.strip() or "SaveShow не выполнен"}
        return {}

    link = MA2Link(ma2["host"], ma2["port"], ma2["user"], password, on_state, guard, ma2["require_prompt"],
                   re.compile(ma2["prompt_regex"].encode()) if ma2.get("prompt_regex") else PROMPT,
                   re.compile(ma2["login_ok_regex"]) if ma2.get("login_ok_regex") else LOGIN_OK,
                   float(ma2.get("timeout", 4)), on_result, on_phase=lambda: spawn_broadcast(status_msg()),
                   manual_only=HALL_TRIAL)

    # RDM discovery (spec, «Поиск RDM»): one coordinator owns the exact global On/Off lines and the state read.
    # Journal next to config: survives reload/restart, so an unconfirmed Off stays visible to every client.
    def rdm_busy():
        # Queued/fade operations (retain) outlive their action: only running ones must block the search.
        # The rdm_* action itself is running: it must not block its own prepare/start/check.
        own = {id(op) for op in active_operations.values() if op.get("a", "").startswith("rdm_")}
        return bool(state["loading"] or state.get("show_file_active")
                    or any(id(op) not in own and not op.get("finished") and op.get("stage") != "queued"
                           for op in active_operations.values()))

    rdm = rdm_search.RDMSearch(link, action_lock, Path(config_path).parent / "rdm-search.json",
                               allowed=lambda: safety["allow_rdm"] is True,
                               context=lambda: (link._gen, link._stop_epoch, *offer_context()),
                               notify=lambda: spawn_broadcast(status_msg()),
                               busy=rdm_busy)
    rdm_shutdown = rdm.shutdown  # lifespan's finally calls it: the window gets its bounded finishing attempt

    class ProtocolThrottle(Throttle):
        def clear(self):
            pending = list(self._pending.values())
            super().clear()
            for intent in pending:
                op = intent.get("operation")
                if op and not op.get("deferred"):
                    task = asyncio.create_task(finish_operation(op, {"ok": False, "err": "передача отменена до отправки"}))
                    bg.add(task)
                    task.add_done_callback(bg.discard)

    throttle = ProtocolThrottle(rate_hz, throttled)
    diagnostic_uploader = diagnostic_upload.Uploader(Path(config_path).parent / "diag" / "upload-state.json",
                                                      settings_path.parent / "diagnostic-upload.json")

    @asynccontextmanager
    async def lifespan(app):
        log.addHandler(diag_handler)
        tasks = []
        try:
            if mock:
                app.state.mock = await start_mock(0, ma2["user"], export_dir)  # never the real console: a free local port
                link.host, link.port = "127.0.0.1", app.state.mock.port
                if app.state.mock.simulation is None:
                    app.state.mock.configure_simulation(cfg)
                tasks.append(asyncio.create_task(poll_simulation()))
            tasks += [asyncio.create_task(browser_update.watch_orphan(app, HERE)), asyncio.create_task(link.run()), asyncio.create_task(throttle.run()), asyncio.create_task(highlight_lease()), asyncio.create_task(poll_flash_watchdog()), asyncio.create_task(expire_evidence())]
            tasks.append(asyncio.create_task(diagnostic_uploader.run()))
            if poll_seconds:
                tasks.append(asyncio.create_task(poll_running()))
            if dmx_seconds:
                tasks.append(asyncio.create_task(poll_dmx()))
            elif safety["allow_fixture_read"]:
                tasks.append(asyncio.create_task(poll_types()))
            yield
        finally:
            await rdm_shutdown()
            tasks.extend(bg)
            for t in tasks:
                t.cancel()
            link.close()
            await asyncio.gather(*tasks, return_exceptions=True)
            if workspace := getattr(app.state, 'show_files_workspace', None):
                workspace.cleanup()
            log.removeHandler(diag_handler)

    secrets = {password, load_secret(settings_path.parent)} - {""}

    def mask(text):
        return redact(text, secrets | {link.password})

    def safe_data(value):
        # Mask strings before serialising, including quotes/newlines in passwords.
        if isinstance(value, str):
            return mask(value)
        if isinstance(value, dict):
            return {mask(k): safe_data(v) for k, v in value.items()}
        if isinstance(value, list):
            return [safe_data(v) for v in value]
        return value

    errors = deque(maxlen=100)

    class DiagnosticHandler(logging.Handler):
        def emit(self, record):
            msg = mask(self.format(record))
            hint = next((advice for pattern, advice in DIAG_HINTS if re.search(pattern, msg, re.I)), "")
            errors.append({"t": time.strftime("%Y-%m-%d %H:%M:%S", time.localtime(record.created)),
                           "level": record.levelname, "msg": msg, "hint": hint})

    diag_handler = DiagnosticHandler(level=logging.WARNING)
    app = FastAPI(lifespan=lifespan)
    app.state.updating = bool(os.environ.get('MA2_UPDATE_ID'))
    app.state.update_hold = os.environ.get('MA2_UPDATE_ID')
    app.state.active_actions = 0
    app.state.active_http = 0
    app.state.last_action = -1e9
    app.state.instance = token_urlsafe(18)

    def updating():
        if app.state.updating and app.state.update_hold:
            from . import browser_update
            current = browser_update.status(HERE)
            if current.get('id') == app.state.update_hold and current['phase'] in browser_update.TERMINAL:
                app.state.updating = False
        return app.state.updating

    def update_block():
        if updating():
            return reason("updating", "идёт обновление программы")

    link.admission = lambda: not updating()

    def update_busy():
        return (updating() or action_lock.locked() or link._lock.locked()
                or app.state.active_actions or app.state.active_http or active_operations or rdm.active or throttle._pending or throttle.fades
                or any(not task.done() and not queue.empty() for task, queue in ws_workers.items())
                or any(not task.done() and task not in ws_workers for task in bg)
                or state['loading'] or state.get('background_type_read')
                or highlight['state'] != 'idle' or time.monotonic() - app.state.last_action < 10
                or time.monotonic() - getattr(app.state, 'last_send', -1e9) < 10)

    def restart_busy():
        # Unlike installation, restart needs no ten-second quiet window after
        # completed work. Periodic reads otherwise keep last_send fresh forever.
        if updating():
            return "идёт обновление или уже принят перезапуск"
        if rdm.active:
            return "выполняется поиск RDM"
        if highlight['state'] != 'idle':
            return "активна подсветка Highlight; сначала выключите её"
        if state['loading']:
            return "загружается шоу"
        if state.get('background_type_read'):
            return "читаются типы приборов"
        if active_operations:
            names = sorted({HISTORY_NAMES.get(op['a'], op['a']) for op in active_operations.values()})
            return "не завершена операция: " + ", ".join(names)
        if throttle._pending or throttle.fades:
            return "не завершена очередь команд или плавный переход"
        if any(not task.done() and not queue.empty() for task, queue in ws_workers.items()):
            return "в очереди ожидают действия панели"
        if app.state.active_actions:
            return "выполняется действие панели"
        if app.state.active_http:
            return "выполняется HTTP-операция (сохранение или импорт)"
        if action_lock.locked() or link._lock.locked():
            return "выполняется обмен с MA2; ожидается завершение команды или чтения"
        if any(not task.done() and task not in ws_workers for task in bg):
            return "завершается фоновая операция моста"
        quiet = time.monotonic() - getattr(app.state, 'last_write', -1e9)
        if quiet < 10:
            return f"ожидание после команды MA2: ещё {max(1, int(10 - quiet + .999))} с"
        return ""

    async def update_gate(*, restart=False):
        if (restart_busy() if restart else update_busy()):
            return False
        # No await between checking admitted work and closing the physical send gate.
        app.state.updating = True
        return True

    def update_reopen():
        app.state.updating = False
        app.state.update_hold = None

    def update_stop():
        app.state.exit_code = 0  # code 3 would let start.bat race the external updater
        app.state.server.should_exit = True


    async def perform_action_inner(ws, text):
        try:
            a = json.loads(text).get("a")
        except (ValueError, AttributeError):
            a = None
        try:
            reply = await handle(ws, text)
        except Exception:  # one bad message must not kill the panel's connection
            log.exception("action failed: %.200s", text)
            reply = {"ok": False, "err": "внутренняя ошибка моста"}
        if isinstance(a, str) and a in {"scene_create", "store_scene", "scene_delete", "scene_kind_set", "scene_reorder", "chaser_create", "chaser_update", "chaser_generate", "chaser_draft_commit", "show_load", "show_new", "scenes_import"}:
            confirmed_scene_execs.clear()
            scene_cache_revision[0] += 1
        if isinstance(a, str) and a not in SLIDERS and reply and reply.get("ok"):
            op = operation.get() or {}
            changed = op.get("history_before", {})
            if a == "undo" and changed:
                target = next((e for e in history if e["n"] == json.loads(text).get("n")), None)
                add_history(a, "Откат: " + (target["what"] if target else "?"), "config", changed, context=op.get("history_context"))
            elif changed or a in HISTORY_DESK:
                what = HISTORY_NAMES.get(a, a)
                if a in HISTORY_DESK or (a == "scene_delete" and json.loads(text).get("desk") is True):
                    add_history(a, what + (" (на пульте: панель не откатывает)" if a not in ("scene_go", "scene_off", "blackout", "page_go") else ""))
                else:
                    add_history(a, what, "config", changed, context=op.get("history_context"))
        if op := operation.get():
            if reply is None or op.get("deferred"):
                # The throttle or delayed transition owns the terminal response, not this admission stage.
                return
            reply = operation_reply(op, reply)
            if op["a"] in config_writes and ws in sessions and op.get("result_revision") and (reply.get("ok") or op.get("local_changed")):
                # A refused desk write may still refresh this request's own read-back metadata.
                # Never advance to a later revision published by another client during broadcast.
                sessions[ws]["legacy_revision"] = op["result_legacy_revision"]
        record(ws, text, reply)
        try:
            if reply and ws in clients:
                await ws.send_json(reply)
        except (WebSocketDisconnect, RuntimeError):
            pass
        if (not mock and reply and not reply.get("ok")
                and reply.get("code") not in ("disconnected", "halted", "action_blocked", "plan_revision")
                and getattr(app.state, "auto_diag_report", None)):
            async def report_safely():
                try:
                    await app.state.auto_diag_report(f"{a or 'action'}:{reply.get('code') or 'error'}")
                except Exception:
                    log.exception("automatic diagnostic report failed")
            try:
                task = asyncio.create_task(report_safely())
                bg.add(task)
                task.add_done_callback(bg.discard)
            except Exception:
                log.exception("automatic diagnostic scheduling failed")
    def operation_reply(op, reply):
        evidence = op["evidence"]
        outcome = ("unknown" if "unknown" in evidence or (op["a"] == "show_load" and state["show_load"].get("state") == "unknown") else
                   "completed" if reply.get("ok") else
                   "partial" if "sent" in evidence or op.get("local_changed") else "failed")
        if not reply.get("ok") or outcome == "unknown":
            err = reply.get("err")
            why = reply.get("reason") or {}
            if outcome == "unknown" or err == UNKNOWN:
                code = "command_unknown"
            elif op.get("conflict"):
                code = "plan_revision"
            else:
                code = reply.get("code") or why.get("code")
                if not code:
                    code = {NO_LINK: "disconnected", HALTED: "halted", STALE: "action_blocked"}.get(err if isinstance(err, str) else None)
                code = code or ("command_partial" if outcome == "partial" else "action_failed")
            params = reply.get("params") or why.get("params")
            reply = {**reply, "code": code, "params": safe_data(params) if params else {}}
            if isinstance(err, str):
                reply["err"] = mask(err)
        if op["id"] is None:
            return reply
        return {**reply, "a": op["a"], "request_id": op["id"], "outcome": outcome,
                "command_evidence": list(evidence),
                **({"config_revision": op["result_revision"]} if op.get("result_revision") else {}),
                **({"conflict": True, "config_revision": revision_token()} if op.get("conflict") else {})}

    async def finish_operation(op, reply):
        if op.get("finished"):
            return
        op["finished"] = True
        for previous in op.get("coalesced", []):
            previous["evidence"].extend(op["evidence"])
            await finish_operation(previous, reply)
        active_operations.pop(op["key"], None)
        if op["ws"] in clients and op["id"] is not None:
            try:
                await op["ws"].send_json(operation_reply(op, reply))
            except (WebSocketDisconnect, RuntimeError):
                pass
        if op["id"] is not None:
            await broadcast(status_msg())

    async def perform_action(ws, text, received_blackout=None):
        try:
            action = json.loads(text)
        except ValueError:
            action = {}
        if not isinstance(action, dict):
            action = {}
        action_name = action.get("a") if isinstance(action.get("a"), str) else None
        rid = action.get("request_id")
        if "request_id" in action and (not isinstance(rid, str) or not 1 <= len(rid) <= 100):
            await ws.send_json({"ok": False, "a": action_name, "request_id": None,
                                "outcome": "failed", "command_evidence": [], **failure("request_id: нужна строка длиной 1–100")})
            return
        session = sessions.get(ws)
        if session is None:
            return
        if rid is not None:
            if "request_window" not in session:
                session["request_window"] = RequestWindow()
            if not session["request_window"].accept(rid):
                await ws.send_json({"ok": False, "a": action_name, "request_id": rid,
                                    "outcome": "failed", "command_evidence": [], **failure("request_id уже использован; повтор не отправлен", "action_blocked")})
                return
        op = {"id": rid, "a": action_name, "evidence": [], "ws": ws, "key": uuid.uuid4().hex,
              "received_blackout": received_blackout,
              "legacy_config": rid is None and "config_revision" not in action,
              "revision": action.get("config_revision", session["legacy_revision"] if rid is None else None)}
        token = operation.set(op)
        active_operations[op["key"]] = op
        # Reserve blackout in handle() before the first await.
        if rid is not None and action_name != "blackout":
            await broadcast(status_msg())
        try:
            if why := update_block():
                await ws.send_json(operation_reply(op, refusal(action_name, why)))
            else:
                await perform_action_inner(ws, text)
        finally:
            if not op.get("retain"):
                active_operations.pop(op["key"], None)
                if rid is not None:
                    await broadcast(status_msg())
            operation.reset(token)

    async def handle_load(ws, text, received_blackout=None):
        app.state.active_actions += 1
        app.state.last_action = time.monotonic()
        try:
            await perform_action(ws, text, received_blackout)
        finally:
            app.state.active_actions -= 1

    @app.websocket("/ws")
    async def ws_endpoint(ws: WebSocket):
        await serve_ws(ws, simple=False)

    async def simple_ws_endpoint(ws: WebSocket):
        await serve_ws(ws, simple=True)

    async def serve_ws(ws: WebSocket, simple: bool):
        origin = ws.headers.get("origin")
        if origin and urlsplit(origin).netloc != ws.headers.get("host"):  # a web page on another site must not drive the lights
            await ws.close(code=1008)
            return
        await ws.accept()
        clients.add(ws)
        sessions[ws] = {"selection": [], "base": None, "simple": simple, "legacy_revision": config_revision()}
        queue = asyncio.Queue()

        async def worker():
            while (item := await queue.get()) is not None and ws in clients:
                await handle_load(ws, *item)

        def spawn(coro):
            task = asyncio.create_task(coro)
            bg.add(task)
            task.add_done_callback(bg.discard)
            return task

        # Keep workers in bg for shutdown, but an empty waiting queue is not work.
        task = spawn(worker())  # not cancelled on disconnect: an admitted line finishes
        ws_workers[task] = queue
        task.add_done_callback(lambda done: ws_workers.pop(done, None))
        try:
            for msg in (status_msg(), config_msg()) if simple else (status_msg(), config_msg(), shown_msg(), history_msg()):
                await ws.send_json(session_msg(ws, msg))
            await ws.send_json(scenes_msg())
            if not simple:
                await ws.send_json({"chaser_draft": chaser_draft_public()})
            while True:
                text = await ws.receive_text()
                try:
                    a = json.loads(text).get("a")
                except (ValueError, AttributeError):
                    a = None
                if a == "halt":
                    await handle_load(ws, text)
                elif a == "show_load":
                    spawn(handle_load(ws, text))
                else:
                    # Bind the toggle to the phase at receipt, even behind a busy socket worker.
                    received = (state["blackout_epoch"], blackout.state["phase"],
                                bool(state.get("blackout_in_flight"))) if a == "blackout" else None
                    queue.put_nowait((text, received))
        except WebSocketDisconnect:
            pass
        finally:
            queue.put_nowait(None)
            clients.discard(ws)
            for key, op in list(active_operations.items()):
                if op["ws"] is ws and op.get("stage") == "queued":
                    active_operations.pop(key, None)
            session = sessions.pop(ws, None)
            if session and (job := session.get("scene_search")):
                job["cancelled"] = True
            if highlight.get("owner") is ws:
                # Retain cleanup beyond the WebSocket's cancellation scope.
                task = asyncio.create_task(highlight_disconnect(ws))
                bg.add(task)
                task.add_done_callback(bg.discard)
            if any(entry.get("ws") is ws for entry in active_flashes.values()):
                ftask = asyncio.create_task(flash_disconnect(ws))
                bg.add(ftask)
                ftask.add_done_callback(bg.discard)

    files = exports.bind(link, ma2, export_dir, export_extra, state, config_path, safe_data)
    export_folders, listing, save_diag_json, export_type, export_once, run_export_probe = (
        files.export_folders, files.listing, files.save_diag_json, files.export_type, files.export_once, files.run_export_probe)
    layout_write_dir, layout_xml_files, read_layout_xml_file, write_layout_xml_file, sanitize_layout_stem, check_layout_slot_empty, import_layout_to_ma2 = (
        files.layout_write_dir, files.layout_xml_files, files.read_layout_xml_file, files.write_layout_xml_file,
        files.sanitize_layout_stem, files.check_layout_slot_empty, files.import_layout_to_ma2)

    def layout_templates_dir():
        folder = Path(config_path).parent / "layout_templates"
        folder.mkdir(exist_ok=True)
        return folder

    def save_layout_template(xml_text: str) -> str:
        import hashlib
        digest = hashlib.sha256(xml_text.encode("utf-8")).hexdigest()[:24]
        name = f"layout-{digest}.xml"
        (layout_templates_dir() / name).write_text(xml_text, encoding="utf-8")
        return name

    def load_layout_template(meta: dict | None) -> str | None:
        if not isinstance(meta, dict):
            return None
        name = meta.get("template_file")
        if not isinstance(name, str) or Path(name).name != name or not name.endswith(".xml"):
            return None
        path = layout_templates_dir() / name
        if not path.is_file():
            return None
        return path.read_text(encoding="utf-8-sig")

    register_api(app, SimpleNamespace(**locals(), HERE=HERE), lambda request: is_loopback(request))  # looked up per call: tests patch bridge.is_loopback
    from . import show_transfer
    show_transfer.register(app, SimpleNamespace(**locals()))
    from . import onboarding
    onboarding.register(app, {**(settings or {}), 'port': (settings or {}).get('port', cfg.get('port', 8080))},
                        link, lambda request: is_loopback(request), lambda: local_addresses(), mock=mock)

    @app.middleware("http")
    async def no_cache(request, call_next):  # tablets revalidate, so a panel update shows on the next reload
        mutation = request.method not in ('GET', 'HEAD', 'OPTIONS') and not request.url.path.startswith('/api/update/')
        if mutation and updating():
            from fastapi.responses import JSONResponse
            return JSONResponse({'ok': False, 'err': 'идёт обновление программы'}, status_code=409)
        tracked_mutation = mutation and request.url.path not in ('/api/restart', '/api/mode')
        if tracked_mutation:
            app.state.active_http += 1
            app.state.last_action = time.monotonic()
        try:
            response = await call_next(request)
        finally:
            if tracked_mutation:
                app.state.active_http -= 1
        response.headers.setdefault("Cache-Control", "no-cache")
        return response

    simple_app = FastAPI(docs_url=None, redoc_url=None, openapi_url=None)
    simple_app.add_api_websocket_route("/ws", simple_ws_endpoint)

    @simple_app.get("/")
    async def simple_index():
        return FileResponse(HERE / "static" / "simple.html", headers={"Cache-Control": "no-cache"})

    @simple_app.get("/style.css")
    async def simple_style():
        return FileResponse(HERE / "static" / "style.css", media_type="text/css", headers={"Cache-Control": "no-cache"})

    @simple_app.get("/simple.js")
    async def simple_script():
        return FileResponse(HERE / "static" / "simple.js", media_type="text/javascript", headers={"Cache-Control": "no-cache"})

    @simple_app.get("/command-feedback.js")
    async def simple_feedback_script():
        return FileResponse(HERE / "static" / "command-feedback.js", media_type="text/javascript", headers={"Cache-Control": "no-cache"})

    @simple_app.get('/api/update/health')
    def simple_health():
        return update_health()

    from . import browser_update
    def update_health():
        from . import update
        return {'version': update.version(HERE), 'pid': os.getpid(), 'instance': app.state.instance,
                'operation': os.environ.get('MA2_UPDATE_ID', '')}

    browser_update.register(app, HERE, is_loopback, update_gate, update_reopen, update_stop,
                            update_health, lambda: getattr(app.state, 'update_launch', None), update_busy,
                            settings_path=settings_path)
    app.state.simple_app = simple_app
    if (HERE / "static/luma/index.html").is_file():
        @app.get("/")
        @app.get("/luma/")
        async def luma_home():
            return FileResponse(HERE / "static" / "luma" / "index.html",
                                headers={"Cache-Control": "no-cache"})

    @app.get("/api/actions")
    async def api_actions(midi_only: str = ""):
        return {"ok": True, "driver": "ma2",
                "actions": list_action_specs(driver="ma2", midi_only=midi_only in {"1", "true"})}

    app.mount("/", StaticFiles(directory=HERE / "static", html=True))
    return app


async def probe(cfg: dict, settings: dict | None = None, password: str = "") -> None:
    """Send read-only commands and write the raw replies to probe.txt: the replies are the formats to check in the hall."""
    m = {**DEFAULT_MA2, **cfg.get("ma2", {}), **(settings or {}).get("ma2", {})}
    link = MA2Link(m["host"], m["port"], m["user"], password or m.get("password", ""), lambda state: None,
                   make_guard({**effective_safety(settings or {}), "mode": "test", "allowed_fixtures": [], "allowed_scenes": []}),
                   m["require_prompt"],
                   re.compile(m["prompt_regex"].encode()) if m.get("prompt_regex") else PROMPT,
                   re.compile(m["login_ok_regex"]) if m.get("login_ok_regex") else LOGIN_OK,
                   float(m.get("timeout", 2)))
    task = asyncio.create_task(link.run())
    for _ in range(100):
        if link.ready or link.state == "login_failed":
            break
        await asyncio.sleep(0.1)
    out = [f"ma2 state: {link.state}"]
    if link.ready:
        for cmd in PROBE_COMMANDS:
            ok, reply = await link.send(cmd)
            out.append(f"### {cmd}  (ok={ok})\n{reply!r}\n{reply}")
    task.cancel()
    link.close()
    (_data_dir() / "probe.txt").write_text("\n".join(out), encoding="utf-8")
    print("\n".join(out[:1]), "-> probe.txt")


def backup_config(path: str, keep: int = 7) -> None:
    """One copy of config.json per day in backups/, the last `keep` days."""
    src = Path(path)
    folder = _data_dir() / "backups"
    folder.mkdir(exist_ok=True)
    today = folder / f"config-{time.strftime('%Y%m%d')}.json"
    if src.exists() and not today.exists():
        shutil.copy(src, today)
    for old in sorted(folder.glob("config-*.json"))[:-keep]:
        old.unlink()


def local_addresses() -> list[str]:
    try:
        return sorted({i[4][0] for i in socket.getaddrinfo(socket.gethostname(), None, socket.AF_INET)})
    except OSError:
        return []


def check(cfg: dict, settings: dict, password: str) -> None:
    """Read nothing from the console: only prints the settings and tests that the Telnet port accepts a connection."""
    m = {**DEFAULT_MA2, **cfg.get("ma2", {}), **settings.get("ma2", {})}
    safety = effective_safety(settings)
    mine = local_addresses()
    print(f"Адреса этого компьютера: {', '.join(mine) or 'не определены'}")
    print(f"Пульт (Telnet): {m['host']}:{m['port']}, пользователь {m['user']!r}, пароль {'задан' if password else 'НЕ задан (пусто)'}")
    if m["host"] not in mine and m["host"] not in ("127.0.0.1", "localhost"):
        print(f"ВНИМАНИЕ: адреса {m['host']} нет среди адресов этого компьютера. Если MA2 стоит на этом ПК, адрес сменился: "
              f"поправьте ma2.host в settings.json (или поставьте 127.0.0.1).")
    try:
        with socket.create_connection((m["host"], m["port"]), timeout=3):
            print("Порт Telnet принимает соединение (вход в пульт не выполнялся, команды не отправлялись).")
    except OSError as e:
        print(f"Порт Telnet недоступен: {e}. Включён ли Telnet Remote на пульте и верен ли ma2.host в settings.json?")
    print(f"Панель: {settings.get('bind', '127.0.0.1')}:{settings.get('port', cfg.get('port', 8080))}")
    print(f"Режим защиты: {safety['mode']}; разрешены приборы {safety['allowed_fixtures'] or 'НИ ОДИН'}, "
          f"сцены {safety['allowed_scenes'] or 'НИ ОДНА'}")


def stop_running(settings: dict, cfg: dict) -> None:
    import urllib.error
    import urllib.request
    port = settings.get("port", cfg.get("port", 8080))
    req = urllib.request.Request(f"http://127.0.0.1:{port}/api/stop", method="POST", headers={"X-Stop": "1"})
    try:
        urllib.request.urlopen(req, timeout=5).read()
        print("Мост остановлен.")
    except (urllib.error.URLError, OSError):
        print("Мост не отвечает (уже остановлен?). Если окно моста ещё открыто, закройте его.")


async def open_start_page(server, port, opener=None):
    """Open only after the listener is ready; failure does not stop the bridge."""
    import webbrowser
    while not server.started:
        if server.should_exit:
            return
        await asyncio.sleep(0.1)
    try:
        path = '/' if (HERE / 'static/luma/index.html').is_file() else '/setup.html'
        await asyncio.to_thread(opener or webbrowser.open, f'http://127.0.0.1:{port}{path}')
    except Exception:
        log.warning('Не удалось открыть браузер. Откройте http://127.0.0.1:%s/setup.html', port)


def main() -> None:
    for stream in (sys.stdout, sys.stderr):  # the Windows console may be cp1251/cp866: never die on Russian text
        if stream and hasattr(stream, "reconfigure"):
            stream.reconfigure(encoding="utf-8", errors="replace")
    for ext, kind in ((".js", "text/javascript"), (".css", "text/css"), (".svg", "image/svg+xml"),
                      (".json", "application/json"), (".html", "text/html")):
        mimetypes.add_type(kind, ext)  # Windows takes types from the registry; a wrong .js type blanks the page
    base_data = _data_dir()
    p = argparse.ArgumentParser(description="MA2 panel bridge")
    p.add_argument("--config", default=str(base_data / "config.json"))
    p.add_argument("--settings", default=str(base_data / "settings.json"))
    p.add_argument("--probe", action="store_true", help="send read-only commands to MA2, save raw replies to probe.txt")
    p.add_argument("--check", action="store_true", help="print addresses and settings, test the Telnet port, send nothing")
    p.add_argument("--stop", action="store_true", help="ask a running bridge on this PC to stop")
    p.add_argument("--mock", action="store_true", help="fake MA2 on a free local port instead of the real console")
    p.add_argument("--open-browser", action="store_true", help="open the local connection wizard after HTTP startup")
    args = p.parse_args()
    if os.environ.get("LUMA_DATA_DIR"):
        base_data.mkdir(parents=True, exist_ok=True)
        if not any(arg == "--config" or arg.startswith("--config=") for arg in sys.argv[1:]):
            config = base_data / "config.json"
            if not config.exists():
                shutil.copyfile(HERE / "ma2panel/resources/config.example.json", config)
    from . import browser_update
    if HALL_TRIAL and args.mock:
        p.error("--mock отсутствует в пакете для зала")
    browser_update.recover_pending(HERE)
    logging.basicConfig(level=logging.INFO, format="%(asctime)s %(levelname)s %(message)s",
                        handlers=[RotatingFileHandler(base_data / "bridge.log", maxBytes=1_000_000, backupCount=3,
                                                      encoding="utf-8"), logging.StreamHandler()])
    cfg = load_config(args.config)
    if cfg.get("ma2", {}).get("password"):
        raise SystemExit("В config.json задан ma2.password: удалите его, пароль хранится только в secret.env (MA2_PASSWORD=...)")
    settings = load_settings(Path(args.settings))
    password = load_secret(Path(args.settings).parent)
    if args.stop:
        return stop_running(settings, cfg)
    if args.check:
        return check(cfg, settings, password)
    if args.probe:
        return asyncio.run(probe(cfg, settings, password))
    try:
        archive = legacy_archive_path(args.config, cfg)
        cfg, settings = migrate_config(args.config, args.settings, archive_path=archive)
    except (ValueError, OSError) as e:
        raise SystemExit(f"Миграция данных: {e}") from e
    port, bind = settings.get("port", cfg.get("port", 8080)), settings.get("bind", "127.0.0.1")
    simple_port = settings.get("simple_port", 8090)
    # Port 0 remains available for an ephemeral primary listener in local checks.
    try:
        validate_settings({"port": port if port != 0 else 8080, "simple_port": simple_port})
    except ValueError as e:
        raise SystemExit(f"Настройки: {e}")
    for listen_port in (port, simple_port):
        if listen_port is None:
            continue
        with socket.socket() as probe_socket:  # refuse before opening a second Telnet session
            if os.name != "nt":  # TIME_WAIT reuse; on Windows this could share a live listener
                probe_socket.setsockopt(socket.SOL_SOCKET, socket.SO_REUSEADDR, 1)
            try:
                probe_socket.bind((bind, listen_port))
            except OSError as e:
                raise SystemExit(f"Порт {listen_port} занят ({e}). Мост уже запущен? Остановите его (stop.bat) и повторите.")
    safety = effective_safety(settings)
    version_file = HERE / "VERSION"
    if not version_file.exists():
        version_file = Path(__file__).parent / "VERSION"
    log.info("старт: версия %s, режим %s, приборы %s, сцены %s, панель %s:%s, пульт %s:%s%s",
             version_file.read_text(encoding="utf-8-sig").strip() if version_file.exists() else "dev", safety["mode"], safety["allowed_fixtures"],
             safety["allowed_scenes"], bind, port, settings.get("ma2", cfg.get("ma2", {})).get("host"),
             settings.get("ma2", cfg.get("ma2", {})).get("port"), " (ИМИТАЦИЯ)" if args.mock else "")
    backup_config(args.config)
    live_luma = not args.mock and (HERE / 'static/luma/index.html').is_file()
    if not args.mock and "auto_diag_upload" not in settings:
        settings = {**settings, "auto_diag_upload": True}
    app = create_app(cfg, args.mock, args.config, settings, password, settings_path=args.settings,
                     capture=not args.mock and not live_luma, live_luma=live_luma)
    server = uvicorn.Server(uvicorn.Config(app, host=bind, port=port, log_level="info"))
    app.state.server = server
    app.state.update_launch = {'args': [a for a in sys.argv[1:] if a != '--open-browser'], 'ports': [port] + ([simple_port] if simple_port is not None else [])}
    pid = base_data / "bridge.pid"
    pid.write_text(str(os.getpid()))
    try:
        async def serve():
            install_windows_transport_recovery(asyncio.get_running_loop())
            servers = [server]
            if simple_port is not None:
                servers.append(uvicorn.Server(uvicorn.Config(app.state.simple_app, host=bind, port=simple_port,
                                                            log_level="info", lifespan="off")))
            async def run_server(current):
                try:
                    await current.serve()
                finally:
                    for other in servers:
                        other.should_exit = True
            tasks = [asyncio.create_task(run_server(current)) for current in servers]
            browser_task = None
            if args.open_browser and port and bind in ('127.0.0.1', '0.0.0.0', 'localhost'):
                browser_task = asyncio.create_task(open_start_page(server, port))
            try:
                await asyncio.gather(*tasks)
            finally:
                for current in servers:
                    current.should_exit = True
                await asyncio.gather(*tasks, return_exceptions=True)
                if browser_task:
                    browser_task.cancel()
                    await asyncio.gather(browser_task, return_exceptions=True)
        asyncio.run(serve())
        sys.exit(getattr(app.state, "exit_code", 0))
    finally:
        pid.unlink(missing_ok=True)


if __name__ == "__main__":
    main()
