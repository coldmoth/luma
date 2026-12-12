import json
from pathlib import Path

import pytest
from fastapi.testclient import TestClient

from ma2panel import bridge
from ma2panel.commands import ActionError, build, load_config
from ma2panel.mock_console import MUTATING
from ma2panel.show_plans import plan_path
from test_bridge import CONFIG, ask, bridge_cfg, until


def make_cfg(**overrides):
    cfg = load_config(CONFIG)
    cfg.update(overrides)
    return cfg


@pytest.mark.parametrize("action", ["store_scene", "scene_fader", "scene_flash_start", "scene_flash_stop"])
def test_unbound_scene_rejects_executor_only_actions(action):
    cfg = {"scenes": [{"id": "local-1", "storage": "local", "exec": None}]}
    with pytest.raises(ActionError, match="не привязана"):
        build({"a": action, "id": "local-1"}, cfg)


@pytest.mark.parametrize("action", ["scene_go", "scene_off"])
def test_unbound_scene_returns_empty_for_local_playback(action):
    cfg = {"scenes": [{"id": "local-1", "storage": "local", "exec": None}]}
    assert build({"a": action, "id": "local-1"}, cfg) == []


def test_mock_console_named_save_syntax():
    assert MUTATING.fullmatch('SaveShow "Copy"')
    assert not MUTATING.fullmatch('SaveShow "Bad\nName"')


def test_show_save_as_copies_plan_and_scenes_and_show_delete(tmp_path):
    cfg_path = tmp_path / "config.json"
    shows_dir = tmp_path / "ma2_shows"
    shows_dir.mkdir()
    (shows_dir / "OldShow.show.gz").write_bytes(b"fake-gz")
    cfg = make_cfg(
        show="Mock show",
        scenes=[{"id": "s1", "exec": "1.101", "label": "Warm"}],
    )
    cfg_path.write_text(json.dumps(cfg), encoding="utf-8")
    settings = {
        "safety": {"mode": "full", "allow_show_save": True, "allow_show_load": True},
        "ma2": {"shows_dir": str(shows_dir)},
    }
    app = bridge.create_app(cfg, mock=True, config_path=str(cfg_path), settings=settings)
    with TestClient(app) as client, client.websocket_connect("/ws") as ws:
        until(ws, lambda m: m.get("status", {}).get("readiness", {}).get("show", {}).get("state") == "matched")
        listed = ask(ws, {"a": "shows_list"})
        assert listed["ok"] is True
        assert listed["can_delete_disk"] is True

        saved = ask(ws, {"a": "show_save", "name": "BecrumV4"})
        assert saved["ok"] is True
        assert saved["saved_as"] is True
        assert saved["name"] == "BecrumV4"
        new_plan_file = plan_path(tmp_path / "shows", "BecrumV4")
        assert new_plan_file.exists()
        saved_plan = json.loads(new_plan_file.read_text(encoding="utf-8"))
        assert saved_plan["show"] == "BecrumV4"
        assert [sc["label"] for sc in saved_plan["scenes"]] == ["Warm"]

        # Create a plan for OldShow and delete both plan + disk .show.gz
        old_plan = plan_path(tmp_path / "shows", "OldShow", write=True)
        old_plan.parent.mkdir(exist_ok=True)
        old_plan.write_text(json.dumps({**saved_plan, "show": "OldShow"}), encoding="utf-8")
        deleted = ask(ws, {"a": "show_delete", "name": "OldShow", "delete_disk_file": True})
        assert deleted["ok"] is True
        assert deleted["plan_deleted"] is True
        assert deleted["disk_deleted"] is True
        assert not (shows_dir / "OldShow.show.gz").exists()
        assert not old_plan.exists()

        # Cannot delete active desk show from disk
        bad_del = ask(ws, {"a": "show_delete", "name": "BecrumV4", "delete_disk_file": True})
        assert bad_del["ok"] is False


def test_scenes_delete_batch(tmp_path):
    cfg_path = tmp_path / "config.json"
    cfg = make_cfg(
        show="Mock show",
        scenes=[
            {"id": "s1", "exec": "1.101", "label": "One"},
            {"id": "s2", "exec": "1.102", "label": "Two"},
            {"id": "s3", "exec": "1.103", "label": "Three"},
        ],
    )
    cfg_path.write_text(json.dumps(cfg), encoding="utf-8")
    app = bridge.create_app(cfg, mock=True, config_path=str(cfg_path), settings={"safety": {"mode": "full"}})
    with TestClient(app) as client, client.websocket_connect("/ws") as ws:
        until(ws, lambda m: m.get("status", {}).get("readiness", {}).get("show", {}).get("state") == "matched")
        res = ask(ws, {"a": "scenes_delete_batch", "ids": ["s1", "s3"], "desk": False})
        assert res["ok"] is True
        assert set(res["deleted"]) == {"s1", "s3"}
        saved = json.loads(cfg_path.read_text(encoding="utf-8"))
        assert [sc["id"] for sc in saved["scenes"]] == ["s2"]


def test_protect_desk_local_scenes_lifecycle(tmp_path):
    cfg_path = tmp_path / "config.json"
    cfg = make_cfg(
        show="Mock show",
        scenes=[{"id": "s1", "exec": "1.101", "label": "DeskScene"}],
    )
    cfg_path.write_text(json.dumps(cfg), encoding="utf-8")
    settings = {
        "safety": {"mode": "full", "protect_desk": True, "allow_show_save": True, "allow_show_load": True},
    }
    app = bridge.create_app(cfg, mock=True, config_path=str(cfg_path), settings=settings)
    with TestClient(app) as client, client.websocket_connect("/ws") as ws:
        init = until(ws, lambda m: m.get("status", {}).get("readiness", {}).get("show", {}).get("state") == "matched")
        assert init["status"]["safety"]["protect_desk"] is True
        assert init["status"]["readiness"]["actions"]["plan"]["show_save"]["code"] == "protect_desk"

        # show_save blocked by protect_desk
        blocked_save = ask(ws, {"a": "show_save"})
        assert blocked_save["ok"] is False

        # Set light value so snapshot has data, then create a local scene without touching MA2 executors
        assert ask(ws, {"a": "select_fixtures", "ids": [1]})["ok"] is True
        ws.send_json({"a": "dim", "v": 75})
        until(ws, lambda m: m.get("shown", {}).get("1", {}).get("dim") == 75)
        created = ask(ws, {"a": "scene_create", "label": "My Local Look", "kind": "scene"})
        assert created["ok"] is True
        assert created["local"] is True
        loc_scene = created["scene"]
        assert loc_scene["storage"] == "local"
        assert loc_scene["exec"] is None
        assert "1" in loc_scene["snapshot"]

        ws.send_json({"a": "dim", "v": 42})
        until(ws, lambda m: m.get("shown", {}).get("1", {}).get("dim") == 42)
        updated = ask(ws, {"a": "scene_local_update", "id": loc_scene["id"]})
        assert updated["ok"] and updated["scene"]["identity"] == loc_scene["identity"]
        assert updated["scene"]["snapshot"]["1"]["dim"] == 42
        assert not ask(ws, {"a": "scene_local_update", "id": "s1"})["ok"]
        assert not ask(ws, {"a": "scene_local_update", "id": "missing"})["ok"]
        assert "нельзя удалить план текущего открытого шоу" in ask(ws, {"a": "show_delete", "name": "Mock show"})["err"]

        # Rename local scene works even under protect_desk (no MA2 Label command)
        renamed = ask(ws, {"a": "scene_rename", "id": loc_scene["id"], "label": "Renamed Local"})
        assert renamed["ok"] is True
        assert any(sc["label"] == "Renamed Local" for sc in ws.last_config["scenes"])

        # Renaming a desk scene is blocked under protect_desk
        desk_rename = ask(ws, {"a": "scene_rename", "id": "s1", "label": "Should Fail"})
        assert desk_rename["ok"] is False

        # Play and stop local scene
        go = ask(ws, {"a": "scene_go", "id": loc_scene["id"]})
        assert go["ok"] is True

        off = ask(ws, {"a": "scene_off", "id": loc_scene["id"]})
        assert off["ok"] is True

        assert ask(ws, {"a": "scene_go", "id": loc_scene["id"]})["ok"]
        app.state.mock.received.clear()
        # Delete local scene from plan
        deleted = ask(ws, {"a": "scene_delete", "id": loc_scene["id"], "desk": False})
        assert deleted["ok"] is True
        assert "ClearAll" in app.state.mock.received


def test_partial_desk_delete_commits_successes(bridge_cfg, monkeypatch):
    def edit(cfg):
        cfg["scenes"] = [{"id": f"s{i}", "exec": f"1.10{i}", "label": str(i)} for i in (1, 2, 3)]
    send = bridge.MA2Link.send
    async def fail_second(link, line, **kwargs):
        if line == "Delete Executor 1.102":
            return False, "failed second deletion"
        return await send(link, line, **kwargs)
    monkeypatch.setattr(bridge.MA2Link, "send", fail_second)
    with bridge_cfg(edit) as (ws, mock, path):
        res = ask(ws, {"a": "scenes_delete_batch", "ids": ["s1", "s2", "s3"], "desk": True})
        assert not res["ok"] and "failed second deletion" in res["err"]
        for cfg in (ws.last_config, json.loads(path.read_text())):
            assert [sc["id"] for sc in cfg["scenes"]] == ["s2", "s3"]


def test_flash_watchdog_retries_failed_off(bridge_cfg, monkeypatch):
    import threading
    recovered = threading.Event()
    calls = []
    send = bridge.MA2Link.send
    async def fail_once(link, line, **kwargs):
        if line.startswith("Temp Off Executor"):
            calls.append(line)
            if len(calls) == 1:
                return False, "retry"
            result = await send(link, line, **kwargs)
            if result[0]:
                recovered.set()
            return result
        return await send(link, line, **kwargs)
    monkeypatch.setattr(bridge.MA2Link, "send", fail_once)
    with bridge_cfg() as (ws, mock, path):
        sid = ws.last_config["scenes"][0]["id"]
        assert ask(ws, {"a": "scene_flash_start", "id": sid, "mode": "temp"})["ok"]
        assert ask(ws, {"a": "scene_flash_stop", "id": sid})["ok"]
        assert recovered.wait(3)
        assert len(calls) == 2


def test_scene_nonce_visible_on_sixth_read(monkeypatch):
    import asyncio
    from unittest.mock import AsyncMock
    from ma2panel import scene_runtime
    sleep = AsyncMock()
    monkeypatch.setattr(scene_runtime.asyncio, "sleep", sleep)
    send = AsyncMock(side_effect=[""] * 5 + ['$PANELGM = "abcd 77"'])
    assert asyncio.run(scene_runtime.read_nonce(send, "PANELGM", "abcd")) == "77"
    assert [call.args for call in sleep.await_args_list] == [(.08,)] * 5


@pytest.mark.parametrize("mode,protect,allowed", [("store", False, True), ("test", True, True), ("test", False, False)])
def test_local_update_mode_and_empty_capture(bridge_cfg, mode, protect, allowed):
    def edit(cfg):
        cfg["scenes"] = [{"id": "local", "storage": "local", "exec": None, "label": "Local",
                          "snapshot": {"1": {"dim": 75}}}]
    with bridge_cfg(edit, settings={"safety": {"mode": mode, "protect_desk": protect}}) as (ws, mock, path):
        res = ask(ws, {"a": "scene_local_update", "id": "local"})
        assert not res["ok"]
        if allowed:
            assert "нет текущих параметров" in res["err"]
        else:
            assert res["code"] == "safety_denied"
        assert json.loads(path.read_text())["scenes"][0]["snapshot"] == {"1": {"dim": 75}}


def test_batch_delete_stops_running_local_layer_and_restores_survivor(bridge_cfg):
    def edit(cfg):
        cfg["scenes"] = [{"id": sid, "storage": "local", "exec": None, "label": sid, "kind": "layer",
                          "snapshot": {"1": {"dim": value}}} for sid, value in (("stay", 25), ("remove", 75))]
    with bridge_cfg(edit) as (ws, mock, path):
        for sid in ("stay", "remove"):
            assert ask(ws, {"a": "scene_go", "id": sid})["ok"]
        mock.received.clear()
        assert ask(ws, {"a": "scenes_delete_batch", "ids": ["remove"]})["ok"]
        assert mock.received.index("ClearAll") < mock.received.index("At 25")
        assert "At 75" not in mock.received


def test_batch_delete_checks_identity_before_executor_write(bridge_cfg):
    from ma2panel.scene_recovery import generation_path
    with bridge_cfg() as (ws, mock, path):
        scene = ws.last_config["scenes"][0]
        ex = scene["exec"]
        generation_path(path, "Mock show", ex).write_text(json.dumps({
            "show": "Mock show", "target": ex, "phase": "verified", "generation": "f" * 32,
        }))
        res = ask(ws, {"a": "scenes_delete_batch", "ids": [scene["id"]], "desk": True})
        assert res["params"]["reason"] == "generation_mismatch"
        assert f"Delete Executor {ex}" not in mock.received
        assert scene["id"] in {sc["id"] for sc in json.loads(path.read_text())["scenes"]}


def test_batch_delete_invalidates_highlight_restore(bridge_cfg):
    from test_highlight import SETTINGS, edit, start
    from test_v3 import until_status
    settings = {**SETTINGS, "safety": {**SETTINGS["safety"], "mode": "full"}}
    with bridge_cfg(edit, settings=settings) as (ws, mock, path):
        scene = ws.last_config["scenes"][0]
        start(ws)
        assert ask(ws, {"a": "scenes_delete_batch", "ids": [scene["id"]], "desk": True})["ok"]
        assert until_status(ws, {"a": "show_identify"})["highlight"]["state"] == "stuck"
        assert f'Delete Executor {scene["exec"]}' in mock.received


def test_local_scene_go_rgb_and_pan_tilt_without_crash(bridge_cfg):
    def edit(cfg):
        cfg["scenes"] = [{
            "id": "loc-rgb-pt", "storage": "local", "exec": None, "label": "RGB Head", "kind": "scene",
            "snapshot": {"1": {"dim": 80, "rgb": [100, 50, 0], "pan": 50, "tilt": 75}},
        }]
    with bridge_cfg(edit) as (ws, mock, _path):
        mock.received.clear()
        res = ask(ws, {"a": "scene_go", "id": "loc-rgb-pt"})
        assert res["ok"], res
        assert 'Attribute "ColorRGB1" At 100' in mock.received
        assert 'Attribute "ColorRGB2" At 50' in mock.received
        assert 'Attribute "ColorRGB3" At 0' in mock.received
        assert 'Attribute "Pan" At 0' in mock.received
        assert 'Attribute "Tilt" At 67.5' in mock.received


def test_local_scene_exclusive_switch_clears_previous_and_inactive_off_is_noop(bridge_cfg):
    def edit(cfg):
        cfg["scenes"] = [
            {"id": "loc-a", "storage": "local", "exec": None, "label": "A", "kind": "scene", "snapshot": {"1": {"dim": 60}}},
            {"id": "loc-b", "storage": "local", "exec": None, "label": "B", "kind": "scene", "snapshot": {"2": {"dim": 90}}},
        ]
    with bridge_cfg(edit) as (ws, mock, _path):
        mock.received.clear()
        # Off on an inactive local scene must NOT send ClearAll
        assert ask(ws, {"a": "scene_off", "id": "loc-a"})["ok"]
        assert "ClearAll" not in mock.received

        assert ask(ws, {"a": "scene_go", "id": "loc-a"})["ok"]
        mock.received.clear()
        assert ask(ws, {"a": "scene_go", "id": "loc-b"})["ok"]
        assert "ClearAll" in mock.received
        assert mock.received.index("ClearAll") < mock.received.index("Fixture 2")


def test_local_scene_selected_scope_rejects_empty_selection(bridge_cfg):
    with bridge_cfg(settings={"safety": {"mode": "full", "protect_desk": True}}) as (ws, _mock, _path):
        res = ask(ws, {"a": "scene_create", "label": "EmptySel", "scope": "selected"})
        assert not res["ok"]
        assert "выберите приборы" in res["err"]


def test_show_delete_rejects_active_show_case_insensitively(bridge_cfg):
    with bridge_cfg() as (ws, _mock, _path):
        res = ask(ws, {"a": "show_delete", "name": "mock show"})
        assert not res["ok"]
        assert "текущего открытого шоу" in res["err"]


def test_scenes_import_ignores_local_scenes_without_exec(bridge_cfg):
    def edit(cfg):
        cfg["scenes"] = [
            {"id": "loc-1", "storage": "local", "exec": None, "label": "LocalOnly", "snapshot": {"1": {"dim": 50}}},
        ]
    with bridge_cfg(edit) as (ws, _mock, _path):
        res = ask(ws, {"a": "scenes_import"})
        assert res["ok"], res
