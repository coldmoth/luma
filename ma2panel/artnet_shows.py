"""Portable .luma.json show library, Anzhee .pro upload parsing, and LAN URL helpers."""
from __future__ import annotations

from contextlib import suppress
import io
import json
from pathlib import Path
import re
import socket
import tarfile
import uuid

from .anzhee_import import _parse_anzhee_archive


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


def _source_path(shows_dir: Path, show_name: str, adapter_id: str, ext: str = ".pro") -> Path:
    if not re.fullmatch(r"[a-z0-9][a-z0-9_-]*", adapter_id) or not re.fullmatch(r"\.[a-z0-9]+", ext):
        raise ValueError("Invalid source archive format")
    root = Path(shows_dir).resolve() / "_sources"
    target = root / f"{sanitize_show_name(show_name)}.{adapter_id}{ext}"
    if root.is_symlink() or target.is_symlink():
        raise ValueError("Invalid source archive path")
    return target


def save_show_source(shows_dir: Path, show_name: str, adapter_id: str,
                     raw_bytes: bytes, ext: str = ".pro", *, ephemeral: bool = False) -> Path:
    target = _source_path(shows_dir, show_name, adapter_id, ext)
    if ephemeral:
        target = target.with_name(f".active-{uuid.uuid4().hex}.{adapter_id}{ext}")
    target.parent.mkdir(parents=True, exist_ok=True)
    temp = target.with_name(f".{target.name}.{uuid.uuid4().hex}.tmp")
    try:
        temp.write_bytes(raw_bytes)
        temp.replace(target)
    finally:
        temp.unlink(missing_ok=True)
    return target


def find_show_source(shows_dir: Path, show_name: str, plan=None, adapter_id: str = "anzhee") -> Path | None:
    try:
        path = _source_path(shows_dir, show_name, adapter_id)
    except ValueError:
        return None
    if plan is not None:
        source = plan.get("source")
        if not isinstance(source, dict) or source.get("adapter") != adapter_id:
            return None
        source_file = source.get("source_file", path.name)
        if source_file != path.name:
            if not isinstance(source_file, str) or not re.fullmatch(
                rf"\.active-[0-9a-f]{{32}}\.{re.escape(adapter_id)}\.[a-z0-9]+", source_file
            ):
                return None
            path = path.parent / source_file
            if path.is_symlink():
                return None
    return path if path.is_file() else None


def copy_show_source(shows_dir: Path, old_name: str, new_name: str,
                     adapter_id: str = "anzhee", *, plan=None) -> Path | None:
    source = find_show_source(shows_dir, old_name, plan=plan, adapter_id=adapter_id)
    if source is None or source == _source_path(shows_dir, new_name, adapter_id):
        return source
    return save_show_source(shows_dir, new_name, adapter_id, source.read_bytes())


def delete_show_sources(shows_dir: Path, show_name: str) -> None:
    safe = sanitize_show_name(show_name)
    root = Path(shows_dir).resolve() / "_sources"
    if root.is_symlink() or not root.is_dir():
        return
    for target in root.iterdir():
        suffix = target.name.removeprefix(safe + ".")
        if target.name.startswith(safe + ".") and re.fullmatch(r"[a-z0-9][a-z0-9_-]*\.[a-z0-9]+", suffix):
            if target.is_file() or target.is_symlink():
                target.unlink(missing_ok=True)


def delete_portable_show(shows_dir: Path, name: str) -> bool:
    target = _show_path(shows_dir, name)
    if not target.is_file():
        return False
    delete_show_sources(shows_dir, name)
    target.unlink()
    return True


def parse_anzhee_bytes(raw: bytes, filename: str = "show.pro", *, max_scenes: int | None = None) -> dict:
    if not raw or len(raw) > 50 * 1024 * 1024:
        raise ValueError("Empty or oversized Anzhee .pro archive")
    filename = Path(filename).name
    stem = sanitize_show_name(filename if not filename.lower().endswith((".pro", ".tar")) else filename[:-4])
    with tarfile.open(fileobj=io.BytesIO(raw), mode="r:*") as archive:
        plan = _parse_anzhee_archive(archive, filename, max_scenes)
    plan["show_name"] = stem
    return plan


from .network import discover_lan_urls
