"""macOS LUMA.app bundle detection and atomic DMG self-update helpers (stdlib only)."""
import hashlib
import http.client
import json
import os
import socket
import tempfile
import threading
import urllib.request
from pathlib import Path
import platform
import re
import shutil
import signal
import subprocess
import sys
import time

if __package__:
    from . import update
else:
    if 'update' in sys.modules:
        update = sys.modules['update']
    else:
        import importlib.util
        _spec = importlib.util.spec_from_file_location('update', Path(__file__).with_name('update.py'))
        update = importlib.util.module_from_spec(_spec)
        sys.modules['update'] = update
        _spec.loader.exec_module(update)

APP_BUNDLE_ID = 'io.github.coldmoth.luma'
MAX_DMG_BYTES = 512 * 1024 * 1024


def macos_arch() -> str:
    """Return 'arm64' or 'x86_64' (detecting Apple Silicon under Rosetta)."""
    arch = platform.machine().lower()
    if arch == 'x86_64':
        try:
            proc = subprocess.run(
                ['sysctl', '-n', 'sysctl.proc_translated'],
                capture_output=True,
                text=True,
                timeout=3,
                check=False,
            )
            if proc.returncode == 0 and proc.stdout.strip() == '1':
                return 'arm64'
        except (OSError, subprocess.SubprocessError):
            pass
        return 'x86_64'
    return arch


def dmg_asset_names(arch: str | None = None) -> tuple[str, str]:
    target = arch or macos_arch()
    dmg = f'LUMA-macos-{target}.dmg'
    return dmg, dmg + '.sha256'


def find_app_bundle(root: Path) -> Path | None:
    """Return the enclosing *.app path when root is inside *.app/Contents/Resources/program."""
    resolved = Path(root).resolve()
    for candidate in (resolved, *resolved.parents):
        if (candidate.name == 'program'
                and candidate.parent.name == 'Resources'
                and candidate.parent.parent.name == 'Contents'):
            app = candidate.parent.parent.parent
            if app.name.endswith('.app') and len(app.name) > 4:
                return app
    return None


def is_translocated(path: Path) -> bool:
    return '/AppTranslocation/' in str(Path(path).resolve())


def compatible_macos_app(root: Path) -> bool:
    if sys.platform != 'darwin' or macos_arch() not in ('arm64', 'x86_64'):
        return False
    app = find_app_bundle(root)
    if app is None or is_translocated(app):
        return False
    return os.access(app.parent, os.W_OK) and os.access(app, os.W_OK)


def state_root(root: Path) -> Path:
    """Return writable data root outside LUMA.app on macOS bundles, else root."""
    root = Path(root)
    if sys.platform == 'darwin' and find_app_bundle(root) is not None:
        env_dir = os.environ.get('LUMA_DATA_DIR', '').strip()
        if env_dir:
            return Path(env_dir).resolve()
        return Path.home() / 'Library' / 'Application Support' / 'LUMA'
    return root


def sha256_file(path: Path) -> str:
    digest = hashlib.sha256()
    with Path(path).open('rb') as stream:
        while chunk := stream.read(1024 * 1024):
            digest.update(chunk)
    return digest.hexdigest()


def _running_bundle_pids(bundle_id: str) -> list[int]:
    script = (
        "ObjC.import('AppKit');"
        f"const list = $.NSRunningApplication.runningApplicationsWithBundleIdentifier({bundle_id!r});"
        "const pids = [];"
        "for (let i = 0; i < list.count; i++) { pids.push(list.objectAtIndex(i).processIdentifier); }"
        "pids.join(',');"
    )
    try:
        proc = subprocess.run(
            ['osascript', '-l', 'JavaScript', '-e', script],
            capture_output=True,
            text=True,
            timeout=5,
            check=False,
        )
    except (OSError, subprocess.SubprocessError):
        return []
    if proc.returncode != 0:
        return []
    pids = []
    for token in proc.stdout.strip().split(','):
        token = token.strip()
        if token.isdigit():
            pid = int(token)
            if pid > 0 and pid != os.getpid():
                pids.append(pid)
    return pids


def _bridge_pids(data_root: Path | None = None) -> set[int]:
    try:
        proc = subprocess.run(['ps', '-axo', 'pid=,command='], capture_output=True, text=True, timeout=5, check=True)
    except (OSError, subprocess.SubprocessError):
        return set()
    recorded = None
    if data_root is not None:
        try:
            recorded = int((data_root / 'bridge.pid').read_text().strip())
        except (OSError, ValueError):
            pass
    result = set()
    for line in proc.stdout.splitlines():
        parts = line.strip().split(None, 1)
        if len(parts) != 2 or not parts[0].isdigit():
            continue
        pid, command = int(parts[0]), parts[1]
        if pid <= 1 or pid == os.getpid():
            continue
        bundled = re.search(r'(?:^|/)LUMA\.app/Contents/Resources/program/bridge\.py(?:\s|$)', command)
        tracked = pid == recorded and re.search(r'(?:^|[\s/])bridge\.py(?:\s|$)', command)
        if bundled or tracked:
            result.add(pid)
    return result


def _terminate_bridges(data_root: Path | None, timeout: float) -> None:
    targets = _bridge_pids(data_root)
    for pid in targets:
        if pid not in _bridge_pids(data_root):
            continue
        try:
            os.kill(pid, signal.SIGTERM)
        except OSError:
            pass
    deadline = time.monotonic() + timeout
    while targets and time.monotonic() < deadline:
        targets &= _bridge_pids(data_root)
        if targets:
            time.sleep(0.1)
    for pid in targets & _bridge_pids(data_root):
        try:
            os.kill(pid, signal.SIGKILL)
        except OSError:
            pass
    deadline = time.monotonic() + 2.0
    while targets and time.monotonic() < deadline:
        targets &= _bridge_pids(data_root)
        if targets:
            time.sleep(0.1)


def terminate_app(bundle_id: str = APP_BUNDLE_ID, parent_pid: int | None = None, timeout: float = 5.0, data_root: Path | None = None) -> None:
    """Gracefully terminate LUMA.app via AppKit, wait up to timeout, then SIGKILL fallback."""
    script = (
        "ObjC.import('AppKit');"
        f"const list = $.NSRunningApplication.runningApplicationsWithBundleIdentifier({bundle_id!r});"
        "for (let i = 0; i < list.count; i++) { list.objectAtIndex(i).terminate; }"
    )
    try:
        subprocess.run(
            ['osascript', '-l', 'JavaScript', '-e', script],
            capture_output=True,
            text=True,
            timeout=5,
            check=False,
        )
    except (OSError, subprocess.SubprocessError):
        pass

    deadline = time.monotonic() + timeout
    while time.monotonic() < deadline:
        bundle_pids = _running_bundle_pids(bundle_id)
        parent_alive = bool(parent_pid and parent_pid != os.getpid() and update.process_alive(parent_pid))
        if not bundle_pids and not parent_alive:
            break
        time.sleep(0.15)

    # SIGKILL fallback for any stuck LUMA.app or bridge process.
    stuck = set(_running_bundle_pids(bundle_id))
    if parent_pid and parent_pid != os.getpid() and update.process_alive(parent_pid):
        stuck.add(parent_pid)
    for pid in stuck:
        try:
            os.kill(pid, signal.SIGKILL)
        except OSError:
            pass
    if stuck:
        kill_deadline = time.monotonic() + 2.0
        while time.monotonic() < kill_deadline:
            if not any(update.process_alive(pid) for pid in stuck):
                break
            time.sleep(0.1)
    _terminate_bridges(data_root, timeout)


def mount_dmg(dmg_path: Path, mount_dir: Path) -> None:
    proc = subprocess.run(
        ['hdiutil', 'attach', '-nobrowse', '-readonly', '-mountpoint', str(mount_dir), str(dmg_path)],
        capture_output=True,
        text=True,
        timeout=60,
        check=False,
    )
    if proc.returncode != 0:
        detail = (proc.stderr or proc.stdout or '').strip()
        raise update.UpdateError(f'Не удалось смонтировать образ DMG: {detail or proc.returncode}')


def detach_dmg(mount_dir: Path) -> None:
    for args in (['hdiutil', 'detach', str(mount_dir)], ['hdiutil', 'detach', '-force', str(mount_dir)]):
        if not Path(mount_dir).exists():
            return
        try:
            proc = subprocess.run(args, capture_output=True, text=True, timeout=30, check=False)
            if proc.returncode == 0:
                return
        except (OSError, subprocess.SubprocessError):
            pass


def copy_app(src_app: Path, dst_app: Path) -> None:
    proc = subprocess.run(
        ['ditto', str(src_app), str(dst_app)],
        capture_output=True,
        text=True,
        timeout=120,
        check=False,
    )
    if proc.returncode != 0:
        detail = (proc.stderr or proc.stdout or '').strip()
        raise update.UpdateError(f'Не удалось скопировать LUMA.app: {detail or proc.returncode}')


def verify_codesign(app_path: Path) -> None:
    proc = subprocess.run(
        ['codesign', '--verify', '--deep', '--strict', str(app_path)],
        capture_output=True,
        text=True,
        timeout=60,
        check=False,
    )
    if proc.returncode != 0:
        detail = (proc.stderr or proc.stdout or '').strip()
        raise update.UpdateError(f'Проверка подписи LUMA.app не пройдена: {detail or proc.returncode}')


def clear_quarantine(app_path: Path) -> None:
    try:
        subprocess.run(
            ['xattr', '-dr', 'com.apple.quarantine', str(app_path)],
            capture_output=True,
            text=True,
            timeout=30,
            check=False,
        )
    except (OSError, subprocess.SubprocessError):
        pass


def launch_app(app_path: Path, update_id: str | None = None) -> bool:
    """Launch LUMA.app via open(1). Returns True if --env passed MA2_UPDATE_ID."""
    if update_id:
        cmd = ['open', '--env', f'MA2_UPDATE_ID={update_id}', '--env', 'LUMA_NO_BROWSER=1', '-a', str(app_path)]
        proc = subprocess.run(cmd, capture_output=True, text=True, timeout=30, check=False)
        if proc.returncode == 0:
            return True
    fallback = subprocess.run(['open', '-a', str(app_path)], capture_output=True, text=True, timeout=30, check=False)
    if fallback.returncode != 0:
        detail = (fallback.stderr or fallback.stdout or '').strip()
        raise update.UpdateError(f'Не удалось запустить LUMA.app: {detail or fallback.returncode}')
    return False


def apply_macos(spec: dict, *, progress_fn, health_fn, version_key_fn, relay=None) -> None:
    """Atomically swap LUMA.app from a verified DMG, relaunch, and roll back on failure."""
    root = Path(spec['root'])
    sroot = Path(spec.get('state_root') or state_root(root))
    target_app = Path(spec['app_bundle'])
    dmg_path = Path(spec['archive'])
    ident = spec['id']
    old_version = spec.get('old_version') or update.version(root)
    target_version = spec['version']

    mount_dir = sroot / '.updates' / f'mount-{ident}'
    staging = target_app.parent / f'.luma-update-{ident}'
    previous_app = staging / 'previous.app'
    mounted = False
    swapped = False

    try:
        terminate_app(APP_BUNDLE_ID, parent_pid=spec.get('parent_pid'), data_root=sroot)
        if relay:
            relay.start()
        progress_fn(root, ident, 'installing', owner=os.getpid())

        if not dmg_path.is_file():
            raise update.UpdateError('Файл образа DMG не найден')
        expected_sha = spec.get('dmg_sha256')
        if expected_sha and sha256_file(dmg_path) != expected_sha.lower():
            raise update.UpdateError('Контрольная сумма образа DMG изменилась перед установкой')

        mount_dir.mkdir(parents=True, exist_ok=True)
        mounted = True
        mount_dmg(dmg_path, mount_dir)

        src_app = mount_dir / 'LUMA.app'
        if not src_app.is_dir():
            raise update.UpdateError('Образ DMG не содержит LUMA.app')

        if staging.exists():
            shutil.rmtree(staging)
        staging.mkdir(parents=True, exist_ok=False)

        staged_app = staging / 'LUMA.app'
        copy_app(src_app, staged_app)
        detach_dmg(mount_dir)
        mounted = False

        verify_codesign(staged_app)

        staged_program = staged_app / 'Contents' / 'Resources' / 'program'
        staged_version = update.version(staged_program) if (staged_program / 'VERSION').is_file() else target_version
        if (staged_program / 'VERSION').is_file():
            try:
                if version_key_fn(staged_version) != version_key_fn(target_version):
                    raise update.UpdateError('Версия LUMA.app в образе не соответствует выбранному релизу')
            except update.UpdateError:
                if staged_version != target_version:
                    raise

        os.replace(target_app, previous_app)
        swapped = True
        os.replace(staged_app, target_app)
        clear_quarantine(target_app)

        progress_fn(root, ident, 'starting')
        if relay:
            relay.stop()
        passed_env = launch_app(target_app, update_id=ident)
        spec['passed_update_id'] = passed_env
        progress_fn(root, ident, 'verifying')
        health_fn(spec, staged_version)

        shutil.rmtree(staging, ignore_errors=True)
        progress_fn(root, ident, 'completed', version=staged_version, error='')
    except Exception as exc:
        failure = str(exc)
        if mounted:
            detach_dmg(mount_dir)
            mounted = False
        try:
            progress_fn(root, ident, 'rolling_back', error=failure)
            if relay:
                relay.start()
            if swapped:
                terminate_app(APP_BUNDLE_ID, data_root=sroot)
                if target_app.exists() or target_app.is_symlink():
                    failed_app = staging / 'failed.app'
                    try:
                        os.replace(target_app, failed_app)
                    except OSError:
                        shutil.rmtree(target_app, ignore_errors=True)
                if previous_app.exists() or previous_app.is_symlink():
                    os.replace(previous_app, target_app)
            if relay:
                relay.stop()
            passed_env = launch_app(target_app, update_id=ident)
            spec['passed_update_id'] = passed_env
            health_fn(spec, old_version)
            if target_app.exists():
                shutil.rmtree(staging, ignore_errors=True)
            progress_fn(root, ident, 'rolled_back', version=old_version, error=failure)
        except Exception as rollback_error:
            progress_fn(root, ident, 'failed', error=f'{failure}. Восстановление: {rollback_error}')
    finally:
        if mounted or mount_dir.exists():
            detach_dmg(mount_dir)
        shutil.rmtree(mount_dir, ignore_errors=True)
        if target_app.exists() and not previous_app.exists():
            shutil.rmtree(staging, ignore_errors=True)


def recover_macos_pending(app_bundle: Path, sroot: Path) -> None:
    """Restore previous.app after an interrupted swap and drop stale staging dirs."""
    app_bundle = Path(app_bundle)
    try:
        stagings = sorted(app_bundle.parent.glob('.luma-update-*'))
    except OSError:
        return
    for staging in stagings:
        if not staging.is_dir():
            continue
        owner = None
        ident = staging.name[len('.luma-update-'):]
        try:
            owner = json.loads((Path(sroot) / '.updates' / 'browser.lock' / 'owner.json').read_text(encoding='utf-8')).get('owner')
        except (OSError, ValueError, AttributeError):
            owner = None
        if owner and update.process_alive(owner):
            continue
        previous = staging / 'previous.app'
        if not app_bundle.exists() and previous.exists():
            try:
                os.replace(previous, app_bundle)
            except OSError:
                continue
        if app_bundle.exists():
            shutil.rmtree(staging, ignore_errors=True)
    mounts = Path(sroot) / '.updates'
    if mounts.is_dir():
        for mount in mounts.glob('mount-*'):
            if mount.is_dir():
                detach_dmg(mount)
                shutil.rmtree(mount, ignore_errors=True)
