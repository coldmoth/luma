import json
from pathlib import Path

import pytest

from ma2panel.commands import live_from_dmx, load_config
from ma2panel.fixtures import merge_fixtures, parse_export, parse_fixture_type, save_config


def test_parse_sample():
    found = parse_export(Path("ma2panel/resources/mock/sample_export.xml").read_text())
    assert [f["id"] for f in found] == [1, 2, 12, 99]
    assert found[2] == {"id": 12, "name": "Front", "type": "ACME", "params": [], "address": "2.001"}
    assert found[3]["address"] is None


@pytest.mark.parametrize("text", ["<x", "<Other/>"])
def test_parse_bad(text):
    with pytest.raises(ValueError):
        parse_export(text)


@pytest.mark.parametrize("text", [
    "<MA/>",
    '<MA xmlns="http://schemas.malighting.de/grandma2/xml/MA"><Info showfile="Empty"/></MA>',
])
def test_parse_empty_show_ma_xml(text):
    assert parse_export(text) == []


def test_merge_keeps_manual():
    old = [{"id": 12, "label": "Фронт левый", "x": 0.1, "y": 0.2}, {"id": 5, "label": "BAR 5"}]
    found = [{"id": 12, "name": "Front", "type": "ACME", "params": [], "address": "2.001"},
             {"id": 99, "name": "New", "type": "PAR", "address": None}]
    merged = merge_fixtures(old, found, choices={"12": 12})
    assert [f["id"] for f in merged] == [5, 12, 99]
    assert merged[0]["missing"] is True
    assert merged[1] == {**old[0], "name": "Front", "type": "ACME", "params": [], "address": "2.001"}
    assert merged[2] == {"id": 99, "label": "New", "name": "New", "params": [], "type": "PAR", "address": None}
    assert "missing" not in old[1]


def test_merge_keeps_calibration():
    old = [{"id": 12, "label": "ACME 12", "moves": True, "beam": {"home": 40, "invert": True}}]
    found = [{"id": 12, "name": "ACME", "type": "acme", "address": "1.101"}]
    m = merge_fixtures(old, found, choices={"12": 12})[0]
    assert m["moves"] is True and m["beam"] == {"home": 40, "invert": True}


def test_merge_unmissing():
    merged = merge_fixtures([{"id": 12, "label": "Manual", "missing": True}],
                            [{"id": 12, "name": "", "type": "BAR", "address": None},
                             {"id": 99, "name": "", "type": "", "address": None}])
    assert "missing" not in merged[0]
    assert merged[1]["label"] == "#99"


def test_save_atomic(tmp_path, monkeypatch):
    from ma2panel import fixtures
    cfg = json.loads(Path("tests/config.test.json").read_text())
    path = tmp_path / "config.json"
    path.write_text("old")
    replace = fixtures.os.replace
    def checked_replace(src, dst):
        assert path.read_text() == "old"
        assert Path(src).parent == tmp_path
        replace(src, dst)
    monkeypatch.setattr(fixtures.os, "replace", checked_replace)
    save_config(str(path), cfg)
    assert load_config(str(path)) == cfg
    assert list(tmp_path.iterdir()) == [path]


def test_merge_moves_place_to_repatched_number():
    old = [{"id": 5, "label": "Левый", "name": "PAR L", "type": "par", "x": 0.2, "y": 0.3, "flip_pan": True}]
    found = [{"id": 31, "name": "PAR L", "type": "par", "address": "1.400"}]
    assert merge_fixtures(old, found) == [{"id": 31, "label": "Левый", "name": "PAR L", "type": "par", "x": 0.2, "y": 0.3,
                                           "flip_pan": True, "params": [], "address": "1.400", "repatched_from": 5}]
    two = old + [{"id": 6, "name": "PAR L", "type": "par"}]
    assert {f["id"] for f in merge_fixtures(two, found)} == {5, 6, 31}  # ambiguous: nothing is moved


def test_export_reports_fixtures_without_id():
    xml = ('<MA><Fixture fixture_id="1" name="A"><FixtureType name="t"/></Fixture>'
           '<Fixture index="5" name="L-4 WINDOW" channel_id="301"><FixtureType name="t"/></Fixture></MA>')
    skipped = []
    assert [f["id"] for f in parse_export(xml, skipped)] == [1] and skipped == ["L-4 WINDOW"]


def test_parse_fixture_type_real_ma2_3963_five_hall_profiles_and_live_dmx():
    """Real grandMA2 3.9.63.11 Export FixtureType XML structures from all 5 hall fixture types."""
    artist_fl_1000 = """<?xml version="1.0" encoding="utf-8"?>
    <MA xmlns="http://schemas.malighting.de/grandma2/xml/MA">
      <FixtureType name="ARTIST_FL_1000" mode="RGB_CT">
        <Modules><Module index="0">
          <ChannelType attribute="DIM" coarse="1" fine="9"/>
          <ChannelType attribute="COLORRGB1" coarse="2"/>
          <ChannelType attribute="COLORRGB2" coarse="3"/>
          <ChannelType attribute="COLORRGB3" coarse="4"/>
          <ChannelType attribute="COLORRGB4" coarse="5"/>
          <ChannelType attribute="COLORTEMPERATURE" coarse="6"/>
          <ChannelType attribute="CTO" coarse="7"/>
          <ChannelType attribute="SHUTTER" coarse="8">
            <ChannelFunction from="0" to="100" physfrom="1" subattribute="SHUTTER"/>
          </ChannelType>
        </Module></Modules>
        <Instances><Instance index="0" module_index="0" /></Instances>
      </FixtureType>
    </MA>"""

    mini_b = """<?xml version="1.0" encoding="utf-8"?>
    <MA xmlns="http://schemas.malighting.de/grandma2/xml/MA">
      <FixtureType name="Mini-B" mode="Basic RGBW">
        <Modules><Module index="0">
          <ChannelType attribute="COLORRGB1" coarse="1"/>
          <ChannelType attribute="COLORRGB2" coarse="2"/>
          <ChannelType attribute="COLORRGB3" coarse="3"/>
          <ChannelType attribute="COLORRGB4" coarse="4"/>
          <ChannelType attribute="CTO" coarse="5"/>
          <ChannelType attribute="SHUTTER" coarse="6">
            <ChannelFunction from="0" to="100" subattribute="SHUTTER">
              <ChannelSet name="closed" from_dmx="0" to_dmx="3"/>
              <ChannelSet name="Strobe" from_dmx="4" to_dmx="103"/>
              <ChannelSet name="open" from_dmx="104" to_dmx="107"/>
              <ChannelSet name="open (2)" from_dmx="208" to_dmx="212"/>
              <ChannelSet name="open (3)" from_dmx="252" to_dmx="255"/>
            </ChannelFunction>
          </ChannelType>
          <ChannelType attribute="DIM" coarse="7" fine="8"/>
          <ChannelType attribute="PAN" coarse="9" fine="10"/>
          <ChannelType attribute="TILT" coarse="11" fine="12"/>
          <ChannelType attribute="ZOOM" coarse="13"/>
        </Module></Modules>
        <Instances><Instance index="0" module_index="0" /></Instances>
      </FixtureType>
    </MA>"""

    oxygen = """<?xml version="1.0" encoding="utf-8"?>
    <MA xmlns="http://schemas.malighting.de/grandma2/xml/MA">
      <FixtureType name="Oxygen" mode="Mode 1">
        <Modules><Module index="0">
          <ChannelType attribute="PAN" coarse="1" fine="2"/>
          <ChannelType attribute="TILT" coarse="3" fine="4"/>
          <ChannelType attribute="DIM" coarse="5" fine="6"/>
          <ChannelType attribute="SHUTTER" coarse="7">
            <ChannelFunction from="0" to="100" subattribute="SHUTTER">
              <ChannelSet name="closed" from_dmx="0" to_dmx="7"/>
              <ChannelSet name="closed (2)" from_dmx="8" to_dmx="15"/>
              <ChannelSet name="open" from_dmx="16" to_dmx="31"/>
              <ChannelSet name="Strobe" from_dmx="32" to_dmx="127"/>
              <ChannelSet name="open (4)" from_dmx="200" to_dmx="220"/>
              <ChannelSet name="open (5)" from_dmx="240" to_dmx="255"/>
            </ChannelFunction>
          </ChannelType>
          <ChannelType attribute="COLORRGB1" coarse="8"/>
          <ChannelType attribute="COLORRGB2" coarse="9"/>
          <ChannelType attribute="COLORRGB3" coarse="10"/>
          <ChannelType attribute="COLORRGB4" coarse="11"/>
          <ChannelType attribute="COLORRGB5" coarse="12"/>
          <ChannelType attribute="ZOOM" coarse="13"/>
        </Module></Modules>
        <Instances><Instance index="0" module_index="0" /></Instances>
      </FixtureType>
    </MA>"""

    artist_fresnel = """<?xml version="1.0" encoding="utf-8"?>
    <MA xmlns="http://schemas.malighting.de/grandma2/xml/MA">
      <FixtureType name="ARTIST_FRESNEL" mode="RGB_CT">
        <Modules><Module index="0">
          <ChannelType attribute="DIM" coarse="1" fine="9"/>
          <ChannelType attribute="COLORRGB1" coarse="2"/>
          <ChannelType attribute="COLORRGB2" coarse="3"/>
          <ChannelType attribute="COLORRGB3" coarse="4"/>
          <ChannelType attribute="COLORRGB4" coarse="5"/>
          <ChannelType attribute="COLORTEMPERATURE" coarse="6"/>
          <ChannelType attribute="SHUTTER" coarse="8">
            <ChannelFunction from="0" to="100" physfrom="1" physto="1"/>
          </ChannelType>
        </Module></Modules>
        <Instances><Instance index="0" module_index="0" /></Instances>
      </FixtureType>
    </MA>"""

    par_14x15 = """<?xml version="1.0" encoding="utf-8"?>
    <MA xmlns="http://schemas.malighting.de/grandma2/xml/MA">
      <FixtureType name="PAR 14X15 SLIM" mode="10 ch">
        <Modules><Module index="0">
          <ChannelType attribute="DIM" coarse="1"/>
          <ChannelType attribute="COLORRGB1" coarse="2"/>
          <ChannelType attribute="COLORRGB2" coarse="3"/>
          <ChannelType attribute="COLORRGB3" coarse="4"/>
          <ChannelType attribute="COLORRGB4" coarse="5"/>
          <ChannelType attribute="COLORRGB5" coarse="6"/>
          <ChannelType attribute="SHUTTER" coarse="8">
            <ChannelFunction from="0" to="100" physfrom="1"/>
          </ChannelType>
        </Module></Modules>
        <Instances><Instance index="0" module_index="0" /></Instances>
      </FixtureType>
    </MA>"""

    dmx_map = {
        "ARTIST_FL_1000": parse_fixture_type(artist_fl_1000),
        "Mini-B": parse_fixture_type(mini_b),
        "Oxygen": parse_fixture_type(oxygen),
        "ARTIST_FRESNEL": parse_fixture_type(artist_fresnel),
        "PAR 14X15 SLIM": parse_fixture_type(par_14x15),
    }
    for name, spec in dmx_map.items():
        assert not spec.get("unsupported"), name
        assert not spec.get("color_unsupported"), name
        assert "dim" in spec and all(k in spec for k in ("r", "g", "b")), name

    assert dmx_map["ARTIST_FL_1000"]["shutter_open"] == [[0, 255]]
    assert dmx_map["ARTIST_FRESNEL"]["shutter_open"] == [[0, 255]]
    assert dmx_map["PAR 14X15 SLIM"]["shutter_open"] == [[0, 255]]
    assert dmx_map["Mini-B"]["shutter_open"] == [[104, 107], [208, 212], [252, 255]]
    assert dmx_map["Mini-B"]["shutter_closed"] == [[0, 3]]
    assert {"pos", "zoom", "strobe"} <= set(dmx_map["Mini-B"]["has"])
    assert dmx_map["Mini-B"]["pos_channels"] == {
        "pan": {"coarse": 9, "fine": 10},
        "tilt": {"coarse": 11, "fine": 12},
        "zoom": {"coarse": 13},
    }
    assert dmx_map["Oxygen"]["shutter_open"] == [[16, 31], [200, 220], [240, 255]]
    assert dmx_map["Oxygen"]["shutter_closed"] == [[0, 7], [8, 15]]
    assert {"pos", "zoom", "strobe"} <= set(dmx_map["Oxygen"]["has"])
    assert dmx_map["Oxygen"]["pos_channels"] == {
        "pan": {"coarse": 1, "fine": 2},
        "tilt": {"coarse": 3, "fine": 4},
        "zoom": {"coarse": 13},
    }
    assert "pos_channels" not in dmx_map["PAR 14X15 SLIM"]

    fixtures = [
        {"id": 1, "type": "ARTIST_FL_1000", "address": "1.001"},
        {"id": 2, "type": "Mini-B", "address": "1.021"},
        {"id": 3, "type": "Oxygen", "address": "1.041"},
        {"id": 4, "type": "ARTIST_FRESNEL", "address": "1.061"},
        {"id": 5, "type": "PAR 14X15 SLIM", "address": "1.081"},
    ]
    dmx = {
        # 1: ARTIST_FL_1000 at 1 (dim=1, r=2, g=3, b=4, shutter=8)
        1: 255, 2: 255, 3: 128, 4: 0, 8: 0,
        # 2: Mini-B at 21 (r=1, g=2, b=3, shutter=6 -> open (2) = 210, dim=7)
        21: 0, 22: 255, 23: 0, 26: 210, 27: 128,
        # 3: Oxygen at 41 (dim=5, shutter=7 -> open (5) = 250, r=8, g=9, b=10)
        45: 255, 47: 250, 48: 0, 49: 0, 50: 255, 52: 0,
        # 4: ARTIST_FRESNEL at 61 (dim=1, r=2, g=3, b=4, shutter=8)
        61: 51, 62: 255, 63: 255, 64: 255, 68: 128,
        # 5: PAR 14X15 SLIM at 81 (dim=1, r=2, g=3, b=4, shutter=8)
        81: 255, 82: 255, 83: 0, 84: 255, 86: 0, 88: 255,
    }
    live = live_from_dmx(fixtures, dmx, dmx_map)
    assert live == {
        1: {"dim": 100.0, "rgb": [100.0, 50.2, 0.0]},
        2: {"dim": 50.2, "rgb": [0.0, 100.0, 0.0]},
        3: {"dim": 100.0, "rgb": [0.0, 0.0, 100.0]},
        4: {"dim": 20.0, "rgb": [100.0, 100.0, 100.0]},
        5: {"dim": 100.0, "rgb": [100.0, 0.0, 100.0]},
    }
    # Closed (2) on Oxygen zeroes dim; strobe range drops fixture from live
    assert live_from_dmx([fixtures[2]], {**dmx, 47: 10}, dmx_map)[3]["dim"] == 0
    assert 3 not in live_from_dmx([fixtures[2]], {**dmx, 47: 80}, dmx_map)


@pytest.mark.parametrize("random_from, random_to", [(160, 220), (1, 255)])
def test_strobe_prefers_widest_regular_range(random_from, random_to):
    xml = f"""<MA><Module>
      <ChannelType attribute="DIM" coarse="1"/>
      <ChannelType attribute="SHUTTER" coarse="2">
        <ChannelFunction>
          <ChannelSet name="Open" from_dmx="0" to_dmx="7"/>
          <ChannelSet name="Strobe" from_dmx="8" to_dmx="150"/>
          <ChannelSet name="Strobe fast" from_dmx="145" to_dmx="150"/>
          <ChannelSet name="Random Strobe" from_dmx="{random_from}" to_dmx="{random_to}"/>
        </ChannelFunction>
      </ChannelType>
    </Module></MA>"""
    assert parse_fixture_type(xml)["strobe"] == {"attr": "SHUTTER", "open": 0.0, "from": 3.1, "to": 58.8}


@pytest.mark.parametrize("fn_xml", [
    '<ChannelFunction from="0" to="100" physfrom="1" physto="0"/>',
    '<ChannelFunction from="0" to="100" physfrom="0" physto="1"/>',
    '<ChannelFunction from="0" to="100" physfrom="1" subattribute="STROBE"/>',
    '<ChannelFunction from="0" to="50" physfrom="1"/>',
])
def test_shutter_without_channelsets_stays_unknown_when_not_always_open(fn_xml):
    xml = (f'<MA><Module><ChannelType attribute="DIM" coarse="1"/>'
           f'<ChannelType attribute="SHUTTER" coarse="2">{fn_xml}</ChannelType></Module></MA>')
    spec = parse_fixture_type(xml)
    assert spec.get("shutter") == 2 and "shutter_open" not in spec
    assert live_from_dmx([{"id": 1, "type": "T", "address": "1.1"}], {1: 255, 2: 255}, {"T": spec}) == {}


def test_parse_fixture_type_pos_channels_phys_ranges():
    xml = """<?xml version="1.0" encoding="utf-8"?>
    <MA xmlns="http://schemas.malighting.de/grandma2/xml/MA">
      <FixtureType name="Spot 16" mode="16bit">
        <Modules><Module index="0">
          <ChannelType attribute="DIM" coarse="1"/>
          <ChannelType attribute="PAN" coarse="2" fine="3">
            <ChannelFunction from="0" to="100" physfrom="-270" physto="270"/>
          </ChannelType>
          <ChannelType attribute="TILT" coarse="4" fine="5" physfrom="-135" physto="135"/>
          <ChannelType attribute="ZOOM" coarse="6">
            <ChannelFunction from="0" to="100" physfrom="6" physto="48"/>
          </ChannelType>
          <ChannelType attribute="FOCUS" coarse="7" fine="8"/>
        </Module></Modules>
        <Instances><Instance index="0" module_index="0" /></Instances>
      </FixtureType>
    </MA>"""
    spec = parse_fixture_type(xml)
    assert not spec.get("unsupported")
    assert {"pos", "zoom", "focus"} <= set(spec["has"])
    assert spec["pos_channels"] == {
        "pan": {"coarse": 2, "fine": 3, "physfrom": -270.0, "physto": 270.0},
        "tilt": {"coarse": 4, "fine": 5, "physfrom": -135.0, "physto": 135.0},
        "zoom": {"coarse": 6, "physfrom": 6.0, "physto": 48.0},
        "focus": {"coarse": 7, "fine": 8},
    }


@pytest.mark.parametrize("pan,tilt,value", [
    ("PAN_DMX_INVERT", "tilt_dmx_invert", "YES"),
    ("invert_pan_dmx", "Invert_Tilt_Dmx", "1"),
    ("PanDmxInvert", "tiltdmxinvert", "On"),
])
def test_export_and_merge_axis_inversion(pan, tilt, value):
    xml = f'<MA><Fixture id="12" name="Head" type="Spot" {pan}="{value}"><SubFixture {tilt}="true"/></Fixture></MA>'
    fixture, = merge_fixtures([], parse_export(xml))
    assert fixture["dmx_invert_pan"] is fixture["dmx_invert_tilt"] is True
    updated, = merge_fixtures([fixture], parse_export('<MA><Fixture id="12" name="Head" type="Spot" pandmxinvert="false"/></MA>'))
    assert updated["dmx_invert_pan"] is False
    assert updated["dmx_invert_tilt"] is True
