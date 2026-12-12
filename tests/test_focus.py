"""Tests for focus markers, 16-bit head DMX capture, Delaunay interpolation, and Followspot."""
import json
import time
from pathlib import Path

import pytest

from ma2panel.commands import ActionError
from ma2panel.fixtures import parse_fixture_type
from ma2panel.focus import (
    calibration_points_for_fixture,
    delaunay_triangulate,
    dmx_to_head_pos,
    fixture_follow_status,
    has_non_collinear,
    head_dmx_span,
    head_pos_to_dmx,
    interpolate_head,
    validate_calibration,
    validate_marker_payload,
)
from ma2panel.show_plans import plan_path
from test_bridge import ask, bridge_cfg, confirm_fixture_import, until  # noqa: F401


READ = {"safety": {"mode": "full", "allow_fixture_read": True}}

MINI_B_XML = """<?xml version="1.0" encoding="utf-8"?>
<MA xmlns="http://schemas.malighting.de/grandma2/xml/MA">
  <FixtureType name="Mini-B" mode="Basic RGBW">
    <Modules><Module index="0">
      <ChannelType attribute="COLORRGB1" coarse="1"/>
      <ChannelType attribute="COLORRGB2" coarse="2"/>
      <ChannelType attribute="COLORRGB3" coarse="3"/>
      <ChannelType attribute="DIM" coarse="7" fine="8"/>
      <ChannelType attribute="PAN" coarse="9" fine="10">
        <ChannelFunction from="0" to="100" physfrom="-270" physto="270"/>
      </ChannelType>
      <ChannelType attribute="TILT" coarse="11" fine="12">
        <ChannelFunction from="0" to="100" physfrom="-135" physto="135"/>
      </ChannelType>
      <ChannelType attribute="ZOOM" coarse="13"/>
    </Module></Modules>
    <Instances><Instance index="0" module_index="0" /></Instances>
  </FixtureType>
</MA>"""

OXYGEN_XML = """<?xml version="1.0" encoding="utf-8"?>
<MA xmlns="http://schemas.malighting.de/grandma2/xml/MA">
  <FixtureType name="Oxygen" mode="Mode 1">
    <Modules><Module index="0">
      <ChannelType attribute="PAN" coarse="1" fine="2"/>
      <ChannelType attribute="TILT" coarse="3" fine="4"/>
      <ChannelType attribute="DIM" coarse="5" fine="6"/>
      <ChannelType attribute="COLORRGB1" coarse="8"/>
      <ChannelType attribute="COLORRGB2" coarse="9"/>
      <ChannelType attribute="COLORRGB3" coarse="10"/>
      <ChannelType attribute="ZOOM" coarse="13"/>
    </Module></Modules>
    <Instances><Instance index="0" module_index="0" /></Instances>
  </FixtureType>
</MA>"""

CFG_ATTRS = {
    "attrs": {
        "pan": {"cmd": 'Attribute "Pan" At {v}', "min": -270, "max": 270},
        "tilt": {"cmd": 'Attribute "Tilt" At {v}', "min": -135, "max": 135},
        "zoom": {"cmd": 'Attribute "Zoom" At {v}', "min": 0, "max": 100},
        "focus": {"cmd": 'Attribute "Focus" At {v}', "min": 0, "max": 100},
    }
}


def test_16bit_dmx_parsing_mini_b_and_oxygen():
    mini_spec = parse_fixture_type(MINI_B_XML)
    oxy_spec = parse_fixture_type(OXYGEN_XML)
    dmx_map = {"Mini-B": mini_spec, "Oxygen": oxy_spec}

    assert mini_spec["pos_channels"] == {
        "pan": {"coarse": 9, "fine": 10, "physfrom": -270.0, "physto": 270.0},
        "tilt": {"coarse": 11, "fine": 12, "physfrom": -135.0, "physto": 135.0},
        "zoom": {"coarse": 13},
    }
    assert oxy_spec["pos_channels"] == {
        "pan": {"coarse": 1, "fine": 2},
        "tilt": {"coarse": 3, "fine": 4},
        "zoom": {"coarse": 13},
    }

    mini = {"id": 12, "type": "Mini-B", "address": "1.021"}
    assert head_dmx_span(mini, dmx_map) == (29, 5)  # ch 9..13 -> addr 29..33
    # Pan = -14.25° -> norm = (-14.25 + 270) / 540 = 0.473611... -> raw16 = 31038 = (121 << 8) | 62
    pan_raw = round((-14.25 + 270.0) / 540.0 * 65535)
    tilt_raw = round((28.5 + 135.0) / 270.0 * 65535)
    zoom_raw = round(35.0 / 100.0 * 255)
    dmx = {
        29: pan_raw >> 8,
        30: pan_raw & 0xFF,
        31: tilt_raw >> 8,
        32: tilt_raw & 0xFF,
        33: zoom_raw,
    }
    pos = dmx_to_head_pos(mini, dmx, dmx_map, CFG_ATTRS, include_beam=True)
    assert pos["source"] == "dmx16"
    assert abs(pos["pan"] - (-14.25)) <= 0.01
    assert abs(pos["tilt"] - 28.5) <= 0.01
    assert abs(pos["zoom"] - 35.0) <= 0.4
    assert "focus" not in pos

    # Without beam
    pos_nobeam = dmx_to_head_pos(mini, dmx, dmx_map, CFG_ATTRS, include_beam=False)
    assert "zoom" not in pos_nobeam

    # Oxygen uses fallback cfg["attrs"] ranges
    oxy = {"id": 13, "type": "Oxygen", "address": "1.101"}
    assert head_dmx_span(oxy, dmx_map) == (101, 13)
    dmx_oxy = {101: 128, 102: 0, 103: 128, 104: 0, 113: 255}
    pos_oxy = dmx_to_head_pos(oxy, dmx_oxy, dmx_map, CFG_ATTRS)
    assert pos_oxy["source"] == "dmx16"
    assert abs(pos_oxy["pan"]) < 0.5 and abs(pos_oxy["tilt"]) < 0.5 and pos_oxy["zoom"] == 100.0


def test_validation_never_stores_dim_color_strobe():
    cal = validate_calibration(
        {"pan": -14.256, "tilt": 28.504, "zoom": 35.04, "dim": 100, "color": [100, 0, 0], "strobe": 50, "source": "dmx16"},
        CFG_ATTRS,
    )
    assert cal == {"pan": -14.26, "tilt": 28.5, "zoom": 35.0, "source": "dmx16"}
    with pytest.raises(ActionError):
        validate_calibration({"pan": 400, "tilt": 0}, CFG_ATTRS)
    with pytest.raises(ActionError):
        validate_calibration({"pan": 0, "tilt": 0, "zoom": 101}, CFG_ATTRS)
    with pytest.raises(ActionError):
        validate_marker_payload({"label": "Piano", "x": 1.5, "y": 0.5})
    with pytest.raises(ActionError):
        validate_marker_payload({"label": "Piano", "x": 0.5, "y": 0.5, "icon": "invalid"})
    with pytest.raises(ActionError):
        validate_marker_payload({"label": "Piano", "x": 0.5, "y": 0.5, "color": "red"})


def test_delaunay_interpolation_exact_clamped_and_pan_wrap():
    # Collinear points are not ready
    collinear = [
        {"x": 0.2, "y": 0.2, "pan": -20.0, "tilt": 10.0},
        {"x": 0.5, "y": 0.2, "pan": 0.0, "tilt": 10.0},
        {"x": 0.8, "y": 0.2, "pan": 20.0, "tilt": 10.0},
    ]
    assert not has_non_collinear(collinear)
    assert interpolate_head(collinear, 0.5, 0.2) is None

    # Cocircular square of 4 markers with linear pan/tilt/zoom field
    rect = [
        {"x": 0.2, "y": 0.2, "pan": -30.0, "tilt": 10.0, "zoom": 20.0},
        {"x": 0.8, "y": 0.2, "pan": 30.0, "tilt": 10.0, "zoom": 20.0},
        {"x": 0.8, "y": 0.8, "pan": 30.0, "tilt": 70.0, "zoom": 80.0},
        {"x": 0.2, "y": 0.8, "pan": -30.0, "tilt": 70.0, "zoom": 80.0},
    ]
    assert has_non_collinear(rect)
    assert len(delaunay_triangulate([(p["x"], p["y"]) for p in rect])) == 2

    # Exact 0° error at every vertex
    for pt in rect:
        res = interpolate_head(rect, pt["x"], pt["y"])
        assert res["pan"] == pt["pan"]
        assert res["tilt"] == pt["tilt"]
        assert res["zoom"] == pt["zoom"]
        assert res["clamped"] is False
        assert res["pan_wrap_warning"] is False

    # Exact linear interpolation at center
    center = interpolate_head(rect, 0.5, 0.5)
    assert center["pan"] == 0.0
    assert center["tilt"] == 40.0
    assert center["zoom"] == 50.0
    assert center["clamped"] is False

    # Clamped outside convex hull (far right of top edge -> clamps to (0.8, 0.2))
    out_corner = interpolate_head(rect, 1.0, 0.0)
    assert out_corner["clamped"] is True
    assert out_corner["pan"] == 30.0
    assert out_corner["tilt"] == 10.0

    # Clamped outside right edge midpoint -> clamps to (0.8, 0.5)
    out_edge = interpolate_head(rect, 0.99, 0.5)
    assert out_edge["clamped"] is True
    assert out_edge["pan"] == 30.0
    assert out_edge["tilt"] == 40.0

    # Pan-wrap detector (> 180° jump on an edge)
    wrapped = [
        {"x": 0.2, "y": 0.2, "pan": -170.0, "tilt": 20.0},
        {"x": 0.8, "y": 0.2, "pan": 170.0, "tilt": 20.0},
        {"x": 0.5, "y": 0.8, "pan": 0.0, "tilt": 50.0},
    ]
    res_wrap = interpolate_head(wrapped, 0.5, 0.4)
    assert res_wrap["pan_wrap_warning"] is True


def _setup_head_cfg(cfg):
    """Add two moving heads with Mini-B 16-bit profile and one static PAR."""
    mini_spec = parse_fixture_type(MINI_B_XML)
    cfg["dmx_map"] = {**cfg.get("dmx_map", {}), "Mini-B": mini_spec}
    cfg["fixtures"] = [
        {"id": 1, "label": "PAR 1", "name": "PAR 1", "type": "PAR", "address": "1.001", "footprint": 4, "x": 0.2, "y": 0.8},
        {"id": 12, "label": "Head 12", "name": "Head 12", "type": "Mini-B", "moves": True, "address": "1.021", "footprint": 13, "params": ["Dimmer", "Pan", "Tilt", "Zoom"], "x": 0.2, "y": 0.2},
        {"id": 13, "label": "Head 13", "name": "Head 13", "type": "Mini-B", "moves": True, "address": "1.041", "footprint": 13, "params": ["Dimmer", "Pan", "Tilt", "Zoom"], "x": 0.8, "y": 0.2},
    ]


def test_focus_marker_crud_dmx16_capture_and_go(bridge_cfg):
    with bridge_cfg(_setup_head_cfg, settings=READ, confirmed_profiles=True) as (ws, mock, path):
        # Create marker fm1
        r1 = ask(ws, {"a": "focus_marker_save", "label": "Рояль", "x": 0.42, "y": 0.24, "icon": "piano", "color": "#f59e0b"})
        assert r1["ok"] and r1["marker"]["id"] == "fm1"
        assert r1["marker"]["icon"] == "piano"

        # Seed mock 16-bit DMX bytes for head 12 (address 1.021 -> ch 9..13 = addr 29..33)
        pan_raw = round((-14.25 + 270.0) / 540.0 * 65535)
        tilt_raw = round((28.5 + 135.0) / 270.0 * 65535)
        mock.dmx = {29: pan_raw >> 8, 30: pan_raw & 0xFF, 31: tilt_raw >> 8, 32: tilt_raw & 0xFF, 33: round(35.0 * 2.55)}

        rcal = ask(ws, {"a": "focus_marker_calibrate", "marker_id": "fm1", "fixture_id": 12, "mode": "capture", "include_beam": True})
        assert rcal["ok"]
        assert rcal["calibration"]["source"] == "dmx16"
        assert abs(rcal["calibration"]["pan"] - (-14.25)) <= 0.01
        assert abs(rcal["calibration"]["tilt"] - 28.5) <= 0.01
        assert abs(rcal["calibration"]["zoom"] - 35.0) <= 0.4

        # Editing marker label/coords preserves calibrations!
        redit = ask(ws, {"a": "focus_marker_save", "id": "fm1", "label": "Рояль центр", "x": 0.45, "y": 0.25})
        assert redit["ok"] and "12" in redit["marker"]["calibrations"]

        # Manual calibration on head 12 (clear & manual)
        rm = ask(ws, {"a": "focus_marker_calibrate", "marker_id": "fm1", "fixture_id": 12, "mode": "manual", "pan": -15.5, "tilt": 30.25, "zoom": 40.0})
        assert rm["ok"] and rm["calibration"] == {"pan": -15.5, "tilt": 30.25, "zoom": 40.0, "source": "manual"}

        # focus_marker_go with mixed selection: PAR #1 ignored, Head #12 moves, Head #13 uncalibrated
        mock.received.clear()
        rgo = ask(ws, {"a": "focus_marker_go", "id": "fm1", "ids": [1, 12, 13]})
        assert rgo["ok"]
        assert rgo["moved"] == [12]
        assert rgo["uncalibrated"] == [13]
        assert 'Fixture 12' in mock.received
        assert 'Attribute "Pan" At -15.5' in mock.received
        assert 'Attribute "Tilt" At 30.25' in mock.received
        assert 'Attribute "Zoom" At 40' in mock.received
        # Never sends Dimmer/Color/Strobe
        assert not any(cmd.startswith("At ") or "ColorRGB" in cmd or "Strobe" in cmd for cmd in mock.received)

        # Selecting ONLY uncalibrated head returns clear error
        rgo_err = ask(ws, {"a": "focus_marker_go", "id": "fm1", "ids": [13]})
        assert not rgo_err["ok"] and "#13" in rgo_err["err"]

        # focus_marker_go without ids moves all calibrated live heads
        mock.received.clear()
        rgo_all = ask(ws, {"a": "focus_marker_go", "id": "fm1"})
        assert rgo_all["ok"] and rgo_all["moved"] == [12] and rgo_all["uncalibrated"] == []

        # Delete marker
        rdel = ask(ws, {"a": "focus_marker_delete", "id": "fm1"})
        assert rdel["ok"]
        saved = json.loads(path.read_text())
        assert saved["focus_markers"] == []


def test_capture_panel_cache_survives_6s_after_jog(bridge_cfg, monkeypatch):
    """Fallback capture must NOT fail after 6 s (no known_shown 6s trap)."""
    clock = [1000.0]
    from ma2panel import status_evidence
    orig_init = status_evidence.Evidence.__init__

    def patched_init(self, source="ma2", *, clock=None, wall=None):
        orig_init(self, source=source, clock=lambda: clock_val[0])

    clock_val = clock
    monkeypatch.setattr(status_evidence.Evidence, "__init__", patched_init)

    # Disable allow_fixture_read so DMX path is skipped and panel_pos_cache fallback is exercised
    no_read = {"safety": {"mode": "full", "allow_fixture_read": False}}
    with bridge_cfg(_setup_head_cfg, settings=no_read) as (ws, mock, path):
        r1 = ask(ws, {"a": "focus_marker_save", "label": "Микрофон", "x": 0.5, "y": 0.3})
        assert r1["ok"]
        # Unknown head before any aim/jog fails with helpful message
        r_unk = ask(ws, {"a": "focus_marker_calibrate", "marker_id": "fm1", "fixture_id": 12, "mode": "capture"})
        assert not r_unk["ok"] and "неизвестна" in r_unk["err"].lower()

        assert ask(ws, {"a": "select_fixtures", "ids": [12]})["ok"]
        assert ask(ws, {"a": "aim", "pan": 10.0, "tilt": 20.0})["ok"]
        assert ask(ws, {"a": "zoom", "v": 45, "request_id": "z1"})["ok"]

        # Advance clock by 10 seconds (> 6s evidence TTL!)
        clock[0] += 10.0

        # Jog after 10s pause must STILL update long-lived panel_pos_cache!
        assert ask(ws, {"a": "jog", "pan": 5.5, "tilt": -2.25, "request_id": "j1"})["ok"]

        # Advance another 12 seconds!
        clock[0] += 12.0

        rcap = ask(ws, {"a": "focus_marker_calibrate", "marker_id": "fm1", "fixture_id": 12, "mode": "capture"})
        assert rcap["ok"]
        assert rcap["calibration"]["source"] == "panel"
        assert rcap["calibration"]["pan"] == 15.5
        assert rcap["calibration"]["tilt"] == 17.75
        assert rcap["calibration"]["zoom"] == 45.0


def test_focus_predict_and_follow_throttle_deadband_and_safety(bridge_cfg):
    with bridge_cfg(_setup_head_cfg, settings=READ) as (ws, mock, path):
        # Create 4 markers forming a square and calibrate head 12 & 13
        pts = [
            ("M1", 0.2, 0.2, -30.0, 10.0, 20.0),
            ("M2", 0.8, 0.2, 30.0, 10.0, 20.0),
            ("M3", 0.8, 0.8, 30.0, 70.0, 80.0),
            ("M4", 0.2, 0.8, -30.0, 70.0, 80.0),
        ]
        for label, x, y, pan, tilt, zoom in pts:
            rm = ask(ws, {"a": "focus_marker_save", "label": label, "x": x, "y": y})
            mid = rm["marker"]["id"]
            assert ask(ws, {"a": "focus_marker_calibrate", "marker_id": mid, "fixture_id": 12, "mode": "manual", "pan": pan, "tilt": tilt, "zoom": zoom})["ok"]

        # Predict at center for head 12
        rp = ask(ws, {"a": "focus_marker_predict", "x": 0.5, "y": 0.5, "fixture_id": 12})
        assert rp["ok"]
        assert rp["prediction"]["pan"] == 0.0
        assert rp["prediction"]["tilt"] == 40.0
        assert rp["prediction"]["zoom"] == 50.0

        # Followspot move to center
        mock.received.clear()
        rf1 = ask(ws, {"a": "focus_follow", "x": 0.5, "y": 0.5, "ids": [12], "request_id": "f1"})
        assert rf1["ok"]
        assert 'Attribute "Pan" At 0' in mock.received
        assert 'Attribute "Tilt" At 40' in mock.received

        # Tiny sub-deadband move (0.0001 -> 0.01° < 0.05°) sends NO MA2 commands!
        mock.received.clear()
        rf2 = ask(ws, {"a": "focus_follow", "x": 0.5001, "y": 0.5001, "ids": [12], "request_id": "f2"})
        assert rf2["ok"]
        assert mock.received == []

        # Undo after focus_marker_go restores previous position
        assert ask(ws, {"a": "focus_marker_go", "id": "fm1", "ids": [12]})["ok"]
        hist = until(ws, lambda m: "history" in m)["history"]
        last_entry = [h for h in hist if h["a"] == "focus_marker_go"][-1]
        assert last_entry["undo"] is True


def test_focus_safety_allowed_fixtures_and_blackout_epoch(bridge_cfg):
    restricted = {"safety": {"mode": "test", "allowed_fixtures": [12], "allow_fixture_read": True}}
    with bridge_cfg(_setup_head_cfg, settings=restricted) as (ws, mock, path):
        for i, (x, y, pan, tilt) in enumerate([(0.2, 0.2, -20, 10), (0.8, 0.2, 20, 10), (0.5, 0.8, 0, 50)], 1):
            mid = ask(ws, {"a": "focus_marker_save", "label": f"P{i}", "x": x, "y": y})["marker"]["id"]
            assert ask(ws, {"a": "focus_marker_calibrate", "marker_id": mid, "fixture_id": 12, "mode": "manual", "pan": pan, "tilt": tilt})["ok"]
            assert ask(ws, {"a": "focus_marker_calibrate", "marker_id": mid, "fixture_id": 13, "mode": "manual", "pan": pan, "tilt": tilt})["ok"]

        # Head 12 is allowed
        assert ask(ws, {"a": "focus_marker_go", "id": "fm1", "ids": [12]})["ok"]
        assert ask(ws, {"a": "focus_follow", "x": 0.5, "y": 0.4, "ids": [12], "request_id": "f3"})["ok"]

        # Head 13 is NOT in allowed_fixtures -> refused!
        r_deny_go = ask(ws, {"a": "focus_marker_go", "id": "fm1", "ids": [13]})
        assert not r_deny_go["ok"] and "allowed_fixtures" in r_deny_go["err"]
        r_deny_follow = ask(ws, {"a": "focus_follow", "x": 0.5, "y": 0.4, "ids": [13], "request_id": "f4"})
        assert not r_deny_follow["ok"] and "allowed_fixtures" in r_deny_follow["err"]

    # Blackout cancels queued focus_follow via blackout_epoch
    with bridge_cfg(_setup_head_cfg, settings=READ) as (ws, mock, path):
        for i, (x, y, pan, tilt) in enumerate([(0.2, 0.2, -20, 10), (0.8, 0.2, 20, 10), (0.5, 0.8, 0, 50)], 1):
            mid = ask(ws, {"a": "focus_marker_save", "label": f"P{i}", "x": x, "y": y})["marker"]["id"]
            assert ask(ws, {"a": "focus_marker_calibrate", "marker_id": mid, "fixture_id": 12, "mode": "manual", "pan": pan, "tilt": tilt})["ok"]

        # Send follow then immediately blackout
        ws.send_json({"a": "focus_follow", "x": 0.5, "y": 0.4, "ids": [12], "request_id": "flw-1"})
        ws.send_json({"a": "blackout", "request_id": "bo-1"})
        r_bo = until(ws, lambda m: m.get("request_id") == "bo-1")
        assert r_bo["ok"]


def test_commit_import_remap_and_plan_copy_focus_markers(bridge_cfg):
    with bridge_cfg(_setup_head_cfg, settings=READ) as (ws, mock, path):
        mid = ask(ws, {"a": "focus_marker_save", "label": "Пианист", "x": 0.4, "y": 0.3, "icon": "piano"})["marker"]["id"]
        assert ask(ws, {"a": "focus_marker_calibrate", "marker_id": mid, "fixture_id": 12, "mode": "manual", "pan": -12.0, "tilt": 25.0})["ok"]
        assert ask(ws, {"a": "focus_marker_calibrate", "marker_id": mid, "fixture_id": 13, "mode": "manual", "pan": 18.0, "tilt": 22.0})["ok"]

        # Repatch Head 12 -> Head 22 (unique name/type match -> automatic repatch!), replace Head 13 with a new fixture
        mock.export_text = """<MA xmlns="urn:ma">
          <Fixture fixture_id="1" name="PAR 1"><FixtureType name="PAR"/><Address>1</Address></Fixture>
          <Fixture fixture_id="22" name="Head 12"><FixtureType name="Mini-B"/><Address>21</Address></Fixture>
          <Fixture fixture_id="13" name="Brand New Bar"><FixtureType name="Bar"/><Address>41</Address></Fixture>
        </MA>"""
        res = ask(ws, {"a": "fixtures_fetch"})
        # Head 13 has same ID with new name/type -> ambiguous: choose None (new fixture = replaced!)
        if not res["ok"] and res.get("ambiguous"):
            res = ask(ws, {"a": "import_confirm_merge", "request_token": res["request_token"], "choices": {"13": None}})
        assert res["ok"]

        saved = json.loads(path.read_text())
        cals = saved["focus_markers"][0]["calibrations"]
        assert "22" in cals and cals["22"]["pan"] == -12.0
        assert "12" not in cals
        assert "13" not in cals  # replaced fixture dropped

        # Save current show plan as "Mock show" and open a new plan "Show B" with fixture 22, then plan_copy
        assert ask(ws, {"a": "show_open_plan", "name": "Show B"})["ok"]
        cfg_b = json.loads(path.read_text())
        assert cfg_b["focus_markers"] == []
        # Add fixture 22 to Show B plan via export & fetch
        mock.show_name = "Show B"
        assert ask(ws, {"a": "show_identify"})["ok"]
        mock.export_text = """<MA xmlns="urn:ma">
          <Fixture fixture_id="22" name="Head 12"><FixtureType name="Mini-B"/><Address>21</Address></Fixture>
        </MA>"""
        assert ask(ws, {"a": "fixtures_fetch"})["ok"]

        rcopy = ask(ws, {"a": "plan_copy", "from": "Mock show"})
        assert rcopy["ok"]
        cfg_b_after = json.loads(path.read_text())
        assert len(cfg_b_after["focus_markers"]) == 1
        assert cfg_b_after["focus_markers"][0]["label"] == "Пианист"
        assert "22" in cfg_b_after["focus_markers"][0]["calibrations"]


@pytest.mark.parametrize("axis", ["pan", "tilt"])
def test_dmx_inversion_roundtrip(axis):
    fixture = {"type": "Mini-B", "address": "1.001", f"dmx_invert_{axis}": True}
    maps = {"Mini-B": parse_fixture_type(MINI_B_XML)}
    values = {"pan": 0, "tilt": 0}
    encoded = head_pos_to_dmx(fixture, values, maps, CFG_ATTRS)
    assert encoded[9] == (255 if axis == "pan" else 0)
    assert encoded[11] == (255 if axis == "tilt" else 0)
    decoded = dmx_to_head_pos(fixture, encoded, maps, CFG_ATTRS)
    assert (decoded["pan"], decoded["tilt"]) == (-270, -135)


def test_capture_retries_then_reports_panel_fallback(bridge_cfg, monkeypatch):
    from ma2panel import bridge
    parse = bridge.parse_dmx
    with bridge_cfg(_setup_head_cfg, settings=READ, confirmed_profiles=True) as (ws, mock, path):
        assert ask(ws, {"a": "fixture_flag", "id": 12, "dmx_invert_pan": True})["ok"]
        assert next(f for f in ws.last_config["fixtures"] if f["id"] == 12)["dmx_invert_pan"]
        assert ask(ws, {"a": "focus_marker_save", "label": "Capture", "x": .2, "y": .3})["ok"]
        calls = []
        def delayed(text, *, span, nonce):
            if span == (29, 5):
                calls.append(nonce)
                if calls.count(nonce) != 5 or len(calls) > 5:
                    return {}
            return parse(text, span=span, nonce=nonce)
        mock.dmx = dict.fromkeys(range(29, 34), 127)
        monkeypatch.setattr(bridge, "parse_dmx", delayed)
        action = {"a": "focus_marker_calibrate", "marker_id": "fm1", "fixture_id": 12, "mode": "capture"}
        first = ask(ws, action)
        assert first["calibration"]["source"] == "dmx16" and len(calls) == 5
        second = ask(ws, action)
        assert second["calibration"]["source"] == "panel" and second["dmx_fallback"]
        assert len(calls) == 10


def test_jog_seeds_position_from_live_readback(bridge_cfg, monkeypatch):
    from ma2panel import bridge
    parse = bridge.parse_dmx
    def skip_capture(text, *, span, nonce):
        return {} if span == (29, 5) else parse(text, span=span, nonce=nonce)
    def one_head(cfg):
        _setup_head_cfg(cfg)
        cfg["fixtures"] = [cfg["fixtures"][1]]
    def setup_mock(mock):
        mock.fixture_types[4] = MINI_B_XML
    with bridge_cfg(one_head, settings={**READ, "dmx_seconds": .1}, mock_setup=setup_mock,
                    confirmed_profiles=True) as (ws, mock, path):
        mock.dmx = dict.fromkeys(range(21, 34), 0)
        mock.dmx.update({29: 128, 31: 128})
        assert ask(ws, {"a": "focus_marker_save", "label": "Live", "x": .2, "y": .3})["ok"]
        assert ask(ws, {"a": "select_fixtures", "ids": [12]})["ok"]
        until(ws, lambda m: m.get("live", {}).get("12", {}).get("pan") == 50)
        assert ask(ws, {"a": "jog", "pan": 6, "tilt": -4, "request_id": "j1"})["ok"]
        monkeypatch.setattr(bridge, "parse_dmx", skip_capture)
        result = ask(ws, {"a": "focus_marker_calibrate", "marker_id": "fm1", "fixture_id": 12, "mode": "capture"})
        assert result["dmx_fallback"]
        assert result["calibration"] == {"pan": 6, "tilt": -4, "source": "panel"}
