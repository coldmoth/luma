"""Registry for importing and exporting standalone lighting show formats."""
from __future__ import annotations

from abc import ABC, abstractmethod
from dataclasses import dataclass
import io
import json
from pathlib import Path
import tarfile

from .anzhee_export import export_anzhee_show
from .artnet_shows import parse_anzhee_bytes


@dataclass(frozen=True)
class ShowAdapter(ABC):
    id: str
    label: str
    extensions: tuple[str, ...]
    can_import: bool
    can_export: bool

    @abstractmethod
    def import_bytes(self, raw: bytes, filename: str, **options) -> dict:
        raise NotImplementedError

    @abstractmethod
    def export_bytes(self, plan: dict, *, source_path: Path | None = None, **options) -> tuple[bytes, dict]:
        raise NotImplementedError

    def check_export(self, plan: dict, *, source_path: Path | None = None) -> tuple[bool, str | None]:
        return (True, None) if self.can_export else (False, "export_unsupported")


class _LumaAdapter(ShowAdapter):
    def import_bytes(self, raw, filename, **options):
        plan = json.loads(raw.decode("utf-8-sig"))
        if not isinstance(plan, dict) or not isinstance(plan.get("fixtures"), list):
            raise ValueError("Invalid .luma.json show file")
        return plan

    def export_bytes(self, plan, *, source_path=None, **options):
        raw = json.dumps({**plan, "format": "luma.show.v1"}, ensure_ascii=False, allow_nan=False)
        return raw.encode("utf-8"), {}


class _AnzheeAdapter(ShowAdapter):
    def import_bytes(self, raw, filename, **options):
        return parse_anzhee_bytes(raw, filename, max_scenes=options.get("max_scenes"))

    def export_bytes(self, plan, *, source_path=None, **options):
        available, reason = self.check_export(plan, source_path=source_path)
        if not available:
            raise ValueError(reason)
        return export_anzhee_show(plan, source_path if source_path and Path(source_path).is_file() else None)

    def check_export(self, plan, *, source_path=None):
        return (True, None) if (source_path is not None and Path(source_path).is_file()) or plan.get("fixtures") else (False, "empty_patch")


_ADAPTERS: dict[str, ShowAdapter] = {}


def register_adapter(adapter: ShowAdapter) -> None:
    _ADAPTERS[adapter.id] = adapter


def get_adapter(adapter_id: str) -> ShowAdapter:
    try:
        return _ADAPTERS[adapter_id]
    except KeyError:
        raise ValueError(f"Unknown show format: {adapter_id}") from None


def list_adapters() -> list[ShowAdapter]:
    return list(_ADAPTERS.values())


def detect_adapter(filename: str, raw: bytes | None = None) -> ShowAdapter:
    name = filename.lower()
    if name.endswith(".tar"):
        return get_adapter("anzhee")
    for adapter in list_adapters():
        if adapter.can_import and name.endswith(adapter.extensions):
            return adapter
    if raw:
        prefix = raw.removeprefix(b"\xef\xbb\xbf").lstrip()
        if prefix.startswith((b"{", b"[")):
            return get_adapter("luma")
        try:
            with tarfile.open(fileobj=io.BytesIO(raw), mode="r:*"):
                return get_adapter("anzhee")
        except (tarfile.TarError, OSError, EOFError):
            pass
    raise ValueError("Unrecognized show format")


register_adapter(_LumaAdapter("luma", "LUMA (.luma.json)", (".luma.json", ".json"), True, True))
register_adapter(_AnzheeAdapter("anzhee", "Anzhee Eventure (.pro)", (".pro",), True, True))
