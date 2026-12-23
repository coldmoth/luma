import json
from pathlib import Path

import pytest
from fastapi.testclient import TestClient

from ma2panel.artnet_server import create_artnet_app
from ma2panel.color_palette import normalize_custom_colors
from test_bridge import ask, bridge_cfg, readiness, until


def test_normalize_custom_colors():
    assert normalize_custom_colors([' #AABBCC ', '#aabbcc', 'bad', 1]) == ['#aabbcc']
    assert normalize_custom_colors(None) == []
    assert len(normalize_custom_colors([f'#{i:06x}' for i in range(30)])) == 24


@pytest.mark.parametrize('value', [None, 'bad', ['bad'], [None], ['#abcdef', 'oops']])
def test_strict_custom_colors(value):
    with pytest.raises(ValueError):
        normalize_custom_colors(value, strict=True)


def receive_artnet_frame(ws, key, value):
    for _ in range(50):
        frame = ws.receive_json()
        if frame.get(key) == value:
            return frame
    pytest.fail(f'missing Art-Net frame with {key}={value!r}')


def test_artnet_ws_custom_colors_save(tmp_path, monkeypatch):
    plan = {'show_name': 'Palette', 'fixtures': [], 'groups': [], 'scenes': []}
    state_path = tmp_path / 'state.json'
    app = create_artnet_app(plan, dry_run=True, state_path=state_path)
    colors = ['#aabbcc', '#001122']

    with TestClient(app) as client, client.websocket_connect('/ws') as ws, client.websocket_connect('/ws') as peer:
        initial = [peer.receive_json() for _ in range(6)]
        assert initial[1]['config']['custom_colors'] == []

        def save(request_id, raw_colors):
            ws.send_json({'a': 'custom_colors_save', 'request_id': request_id, 'colors': raw_colors})
            return receive_artnet_frame(ws, 'request_id', request_id)

        result = save('save', [' #AABBCC ', '#aabbcc', '#001122'])
        assert result['ok'] is True, result
        assert result['custom_colors'] == colors
        broadcast = [peer.receive_json() for _ in range(3)]
        assert [frame['config']['custom_colors'] for frame in broadcast if 'config' in frame] == [colors]
        saved = state_path.read_bytes()
        assert json.loads(saved)['artnet_plan']['custom_colors'] == colors

        invalid = save('invalid', ['#ffffff', 'bad'])
        assert invalid['ok'] is False, invalid
        assert app.state.engine.plan['custom_colors'] == colors
        assert state_path.read_bytes() == saved

        replace = Path.replace

        def fail_state_replace(path, target):
            if target == state_path:
                raise OSError('simulated state write failure')
            return replace(path, target)

        with monkeypatch.context() as patch:
            patch.setattr(Path, 'replace', fail_state_replace)
            failed = save('write-failed', ['#ffffff'])

        assert failed['ok'] is False, failed
        assert 'simulated state write failure' in failed['err']
        assert app.state.engine.plan['custom_colors'] == colors
        assert state_path.read_bytes() == saved

    restarted = create_artnet_app(plan, dry_run=True, state_path=state_path)
    assert restarted.state.engine.plan['custom_colors'] == colors


def test_artnet_show_export_import_custom_colors(tmp_path):
    plan = {'show_name': 'Palette', 'fixtures': [], 'groups': [], 'scenes': []}
    colors = ['#012345', '#abcdef']
    source = create_artnet_app({**plan, 'custom_colors': colors}, dry_run=True, shows_dir=tmp_path)
    with TestClient(source) as client:
        response = client.get('/api/artnet/shows/export')
        assert response.status_code == 200, response.text
        exported = response.json()
        assert exported['custom_colors'] == colors

    target = create_artnet_app(plan, dry_run=True, shows_dir=tmp_path)
    assert target.state.engine.plan['custom_colors'] == []
    with TestClient(target) as client:
        response = client.post('/api/artnet/shows/import-luma?save=0', json=exported)
        assert response.status_code == 200, response.text
        with client.websocket_connect('/ws') as ws:
            ws.receive_json()
            assert ws.receive_json()['config']['custom_colors'] == colors


def test_ma2_ws_custom_colors_save(bridge_cfg):
    with bridge_cfg(edit=lambda cfg: cfg.update(custom_colors=[' #123ABC ']), wait_for_login=False) as (ws, _, path):
        status = readiness(ws, lambda frame: frame['show']['state'] == 'matched')
        assert status['actions']['plan']['custom_colors_save'] is None
        if not hasattr(ws, 'last_config'):
            until(ws, lambda frame: 'config' in frame)
        assert ws.last_config['custom_colors'] == ['#123abc']

        colors = ['#aabbcc', '#001122']
        result = ask(ws, {'a': 'custom_colors_save', 'colors': [' #AABBCC ', '#aabbcc', '#001122']})
        assert result['ok'] is True, result
        assert result['custom_colors'] == colors
        assert ws.last_config['custom_colors'] == colors
        assert json.loads(path.read_text(encoding='utf-8'))['custom_colors'] == colors
