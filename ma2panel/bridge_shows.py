"""Show, plan and patch operations for the bridge."""

import json
import logging
import re
import uuid
import xml.etree.ElementTree as ET
from asyncio import Lock
from collections.abc import Awaitable, Callable, Iterable
from dataclasses import dataclass
from pathlib import Path
from typing import Any

from fastapi import FastAPI, WebSocket

from . import show_files
from .commands import ActionError
from .fixtures import merge_fixtures, parse_export
from .link import HALTED, NO_LINK, MA2Link, Throttle
from .migrations import SITE_KEYS
from .rdm_search import RDMSearch
from .scenes import identify_scenes, ordered_scenes
from .show_plans import _plan_paths, auto_plan, plan_path as show_plan_path, read_plan, validate_auto_plan

log = logging.getLogger("bridge")


@dataclass
class ShowBridgeDeps:
    bridge_mod: Any
    cfg: dict[str, Any]
    state: dict[str, Any]
    config_path: str
    link: MA2Link
    broadcast: Callable[..., Awaitable[None]]
    action_lock: Lock
    active_operations: dict[str, dict[str, Any]]
    add_history: Callable[..., None]
    add_strobe_attrs: Callable[[dict[str, Any]], None]
    app: FastAPI
    bridge_epoch: str
    config_msg: Callable[[], dict[str, Any]]
    config_revision: Callable[[], int]
    export_extra: set[str]
    export_once: Callable[..., Awaitable[dict[str, Any]]]
    export_type: Callable[..., Awaitable[dict[str, Any] | None]]
    guard: Callable[[str], str | None]
    highlight: dict[str, Any]
    highlight_stuck: Callable[[str], None]
    history_msg: Callable[[], dict[str, Any]]
    identify_show: Callable[..., Awaitable[None]]
    invalidate_evidence: Callable[[], None]
    invalidate_profiles: Callable[[], None]
    invalidate_scene_offers: Callable[[], None]
    lab_group_masters: dict[str, float] | None
    ma2: dict[str, Any]
    mock: bool
    new_id: Callable[[Iterable[dict[str, Any]], str], str]
    offer_context: Callable[[], tuple[int, int, str | None, str | None]]
    rdm: RDMSearch
    reason: Callable[..., dict[str, Any]]
    refresh_attr_names: Callable[[], None]
    release_flashes: Callable[..., Awaitable[None]]
    release_highlight: Callable[..., Awaitable[None]]
    revision_token: Callable[[], str]
    safety: dict[str, Any]
    save_working_plan: Callable[..., None]
    scene_levels: dict[str, float]
    scenes_msg: Callable[[], dict[str, Any]]
    sessions: dict[WebSocket, dict[str, Any]]
    settings: dict[str, Any]
    show_file_block: Callable[[], dict[str, Any] | None]
    show_from: Callable[[str], dict[str, str | None]]
    shown_msg: Callable[[], dict[str, Any]]
    spawn_broadcast: Callable[[dict[str, Any]], None]
    status_msg: Callable[[], dict[str, Any]]
    throttle: Throttle
    type_retries: dict[str, tuple[int, float]]
    types_tried: set[str]
    update_show: Callable[[dict[str, str | None]], None]
    updating: Callable[[], bool]
    working_file: Callable[[], str | None]
    get_original_attrs: Callable[[], dict[str, Any]]
    set_original_attrs: Callable[[dict[str, Any]], None]
    get_adopted_archive: Callable[[], tuple[Path, str] | None]
    set_adopted_archive: Callable[[tuple[Path, str] | None], None]
    get_working_revision: Callable[[], str | None]


class ShowBridgeController:
    def __init__(self, deps: ShowBridgeDeps):
        self.deps = deps

    original_attrs = property(lambda self: self.deps.get_original_attrs(),
                              lambda self, value: self.deps.set_original_attrs(value))
    adopted_archive = property(lambda self: self.deps.get_adopted_archive(),
                               lambda self, value: self.deps.set_adopted_archive(value))
    working_revision = property(lambda self: self.deps.get_working_revision())

    def show_name(self, action):
        name = action.get("name")
        if not isinstance(name, str) or not name.strip() or any(ord(c) < 32 or 127 <= ord(c) <= 159 for c in name) or '"' in name:
            raise ActionError("нужно имя шоу без кавычек и управляющих символов")
        return name

    def plan_path(self, name, write=False):
        return show_plan_path(Path(self.deps.config_path).parent / "shows", name, write=write)

    def show_block(self):
        current, bound = self.deps.state["show"]["name"], self.deps.cfg.get("show")
        if not bound:
            return self.deps.reason("show_unbound", "привяжите план к шоу")
        if not current or self.deps.state["show"].get("source") != "ma2":
            return self.deps.reason("show_pending", "текущее шоу не подтверждено пультом")
        if current != bound:
            return self.deps.reason("show_mismatch", "на пульте другое шоу, откройте его план", deskShow=current, planShow=bound)

    def check_show(self):
        if why := self.show_block():
            raise ActionError(why["message"], code=why["code"], params=why.get("params"))

    async def confirm_write_show(self, gen):
        """A fresh read under action_lock before scene mutations, never auto-bind."""
        ok, reply = await self.deps.link.send("ListVar", gen=gen)
        if gen != self.deps.link._gen or not ok:
            raise ActionError("принадлежность текущему шоу не подтверждена; запись отменена", code="show_pending")
        self.deps.update_show(self.deps.show_from(reply))
        self.check_show()
        self.deps.state["last_show_check_at"] = self.deps.bridge_mod.time.monotonic()

    def import_context(self):
        return (self.deps.state["plan_epoch"], self.deps.state["show"]["name"], self.deps.link._gen, self.deps.config_revision())

    def import_xml(self, xml_text, source, file=None):
        # Each prepare replaces the previous request, even when parsing fails.
        self.deps.state.pop("pending_import", None)
        no_id = []
        found = parse_export(xml_text, no_id)
        diag = Path(self.deps.config_path).parent / "diag"
        diag.mkdir(exist_ok=True)
        (diag / "last_export.xml").write_text(xml_text, encoding="utf-8")
        fixtures = merge_fixtures(self.deps.cfg["fixtures"], found)
        ambiguous = [{"new_id": f["id"], "label": f.get("label", f"#{f['id']}"), "candidates": f["ambiguous_candidates"]}
                     for f in fixtures if "ambiguous_candidates" in f]
        if ambiguous:
            token = uuid.uuid4().hex
            self.deps.state["pending_import"] = {"source": source, "file": file, "found": found,
                                       "no_id": no_id, "request_token": token, "context": self.import_context()}
            return {"ok": False, "ambiguous": ambiguous, "request_token": token,
                    "err": "Неоднозначная перепривязка: подтвердите выбор", "no_id": no_id[:50]}
        return self.commit_import(fixtures, found, source, file, no_id)

    def confirm_import(self, action):
        state = self.deps.state
        # Caller holds action_lock. A request cannot cross plan/show/config changes.
        pending = state.get("pending_import")
        if not pending or action.get("request_token") != pending["request_token"]:
            raise ActionError("импорт устарел: получите приборы заново")
        if state["loading"] or pending["context"] != self.import_context():
            state.pop("pending_import", None)
            raise ActionError("план или шоу изменились: получите приборы заново")
        self.check_show()
        if "choices" not in action or action["choices"] is None:
            raise ActionError("нужен явный выбор для каждого прибора")
        fixtures = merge_fixtures(self.deps.cfg["fixtures"], pending["found"], choices=action["choices"])
        result = self.commit_import(fixtures, pending["found"], pending["source"], pending["file"], pending["no_id"])
        if result.get("ok") and self.deps.link.ready:
            state["recovering"] = False
            state.pop("recovery_error", None)
        return result

    def commit_import(self, fixtures, found, source, file, no_id):
        cfg = self.deps.cfg
        state = self.deps.state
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
        changes = {
            "fixtures": fixtures, "groups": groups, "ma2groups": ma2groups, "presets": presets,
            "focus_markers": focus_markers, "scenes": scenes, "dmx_map_saved": saved_maps,
            "dmx_map": {k: {**v, "stale": True} for k, v in cfg.get("dmx_map", {}).items()},
            "fixtures_read": {
                "t": self.deps.bridge_mod.time.strftime("%Y-%m-%d %H:%M:%S"),
                "source": source,
                "count": len(found),
            },
        }
        # An unbound plan takes the console's show name, so a later show switch saves it instead of dropping it.
        if not cfg.get("show") and state["show"]["name"]:
            changes["show"] = state["show"]["name"]
        self.deps.save_working_plan({**cfg, "attrs": self.original_attrs, **changes})
        cfg.update(changes)
        # Fixture numbers may now name different objects. Old extracted intents,
        # offers and Undo snapshots cannot cross a committed Patch import.
        state["plan_epoch"] += 1
        if self.deps.lab_group_masters is not None:
            self.deps.lab_group_masters.clear()
        self.deps.scene_levels.clear()
        state["panel_pos_cache"].clear()
        state["follow_last_sent"].clear()
        self.deps.invalidate_scene_offers()
        self.deps.invalidate_profiles()
        self.deps.invalidate_evidence()
        self.deps.throttle.clear()
        for session in self.deps.sessions.values():
            session["selection"] = [moved.get(i, i) for i in session["selection"] if i not in replaced and not next((f.get("missing") for f in fixtures if f["id"] == moved.get(i, i)), True)]
            session["base"] = None
        state.pop("pending_import", None)
        if file:
            state["export_file"] = file
        state["read_freshness"]["fixtures"] = source == "ma2"
        self.deps.spawn_broadcast(self.deps.status_msg())
        return {"ok": True, "added": sum(f["id"] not in old_ids for f in fixtures),
                "missing": sum(bool(f.get("missing")) for f in fixtures), "total": len(fixtures), "source": source, "file": file,
                "no_id": no_id[:50]}

    def prepare_show_plan(self, data):
        version = data.get("version", 3)
        if type(version) is not int or not 1 <= version <= 5:
            raise ActionError("неподдерживаемая версия плана шоу", code="plan_io")
        loaded = {k: v for k, v in data.items() if k not in SITE_KEYS}
        loaded["version"] = 5
        saved_attrs = loaded.get("attrs", {})
        attrs = {k: {**saved_attrs.get(k, {}), **self.deps.settings.get("attrs", {}).get(k, {})}
                 for k in saved_attrs.keys() | self.deps.settings.get("attrs", {}).keys()}
        loaded["scenes"] = identify_scenes(loaded["scenes"])
        scenes = ordered_scenes(loaded["scenes"], loaded.get("scene_order_version") == 1)
        return loaded, {**loaded, "scenes": scenes, "scene_order_version": 1, "attrs": attrs}

    def active_plan_data(self):
        return {**self.deps.cfg, "attrs": self.original_attrs}

    def accept_show_plan(self, loaded, runtime, archive):
        state = self.deps.state

        if self.deps.highlight["state"] != "idle":
            self.deps.highlight_stuck("план переключён")
        self.adopted_archive = archive
        if self.deps.lab_group_masters is not None:
            self.deps.lab_group_masters.clear()
        self.original_attrs = loaded.get("attrs", {})
        state["plan_epoch"] += 1
        self.deps.scene_levels.clear()
        state["panel_pos_cache"].clear()
        state["follow_last_sent"].clear()
        self.deps.invalidate_scene_offers()
        self.deps.cfg.clear()
        self.deps.cfg.update(runtime)
        self.deps.invalidate_profiles()
        self.deps.refresh_attr_names()
        self.deps.throttle.clear()
        for session in self.deps.sessions.values():
            session["selection"], session["base"] = [], None
        state.pop("pending_import", None)
        state["read_freshness"] = dict.fromkeys(("fixtures", "ma2", "scenes"), False)
        self.deps.invalidate_evidence()
        state["tracked"], state["page"] = True, None
        self.deps.spawn_broadcast(self.deps.history_msg())

    def plan_draft_active(self):
        return self.deps.state.get("pending_import") or any(
            s.get("editing") or s.get("plan_editing") or s.get("scene_search")
            or s.get("scene_offer", {}).get("expires", 0) > self.deps.bridge_mod.time.monotonic()
            for s in self.deps.sessions.values()
        )

    async def open_show_plan(self, name, *, create_only=False):
        target = self.plan_path(name)
        if create_only:
            if self.plan_draft_active():
                raise ActionError("сохраните или закройте черновик перед созданием плана", code="plan_draft")
            if name == self.deps.cfg.get("show") or target.exists():
                raise ActionError("план уже существует; выберите его явно", code="plan_exists")
        if self.deps.cfg.get("show"):
            old = self.plan_path(self.deps.cfg["show"], write=True)
            old.parent.mkdir(exist_ok=True)
            self.deps.bridge_mod.save_config(str(old), self.active_plan_data())
        target = self.plan_path(name)  # resolve again after saving this same show
        revision, loaded = read_plan(target)
        if loaded is not None:
            if create_only:
                raise ActionError("план уже существует; выберите его явно", code="plan_exists")
            if loaded["show"] != name or any(not isinstance(loaded.get(k), list) for k in ("fixtures", "groups", "scenes", "presets")):
                raise ActionError("неверный файл плана шоу", code="plan_io")
        else:
            loaded = {**self.active_plan_data(), "fixtures": [], "groups": [], "ma2groups": [], "ma2presets": {"colors": [], "positions": []},
                      "scenes": [], "presets": [], "focus_markers": [], "trusses": [], "pages": [], "show": name}
        loaded, runtime = self.prepare_show_plan(loaded)
        self.deps.save_working_plan(loaded)
        self.deps.state.pop("plan_selection", None)
        self.accept_show_plan(loaded, runtime, (target, revision) if revision is not None else None)
        await self.deps.broadcast(self.deps.scenes_msg())

    def plan_selection_status(self):
        name = self.deps.state["show"]["name"]
        if not self.deps.link.authenticated_socket or self.deps.state["show"]["source"] != "ma2" or not name:
            return {"state": "pending"}
        selection = self.deps.state.get("plan_selection")
        if selection and selection["name"] == name and selection["bound"] == self.deps.cfg.get("show"):
            return selection
        if name == self.deps.cfg.get("show"):
            return {"state": "matched"}
        return {"state": "operator", **self.show_block()}

    async def choose_existing_plan(self, gen, retry=False):
        link = self.deps.link
        state = self.deps.state

        name, bound = state["show"]["name"], self.deps.cfg.get("show")
        if not name or name == bound:
            return
        if retry:
            state.pop("plan_write_failure", None)
        # A reconnect alone must not retry an auto-plan write that failed.
        failure_key = (name, bound, self.deps.config_revision())
        if (failure := state.get("plan_write_failure")) and failure[0] == failure_key:
            state["plan_selection"] = failure[1]
            return
        previous = state.get("plan_selection", {})
        if previous.get("name") != name or previous.get("bound") != bound:
            state.pop("plan_selection", None)

        writing = False

        def report(code, message, **params):
            state["plan_selection"] = {"state": "operator", "name": name, "bound": bound, **self.deps.reason(code, message, **params)}
            if writing:
                state["plan_write_failure"] = failure_key, state["plan_selection"]

        if not bound:
            report("plan_unbound", "У локального плана нет владельца. Выберите или привяжите план вручную.")
            return
        if (self.deps.show_file_block() or self.deps.updating() or self.deps.rdm.active or self.deps.highlight["state"] != "idle"
                or self.deps.app.state.active_http or state.get("background_type_read") or self.deps.throttle.fades
                or any(op["a"] not in ("show_identify", "show_status") for op in self.deps.active_operations.values())):
            report("plan_busy", "Дождитесь завершения операции или снятия Highlight, затем проверьте план.")
            return
        if self.plan_draft_active():
            report("plan_draft", "Сохраните или закройте черновик, затем проверьте план.")
            return

        context = (gen, link._stop_epoch, state["plan_epoch"], self.deps.revision_token())
        folder = Path(self.deps.config_path).parent / "shows"
        try:
            target, rev, data = auto_plan(folder, name)
            if data is None:
                report("plan_missing", f"Для шоу {name} нет локального плана. Создайте или выберите план вручную.", deskShow=name)
                return
            loaded, runtime = self.prepare_show_plan(data)
            validate_auto_plan(loaded, runtime)
            # Use the durable operator data. Show detection invalidates transient
            # profile/readback evidence in memory before this decision.
            outgoing = self.active_plan_data() if self.working_revision is None else json.loads(self.working_revision)
            if outgoing.get("show") != bound:
                raise ActionError("рабочий файл принадлежит другому шоу")
            old = self.plan_path(bound, write=True)
            source = self.plan_path(bound)
            source_rev, source_data = read_plan(source)
            saved = json.dumps(outgoing, ensure_ascii=False, indent=2)

            def comparable(data, ignore_scene_identity):
                result = {k: v for k, v in data.items() if k not in SITE_KEYS and k != "version"}
                if ignore_scene_identity and "scenes" in result:
                    result["scenes"] = [{k: v for k, v in scene.items() if k != "identity"} for scene in result["scenes"]]
                return result

            if source_data is not None and (source, source_rev) != self.adopted_archive:
                archive_scenes = source_data.get("scenes")
                legacy_archive = isinstance(archive_scenes, list) and all(
                    isinstance(scene, dict) and "identity" not in scene for scene in archive_scenes
                )
                if comparable(source_data, legacy_archive) != comparable(outgoing, legacy_archive):
                    report("plan_archive_conflict", f"Архив плана {bound} отличается от рабочего файла. Сравните копии.")
                    return

            def verify():
                if (not link.authenticated_socket or (link._gen, link._stop_epoch, state["plan_epoch"], self.deps.revision_token()) != context
                        or state["show"] != {"name": name, "source": "ma2"}):
                    raise ActionError("контекст MA2 изменился; дождитесь подтверждения шоу")
                if self.deps.working_file() != self.working_revision:
                    raise ActionError(f"рабочая копия {bound} изменилась; сравните файлы")
                if auto_plan(folder, name)[:2] != (target, rev):
                    raise ActionError("целевая копия изменилась; проверьте её ревизию")
                if self.plan_path(bound) != source or read_plan(source)[0] != source_rev:
                    raise ActionError("архив текущего плана изменился; сравните копии")

            verify()
            writing = True
            if source != old or source_data != outgoing:
                old.parent.mkdir(exist_ok=True)
                self.deps.bridge_mod.save_config(str(old), outgoing, before_replace=verify)
                source, source_rev = old, saved
                self.adopted_archive = (old, saved)
            self.deps.save_working_plan(loaded, before_replace=verify)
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
        self.accept_show_plan(loaded, runtime, (target, rev))
        state["plan_selection"] = {"state": "loaded", "name": name, "bound": name, "revision": self.deps.revision_token()}
        await self.deps.broadcast({**self.deps.config_msg(), **self.deps.status_msg(), **self.deps.shown_msg(), **self.deps.scenes_msg()})

    async def follow_desk_show(self, *, reply=None, generation=None, choose=False, quiet=False, retry=False):
        """Caller holds action_lock. Only observation paths may select a local plan."""
        link = self.deps.link
        gen = link._gen if generation is None else generation
        if gen != link._gen or not link.authenticated_socket:
            return False
        stop = link._stop_epoch
        ok, reply = (True, reply) if reply else await link.send("ListVar", gen=gen, quiet=quiet)
        if gen != link._gen or stop != link._stop_epoch or not link.authenticated_socket:
            return False
        show = self.deps.show_from(reply) if ok and not self.deps.bridge_mod.is_error_reply(reply) else {"name": None, "source": "unknown"}
        if self.deps.state["show"] != show:
            self.deps.state.pop("plan_selection", None)
        self.deps.update_show(show)
        if show["name"]:
            self.deps.state["last_show_check_at"] = self.deps.bridge_mod.time.monotonic()
        if choose:
            await self.choose_existing_plan(gen, retry=retry)
        return True

    async def require_import_show(self):
        if not await self.follow_desk_show():
            raise ActionError("чтение отменено: изменилось соединение; повторите явно", code="disconnected")
        if why := self.show_block():
            await self.deps.broadcast(self.deps.status_msg())
            raise ActionError(why["message"], code=why["code"], params=why.get("params"))

    def plan_copy(self, action):
        """Placement and marks from another show's plan for fixtures with the same number here. Nothing goes to MA2:
        a fixture missing from this show's patch is skipped (the panel never patches)."""
        cfg = self.deps.cfg
        source = self.show_name({"name": action.get("from")})
        path = self.plan_path(source)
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
                fields = self.deps.bridge_mod.validate_truss_payload(tr)
            except ActionError:
                continue
            tid = src_id if isinstance(src_id, str) and src_id.strip() and src_id not in existing_truss_ids else self.deps.new_id(trusses, "t")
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
                        f["truss_t"] = self.deps.bridge_mod.validate_truss_t(src_f["truss_t"])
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
                groups.append({"id": self.deps.new_id(groups, "g"), "label": g.get("label", "группа"), "fixtures": members})
        focus_markers = list(cfg.get("focus_markers", []))
        existing_labels = {m.get("label") for m in focus_markers}
        for m in other.get("focus_markers", []):
            if not isinstance(m, dict) or m.get("label") in existing_labels:
                continue
            cals = {str(int(k)): dict(v) for k, v in (m.get("calibrations") or {}).items()
                    if str(k).isdigit() and int(k) in here and (not ids or int(k) in ids) and isinstance(v, dict)}
            focus_markers.append({
                "id": self.deps.new_id(focus_markers, "fm"),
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

    async def fetch_fixtures(self, validate=lambda: None, applied=lambda: None):
        if not self.deps.link.ready:  # before the show check: a dropped link also forgets the show name, which would hide the real cause
            raise ActionError(f"{NO_LINK}: проверьте вход на странице диагностики", code=self.deps.link.connection_phase)
        self.check_show()
        validate()
        def apply(text, file):
            validate()
            result = self.import_xml(text, "ma2", file)
            applied()  # synchronous import can bind an unbound plan to the confirmed show
            return result
        result = await self.deps.export_once(
            self.deps.ma2["export_cmd"], "fixture", apply, "export_trace.json",
            gen=self.deps.link._gen, validate=validate,
        )
        validate()
        if result.get("ok"):
            await self.read_types(force=True, validate=validate)
            validate()
        return result

    async def read_types(self, force=False, max_types=None, validate=lambda: None, background=False):
        """Channel numbers (dim, r, g, b) of every fixture type of the plan, from one Export FixtureType per type: the
        fixture export names no attributes. Foreground caller holds action_lock; background locks only sends. Best effort: a failure leaves the plan without colours
        and is logged; failed reads have a bounded retry budget per context."""
        cfg = self.deps.cfg
        link = self.deps.link
        state = self.deps.state
        def validate_editor():
            if background and any(s.get("editing") or s.get("scene_offer", {}).get("expires", 0) > self.deps.bridge_mod.time.monotonic()
                                  for s in self.deps.sessions.values()):
                raise ActionError("фоновое чтение типа отложено: идёт редактирование")

        validate()
        validate_editor()
        epoch, gen = state["plan_epoch"], link._gen
        refresh = force or state.get("types_context") != (epoch, gen)
        if refresh:
            self.deps.types_tried.clear()
            self.deps.type_retries.clear()
        if state.get("types_context") != (epoch, gen):
            self.deps.types_tried.clear()
            state["types_context"] = (epoch, gen)
        if background:
            original_validate = validate
            context = (epoch, gen, link._stop_epoch, self.deps.config_revision())

            def validate():
                original_validate()
                validate_editor()
                if (context != (state["plan_epoch"], link._gen, link._stop_epoch, self.deps.config_revision())
                        or not link.ready or link.halted or state["loading"] or self.deps.rdm.active or self.deps.updating()):
                    raise ActionError("фоновое чтение типа отменено: контекст изменился")

        async def send(line, **kwargs):
            if background:
                async with self.deps.action_lock:
                    validate()
                    return await link.send(line, **kwargs)
            return await link.send(line, **kwargs)

        maps = {k: {**v, **({"stale": True} if refresh else {})} for k, v in cfg.get("dmx_map", {}).items()}
        changed = refresh
        completed = set()

        def can_retry(kind):
            attempts, after = self.deps.type_retries.get(kind, (0, 0))
            return attempts < self.deps.bridge_mod.READ_ATTEMPTS and self.deps.bridge_mod.time.monotonic() >= after

        def failed(kind):
            attempts = self.deps.type_retries.get(kind, (0, 0))[0] + 1
            self.deps.type_retries[kind] = (attempts, self.deps.bridge_mod.time.monotonic() + self.deps.bridge_mod.READ_RETRY_S)

        kinds = sorted({f.get("type") or "" for f in cfg["fixtures"] if not f.get("missing")})
        sizes = {}

        async def read_type_table():
            validate()
            ok, reply = await send("List FixtureType", quiet=True, gen=gen)
            validate()
            if epoch != state["plan_epoch"] or gen != link._gen:
                raise ActionError("контекст чтения типов изменился")
            sizes = self.deps.bridge_mod.parse_type_footprints(reply) if ok else {}
            if sizes:
                completed.add(" list")
                self.deps.type_retries.pop(" list", None)
                state["type_names"] = self.deps.bridge_mod.parse_type_names(reply)
            else:
                failed(" list")
            return sizes

        # Fixture exports may carry only the LongName, without a pool number.
        # Resolve it from this connection's table before revalidating a saved map.
        if (any(not self.deps.bridge_mod.type_no(f.get("type")) and
                (not maps.get(f.get("type")) or maps[f.get("type")].get("stale") or "footprint" not in f)
                for f in cfg["fixtures"] if not f.get("missing"))
                and (force or " list" not in self.deps.types_tried and can_retry(" list"))):
            sizes = await read_type_table()
        number = lambda kind: self.deps.bridge_mod.type_no(kind) or state.get("type_names", {}).get(kind)
        attempted = 0
        for kind in kinds:
            no = number(kind)
            if not no or (not force and ("has" in maps.get(kind, {}) and not maps[kind].get("stale") or kind in self.deps.types_tried or not can_retry(kind))):
                continue
            if max_types is not None and attempted >= max_types:
                break
            attempted += 1
            try:
                validate()
                spec = await self.deps.export_type(int(no), gen=gen, validate=validate, send=send)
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
            self.deps.type_retries.pop(kind, None)
            if spec and maps.get(kind) != spec:
                maps[kind], changed = spec, True
        fixtures = [{k: v for k, v in f.items() if k != "footprint"} for f in cfg["fixtures"]] if refresh else cfg["fixtures"]
        if not sizes and (force or " list" not in self.deps.types_tried and can_retry(" list") and any(number(f.get("type")) and "footprint" not in f for f in fixtures if not f.get("missing"))):
            sizes = await read_type_table()
        if sizes:
            new = [{**f, "footprint": sizes[number(f.get("type"))]} if number(f.get("type")) in sizes and not maps.get(f.get("type"), {}).get("unsupported") else f for f in fixtures]
            if new != fixtures:
                fixtures, changed = new, True
        def commit():
            validate()
            if changed:
                self.deps.save_working_plan({**cfg, "attrs": self.original_attrs, "dmx_map": maps, "fixtures": fixtures})
                cfg.update(dmx_map=maps, fixtures=fixtures)
                self.deps.add_strobe_attrs(maps)
            self.deps.types_tried.update(completed)
            for kind in completed:
                self.deps.type_retries.pop(kind, None)

        if background:
            async with self.deps.action_lock:
                commit()
        else:
            commit()
        if changed:
            await self.deps.broadcast(self.deps.config_msg())

    def require_patch_context(self, context):
        link = self.deps.link
        if (context != (*self.deps.offer_context(), link._stop_epoch)
                or not link.ready or link.halted or self.deps.state["loading"]):
            raise ActionError("контекст патча изменился: соединение, шоу, план или остановка; подготовьте новый план вручную")

    async def send_planned(self, line, context=None):
        """One write line of a confirmed patch/RDM plan: the guard lets out exactly this line, once."""
        link = self.deps.link
        self.deps.export_extra.add(line)
        try:
            if context is not None:
                self.require_patch_context(context)
            if self.deps.highlight["state"] != "idle":
                self.deps.highlight_stuck("запись патча/RDM; прежнее снятие подсветки запрещено")
            previous = link.admission
            if context is not None:
                def admission():
                    self.require_patch_context(context)
                    return previous()
                link.admission = admission
            try:
                ok, reply = await link.send(line, gen=context[0] if context is not None else None)
            finally:
                link.admission = previous
        finally:
            self.deps.export_extra.discard(line)
        return ok and not self.deps.bridge_mod.is_error_reply(reply), " ".join(reply.split())[:400]

    async def rdm_read(self, uid=None, context=None):
        if context is not None:
            self.require_patch_context(context)
        ok, reply = await self.deps.link.send("RdmList" + (f" / UID = {uid}" if uid else ""), gen=context[0] if context is not None else None)
        if context is not None:
            self.require_patch_context(context)
        if not ok:
            raise ActionError(f"RdmList не выполнен: {' '.join(reply.split())[:200] or 'ошибка пульта'}")
        lines = [ln for ln in reply.splitlines() if ln.strip()][:400]
        devices = self.deps.bridge_mod.parse_rdm_list(reply)
        if not uid:
            self.deps.state["rdm"] = {
                "t": self.deps.bridge_mod.time.strftime("%H:%M:%S"),
                "lines": lines,
                "devices": devices,
                "format": "uids" if devices else "unverified",
            }
            await self.deps.broadcast({"rdm": self.deps.state["rdm"]})
        return devices, lines

    def patch_offer(self, action):
        plan = self.deps.bridge_mod.patch_plan(
            self.deps.cfg["fixtures"], action.get("id"),
            self.deps.bridge_mod.parse_address(action.get("address")),
            action.get("patch") is True, action.get("physical") is True,
        )
        context = (self.deps.bridge_epoch, *self.deps.offer_context(), self.deps.link._stop_epoch)
        plan["token"] = uuid.uuid5(uuid.NAMESPACE_OID, repr((context, plan["token"]))).hex
        return plan

    async def patch_action(self, a, action):
        """Раздел «Патч» (spec 21). Every write needs its flag, a fresh plan token and the action lock; nothing is
        retried after a failure or a timeout, and both sides are read back after a write."""
        cfg = self.deps.cfg
        link = self.deps.link
        if a == "patch_plan":
            return {"ok": True, "a": a, "plan": self.patch_offer(action),
                    "rows": self.deps.bridge_mod.patch_rows(cfg["fixtures"])}
        if self.deps.safety["allow_rdm" if a != "patch_apply" else "allow_patch"] is not True and (a != "patch_apply" or action.get("patch") is True):
            raise ActionError("заблокировано: " + ("allow_patch" if a == "patch_apply" else "allow_rdm") + " в настройках")
        if a == "patch_apply" and action.get("physical") is True and self.deps.safety["allow_rdm"] is not True:
            raise ActionError("заблокировано: allow_rdm в настройках")
        if not link.ready:
            raise ActionError(NO_LINK)
        if a == "patch_apply":
            self.check_show()  # fixture numbers of this plan must not land in another show's patch
        context = (*self.deps.offer_context(), link._stop_epoch)
        async with self.deps.action_lock:
            self.require_patch_context(context)
            if a == "patch_apply":
                self.check_show()
            if a == "rdm_list":
                devices, lines = await self.rdm_read()
                return {"ok": True, "a": a, "devices": len(devices), "format": "uids" if devices else "unverified",
                        "note": "Формат ответа не подтверждён; отсутствие UID не доказывает отсутствие устройств. Выключите RDM на пульте, если он больше не нужен"}
            if a == "rdm_identify":
                uid = self.deps.bridge_mod.check_uid(action.get("uid"))
                on = action.get("on")
                if type(on) is not bool:
                    raise ActionError("Identify: on должен быть true/false")
                line = f"RdmSetParameter identify_device {1 if on else 0} / UID = {uid}"
                outcome = "unknown"
                try:
                    ok, reply = await self.send_planned(line, context)
                    last = link.last or {}
                    outcome = (last.get("status") if last.get("cmd") == line else None) or ("sent" if ok else "error")
                    self.require_patch_context(context)
                    if not ok:
                        raise ActionError(f"Identify не выполнен: {reply or 'нет ответа'}")
                    return {"ok": True, "a": a, "reply": reply, "status": "sent", "verified": False}
                except ActionError:
                    if context != (*self.deps.offer_context(), link._stop_epoch):
                        outcome = "unknown"
                    raise
                finally:
                    self.deps.add_history(a, f"RDM Identify {uid} · {'On' if on else 'Off'} · {outcome} (физическое состояние не подтверждено)")
            plan = self.patch_offer(action)
            if action.get("token") != plan["token"]:
                raise ActionError("план устарел: данные патча изменились, постройте план заново")
            if plan["conflicts"] and action.get("accept_conflicts") is not True:
                raise ActionError(f"пересечение с приборами {', '.join(map(str, plan['conflicts']))}: подтвердите явно")
            steps, fid = [], plan["id"]
            context_error = None
            for line in plan["lines"]:
                try:
                    ok, reply = await self.send_planned(line, context)
                except ActionError as e:
                    context_error = str(e)
                    break
                last = link.last or {}
                step_status = last.get("status") if last.get("cmd") == line else ("sent" if ok else "error")
                steps.append({"line": line, "ok": ok, "reply": reply, "status": step_status})
                try:
                    self.require_patch_context(context)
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
                context = (context[0], self.deps.state["plan_epoch"], context[2], cfg.get("show"), context[4])
            try:  # never apply readback from another operation context
                self.require_patch_context(context)
                if plan["physical"] and steps:
                    # Once attempted, the old address is no longer current evidence.
                    for fixture in cfg["fixtures"]:
                        if fixture["id"] == fid:
                            fixture["rdm"].pop("address", None)
                    self.deps.save_working_plan({**cfg, "attrs": self.original_attrs})
                if plan["patch"] and self.deps.safety["allow_fixture_read"] is True:
                    try:
                        fetched = await self.fetch_fixtures(validate=lambda: self.require_patch_context(context), applied=applied)
                        if not fetched.get("ok"):
                            raise ActionError(fetched.get("err") or "патч не перечитан")
                        now = next((f for f in cfg["fixtures"] if f["id"] == fid and not f.get("missing")), {})
                        check["patch"] = now.get("address")
                        if self.deps.bridge_mod.absolute(now.get("address")) is not None:
                            observed.add("patch")
                            if self.deps.bridge_mod.absolute(now["address"]) == self.deps.bridge_mod.parse_address(plan["new"]):
                                verified_sides.add("patch")
                    except (ActionError, OSError, ValueError) as e:
                        check["error"] = str(e)
                    self.require_patch_context(context)
                if plan["physical"]:
                    devices, lines = await self.rdm_read(plan["uid"], context)
                    check["rdm"] = lines[-5:]
                    device = next((d for d in devices if d["uid"] == plan["uid"]), {})
                    check["physical"] = device.get("address")
                    if "address" in device:
                        observed.add("physical")
                        if device["address"] == (self.deps.bridge_mod.parse_address(plan["new"]) - 1) % 512 + 1:
                            verified_sides.add("physical")
                        for fixture in cfg["fixtures"]:
                            if fixture["id"] == fid:
                                fixture.setdefault("rdm", {})["address"] = device["address"]
                                fixture["rdm"].pop("stale", None)
                        self.deps.save_working_plan({**cfg, "attrs": self.original_attrs})
                self.require_patch_context(context)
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
            self.deps.add_history(a, f"Патч: прибор {fid} {plan['old']} → {plan['new']} · {result_status} ({', '.join(done) or 'нет подтверждённых отправок'})")
            log.warning("патч: %s; сделано: %s; проверка: %s", plan["lines"], done, check)
        await self.deps.broadcast(self.deps.config_msg())
        return {"ok": verified, "a": a, "status": result_status, "sent": full_sent, "verified": verified,
                "steps": steps, "check": check, "undo": undo, "plan": plan,
                **({} if verified else {"err": context_error or "Запись не подтверждена · " + result_status + ". Проверьте readback; автоматического повтора нет"}),
                "note": "Выключите RDM на пульте, если он больше не нужен" if plan["physical"] else None}

    def valid_shows_dir(self):
        host = self.deps.ma2.get("host", "127.0.0.1")
        if not self.deps.mock and host not in ("localhost", "127.0.0.1", "::1"):
            return None
        value = self.deps.ma2.get("shows_dir")
        path = Path(value) if isinstance(value, str) and value else None
        if path is None or not path.is_absolute() or not path.is_dir() or path.is_symlink():
            return None
        resolved = path.resolve()
        if self.deps.mock and not resolved.is_relative_to(Path(self.deps.config_path).parent.resolve()):
            return None
        return resolved

    async def list_shows(self):
        # ponytail: ListShows text format is unconfirmed; tune ma2.listshows_regex in the hall.
        ok, reply = await self.deps.link.send("ListShows")
        if not ok:
            raise ActionError(reply.strip() or "ошибка пульта")
        names = []
        for match in re.finditer(self.deps.ma2["listshows_regex"], reply):
            name = next((v for v in match.groups() if v is not None), match[0]).strip()
            try:
                self.show_name({"name": name})
            except ActionError:
                continue
            if name not in names:
                names.append(name)
        folder = self.valid_shows_dir() or (Path(self.deps.ma2["shows_dir"]) if self.deps.ma2.get("shows_dir") else None)
        local = sorted(p.name[:-8] for p in folder.glob("*.show.gz")) if folder and folder.is_dir() else []
        plan_names = set()
        for path in (Path(self.deps.config_path).parent / "shows").glob("*.json"):
            try:
                _, plan = read_plan(path)
                if plan and plan.get("show"):
                    plan_names.add(plan["show"])
            except (OSError, ValueError):
                continue
        if self.deps.cfg.get("show"):
            plan_names.add(self.deps.cfg["show"])
        self.deps.state["shows"] = {
            "plan_names": sorted(plan_names),
            "shows_dir_configured": bool(self.deps.ma2.get("shows_dir")),
            "can_delete_disk": self.valid_shows_dir() is not None,
            "names": names,
            "raw_lines": reply.splitlines(),
            "t": self.deps.bridge_mod.time.time(),
            "local_names": local,
        }
        return self.deps.state["shows"]

    async def load_show(self, action, before=None, sent=None, verify=None, expected_gen=None):
        link = self.deps.link
        state = self.deps.state
        name = self.show_name(action)
        if len(name) > 100:
            raise ActionError("имя шоу: от 1 до 100 символов")
        if self.deps.safety.get("protect_desk") is True:
            raise ActionError("заблокировано режимом «Не трогать grandMA2» (protect_desk)", code="protect_desk")
        if self.deps.safety["allow_show_load"] is not True:
            raise ActionError("загрузка заблокирована: allow_show_load")
        if action.get("confirm_name") != name or action.get("ack_unsaved") is not True:
            raise ActionError("подтвердите имя шоу и потерю несохранённых изменений")
        async with self.deps.action_lock:
            if state["loading"]:
                raise ActionError("идёт загрузка шоу", code="show_loading")
            if link.halted or not link.ready:
                raise ActionError(HALTED if link.halted else NO_LINK)
            if before:
                await before()
            if name not in (await self.list_shows())["names"]:
                raise ActionError("имя не найдено в свежем ListShows; загрузка отменена")
            # Finish the old highlight in its original plan context, before invalidating it.
            try:
                await self.deps.release_highlight("show_load")
            except ActionError as e:
                state["show_load"].update(state="failed", name=name, reason=str(e))
                await self.deps.broadcast(self.deps.status_msg())
                raise
            state["plan_epoch"] += 1
            self.deps.scene_levels.clear()
            self.deps.invalidate_scene_offers()
            await self.deps.release_flashes()
            state["master"] = None
            state["show_dirty"] = False
            state["read_freshness"] = dict.fromkeys(("fixtures", "ma2", "scenes"), False)
            state["loading"] = name
            self.deps.invalidate_evidence()
            state["show_load"] = {"state": "loading", "name": name, "reason": ""}
            self.deps.throttle.clear()
            for session in self.deps.sessions.values():
                session["selection"], session["base"] = [], None
            await self.deps.broadcast(self.deps.status_msg())
            try:
                cmd = self.deps.ma2["loadshow_cmd"].format(name=name)
                # The template must retain the name checked in this action's fresh ListShows.
                target = re.match(r'LoadShow "([^"\r\n]+)"(?: |$)', cmd)
                if not target or target[1] != name:
                    raise ActionError("ma2.loadshow_cmd: имя не совпадает с проверенным шоу")
                if why := self.deps.guard(cmd):
                    raise ActionError(why)
                previous, gen0 = state["show"]["name"], link._gen
                if verify:
                    verify()
                ok, reply = await link.send(cmd, gen=expected_gen)
                if sent:
                    sent(not (not ok and (self.deps.bridge_mod.is_error_reply(reply) or (link.last and link.last['status'] == 'not_sent'))))
                if not ok and (self.deps.bridge_mod.is_error_reply(reply) or (link.last and link.last["cmd"] == cmd and link.last["status"] == "not_sent")):
                    raise ActionError(reply.strip() or "ошибка пульта")
            except (ActionError, ValueError, KeyError, IndexError, TypeError, OSError) as e:
                state["loading"] = None
                state["show_load"].update(state="failed", reason=str(e))
                await self.deps.broadcast(self.deps.status_msg())
                raise ActionError(str(e)) from e
        # No action_lock while awaiting relogin: halt/resume/link controls remain available.
        deadline = self.deps.bridge_mod.time.monotonic() + float(self.deps.ma2["load_timeout"])
        login_failed = False
        try:
            while self.deps.bridge_mod.time.monotonic() < deadline:
                if link.state == "login_failed":  # may be transient while MA2 loads: keep waiting, report it at the end
                    login_failed = True
                if link.ready and not link.halted:
                    try:
                        await self.deps.bridge_mod.asyncio.wait_for(self.deps.identify_show(), max(0, deadline - self.deps.bridge_mod.time.monotonic()))
                    except TimeoutError:
                        link.close()  # a cancelled read must not leave a late reply for the next action
                        break
                    current = state["show"]["name"]
                    # MA2 may still report the old show for a while; reloading the same show is accepted only after a relogin
                    if current == name and (name != previous or link._gen != gen0):
                        async with self.deps.action_lock:
                            await self.open_show_plan(name)
                            if self.deps.safety["allow_fixture_read"]:
                                try:
                                    await self.fetch_fixtures()
                                except (ActionError, OSError, ValueError) as e:
                                    state["show_load"]["reason"] = f"шоу загружено; приборы не получены: {e}"
                        await self.deps.broadcast(self.deps.config_msg())
                        await self.deps.broadcast(self.deps.shown_msg())
                        state["show_load"]["state"] = "done"
                        return {"ok": True, "a": "show_load"}
                    if current and current not in (name, previous):
                        raise ActionError(f"MA2 сообщает другое имя шоу: {current}")
                # ListVar every SHOW_POLL_S; while logged out look often, so a short login_failed is not missed
                await self.deps.bridge_mod.asyncio.sleep(min(self.deps.bridge_mod.SHOW_POLL_S if link.ready else .1, max(0, deadline - self.deps.bridge_mod.time.monotonic())))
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
            await self.deps.broadcast(self.deps.status_msg())

    async def new_show(self, action):
        link = self.deps.link
        state = self.deps.state
        name = self.show_name(action)
        if len(name) > 100:
            raise ActionError("имя шоу: от 1 до 100 символов")
        if self.deps.safety.get("protect_desk") is True:
            raise ActionError("заблокировано режимом «Не трогать grandMA2» (protect_desk)", code="protect_desk")
        if self.deps.safety["allow_show_load"] is not True:
            raise ActionError("создание шоу заблокировано: allow_show_load", code="safety_denied")
        if action.get("confirm_name") != name or action.get("ack_unsaved") is not True:
            raise ActionError("подтвердите имя шоу и потерю несохранённых изменений")
        async with self.deps.action_lock:
            if state["loading"]:
                raise ActionError("идёт загрузка шоу", code="show_loading")
            if link.halted or not link.ready:
                raise ActionError(HALTED if link.halted else NO_LINK)
            # Finish the old highlight in its original plan context, before invalidating it.
            try:
                await self.deps.release_highlight("show_new")
            except ActionError as e:
                state["show_load"].update(state="failed", name=name, reason=str(e))
                await self.deps.broadcast(self.deps.status_msg())
                raise
            state["plan_epoch"] += 1
            self.deps.scene_levels.clear()
            self.deps.invalidate_scene_offers()
            await self.deps.release_flashes()
            state["master"] = None
            state["show_dirty"] = False
            state["read_freshness"] = dict.fromkeys(("fixtures", "ma2", "scenes"), False)
            state["loading"] = name
            self.deps.invalidate_evidence()
            state["show_load"] = {"state": "loading", "name": name, "reason": ""}
            self.deps.throttle.clear()
            for session in self.deps.sessions.values():
                session["selection"], session["base"] = [], None
            await self.deps.broadcast(self.deps.status_msg())
            try:
                cmd = self.deps.ma2.get("newshow_cmd", 'NewShow "{name}" /noconfirm /nosave').format(name=name)
                # The template must retain the name checked in this action's fresh ListShows.
                target = re.match(r'NewShow "([^"\r\n]+)"(?: |$)', cmd)
                if not target or target[1] != name:
                    raise ActionError("ma2.newshow_cmd: имя не совпадает с проверенным шоу")
                if why := self.deps.guard(cmd):
                    raise ActionError(why)
                previous, gen0 = state["show"]["name"], link._gen
                ok, reply = await link.send(cmd)
                if not ok and (self.deps.bridge_mod.is_error_reply(reply) or (link.last and link.last["cmd"] == cmd and link.last["status"] == "not_sent")):
                    raise ActionError(reply.strip() or "ошибка пульта")
            except (ActionError, ValueError, KeyError, IndexError, TypeError, OSError) as e:
                state["loading"] = None
                state["show_load"].update(state="failed", reason=str(e))
                await self.deps.broadcast(self.deps.status_msg())
                raise ActionError(str(e)) from e
        # No action_lock while awaiting relogin: halt/resume/link controls remain available.
        deadline = self.deps.bridge_mod.time.monotonic() + float(self.deps.ma2["load_timeout"])
        login_failed = False
        try:
            while self.deps.bridge_mod.time.monotonic() < deadline:
                if link.state == "login_failed":  # may be transient while MA2 loads: keep waiting, report it at the end
                    login_failed = True
                if link.ready and not link.halted:
                    try:
                        await self.deps.bridge_mod.asyncio.wait_for(self.deps.identify_show(), max(0, deadline - self.deps.bridge_mod.time.monotonic()))
                    except TimeoutError:
                        link.close()  # a cancelled read must not leave a late reply for the next action
                        break
                    current = state["show"]["name"]
                    # MA2 may still report the old show for a while; reloading the same show is accepted only after a relogin
                    if current == name and (name != previous or link._gen != gen0):
                        async with self.deps.action_lock:
                            await self.open_show_plan(name)
                            if self.deps.safety["allow_fixture_read"]:
                                try:
                                    await self.fetch_fixtures()
                                except (ActionError, OSError, ValueError) as e:
                                    state["show_load"]["reason"] = f"шоу загружено; приборы не получены: {e}"
                        await self.deps.broadcast(self.deps.config_msg())
                        await self.deps.broadcast(self.deps.shown_msg())
                        state["show_load"]["state"] = "done"
                        return {"ok": True, "a": "show_new", "name": name}
                    if current and current not in (name, previous):
                        raise ActionError(f"MA2 сообщает другое имя шоу: {current}")
                # ListVar every SHOW_POLL_S; while logged out look often, so a short login_failed is not missed
                await self.deps.bridge_mod.asyncio.sleep(min(self.deps.bridge_mod.SHOW_POLL_S if link.ready else .1, max(0, deadline - self.deps.bridge_mod.time.monotonic())))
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
            await self.deps.broadcast(self.deps.status_msg())

    async def save_show(self, action):
        cfg = self.deps.cfg
        link = self.deps.link
        state = self.deps.state
        a = 'show_save'
        if self.deps.safety.get("protect_desk") is True:
            raise ActionError("заблокировано режимом «Не трогать grandMA2» (protect_desk)", code="protect_desk")
        if self.deps.safety["allow_show_save"] is not True:
            raise ActionError("сохранение заблокировано: allow_show_save", code="safety_denied")
        raw_target = action.get("name")
        target_name = self.show_name({"name": raw_target}) if isinstance(raw_target, str) and raw_target.strip() else None
        saved_as = False
        async with self.deps.action_lock:
            if state["loading"]:
                raise ActionError("идёт загрузка шоу", code="show_loading")
            listed, listvar = await link.send("ListVar")
            if listed:
                self.deps.update_show(self.deps.show_from(listvar))
            current_desk = state["show"].get("name")
            save_timeout = max(link.timeout, 8.0) if link.timeout >= 1.0 else link.timeout
            if target_name and target_name != current_desk:
                cmd = f'SaveShow "{target_name}"'
                if why := self.deps.guard(cmd):
                    raise ActionError(why)
                ok, reply = await link.send(cmd, timeout=save_timeout)
                if ok:
                    if cfg.get("show"):
                        old_p = self.plan_path(cfg["show"], write=True)
                        old_p.parent.mkdir(exist_ok=True)
                        self.deps.bridge_mod.save_config(str(old_p), self.active_plan_data())
                    copied = {**self.active_plan_data(), "show": target_name}
                    new_p = self.plan_path(target_name, write=True)
                    new_p.parent.mkdir(exist_ok=True)
                    self.deps.bridge_mod.save_config(str(new_p), copied)
                    self.deps.save_working_plan(copied)
                    cfg["show"] = target_name
                    listed2, lv2 = await link.send("ListVar")
                    confirmed = self.deps.show_from(lv2) if listed2 else {}
                    if confirmed.get("name"):
                        self.deps.update_show(confirmed)
                    else:
                        state["show"] = {"name": target_name, "source": "ma2"}
                    state["show_dirty"] = False
                    saved_as = True
            else:
                ok, reply = await link.send("SaveShow", timeout=save_timeout)
                if ok:
                    if cfg.get("show"):
                        cur_p = self.plan_path(cfg["show"], write=True)
                        cur_p.parent.mkdir(exist_ok=True)
                        self.deps.bridge_mod.save_config(str(cur_p), self.active_plan_data())
                        self.deps.save_working_plan(self.active_plan_data())
                    state["show_dirty"] = False
        if saved_as:
            await self.deps.broadcast(self.deps.config_msg())
            await self.deps.broadcast(self.deps.scenes_msg())
        await self.deps.broadcast(self.deps.status_msg())
        return {"ok": ok, "a": a, "reply": reply, "name": state["show"]["name"], "saved_as": saved_as, **({} if ok else {"err": reply})}

    async def delete_show(self, action):
        a = 'show_delete'
        name = self.show_name(action)
        delete_disk = action.get("delete_disk_file") is True
        plan_deleted = False
        disk_deleted = False
        async with self.deps.action_lock:
            if self.deps.state["loading"]:
                raise ActionError("идёт загрузка шоу", code="show_loading")
            if delete_disk and self.deps.link.ready:
                listed, lv = await self.deps.link.send("ListVar")
                if not listed:
                    raise ActionError("не удалось проверить текущее шоу на пульте; удаление файла отменено")
                self.deps.update_show(self.deps.show_from(lv))
            active_names = {s.casefold() for s in (self.deps.state["show"].get("name"), self.deps.cfg.get("show")) if isinstance(s, str) and s}
            if name.casefold() in active_names:
                raise ActionError("нельзя удалить план текущего открытого шоу")
            if delete_disk:
                if self.deps.safety.get("protect_desk") is True:
                    raise ActionError("заблокировано режимом «Не трогать grandMA2» (protect_desk)", code="protect_desk")
                if self.deps.safety["allow_show_save"] is not True and self.deps.safety["allow_show_load"] is not True:
                    raise ActionError("удаление файла шоу на диске требует allow_show_save или allow_show_load", code="safety_denied")
                shows_root = self.valid_shows_dir()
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
            shows_plans_dir = Path(self.deps.config_path).parent / "shows"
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
        await self.deps.broadcast(self.deps.status_msg())
        return {"ok": True, "a": a, "name": name, "plan_deleted": plan_deleted, "disk_deleted": disk_deleted}

    async def bind_or_open_show(self, a, action):
        cfg = self.deps.cfg
        name = self.show_name(action)
        async with self.deps.action_lock:
            if self.deps.state["loading"]:
                raise ActionError("идёт загрузка шоу", code="show_loading")
            if a == "show_bind":
                if cfg.get("show") and cfg["show"] != name and action.get("confirm") is not True:
                    raise ActionError("подтвердите смену привязки плана (confirm: true)", code="action_blocked")
                self.deps.save_working_plan({**cfg, "attrs": self.original_attrs, "show": name})
                cfg["show"] = name
            else:
                await self.open_show_plan(name, create_only=action.get("create_only") is True)
        await self.deps.broadcast(self.deps.config_msg())
        if a == "show_open_plan":
            await self.deps.broadcast(self.deps.shown_msg())
        await self.deps.broadcast(self.deps.status_msg())
        return {"ok": True, "a": a}
