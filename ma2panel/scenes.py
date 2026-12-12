"""Stable panel scene order, independent of the console's pages."""
import re
from uuid import uuid4

from .commands import ActionError


def canonical_exec(value):
    if not isinstance(value, str) or not re.fullmatch(r"\d+\.\d+", value):
        raise ActionError("executor: нужен номер в формате 1.101")
    page, slot = map(int, value.split('.'))
    if page < 1 or slot < 1:
        raise ActionError("executor: номера должны быть положительными")
    return f"{page}.{slot}"


def exec_key(value):
    return tuple(map(int, canonical_exec(value).split('.')))


def ordered_scenes(scenes, migrated):
    result = [
        ({**s, 'exec': None} if s.get('storage') == 'local' or s.get('exec') is None else {**s, 'exec': canonical_exec(s['exec'])})
        for s in scenes
    ]
    return result if migrated else sorted(result, key=lambda s: (1, (0, 0)) if not s.get('exec') else (0, exec_key(s['exec'])))


def identify_scenes(scenes):
    """Give legacy rows a persistent identity without changing their IDs."""
    seen = set()
    result = []
    for row in scenes:
        identity = row.get("identity")
        if not isinstance(identity, str) or not re.fullmatch(r"[0-9a-f]{32}", identity) or identity in seen:
            identity = uuid4().hex
        seen.add(identity)
        result.append({**row, "identity": identity})
    return result


def new_scene(ex, label):
    identity = uuid4().hex
    return {"id": f"s-{identity}", "identity": identity, "exec": ex, "label": label}


def new_local_scene(label, snapshot, *, kind="scene", color=None):
    identity = uuid4().hex
    entry = {
        "id": f"local-{identity[:12]}",
        "identity": identity,
        "exec": None,
        "label": label,
        "kind": kind if kind in ("scene", "layer") else "scene",
        "storage": "local",
        "snapshot": snapshot,
        "named": True,
    }
    if color:
        entry["color"] = color
    return entry


def merge_scenes(existing, incoming):
    result = ordered_scenes(existing, True)
    index = {s['exec']: i for i, s in enumerate(result) if s.get('exec')}
    normalized = {}
    for item in incoming:
        if len(item) == 3:
            ex, label, meta = item
        else:
            ex, label = item
            meta = {}
        normalized[canonical_exec(ex)] = (label, dict(meta or {}))
    added = 0
    for ex, (label, meta) in sorted(normalized.items(), key=lambda item: exec_key(item[0])):
        if ex in index:
            i = index[ex]
            updated = {**result[i], 'label': label}
            if meta.get('source') and not updated.get('source'):
                updated['source'] = meta['source']
            if meta.get('kind') == 'chaser' and updated.get('kind') in (None, '', 'scene'):
                updated['kind'] = 'chaser'
            result[i] = updated
        else:
            index[ex] = len(result)
            entry = new_scene(ex, label)
            if meta.get('source'):
                entry['source'] = meta['source']
            if meta.get('kind'):
                entry['kind'] = meta['kind']
            result.append(entry)
            added += 1
    return result, added


VALID_EXEC_SLOTS = (*range(1, 91), *range(101, 191), *range(201, 221))


def slot_candidates(mode, allowed, occupied, page=None):
    occupied = {canonical_exec(ex) for ex in occupied}
    if mode == 'full':
        target_page = page if page is not None else 1
        pool = {f'{target_page}.{n}' for n in VALID_EXEC_SLOTS}
    elif mode == 'store':
        pool = {canonical_exec(ex) for ex in allowed}
        if page is not None:
            pool = {ex for ex in pool if int(ex.split('.')[0]) == page}
    else:
        pool = set()
    return sorted(pool - occupied, key=exec_key)
