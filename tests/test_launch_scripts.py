import json
import os
from pathlib import Path
import shlex
import shutil
import subprocess
import sys

import pytest

from ma2panel.release import payload


ROOT = Path(__file__).resolve().parents[1]
MAC_START = ROOT / "start-mac.command"
WIN_START = ROOT / "scripts/win/start.bat"
requires_bash = pytest.mark.skipif(os.name == "nt", reason="Requires a POSIX Bash environment")


@pytest.fixture
def fake_python(tmp_path):
    log = tmp_path / "bridge.jsonl"
    settings_log = tmp_path / "settings.jsonl"
    runner = tmp_path / "fake_python.py"
    runner.write_text(
        """import json
from pathlib import Path
import os
import sys

args = sys.argv[1:]
if args[:1] == ["-c"]:
    sys.exit(1 if os.environ.get("FAKE_MISSING_DEPS") else 0)
if args[:2] == ["-m", "ma2panel.artnet_settings"]:
    log = Path(os.environ["SETTINGS_LOG"])
    with log.open("a") as out:
        print(json.dumps(args[2:]), file=out)
    if "--get-port" in args:
        print(os.environ.get("TEST_PORT", "8081"))
    else:
        assert "--set-mode" in args
    sys.exit(0)

assert Path(args[0]).name == "bridge.py"
log = Path(os.environ["BRIDGE_LOG"])
first_run = not log.exists()
with log.open("a") as out:
    print(json.dumps(args[1:]), file=out)
sys.exit(3 if first_run and os.environ.get("RESTART") else 0)
""",
        encoding="utf-8",
    )
    wrapper = tmp_path / "python wrapper"
    wrapper.write_text(
        f'#!/bin/sh\nexec {shlex.quote(sys.executable)} {shlex.quote(str(runner))} "$@"\n',
        encoding="utf-8",
    )
    wrapper.chmod(0o755)
    env = {
        **os.environ,
        "LUMA_PYTHON": str(wrapper),
        "BRIDGE_LOG": str(log),
        "SETTINGS_LOG": str(settings_log),
    }
    env.pop("RESTART", None)
    env.pop("TEST_PORT", None)
    return env, log, settings_log


def read_calls(log):
    return [json.loads(line) for line in log.read_text(encoding="utf-8").splitlines()]


@requires_bash
def test_mac_launcher_syntax_and_permissions():
    assert os.access(MAC_START, os.X_OK)
    assert b"\r" not in MAC_START.read_bytes()
    subprocess.run(["bash", "-n", str(MAC_START)], check=True)
    script = MAC_START.read_text(encoding="utf-8")
    for label in (
        "[1] Art-Net / sACN — подготовка дома (Оффлайн) и работа в зале",
        "[2] grandMA2 — подключение к пульту / onPC",
        "[3] Демо (Mock) — только посмотреть интерфейс (без сохранения шоу)",
    ):
        assert label in script


@requires_bash
@pytest.mark.parametrize("has_uv", [False, True])
def test_mac_launcher_first_run_without_venv(tmp_path, fake_python, has_uv):
    import pty

    env, bridge_log, _ = fake_python
    env["TEST_PYTHON"] = env.pop("LUMA_PYTHON")
    start = shutil.copy2(MAC_START, tmp_path)
    settings = tmp_path / "settings.json"
    settings.write_text("{}", encoding="utf-8")
    bin_dir = tmp_path / "bin"
    bin_dir.mkdir()
    env["PATH"] = str(bin_dir)
    bash = shutil.which("bash")
    assert bash
    for command in ("cat", "dirname", "ln", "mkdir"):
        executable = shutil.which(command)
        assert executable
        (bin_dir / command).symlink_to(executable)
    probe_log = tmp_path / "python-probe.log"
    env["PROBE_LOG"] = str(probe_log)
    python = bin_dir / "python3"
    python.write_text('#!/bin/sh\nprintf "%s\\n" "$@" > "$PROBE_LOG"\nexit 1\n', encoding="utf-8")
    python.chmod(0o755)
    if has_uv:
        uv = bin_dir / "uv"
        uv.write_text(
            '#!/bin/sh\n[ "$#" -eq 1 ] && [ "$1" = sync ] && '
            'mkdir -p .venv/bin && ln -s "$TEST_PYTHON" .venv/bin/python\n',
            encoding="utf-8",
        )
        uv.chmod(0o755)

    master, slave = pty.openpty()
    try:
        if not has_uv:
            os.write(master, b"\n")
        result = subprocess.run(
            [bash, start, "--no-menu", "--no-browser", "--settings", str(settings)],
            env=env,
            stdin=slave,
            capture_output=True,
            text=True,
            timeout=10,
        )
    finally:
        os.close(slave)
        os.close(master)

    if has_uv:
        assert result.returncode == 0, result.stderr
        assert "Первый запуск: устанавливаю зависимости через uv sync..." in result.stdout
        assert read_calls(bridge_log) == [["--settings", str(settings)]]
        assert not probe_log.exists()
    else:
        assert result.returncode == 1
        assert probe_log.read_text(encoding="utf-8").splitlines() == ["-c", "import fastapi, uvicorn, segno"]
        for hint in ("brew install uv", "curl -LsSf https://astral.sh/uv/install.sh | sh",
                     "uv sync", "start-mac.command", "Нажмите Enter для выхода"):
            assert hint in result.stderr
        assert not bridge_log.exists()


@requires_bash
@pytest.mark.parametrize("mode_args", [("--mode", "mock"), ("--driver", "artnet"), ("--mock",)])
def test_mac_launcher_restarts_without_first_run_flags(tmp_path, fake_python, mode_args):
    env, log, _ = fake_python
    settings = tmp_path / "settings with spaces.json"
    settings.write_text("{}", encoding="utf-8")
    config = ["--config", str(tmp_path / "show config.json")]
    result = subprocess.run(
        [str(MAC_START), "--settings", str(settings), *mode_args, *config],
        cwd=tmp_path,
        env={**env, "RESTART": "1"},
        stdin=subprocess.DEVNULL,
        capture_output=True,
        text=True,
        check=True,
        timeout=10,
    )
    settings_args = ["--settings", str(settings)]
    assert read_calls(log) == [
        ["--open-browser", *settings_args, *mode_args, *config],
        [*settings_args, *config],
    ]
    assert "Перезапуск LUMA с новыми настройками" in result.stdout


@requires_bash
@pytest.mark.parametrize("host_args", [(), ("--host", "127.0.0.1"), ("--host=127.0.0.1",)])
def test_mac_launcher_initializes_missing_settings_if_host_is_implicit(tmp_path, fake_python, host_args):
    env, log, settings_log = fake_python
    settings_args = ["--settings", str(tmp_path / "new settings.json")]
    subprocess.run(
        [str(MAC_START), "--no-menu", "--no-browser", *settings_args, *host_args],
        env=env,
        stdin=subprocess.DEVNULL,
        check=True,
        timeout=10,
    )
    expected = []
    if not host_args:
        expected.append([*settings_args, "--set-mode", "artnet", "--ensure-lan-bind"])
    assert read_calls(settings_log) == [*expected, [*settings_args, "--get-port"]]
    assert read_calls(log) == [[*settings_args, *host_args]]


@requires_bash
@pytest.mark.parametrize("answer", ["\n", "n\n"])
def test_mac_launcher_handles_ondemand_conflict(tmp_path, fake_python, answer):
    import pty

    env, _, _ = fake_python
    settings = tmp_path / "settings.json"
    settings.write_text("{}", encoding="utf-8")
    launchctl_log = tmp_path / "launchctl.log"
    for filename, body in {
        "uname": "echo Darwin",
        "launchctl": 'printf "%s\\n" "$1" >> "$LAUNCHCTL_LOG"',
    }.items():
        executable = tmp_path / filename
        executable.write_text(f"#!/bin/sh\n{body}\n", encoding="utf-8")
        executable.chmod(0o755)
    env.update(
        PATH=f"{tmp_path}{os.pathsep}{env['PATH']}",
        TEST_PORT="8080",
        LAUNCHCTL_LOG=str(launchctl_log),
    )

    master, slave = pty.openpty()
    try:
        os.write(master, answer.encode())
        result = subprocess.run(
            [str(MAC_START), "--no-menu", "--settings", str(settings)],
            env=env,
            stdin=slave,
            capture_output=True,
            text=True,
            check=True,
            timeout=10,
        )
    finally:
        os.close(slave)
        os.close(master)
    expected = ["list", "bootout", "bootstrap"] if answer == "\n" else ["list"]
    assert launchctl_log.read_text(encoding="utf-8").splitlines() == expected
    assert "Порт 8080 занят" in result.stderr
    if answer == "n\n":
        assert "launchctl bootout gui/" in result.stderr


def test_windows_launcher_menu_and_restart_structure():
    script = WIN_START.read_text(encoding="ascii")
    header, after_parse = script.split(":parse_args\n", 1)
    parse, rest = after_parse.split(":args_done\n", 1)
    menu, run = rest.split(":run_bridge\n", 1)
    assert 'set "SHOW_MENU=0"' in header
    assert all(flag in parse for flag in (
        "--menu", "--no-menu", "--no-ma2", "--no-browser", "--settings", "--mode", "--driver", "--mock"
    ))
    assert 'set "FIRST_RUN_ARGS=%FIRST_RUN_ARGS% --mock"' in parse
    assert "set FIRST_RUN_ARGS=%FIRST_RUN_ARGS% %1" in parse
    assert "HALL_TRIAL" in menu
    assert all(option in menu for option in ("[1] Art-Net / sACN", "[2] grandMA2", "[3] Demo (Mock)"))
    assert "--get-mode" in menu and "--set-mode" in menu and "--ensure-lan-bind" in menu
    assert "ma2panel.artnet_settings" in menu
    assert menu.index(r".updates\recovery.py") < menu.index("ma2panel.artnet_settings")
    onpc = menu.split(":launch_onpc\n", 1)[1]
    assert "ma2panel.launcher" in onpc and "%LAUNCHER_MODE%" in onpc
    assert run.index(r".updates\recovery.py") < run.index("call :launch_onpc") < run.index("bridge.py")
    assert "%OPEN_PAGE% %FIRST_RUN_ARGS% %BRIDGE_ARGS%" in run
    restart = run.split('if %errorlevel%==3 (\n', 1)[1].split("\n)", 1)[0]
    for name in ("OPEN_PAGE", "FIRST_RUN_ARGS", "EXPLICIT_MODE"):
        assert f'set "{name}="' in restart
    assert "goto run_bridge" in restart


@pytest.mark.parametrize("hall_trial", [False, True])
def test_windows_release_payload_includes_launcher_dependencies(hall_trial):
    packaged = payload(ROOT, hall_trial=hall_trial)
    assert packaged["start.bat"] == WIN_START.read_bytes()
    assert {"bridge.py", "ma2panel/artnet_settings.py", "ma2panel/launcher.py"} <= packaged.keys()
    assert ("ma2panel/HALL_TRIAL" in packaged) == hall_trial
    assert "start-mac.command" not in packaged
