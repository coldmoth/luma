import io
import plistlib
import sys
import tarfile
from pathlib import Path
import subprocess

import pytest
from scripts import build_macos


def test_plist():
    info = plistlib.loads(plistlib.dumps(build_macos.info_plist('1.2.3')))
    assert info['CFBundleIdentifier'] == 'io.github.coldmoth.luma'
    assert info['CFBundleExecutable'] == 'LUMA'
    assert info['CFBundleShortVersionString'] == '1.2.3'
    assert info['LSUIElement'] is True
    assert info['LSMinimumSystemVersion'] == '12.0'
    assert info['NSHighResolutionCapable'] is True


def test_architectures():
    assert build_macos.ARCHES == {
        'arm64': ('aarch64', '608715a9847420a9928bdf8d2fb8138b85fdd688880a5f957c25513160597255'),
        'x86_64': ('x86_64', 'c6383b7e07bfda82bde259e716b1a66b57e794601bc883c4a60a14d5685fa995'),
    }


def test_extract_preserves_safe_symlink_and_rejects_escape(tmp_path):
    archive = tmp_path / 'runtime.tar.gz'
    with tarfile.open(archive, 'w:gz') as tar:
        f = tarfile.TarInfo('python/bin/python3.12'); f.size = 2
        tar.addfile(f, io.BytesIO(b'ok'))
        link = tarfile.TarInfo('python/bin/python3'); link.type = tarfile.SYMTYPE; link.linkname = 'python3.12'; tar.addfile(link)
    target = tmp_path / 'out'; target.mkdir()
    build_macos.extract_runtime(archive, target)
    assert (target / 'python/bin/python3').is_symlink()
    assert (target / 'python/bin/python3').read_bytes() == b'ok'
    with tarfile.open(archive, 'w:gz') as tar:
        link = tarfile.TarInfo('python/evil'); link.type = tarfile.SYMTYPE; link.linkname = '../../outside'; tar.addfile(link)
    with pytest.raises(tarfile.FilterError):
        build_macos.extract_runtime(archive, target)


@pytest.mark.skipif(sys.platform != 'darwin', reason='macOS SDK required')
@pytest.mark.parametrize('arch', ['arm64', 'x86_64'])
def test_compile_launcher(tmp_path, arch):
    subprocess.run(['swiftc', '-O', '-target', f'{arch}-apple-macos12.0', '-framework', 'AppKit', str(build_macos.ROOT / 'scripts/macos/LumaApp.swift'), '-o', str(tmp_path / 'LUMA')], check=True)


@pytest.mark.skipif(sys.platform != 'darwin', reason='AppKit required')
def test_icon(tmp_path):
    icon = tmp_path / 'AppIcon.icns'
    subprocess.run(['swift', str(build_macos.ROOT / 'scripts/macos/make_icon.swift'), str(icon)], check=True)
    assert icon.read_bytes().startswith(b'icns')
