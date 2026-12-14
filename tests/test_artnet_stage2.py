import json

import pytest
from fastapi.testclient import TestClient

from ma2panel.artnet_driver import DMXEngine, build_artdmx_packet
from ma2panel.artnet_server import create_artnet_app


EMITTERS = ["red", "green", "blue", "white", "amber", "uv"]
INTENSITY_ROLES = ["dimmer", *EMITTERS, "strobe", "shutter", "dimmer2"]
POSITION_ROLES = ["pan", "tilt", "pan_fine", "tilt_fine", "zoom", "focus", "gobo"]
CUE_INTENSITIES = [180, 122, 42, 63, 74, 81, 96, 101, 110, 125]
CUE_POSITION = [142, 154, 166, 178, 181, 193, 205]


@pytest.fixture
def plan():
    def fixture(fid, address, roles):
        return {
            "id": fid, "universe": 1, "address": address, "channel_count": len(roles),
            "channels": [{"offset": offset, "role": role} for offset, role in enumerate(roles, 1)],
        }

    return {
        "show_name": "Stage 2",
        "scene_fade": 6,
        "fixtures": [
            fixture(1, 1, INTENSITY_ROLES + POSITION_ROLES),
            fixture(2, 33, EMITTERS[:4]),
        ],
        "scenes": [
            {"id": "cue", "dmx_channels": {"1": CUE_INTENSITIES + CUE_POSITION, "2": [20, 40, 60, 80]}},
            {"id": "layer", "kind": "layer", "fade_s": 0, "dmx_channels": {"1": [200] + CUE_INTENSITIES[1:] + CUE_POSITION}},
        ],
    }


def _receive(ws, predicate):
    for _ in range(60):
        message = ws.receive_json()
        if predicate(message):
            return message
    pytest.fail("Expected WebSocket message was not received")


def _send(ws, action, *, ok=True, **fields):
    ws.send_json({"a": action, "request_id": action, **fields})
    reply = _receive(ws, lambda msg: msg.get("request_id") == action)
    assert reply["ok"] is ok, reply
    return reply


def _channels(engine, fid, now=None):
    universe, start, roles, _ = engine.patch[fid]
    return list(engine.render_universes(now)[universe][start:start + len(roles)])


def test_white_ws_capture_keeps_white_independent_of_rgb(plan):
    app = create_artnet_app(plan, dry_run=True)
    engine = app.state.engine
    with TestClient(app) as client, client.websocket_connect("/ws") as ws:
        status = _receive(ws, lambda msg: "status" in msg)["status"]
        assert status["capabilities"]["rgbw"] is True
        assert status["readiness"]["actions"]["light"]["white"] is None
        _send(ws, "select_fixtures", ids=[1])
        _send(ws, "white", v=50)
        _send(ws, "white", ids=["2"], w=80)
        assert _channels(engine, 1)[4] == 128
        assert _channels(engine, 2) == [0, 0, 0, 204]
        live = _receive(ws, lambda msg: msg.get("live", {}).get("2", {}).get("w") == 80)
        for key in ("live", "shown"):
            assert live[key]["2"]["dim"] == live[key]["2"]["w"] == 80
            assert live[key]["2"]["manual"] is True
            assert live[key]["2"]["muted"] is False

        _send(ws, "color", ids=["2"], rgb=[100, 25, 0])
        _send(ws, "color", ids=["2"], rgb=[25, 0, 100], w=None)
        assert _channels(engine, 2) == [64, 0, 255, 204]
        _send(ws, "color", ids=["2"], rgb=[25, 0, 100], w=120)
        assert _channels(engine, 2)[3] == 255
        _send(ws, "white", ids=["2"], v=-10)
        assert _channels(engine, 2)[3] == 0
        _send(ws, "color", ids=["2"], rgb=[0, 0, 0], w=35)
        _send(ws, "color", ids=["2"], rgb=[100, 100, 100], w="70", ok=False)
        _send(ws, "white", ids=["999"], v=100, ok=False)
        assert _channels(engine, 2) == [0, 0, 0, 89]

        _send(ws, "scene_create", label="White capture", fade_in_s=1, fade_out_s=3)
        scene = next(scene for scene in engine.scenes.values() if scene["label"] == "White capture")
        assert scene["dmx_channels"]["1"][4] == 128
        assert scene["dmx_channels"]["2"] == [0, 0, 0, 89]
        assert scene["snapshot"]["2"]["w"] == scene["snapshot"]["2"]["dim"] == 34.9
        assert (scene["fade_s"], scene["fade_in_s"], scene["fade_out_s"]) == (1, 1, 3)


def test_mute_overrides_htp_manual_and_software_strobe_but_keeps_position(plan):
    engine = DMXEngine(plan)
    engine.scene_go("cue", fade=0, now=0)
    engine.scene_go("layer", now=0)
    assert _channels(engine, 1) == [200] + CUE_INTENSITIES[1:] + CUE_POSITION
    strobe = engine.create_effect_scene("Strobe", {
        "type": "strobe", "fixture_ids": [1], "mode": "software", "rate_hz": 10,
    })
    engine.scene_go(strobe["id"], fade=0, now=0)
    assert _channels(engine, 1, now=0)[0] == 255
    assert _channels(engine, 1, now=.05)[0] == 0
    engine.set_manual([1], "w", 100, now=.1)
    assert _channels(engine, 1, now=.1)[4] == 255
    engine.set_fixture_mute(["1"])
    for now in (.1, .15):
        assert _channels(engine, 1, now) == [0] * len(INTENSITY_ROLES) + CUE_POSITION
        assert _channels(engine, 2) == [20, 40, 60, 80]
    engine.set_manual([1], "dim", 0, now=.15)
    assert engine.manual_override_state() == (["1"], ["1"])
    engine.set_manual([1], "dim", 50, now=.15)
    assert engine.manual_override_state() == (["1"], [])
    assert _channels(engine, 1)[0] == 128
    engine.set_fixture_mute(["1"])
    engine.programmer_clear()
    assert engine.manual_override_state() == ([], [])


@pytest.mark.parametrize("mode", ["htp", "ltp_luma", "ltp_external"])
def test_fixture_mute_applies_after_artnet_in_merge(plan, mode):
    app = create_artnet_app(plan, dry_run=True, merge_mode=mode)
    engine, merger, show = app.state.engine, app.state.merger, app.state.show
    merger.enabled = True
    packet = build_artdmx_packet(0, bytes([255]) * 512, 1)
    assert merger.ingest_packet(packet, sender_ip="192.0.2.1", now=0)
    assert show.render_merged(now=0)[1] == bytes([255]) * 512
    engine.set_fixture_mute(["1"])
    frame = show.render_merged(now=0)[1]
    assert frame[:len(INTENSITY_ROLES)] == bytes(len(INTENSITY_ROLES))
    assert frame[len(INTENSITY_ROLES):] == bytes([255]) * (512 - len(INTENSITY_ROLES))


def test_release_only_clears_one_fixtures_values_order_and_ramps(plan):
    engine = DMXEngine(plan)
    engine.scene_go("cue", fade=0, now=0)
    engine.scene_go("layer", fade=4, now=0)
    engine.set_manual([1, 2], "w", 100, fade=4, now=0)
    engine.set_manual([1, 2], "rgb", [100, 50, 25], fade=4, now=0)
    engine.set_fixture_mute(["1", "2"])
    assert engine.release_fixtures(["1", "1"]) == 1
    assert engine.release_fixtures(["1"]) == 0
    assert engine.manual_override_state() == (["2"], ["2"])
    assert set(engine.manual) == {2}
    assert set(engine._manual_order) == {(2, "w"), (2, "rgb")}
    assert set(engine._ramps) == {("layer", "scene"), (2, "w"), (2, "rgb")}
    assert _channels(engine, 1, now=2) == CUE_INTENSITIES + CUE_POSITION
    assert engine.scene_faders["layer"] == 50
    assert _channels(engine, 2) == [0, 0, 0, 0]
    engine.set_fixture_mute(["2"], False)
    assert _channels(engine, 2)[3] == 167
    engine.set_fixture_mute(["1"])
    assert engine.release_fixtures(["1", "2"]) == 2
    assert _channels(engine, 2) == [20, 40, 60, 80]


def test_mute_and_release_ws_announce_overrides_and_keep_selection(plan):
    app = create_artnet_app(plan, dry_run=True)
    with TestClient(app) as client, client.websocket_connect("/ws") as ws:
        status = _receive(ws, lambda msg: "status" in msg)["status"]
        assert status["capabilities"]["fixture_release"] is True
        assert status["artnet"]["manual_fixtures"] == status["artnet"]["muted_fixtures"] == []
        _send(ws, "scene_go", id="cue", fade=0)
        _send(ws, "select_fixtures", ids=[1])
        _send(ws, "fixture_mute", ids=["2"], muted="false", ok=False)
        _send(ws, "fixture_mute", ids=["999"], ok=False)
        _send(ws, "fixture_mute", ids=["2"])
        _send(ws, "fixture_mute")
        status = _receive(ws, lambda msg: msg.get("status", {}).get("artnet", {}).get("muted_fixtures") == ["1", "2"])
        assert status["status"]["artnet"]["manual_fixtures"] == ["1", "2"]
        live = _receive(ws, lambda msg: all(msg.get("live", {}).get(fid, {}).get("muted") for fid in ("1", "2")))
        for key in ("live", "shown"):
            for fid in ("1", "2"):
                assert live[key][fid]["dim"] == 0
                assert live[key][fid]["manual"] is live[key][fid]["muted"] is True
        assert _send(ws, "fixture_release", ids=["2"])["released"] == 1
        _send(ws, "dim", v=50)
        live = _receive(ws, lambda msg: msg.get("live", {}).get("2", {}).get("w", 0) > 0
                        and msg["live"]["1"]["manual"] and not msg["live"]["1"]["muted"])
        assert live["live"]["2"]["manual"] is live["live"]["2"]["muted"] is False
        assert _send(ws, "fixture_release")["released"] == 1


def test_cue_fade_priority_legacy_global_and_blinder(plan):
    engine = DMXEngine(plan)
    cue = engine.set_scene_fade("cue", fade_in_s=2, fade_out_s=4)
    assert cue["fade_s"] == 2
    engine.scene_go("cue", now=0)
    _channels(engine, 1, now=1)
    assert engine.scene_faders["cue"] == 50
    engine.scene_off("cue", now=2)
    _channels(engine, 1, now=3)
    assert engine.scene_faders["cue"] == 75
    engine.scene_go("cue", fade=0, now=3)
    assert engine.scene_faders["cue"] == 100
    engine.scene_off("cue", fade=0, now=3)
    assert engine.scene_faders["cue"] == 0

    engine.set_scene_fade("cue", fade_in_s=None)
    assert engine.scene_view("cue")["fade_out_s"] == 4
    engine.set_scene_fade("cue", fade_out_s=None)
    engine.scene_go("cue", now=4)
    _channels(engine, 1, now=7)
    assert engine.scene_faders["cue"] == 50
    engine.scene_off("cue", now=10)
    _channels(engine, 1, now=13)
    assert engine.scene_faders["cue"] == 50

    assert engine.scene_view("layer")["fade_in_s"] is engine.scene_view("layer")["fade_out_s"] is None
    engine.scene_go("layer", now=13)
    assert engine.scene_faders["layer"] == 100
    blinder = engine.create_effect_scene("Blinder", {
        "type": "blinder", "fixture_ids": [1], "attack_s": 2, "release_s": 4,
    }, fade_s=5)
    sid = blinder["id"]
    engine.scene_go(sid, now=14)
    engine.tick(15)
    assert engine.scene_faders[sid] == 50
    engine.scene_off(sid, now=16)
    engine.tick(18)
    assert engine.scene_faders[sid] == 50
    engine.set_scene_fade(sid, fade_in_s=0, fade_out_s=0)
    engine.scene_go(sid, now=18)
    assert engine.scene_faders[sid] == 100
    engine.scene_off(sid, now=18)
    assert engine.scene_faders[sid] == 0


def test_scene_set_fade_ws_persists_broadcasts_and_round_trips(plan, tmp_path):
    path = tmp_path / "state.json"
    app = create_artnet_app(plan, dry_run=True, state_path=path)
    with TestClient(app) as client, client.websocket_connect("/ws") as ws, client.websocket_connect("/ws") as peer:
        revision = _receive(ws, lambda msg: "config" in msg)["config"]["revision"]
        _receive(peer, lambda msg: "config" in msg)
        cue_identity = app.state.engine.scenes["cue"]["identity"]
        _send(ws, "scene_rename", id="cue", label="Renamed", config_revision=revision)
        renamed_cfg = _receive(ws, lambda msg: bool(msg.get("config", {}).get("scenes", []))
                               and msg["config"]["scenes"][0].get("label") == "Renamed")["config"]
        _send(ws, "scene_set_fade", id="cue", scene_identity=cue_identity, config_revision=revision,
              fade_in_s=0, fade_out_s=4.5, ok=False)
        updated = _send(ws, "scene_set_fade", id="cue", scene_identity=cue_identity,
                        config_revision=renamed_cfg["revision"], fade_in_s=0, fade_out_s=4.5)["scene"]
        assert updated["label"] == "Renamed"
        assert (updated["fade_in_s"], updated["fade_out_s"], updated["fade_s"]) == (0, 4.5, 0)
        config = _receive(peer, lambda msg: bool(msg.get("config", {}).get("scenes", []))
                          and msg["config"]["scenes"][0].get("fade_out_s") == 4.5)["config"]
        assert config["scenes"][0] == updated and config["revision"] != revision
        assert json.loads(path.read_bytes())["scenes"][0] == updated

        before = path.read_bytes()
        _send(ws, "scene_set_fade", id="cue", fade_in_s=3, fade_out_s=3600.01, ok=False)
        _send(ws, "scene_set_fade", id="cue", scene_identity="other", fade_out_s=1, ok=False)
        assert path.read_bytes() == before
        _send(ws, "scene_set_fade", id="cue", fade_in_s=None)
        _send(ws, "effect_create", label="Effect", effect={"type": "rainbow", "fixture_ids": [1]},
              fade_in_s=2, fade_out_s=5)
        effect = next(scene for scene in app.state.engine.scenes.values() if scene["label"] == "Effect")
        _send(ws, "effect_update", id=effect["id"], fade_out_s=None)
        assert (effect["fade_s"], effect["fade_in_s"], effect["fade_out_s"]) == (2, 2, None)

        exported = client.get("/api/artnet/shows/export")
        assert exported.status_code == 200 and ".luma.json" in exported.headers["content-disposition"]
        imported = client.post("/api/artnet/shows/import-luma", content=exported.content)
        assert imported.status_code == 200, imported.text
        scenes = app.state.engine.scenes
        assert (scenes["cue"]["fade_in_s"], scenes["cue"]["fade_out_s"]) == (None, 4.5)
        assert (scenes[effect["id"]]["fade_in_s"], scenes[effect["id"]]["fade_out_s"]) == (2, None)


def test_white_zero_stays_off_and_dimless_white_fade_does_not_double_scale():
    engine = DMXEngine({
        "show_name": "white-edges",
        "scene_fade": 0,
        "fixtures": [
            {"id": 1, "name": "WhiteDim", "universe": 1, "address": 1, "color": "white", "channels": [
                {"offset": 0, "name": "Dimmer", "role": "dimmer"},
                {"offset": 1, "name": "White", "role": "white"},
            ]},
            {"id": 2, "name": "NoDimRGBW", "universe": 1, "address": 10, "color": "rgb", "channels": [
                {"offset": 0, "name": "Red", "role": "red"},
                {"offset": 1, "name": "Green", "role": "green"},
                {"offset": 2, "name": "Blue", "role": "blue"},
                {"offset": 3, "name": "White", "role": "white"},
            ]},
        ],
        "groups": [],
        "scenes": [],
    })
    engine.set_manual([1], "dim", 80, now=0)
    engine.set_manual([1], "w", 0, now=0)
    assert engine.render_universes(now=0)[1][1] == 0

    engine.set_manual([2], "dim", 50, now=0)
    engine.set_manual([2], "w", 50, now=0)
    # Starting a fade from current manual w=50% to 100% over 2s must not dip to 25% at t=0
    engine.set_manual([2], "w", 100, fade=2.0, now=1.0)
    assert engine.manual[2]["w"] == 50.0
    engine.tick(2.0)
    assert engine.manual[2]["w"] == 75.0

