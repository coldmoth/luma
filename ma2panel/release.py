import hashlib
import json
import posixpath
import re
import stat
import subprocess
import tomllib
import zipfile
from pathlib import Path
from urllib.parse import quote

DOCS = ('online-updates.md', 'quality-audit-fixes-2026-11-13.md', 'quality-verification-2026-11-12.md', 'QUALITY-GATES.md', 'testing-infrastructure-audit.md', 'OPERATIONS.md', 'SETUP.md', 'USAGE.md', 'RELEASE-3.0.md', 'RELEASE-3.1.md', 'pre-hall-3.1.md', 'phase1-windows-smoke.md', 'browser-preflight.md', 'audit-step3-executors.md', 'audit-step5-programmer.md', 'audit-step6-blackout.md', 'audit-step7-scenes.md', 'update-usb.txt', 'spec.md', 'CODEMAP.md', 'code-index.md', 'hall-test-plan.md', 'outgoing-commands.md', 'ma2-syntax.md', 'archive/spec-history.md', 'superpowers/specs/2026-10-30-tablet-ui-design.md', 'RELEASE-3.2.md', 'RELEASE-3.3.md', 'ONPC-HALL-TEST-3.2.md', 'hardware-acceptance.md', 'ma2-command-evidence.md')
MAX_FILE = 16 * 1024 * 1024
MAX_TOTAL = 64 * 1024 * 1024


class RuntimeMismatch(ValueError, RuntimeError):
    pass


def _path(name):
    if not isinstance(name, str) or not name or '\\' in name or ':' in name:
        raise ValueError('invalid path')
    parts = name.split('/')
    for part in parts:
        if not part or part in ('.', '..') or part.endswith(('.', ' ')):
            raise ValueError('invalid path')
        if any(ord(c) < 32 or ord(c) == 127 for c in part):
            raise ValueError('control character')
        if re.fullmatch(r'(CON|PRN|AUX|NUL|COM[1-9]|LPT[1-9])', part.split('.')[0], re.I):
            raise ValueError('reserved name')
    if len(parts) > 1:
        if parts[0] not in ('static', 'docs', 'ma2panel'):
            raise ValueError('invalid location')
    elif not (name.endswith(('.py', '.bat')) or name in ('VERSION', 'README-RU.md', 'CHANGELOG.md', 'program-manifest.json')):
        raise ValueError('invalid location')
    return parts


def _names(names):
    seen = set()
    parents = set()
    for name in names:
        parts = _path(name)
        key = name.casefold()
        prefixes = {'/'.join(parts[:i]).casefold() for i in range(1, len(parts))}
        if key in seen or key in parents or prefixes & seen:
            raise ValueError('path collision')
        seen.add(key)
        parents.update(prefixes)


def payload(root, *, hall_trial=False):
    root = Path(root)
    if root.is_symlink():
        raise ValueError('symlink')
    result = {}
    if hall_trial:
        if not (root / 'static/luma/index.html').is_file():
            raise ValueError('Missing production LUMA frontend')
        result['ma2panel/HALL_TRIAL'] = b'Controlled LUMA hall trial\n'
    trial_exclusions = {
        'ma2panel/mock.py', 'ma2panel/mock_console.py', 'ma2panel/resources/mock',
        'scripts/win/start-mock.bat',
    }

    def add(source, dest):
        relative = source.relative_to(root)
        if hall_trial and relative.as_posix() in trial_exclusions:
            return
        current = root
        for part in relative.parts:
            current = current / part
            if current.is_symlink():
                raise ValueError('symlink')
        if dest in result:
            raise ValueError('duplicate destination')
        result[dest] = source.read_bytes()

    for source in sorted(root.glob('*.py')):
        add(source, source.name)
    def walk(directory):
        if directory.is_symlink():
            raise ValueError('symlink')
        for source in sorted(directory.iterdir()):
            if source.is_symlink():
                raise ValueError('symlink')
            if (source.name == '__pycache__' or source.suffix == '.pyc'
                    or source == root / 'ma2panel/HALL_TRIAL'
                    or hall_trial and source.relative_to(root).as_posix() in trial_exclusions):
                continue
            if source.is_dir():
                walk(source)
            elif source.is_file():
                add(source, source.relative_to(root).as_posix())

    for name in ('static', 'ma2panel'):
        directory = root / name
        if directory.exists() or directory.is_symlink():
            walk(directory)
    # BAT-compatible standalone tools also serve detached USB/recovery workers.
    for name in ('update.py', 'release.py', 'browser_update.py', 'release_quality.py'):
        source = root / 'ma2panel' / name
        if source.is_file():
            add(source, name)
    if (root / 'ma2panel').exists():
        for name in ('selfcheck', 'firewall', 'diagnostic_setup'):
            entry = 'cli' if name == 'selfcheck' else 'main'
            result[name + '.py'] = (f'from ma2panel.{name} import {entry} as main\n'
                                   'if __name__ == "__main__":\n    raise SystemExit(main())\n').encode()
    launchers = root / 'scripts/win'
    if launchers.is_symlink():
        raise ValueError('symlink')
    for source in sorted(launchers.glob('*.bat')):
        add(source, source.name)
    add(root / 'README.md', 'README-RU.md')
    result['README-RU.md'] = result['README-RU.md'].replace(b'](LICENSE)', b'](docs/LICENSE.txt)')
    add(root / 'docs/CHANGELOG.md', 'CHANGELOG.md')
    add(root / 'LICENSE', 'docs/LICENSE.txt')
    for doc in DOCS:
        add(root / 'docs' / doc, 'docs/' + doc)
        if doc == 'RELEASE-3.1.md':
            result['docs/' + doc] = result['docs/' + doc].replace(b'](../LICENSE)', b'](LICENSE.txt)')
        elif doc == 'browser-preflight.md':
            result['docs/' + doc] = result['docs/' + doc].replace(
                b'](../.github/workflows/ci.yml)',
                b'](https://github.com/coldmoth/luma/blob/main/.github/workflows/ci.yml)')
    # Keep operator docs offline; developer/history targets stay explicitly online.
    # Resolve against the packaged namespace (README has a different delivered name).
    for name, data in list(result.items()):
        if not name.endswith('.md'):
            continue

        def link(match):
            label, target = match.groups()
            if re.match(r'[a-z][a-z0-9+.-]*:', target, re.I) or target.startswith('#'):
                return match.group(0)
            path, sep, anchor = target.partition('#')
            dest = posixpath.normpath(posixpath.join(posixpath.dirname(name), path))
            if dest in result:
                return match.group(0)
            source = {'README-RU.md': 'README.md', 'CHANGELOG.md': 'docs/CHANGELOG.md'}.get(name, name)
            original = posixpath.normpath(posixpath.join(posixpath.dirname(source), path))
            if original == 'README.md':
                relative = posixpath.relpath('README-RU.md', posixpath.dirname(name) or '.')
                return '[' + label + '](' + relative + sep + anchor + ')'
            if original.startswith('../') or not (root / original).is_file():
                raise ValueError('missing documentation target: ' + name + ': ' + target)
            url = 'https://github.com/coldmoth/luma/blob/main/' + quote(original) + sep + anchor
            return '[' + label + ' — исходники, онлайн](' + url + ')'

        result[name] = re.sub(r'\[([^\]]+)\]\(([^)]+)\)', link, data.decode('utf-8')).encode('utf-8')
    _names(result)
    return result


def identity(root):
    root = Path(root)
    metadata = tomllib.loads((root / 'pyproject.toml').read_text(encoding='utf-8'))
    version = metadata.get('tool', {}).get('ma2panel', {}).get('release-version', metadata['project']['version'])
    try:
        commit = subprocess.run(['git', '-C', str(root), 'rev-parse', '--short', 'HEAD'], check=True, capture_output=True, text=True).stdout.strip()
        dirty = subprocess.run(['git', '-C', str(root), 'status', '--porcelain'], check=True, capture_output=True, text=True).stdout.strip()
        suffix = commit + ('-dirty' if dirty else '')
        if not commit:
            suffix = 'nogit'
    except (OSError, subprocess.SubprocessError):
        suffix = 'nogit'
    return str(version) + '+' + suffix


def runtime(root):
    raw = (Path(root) / 'uv.lock').read_bytes()
    fingerprint = hashlib.sha256(raw.replace(b'\r\n', b'\n').replace(b'\n', b'\r\n')).hexdigest()
    # The shipped 3.3.0 Windows runtime is pinned by its ZIP SHA256. Its actual
    # distributions and the source lock graph were compared in the audit fix.
    # Project version is not a library change. Any other graph change fails closed.
    try:
        graph = tomllib.loads(raw.decode('utf-8'))
        for package in graph.get('package', []):
            if package.get('name') == 'ma2-panel': package['version'] = 'PROJECT-VERSION'
        normalized = hashlib.sha256(json.dumps(graph, sort_keys=True, separators=(',', ':')).encode()).hexdigest()
        if normalized == 'eb05b1f4fb50ad7388ca887ad72bca0b7ab4a4d4349da0645d2f97978a6ad61d':
            fingerprint = '16fc35a00aaa556f2547fa51222cf8e84adf7638e8818169dad4434358f4a592'
    except (ValueError, UnicodeError, TypeError):
        pass
    return {'python': '3.12', 'lock_sha256': fingerprint}


def _json(value):
    return (json.dumps(value, sort_keys=True, ensure_ascii=True, separators=(',', ':')) + '\n').encode('utf-8')


def build(root, version=None, *, hall_trial=False):
    files = payload(root, hall_trial=hall_trial)
    version = identity(root) if version is None else version
    if not isinstance(version, str) or not version.strip():
        raise ValueError('empty version')
    files['VERSION'] = version.encode('utf-8')
    try:
        sha = subprocess.check_output(['git', '-C', str(root), 'rev-parse', 'HEAD'], stderr=subprocess.DEVNULL, text=True).strip()
    except (OSError, subprocess.SubprocessError):
        sha = 'unknown'
    files['source_identity.py'] = ('# source-sha: ' + sha + '\n').encode('ascii')
    manifest = {'schema': 1, 'version': version, 'runtime': runtime(root), 'files': {name: {'sha256': hashlib.sha256(data).hexdigest(), 'size': len(data)} for name, data in files.items()}}
    files['program-manifest.json'] = _json(manifest)
    return files


def write_zip(files, archive):
    _names(files)
    with zipfile.ZipFile(archive, 'w', compression=zipfile.ZIP_DEFLATED) as out:
        for name in sorted(files):
            info = zipfile.ZipInfo(name, (1980, 1, 1, 0, 0, 0))
            info.compress_type = zipfile.ZIP_DEFLATED
            info.create_system = 3
            info.external_attr = (stat.S_IFREG | 0o644) << 16
            out.writestr(info, files[name])


def write_tree(files, target):
    _names(files)
    target = Path(target)
    for name in sorted(files):
        dest = target / name
        for item in (target, *(target / Path(*Path(name).parts[:i]) for i in range(1, len(Path(name).parts) + 1))):
            if item.is_symlink():
                raise ValueError('symlink target')
        dest.parent.mkdir(parents=True, exist_ok=True)
        dest.write_bytes(files[name])


def write_windows_launcher(bundle):
    """Stable outer entry point; updates keep operating inside program/."""
    target = Path(bundle) / 'start.bat'
    target.write_bytes(('''@echo off
setlocal
if not exist "%~dp0program\\start.bat" (
  echo program\\start.bat not found. Extract the WHOLE ma2-panel folder.
  pause
  exit /b 1
)
call "%~dp0program\\start.bat" %*
exit /b %errorlevel%
''').replace('\n', '\r\n').encode('ascii'))


def _object(pairs):
    result = {}
    for key, value in pairs:
        if key in result:
            raise ValueError('duplicate JSON key')
        result[key] = value
    return result


def check(archive, installed_runtime=None):
    try:
        return _check(archive, installed_runtime)
    except (zipfile.BadZipFile, UnicodeError, KeyError, TypeError, OverflowError, NotImplementedError, EOFError) as exc:
        raise ValueError('invalid package') from exc


def _check(archive, installed_runtime):
    with zipfile.ZipFile(archive) as source:
        entries = source.infolist()
        if len(entries) > 3000 or sum(i.file_size for i in entries) > MAX_TOTAL:
            raise ValueError('package too large')
        _names([i.filename for i in entries])
        for info in entries:
            mode = info.external_attr >> 16
            if info.file_size > MAX_FILE or info.is_dir() or stat.S_ISLNK(mode) or info.flag_bits & 1:
                raise ValueError('invalid member')
        data = {i.filename: source.read(i) for i in entries}
    manifest = json.loads(data['program-manifest.json'], object_pairs_hook=_object)
    if not isinstance(manifest, dict) or set(manifest) != {'schema', 'version', 'runtime', 'files'}:
        raise ValueError('invalid manifest')
    if type(manifest['schema']) is not int or manifest['schema'] != 1:
        raise ValueError('invalid schema')
    version = manifest['version']
    if not isinstance(version, str) or not version.strip() or data['VERSION'].decode('utf-8') != version:
        raise ValueError('version mismatch')
    rt = manifest['runtime']
    if not isinstance(rt, dict) or set(rt) != {'python', 'lock_sha256'} or rt['python'] != '3.12' or not isinstance(rt['lock_sha256'], str) or not re.fullmatch('[0-9a-f]{64}', rt['lock_sha256']):
        raise ValueError('invalid runtime')
    records = manifest['files']
    if not isinstance(records, dict) or set(records) != set(data) - {'program-manifest.json'}:
        raise ValueError('member mismatch')
    if not {'bridge.py', 'update.py', 'VERSION'} <= set(records):
        raise ValueError('missing required files')
    for name, record in records.items():
        if not isinstance(record, dict) or set(record) != {'sha256', 'size'}:
            raise ValueError('invalid file record')
        if type(record['size']) is not int or record['size'] < 0 or not isinstance(record['sha256'], str) or not re.fullmatch('[0-9a-f]{64}', record['sha256']):
            raise ValueError('invalid file metadata')
        if record['size'] != len(data[name]) or record['sha256'] != hashlib.sha256(data[name]).hexdigest():
            raise ValueError('content mismatch')
    if installed_runtime is not None and installed_runtime != rt:
        raise RuntimeMismatch('incompatible runtime')
    return manifest


def _runtime_files(root):
    files = {}
    for prefix in ('python', 'lib'):
        folder = Path(root) / prefix
        if not folder.is_dir() or folder.is_symlink():
            raise ValueError('Нет проверенного Python/lib')
        for path in folder.rglob('*'):
            if path.is_symlink():
                raise ValueError('Ссылка в Python/lib')
            if path.is_file() and '__pycache__' not in path.parts and path.suffix != '.pyc':
                files[path.relative_to(root).as_posix()] = hashlib.sha256(path.read_bytes()).hexdigest()
    if not files:
        raise ValueError('Пустой Python/lib')
    return files


def record_runtime(root):
    (Path(root) / 'runtime-files.json').write_bytes(_json(_runtime_files(root)))


def verify_runtime(root):
    import sys
    if sys.version_info[:2] != (3, 12):
        raise ValueError('Нужен Python 3.12 из Windows-комплекта')
    expected = json.loads((Path(root) / 'runtime-files.json').read_text(encoding='utf-8'))
    if expected != _runtime_files(Path(root)):
        raise ValueError('Python/lib изменён или повреждён; установите полный комплект')
