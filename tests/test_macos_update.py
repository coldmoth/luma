"""Unit tests for macOS LUMA.app detection, DMG selection, atomic swap, and rollback."""
import hashlib
import importlib.util
import json
import os
from pathlib import Path
import signal
import shutil
import subprocess
import sys
from types import SimpleNamespace

import pytest

from ma2panel import browser_update as bu
from ma2panel import macos_update as mu
from ma2panel import update


def test_bridge_detection_filters_processes_and_self(tmp_path, monkeypatch):
    (tmp_path / 'bridge.pid').write_text('104')
    rows = '\n'.join([
        '101 /usr/bin/python3 /Applications/LUMA.app/Contents/Resources/program/bridge.py --settings x',
        '102 /usr/bin/python3 /private/var/folders/x/AppTranslocation/abc/d/LUMA.app/Contents/Resources/program/bridge.py',
        '103 /usr/bin/python3 /work/bridge.py',
        '104 /usr/bin/python3 /old/bridge.py --settings x',
        '105 /usr/bin/python3 /Applications/LUMA.app/Contents/Resources/program/bridge.py.other',
        f'{os.getpid()} /usr/bin/python3 /Applications/LUMA.app/Contents/Resources/program/bridge.py',
    ])
    monkeypatch.setattr(mu.subprocess, 'run', lambda *a, **k: SimpleNamespace(stdout=rows))
    assert mu._bridge_pids(tmp_path) == {101, 102, 104}
    (tmp_path / 'bridge.pid').write_text('103')
    assert mu._bridge_pids(tmp_path) == {101, 102, 103}
    (tmp_path / 'bridge.pid').write_text('105')
    assert mu._bridge_pids(tmp_path) == {101, 102}


def test_bridge_termination_rechecks_and_kills_only_remaining(monkeypatch, tmp_path):
    calls = []
    snapshots = iter([{101, 102}, {101, 102}, {102}, {102}, {102}])
    monkeypatch.setattr(mu, '_bridge_pids', lambda root: next(snapshots))
    monkeypatch.setattr(mu.os, 'kill', lambda pid, sig: calls.append((pid, sig)))
    clock = iter([0, 0, 0, 3])
    monkeypatch.setattr(mu.time, 'monotonic', lambda: next(clock))
    mu._terminate_bridges(tmp_path, 0)
    assert calls == [(101, signal.SIGTERM), (102, signal.SIGTERM), (102, signal.SIGKILL)]


def test_bridge_detection_handles_invalid_pid_file_and_ps_failure(tmp_path, monkeypatch):
    (tmp_path / 'bridge.pid').write_text('not a pid')
    monkeypatch.setattr(mu.subprocess, 'run', lambda *a, **k: SimpleNamespace(stdout='42 python /work/bridge.py'))
    assert mu._bridge_pids(tmp_path) == set()
    def fail(*args, **kwargs):
        raise OSError('ps unavailable')
    monkeypatch.setattr(mu.subprocess, 'run', fail)
    assert mu._bridge_pids(tmp_path) == set()


def make_macos_bundle(tmp_path: Path, version: str = '3.7.0') -> tuple[Path, Path, Path]:
    apps = tmp_path / 'Applications'
    apps.mkdir(parents=True, exist_ok=True)
    app = apps / 'LUMA.app'
    program = app / 'Contents' / 'Resources' / 'program'
    program.mkdir(parents=True, exist_ok=True)
    (program / 'VERSION').write_text(version, encoding='utf-8')
    (program / 'bridge.py').write_text(f'# version {version}\n', encoding='utf-8')
    data_dir = tmp_path / 'AppSupport' / 'LUMA'
    data_dir.mkdir(parents=True, exist_ok=True)
    return app, program, data_dir


def make_release(tag: str, arch: str = 'arm64', *, include_dmg: bool = True, include_zip: bool = True, prerelease: bool = False):
    prefix = f'https://github.com/{bu.REPO}/releases/download/{tag}/'
    assets = []
    if include_zip:
        assets.extend([
            {'name': 'ma2-panel-update.zip', 'browser_download_url': prefix + 'ma2-panel-update.zip'},
            {'name': 'ma2-panel-update.zip.sha256', 'browser_download_url': prefix + 'ma2-panel-update.zip.sha256'},
        ])
    if include_dmg:
        assets.extend([
            {'name': f'LUMA-macos-{arch}.dmg', 'browser_download_url': prefix + f'LUMA-macos-{arch}.dmg'},
            {'name': f'LUMA-macos-{arch}.dmg.sha256', 'browser_download_url': prefix + f'LUMA-macos-{arch}.dmg.sha256'},
        ])
    proof = 'quality.json' if prerelease else 'stable-quality.json'
    assets.append({'name': proof, 'browser_download_url': prefix + proof})
    return {
        'tag_name': tag,
        'name': f'LUMA {tag}',
        'draft': False,
        'prerelease': prerelease,
        'published_at': '2026-04-01T12:00:00Z',
        'body': f'Release {tag}',
        'assets': assets,
    }


def test_macos_arch_detection(monkeypatch):
    monkeypatch.setattr(mu.platform, 'machine', lambda: 'arm64')
    assert mu.macos_arch() == 'arm64'

    monkeypatch.setattr(mu.platform, 'machine', lambda: 'x86_64')
    monkeypatch.setattr(mu.subprocess, 'run', lambda *a, **k: SimpleNamespace(returncode=0, stdout='1\n'))
    assert mu.macos_arch() == 'arm64'

    monkeypatch.setattr(mu.subprocess, 'run', lambda *a, **k: SimpleNamespace(returncode=0, stdout='0\n'))
    assert mu.macos_arch() == 'x86_64'

    def boom(*a, **k):
        raise subprocess.TimeoutExpired(cmd='sysctl', timeout=3)
    monkeypatch.setattr(mu.subprocess, 'run', boom)
    assert mu.macos_arch() == 'x86_64'


def test_find_app_bundle_and_translocation(tmp_path):
    app, program, _ = make_macos_bundle(tmp_path)
    assert mu.find_app_bundle(program) == app.resolve()
    sub = program / 'ma2panel'
    sub.mkdir()
    assert mu.find_app_bundle(sub) == app.resolve()

    # Non-bundle checkout
    checkout = tmp_path / 'repo' / 'luma'
    checkout.mkdir(parents=True)
    assert mu.find_app_bundle(checkout) is None

    # Case-sensitive .app suffix
    upper = tmp_path / 'LUMA.APP' / 'Contents' / 'Resources' / 'program'
    upper.mkdir(parents=True)
    assert mu.find_app_bundle(upper) is None

    # Translocated path detection
    trans = tmp_path / 'AppTranslocation' / 'ABC' / 'd' / 'LUMA.app'
    trans.mkdir(parents=True)
    assert mu.is_translocated(trans) is True
    assert mu.is_translocated(app) is False


def test_compatible_macos_app_and_state_root(tmp_path, monkeypatch):
    app, program, data_dir = make_macos_bundle(tmp_path)
    monkeypatch.setattr(mu.sys, 'platform', 'darwin')
    monkeypatch.setattr(bu.sys, 'platform', 'darwin')
    monkeypatch.setattr(mu, 'macos_arch', lambda: 'arm64')

    assert mu.compatible_macos_app(program) is True
    assert bu.supported_platform() is True
    assert bu.compatible_installation(program) is True

    # Non-bundle checkout on macOS is NOT compatible
    checkout = tmp_path / 'checkout'
    checkout.mkdir()
    assert mu.compatible_macos_app(checkout) is False
    assert bu.compatible_installation(checkout) is False

    # Translocated bundle is NOT compatible
    trans_prog = tmp_path / 'AppTranslocation' / 'XYZ' / 'LUMA.app' / 'Contents' / 'Resources' / 'program'
    trans_prog.mkdir(parents=True)
    assert mu.compatible_macos_app(trans_prog) is False

    # Unwritable parent dir is NOT compatible
    real_access = mu.os.access
    monkeypatch.setattr(mu.os, 'access', lambda p, mode: False if Path(p) == app.parent.resolve() else real_access(p, mode))
    assert mu.compatible_macos_app(program) is False
    monkeypatch.setattr(mu.os, 'access', real_access)

    # state_root uses LUMA_DATA_DIR when set, else ~/Library/Application Support/LUMA
    monkeypatch.setenv('LUMA_DATA_DIR', str(data_dir))
    assert mu.state_root(program) == data_dir.resolve()
    monkeypatch.delenv('LUMA_DATA_DIR', raising=False)
    assert mu.state_root(program) == Path.home() / 'Library' / 'Application Support' / 'LUMA'
    assert mu.state_root(checkout) == checkout


def test_macos_release_selection_and_quality_bypass_for_windows_zip_list(monkeypatch):
    monkeypatch.setattr(mu.sys, 'platform', 'darwin')
    monkeypatch.setattr(bu.sys, 'platform', 'darwin')
    monkeypatch.setattr(mu, 'macos_arch', lambda: 'arm64')

    rel_v2 = make_release('v3.8.0', arch='arm64', include_dmg=True)
    rel_v1_win_only = make_release('v3.7.5', arch='arm64', include_dmg=False)
    quality_report = {
        'source_sha': 'a' * 40,
        'runtime': {'python': '3.12', 'lock_sha256': 'b' * 64},
        'assets': {'ma2-panel-update.zip': 'c' * 64},  # Windows-only assets list in quality.json
    }

    def fetch(url):
        if url == bu.API:
            return rel_v2
        if '/releases?' in url:
            return [rel_v2, rel_v1_win_only] if 'page=1' in url else []
        if '/releases/tags/v3.8.0' in url:
            return rel_v2
        if '/commits/' in url:
            return {'sha': 'a' * 40}
        return quality_report

    monkeypatch.setattr(bu, 'fetch_json', fetch)
    monkeypatch.setattr(bu.release_quality, 'authenticate', lambda report, *a: report)

    info = bu.latest(include_test=False, current='3.7.0', runtime={'python': '9.99'}, macos=True)
    assert info['version'] == 'v3.8.0'
    assert info['platform'] == 'darwin'
    assert info['url'].endswith('/LUMA-macos-arm64.dmg')
    assert info['checksum_url'].endswith('/LUMA-macos-arm64.dmg.sha256')

    # list_releases(macos=True) filters out releases without macOS DMG
    items = bu.list_releases(current='3.7.0', macos=True)
    assert [i['version'] for i in items] == ['v3.8.0']

    # select_version(macos=True) skips Windows runtime mismatch check
    selected = bu.select_version('v3.8.0', runtime={'python': '9.99'}, macos=True)
    assert selected['asset'] == 'LUMA-macos-arm64.dmg'

    # Missing DMG when macos=True raises UpdateError
    with pytest.raises(update.UpdateError):
        bu.release_info(rel_v1_win_only, macos=True)


def test_prepare_macos_downloads_into_state_root_and_verifies_sha256(tmp_path, monkeypatch):
    app, program, data_dir = make_macos_bundle(tmp_path, version='3.7.0')
    monkeypatch.setattr(mu.sys, 'platform', 'darwin')
    monkeypatch.setattr(bu.sys, 'platform', 'darwin')
    monkeypatch.setattr(mu, 'macos_arch', lambda: 'arm64')
    monkeypatch.setenv('LUMA_DATA_DIR', str(data_dir))
    monkeypatch.setattr(bu.release_quality, 'authenticate', lambda report, *a: report)

    dmg_bytes = b'fake-dmg-binary-payload'
    dmg_sha = hashlib.sha256(dmg_bytes).hexdigest()

    def fake_download(url, path, limit):
        if url.endswith('.dmg'):
            Path(path).write_bytes(dmg_bytes)
        else:
            Path(path).write_text(f'{dmg_sha}  LUMA-macos-arm64.dmg\n', encoding='ascii')

    monkeypatch.setattr(bu, 'download', fake_download)
    info = {
        'version': 'v3.8.0',
        'url': 'https://github.com/coldmoth/luma/releases/download/v3.8.0/LUMA-macos-arm64.dmg',
        'checksum_url': 'https://github.com/coldmoth/luma/releases/download/v3.8.0/LUMA-macos-arm64.dmg.sha256',
        'platform': 'darwin',
        'asset': 'LUMA-macos-arm64.dmg',
        'quality': {'source_sha': 'a' * 40, 'assets': {'ma2-panel-update.zip': 'f' * 64, 'LUMA-macos-arm64.dmg': dmg_sha}},
    }

    dmg_path, manifest = bu.prepare(program, '1' * 32, info)
    assert dmg_path.parent.parent == data_dir.resolve() / '.updates'
    assert not (program / '.updates').exists()
    assert manifest['platform'] == 'darwin'
    assert manifest['dmg_sha256'] == dmg_sha
    assert manifest['app_bundle'] == str(app.resolve())

    # Bad SHA256 must fail before any swap
    monkeypatch.setattr(bu, 'download', lambda url, path, limit: Path(path).write_bytes(dmg_bytes if url.endswith('.dmg') else b'0' * 64))
    with pytest.raises(update.UpdateError, match='SHA256'):
        bu.prepare(program, '2' * 32, info)

    # quality.json without the DMG hash must be rejected
    monkeypatch.setattr(bu, 'download', fake_download)
    bad = {**info, 'quality': {'source_sha': 'a' * 40, 'assets': {'ma2-panel-update.zip': 'f' * 64}}}
    with pytest.raises(update.UpdateError, match='качества'):
        bu.prepare(program, '3' * 32, bad)


def test_apply_macos_atomic_swap_and_cleanup(tmp_path, monkeypatch):
    app, program, data_dir = make_macos_bundle(tmp_path, version='3.7.0')
    monkeypatch.setattr(mu.sys, 'platform', 'darwin')
    monkeypatch.setattr(bu.sys, 'platform', 'darwin')
    monkeypatch.setenv('LUMA_DATA_DIR', str(data_dir))

    dmg_path = data_dir / '.updates' / 'update.dmg'
    dmg_path.parent.mkdir(parents=True, exist_ok=True)
    dmg_path.write_bytes(b'dmg-v3.8.0')
    dmg_sha = hashlib.sha256(b'dmg-v3.8.0').hexdigest()

    events = []

    monkeypatch.setattr(mu, 'terminate_app', lambda bundle_id, parent_pid=None, timeout=5.0, data_root=None: events.append(('terminate', bundle_id)))

    def fake_mount(src, mount_dir):
        events.append(('mount', mount_dir))
        mounted_app = Path(mount_dir) / 'LUMA.app' / 'Contents' / 'Resources' / 'program'
        mounted_app.mkdir(parents=True, exist_ok=True)
        (mounted_app / 'VERSION').write_text('3.8.0', encoding='utf-8')
        (mounted_app / 'bridge.py').write_text('# version 3.8.0\n', encoding='utf-8')

    monkeypatch.setattr(mu, 'mount_dmg', fake_mount)
    monkeypatch.setattr(mu, 'detach_dmg', lambda mount_dir: events.append(('detach', mount_dir)))
    monkeypatch.setattr(mu, 'copy_app', lambda src, dst: (events.append(('ditto', dst.parent)), shutil.copytree(src, dst)))
    monkeypatch.setattr(mu, 'verify_codesign', lambda app_path: events.append(('codesign', app_path.name)))
    monkeypatch.setattr(mu, 'clear_quarantine', lambda app_path: events.append(('xattr', app_path.name)))
    monkeypatch.setattr(mu, 'launch_app', lambda app_path, update_id=None: (events.append(('launch', update.version(program))), True)[1])

    def fake_health(spec, version):
        events.append(('health', version, spec.get('passed_update_id')))
        assert version == '3.8.0'
        assert spec.get('passed_update_id') is True

    monkeypatch.setattr(bu, 'health', fake_health)

    spec = {
        'platform': 'darwin',
        'root': str(program),
        'state_root': str(data_dir),
        'app_bundle': str(app),
        'id': 'a' * 32,
        'archive': str(dmg_path),
        'dmg_sha256': dmg_sha,
        'version': 'v3.8.0',
        'old_version': '3.7.0',
        'ports': [8080],
        'args': [],
    }
    bu.apply(spec)

    assert update.version(program) == '3.8.0'
    assert bu.status(program)['phase'] == 'completed'
    assert bu.status(program)['version'] == '3.8.0'
    # Staging dir on same filesystem must be cleaned up
    assert not (app.parent / f'.luma-update-{"a" * 32}').exists()
    assert ('codesign', 'LUMA.app') in events
    assert ('xattr', 'LUMA.app') in events
    assert ('launch', '3.8.0') in events


def test_apply_macos_rolls_back_on_health_failure(tmp_path, monkeypatch):
    app, program, data_dir = make_macos_bundle(tmp_path, version='3.7.0')
    monkeypatch.setattr(mu.sys, 'platform', 'darwin')
    monkeypatch.setattr(bu.sys, 'platform', 'darwin')
    monkeypatch.setenv('LUMA_DATA_DIR', str(data_dir))

    dmg_path = data_dir / '.updates' / 'update.dmg'
    dmg_path.parent.mkdir(parents=True, exist_ok=True)
    dmg_path.write_bytes(b'dmg-bad-health')

    launches = []
    monkeypatch.setattr(mu, 'terminate_app', lambda *a, **k: None)

    def fake_mount(src, mount_dir):
        mounted_app = Path(mount_dir) / 'LUMA.app' / 'Contents' / 'Resources' / 'program'
        mounted_app.mkdir(parents=True, exist_ok=True)
        (mounted_app / 'VERSION').write_text('3.8.0', encoding='utf-8')

    monkeypatch.setattr(mu, 'mount_dmg', fake_mount)
    monkeypatch.setattr(mu, 'detach_dmg', lambda mount_dir: None)
    monkeypatch.setattr(mu, 'copy_app', lambda src, dst: shutil.copytree(src, dst))
    monkeypatch.setattr(mu, 'verify_codesign', lambda app_path: None)
    monkeypatch.setattr(mu, 'clear_quarantine', lambda app_path: None)
    monkeypatch.setattr(mu, 'launch_app', lambda app_path, update_id=None: (launches.append(update.version(program)), True)[1])

    def fake_health(spec, version):
        if version == '3.8.0':
            raise update.UpdateError('health timeout')

    monkeypatch.setattr(bu, 'health', fake_health)

    spec = {
        'platform': 'darwin',
        'root': str(program),
        'state_root': str(data_dir),
        'app_bundle': str(app),
        'id': 'b' * 32,
        'archive': str(dmg_path),
        'version': 'v3.8.0',
        'old_version': '3.7.0',
        'ports': [8080],
        'args': [],
    }
    bu.apply(spec)

    assert launches == ['3.8.0', '3.7.0']
    assert update.version(program) == '3.7.0'
    assert bu.status(program)['phase'] == 'rolled_back'
    assert 'health timeout' in bu.status(program)['error']
    assert not (app.parent / f'.luma-update-{"b" * 32}').exists()


def test_apply_macos_rolls_back_on_codesign_failure_and_detaches_dmg(tmp_path, monkeypatch):
    app, program, data_dir = make_macos_bundle(tmp_path, version='3.7.0')
    monkeypatch.setattr(mu.sys, 'platform', 'darwin')
    monkeypatch.setattr(bu.sys, 'platform', 'darwin')
    monkeypatch.setenv('LUMA_DATA_DIR', str(data_dir))

    dmg_path = data_dir / '.updates' / 'update.dmg'
    dmg_path.parent.mkdir(parents=True, exist_ok=True)
    dmg_path.write_bytes(b'dmg-bad-sig')

    detached = []
    monkeypatch.setattr(mu, 'terminate_app', lambda *a, **k: None)

    def fake_mount(src, mount_dir):
        mounted_app = Path(mount_dir) / 'LUMA.app' / 'Contents' / 'Resources' / 'program'
        mounted_app.mkdir(parents=True, exist_ok=True)
        (mounted_app / 'VERSION').write_text('3.8.0', encoding='utf-8')

    monkeypatch.setattr(mu, 'mount_dmg', fake_mount)
    monkeypatch.setattr(mu, 'detach_dmg', lambda mount_dir: detached.append(mount_dir))
    monkeypatch.setattr(mu, 'copy_app', lambda src, dst: shutil.copytree(src, dst))
    monkeypatch.setattr(mu, 'verify_codesign', lambda app_path: (_ for _ in ()).throw(update.UpdateError('invalid signature')))
    monkeypatch.setattr(mu, 'launch_app', lambda app_path, update_id=None: True)
    monkeypatch.setattr(bu, 'health', lambda spec, version: None)

    spec = {
        'platform': 'darwin',
        'root': str(program),
        'state_root': str(data_dir),
        'app_bundle': str(app),
        'id': 'c' * 32,
        'archive': str(dmg_path),
        'version': 'v3.8.0',
        'old_version': '3.7.0',
        'ports': [8080],
        'args': [],
    }
    bu.apply(spec)

    assert len(detached) >= 1
    assert update.version(program) == '3.7.0'
    assert bu.status(program)['phase'] == 'rolled_back'
    assert 'invalid signature' in bu.status(program)['error']


def test_launch_app_falls_back_without_env_flag(tmp_path, monkeypatch):
    app = tmp_path / 'LUMA.app'
    app.mkdir()
    calls = []

    def fake_run(cmd, **kwargs):
        calls.append(cmd)
        if '--env' in cmd:
            return SimpleNamespace(returncode=1, stdout='', stderr='unrecognized option --env')
        return SimpleNamespace(returncode=0, stdout='', stderr='')

    monkeypatch.setattr(mu.subprocess, 'run', fake_run)
    passed_env = mu.launch_app(app, update_id='d' * 32)
    assert passed_env is False
    assert len(calls) == 2
    assert calls[1] == ['open', '-a', str(app)]


def test_standalone_worker_imports_macos_update(tmp_path):
    """Verify copied standalone worker files import cleanly without a package."""
    worker_dir = tmp_path / 'worker'
    worker_dir.mkdir()
    src_dir = Path(bu.__file__).parent
    for name in ('browser_update.py', 'update.py', 'release.py', 'release_quality.py', 'macos_update.py'):
        shutil.copy2(src_dir / name, worker_dir / name)

    proc = subprocess.run(
        [sys.executable, '-c',
         f'import importlib.util; '
         f's = importlib.util.spec_from_file_location("standalone_bu", {str(worker_dir / "browser_update.py")!r}); '
         f'm = importlib.util.module_from_spec(s); s.loader.exec_module(m); '
         f'assert hasattr(m.macos_update, "apply_macos")'],
        cwd=worker_dir,
        capture_output=True,
        text=True,
        check=False,
    )
    assert proc.returncode == 0, proc.stderr
