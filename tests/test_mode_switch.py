import json
from types import SimpleNamespace
import pytest
from fastapi.testclient import TestClient
from ma2panel.artnet_server import create_artnet_app
from ma2panel import bridge, launcher

@pytest.fixture(params=['artnet', 'mock'])
def app(request, tmp_path):
    path = tmp_path / 'settings.json'
    if request.param == 'artnet':
        app = create_artnet_app(dry_run=True, settings_path=path, bind_host='127.0.0.1')
    else:
        app = bridge.create_app({'fixtures': [], 'groups': [], 'scenes': []}, True, str(tmp_path / 'config.json'), {'poll_seconds': 0, 'dmx_seconds': 0, 'simple_port': None}, settings_path=path)
    return app

def test_mode_and_restart(app):
    with TestClient(app, base_url='http://127.0.0.1', client=('127.0.0.1', 1234)) as c:
        assert c.get('/api/mode').json()['mode'] in ('artnet', 'mock')
        assert c.post('/api/mode', json={'mode': 'ma2'}).status_code == 403
        result = c.post('/api/mode', json={'mode': 'ma2'}, headers={'X-Stop': '1'})
        assert result.status_code == 200 and result.json()['restart_needed']
        assert c.get('/api/mode').json()['configured_mode'] == 'ma2'
        assert c.post('/api/restart', headers={'X-Stop': '1'}).status_code == 503
        app.state.server = SimpleNamespace(should_exit=False)
        status = c.get('/api/restart/status').json()
        assert status['driver'] in ('artnet', 'ma2') and status['instance'] == app.state.instance
        result = c.post('/api/mode', json={'mode': 'artnet'}, headers={'X-Stop': '1'})
        assert result.status_code == 200, result.text
        assert app.state.exit_code == 3 and app.state.server.should_exit

def test_hall_and_remote(tmp_path):
    app = create_artnet_app(dry_run=True, settings_path=tmp_path / 'settings.json', hall_trial=True)
    with TestClient(app, base_url='http://127.0.0.1', client=('127.0.0.1', 1)) as c:
        assert 'mock' not in c.get('/api/mode').json()['available_modes']
        assert c.post('/api/mode', json={'mode': 'mock'}, headers={'X-Stop': '1'}).status_code == 403
    with TestClient(app, client=('192.168.1.1', 1)) as c:
        assert c.post('/api/restart', headers={'X-Stop': '1'}).status_code == 403

@pytest.mark.parametrize('mode', ['artnet', 'mock'])
def test_launcher_skips(tmp_path, mode):
    path = tmp_path / 'settings.json'
    path.write_text(json.dumps({'mode': mode}))
    assert launcher.launch_if_needed(path, platform='win32') == 'non_ma2_mode'
