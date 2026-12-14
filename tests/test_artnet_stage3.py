import copy

import pytest
from fastapi.testclient import TestClient

from ma2panel.artnet_driver import DMXEngine
from ma2panel.artnet_plan_ops import delete_fixture, update_fixture, list_fixture_templates
from ma2panel.artnet_server import _ArtNetEngine, create_artnet_app
from test_artnet_stage2 import plan, _channels, _receive, _send


def test_lock_layers_controls_and_release(plan):
    e = DMXEngine(plan)
    e.scene_go('cue', fade=0, now=0)
    before = _channels(e, 1)
    assert e.set_fixture_lock([1]) == ['1']
    e.scene_go('layer', fade=0, now=0)
    e.set_manual([1, 2], 'dim', 50, now=0)
    e.set_fixture_mute([1, 2])
    assert _channels(e, 1) == before
    assert e.release_fixtures([1, 2]) == 1
    for action in (lambda: e.set_manual([1], 'dim', 50), lambda: e.set_fixture_mute([1])):
        with pytest.raises(ValueError, match='Selected fixtures are locked'):
            action()
    e.programmer_clear()
    assert e.locked_fixture_ids() == ['1']
    assert e.build_live_values()[0]['1']['locked'] is True
    assert e.set_fixture_lock([1], False) == []
    assert _channels(e, 1) != before


def test_master_blackout_and_merge(plan):
    e = DMXEngine(plan)
    e.scene_go('cue', fade=0, now=0)
    e.set_fixture_lock([1, 2])
    raw = copy.deepcopy(e._locked)
    e.master = 50
    frame = e.render_universes()
    assert frame[1][0] == round(raw['1'][0] * .5)
    assert frame[1][1] == raw['1'][1]
    assert frame[1][32] == round(raw['2'][0] * .5)
    e.blackout = True
    local = e.render_universes()
    assert local[1][0] == local[1][1] == local[1][7] == 0
    assert list(local[1][10:17]) == raw['1'][10:17]
    external = {1: bytearray([255] * 512)}
    e.apply_fixture_locks(external, local)
    assert external[1][:17] == local[1][:17]
    assert external[1][32:36] == local[1][32:36]


@pytest.mark.parametrize('engine_type', [DMXEngine, _ArtNetEngine])
def test_persistence_export_and_validation(plan, tmp_path, engine_type):
    path = tmp_path / 'state.json'
    e = engine_type(plan, path)
    e.scene_go('cue', fade=0, now=0)
    e.set_fixture_lock([1])
    exported = e.export_show()
    assert exported['locked_fixtures'] == e._locked
    exported['locked_fixtures']['1'][0] = 0
    assert e._locked['1'][0] != 0
    assert engine_type(plan, path)._locked == e._locked
    bad = copy.deepcopy(plan)
    bad['locked_fixtures'] = {'1': [True] * 17, '2': [256] * 4, '999': [0]}
    e.load_plan(bad, persist=False)
    assert e.locked_fixture_ids() == []


def test_save_failure_rollback(plan, monkeypatch):
    e = DMXEngine(plan)
    e.set_manual([1], 'dim', 100, fade=10, now=0)
    ramps = e._ramps.copy()
    def fail():
        raise OSError('disk')
    monkeypatch.setattr(e, 'save', fail)
    with pytest.raises(OSError):
        e.set_fixture_lock([1])
    assert not e._locked and 'locked_fixtures' not in e.plan and e._ramps == ramps
    with pytest.raises(ValueError, match='Expected boolean locked'):
        e.set_fixture_lock([1], 1)


def test_delete_removes_lock(plan):
    plan['locked_fixtures'] = {'1': [1], '2': [2]}
    assert delete_fixture(plan, 1)
    assert plan['locked_fixtures'] == {'2': [2]}


def test_ws_lock_broadcast(plan):
    app = create_artnet_app(plan, dry_run=True)
    with TestClient(app) as client, client.websocket_connect('/ws') as ws, client.websocket_connect('/ws') as other:
        _send(ws, 'select_fixtures', ids=[1])
        ack = _send(ws, 'fixture_lock')
        assert ack['locked_fixtures'] == ['1']
        status = _receive(other, lambda x: x.get('status', {}).get('artnet', {}).get('locked_fixtures') == ['1'])
        assert status['status']['capabilities']['fixture_lock'] is True
        _receive(other, lambda x: x.get('live', {}).get('1', {}).get('locked') is True)
        assert _send(ws, 'fixture_lock', ids=[1], locked=False)['locked_fixtures'] == []


def test_profile_change_drops_lock(plan):
    plan['locked_fixtures'] = {'1': [1] * 17}
    update_fixture(plan, 1, {'label': 'Moved'})
    assert '1' in plan['locked_fixtures']
    update_fixture(plan, 1, {'template_id': 'rgb_3ch'})
    assert '1' not in plan['locked_fixtures']


@pytest.mark.parametrize('mode', ['htp', 'ltp_luma', 'ltp_external'])
def test_server_merge_priority(plan, mode):
    from ma2panel.artnet_driver import build_artdmx_packet
    app = create_artnet_app(plan, dry_run=True)
    e, merger, show = app.state.engine, app.state.merger, app.state.show
    e.scene_go('cue', fade=0, now=0)
    e.set_fixture_lock([1])
    merger.enabled = True
    merger.mode = mode
    merger.ignore_self = False
    assert merger.ingest_packet(build_artdmx_packet(0, bytes([255] * 512), 1), '192.0.2.7', now=1)
    result = show.render_merged(1)
    local = e.render_universes()
    assert result[1][:17] == local[1][:17]
    e.blackout = True
    result = show.render_merged(1)
    assert result[1][0] == 0
    assert result[1][10] == local[1][10]


def test_release_all_locked_raises(plan):
    e = DMXEngine(plan)
    e.set_fixture_lock([1])
    with pytest.raises(ValueError, match='Selected fixtures are locked'):
        e.release_fixtures([1])


def test_server_plan_edit_syncs_live_locks(plan, tmp_path):
    app = create_artnet_app(plan, dry_run=True, state_path=tmp_path / 'state.json')
    e, show = app.state.engine, app.state.show
    e.scene_go('cue', fade=0, now=0)
    e.set_fixture_lock([1, 2])
    assert e.locked_fixture_ids() == ['1', '2']
    with TestClient(app) as client, client.websocket_connect('/ws') as ws:
        _send(ws, 'fixture_delete', id=1)
        assert e.locked_fixture_ids() == ['2']
        frames = show.render_merged(1)
        assert 1 in frames
        _send(ws, 'fixture_update', id=2, template_id='rgb_3ch')
        assert e.locked_fixture_ids() == []
        assert 1 in show.render_merged(2)


def test_lock_captures_external_artnet_merge_level(plan):
    import time
    from ma2panel.artnet_driver import build_artdmx_packet
    app = create_artnet_app(plan, dry_run=True)
    e, merger, show = app.state.engine, app.state.merger, app.state.show
    merger.enabled = True
    merger.mode = 'htp'
    merger.ignore_self = False
    ext = bytearray(512)
    ext[0] = 200
    ext[1] = 180
    ext[2] = 90
    ext[10] = 140
    t0 = time.monotonic()
    assert merger.ingest_packet(build_artdmx_packet(0, bytes(ext), 1), '192.0.2.7', now=t0)
    with TestClient(app) as client, client.websocket_connect('/ws') as ws:
        ack = _send(ws, 'fixture_lock', ids=[1], locked=True)
        assert ack['locked_fixtures'] == ['1']
    # External desk drops to zero; locked fixture must retain captured external level.
    t1 = time.monotonic()
    assert merger.ingest_packet(build_artdmx_packet(0, bytes(512), 2), '192.0.2.7', now=t1)
    result = show.render_merged(t1)
    assert list(result[1][:3]) == [200, 180, 90]
    assert result[1][10] == 140
    e.set_blackout(True)
    bo = show.render_merged(t1 + 0.1)
    assert bo[1][0] == 0
    assert bo[1][10] == 140
