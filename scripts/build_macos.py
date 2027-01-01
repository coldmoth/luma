"""Build standalone LUMA macOS applications and disk images."""
import argparse
import hashlib
import os
from pathlib import Path
import plistlib
import shutil
import subprocess
import sys
import tarfile
import tempfile
import time
import urllib.request

ROOT = Path(__file__).resolve().parents[1]
sys.path.insert(0, str(ROOT))
from ma2panel import release

BASE = 'https://github.com/astral-sh/python-build-standalone/releases/download/20261215/'
ARCHES = {
    'arm64': ('aarch64', '608715a9847420a9928bdf8d2fb8138b85fdd688880a5f957c25513160597255'),
    'x86_64': ('x86_64', 'c6383b7e07bfda82bde259e716b1a66b57e794601bc883c4a60a14d5685fa995'),
}


def info_plist(version):
    return {'CFBundleIdentifier': 'io.github.coldmoth.luma', 'CFBundleName': 'LUMA',
            'CFBundleExecutable': 'LUMA', 'CFBundlePackageType': 'APPL',
            'CFBundleIconFile': 'AppIcon', 'CFBundleShortVersionString': version,
            'CFBundleVersion': version, 'LSUIElement': True, 'LSMinimumSystemVersion': '12.0',
            'NSHighResolutionCapable': True}


def extract_runtime(archive, destination):
    # Python 3.12's data filter preserves internal symlinks and rejects escaping links.
    with tarfile.open(archive, 'r:gz') as tar:
        tar.extractall(destination, filter='data')


def build(output, arch, hall_trial=False, skip_dmg=False):
    platform, digest = ARCHES[arch]
    output = Path(output).resolve()
    cache = output / 'cache'
    cache.mkdir(parents=True, exist_ok=True)
    filename = f'cpython-3.12.16+20261215-{platform}-apple-darwin-install_only_stripped.tar.gz'
    archive = cache / filename
    if not archive.exists():
        with urllib.request.urlopen(BASE + filename.replace('+', '%2B'), timeout=120) as response:
            data = response.read()
        if hashlib.sha256(data).hexdigest() != digest:
            raise ValueError('Python archive SHA256 mismatch')
        archive.write_bytes(data)
    if hashlib.sha256(archive.read_bytes()).hexdigest() != digest:
        raise ValueError('Cached Python archive SHA256 mismatch')
    staging = output / f'staging-{arch}'
    shutil.rmtree(staging, ignore_errors=True)
    app = staging / 'LUMA.app'
    contents = app / 'Contents'
    program = contents / 'Resources/program'
    program.mkdir(parents=True)
    (contents / 'MacOS').mkdir()
    extract_runtime(archive, program)
    requirements = cache / 'requirements.txt'
    subprocess.run(['uv', 'export', '--locked', '--no-dev', '--no-emit-project', '--output-file', str(requirements)], cwd=ROOT, check=True)
    subprocess.run(['uv', 'pip', 'install', '--target', str(program / 'lib'), '--python-platform', f'{platform}-apple-darwin', '--python-version', '3.12', '--only-binary', ':all:', '--no-deps', '--require-hashes', '--requirement', str(requirements)], cwd=ROOT, check=True)
    shutil.rmtree(program / 'lib/bin', ignore_errors=True)
    release.write_tree(release.build(ROOT, hall_trial=hall_trial), program)
    for name in ('config.example.json', 'settings.example.json', 'secret.env.example'):
        shutil.copy2(ROOT / 'ma2panel/resources' / name, program / name)
    for path in program.rglob('__pycache__'):
        shutil.rmtree(path)
    version = (ROOT / 'ma2panel/VERSION').read_text().strip()
    with (contents / 'Info.plist').open('wb') as f:
        plistlib.dump(info_plist(version), f)
    subprocess.run(['swiftc', '-O', '-target', f'{arch}-apple-macos12.0', '-framework', 'AppKit', str(ROOT / 'scripts/macos/LumaApp.swift'), '-o', str(contents / 'MacOS/LUMA')], check=True)
    subprocess.run(['swift', str(ROOT / 'scripts/macos/make_icon.swift'), str(contents / 'Resources/AppIcon.icns')], check=True)
    subprocess.run(['codesign', '--force', '--deep', '--sign', '-', str(app)], check=True)
    if not skip_dmg:
        (staging / 'Applications').symlink_to('/Applications')
        dmg = output / f'LUMA-macos-{arch}.dmg'
        for attempt in range(4):
            try:
                subprocess.run(['hdiutil', 'create', '-volname', 'LUMA', '-srcfolder', str(staging), '-ov', '-format', 'UDZO', str(dmg)], check=True)
                break
            except subprocess.CalledProcessError:
                if attempt == 3:
                    raise
                time.sleep(3)
        Path(str(dmg) + '.sha256').write_text(f'{hashlib.sha256(dmg.read_bytes()).hexdigest()}  {dmg.name}\n', encoding='ascii')


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument('--arch', choices=(*ARCHES, 'all'), default='all')
    parser.add_argument('--output', type=Path, default=ROOT / 'dist')
    parser.add_argument('--hall-trial', action='store_true')
    parser.add_argument('--skip-dmg', action='store_true')
    args = parser.parse_args()
    for arch in ARCHES if args.arch == 'all' else (args.arch,):
        build(args.output, arch, args.hall_trial, args.skip_dmg)


if __name__ == '__main__':
    main()
