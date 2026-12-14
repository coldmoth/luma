"""Portable .luma.json show library, Anzhee .pro upload parsing, and LAN URL helpers."""
from __future__ import annotations

from contextlib import suppress
import json
from pathlib import Path
import re
import socket
import tempfile
import uuid

from .anzhee_import import parse_anzhee_show


SAFE_NAME_RE = re.compile(r"^[A-Za-z0-9А-Яа-яЁё _.\-()]+$")


def default_empty_plan(show_name: str = "LUMA Art-Net") -> dict:
    """Minimal valid plan so standalone Art-Net mode can boot without CLI arguments."""
    return {
        "show_name": show_name,
        "hall": {"w": 18, "d": 24, "stage": "top", "stageDepth": 4},
        "fixtures": [],
        "dmx_map": {},
        "groups": [],
        "scenes": [],
        "scene_fade": 1.0,
    }


def sanitize_show_name(name: str) -> str:
    clean = str(name or "").strip()
    if clean.endswith(".luma.json"):
        clean = clean[:-10]
    elif clean.endswith(".json"):
        clean = clean[:-5]
    elif clean.endswith(".pro"):
        clean = clean[:-4]
    clean = clean.strip()
    if not clean or "/" in clean or "\\" in clean or ".." in clean or len(clean) > 80:
        raise ValueError("Invalid show name")
    if not SAFE_NAME_RE.match(clean):
        clean = re.sub(r"[^A-Za-z0-9А-Яа-яЁё _.\-()]+", "_", clean).strip(" ._")
    if not clean:
        raise ValueError("Invalid show name")
    return clean


def _show_path(shows_dir: Path, name: str) -> Path:
    safe = sanitize_show_name(name)
    root = shows_dir.resolve()
    target = (root / f"{safe}.luma.json").resolve()
    if target.parent != root:
        raise ValueError("Invalid show path")
    return target


def list_saved_shows(shows_dir: Path) -> list[dict]:
    if not shows_dir.is_dir():
        return []
    items = []
    for path in sorted(shows_dir.glob("*.luma.json")):
        try:
            data = json.loads(path.read_text(encoding="utf-8"))
            stat = path.stat()
            items.append({
                "name": path.name[:-10],
                "show_name": data.get("show_name") or path.name[:-10],
                "fixtures": len(data.get("fixtures") or []),
                "scenes": len(data.get("scenes") or []),
                "groups": len(data.get("groups") or []),
                "updated_at": stat.st_mtime,
            })
        except (OSError, ValueError, TypeError):
            continue
    return items


def save_portable_show(shows_dir: Path, name: str, data: dict, *, overwrite: bool = True) -> Path:
    shows_dir.mkdir(parents=True, exist_ok=True)
    target = _show_path(shows_dir, name)
    payload = dict(data)
    payload["format"] = "luma.show.v1"
    payload["show_name"] = sanitize_show_name(name)
    encoded = json.dumps(payload, ensure_ascii=False, indent=2, allow_nan=False) + "\n"
    if not overwrite:
        with target.open("x", encoding="utf-8") as fh:
            fh.write(encoded)
        return target
    temp = target.with_name(f".{target.name}.{uuid.uuid4().hex}.tmp")
    try:
        temp.write_text(encoded, encoding="utf-8")
        temp.replace(target)
    finally:
        temp.unlink(missing_ok=True)
    return target


def load_portable_show(shows_dir: Path, name: str) -> dict:
    target = _show_path(shows_dir, name)
    if not target.is_file():
        raise FileNotFoundError(f"Show not found: {name}")
    return json.loads(target.read_text(encoding="utf-8-sig"))


def delete_portable_show(shows_dir: Path, name: str) -> bool:
    target = _show_path(shows_dir, name)
    if not target.is_file():
        return False
    target.unlink()
    return True


def parse_anzhee_bytes(raw: bytes, filename: str = "show.pro", *, max_scenes: int = 24) -> dict:
    if not raw or len(raw) > 50 * 1024 * 1024:
        raise ValueError("Empty or oversized Anzhee .pro archive")
    stem = sanitize_show_name(Path(filename).name)
    with tempfile.NamedTemporaryFile(prefix="luma-anzhee-", suffix=".pro", delete=True) as tmp:
        tmp.write(raw)
        tmp.flush()
        plan = parse_anzhee_show(Path(tmp.name), max_scenes=max_scenes)
    plan["show_name"] = stem
    return plan


def discover_lan_urls(port: int, path: str = "/luma/") -> dict:
    """Detect local LAN IPv4 addresses so tablets on Wi-Fi can scan a QR code."""
    found: list[str] = []

    def add(ip: str):
        if not ip or ip.startswith("127.") or ip == "0.0.0.0" or ip.startswith("169.254."):
            return
        if ip not in found:
            found.append(ip)

    with suppress(OSError):
        with socket.socket(socket.AF_INET, socket.SOCK_DGRAM) as probe:
            probe.connect(("192.0.2.1", 80))
            add(probe.getsockname()[0])

    with suppress(OSError):
        for info in socket.getaddrinfo(socket.gethostname(), None, socket.AF_INET):
            add(info[4][0])

    urls = [f"http://{ip}:{port}{path}" for ip in found]
    fallback = f"http://127.0.0.1:{port}{path}"
    return {
        "ips": found,
        "port": port,
        "urls": urls,
        "primary_url": urls[0] if urls else fallback,
    }
