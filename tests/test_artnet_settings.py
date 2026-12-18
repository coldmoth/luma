import json
import subprocess
import sys
import pytest
from ma2panel.artnet_settings import effective_artnet_settings, save_artnet_settings, save_mode_setting, resolve_runtime_mode
from ma2panel.safety import validate_settings

def test_save_preserves_other_sections(tmp_path):
    path = tmp_path / 'settings.json'
    path.write_text(json.dumps({'ma2': {'host': '127.0.0.1'}, 'safety': {'allow_master': True}}))
    config = effective_artnet_settings({'artnet': {'host': '192.168.1.1', 'protocol': 'both', 'universe_offset': 3, 'dry_run': True, 'merge_in': {'enabled': True, 'source_filter': '10.0.0.1'}}})
    result = save_artnet_settings(path, config)
    assert result['safety']['allow_master'] and result['artnet'] == config
    assert json.loads(path.read_text()) == result
    assert resolve_runtime_mode({'mode': 'ma2'}, 'mock') == 'mock'
    assert resolve_runtime_mode({}, platform='darwin') == 'artnet'

@pytest.mark.parametrize('cfg', [{'mode': []}, {'artnet': []}, {'artnet': {'host': 'a b'}}, {'artnet': {'protocol': 'x'}}, {'artnet': {'universe_offset': True}}, {'artnet': {'dry_run': 1}}, {'artnet': {'merge_in': {'timeout_s': float('nan')}}}, {'artnet': {'merge_in': {'source_filter': 'x'}}}])
def test_invalid(cfg):
    with pytest.raises(ValueError): validate_settings(cfg)

def test_cli(tmp_path):
    path = tmp_path / 'settings.json'
    def run(*args):
        return subprocess.check_output([sys.executable, '-m', 'ma2panel.artnet_settings', '--settings', str(path), *args], text=True).strip()
    assert run('--get-port') == '8080'
    run('--set-mode', 'mock', '--ensure-lan-bind')
    assert run('--get-mode') == 'mock'
    assert json.loads(path.read_text())['bind'] == '0.0.0.0'
    save_mode_setting(path, 'ma2', bind='127.0.0.1')
    assert json.loads(path.read_text())['bind'] == '0.0.0.0'

def test_server_cli_overrides_settings(tmp_path, monkeypatch):
    import uvicorn
    from ma2panel.artnet_server import run_artnet_server
    path = tmp_path / 'settings.json'
    path.write_text(json.dumps({'port': 8888, 'bind': '127.0.0.1', 'artnet': {'host': '192.168.1.9', 'dry_run': True, 'merge_in': {'mode': 'ltp_luma'}}}))
    captured = {}
    class Server:
        def __init__(self, config):
            captured['config'] = config
            self.started = False
            self.should_exit = False
        async def serve(self): pass
    monkeypatch.setattr(uvicorn, 'Server', Server)
    with pytest.raises(SystemExit) as exc:
        run_artnet_server(['--port', '9999', '--artnet-host', '10.0.0.8', '--live'], settings_path=path)
    assert exc.value.code == 0
    config = captured['config']
    assert config.port == 9999 and config.host == '127.0.0.1'
    assert config.app.state.transport.target_host == '10.0.0.8'
    assert config.app.state.transport.dry_run is False
    assert config.app.state.merger.mode == 'ltp_luma'

def test_config_persisted(tmp_path):
    from fastapi.testclient import TestClient
    from ma2panel.artnet_server import create_artnet_app
    path = tmp_path / 'settings.json'
    path.write_text(json.dumps({'safety': {'allow_master': True}}))
    app = create_artnet_app(dry_run=True, settings_path=path)
    with TestClient(app) as client:
        response = client.post('/api/artnet/config', json={'host': '127.0.0.1', 'protocol': 'both', 'universe_offset': 4, 'merge_in': {'mode': 'ltp_luma', 'timeout_s': 5}})
        assert response.status_code == 200, response.text
    saved = json.loads(path.read_text())
    assert saved['safety']['allow_master'] and saved['artnet']['protocol'] == 'both'
    assert saved['artnet']['universe_offset'] == 4 and saved['artnet']['merge_in']['timeout_s'] == 5


def test_config_negative_offset_and_rollback(monkeypatch, tmp_path):
    from fastapi.testclient import TestClient
    import ma2panel.artnet_server as srv
    path = tmp_path / 'settings.json'
    path.write_text(json.dumps({}))
    app = srv.create_artnet_app(dry_run=True, settings_path=path)
    with TestClient(app) as client:
        invalid = client.post('/api/artnet/config', json={'universe_offset': -2})
        assert invalid.status_code == 400
        assert app.state.transport.universe_offset == 0
        ok = client.post('/api/artnet/config', json={'universe_offset': 2})
        assert ok.status_code == 200, ok.text
        assert app.state.transport.universe_offset == 2
        assert json.loads(path.read_text())['artnet']['universe_offset'] == 2

        # Partial failure in merge_in must roll back transport changes
        bad_merge = client.post('/api/artnet/config', json={'protocol': 'sacn', 'merge_in': {'mode': 'invalid'}})
        assert bad_merge.status_code == 400
        assert app.state.transport.protocol == 'artnet'

        # Disk save OSError must roll back both transport and merger
        def boom(*_a, **_k):
            raise OSError('disk full')
        monkeypatch.setattr(srv, 'save_artnet_settings', boom)
        disk_fail = client.post('/api/artnet/config', json={'protocol': 'both', 'universe_offset': 3})
        assert disk_fail.status_code == 500
        assert app.state.transport.protocol == 'artnet' and app.state.transport.universe_offset == 2
