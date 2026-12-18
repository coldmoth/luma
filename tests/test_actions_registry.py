import json

import pytest
from fastapi.testclient import TestClient

from ma2panel.actions import (
    ACTION_SPECS, evaluate_action_readiness, get_action_spec, list_action_specs,
    resolve_ws_payload, serialize_action_spec,
)
from ma2panel.artnet_server import ACTIONS, SUPPORTED, create_artnet_app
from ma2panel.bridge import create_app
from ma2panel.commands import READINESS_ACTIONS, load_config
from test_bridge import CONFIG


def test_registry_matches_driver_protocols():
    for action_id, spec in ACTION_SPECS.items():
        assert get_action_spec(action_id) is spec
        assert spec.id == action_id
        assert set(spec.phases) == set(spec.ws_actions)
        assert json.loads(json.dumps(serialize_action_spec(spec))) == serialize_action_spec(spec)
        for phase, ws_action in spec.ws_actions.items():
            category = spec.release_category if phase == "release" else spec.category
            if "ma2" in spec.drivers:
                assert ws_action in READINESS_ACTIONS[category]
            if "artnet" in spec.drivers:
                assert ws_action in SUPPORTED
                assert ws_action in ACTIONS[category]


def test_flash_release_uses_recovery_readiness():
    denied = {"code": "show_mismatch", "message": "Show changed"}
    readiness = {
        "light": dict.fromkeys(("scene_flash_start", "scene_flash_ping", "scene_flash_stop"), denied),
        "recovery": {"scene_flash_stop": None},
    }
    for phase, command in (("press", "scene_flash_start"), ("hold", "scene_flash_ping")):
        assert evaluate_action_readiness("scene.flash", readiness, phase=phase) == {
            "ok": False, "blocked": denied, "ws_action": command, "category": "light",
        }
    assert evaluate_action_readiness("scene.flash", readiness, phase="release") == {
        "ok": True, "blocked": None, "ws_action": "scene_flash_stop", "category": "recovery",
    }
    readiness["recovery"]["scene_flash_stop"] = denied
    assert evaluate_action_readiness("scene.flash", readiness, phase="release")["blocked"] == denied


def test_recovery_entry_overrides_declared_category():
    denied = {"code": "halted"}
    readiness = {"light": {"scene_off": denied}, "recovery": {"scene_off": None}}
    assert evaluate_action_readiness("scene.off", readiness) == {
        "ok": True, "blocked": None, "ws_action": "scene_off", "category": "recovery",
    }


@pytest.mark.parametrize(("action_id", "driver"), [
    ("group.master", "artnet"), ("bpm.tap", "artnet"), ("fixture.jog", "ma2"),
    ("desk.page", "ma2"), ("bridge.halt", "ma2"), ("bridge.resume", "ma2"),
])
def test_driver_support(action_id, driver):
    other = "ma2" if driver == "artnet" else "artnet"
    spec = get_action_spec(action_id)
    readiness = {spec.category: {spec.ws_actions["press"]: None}}
    assert evaluate_action_readiness(action_id, readiness, driver=driver)["ok"]
    assert evaluate_action_readiness(action_id, readiness, driver=other)["blocked"]["code"] == "unsupported"


def test_readiness_fails_closed_when_missing():
    for readiness in (None, {}, {"light": {}}):
        res = evaluate_action_readiness("scene.go", readiness, driver="artnet")
        assert res["ok"] is False
        assert res["blocked"]["code"] == "readiness_unavailable"
        assert res["ws_action"] == "scene_go"
        assert res["category"] is None


def test_frontend_and_backend_registries_have_full_field_parity():
    import shutil
    import subprocess
    from pathlib import Path

    node = shutil.which("node")
    if not node:
        pytest.skip("node not installed")
    registry_path = Path(__file__).resolve().parents[1] / "luma-lab" / "src" / "actions" / "registry.mjs"
    script = (
        f"import {{ ACTION_SPECS }} from {json.dumps(registry_path.as_uri())};"
        "console.log(JSON.stringify(ACTION_SPECS.map((s) => ({"
        "id: s.id, kind: s.kind, category: s.category, phases: s.phases, ws_actions: s.wsActions,"
        "release_category: s.releaseCategory, drivers: s.drivers, target_type: s.targetType,"
        "midi_bindable: s.midiBindable, value_range: s.valueRange"
        "}))));"
    )
    out = subprocess.check_output([node, "--input-type=module", "-e", script], text=True)
    frontend_specs = json.loads(out)
    assert frontend_specs == list_action_specs()


def test_readiness_validates_id_and_phase_before_driver():
    unknown = evaluate_action_readiness("unknown", None, driver="unknown", phase="unknown")
    invalid = evaluate_action_readiness("scene.go", None, driver="unknown", phase="release")
    assert unknown["blocked"]["code"] == "unknown_action"
    assert invalid["blocked"]["code"] == "invalid_phase"
    for result in (unknown, invalid):
        assert result["ok"] is False
        assert result["ws_action"] is result["category"] is None


@pytest.mark.parametrize(("action_id", "kwargs", "expected"), [
    ("scene.toggle", {"target": "s1"}, {"a": "scene_go", "id": "s1"}),
    ("scene.toggle", {"target": "s1", "phase": "off"}, {"a": "scene_off", "id": "s1"}),
    ("scene.flash", {"target": "s1", "phase": "hold", "extra": {"flash_token": "one"}},
     {"a": "scene_flash_ping", "id": "s1", "flash_token": "one"}),
    ("scene.level", {"target": "s1", "value": 0}, {"a": "scene_fader", "id": "s1", "v": 0}),
    ("master.level", {"value": 100}, {"a": "master", "v": 100}),
    ("bpm.set", {"value": 30}, {"a": "bpm_set", "bpm": 30}),
    ("bpm.set", {"value": 240}, {"a": "bpm_set", "bpm": 240}),
    ("group.master", {"target": "g1", "value": 12.5}, {"a": "group_master_set", "id": "g1", "v": 12.5}),
    ("group.mute", {"target": "g1"}, {"a": "group_master_set", "id": "g1", "v": 0}),
    ("group.mute", {"target": "g1", "phase": "off", "value": 48},
     {"a": "group_master_set", "id": "g1", "v": 48}),
    ("desk.page", {"target": "999"}, {"a": "page_go", "n": 999}),
    ("fixture.dim", {"value": 20}, {"a": "dim", "v": 20}),
    ("fixture.jog", {"extra": {"pan": -45, "tilt": 45, "mirror": True}},
     {"a": "jog", "pan": -45, "tilt": 45, "mirror": True}),
    ("blackout.toggle", {"extra": {"target": "restore", "blackout_epoch": 2}},
     {"a": "blackout", "target": "restore", "blackout_epoch": 2}),
    ("group.select", {"target": "g1"}, {"a": "select_group", "id": "g1"}),
])
def test_resolve_ws_payload(action_id, kwargs, expected):
    assert resolve_ws_payload(action_id, **kwargs) == expected


@pytest.mark.parametrize("value", [True, float("nan"), float("inf"), -float("inf"), -1, 101, None, "50"])
def test_resolve_rejects_invalid_level(value):
    with pytest.raises(ValueError):
        resolve_ws_payload("scene.level", target="s1", value=value)


@pytest.mark.parametrize(("action_id", "kwargs"), [
    ("unknown", {}), ("scene.go", {"phase": "hold", "target": "s1"}),
    ("scene.level", {"value": 50}), ("group.select", {"target": ""}),
    ("group.mute", {"phase": "off", "target": "g1"}),
    ("desk.page", {"target": "1000"}), ("desk.page", {"target": "1.5"}),
    ("bpm.set", {"value": 29}), ("bpm.set", {"value": 241}),
    ("fixture.dim", {"value": 50, "target": "1"}),
    ("fixture.dim", {"value": 50, "extra": {"ids": [1]}}),
    ("fixture.jog", {"extra": {"pan": True, "tilt": 0}}),
    ("fixture.jog", {"extra": {"pan": 0}}),
    ("scene.off", {"target": "s1", "extra": {"a": "scene_go"}}),
    ("master.level", {"value": 50, "extra": {"v": 100}}),
])
def test_resolve_rejects_invalid_parameters(action_id, kwargs):
    with pytest.raises(ValueError):
        resolve_ws_payload(action_id, **kwargs)


@pytest.mark.parametrize("driver", ["artnet", "ma2"])
def test_actions_endpoint(driver, tmp_path):
    if driver == "ma2":
        app = create_app(load_config(CONFIG), mock=True, config_path=str(tmp_path / "config.json"))
    else:
        app = create_artnet_app(dry_run=True, shows_dir=tmp_path / "shows")

    with TestClient(app) as client:
        for query, midi_only in (("", False), ("?midi_only=1", True), ("?midi_only=true", True)):
            response = client.get("/api/actions" + query)
            assert response.status_code == 200
            assert response.json() == {
                "ok": True, "driver": driver, "actions": list_action_specs(driver=driver, midi_only=midi_only),
            }
            actions = {action["id"]: action for action in response.json()["actions"]}
            assert "scene.flash" in actions
            assert ("group.master" in actions) == (driver == "artnet")
            assert ("fixture.jog" in actions) == (driver == "ma2" and not midi_only)
            if midi_only:
                assert all(action["midi_bindable"] for action in actions.values())
