"""Persistent runtime mode and standalone output settings."""
import argparse
import asyncio
import copy
import os
import sys
from pathlib import Path
from .safety import RUNTIME_MODES, _settings_lock, read_settings_pair, save_settings_pair, validate_settings

DEFAULT_ARTNET_SETTINGS = {'host': '127.0.0.1', 'protocol': 'artnet', 'universe_offset': 0, 'dry_run': False,
    'merge_in': {'enabled': False, 'mode': 'htp', 'listen_port': 6454, 'timeout_s': 3.0, 'source_filter': ''}}


def default_runtime_mode(platform=None):
    return 'artnet' if (sys.platform if platform is None else platform) == 'darwin' else 'ma2'


def resolve_runtime_mode(settings, cli_mode=None, *, platform=None):
    return cli_mode if cli_mode is not None else settings.get('mode', default_runtime_mode(platform))


def effective_artnet_settings(settings):
    result = copy.deepcopy(DEFAULT_ARTNET_SETTINGS)
    cfg = settings.get('artnet', {})
    result.update({k: v for k, v in cfg.items() if k != 'merge_in'})
    result['merge_in'].update(cfg.get('merge_in', {}))
    return result


def _save(path, changes):
    path = Path(path)
    with _settings_lock:
        settings, _, _ = read_settings_pair(path)
        changes(settings)
        validate_settings(settings)
        save_settings_pair(path, settings, None)
        return settings


def save_artnet_settings(settings_path, artnet_cfg):
    return _save(settings_path, lambda s: s.update(artnet=artnet_cfg))


def save_mode_setting(settings_path, mode, *, bind=None):
    def change(settings):
        settings['mode'] = mode
        if bind is not None:
            settings.setdefault('bind', bind)
    return _save(settings_path, change)


async def open_browser_when_ready(server, port, path='/', opener=None):
    import webbrowser
    while not server.started:
        if server.should_exit:
            return
        await asyncio.sleep(.1)
    try:
        await asyncio.to_thread(opener or webbrowser.open, f'http://127.0.0.1:{port}{path}')
    except Exception:
        pass


def register_mode_api(app, settings_path, current_mode, hall_trial=False, gate=None):
    from fastapi import Request
    from fastapi.responses import JSONResponse
    from urllib.parse import urlsplit

    def loopback(request):
        return bool(request.client and request.client.host in ("127.0.0.1", "::1"))

    def configured():
        if settings_path is None:
            return current_mode
        stored, _, _ = read_settings_pair(Path(settings_path))
        return resolve_runtime_mode(stored)

    @app.get('/api/mode')
    async def get_mode():
        return {'ok': True, 'mode': current_mode, 'configured_mode': configured(),
                'driver': 'artnet' if current_mode == 'artnet' else 'ma2', 'mock': current_mode == 'mock',
                'available_modes': [m for m in RUNTIME_MODES if not (hall_trial and m == 'mock')],
                'can_restart': getattr(app.state, 'server', None) is not None, 'instance': app.state.instance}

    @app.post('/api/mode')
    async def set_mode(request: Request):
        if not loopback(request) or request.headers.get('x-stop') != '1':
            return JSONResponse({'ok': False}, status_code=403)
        try:
            body = await request.json()
        except ValueError:
            return JSONResponse({'ok': False, 'err': 'Invalid JSON'}, status_code=400)
        if not isinstance(body, dict) or body.get('mode') not in RUNTIME_MODES or type(body.get('restart', True)) is not bool:
            return JSONResponse({'ok': False, 'err': 'Invalid mode or restart'}, status_code=400)
        target = body['mode']
        if hall_trial and target == 'mock':
            return JSONResponse({'ok': False}, status_code=403)
        if settings_path is None:
            return JSONResponse({'ok': False, 'err': 'Settings path unavailable'}, status_code=503)
        server = getattr(app.state, 'server', None)
        restart = body.get('restart', True)
        if restart and server is not None and gate is not None and not await gate(restart=True):
            return JSONResponse({'ok': False, 'err': 'Restart busy'}, status_code=409)
        try:
            save_mode_setting(Path(settings_path), target)
        except (OSError, ValueError, SystemExit) as exc:
            return JSONResponse({'ok': False, 'err': str(exc)}, status_code=500)
        result = {'ok': True, 'mode': target, 'restarting': False, 'instance': app.state.instance}
        if restart and server is not None:
            app.state.exit_code = 3
            server.should_exit = True
            result['restarting'] = True
        elif restart:
            result['restart_needed'] = True
        return result

    return loopback


def register_artnet_restart(app, loopback):
    from fastapi import Request
    from fastapi.responses import JSONResponse
    from urllib.parse import urlsplit

    @app.post('/api/restart')
    async def restart(request: Request):
        if not loopback(request) or request.headers.get('x-stop') != '1':
            return JSONResponse({'ok': False}, status_code=403)
        server = getattr(app.state, 'server', None)
        if server is None:
            return JSONResponse({'ok': False, 'err': 'Restart unavailable'}, status_code=503)
        app.state.exit_code = 3
        server.should_exit = True
        return {'ok': True, 'instance': app.state.instance}

    @app.get('/api/restart/status')
    async def restart_status(request: Request):
        if not loopback(request) or request.url.hostname not in ('127.0.0.1', '::1', 'localhost'):
            return JSONResponse({'ok': False}, status_code=403)
        origin = request.headers.get('origin', '')
        parsed = urlsplit(origin)
        headers = {'Cache-Control': 'no-store', 'Vary': 'Origin'}
        if parsed.scheme == 'http' and parsed.hostname in ('127.0.0.1', '::1', 'localhost'):
            headers['Access-Control-Allow-Origin'] = origin
        return JSONResponse({'ok': True, 'instance': app.state.instance, 'mode': 'artnet', 'driver': 'artnet'}, headers=headers)


def main(argv=None):
    parser = argparse.ArgumentParser()
    data_env = os.environ.get('LUMA_DATA_DIR')
    data_dir = Path(data_env).expanduser().resolve() if data_env else None
    if data_dir:
        data_dir.mkdir(parents=True, exist_ok=True)
    parser.add_argument('--settings', type=Path, default=data_dir / 'settings.json' if data_dir else Path('settings.json'))
    group = parser.add_mutually_exclusive_group(required=True)
    group.add_argument('--get-mode', action='store_true')
    group.add_argument('--get-port', action='store_true')
    group.add_argument('--set-mode', choices=RUNTIME_MODES)
    parser.add_argument('--ensure-lan-bind', action='store_true')
    args = parser.parse_args(argv)
    if args.set_mode:
        save_mode_setting(args.settings, args.set_mode, bind='0.0.0.0' if args.ensure_lan_bind else None)
    else:
        settings, _, _ = read_settings_pair(args.settings)
        print(resolve_runtime_mode(settings) if args.get_mode else settings.get('port', 8080))


if __name__ == '__main__':
    main()
