import hashlib
import json
import os
from pathlib import Path
import subprocess
import sys

import pytest
import yaml


ROOT = Path(__file__).resolve().parents[1]
INSTALLER = ROOT / "install.sh"
REPO = "coldmoth/luma"
API = f"https://api.github.com/repos/{REPO}/releases"
BASE = f"https://github.com/{REPO}/releases/download"
DMG = b"fake macOS disk image"
requires_posix = pytest.mark.skipif(os.name != "posix", reason="requires a POSIX shell")


def release(tag, *, draft=False, prerelease=False, arches=("arm64", "x86_64")):
    return {
        "draft": draft,
        "prerelease": prerelease,
        "assets": [
            {
                "name": name,
                "browser_download_url": f"{BASE}/{tag}/{name}",
            }
            for arch in arches
            for name in (f"LUMA-macos-{arch}.dmg", f"LUMA-macos-{arch}.dmg.sha256")
        ],
    }


@pytest.fixture
def run_installer(tmp_path):
    bin_dir = tmp_path / "bin"
    bin_dir.mkdir()
    log = tmp_path / "commands.jsonl"
    work = tmp_path / "tmp"
    work.mkdir()
    install_dir = tmp_path / "Installed Applications"
    home = tmp_path / "home"
    home.mkdir()
    mock = bin_dir / "mock-command"
    mock.write_text(
        f"#!{sys.executable}\n"
        "import json, os, shutil, sys\n"
        "from pathlib import Path\n"
        "command = Path(sys.argv[0]).name\n"
        "args = sys.argv[1:]\n"
        "with open(os.environ['COMMAND_LOG'], 'a') as log:\n"
        "    log.write(json.dumps([command, *args]) + '\\n')\n"
        "if command == 'uname':\n"
        "    print('Darwin' if args == ['-s'] else os.environ['MACHINE'])\n"
        "elif command == 'sysctl':\n"
        "    if os.environ['TRANSLATED'] == '0':\n"
        "        sys.exit(1)\n"
        "    print(os.environ['TRANSLATED'])\n"
        "elif command == 'curl':\n"
        "    path = Path(args[args.index('-o') + 1])\n"
        "    url = args[-1]\n"
        "    if url.startswith('https://api.github.com/'):\n"
        "        path.write_text(os.environ['RELEASES'])\n"
        "    elif url.endswith('.sha256'):\n"
        "        path.write_text(os.environ['DIGEST'] + '  ' + path.stem + '\\n')\n"
        "    else:\n"
        f"        path.write_bytes({DMG!r})\n"
        "elif command == 'hdiutil' and args[0] == 'attach':\n"
        "    if os.environ['MISSING_APP'] == '0':\n"
        "        app = Path(args[args.index('-mountpoint') + 1]) / 'LUMA.app'\n"
        "        app.mkdir()\n"
        "        (app / 'marker').write_text('installed')\n"
        "elif command == 'osascript':\n"
        "    sys.stdin.read()\n"
        "elif command == 'ditto':\n"
        "    shutil.copytree(*args)\n",
        encoding="utf-8",
    )
    mock.chmod(0o755)
    for command in ("curl", "hdiutil", "ditto", "uname", "sysctl", "osascript", "xattr", "open"):
        (bin_dir / command).symlink_to(mock)

    def invoke(*, machine="arm64", translated="0", version="latest", releases=None,
               digest=None, missing_app=False, no_open="1"):
        data = releases if releases is not None else [release("v3.8.0")]
        env = {
            **os.environ,
            "PATH": f"{bin_dir}{os.pathsep}{os.environ['PATH']}",
            "TMPDIR": str(work),
            "HOME": str(home),
            "LUMA_REPO": REPO,
            "LUMA_VERSION": version,
            "LUMA_INSTALL_DIR": str(install_dir),
            "LUMA_NO_OPEN": no_open,
            "COMMAND_LOG": str(log),
            "MACHINE": machine,
            "TRANSLATED": translated,
            "RELEASES": json.dumps(data),
            "DIGEST": digest if digest is not None else hashlib.sha256(DMG).hexdigest(),
            "MISSING_APP": "1" if missing_app else "0",
        }
        result = subprocess.run(
            ["sh"], input=INSTALLER.read_text(encoding="utf-8"), env=env,
            capture_output=True, text=True, timeout=15,
        )
        calls = [json.loads(line) for line in log.read_text(encoding="utf-8").splitlines()]
        assert not list(work.iterdir())
        return result, calls

    return install_dir, invoke


@requires_posix
def test_installer_shell_syntax_and_executable():
    subprocess.run(["sh", "-n", str(INSTALLER)], check=True)
    assert os.access(INSTALLER, os.X_OK)


@requires_posix
@pytest.mark.parametrize(("machine", "translated", "arch"), [
    ("arm64", "0", "arm64"),
    ("x86_64", "1", "arm64"),
    ("x86_64", "0", "x86_64"),
])
def test_installer_selects_arch_and_installs_without_opening(run_installer, machine, translated, arch):
    install_dir, invoke = run_installer
    app = install_dir / "LUMA.app"
    app.mkdir(parents=True)
    (app / "old").touch()

    result, calls = invoke(machine=machine, translated=translated)

    assert result.returncode == 0, result.stderr
    assert (app / "marker").read_text() == "installed"
    assert not (app / "old").exists()
    assert list(install_dir.iterdir()) == [app]
    assert str(app) in result.stdout
    assert "~/Library/Application Support/LUMA" in result.stdout
    asset = f"LUMA-macos-{arch}.dmg"
    assert [call[-1] for call in calls if call[0] == "curl"] == [
        f"{API}?per_page=100&page=1", f"{BASE}/v3.8.0/{asset}", f"{BASE}/v3.8.0/{asset}.sha256",
    ]
    assert [call[1] for call in calls if call[0] == "hdiutil"] == ["attach", "detach"]
    assert ["xattr", "-dr", "com.apple.quarantine", str(app)] in calls
    assert not any(call[0] == "open" for call in calls)


@requires_posix
@pytest.mark.parametrize(("version", "tag", "endpoint"), [
    ("latest", "v3.8.0", f"{API}?per_page=100&page=1"),
    ("beta", "v3.9.0-beta.1", f"{API}?per_page=100&page=1"),
    ("v3.9.0-beta.1", "v3.9.0-beta.1", f"{API}/tags/v3.9.0-beta.1"),
])
def test_installer_release_selection(run_installer, version, tag, endpoint):
    install_dir, invoke = run_installer
    beta = release("v3.9.0-beta.1", prerelease=True)
    data = beta if version == tag else [
        release("v4.0.0-beta.1", draft=True, prerelease=True),
        release("v3.9.0-beta.2", prerelease=True, arches=("x86_64",)),
        beta,
        release("v3.8.0"),
    ]

    result, calls = invoke(version=version, releases=data, no_open="0")

    assert result.returncode == 0, result.stderr
    assert [call[-1] for call in calls if call[0] == "curl"][:2] == [
        endpoint, f"{BASE}/{tag}/LUMA-macos-arm64.dmg",
    ]
    assert calls[-1] == ["open", "-a", str(install_dir / "LUMA.app")]


@requires_posix
def test_installer_rejects_bad_checksum_before_mounting(run_installer):
    install_dir, invoke = run_installer

    result, calls = invoke(digest="0" * 64)

    assert result.returncode != 0
    assert "SHA256 не совпадает" in result.stderr
    assert not install_dir.exists()
    assert not any(call[0] == "hdiutil" for call in calls)


@requires_posix
def test_installer_detaches_and_keeps_old_app_if_image_has_no_app(run_installer):
    install_dir, invoke = run_installer
    old_app = install_dir / "LUMA.app"
    old_app.mkdir(parents=True)

    result, calls = invoke(missing_app=True)

    assert result.returncode != 0
    assert old_app.is_dir()
    assert [call[1] for call in calls if call[0] == "hdiutil"] == ["attach", "detach"]
    assert not any(call[0] in ("ditto", "osascript") for call in calls)


@requires_posix
def test_installer_leaves_another_installation_untouched(run_installer):
    install_dir, invoke = run_installer
    lock_dir = install_dir / ".luma-install"
    lock_dir.mkdir(parents=True)

    result, calls = invoke()

    assert result.returncode != 0
    assert lock_dir.is_dir()
    assert [call[1] for call in calls if call[0] == "hdiutil"] == ["attach", "detach"]
    assert not any(call[0] in ("ditto", "osascript") for call in calls)


@pytest.mark.parametrize("filename", ["ci.yml", "promote.yml"])
def test_workflow_yaml(filename):
    workflow = yaml.load((ROOT / ".github/workflows" / filename).read_text(), Loader=yaml.BaseLoader)
    assert "workflow_dispatch" in workflow["on"]
    if filename == "ci.yml":
        assert workflow["jobs"]["macos-package"]["runs-on"] == "macos-15"
        assert "macos-package" in workflow["jobs"]["draft-release"]["needs"]
    else:
        assert "prepare" in workflow["jobs"]


@pytest.mark.parametrize("path", ["README.md", "docs/QUICKSTART-RU.md"])
def test_docs_link_to_luma_installer_and_disk_images(path):
    docs = (ROOT / path).read_text(encoding="utf-8")
    assert f"curl -fsSL https://raw.githubusercontent.com/{REPO}/main/install.sh | sh" in docs
    assert "coldmoth/ma2-panel" not in docs
    for asset in ("LUMA-macos-arm64.dmg", "LUMA-macos-x86_64.dmg", "ma2-panel-win.zip"):
        assert f"https://github.com/{REPO}/releases/latest/download/{asset}" in docs
