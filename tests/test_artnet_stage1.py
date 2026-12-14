import json

import pytest
from fastapi.testclient import TestClient

from ma2panel.artnet_driver import DMXEngine
from ma2panel.artnet_effects import evaluate_effect, validate_effect
from ma2panel.artnet_server import create_artnet_app


@pytest.fixture
def plan():
    roles = ["dimmer", "red", "green", "blue"]
    return {
        "fixtures": [{
            "id": 1, "universe": 1, "address": 1, "channel_count": len(roles),
            "channels": [{"offset": offset, "role": role} for offset, role in enumerate(roles, 1)],
        }],
    }


@pytest.mark.parametrize(
    "fields, phase, channel, expected, default",
    [
        ({"type": "color_wave", "colors": [[100, 0, 0], [0, 0, 100]]}, .375, 3, (0, 128, 215), 100),
        ({"type": "rainbow"}, .125, 2, (0, 128, 191), 100),
        ({"type": "rainbow"}, 23 / 24, 3, (255, 128, 64), 100),
        ({"type": "dimmer_wave", "shape": "pulse"}, .0625, 0, (255, 215, 174), 0),
        ({"type": "dimmer_wave", "shape": "pulse"}, .9375, 0, (0, 40, 81), 0),
        ({"type": "dimmer_wave", "shape": "pulse"}, .5625, 0, (0, 40, 81), 0),
        ({"type": "dimmer_wave", "shape": "pulse", "width": 1}, 0, 0, (255, 255, 255), 0),
        ({"type": "dimmer_wave", "shape": "sine"}, .1875, 0, (0, 30, 79), 100),
        ({"type": "dimmer_wave", "shape": "triangle"}, .1875, 0, (0, 64, 96), 100),
        ({"type": "beat_pulse", "min_dim": 0, "decay": 4}, .0875, 0, (180, 130, 44), 0),
        ({"type": "beat_pulse", "min_dim": 0, "decay": 4}, .35, 0, (63, 109, 255), 0),
    ],
)
def test_smoothness_and_legacy_default(plan, fields, phase, channel, expected, default):
    patch = DMXEngine(plan).patch
    raw = dict(fields, fixture_ids=[1], speed_mult=1)

    def sample(effect):
        return evaluate_effect(effect, beat_phase=phase, elapsed_s=0, patch=patch)["1"]["channels"][channel]

    assert tuple(sample(validate_effect(dict(raw, smoothness=s), patch)) for s in (0, 50, 100)) == expected
    normalized = validate_effect(raw, patch)
    assert normalized["smoothness"] == default
    assert sample(raw) == sample(normalized) == expected[default // 50]


def _triangle(engine):
    return engine.create_effect_scene("Wave", {
        "type": "dimmer_wave", "fixture_ids": [1], "shape": "triangle", "speed_mult": 1,
    }, fade_s=0)


@pytest.mark.parametrize("method", ["tune_effect", "update_effect_scene"])
def test_speed_change_preserves_phase(plan, method):
    engine = DMXEngine(plan)
    scene = _triangle(engine)
    sid = scene["id"]
    engine.scene_go(sid, now=10)
    before = engine.render_universes(10.125)
    assert before[1][0] == 128

    def set_speed(speed):
        if method == "tune_effect":
            engine.tune_effect(sid, speed_mult=speed)
        else:
            engine.update_effect_scene(sid, effect=dict(scene["effect"], speed_mult=speed))

    set_speed(2)
    assert engine.render_universes(10.125) == before
    assert engine.render_universes(10.1875)[1][0] == 255
    set_speed(.5)
    assert engine.render_universes(10.1875)[1][0] == 255
    assert engine.render_universes(10.3125)[1][0] == 191
    engine.reset_effect_phase()
    assert engine.beat_phase == 0
    assert engine.render_universes(10.3125)[1][0] == 0


def test_tune_routes_fields_and_rolls_back_save_failure(plan, tmp_path, monkeypatch):
    path = tmp_path / "state.json"
    engine = DMXEngine(plan, path)
    scene = _triangle(engine)
    sid = scene["id"]
    engine.beat_phase = .25
    before = path.read_bytes()
    tuned = engine.tune_effect(sid, speed_mult=2, step_fade=50, persist=False)
    assert tuned["effect"]["smoothness"] == 50
    assert scene["effect"]["smoothness"] == 100
    assert path.read_bytes() == before

    chaser = engine.create_effect_scene("Chaser", {
        "type": "step_chaser", "source_scene_ids": [sid, sid],
    })
    assert DMXEngine(plan, path).scenes[sid]["effect"]["smoothness"] == 100
    engine.tune_effect(chaser["id"], smoothness=25, step_fade=75)
    assert chaser["effect"]["step_fade"] == chaser["chaser"]["step_fade"] == 75
    strobe = engine.create_effect_scene("Strobe", {"type": "strobe", "fixture_ids": [1]})
    engine.tune_effect(strobe["id"], rate_hz=6, speed_mult=2)
    assert strobe["effect"]["rate_hz"] == 6 and strobe["effect"]["speed_mult"] == 2
    assert DMXEngine(plan, path).scenes[strobe["id"]]["effect"] == strobe["effect"]

    effect_before, bias_before = scene["effect"], dict(engine._effect_phase_bias)
    before = path.read_bytes()

    def fail_save():
        raise OSError("disk full")

    monkeypatch.setattr(engine, "save", fail_save)
    with pytest.raises(OSError, match="disk full"):
        engine.tune_effect(sid, speed_mult=4, smoothness=100)
    assert scene["effect"] == effect_before
    assert engine._effect_phase_bias == bias_before
    assert path.read_bytes() == before


def _receive(ws, key, value=None):
    for _ in range(40):
        message = ws.receive_json()
        if key in message and (value is None or message[key] == value):
            return message
    pytest.fail(f"Missing WebSocket message with {key}")


def test_ws_effect_tune_and_atomic_invalid_update(plan, tmp_path):
    path = tmp_path / "artnet.json"
    app = create_artnet_app(plan, dry_run=True, state_path=path)
    scene = _triangle(app.state.engine)
    sid = scene["id"]
    before = path.read_bytes()
    with TestClient(app) as client, client.websocket_connect("/ws") as ws, client.websocket_connect("/ws") as peer:
        for socket in (ws, peer):
            for _ in range(6):
                socket.receive_json()

        ws.send_json({"a": "effect_tune", "request_id": "preview", "id": sid,
                      "speed_mult": 2, "smoothness": 50, "persist": False})
        ack = _receive(ws, "request_id", "preview")
        assert ack["ok"]
        effect = ack["scene"]["effect"]
        assert effect["smoothness"] == 50 and effect["speed_mult"] == 2
        assert _receive(ws, "config")["config"]["scenes"] == [ack["scene"]]
        assert _receive(peer, "config")["config"]["scenes"] == [ack["scene"]]
        assert path.read_bytes() == before

        ws.send_json({"a": "effect_update", "request_id": "invalid", "id": sid,
                      "label": "Changed", "kind": "flash", "fade_s": 3,
                      "effect": dict(effect, smoothness=101)})
        assert _receive(ws, "request_id", "invalid")["ok"] is False
        assert app.state.engine.scene_view(sid) == ack["scene"]
        assert path.read_bytes() == before

        ws.send_json({"a": "effect_tune", "request_id": "bad-persist", "id": sid, "persist": "false"})
        assert _receive(ws, "request_id", "bad-persist")["ok"] is False
        ws.send_json({"a": "effect_tune", "request_id": "missing-id"})
        assert _receive(ws, "request_id", "missing-id")["ok"] is False

        ws.send_json({"a": "effect_tune", "request_id": "drag-2", "id": sid, "smoothness": 60,
                      "persist": False, "config_revision": "stale-rev"})
        assert _receive(ws, "request_id", "drag-2")["ok"] is True

        ws.send_json({"a": "effect_tune", "request_id": "commit", "id": sid, "smoothness": 75,
                      "config_revision": "stale-rev"})
        committed = _receive(ws, "request_id", "commit")
        assert committed["ok"] and committed["scene"]["effect"]["smoothness"] == 75
        assert json.loads(path.read_bytes())["scenes"] == [committed["scene"]]


def test_beat_pulse_smooth_boundary_continuous(plan):
    patch = DMXEngine(plan).patch
    effect = validate_effect({"type": "beat_pulse", "fixture_ids": [1], "min_dim": 0,
                              "decay": 0.5, "speed_mult": 1, "smoothness": 100}, patch)
    end_dim = evaluate_effect(effect, beat_phase=0.9999, elapsed_s=0, patch=patch)["1"]["channels"][0]
    start_dim = evaluate_effect(effect, beat_phase=0.0, elapsed_s=0, patch=patch)["1"]["channels"][0]
    assert abs(end_dim - start_dim) <= 1
