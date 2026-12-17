"""Stable source and Windows entry point; recover before importing the backend."""
import os
from pathlib import Path
import subprocess
import sys

# Run the stable recovery copy before importing any replaceable application module.
if __name__ == '__main__':
    recovery = Path(__file__).resolve().parent / '.updates/recovery.py'
    if recovery.exists():
        version_file = Path(__file__).resolve().parent / 'VERSION'
        before_recovery = version_file.read_bytes() if version_file.exists() else b''
        subprocess.run([sys.executable, str(recovery), '--recover', str(Path(__file__).resolve().parent)], check=True)
        after_recovery = version_file.read_bytes() if version_file.exists() else b''
        if before_recovery != after_recovery:
            os.execv(sys.executable, [sys.executable, *sys.argv])

if __name__ == "__main__":
    import argparse

    data_env = os.environ.get("LUMA_DATA_DIR")
    data_dir = Path(data_env).expanduser().resolve() if data_env else None
    if data_dir:
        data_dir.mkdir(parents=True, exist_ok=True)
    parser = argparse.ArgumentParser(add_help=False, allow_abbrev=False)
    parser.add_argument("--mode", choices=("artnet", "ma2", "mock"))
    parser.add_argument("--driver", choices=("ma2", "artnet"))
    parser.add_argument("--mock", action="store_true")
    parser.add_argument("--settings", type=Path, default=(data_dir / "settings.json" if data_dir else Path("settings.json")))
    options, remaining = parser.parse_known_args()
    selected = options.mode or options.driver or ("mock" if options.mock else None)
    try:
        from ma2panel.artnet_settings import resolve_runtime_mode
        from ma2panel.safety import read_settings_pair
    except ModuleNotFoundError as exc:
        if selected == "artnet" or exc.name not in ("ma2panel.artnet_settings", "ma2panel.safety"):
            raise
        from ma2panel.bridge import main
        main()
        raise SystemExit(0)
    stored = read_settings_pair(options.settings)[0]
    mode = resolve_runtime_mode(stored, selected)
    if any(arg in remaining for arg in ("--check", "--probe", "--stop")):
        mode = "ma2"
    if mode == "mock" and (Path(__file__).parent / "ma2panel/HALL_TRIAL").exists():
        raise SystemExit("Mock mode is unavailable in HALL_TRIAL")
    if mode == "artnet":
        from ma2panel.artnet_server import run_artnet_server
        if data_dir:
            for flag, name in (("--state", "artnet-state.json"), ("--shows-dir", "artnet-shows")):
                if not any(arg == flag or arg.startswith(flag + "=") for arg in remaining):
                    remaining.extend((flag, str(data_dir / name)))
        run_artnet_server(remaining, settings_path=options.settings)
    else:
        if data_dir and not any(arg == "--config" or arg.startswith("--config=") for arg in remaining):
            config = data_dir / "config.json"
            if not config.exists():
                import shutil
                shutil.copyfile(Path(__file__).parent / "ma2panel/resources/config.example.json", config)
            remaining.extend(("--config", str(config)))
        sys.argv[1:] = [*remaining, "--settings", str(options.settings)] + (["--mock"] if mode == "mock" else [])
        from ma2panel.bridge import main
        main()
