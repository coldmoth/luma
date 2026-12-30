"""Read an Anzhee Eventure show without extracting archive members to disk."""
from __future__ import annotations

import argparse
import json
import math
from pathlib import Path
import re
import tarfile


RGB = ("red", "green", "blue")
ROLES = set("dimmer dimmer2 red green blue white amber uv cct saturation color shutter strobe focus zoom pan tilt".split())
PARAMS = {"dimmer": "Dimmer", "red": "ColorRGB1", "shutter": "Shutter",
          "focus": "Focus", "zoom": "Zoom", "pan": "Pan", "tilt": "Tilt"}


def _channels(lib, key):
    modes = lib["mode"]
    mode = next((m for m in modes if str(key) in (str(m.get("seqno")), str(m.get("id")))), None)
    if mode is None:
        if not 1 <= int(key) <= len(modes):
            raise ValueError(f"Unknown mode {key}")
        mode = modes[int(key) - 1]
    count = int(mode.get("count", len(mode["channel"])))
    if not 1 <= count <= 512:
        raise ValueError(f"Invalid channel count {count}")
    attrs = {int(offset): str(lib["attribute"][str(attr)]["control"][0])
             for attr, offset in mode["channel"]}
    channels = []
    for offset in range(1, count + 1):
        name = attrs.get(offset, "Other")
        role = name.casefold()
        if role in ("col_matching", "colour_mode"):
            role = "color"
        channels.append({"offset": offset, "name": name, "role": role if role in ROLES else "other"})
    return str(mode.get("name", key)), channels


def _patch(match, libraries):
    fixtures, dmx_map = {}, {}
    for digest, modes in match.items():
        lib = libraries[digest]
        base = lib["base"]
        factory = base.get("factory", "")
        model = f"{factory} {base['devname']}".strip()
        for key, rows in modes.items():
            mode, channels = _channels(lib, key)
            offsets = {}
            for channel in channels:
                offsets.setdefault(channel["role"], channel["offset"])
            rgb = all(c in offsets for c in RGB)
            params = [name for role, name in PARAMS.items()
                      if (rgb if role == "red" else role in offsets)]
            dmx_map[model] = dict(dim=offsets.get("dimmer"), r=offsets.get("red"),
                                  g=offsets.get("green"), b=offsets.get("blue"), has=params)
            for fid, start, label, *_ in rows:
                universe, address = divmod(start, 512)
                if start < 0 or address + len(channels) > 512 or fid in fixtures:
                    raise ValueError(f"Invalid patch for fixture {fid}")
                fixtures[fid] = dict(
                    id=fid, label=f"{label or base['devname']} #{fid}", type=model,
                    factory=factory, mode=mode, universe=universe + 1, address=address + 1,
                    channel_count=len(channels), channels=channels, x=0.5, y=0.5, rot=0,
                    color="rgb" if rgb else "none", moves="pan" in offsets or "tilt" in offsets,
                    params=params,
                )
    return fixtures, dmx_map


def _layout(rows, fixtures):
    positions, groups = {}, []
    for row in rows:
        if not isinstance(row, list) or len(row) < 3 or type(row[0]) is not int:
            continue
        if len(row) > 13 and row[12] == "group" and isinstance(row[13], dict):
            ids = sorted(row[13], key=row[13].get)
            groups.append(dict(id=f"anzhee-group-{row[0]}", label=row[7] or f"Group {row[0]}",
                               fixtures=[int(i) for i in ids if int(i) in fixtures],
                               color=f"#{int(row[8] or 0) & 0xffffff:06x}"))
        elif row[0] in fixtures:
            positions[row[0]] = row[1:3]
    for index, axis in enumerate(("x", "y")):
        values = [p[index] for p in positions.values()]
        if values and min(values) != max(values):
            low, high = min(values), max(values)
            for fid, pos in positions.items():
                fixtures[fid][axis] = 0.1 + 0.8 * ((pos[index] - low) / (high - low))
    return groups


def _byte(value):
    raw = value - 100000 if value >= 100000 else value
    return round(max(0, min(65535, raw)) * 255 / 65535)


def _decode(rows, fixtures):
    dmx, snapshot = {}, {}
    for row in rows:
        if not isinstance(row, list) or len(row) < 5:
            continue
        fid, _, _, active, *values = row
        if type(fid) is not int or any(type(v) is not int and
                                      (type(v) is not float or not math.isfinite(v)) for v in values):
            continue
        if fid not in fixtures or (active is not True and not any(v >= 100000 for v in values)):
            continue
        channels = fixtures[fid]["channels"]
        data = [_byte(v) for v in values[:len(channels)]]
        data.extend([0] * (len(channels) - len(data)))
        dmx[str(fid)] = data
        levels = {}
        for channel, value in zip(channels, data):
            levels.setdefault(channel["role"], value)
        snap = {key: round(levels[role] * 100 / 255)
                for role, key in (("dimmer", "dim"), ("white", "w"), ("focus", "focus"),
                                  ("shutter", "strobe"), ("strobe", "strobe")) if role in levels}
        if all(c in levels for c in RGB):
            snap["rgb"] = [levels[c] for c in RGB]
        snapshot[str(fid)] = snap
    return dmx, snapshot


def _fade(timing):
    if isinstance(timing, dict):
        times = [row for group in timing.values() for row in group.get("time", []) if len(row) >= 4]
        timing = max((row[1] or row[3] for row in times), default=1000)
    return min(10.0, max(0.0, timing / 1000)) if isinstance(timing, (int, float)) else 1.0


def _bounded(value, low, high, default):
    try:
        value = float(value)
    except (TypeError, ValueError, OverflowError):
        return default
    return min(high, max(low, value)) if math.isfinite(value) else default


def _step_items(step, fixtures):
    rows = step.get("light") if isinstance(step, dict) else None
    _, snapshot = _decode(rows, fixtures) if isinstance(rows, list) else ({}, {})
    items = []
    for fid, snap in snapshot.items():
        if snap:
            if "rgb" in snap:
                snap["rgb"] = [v * 100 / 255 for v in snap["rgb"]]
            items.append({"ids": [int(fid)], **snap})
    return items


def _step_effect(data, fixtures):
    steps = []
    for index, step in enumerate(data["cues"], 1):
        items = _step_items(step, fixtures)
        if items:
            steps.append({"label": f"#{index}", "items": items})
        if len(steps) == 64:
            break
    if len(steps) < 2:
        return None
    # Eventure stores a fraction. Accept percentage values from other .pro writers.
    fade = _bounded(data.get("fade"), 0.0, 100.0, 0.0)
    return dict(type="step_chaser", steps=steps, direction="forward",
                step_fade=fade * 100 if fade <= 1 else fade,
                speed_mult=_bounded(data.get("speed"), 0.0625, 16.0, 1.0))


def _scenes(read, fixtures, limit):
    slots = sorted((r[0], r[1]) for r in read("Playback.info", []) if isinstance(r, list)
                   and len(r) >= 2 and type(r[0]) is int and r[0] >= 0)
    rows = [r for page in read("cue.json", {}).values() if isinstance(page, list)
            for r in page if isinstance(r, list) and len(r) >= 3 and isinstance(r[2], str)]
    names = {r[0]: r[2] for r in rows if r[2].strip().casefold() not in ("", "new cue", "new chase")}
    first_slot = {cid: slot for slot, cid in reversed(slots)}
    candidates = [cid for slot, cid in slots if slot < 10] + list(names) + [r[0] for r in rows]
    candidates.extend(cid for slot, cid in slots if slot >= 10)
    scenes, seen = [], set()
    for cid in dict.fromkeys(candidates):
        if type(limit) is int and limit > 0 and len(scenes) >= limit:
            break
        data = read(f"cue/{cid}", {})
        cue = data.get("cue") or {}
        slot = first_slot.get(cid)
        identity = f"anzhee-cue-{cid}"
        scene = dict(id=identity, identity=identity, storage="local", exec=None, source_cue_id=cid,
                     playback_slot=slot, fade_s=_fade(cue.get("proptime")))
        raw_name = data.get("name")
        name = names.get(cid) or (raw_name if isinstance(raw_name, str) and raw_name.strip().casefold() not in ("", "new cue", "new chase") else None)
        position = f"П{slot // 10 + 1} Ф{slot % 10 + 1}" if slot is not None else f"#{cid}"
        if isinstance(data.get("cues"), list) and data["cues"]:
            effect = _step_effect(data, fixtures)
            if effect is not None:
                label = name or f"Чейзер {position}"
                scenes.append(dict(scene, kind="chaser", label=label, effect=effect))
            continue
        dmx, snapshot = _decode(cue.get("light") or [], fixtures)
        signature = tuple(sorted((k, bytes(v)) for k, v in dmx.items()))
        if not dmx or (not name and signature in seen):
            continue
        seen.add(signature)
        scenes.append(dict(scene, kind="scene", label=name or (position if slot is not None else f"Сцена {position}"),
                           snapshot=snapshot, dmx_channels=dmx))
    return scenes


def _archive_reader(archive):
    members = {str(Path(m.name)): m for m in archive if m.isfile()}

    total_bytes = 0

    def read(name, default=None):
        nonlocal total_bytes
        if name not in members:
            if default is None:
                raise ValueError(f"Missing {name}")
            return default
        member = members[name]
        if member.size > 16 * 1024 * 1024:
            raise ValueError(f"Archive member {name} exceeds size limit")
        total_bytes += member.size
        if total_bytes > 64 * 1024 * 1024:
            raise ValueError("Archive extracted content exceeds size limit")
        with archive.extractfile(member) as stream:
            return json.load(stream)

    return members, read


def _archive_patch(members, read):
    libraries = {Path(n).name: read(n) for n in members if re.fullmatch("[0-9a-f]{32}", Path(n).name)}
    return _patch(read("match.info"), libraries)


def _parse_anzhee_archive(archive, filename, max_scenes):
    members, read = _archive_reader(archive)
    fixtures, dmx_map = _archive_patch(members, read)
    groups = _layout(read("light.info", []), fixtures)
    layout = read("lightLayout.info", [])
    metadata = next((row for row in layout if isinstance(row, dict) and "luma_positions" in row), {}) if isinstance(layout, list) else {}
    for fid, values in metadata.get("luma_positions", {}).items():
        if int(fid) in fixtures and isinstance(values, list) and len(values) == 3:
            fixtures[int(fid)].update(zip(("x", "y", "rot"), values))
    for fid, label in metadata.get("luma_labels", {}).items():
        if int(fid) in fixtures and isinstance(label, str):
            fixtures[int(fid)]["label"] = label
    return dict(show_name=Path(filename).stem, hall=metadata.get("luma_hall") or dict(w=18, d=24, stage="top", stageDepth=4),
                fixtures=[fixtures[i] for i in sorted(fixtures)], dmx_map=dmx_map,
                groups=groups,
                scenes=_scenes(read, fixtures, max_scenes),
                source={"adapter": "anzhee", "filename": filename})


def parse_anzhee_show(pro_path: str | Path, *, max_scenes: int | None = None) -> dict:
    path = Path(pro_path)
    with tarfile.open(path, "r:*") as archive:
        return _parse_anzhee_archive(archive, path.name, max_scenes)


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("show", type=Path)
    parser.add_argument("--out", type=Path)
    parser.add_argument("--max-scenes", type=int, default=None)
    args = parser.parse_args()
    if args.out and args.out.exists() and args.out.samefile(args.show):
        parser.error("Output must differ from the source show")
    plan = parse_anzhee_show(args.show, max_scenes=args.max_scenes)
    data = json.dumps(plan, ensure_ascii=False, indent=2)
    if args.out:
        args.out.write_text(data + "\n", encoding="utf-8")
    else:
        print(data)


if __name__ == "__main__":
    main()
