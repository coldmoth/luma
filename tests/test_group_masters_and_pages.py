import pytest

from ma2panel.group_masters import (normalize_group_master_value, compute_fixture_group_multipliers,
                                    build_group_masters_map, sanitize_desk_pages, prune_scene_pages)
from ma2panel.artnet_driver import DMXEngine


def test_group_helpers():
    groups = [{'id': 'a', 'fixtures': [1, 2]}, {'id': 'b', 'ids': [2, 3]}]
    assert normalize_group_master_value(-10) == 0
    assert normalize_group_master_value(120) == 100
    assert normalize_group_master_value(12.6) == 13
    assert compute_fixture_group_multipliers(groups, {'a': 50, 'b': 25, 'missing': 0}) == {1: .5, 2: .25, 3: .25}
    assert build_group_masters_map(groups[:1], {'a': 50, 'b': 25}) == {'a': 50}
    with pytest.raises(ValueError):
        normalize_group_master_value(float('nan'))


def test_pages():
    assert sanitize_desk_pages([]) == []
    assert sanitize_desk_pages([{'id': ' a ', 'name': ' Main '}]) == [{'id': 'a', 'name': 'Main'}]
    for pages in ([{'id': 'a', 'name': ''}], [{'id': 'a', 'name': 'x'}] * 2,
                  [{'id': str(i), 'name': 'x'} for i in range(9)]):
        with pytest.raises(ValueError):
            sanitize_desk_pages(pages)
    scenes = [{'page_id': 'a'}, {'page_id': 'b'}, {}]
    assert prune_scene_pages(scenes, [])
    assert scenes[0]['page_id'] is None and scenes[1]['page_id'] is None
    assert not prune_scene_pages(scenes, [])


def test_render_group_master():
    fixture = lambda fid, addr, roles: {'id': fid, 'universe': 1, 'address': addr, 'channel_count': len(roles),
                                         'channels': [{'offset': i, 'role': r} for i, r in enumerate(roles, 1)]}
    plan = {'fixtures': [fixture(1, 1, ['dimmer', 'red']), fixture(2, 3, ['red', 'green', 'blue'])],
            'groups': [{'id': 'a', 'fixtures': [1, 2]}, {'id': 'b', 'fixtures': [1, 2]}],
            'scenes': [{'id': 's', 'identity': 'i', 'fade_s': 0, 'dmx_channels': {'1': [200, 255], '2': [200, 0, 0]}}]}
    e = DMXEngine(plan)
    e.scene_go('s')
    e.master = 50
    e.set_group_master('a', 50)
    e.set_group_master('b', 25)
    assert e.render_universes()[1][:5] == bytes([25, 255, 25, 0, 0])
    e.scene_flash_start('s')
    assert e.render_universes()[1][0] == 25
    e.start_fixture_test(2, dim=50)
    assert e.render_universes()[1][2] >= 128
    e.blackout = True
    assert e.render_universes()[1][0] == e.render_universes()[1][2] == 0
    e.prune_group_masters(['a'])
    assert e.get_group_masters(plan['groups']) == {'a': 50, 'b': 100}


def test_artnet_websocket_pages_and_show_switch(tmp_path):
    from fastapi.testclient import TestClient
    from ma2panel.artnet_server import create_artnet_app
    plan = {'show_name': 'First', 'fixtures': [], 'groups': [{'id': 'g', 'fixtures': []}], 'scenes': []}
    app = create_artnet_app(plan, dry_run=True, shows_dir=tmp_path)
    with TestClient(app) as client, client.websocket_connect('/ws') as ws:
        initial = [ws.receive_json() for _ in range(6)]
        assert initial[1]['config']['desk_pages'] == []
        assert initial[2]['group_masters'] == {'g': 100}
        def action(name, **kwargs):
            ws.send_json({'a': name, 'request_id': name, **kwargs})
            for _ in range(50):
                result = ws.receive_json()
                if result.get('request_id') == name:
                    return result
            pytest.fail('missing acknowledgement')
        assert action('group_master_set', id='g', v=25)['ok']
        assert not action('group_master_set', id='unknown', v=30)['ok']
        assert action('desk_pages_save', pages=[{'id': 'p', 'name': 'Main'}])['ok']
        exported = client.get('/api/artnet/shows/export').json()
        assert exported['desk_pages'] == [{'id': 'p', 'name': 'Main'}]
        assert app.state.engine.get_group_masters(plan['groups']) == {'g': 25}
        assert action('group_masters_reset')['ok']
        assert app.state.engine.get_group_masters(plan['groups']) == {'g': 100}
        assert action('group_master_set', id='g', v=5)['ok']
        response = client.post('/api/artnet/shows/import-luma?save=0', json=plan)
        assert response.status_code == 200
        assert app.state.engine.get_group_masters(plan['groups']) == {'g': 100}
        assert app.state.engine.plan['desk_pages'] == []


def test_ma2_pages_and_unsupported(bridge_cfg):
    from test_bridge import ask
    with bridge_cfg() as (ws, mock, path):
        before = list(mock.received)
        result = ask(ws, {'a': 'desk_pages_save', 'pages': [{'id': 'p', 'name': 'Main'}]})
        assert result['ok'], result
        result = ask(ws, {'a': 'group_master_set', 'id': 'x', 'v': 10})
        assert not result['ok'] and result['code'] == 'unsupported'
        assert not any('Group' in command for command in mock.received[len(before):])
        import json
        assert json.loads(path.read_text())['desk_pages'] == [{'id': 'p', 'name': 'Main'}]


from test_bridge import bridge_cfg


def test_merged_group_masters_locks_flash_and_fixture_test():
    from ma2panel.artnet_server import _Show
    from ma2panel.artnet_merge import merge_dmx_frames

    def fixture(fid, address, roles):
        return {'id': fid, 'universe': 1, 'address': address, 'channel_count': len(roles),
                'channels': [{'offset': i, 'role': role} for i, role in enumerate(roles, 1)]}

    plan = {'fixtures': [fixture(1, 1, ['dimmer', 'red']), fixture(2, 3, ['white', 'amber']),
                         fixture(3, 5, ['red', 'green', 'blue'])],
            'groups': [{'id': 'g', 'fixtures': [1, 2, 3]}],
            'scenes': [{'id': 's', 'identity': 'i', 'kind': 'flash', 'fade_s': 0,
                        'dmx_channels': {'1': [200, 255], '2': [180, 90], '3': [150, 100, 50]}}]}
    engine = DMXEngine(plan)
    class Merger:
        def apply(self, frames, now):
            return merge_dmx_frames(frames, {1: bytes([255] * 512)})
    show = _Show(engine, None, Merger())
    engine.scene_flash_start('s')
    engine.set_group_master('g', 50)
    assert list(show.render_merged()[1][:7]) == [128, 255, 128, 128, 128, 128, 128]
    engine.set_group_master('g', 0)
    assert list(show.render_merged()[1][:7]) == [0, 255, 0, 0, 0, 0, 0]
    engine._locked['1'] = [200, 255]
    assert list(show.render_merged()[1][:2]) == [0, 255]
    engine.start_fixture_test(2, dim=50)
    assert show.render_merged()[1][2] > 0
    engine.blackout = True
    assert list(show.render_merged()[1][:7]) == [0] * 7


def test_artnet_scene_page_set_preserves_snapshot_and_revision(tmp_path):
    from ma2panel.artnet_server import create_artnet_app
    plan = {'fixtures': [{'id': 1, 'universe': 1, 'address': 1, 'channel_count': 1, 'channels': [{'offset': 1, 'role': 'dimmer'}]}], 'groups': [], 'desk_pages': [{'id': 'p', 'name': 'Page'}],
            'scenes': [{'id': 's', 'identity': 'i', 'dmx_channels': {'1': [123]}}]}
    app = create_artnet_app(plan, dry_run=True, shows_dir=tmp_path)
    show, engine = app.state.show, app.state.engine
    old_revision = show.revision
    show.command({'a': 'scene_page_set', 'id': 's', 'page_id': 'p', 'config_revision': old_revision}, [], None)
    assert engine.scenes['s']['page_id'] == 'p'
    assert engine.scenes['s']['dmx_channels'] == {'1': [123]}
    with pytest.raises(ValueError):
        show.command({'a': 'scene_page_set', 'id': 's', 'page_id': None, 'config_revision': old_revision}, [], None)
    with pytest.raises(ValueError):
        show.command({'a': 'scene_page_set', 'id': 's', 'page_id': 'missing'}, [], None)
    show.command({'a': 'desk_pages_save', 'pages': []}, [], None)
    assert engine.scenes['s']['page_id'] is None


def test_bridge_scene_page_set_preserves_snapshot(bridge_cfg):
    import json
    from test_bridge import ask
    def edit(cfg):
        cfg['desk_pages'] = [{'id': 'p', 'name': 'Page'}]
        cfg['scenes'] = [{'id': 's', 'label': 'Scene', 'page': 1, 'exec': '1.101', 'dmx_channels': {'1': [123]}}]
    with bridge_cfg(edit=edit) as (ws, _, path):
        result = ask(ws, {'a': 'scene_page_set', 'id': 's', 'page_id': 'p'})
        assert result['ok'], result
        scene = json.loads(path.read_text())['scenes'][0]
        assert scene['page_id'] == 'p' and scene['dmx_channels'] == {'1': [123]}
        assert not ask(ws, {'a': 'scene_page_set', 'id': 's', 'page_id': 'missing'})['ok']
        assert not ask(ws, {'a': 'scene_page_set', 'id': 's', 'page_id': None, 'config_revision': 'stale'})['ok']
        assert json.loads(path.read_text())['scenes'][0]['page_id'] == 'p'
        assert ask(ws, {'a': 'desk_pages_save', 'pages': []})['ok']
        assert json.loads(path.read_text())['scenes'][0]['page_id'] is None


def test_bridge_group_master_deleted_and_show_reset(bridge_cfg):
    import json
    from test_bridge import ask
    from test_shows import SETTINGS
    settings = {**SETTINGS, 'lab_group_masters': True}
    with bridge_cfg(settings=settings) as (ws, _, path):
        assert ask(ws, {'a': 'group_save', 'label': 'Test', 'ids': []})['ok']
        group_id = json.loads(path.read_text())['groups'][-1]['id']
        assert ask(ws, {'a': 'group_master_set', 'id': group_id, 'v': 10})['ok']
        assert ask(ws, {'a': 'group_delete', 'id': group_id})['ok']
        assert ask(ws, {'a': 'group_save', 'label': 'Again', 'ids': []})['ok']
        assert json.loads(path.read_text())['groups'][-1]['id'] == group_id
        from test_bridge import until
        assert until(ws, lambda m: m.get('group_masters', {}).get(group_id) == 100)
        assert ask(ws, {'a': 'group_master_set', 'id': group_id, 'v': 10})['ok']
        assert ask(ws, {'a': 'show_new', 'name': 'Fresh', 'confirm_name': 'Fresh', 'ack_unsaved': True})['ok']
        assert ask(ws, {'a': 'group_save', 'label': 'New', 'ids': []})['ok']
        new_id = json.loads(path.read_text())['groups'][-1]['id']
        assert until(ws, lambda m: m.get('group_masters', {}).get(new_id) == 100)


def test_artnet_pages_save_export_import_cycle(tmp_path):
    from fastapi.testclient import TestClient
    from ma2panel.artnet_server import create_artnet_app
    plan = {'show_name': 'Pages', 'fixtures': [], 'groups': [],
            'desk_pages': [{'id': 'p', 'name': 'Page'}],
            'scenes': [{'id': 's', 'identity': 'i', 'page_id': 'p', 'dmx_channels': {}}]}
    app = create_artnet_app(plan, dry_run=True, shows_dir=tmp_path)
    with TestClient(app) as client:
        assert client.post('/api/artnet/shows/save', json={'name': 'Pages'}).status_code == 200
        exported = client.get('/api/artnet/shows/export').json()
        assert client.post('/api/artnet/shows/new', json={'name': 'Other'}).status_code == 200
        assert client.post('/api/artnet/shows/switch', json={'name': 'Pages'}).status_code == 200
        assert app.state.engine.scenes['s']['page_id'] == 'p'
        assert client.post('/api/artnet/shows/import-luma?save=0', json=exported).status_code == 200
        result = client.get('/api/artnet/shows/export').json()
        assert result['desk_pages'] == plan['desk_pages']
        assert result['scenes'][0]['page_id'] == 'p'
