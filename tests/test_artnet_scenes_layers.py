import copy

import pytest

from ma2panel.artnet_driver import DMXEngine


def make_plan():
    def fixture(fid, address, roles):
        return {"id": fid, "universe": 1, "address": address,
                "channels": [{"offset": n, "role": role} for n, role in enumerate(roles, 1)]}
    return {"scene_fade": 0, "fixtures": [fixture(1, 1, ["dimmer", "red", "green", "blue", "dimmer2"]),
                                          fixture(2, 10, ["red", "green", "blue", "white"])],
            "scenes": [{"id": "a", "dmx_channels": {"1": [255, 255, 0, 0, 20], "2": [255, 0, 0, 0]}},
                       {"id": "b", "dmx_channels": {"1": [255, 0, 255, 0, 30], "2": [0, 255, 0, 0]}},
                       {"id": "l1", "kind": "layer", "dmx_channels": {"1": [100, 0, 0, 255, 10]}},
                       {"id": "l2", "kind": "layer", "dmx_channels": {"1": [80, 90, 80, 70, 5]}}]}


def test_scene_exclusive_and_layers_remain_on_top():
    e = DMXEngine(make_plan())
    for sid in ("a", "l1", "l2", "b"):
        e.scene_go(sid, fade=0, now=0)
    assert e.scene_faders["a"] == 0
    assert e.scene_faders["l1"] == e.scene_faders["l2"] == 100
    assert list(e.render_universes()[1][:5]) == [255, 90, 80, 70, 30]
    e.scene_go("a", fade=2, now=1)
    assert e.scene_targets["b"] == 0
    e.tick(3)
    assert e.scene_faders["b"] == 0
    assert list(e.render_universes()[1][1:4]) == [90, 80, 70]
    e.scene_flash_start("b", now=3)
    e.scene_go("a", fade=2, now=3)
    assert "b" not in e.flashing
    assert e.scene_faders["b"] == 100
    e.tick(5)
    assert e.scene_faders["b"] == 0


def test_manual_dimmer_ltp_and_dimmerless():
    e = DMXEngine(make_plan())
    e.scene_go("a", fade=0)
    e.set_manual([1, 2], "dim", 0)
    assert list(e.render_universes()[1][:5]) == [0, 255, 0, 0, 0]
    assert list(e.render_universes()[1][9:13]) == [0, 0, 0, 0]
    e.set_manual([1, 2], "dim", 30)
    assert e.render_universes()[1][0] == 76
    assert e.render_universes()[1][9] == 76
    e.scene_go("a", fade=0)
    assert e.render_universes()[1][0] == e.render_universes()[1][9] == 255
    assert e.render_universes()[1][4] == 20


def test_capture_effects_clean_static_persistence_and_playback(tmp_path):
    e = DMXEngine(make_plan(), state_path=tmp_path / "state.json")
    e.scene_go("a", fade=0, now=0)
    wave = e.create_effect_scene("wave", {"type": "dimmer_wave", "fixture_ids": [1], "min_dim": 50, "max_dim": 50})
    rainbow = e.create_effect_scene("rainbow", {"type": "rainbow", "fixture_ids": [2]})
    e.scene_go(wave["id"], fade=0, now=0)
    e.scene_go(rainbow["id"], fade=0, now=0)
    captured = e.capture_scene("capture", None, [])
    assert len(captured["effects"]) == 2
    assert captured["dmx_channels"] == e.scenes["a"]["dmx_channels"]
    assert e.has_active_effects()
    saved = copy.deepcopy(e.export_show())
    assert next(s for s in saved["scenes"] if s["id"] == captured["id"])["effects"] == captured["effects"]
    restored = DMXEngine(saved, state_path=tmp_path / "state.json")
    restored.scene_go(captured["id"], fade=0, now=0)
    assert restored.has_active_effects()
    assert restored.render_universes()[1] == e.render_universes()[1]
    restored.scene_go("b", fade=0, now=0)
    assert not restored.has_active_effects()
    assert restored.render_universes()[1][9:13] == bytes([0, 255, 0, 0])
    broken = copy.deepcopy(saved)
    next(s for s in broken["scenes"] if s["id"] == captured["id"])["effects"] = [{}]
    with pytest.raises(ValueError):
        restored.load_plan(broken, persist=False)


def test_capture_layer_defaults_to_selection():
    e = DMXEngine(make_plan())
    assert set(e.capture_scene("selected", None, [1], "layer")["dmx_channels"]) == {"1"}
    assert set(e.capture_scene("all", None, [], "layer")["dmx_channels"]) == {"1", "2"}


def test_manual_dim_overrides_software_strobe_until_retrigger():
    e = DMXEngine(make_plan())
    e.scene_go("a", fade=0, now=0)
    strobe = e.create_effect_scene("strobe", {"type": "strobe", "fixture_ids": [1, 2],
                                               "mode": "software", "rate_hz": 10})
    e.scene_go(strobe["id"], fade=0, now=0)
    e.render_universes(now=.05)
    e.set_manual([1, 2], "dim", 0, now=.05)
    frame = e.render_universes(now=.05)[1]
    assert frame[0] == 0 and not any(frame[9:13])
    e.set_manual([1, 2], "dim", 30, now=.05)
    assert e.render_universes()[1][0] == 76
    e.scene_go(strobe["id"], fade=0, now=.05)
    assert e.render_universes()[1][0] == 0


def test_capture_selected_scopes_effects_and_preserves_effect_levels():
    e = DMXEngine(make_plan())
    wave = e.create_effect_scene("wave", {"type": "dimmer_wave", "fixture_ids": [1, 2], "min_dim": 100, "max_dim": 100})
    e.scene_fader(wave["id"], 50, now=0)
    captured = e.capture_scene("sel_eff", "selected", [1], "scene")
    assert set(captured["dmx_channels"]) == {"1"}
    assert captured["effects"][0]["fixture_ids"] == [1]
    assert captured["effect_levels"] == [50.0]
    e.scene_off(wave["id"], fade=0, now=0)
    e.scene_go(captured["id"], fade=0, now=0)
    frame = e.render_universes(now=0)[1]
    assert frame[0] == 128
    assert not any(frame[9:13])
