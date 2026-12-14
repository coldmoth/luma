from concurrent.futures import ThreadPoolExecutor
from copy import deepcopy
from threading import Event
from unittest.mock import Mock
import uuid

import pytest
from fastapi.testclient import TestClient

from ma2panel.artnet_driver import DMXEngine
from ma2panel.artnet_server import create_artnet_app
from ma2panel.artnet_plan_ops import (
    FIXTURE_TEMPLATES,
    add_fixtures,
    check_dmx_overlap,
    create_empty_plan,
    delete_fixture,
    delete_focus_marker,
    delete_truss,
    list_fixture_templates,
    next_free_address,
    save_focus_marker,
    save_hall,
    save_truss,
    update_fixture,
)


def test_create_empty_plan():
    plan = create_empty_plan()
    assert plan["show_name"] == "New Show"
    assert plan["hall"] == dict(w=18, d=24, h=8, ceilingHeight=8, stage="top", stageDepth=4)
    assert [plan[k] for k in ("fixtures", "groups", "scenes", "dmx_map")] == [[], [], [], {}]
    assert DMXEngine(plan).patch == {}
    custom = create_empty_plan("Studio", hall={"ceilingHeight": 11, "stage": "center"})
    assert custom["show_name"] == "Studio"
    assert custom["hall"]["h"] == 11
    assert custom["hall"]["stage"] == "center"
    assert custom["hall"]["d"] == 24
    assert plan == create_empty_plan()


@pytest.mark.parametrize(("template_id", "names", "roles", "params"), [
    ("dimmer_1ch", "Dimmer", "dimmer", "Dimmer"),
    ("rgb_3ch", "Red|Green|Blue", "red green blue", "ColorRGB1"),
    ("rgbw_4ch", "Red|Green|Blue|White", "red green blue white", "ColorRGB1"),
    ("dim_rgbw_5ch", "Dimmer|Red|Green|Blue|White", "dimmer red green blue white", "Dimmer ColorRGB1"),
    ("dim_rgbw_shutter_6ch", "Dimmer|Red|Green|Blue|White|Shutter",
     "dimmer red green blue white shutter", "Dimmer ColorRGB1 Shutter"),
    ("wwcw_3ch", "Dimmer|White|Amber", "dimmer white amber", "Dimmer"),
    ("head_rgbw_12ch", "Pan|Pan Fine|Tilt|Tilt Fine|Dimmer|Shutter|Red|Green|Blue|White|Focus|Zoom",
     "pan other tilt other dimmer shutter red green blue white focus zoom",
     "Dimmer ColorRGB1 Shutter Focus Zoom Pan Tilt"),
])
def test_fixture_template(template_id, names, roles, params):
    roles = roles.split()
    template = FIXTURE_TEMPLATES[template_id]
    assert template["id"] == template_id
    assert template["label"]
    assert template["channels"] == [
        {"offset": offset, "name": name, "role": role}
        for offset, (name, role) in enumerate(zip(names.split("|"), roles, strict=True), 1)
    ]
    assert template["channel_count"] == len(roles)
    assert template["params"] == params.split()
    assert template["color"] == ("rgb" if "red" in roles else "none")
    assert template["moves"] is ("pan" in roles)

    plan = create_empty_plan()
    fixture, = add_fixtures(plan, template_id=template_id)
    assert (fixture["id"], fixture["label"], fixture["x"], fixture["y"]) == (1, template["label"], 0.5, 0.25)
    assert DMXEngine(plan).patch[1][:3] == (1, 0, roles)
    offsets = {role: i for i, role in enumerate(roles, 1)}
    assert plan["dmx_map"][fixture["type"]] == dict(
        dim=offsets.get("dimmer"), r=offsets.get("red"), g=offsets.get("green"),
        b=offsets.get("blue"), has=params.split(),
    )
    fixture["channels"][0]["role"] = "modified"
    assert template["channels"][0]["role"] == roles[0]


def test_list_templates_returns_independent_records():
    listed = list_fixture_templates()
    assert listed == list(FIXTURE_TEMPLATES.values())
    assert len(listed) == 7
    listed[0]["channels"][0]["offset"] = 99
    listed[0]["params"].clear()
    assert list_fixture_templates()[0]["channels"][0]["offset"] == 1
    assert list_fixture_templates()[0]["params"] == ["Dimmer"]


def test_add_multiple_and_find_free_gaps():
    plan = create_empty_plan()
    fixtures = add_fixtures(plan, template_id="rgb_3ch", address=4, count=3, label="Wash")
    assert [f["id"] for f in fixtures] == [1, 2, 3]
    assert [f["address"] for f in fixtures] == [4, 7, 10]
    assert [f["x"] for f in fixtures] == [0.15, 0.5, 0.85]
    assert [f["y"] for f in fixtures] == [0.25] * 3
    assert [f["label"] for f in fixtures] == ["Wash 1", "Wash 2", "Wash 3"]
    assert next_free_address(plan, 1, 3) == 1
    assert next_free_address(plan, 1, 4) == 13
    assert next_free_address(plan, 2, 512) == 1
    auto = add_fixtures(plan, template_id="rgb_3ch", count=2, x=0, y=1, z=2)
    assert [f["id"] for f in auto] == [4, 5]
    assert [f["address"] for f in auto] == [1, 13]
    assert [(f["x"], f["y"], f["z"]) for f in auto] == [(0, 1, 2)] * 2
    assert check_dmx_overlap(plan, 1, 3, 2) == 1
    assert check_dmx_overlap(plan, 1, 4, 3, exclude_id=1) is None
    assert check_dmx_overlap(plan, 2, 4, 3) is None


def test_add_to_legacy_plan_keeps_imported_map_and_uses_max_id():
    plan = create_empty_plan()
    imported, = add_fixtures(plan, template_id="rgb_3ch")
    imported.update(id="19", universe="1", address="1", type="Imported RGB")
    del imported["channel_count"], imported["template_id"]
    plan["dmx_map"]["Imported RGB"] = plan["dmx_map"].pop("rgb_3ch")
    mapping = deepcopy(plan["dmx_map"]["Imported RGB"])

    fixture, = add_fixtures(plan, template_id="dimmer_1ch")
    assert (fixture["id"], fixture["address"]) == (20, 4)
    moved = update_fixture(plan, 19, {"universe": 2})
    assert (moved["universe"], moved["address"]) == (2, 1)
    assert plan["dmx_map"]["Imported RGB"] == mapping
    assert set(DMXEngine(plan).patch) == {19, 20}


def test_validate_patch_and_rollback_failed_batch():
    plan = create_empty_plan()
    add_fixtures(plan, template_id="dimmer_1ch", address=7)
    before = deepcopy(plan)
    with pytest.raises(ValueError, match="overlap with fixture 1"):
        add_fixtures(plan, template_id="rgb_3ch", address=1, count=3)
    with pytest.raises(ValueError, match="exceeds channel 512"):
        add_fixtures(plan, template_id="rgb_3ch", address=510, count=2)
    with pytest.raises(ValueError, match="No free DMX"):
        next_free_address(plan, 1, 512)
    assert plan == before

    full = create_empty_plan()
    add_fixtures(full, template_id="dimmer_1ch", address=5, count=32)
    for address in range(37, 513, 32):
        add_fixtures(full, template_id="dimmer_1ch", address=address, count=min(32, 513 - address))
    before = deepcopy(full)
    with pytest.raises(ValueError, match="No free DMX"):
        add_fixtures(full, template_id="rgbw_4ch", count=2)
    assert full == before
    edge, = add_fixtures(plan, template_id="rgb_3ch", address=510)
    assert edge["address"] == 510


@pytest.mark.parametrize("kwargs", [
    {"template_id": "missing"}, {"count": 0}, {"count": 33}, {"count": True},
    {"universe": 0}, {"universe": 64000}, {"address": 0}, {"address": 513},
    {"address": 1.5}, {"x": float("nan")}, {"z": -1},
])
def test_add_fixture_invalid_values(kwargs):
    plan = create_empty_plan()
    with pytest.raises(ValueError):
        add_fixtures(plan, **{"template_id": "dimmer_1ch", **kwargs})
    assert plan == create_empty_plan()


def test_update_fixture_moves_and_changes_profile():
    plan = create_empty_plan()
    first, = add_fixtures(plan, template_id="dimmer_1ch")
    plan["scenes"] = [{"id": "cue", "snapshot": {"1": {"dim": 50}}, "dmx_channels": {"1": [128]}}]
    moved = update_fixture(plan, first["id"], {
        "label": "New", "universe": 2, "address": 501, "x": 0, "y": 1, "z": 7, "rot": -90,
    })
    assert moved["label"] == "New"
    assert (moved["universe"], moved["address"], moved["x"], moved["y"], moved["z"], moved["rot"]) == (2, 501, 0, 1, 7, -90)
    assert plan["scenes"][0]["dmx_channels"] == {"1": [128]}
    changed = update_fixture(plan, first["id"], {"template_id": "head_rgbw_12ch"})
    assert changed["type"] == changed["template_id"] == "head_rgbw_12ch"
    assert changed["channels"] == FIXTURE_TEMPLATES["head_rgbw_12ch"]["channels"]
    assert changed["channel_count"] == 12
    assert changed["color"] == "rgb" and changed["moves"]
    assert {"Pan", "Tilt", "Focus", "Zoom"} <= set(changed["params"])
    assert plan["scenes"][0]["snapshot"] == plan["scenes"][0]["dmx_channels"] == {}
    assert set(plan["dmx_map"]) == {"head_rgbw_12ch"}
    assert DMXEngine(plan).patch[1][:2] == (2, 500)


@pytest.mark.parametrize(("patch", "error"), [
    ({"address": 2}, "overlap"), ({"template_id": "rgb_3ch"}, "overlap"),
    ({"template_id": "rgb_3ch", "address": 511}, "512"), ({"universe": False}, "universe"),
    ({"rot": 361}, "rot"), ({"label": ""}, "label"),
])
def test_invalid_update_leaves_plan_unchanged(patch, error):
    plan = create_empty_plan()
    add_fixtures(plan, template_id="dimmer_1ch", count=2)
    before = deepcopy(plan)
    with pytest.raises(ValueError, match=error):
        update_fixture(plan, 1, patch)
    with pytest.raises(ValueError, match="Unknown fixture"):
        update_fixture(plan, 3, patch)
    assert plan == before


def test_delete_fixture_cleans_groups_and_scenes():
    plan = create_empty_plan()
    add_fixtures(plan, template_id="dimmer_1ch", count=2)
    plan["groups"] = [{"fixtures": [1, 2]}, {"fixtures": ["1"]}]
    plan["scenes"] = [
        {"id": "cue", "snapshot": {1: {}, "1": {}, "2": {}}, "dmx_channels": {"1": [1], "2": [2]}},
        {"id": "effect", "effect": {"type": "rainbow", "fixture_ids": [1, 2]}},
        {"id": "solo", "kind": "chaser", "effect": {"type": "rainbow", "fixture_ids": [1]}},
    ]
    assert delete_fixture(plan, 1)
    assert not delete_fixture(plan, 1)
    assert [f["id"] for f in plan["fixtures"]] == [2]
    assert plan["groups"] == [{"fixtures": [2]}, {"fixtures": []}]
    assert plan["scenes"][0]["snapshot"] == {"2": {}}
    assert plan["scenes"][0]["dmx_channels"] == {"2": [2]}
    assert plan["scenes"][1]["effect"]["fixture_ids"] == [2]
    assert plan["scenes"][2] == {"id": "solo", "kind": "scene", "snapshot": {}, "dmx_channels": {}}
    assert "dimmer_1ch" in plan["dmx_map"]
    assert list(DMXEngine(plan).patch) == [2]
    assert delete_fixture(plan, 2)
    assert plan["dmx_map"] == {}


def test_delete_fixture_cleans_step_chaser_targets():
    plan = create_empty_plan()
    add_fixtures(plan, template_id="dimmer_1ch", count=2)
    plan["scenes"] = [{
        "id": "chase", "effect": {"type": "step_chaser", "steps": [
            {"items": [{"ids": [1, 2], "dim": 100}, {"ids": [1], "dim": 80}]},
            {"items": [{"ids": [2], "dim": 50}]},
        ]},
    }]
    assert delete_fixture(plan, 1)
    effect = DMXEngine(plan).scenes["chase"]["effect"]
    assert [[item["ids"] for item in step["items"]] for step in effect["steps"]] == [[[2]], [[2]]]


def test_save_hall_preserves_geometry_and_accepts_layout_payload():
    plan = create_empty_plan()
    plan["hall"].update(trusses=[{"id": "t2"}], markers=[{"id": "fm2"}])
    plan["focus_markers"] = [{"id": "fm1"}]
    hall = save_hall(plan, {"a": "hall_save", "hall": {
        "w": 200, "d": 200, "ceilingHeight": 60, "stage": "right", "stageDepth": 100,
        "stageWidth": 50, "stageOffset": 0.5, "stageHeight": 1, "stageShape": "rect",
    }})
    assert hall is plan["hall"]
    assert [hall[k] for k in ("w", "d", "h", "ceilingHeight", "stageDepth")] == [200, 200, 60, 60, 100]
    assert hall["trusses"] == [{"id": "t2"}] and hall["markers"] == [{"id": "fm2"}]
    assert plan["focus_markers"] == [{"id": "fm1"}]
    assert save_hall(plan, {"w": 2, "d": 2, "h": 2, "stageDepth": 0.5, "stageWidth": 2})["ceilingHeight"] == 2


@pytest.mark.parametrize("patch", [
    {"w": True}, {"w": 1.9}, {"d": 201}, {"h": float("inf")}, {"ceilingHeight": 61},
    {"stageDepth": 0.49}, {"stageDepth": 101}, {"stage": "unknown"}, {"stageOffset": -1},
    {"stageWidth": 0.09}, {"stageWidth": 201}, {"stageHeight": -1}, {"stageHeight": 21},
    {"stageOffset": 1.1}, {"stageShape": "unknown"}, {"stageShape": []},
])
def test_invalid_hall_leaves_plan_unchanged(patch):
    plan = create_empty_plan()
    with pytest.raises(ValueError):
        save_hall(plan, {"hall": patch})
    assert plan == create_empty_plan()


@pytest.mark.parametrize("nested", [False, True])
def test_truss_create_update_delete(nested):
    plan = create_empty_plan()
    section = plan["hall"] if nested else plan
    section["trusses"] = []
    truss = save_truss(plan, {"a": "truss_save", "label": "Front", "x1": 0, "y1": 0.2, "x2": 1, "y2": 0.2, "z": 4})
    assert truss == {"id": "t1", "label": "Front", "x1": 0, "y1": 0.2, "x2": 1, "y2": 0.2, "z": 4}
    fixture, = add_fixtures(plan, template_id="dimmer_1ch")
    fixture.update(truss_id=truss["id"], truss_t=0.25)
    updated = save_truss(plan, {"truss": {"id": truss["id"], "y1": 0.5, "y2": 0.5, "z": 6}})
    assert section["trusses"] == [updated]
    fixture = plan["fixtures"][0]
    assert (fixture["x"], fixture["y"], fixture["z"]) == (0.25, 0.5, 6)
    with pytest.raises(ValueError, match="x1"):
        save_truss(plan, {"id": truss["id"], "x1": -0.1})
    assert section["trusses"] == [updated]
    assert delete_truss(plan, truss["id"])
    assert not delete_truss(plan, truss["id"])
    assert "truss_id" not in fixture and "truss_t" not in fixture


@pytest.mark.parametrize(("nested", "key"), [(False, "focus_markers"), (True, "markers")])
def test_focus_marker_create_update_delete(nested, key):
    plan = create_empty_plan()
    section = plan["hall"] if nested else plan
    section[key] = []
    marker = save_focus_marker(plan, {"a": "focus_marker_save", "label": "Solo", "x": 0.4, "y": 0.5})
    assert marker == {"id": "fm1", "label": "Solo", "x": 0.4, "y": 0.5,
                      "icon": "target", "color": "#f59e0b", "calibrations": {}}
    marker["calibrations"]["7"] = {"pan": 15, "tilt": 30}
    updated = save_focus_marker(plan, {"focus_marker": {"id": marker["id"], "icon": "mic", "color": "#123456"}})
    assert (updated["icon"], updated["color"]) == ("mic", "#123456")
    assert updated["calibrations"] == {"7": {"pan": 15, "tilt": 30}}
    with pytest.raises(ValueError, match="RRGGBB"):
        save_focus_marker(plan, {"id": marker["id"], "color": "blue"})
    with pytest.raises(ValueError, match="Unknown focus_marker"):
        save_focus_marker(plan, {"id": "missing"})
    assert section[key] == [updated]
    assert delete_focus_marker(plan, marker["id"])
    assert not delete_focus_marker(plan, marker["id"])
    assert section[key] == []


@pytest.mark.parametrize(("stage", "shape"), [
    ("top-left", "rect"), ("top-right", "diagonal"), ("bottom-left", "arc"),
    ("bottom-right", "curved"), ("bottom-right", "round"),
])
def test_save_corner_stage(stage, shape):
    fields = dict(stage=stage, stageShape=shape, stageWidth=200, stageHeight=20, stageOffset=1)
    hall = create_empty_plan(hall=fields)["hall"]
    assert {key: hall[key] for key in fields} == fields
    plan = {"hall": hall}
    assert save_hall(plan, {"stageWidth": 0.1, "stageHeight": 0, "stageOffset": 0}) == {
        **hall, "stageWidth": 0.1, "stageHeight": 0, "stageOffset": 0,
    }


def _ws_frame(ws, predicate):
    for _ in range(25):
        frame = ws.receive_json()
        if predicate(frame):
            return frame
    pytest.fail("Expected WebSocket frame was not received")


def _ws_action(ws, action, *, ok=True, **fields):
    request_id = str(uuid.uuid4())
    ws.send_json(dict(a=action, request_id=request_id, **fields))
    ack = _ws_frame(ws, lambda frame: frame.get("request_id") == request_id)
    assert ack["ok"] is ok, ack
    return ack


def _ws_config(ws):
    return _ws_frame(ws, lambda frame: "config" in frame)["config"]


def test_templates_and_new_show(tmp_path):
    initial = create_empty_plan("Previous")
    add_fixtures(initial, template_id="dimmer_1ch")
    state_path = tmp_path / "state.json"
    shows_dir = tmp_path / "library"
    app = create_artnet_app(initial, dry_run=True, state_path=state_path, shows_dir=shows_dir)
    with TestClient(app) as client, client.websocket_connect("/ws") as ws:
        assert ws.receive_json()["status"]["artnet"]["fixture_crud"] is True
        assert _ws_config(ws)["show"] == "Previous"
        assert client.get("/api/artnet/templates").json() == {"templates": list_fixture_templates()}
        assert client.post("/api/artnet/shows/new", json={"name": "../bad"}).status_code == 400
        assert client.post("/api/artnet/shows/new", json={}).json()["current"] == "New Show"
        hall = {"stage": "top-right", "stageShape": "arc"}
        response = client.post("/api/artnet/shows/new", json={"name": "Studio", "hall": hall})
        assert response.status_code == 200
        data = response.json()
        assert {k: data[k] for k in ("ok", "current", "fixtures", "groups", "scenes")} == {
            "ok": True, "current": "Studio", "fixtures": 0, "groups": 0, "scenes": 0,
        }
        assert [show["name"] for show in data["shows"]] == ["New Show", "Studio"]
        studio = _ws_frame(ws, lambda frame: frame.get("config", {}).get("show") == "Studio")
        assert studio["config"]["hall"]["stage"] == hall["stage"]
        assert client.get("/api/artnet/status").json()["universes"] == {}
    assert (shows_dir / "Studio.luma.json").is_file()
    reloaded = create_artnet_app(initial, dry_run=True, state_path=state_path).state.engine
    assert reloaded.show_name == "Studio"
    assert reloaded.render_universes() == {}


def test_ws_hall_truss_and_focus_marker(tmp_path):
    state_path = tmp_path / "state.json"
    app = create_artnet_app(create_empty_plan(), dry_run=True, state_path=state_path)
    hall = dict(stage="bottom-left", stageWidth=6, stageHeight=4, stageOffset=0.25, stageShape="diagonal")
    with TestClient(app) as client, client.websocket_connect("/ws") as ws:
        _ws_config(ws)
        _ws_action(ws, "hall_save", hall=hall)
        config = _ws_config(ws)
        assert {key: config["hall"][key] for key in hall} == hall
        _ws_action(ws, "truss_save", label="Front", x1=0, y1=0.2, x2=1, y2=0.2, z=4)
        truss, = _ws_config(ws)["trusses"]
        assert truss["label"] == "Front"
        _ws_action(ws, "focus_marker_save", label="Solo", x=0.4, y=0.5)
        marker, = _ws_config(ws)["focus_markers"]
        assert marker["label"] == "Solo"
        exported = client.get("/api/artnet/shows/export").json()
        assert exported["trusses"] == [truss] and exported["focus_markers"] == [marker]
        _ws_action(ws, "truss_delete", id=truss["id"])
        assert _ws_config(ws)["trusses"] == []
        _ws_action(ws, "focus_marker_delete", id=marker["id"])
        assert _ws_config(ws)["focus_markers"] == []
    reloaded = create_artnet_app(dry_run=True, state_path=state_path).state.engine
    assert reloaded.plan["hall"]["stageHeight"] == 4
    assert reloaded.plan["trusses"] == reloaded.plan["focus_markers"] == []


def test_ws_fixture_crud_and_render(tmp_path):
    state_path = tmp_path / "state.json"
    app = create_artnet_app(dry_run=True, state_path=state_path)
    with TestClient(app) as client, client.websocket_connect("/ws") as ws, client.websocket_connect("/ws") as observer:
        _ws_config(ws)
        _ws_config(observer)
        result = _ws_action(ws, "fixture_add", template_id="dimmer_1ch", label="Key",
                            universe=2, address=10, x=0.3, y=0.7, z=2)
        fixture, = result["added"]
        fid = fixture["id"]
        config = _ws_config(ws)
        assert config["fixtures"] == _ws_config(observer)["fixtures"] == [fixture]
        assert str(fid) in _ws_frame(observer, lambda frame: str(fid) in frame.get("live", {}))["live"]
        error = _ws_action(ws, "fixture_add", ok=False, template_id="rgb_3ch", universe=2, address=9)
        assert "overlap" in error["err"].lower()
        assert client.get("/api/artnet/shows/export").json()["fixtures"] == [fixture]

        _ws_action(observer, "select_fixtures", ids=[fid])
        _ws_action(observer, "dim", v=50)
        _ws_action(ws, "fixture_update", id=str(fid), label="Front key", universe=3, address=512)
        updated, = _ws_config(ws)["fixtures"]
        assert (updated["label"], updated["universe"], updated["address"]) == ("Front key", 3, 512)
        universes = client.get("/api/artnet/status").json()["universes"]
        assert list(universes) == ["3"] and universes["3"][-1] == 128
        reloaded = create_artnet_app(dry_run=True, state_path=state_path).state.engine
        assert reloaded.fixtures[fid] == updated and list(reloaded.render_universes()) == [3]

        _ws_action(observer, "dim", v=75, fade=5)
        _ws_action(ws, "fixture_delete", id=fid)
        assert _ws_config(ws)["fixtures"] == []
        _ws_action(observer, "dim", ok=False, v=30)
        assert _ws_frame(ws, lambda frame: frame.get("live") == {})["live"] == {}
        assert client.get("/api/artnet/status").json()["universes"] == {}
        assert app.state.engine.manual == {}


def test_artnet_sniff_and_diag_queue(monkeypatch):
    from scripts.relay.app import _valid_report

    capture_started, capture_release = Event(), Event()
    result = {"captured_at": "2026-12-14T12:00:00+00:00", "packets": 7, "sources": [], "universes": {}}

    def fake_sniff(**kwargs):
        capture_started.set()
        assert capture_release.wait(timeout=5)
        return result

    sniff = Mock(side_effect=fake_sniff)
    relay = Mock()
    relay.put.return_value = {"state": "sent", "number": 123}
    monkeypatch.setattr("ma2panel.artnet_server.sniff_dmx", sniff)
    monkeypatch.setattr("ma2panel.artnet_diag.Relay", lambda: relay)
    app = create_artnet_app(dry_run=True)
    with TestClient(app) as client, ThreadPoolExecutor(max_workers=1) as pool:
        idle = client.get("/api/diag/upload").json()
        assert idle["state"] == "idle" and idle["last_sniff_at"] is None and idle["sniff_running"] is False
        pending = pool.submit(client.post, "/api/artnet/sniff", json={"seconds": 99})
        try:
            assert capture_started.wait(timeout=5)
            assert client.get("/api/diag/upload").json()["sniff_running"] is True
            assert client.post("/api/artnet/sniff", json={}).status_code == 409
        finally:
            capture_release.set()
        assert pending.result(timeout=5).json() == {"ok": True, "sniff": result}
        sniff.assert_called_once_with(seconds=10.0, merger=app.state.merger)
        assert client.post("/api/artnet/sniff", json={"seconds": -1}).status_code == 200
        sniff.assert_called_with(seconds=0.5, merger=app.state.merger)
        assert client.post("/api/artnet/sniff").status_code == 200
        sniff.assert_called_with(seconds=4.0, merger=app.state.merger)

        report_id = str(uuid.uuid4())
        payload = {"report_id": report_id, "description": "Check node"}
        headers = {"X-Diag-Upload": "1"}
        assert client.post("/api/diag/queue", json=payload).status_code == 403
        assert client.post("/api/diag/queue", headers=headers, content=b" " * 8193).status_code == 400
        relay.put.assert_not_called()
        queued = client.post("/api/diag/queue", json=payload, headers=headers)
        assert queued.status_code == 200
        status = queued.json()
        assert status["ok"] is True and status["state"] == "sent" and status["number"] == 123
        assert status["last_sniff_at"] == result["captured_at"] and status["sniff_running"] is False
        assert client.get("/api/diag/upload").json() == status
        sent_id, report = relay.put.call_args.args
        assert sent_id == report_id and _valid_report(report)
        assert "sniff: packets=7" in report["description"] and "note: Check node" in report["description"]


def test_shows_new_refuses_to_overwrite_existing(tmp_path):
    shows_dir = tmp_path / "shows"
    app = create_artnet_app(create_empty_plan("Base"), dry_run=True, shows_dir=shows_dir)
    with TestClient(app) as client:
        assert client.post("/api/artnet/shows/new", json={"name": "Concert"}).status_code == 200
        original = (shows_dir / "Concert.luma.json").read_text(encoding="utf-8")
        dup = client.post("/api/artnet/shows/new", json={"name": "Concert"})
        assert dup.status_code == 409
        assert (shows_dir / "Concert.luma.json").read_text(encoding="utf-8") == original


def test_dropped_universe_receives_zero_frame_on_delete_and_move(tmp_path):
    app = create_artnet_app(dry_run=True, state_path=tmp_path / "state.json")
    sent_frames = []
    real_send = app.state.transport.send_frame

    def spy_send(frames):
        sent_frames.append({u: bytes(buf) for u, buf in frames.items()})
        return real_send(frames)

    app.state.transport.send_frame = spy_send
    with TestClient(app) as client, client.websocket_connect("/ws") as ws:
        _ws_config(ws)
        fid = _ws_action(ws, "fixture_add", template_id="dimmer_1ch", universe=2, address=1)["added"][0]["id"]
        _ws_config(ws)
        _ws_action(ws, "select_fixtures", ids=[fid])
        _ws_action(ws, "dim", v=100)
        # Move fixture from universe 2 to universe 3 -> universe 2 must receive a zero frame.
        sent_frames.clear()
        _ws_action(ws, "fixture_update", id=fid, universe=3, address=1)
        _ws_config(ws)
        app.state.show.flush(app.state.show.render_merged(), 1e9, force=True)
        assert any(2 in frame and frame[2] == bytes(512) for frame in sent_frames)
        # Delete last fixture on universe 3 -> universe 3 must receive a zero frame.
        sent_frames.clear()
        _ws_action(ws, "fixture_delete", id=fid)
        _ws_config(ws)
        app.state.show.flush(app.state.show.render_merged(), 1e9, force=True)
        assert any(3 in frame and frame[3] == bytes(512) for frame in sent_frames)
