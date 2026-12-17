import json
import os
from pathlib import Path
import subprocess
import sys

import pytest

ROOT = Path(__file__).resolve().parents[1]


@pytest.mark.parametrize('mode,extra', [
    ('artnet', []), ('mock', []),
    ('artnet', ['--state=custom', '--shows-dir', 'shows']),
    ('ma2', ['--config=custom']),
])
def test_entry_routes_paths(tmp_path, mode, extra):
    data = tmp_path / 'nested' / 'data'
    code = '''
import json, runpy, sys, types
import ma2panel.artnet_server, ma2panel.bridge
ma2panel.artnet_server.run_artnet_server = lambda args, **kw: print(json.dumps([args, str(kw['settings_path'])]))
ma2panel.bridge.main = lambda: print(json.dumps(sys.argv[1:]))
sys.argv = ['bridge.py', '--mode', sys.argv[1], *sys.argv[2:]]
runpy.run_path('bridge.py', run_name='__main__')
'''
    env = {**os.environ, 'LUMA_DATA_DIR': str(data)}
    result = subprocess.run([sys.executable, '-c', code, mode, *extra], cwd=ROOT, env=env,
                            capture_output=True, text=True, check=True)
    result_args = json.loads(result.stdout)
    if mode == 'artnet':
        args, settings = result_args
        assert settings == str(data / 'settings.json')
        assert ('--state' in args) == (not extra)
        assert ('--shows-dir' in args and str(data / 'artnet-shows') in args) == (not extra)
    else:
        assert str(data / 'settings.json') in result_args
        assert ('--config' in result_args) == (not extra)
        assert (data / 'config.json').exists() == (not extra)


def test_settings_cli_defaults(tmp_path, monkeypatch, capsys):
    from ma2panel import artnet_settings
    monkeypatch.setenv('LUMA_DATA_DIR', str(tmp_path / 'data'))
    artnet_settings.main(['--set-mode', 'mock'])
    artnet_settings.main(['--get-mode'])
    assert capsys.readouterr().out.strip() == 'mock'
    assert json.loads((tmp_path / 'data/settings.json').read_text())['mode'] == 'mock'
    monkeypatch.setenv('LUMA_DATA_DIR', '')
    monkeypatch.chdir(tmp_path)
    artnet_settings.main(['--set-mode', 'ma2'])
    assert json.loads((tmp_path / 'settings.json').read_text())['mode'] == 'ma2'


def test_backend_first_run_and_legacy_default(tmp_path):
    code = '''
import json, sys
from ma2panel import bridge
bridge.stop_running = lambda settings, cfg: print(json.dumps([str(bridge.DATA_DIR), bool(cfg)]))
sys.argv = ['bridge', '--stop']
bridge.main()
'''
    data = tmp_path / 'data'
    env = {**os.environ, 'LUMA_DATA_DIR': str(data)}
    result = subprocess.run([sys.executable, '-c', code], cwd=ROOT, env=env,
                            capture_output=True, text=True, check=True)
    assert json.loads(result.stdout) == [str(data), True]
    assert (data / 'config.json').exists()
    assert (data / 'bridge.log').exists()
    env['LUMA_DATA_DIR'] = ''
    result = subprocess.run([sys.executable, '-c', 'from ma2panel.bridge import HERE, DATA_DIR; assert HERE == DATA_DIR'],
                            cwd=ROOT, env=env, capture_output=True, text=True, check=True)
