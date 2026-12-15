import json
from unittest.mock import patch

import pytest
from fastapi.testclient import TestClient

from ma2panel.artnet_demo import build_demo_plan
from ma2panel.artnet_driver import DMXEngine
from ma2panel.artnet_server import create_artnet_app


def command(ws, action, **args):
    ws.send_json({"a": action, "request_id": action, **args})
    for _ in range(100):
        reply = ws.receive_json()
        if reply.get("request_id") == action:
            return reply
    pytest.fail("Missing ACK")


def test_flash_and_temp_ramps_and_cleanup():
    engine = DMXEngine(build_demo_plan())
    engine.scene_flash_start("soft", now=0, mode="flash")
    assert engine.flash_levels["soft"] == 100
    engine.scene_flash_stop("soft", now=0)
    assert "soft" not in engine.flash_levels
    engine.scene_flash_start("soft", now=1, mode="temp")
    engine.tick(1.25)
    assert engine.flash_levels["soft"] == pytest.approx(50)
    engine.scene_flash_stop("soft", now=1.25)
    engine.tick(1.65)
    assert engine.flash_levels["soft"] == pytest.approx(25)
    engine.tick(2.1)
    assert "soft" not in engine.flash_levels and "soft" not in engine._flash_order
    engine.scene_flash_start("blinder", now=3)
    engine.scene_flash_stop("blinder", now=3)
    assert engine.render_universes(3.2)[1][44] in range(120, 136)
    engine.scene_flash_start("soft", now=4, mode="flash")
    engine.tick(7)
    assert "soft" not in engine.flash_levels and "soft" not in engine._flash_modes
    engine.scene_flash_start("soft", now=8, mode="temp")
    engine.set_blackout(True)
    assert not engine.flash_levels and not engine._flash_modes
    engine.tick(9)
    assert not engine.flash_levels


def test_temp_defaults_and_websocket_chaser(tmp_path):
    plan = build_demo_plan()
    plan["scenes"][-1].pop("fade_in_s")
    plan["scenes"][-1].pop("fade_out_s")
    app = create_artnet_app(plan, dry_run=True, state_path=tmp_path / "state.json")
    engine = app.state.engine
    with TestClient(app) as client, client.websocket_connect("/ws") as ws:
        assert command(ws, "scene_flash_start", id="soft", flash_token="x")["ok"]
        assert engine._flash_modes["soft"] == "temp"
        assert ("soft", "flash") in engine._ramps
        assert command(ws, "scene_flash_stop", id="soft", flash_token="x")["ok"]
        assert command(ws, "chaser_update", id="chase", direction="backward", step_fade=70)["ok"]
        effect = engine.scenes["chase"]["effect"]
        assert effect["direction"] == "backward" and effect["step_fade"] == 70
        saved = json.loads((tmp_path / "state.json").read_text())
        assert next(s for s in saved["scenes"] if s["id"] == "chase")["chaser"]["step_fade"] == 70
        assert not command(ws, "chaser_update", id="chase", direction="wrong")["ok"]
        assert not command(ws, "chaser_update", id="chase", step_fade=101)["ok"]
        assert not command(ws, "chaser_update", id="chase")["ok"]


def test_demo_endpoint_and_atomic_save_failure(tmp_path):
    app = create_artnet_app(dry_run=True, shows_dir=tmp_path / "shows")
    with TestClient(app) as client:
        response = client.post("/api/artnet/shows/demo")
        assert response.status_code == 200
        assert (response.json()["fixtures"], response.json()["groups"], response.json()["scenes"]) == (10, 4, 7)
        engine = app.state.engine
        used = set()
        for universe, start, roles, _ in engine.patch.values():
            for channel in range(start, start + len(roles)):
                assert (universe, channel) not in used
                used.add((universe, channel))
        engine.scene_go("warm", fade=0, now=0)
        assert any(engine.render_universes(0)[1])
        assert client.get("/api/artnet/shows").json()["shows"]
        with patch("ma2panel.artnet_server.save_portable_show", side_effect=OSError("failed")):
            assert client.post("/api/artnet/shows/demo", json={"name": "failure"}).status_code == 400
        assert engine.show_name == "Демо-зал"
        assert client.post("/api/artnet/shows/demo", json={"name": "unsaved", "save": False}).json()["current"] == "unsaved"


def test_temp_handover_on_scene_off_and_exclusive_go():
    engine = DMXEngine(build_demo_plan())
    # warm has fade_in_s=1.5, fade_out_s=1.0
    # scene_off during active Temp fades out smoothly instead of cutting
    engine.scene_flash_start("warm", now=0, mode="temp")
    engine.tick(0.75)
    assert engine.flash_levels["warm"] == pytest.approx(50)
    engine.scene_off("warm", fade=1.0, now=0.75)
    assert "warm" not in engine.flash_levels
    assert engine.scene_faders["warm"] == pytest.approx(50)
    engine.tick(1.25)
    assert engine.scene_faders["warm"] == pytest.approx(25)
    engine.tick(1.75)
    assert engine.scene_faders["warm"] == pytest.approx(0)

    # exclusive scene_go during Temp release hands over remaining flash level smoothly
    engine.scene_flash_start("warm", now=2.0, mode="temp")
    engine.tick(3.5)
    engine.scene_flash_stop("warm", now=3.5)
    engine.tick(4.0)
    assert "warm" not in engine.flashing and engine.flash_levels["warm"] == pytest.approx(50)
    engine.scene_go("blue", fade=1.0, now=4.0)
    assert "warm" not in engine.flash_levels
    assert engine.scene_faders["warm"] == pytest.approx(50)
    engine.tick(4.5)
    assert engine.scene_faders["warm"] == pytest.approx(25)
    assert engine.scene_faders["blue"] == pytest.approx(50)


def test_chaser_update_rejects_unsupported_direction_and_stale_revision(tmp_path):
    app = create_artnet_app(build_demo_plan(), dry_run=True, state_path=tmp_path / "state.json")
    engine = app.state.engine
    with TestClient(app) as client, client.websocket_connect("/ws") as ws:
        # color_wave does not support random: must reject cleanly without diverging scene.chaser
        res = command(ws, "chaser_update", id="wave", direction="random")
        assert not res["ok"]
        assert engine.scenes["wave"]["effect"]["direction"] == "forward"
        assert (engine.scenes["wave"].get("chaser") or {}).get("direction") != "random"
        # stale config_revision must be rejected
        stale = command(ws, "chaser_update", id="chase", direction="bounce", config_revision="stale-rev")
        assert not stale["ok"]
        assert "Stale" in str(stale)

