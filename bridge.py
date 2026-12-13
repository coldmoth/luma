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

    parser = argparse.ArgumentParser(add_help=False, allow_abbrev=False)
    parser.add_argument("--driver", choices=("ma2", "artnet"), default="ma2")
    options, remaining = parser.parse_known_args()
    if options.driver == "artnet":
        from ma2panel.artnet_server import run_artnet_server
        run_artnet_server(remaining)
    else:
        sys.argv[1:] = remaining
        from ma2panel.bridge import main
        main()
