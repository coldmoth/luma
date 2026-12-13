"""Tests for standalone Art-Net effects, rock accents, show workflow, and Art-Net In Merge."""
import io
import json
import tarfile
from unittest.mock import Mock

from fastapi.testclient import TestClient
import pytest

from ma2panel.artnet_driver import ArtNetTransport, DMXEngine, build_artdmx_packet
from ma2panel.artnet_effects import evaluate_effect, step_index_at, validate_effect
from ma2panel.artnet_merge import ArtNetInMerger, merge_dmx_frames, parse_artdmx_packet
from ma2panel.artnet_server import create_artnet_app


def make_rock_plan():
    return {
        "show_name": "CathedralRock",
        "fixtures": [
            {
                "id": 1,
                "label": "Wash 1",
                "type": "LED Wash",
                "universe": 1,
                "address": 1,
                "x": 0.2,
                "y": 0.3,
                "channels": [
                    {"offset": 1, "role": "dimmer"},
                    {"offset": 2, "role": "red"},
                    {"offset": 3, "role": "green"},
                    {"offset": 4, "role": "blue"},
                    {"offset": 5, "role": "white"},
                    {"offset": 6, "role": "shutter"},
                ],
            },
            {
                "id": 2,
                "label": "PAR 2 (No Strobe)",
                "type": "Simple RGB",
                "universe": 1,
                "address": 10,
                "x": 0.5,
                "y": 0.3,
                "channels": [
                    {"offset": 1, "role": "dimmer"},
                    {"offset": 2, "role": "red"},
                    {"offset": 3, "role": "green"},
                    {"offset": 4, "role": "blue"},
                ],
            },
            {
                "id": 3,
                "label": "RGB Strip 3 (No Dimmer)",
                "type": "RGB Only",
                "universe": 1,
                "address": 20,
                "x": 0.8,
                "y": 0.3,
                "channels": [
                    {"offset": 1, "role": "red"},
                    {"offset": 2, "role": "green"},
                    {"offset": 3, "role": "blue"},
                ],
            },
        ],
        "groups": [{"id": "front", "label": "Front", "fixtures": [1, 2, 3]}],
        "scenes": [
            {
                "id": "base-blue",
                "label": "Base Blue",
                "kind": "scene",
                "storage": "local",
                "dmx_channels": {
                    "1": [200, 0, 20, 255, 0, 0],
                    "2": [200, 0, 20, 255],
                    "3": [0, 20, 200],
                },
            },
            {
                "id": "base-red",
                "label": "Base Red",
                "kind": "scene",
                "storage": "local",
                "dmx_channels": {
                    "1": [255, 255, 0, 0, 0, 0],
                    "2": [255, 255, 0, 0],
                    "3": [255, 0, 0],
                },
            },
        ],
    }


def make_anzhee_pro_bytes() -> bytes:
    buf = io.BytesIO()
    digest = "a" * 32
    lib = {
        "base": {"factory": "Anzhee", "devname": "RockPAR"},
        "attribute": {"1": {"control": ["Dimmer"]}, "2": {"control": ["Red"]},
                      "3": {"control": ["Green"]}, "4": {"control": ["Blue"]}},
        "mode": [{"id": 1, "seqno": 1, "name": "4CH", "count": 4, "channel": [[1, 1], [2, 2], [3, 3], [4, 4]]}],
    }
    match = {digest: {"1": [[1, 0, "Left PAR"], [2, 4, "Right PAR"]]}}
    light = [[1, 100, 200], [2, 300, 200], [99, 0, 0, 0, 0, 0, 0, "Stage", 0xFF5500, 0, 0, 0, "group", {"1": 1, "2": 2}]]
    playback = [[0, 10]]
    cues = {"1": [[10, 0, "Cathedral Warm"]]}
    cue10 = {"cue": {"proptime": 1000, "light": [[1, 0, 0, True, 65535, 65535, 32768, 0], [2, 0, 0, True, 65535, 65535, 32768, 0]]}}

    files = {
        digest: lib,
        "match.info": match,
        "light.info": light,
        "Playback.info": playback,
        "cue.json": cues,
        "cue/10": cue10,
    }
    with tarfile.open(fileobj=buf, mode="w:gz") as tar:
        for name, obj in files.items():
            raw = json.dumps(obj).encode("utf-8")
            info = tarfile.TarInfo(name=name)
            info.size = len(raw)
            tar.addfile(info, io.BytesIO(raw))
    return buf.getvalue()


def test_step_chaser_directions_crossfade_and_bpm_sync():
    assert [step_index_at(i, 3, "forward") for i in range(4)] == [0, 1, 2, 0]
    assert [step_index_at(i, 3, "backward") for i in range(4)] == [0, 2, 1, 0]
    assert [step_index_at(i, 3, "bounce") for i in range(6)] == [0, 1, 2, 1, 0, 1]
    rand_seq = [step_index_at(i, 4, "random") for i in range(8)]
    assert all(0 <= x < 4 for x in rand_seq)
    assert all(rand_seq[i] != rand_seq[i - 1] for i in range(1, len(rand_seq)))

    engine = DMXEngine(make_rock_plan())
    engine.bpm = 120.0  # 2 beats/sec
    chaser = engine.create_effect_scene(
        "Blue/Red Chase",
        {
            "type": "step_chaser",
            "source_scene_ids": ["base-blue", "base-red"],
            "direction": "forward",
            "step_fade": 50,
            "speed_mult": 1.0,
        },
        kind="chaser",
        fade_s=0.0,
    )
    engine.scene_go(chaser["id"], fade=0.0, now=10.0)
    f0 = engine.render_universes(now=10.0)[1]
    assert f0[1] == 0 and f0[3] == 255  # Step 0: base-blue

    # At +0.5s => beat_phase=1.0 (start of step 1), +0.625s => beat_phase=1.25 (50% of 50% step_fade)
    f_mid = engine.render_universes(now=10.625)[1]
    assert 115 <= f_mid[1] <= 140 and 115 <= f_mid[3] <= 140  # Crossfading between blue and red

    f1 = engine.render_universes(now=10.8)[1]
    assert f1[1] == 255 and f1[3] == 0  # Step 1: base-red

    # Speed master doubles progression cleanly without jump
    engine.set_speed_master(2.0)
    phase_before = engine.beat_phase
    engine.tick(11.3)  # +0.5s * 2 bps * 2.0 speed_master = +2.0 beats
    assert pytest.approx(engine.beat_phase - phase_before, abs=1e-6) == 2.0


def test_tap_tempo_and_phase_reset():
    engine = DMXEngine(make_rock_plan())
    engine.tap_tempo(1.0)
    engine.tap_tempo(1.5)  # 0.5s => 120 BPM
    assert engine.bpm == 120.0
    engine.tap_tempo(2.0)
    assert engine.bpm == 120.0
    # After pause > 2.5s, resets cleanly
    engine.tap_tempo(6.0)
    engine.tap_tempo(6.4)  # 0.4s => 150 BPM
    assert engine.bpm == 150.0
    engine.tick(7.0)
    engine.tick(7.5)
    assert engine.beat_phase > 0
    engine.reset_effect_phase()
    assert engine.beat_phase == 0.0


def test_rainbow_and_color_wave_respect_dimmer_layering():
    engine = DMXEngine(make_rock_plan())
    engine.scene_go("base-blue", fade=0.0, now=0.0)
    rainbow = engine.create_effect_scene(
        "Rainbow Layer",
        {"type": "rainbow", "fixture_ids": [1, 2, 3], "spread": 1.0, "dim": None, "speed_mult": 0.5},
        kind="layer",
        fade_s=0.0,
    )
    engine.scene_go(rainbow["id"], fade=0.0, now=0.0)
    u1 = engine.render_universes(now=0.0)[1]
    # Dimmer from base-blue (200) is preserved because rainbow has dim=None
    assert u1[0] == 200 and u1[9] == 200
    # Fixture 1 (hue 0 = red) and Fixture 2 (hue 0.67 = blue) have distinct RGB colors
    assert (u1[1], u1[2], u1[3]) != (u1[10], u1[11], u1[12])


def test_dimmer_wave_and_beat_pulse():
    engine = DMXEngine(make_rock_plan())
    pulse = engine.create_effect_scene(
        "Kick Pulse",
        {"type": "beat_pulse", "fixture_ids": [1, 2], "min_dim": 10, "max_dim": 100, "decay": 4.0},
        kind="layer",
        fade_s=0.0,
    )
    engine.bpm = 60.0  # 1 beat/sec
    engine.scene_go(pulse["id"], fade=0.0, now=0.0)
    peak = engine.render_universes(now=0.0)[1][0]
    tail = engine.render_universes(now=0.75)[1][0]
    assert peak == 255
    assert 20 <= tail < 60

    wave = engine.create_effect_scene(
        "Sine Wave",
        {"type": "dimmer_wave", "fixture_ids": [1, 2], "shape": "sine", "min_dim": 0, "max_dim": 100, "spread": 0.5},
        kind="layer",
        fade_s=0.0,
    )
    engine.scene_off(pulse["id"], fade=0.0, now=1.0)
    engine.scene_go(wave["id"], fade=0.0, now=1.0)
    u = engine.render_universes(now=1.0)[1]
    # Spread 0.5 across 2 fixtures means opposite phases (0 vs 0.25 -> different dimmer values)
    assert u[0] != u[9]


def test_strobe_auto_hw_and_sw_override_and_blinder_flash_release():
    engine = DMXEngine(make_rock_plan())
    engine.scene_go("base-blue", fade=0.0, now=0.0)

    strobe = engine.create_effect_scene(
        "Rock Strobe",
        {
            "type": "strobe",
            "fixture_ids": [1, 2, 3],
            "mode": "auto",
            "rate_hz": 10.0,
            "duty": 0.5,
            "override_dim": True,
        },
        kind="flash",
        fade_s=0.0,
    )
    engine.scene_flash_start(strobe["id"], now=0.0)
    # Bright phase (t=0.01 -> cycle 0.1 < 0.5)
    u_on = engine.render_universes(now=0.01)[1]
    assert u_on[5] >= 140  # Fixture 1 uses hardware shutter channel
    assert u_on[9] == 255  # Fixture 2 (no shutter) uses software dimmer ON
    assert u_on[21] > 0    # Fixture 3 (no dimmer, RGB only) ON

    # Dark phase (t=0.07 -> cycle 0.7 >= 0.5)
    u_off = engine.render_universes(now=0.07)[1]
    assert u_off[5] >= 140  # Fixture 1 hardware strobe stays active
    assert u_off[9] == 0    # Fixture 2 software strobe cuts through base-blue (200 -> 0)!
    assert u_off[19] == 0 and u_off[20] == 0 and u_off[21] == 0  # Fixture 3 cut to black

    engine.scene_flash_stop(strobe["id"], now=0.1)
    u_back = engine.render_universes(now=0.1)[1]
    assert u_back[5] == 0 and u_back[9] == 200  # Base-blue restored immediately

    # Blinder with 0.4s release tail on flash release
    blinder = engine.create_effect_scene(
        "Warm Blinder",
        {"type": "blinder", "fixture_ids": [1], "dim": 100, "rgb": [100, 86, 62], "w": 100, "attack_s": 0.0, "release_s": 0.4},
        kind="flash",
    )
    engine.scene_off("base-blue", fade=0.0, now=1.0)
    engine.scene_flash_start(blinder["id"], now=1.0)
    assert engine.render_universes(now=1.0)[1][0] == 255
    assert engine.render_universes(now=1.0)[1][4] == 255  # White channel
    engine.scene_flash_stop(blinder["id"], now=1.0)
    mid = engine.render_universes(now=1.2)[1][0]
    assert 110 <= mid <= 145  # Halfway through 0.4s release tail
    end = engine.render_universes(now=1.45)[1][0]
    assert end == 0


def test_artnet_in_merge_modes_timeout_and_filter():
    raw = build_artdmx_packet(0, bytes([0, 120, 200] + [0] * 509), 1)
    u, data = parse_artdmx_packet(raw)
    assert u == 1 and data[1] == 120 and data[2] == 200
    assert parse_artdmx_packet(b"not-artnet") is None

    local = {1: bytearray([100, 80, 0] + [0] * 509)}
    ext = {1: data}
    assert list(merge_dmx_frames(local, ext, "htp")[1][:3]) == [100, 120, 200]
    assert list(merge_dmx_frames(local, ext, "ltp_luma")[1][:3]) == [100, 80, 200]
    assert list(merge_dmx_frames(local, ext, "ltp_external")[1][:3]) == [100, 120, 200]

    merger = ArtNetInMerger(enabled=False, mode="htp", timeout_s=2.0, ignore_self=False)
    merger.enabled = True
    merger.source_filter = "10.0.0.50"
    assert merger.ingest_packet(raw, "10.0.0.99", now=10.0) is False
    assert merger.ingest_packet(raw, "10.0.0.50", now=10.0) is True
    out = merger.apply(local, now=11.0)
    assert list(out[1][:3]) == [100, 120, 200]
    assert merger.status(now=11.0)["active"] is True
    # After timeout_s expires, external frame drops cleanly
    out_after = merger.apply(local, now=13.0)
    assert list(out_after[1][:3]) == [100, 80, 0]
    assert merger.status(now=13.0)["active"] is False


def test_home_to_concert_http_and_ws_workflow(tmp_path, monkeypatch):
    shows_dir = tmp_path / "shows"
    state_path = tmp_path / "state.json"
    app = create_artnet_app(
        make_rock_plan(),
        target_host="192.0.2.10",
        protocol="artnet",
        dry_run=True,
        state_path=state_path,
        shows_dir=shows_dir,
    )
    with TestClient(app) as client:
        # 1. Start in safe Offline preview mode
        st = client.get("/api/artnet/status").json()
        assert st["dry_run"] is True and st["universe_offset"] == 0
        assert st["merge_in"]["enabled"] is False

        # 2. Network LAN URL discovery for tablet QR code
        net = client.get("/api/artnet/network").json()
        assert "primary_url" in net and net["primary_url"].endswith("/luma/")

        # 3. Create and update an effect via WebSocket
        with client.websocket_connect("/ws") as ws:
            for _ in range(6):
                ws.receive_json()

            ws.send_json({
                "a": "effect_create",
                "request_id": "req-1",
                "label": "Cathedral Rainbow",
                "kind": "chaser",
                "effect": {"type": "rainbow", "fixture_ids": [1, 2, 3], "spread": 1.0, "dim": 100},
            })
            ack = ws.receive_json()
            assert ack["ok"] is True
            cfg = ws.receive_json()["config"]
            created = next(s for s in cfg["scenes"] if s["label"] == "Cathedral Rainbow")
            assert created["effect"]["type"] == "rainbow"

            ws.send_json({
                "a": "effect_update",
                "request_id": "req-2",
                "id": created["id"],
                "scene_identity": created["identity"],
                "label": "Fast Rainbow",
                "effect": {"type": "rainbow", "fixture_ids": [1, 2], "spread": 2.0, "dim": 80, "speed_mult": 2.0},
            })
            assert ws.receive_json()["ok"] is True
            cfg2 = ws.receive_json()["config"]
            updated = next(s for s in cfg2["scenes"] if s["id"] == created["id"])
            assert updated["label"] == "Fast Rainbow" and updated["effect"]["speed_mult"] == 2.0

        # 4. Save show to library & export portable .luma.json
        saved = client.post("/api/artnet/shows/save", json={"name": "HomePrep"}).json()
        assert saved["ok"] is True and any(s["name"] == "HomePrep" for s in saved["shows"])
        exported = client.get("/api/artnet/shows/export").json()
        assert exported["format"] == "luma.show.v1"
        assert any(s["label"] == "Fast Rainbow" for s in exported["scenes"])

        # 5. Import Anzhee .pro right from UI HTTP endpoint
        pro_bytes = make_anzhee_pro_bytes()
        imp = client.post(
            "/api/artnet/shows/import-anzhee?name=Cathedral.pro",
            content=pro_bytes,
        )
        assert imp.status_code == 200
        body = imp.json()
        assert body["current"] == "Cathedral" and body["fixtures"] == 2 and body["scenes"] == 1

        # 6. Switch back to HomePrep .luma.json show
        sw = client.post("/api/artnet/shows/switch", json={"name": "HomePrep"})
        assert sw.status_code == 200 and sw.json()["current"] == "HomePrep"

        # 7. Configure Art-Net live output, universe offset, protocol and ArtPoll discover
        monkeypatch.setattr(app.state.transport, "discover_nodes", Mock(return_value=[{"ip": "192.168.1.44", "short_name": "Anzhee", "long_name": "Anzhee Eventure", "bind_index": 0}]))
        disc = client.post("/api/artnet/discover?force=1", json={"force": True}).json()
        assert disc["nodes"][0]["ip"] == "192.168.1.44"

        monkeypatch.setattr(app.state.transport, "send_frame", Mock(return_value=True))
        cfg_res = client.post(
            "/api/artnet/config",
            json={"host": "192.168.1.44", "protocol": "both", "universe_offset": 1, "dry_run": False},
        )
        assert cfg_res.status_code == 200
        st2 = cfg_res.json()
        assert st2["dry_run"] is False and st2["host"] == "192.168.1.44"
        assert st2["protocol"] == "both" and st2["universe_offset"] == 1
