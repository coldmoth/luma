"""browser_update routes on the Art-Net app and /api/diag/client-error on the grandMA2 bridge."""
import json
import time
from pathlib import Path
from types import SimpleNamespace

import pytest
from fastapi.testclient import TestClient

from ma2panel import api, artnet_server, bridge


@pytest.fixture
def artnet(tmp_path, monkeypatch):
    monkeypatch.delenv('MA2_UPDATE_ID', raising=False)
    settings = tmp_path / 'settings.json'
    settings.write_text('{}')
    app = artnet_server.create_artnet_app(None, dry_run=True, state_path=tmp_path / 'state.json',
                                          shows_dir=tmp_path / 'shows', settings_path=settings,
                                          auto_diag_upload=False)
    app.state.server = SimpleNamespace(should_exit=False)
    with TestClient(app, client=('127.0.0.1', 50000), base_url='http://127.0.0.1') as client:
        yield SimpleNamespace(client=client, app=app)


def test_artnet_state_defaults(artnet):
    assert artnet.app.state.updating is False
    assert artnet.app.state.exit_code == 0
    assert artnet.app.state.update_launch is None


def test_update_health(artnet):
    body = artnet.client.get('/api/update/health').json()
    assert set(body) >= {'version', 'pid', 'instance', 'operation'}
    assert body['instance'] == artnet.app.state.instance
    assert body['operation'] == ''


def test_update_status_channel_idle(artnet):
    assert artnet.client.get('/api/update/status').status_code == 200
    channel = artnet.client.get('/api/update/channel')
    assert channel.status_code == 200 and channel.json()['ok'] is True
    idle = artnet.client.get('/api/update/idle').json()
    assert idle['idle'] is True


def test_update_routes_reject_non_loopback(tmp_path, monkeypatch):
    monkeypatch.delenv('MA2_UPDATE_ID', raising=False)
    app = artnet_server.create_artnet_app(None, dry_run=True, state_path=tmp_path / 's.json',
                                          shows_dir=tmp_path / 'shows', auto_diag_upload=False)
    with TestClient(app, client=('192.168.1.5', 50000)) as client:
        for path in ('/api/update/status', '/api/update/channel', '/api/update/idle'):
            assert client.get(path).status_code == 403
        assert client.post('/api/update/quiesce', headers={'x-update': '1'}).status_code == 403


def test_quiesce_stops_server_with_exit_code_zero(artnet):
    artnet.app.state.update_launch = {'args': [], 'ports': [8080]}
    artnet.app.state.exit_code = 3
    reply = artnet.client.post('/api/update/quiesce', headers={'x-update': '1'})
    assert reply.status_code == 200
    assert artnet.app.state.server.should_exit is True
    assert artnet.app.state.exit_code == 0
    assert artnet.app.state.updating is True
    assert artnet.client.get('/api/update/idle').json()['idle'] is False


def test_quiesce_refused_without_launch_spec(artnet):
    assert artnet.client.post('/api/update/quiesce', headers={'x-update': '1'}).status_code == 409


@pytest.fixture
def ma2_site(tmp_path, monkeypatch):
    monkeypatch.setattr(bridge, 'HERE', tmp_path)
    (tmp_path / 'static').symlink_to(Path(__file__).resolve().parents[1] / 'static', target_is_directory=True)
    monkeypatch.delenv('MA2_PASSWORD', raising=False)
    cfg = json.loads(Path('tests/config.test.json').read_text())
    config = tmp_path / 'config.json'
    config.write_text(json.dumps(cfg))
    path = tmp_path / 'settings.json'
    path.write_text('{}')
    app = bridge.create_app(cfg, True, str(config), settings={}, password='', settings_path=path)
    app.state.server = SimpleNamespace(should_exit=False)
    with TestClient(app) as client:
        yield client


def test_ma2_client_error_valid_oversized_and_rate_limited(ma2_site):
    client = ma2_site
    ok = client.post('/api/diag/client-error', json={'code': 'boom', 'detail': 'x\ny'})
    assert ok.status_code == 200 and ok.json() == {'ok': True}
    errors = client.get('/api/diag').json()['errors']
    assert any('client:boom' in e['msg'] for e in errors)
    assert client.post('/api/diag/client-error', json={'code': 'again'}).status_code == 429
    api_state = client.app
    assert api_state is not None


def test_ma2_client_error_rejects_oversized_and_foreign_origin(ma2_site):
    client = ma2_site
    big = client.post('/api/diag/client-error', content=json.dumps({'detail': 'a' * 3000}),
                      headers={'content-type': 'application/json'})
    assert big.status_code == 400
    foreign = client.post('/api/diag/client-error', json={'code': 'x'}, headers={'origin': 'http://evil.example'})
    assert foreign.status_code == 403
    assert client.post('/api/diag/client-error', content='[1]').status_code == 400
