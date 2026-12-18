from ma2panel.artnet_demo import build_demo_plan
from ma2panel.artnet_driver import DMXEngine, ArtNetTransport
from ma2panel.artnet_server import validate_universe_offset


def test_blackout_after_merge_preserves_other_channels():
    engine = DMXEngine(build_demo_plan())
    engine.blackout = True
    frames = {1: bytearray([123] * 512), 2: bytearray([77] * 512)}
    engine.apply_blackout(frames)
    for universe, start, roles, _ in engine.patch.values():
        for i, role in enumerate(roles, start):
            assert frames[universe][i] == (0 if role in {'dimmer', 'red', 'green', 'blue', 'white'} else 123)
    assert frames[1][-1] == 123 and frames[2][0] == 77


def test_fixture_test_overlay_expires_without_manual_changes():
    engine = DMXEngine(build_demo_plan())
    before = engine.manual.copy()
    assert engine.start_fixture_test(1, 50, 2, now=10)['remaining_s'] == 2
    assert engine.render_universes()[1][0] == 128
    engine.blackout = True
    assert engine.render_universes()[1][0] == 0
    engine.blackout = False
    assert engine.tick(12)
    assert engine.render_universes()[1][0] == 0
    assert engine.manual == before


def test_offset_and_zero_packet():
    assert validate_universe_offset([], 'both', -1)
    assert not validate_universe_offset([2], 'both', -1)
    assert validate_universe_offset([32769], 'artnet', 0)
    transport = ArtNetTransport('127.0.0.1', universe_offset=-1)
    try:
        assert transport.send_frame({1: bytes(512)}) is False
    finally:
        transport.close()


def test_fixture_test_lights_uv_only_and_preserves_manual_color():
    plan = build_demo_plan()
    assert all(0 <= f['x'] <= 1 and 0 <= f['y'] <= 1 for f in plan['fixtures'])
    assert all(g.get('label') for g in plan['groups'])
    uv_plan = {
        'show_name': 'UV',
        'fixtures': [{
            'id': 1, 'label': 'UV 1', 'universe': 1, 'address': 1, 'channel_count': 1,
            'channels': [{'offset': 1, 'role': 'uv'}], 'x': 0.5, 'y': 0.5,
        }],
        'groups': [], 'scenes': [],
    }
    uv_engine = DMXEngine(uv_plan)
    uv_engine.start_fixture_test(1, 50, 10, now=1)
    assert uv_engine.render_universes()[1][0] == 128

    engine = DMXEngine(plan)
    engine.set_manual([1], 'rgb', [0, 0, 100])
    engine.start_fixture_test(1, 50, 10, now=1)
    frame = engine.render_universes()[1]
    assert frame[0] == 128 and frame[3] == 255
    engine.stop_fixture_test(1)
    after = engine.render_universes()[1]
    assert after[0] == 0 and after[3] == 255
