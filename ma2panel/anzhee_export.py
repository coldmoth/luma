"""Write LUMA scenes into a copy of an Anzhee Eventure show archive."""
from __future__ import annotations

from copy import copy
from hashlib import md5
import io
import json
from pathlib import Path
import re
import tarfile

from .anzhee_import import _archive_patch, _archive_reader, _bounded, _byte, _fade, _step_items
from .artnet_driver import _patch
from .artnet_effects import _eval_step_payload, validate_effect


def _static_frames(scene, patch):
    raw = scene.get("dmx_channels") or {}
    if raw:
        return {str(fid): data for fid, data in raw.items()
                if int(fid) in patch and len(data) == len(patch[int(fid)][2])}
    items = []
    for fid, values in (scene.get("snapshot") or {}).items():
        item = {**values, "ids": [int(fid)]}
        if item.get("rgb") is not None:
            item["rgb"] = [v * 100 / 255 for v in item["rgb"]]
        items.append(item)
    return _step_frames({"items": items}, patch)


def _step_frames(step, patch):
    items = [{**item, "shutter": item["strobe"]}
             if "strobe" in item and "shutter" not in item else item for item in step["items"]]
    return {fid: data for fid, data in _eval_step_payload({"items": items}, patch).items()
            if any(v is not None for v in data)}


def _light_rows(frames, original):
    previous = {str(row[0]): row for row in original if isinstance(row, list) and len(row) >= 4}
    rows = []
    # Keep Eventure's selection indices and existing 16-bit values when they match.
    for index, (fid, data) in enumerate(frames.items()):
        row = previous.get(fid, [int(fid), index, index, True])
        old = row[4:]
        values = []
        for channel, value in enumerate(data):
            if value is None:
                values.append(old[channel] if channel < len(old) else 0)
            elif channel < len(old) and _byte(old[channel]) == value:
                values.append(old[channel])
            else:
                values.append(100000 + round(_bounded(value, 0, 255, 0) * 257))
        rows.append([*row[:3], True, *values])
    rows.extend(row for fid, row in previous.items()
                if fid not in frames and row[3] is not True and not any(v >= 100000 for v in row[4:]))
    return rows


def _proptime(old, fade_s, frames):
    if old is not None and _fade(old) == fade_s:
        return old
    ms = round(fade_s * 1000)
    if isinstance(old, dict) and any(group.get("time") for group in old.values()):
        timing = {}
        for key, group in old.items():
            rows = [list(row) for row in group.get("time", [])]
            for row in rows:
                if len(row) >= 4:
                    row[1] = row[3] = ms
                if len(row) >= 7:
                    row[6] = ms
            timing[key] = {**group, "time": rows}
        return timing
    if isinstance(old, (int, float)):
        return ms
    return {str(fid): {"light": [int(fid)], "time": [[0, ms, 0, ms, 0, 0, ms]]}
            for fid in frames}


def _cue_body(original, frames, fade_s):
    return {"manual": False, "mode": 1, "pix": 0, "sysfun": [], **original,
            "light": _light_rows(frames, original.get("light", [])),
            "proptime": _proptime(original.get("proptime"), fade_s, frames)}


def _chaser_bodies(effect, scenes, patch, fixtures, old_steps, fade_s):
    if "source_scene_ids" in effect:
        frames = []
        for sid in effect["source_scene_ids"]:
            source = scenes[sid]
            if source.get("effect") or source.get("effects"):
                raise ValueError(f"source scene {sid!r} contains effects")
            frames.append(_static_frames(source, patch))
        items = [None] * len(frames)
    else:
        items = [step["items"] for step in effect["steps"]]
        frames = [_step_frames(step, patch) for step in effect["steps"]]

    if not 2 <= len(frames) <= 64 or not all(frames):
        raise ValueError("step chaser requires 2..64 steps with fixtures in the base Eventure patch")
    old_steps = [step for step in old_steps if _step_items(step, fixtures)]
    bodies = []
    for i, frame in enumerate(frames):
        old = old_steps[i] if i < len(old_steps) else {}
        old_items = _step_items(old, fixtures)
        if old_items and items[i] is not None:
            old_frame = _step_frames({"items": old_items}, patch)
            frame = {fid: [None if value == previous else value for value, previous in
                           zip(channels, old_frame.get(fid, [None] * len(channels)))]
                     for fid, channels in frame.items()}
        body = _cue_body(old, frame, fade_s)
        if old:
            if "proptime" in old:
                body["proptime"] = old["proptime"]
            if items[i] == old_items:
                body["light"] = old["light"]
        bodies.append(body)
    if effect["direction"] == "backward":
        return bodies[:1] + bodies[:0:-1]
    if effect["direction"] == "bounce":
        return bodies + bodies[-2:0:-1]
    return bodies


def _build_cue(scene, original, cid, scenes, patch, fixtures):
    effect = scene.get("effect")
    if scene.get("effects"):
        raise ValueError("layered effects are unsupported")
    fade_s = _bounded(scene.get("fade_s"), 0.0, 10.0, 1.0)
    cue = {"abflash": False, "cycle": False, "fade": 0, "leave": 3, "paramfun": False,
           "picture": "", "playMode": 1, "preset": 2, "pushMode": 1, "release": True,
           "speed": 1, "speedfun": False, "type": 0, "no": cid + 1, **original,
           "name": scene.get("label") or f"Cue {cid}"}
    body = original.get("cue") or {}
    if effect is not None:
        if effect.get("type") != "step_chaser":
            raise ValueError(f"unsupported procedural effect: {effect.get('type')}")
        effect = validate_effect(effect, patch, scenes)
        steps = _chaser_bodies(effect, scenes, patch, fixtures, original.get("cues") or [], fade_s)
        if len(steps) > 64:
            raise ValueError("bounce requires more than 64 Eventure steps")
        timing_frames = {str(row[0]): [] for row in steps[0]["light"]}
        cue.update(cues=steps, cycle=True, speed=effect["speed_mult"], fade=effect["step_fade"] / 100,
                   cue={**steps[0], **body, "light": steps[0]["light"],
                        "proptime": _proptime(body.get("proptime"), fade_s, timing_frames)})
    else:
        if scene.get("kind", "scene") != "scene":
            raise ValueError(f"unsupported scene kind: {scene.get('kind')}")
        frames = _static_frames(scene, patch)
        if not frames:
            raise ValueError("no fixtures in the base Eventure patch")
        cue.update(cue=_cue_body(body, frames, fade_s), cues=[], cycle=False)
    return cue


def _label_cue(index, cid, cue):
    found = False
    for page in index.values():
        if isinstance(page, list):
            for row in page:
                if isinstance(row, list) and len(row) >= 3 and row[0] == cid:
                    row[2] = cue["name"]
                    found = True
    if not found:
        page = index.setdefault("0", [])
        order = max((row[1] for row in page if isinstance(row, list) and len(row) >= 2
                     and type(row[1]) is int), default=-1) + 1
        page.append([cid, order, cue["name"], cue["picture"], cue["type"]])


def _encode(data):
    return json.dumps(data, ensure_ascii=False, allow_nan=False, separators=(",", ":")).encode("utf-8")


def _write_archive(base, replacements):
    output = io.BytesIO()
    with tarfile.open(fileobj=output, mode="w", format=tarfile.GNU_FORMAT) as archive:
        for member in base.getmembers():
            name = str(Path(member.name))
            info = copy(member)
            info.name = "." if name == "." else "./" + name
            info.uid = info.gid = 0
            info.uname = info.gname = "root"
            if member.isdir():
                info.mode = 0o755
            elif member.issym():
                info.mode = 0o777
            else:
                info.mode = 0o644
            if name in replacements and member.isfile():
                raw = replacements.pop(name)
                info.size = len(raw)
                archive.addfile(info, io.BytesIO(raw))
            elif member.isfile():
                with base.extractfile(member) as stream:
                    archive.addfile(info, stream)
            else:
                archive.addfile(info)
        for name, raw in replacements.items():
            info = tarfile.TarInfo("./" + name)
            info.uid = info.gid = 0
            info.uname = info.gname = "root"
            info.mode = 0o644
            info.size = len(raw)
            archive.addfile(info, io.BytesIO(raw))
    return output.getvalue()


def _prepare_export(plan, base):
    members, read = _archive_reader(base)
    fixtures, _ = _archive_patch(members, read)
    patch = {fid: _patch(fixture) for fid, fixture in fixtures.items()}
    cue_ids = {int(name.split("/")[1]): name for name in members if re.fullmatch(r"cue/\d+", name)}
    next_cid = max(cue_ids, default=-1) + 1
    playback = read("Playback.info", [])
    slots = {}
    occupied_pages = set()
    for row in playback:
        if isinstance(row, list) and len(row) >= 2 and type(row[0]) is int and row[0] >= 0:
            slot, cid = row[:2]
            occupied_pages.add(slot // 10)
            slots[cid] = min(slot, slots.get(cid, slot))
    slot = 0
    index = read("cue.json", {})
    hashes = read("cue.info", {})
    scenes = {str(scene["id"]): scene for scene in plan.get("scenes", [])}
    replacements = {}
    report = dict(updated=[], added=[], skipped=[], warnings=[], target_page=None)
    for scene in scenes.values():
        entry = {"id": scene["id"], "label": scene.get("label") or str(scene["id"])}
        source_id = scene.get("source_cue_id")
        if isinstance(source_id, str) and source_id.isdecimal():
            source_id = int(source_id)
        source_name = cue_ids.get(source_id)
        if source_name in replacements:
            source_name = None
        cid = source_id if source_name else next_cid
        try:
            cue = _build_cue(scene, read(source_name) if source_name else {}, cid, scenes, patch, fixtures)
        except (ValueError, KeyError) as exc:
            reason = exc.args[0] if isinstance(exc, ValueError) else f"unknown source scene {exc}"
            report["skipped"].append(dict(entry, reason=reason))
            report["warnings"].append(f"{entry['label']}: {reason}")
            continue
        if (scene.get("effect") or {}).get("direction") == "random":
            report["warnings"].append(f"{entry['label']}: Eventure will play the steps in forward order")
        if source_name:
            item_slot = slots.get(cid)
        else:
            while slot // 10 in occupied_pages:
                slot = (slot // 10 + 1) * 10
            item_slot = slot
            playback.append([item_slot, cid])
            slot += 1
            next_cid += 1
            if report["target_page"] is None:
                report["target_page"] = item_slot // 10 + 1
        name = source_name or f"cue/{cid}"
        raw = _encode(cue)
        replacements[name] = raw
        hashes[name] = md5(raw, usedforsecurity=False).hexdigest()
        _label_cue(index, cid, cue)
        report["updated" if source_name else "added"].append(dict(
            entry, cue_id=cid, slot=item_slot, page=item_slot // 10 + 1 if item_slot is not None else None,
            fader=item_slot % 10 + 1 if item_slot is not None else None,
            kind="chaser" if scene.get("effect") else "scene"))
    if report["added"]:
        replacements["Playback.info"] = _encode(playback)
    if replacements:
        replacements.update({"cue.json": _encode(index), "cue.info": _encode(hashes)})
    return replacements, report


def _synthetic_base(plan):
    files = {"Playback.info": [{"page": 0, "ver": 1000}], "cue.json": {}, "cue.info": {},
             "match.info": {}, "hash.info": {"version": ""}, "light.info": [],
             "lightLayout.info": [], "pickerColor.info": [], "projectconfig.json": {},
             "sysfun.json": {}, "viewwin.json": {}}
    layouts = {}
    labels = {}
    for fixture in plan.get("fixtures", []):
        model = fixture.get("type", "Fixture")
        factory = fixture.get("factory", "")
        devname = model.removeprefix(factory + " ") if factory else model
        channels = fixture.get("channels") or []
        if not channels:
            mapping = plan.get("dmx_map", {}).get(model, {})
            roles = {mapping.get(key): role for key, role in (("dim", "dimmer"), ("r", "red"), ("g", "green"), ("b", "blue")) if mapping.get(key)}
            count = fixture.get("channel_count") or max(roles, default=1)
            channels = [{"offset": n, "role": roles.get(n, "other"), "name": roles.get(n, "Other")} for n in range(1, count + 1)]
        codes = {"dimmer": (1, "I"), "shutter": (2, "I"), "red": (6, "C"), "green": (7, "C"),
                 "blue": (8, "C"), "white": (12, "C"), "focus": (37, "O")}
        attrs = {}
        for n, channel in enumerate(channels, 1):
            role = str(channel.get("role") or "other").lower()
            code, group = codes.get(role, (52, "O"))
            attrs[str(n)] = {"control": [role.title(), code, 65535, -1, -1, -1, group, n, "", 1, -1, "", ""], "function": []}
        lib = {"base": {"factory": factory, "devname": devname, "color": "0", "kind": "Other", "modenum": 1,
                        "photo": "", "remark": "", "type": "Other", "ver": "1.0", "xlong": 0, "ylong": 0},
               "mode": [{"seqno": 1, "id": 0, "XYCols": 20, "XYRows": 20, "name": fixture.get("mode", "Default"), "count": len(channels),
                         "channel": [[str(n), c.get("offset", n)] for n, c in enumerate(channels, 1)]}],
               "attribute": attrs, "subset": {}}
        raw = _encode(lib)
        digest = md5(raw, usedforsecurity=False).hexdigest()
        files[digest] = lib
        files["hash.info"][digest] = devname
        fid = fixture["id"]
        start = (fixture.get("universe", 1) - 1) * 512 + fixture.get("address", 1) - 1
        files["match.info"].setdefault(digest, {}).setdefault("1", []).append([fid, start, fixture.get("label", devname)])
        x, y = fixture.get("x", .5), fixture.get("y", .5)
        files["light.info"].append([fid, round(x * 4000), round(y * 4000), 1, 1, 0, "", "", 0, 0, 0, 0, "", {}])
        layouts[str(fid)] = [x, y, fixture.get("rot", 0)]
        labels[str(fid)] = fixture.get("label", devname)
    for n, group in enumerate(plan.get("groups", []), 1):
        color = int(str(group.get("color", "#000000")).lstrip("#"), 16)
        files["light.info"].append([n, 0, 0, 1, 1, 0, "", group.get("label", ""), color, 0, 0, 0, "group", {str(fid): i for i, fid in enumerate(group.get("fixtures", []))}])
    files["lightLayout.info"] = [{"name": "LUMA", "data": [], "luma_positions": layouts, "luma_labels": labels, "luma_hall": plan.get("hall")}]
    output = io.BytesIO()
    with tarfile.open(fileobj=output, mode="w", format=tarfile.GNU_FORMAT) as archive:
        for name in (".", "./cue"):
            info = tarfile.TarInfo(name); info.type = tarfile.DIRTYPE; info.mode = 0o755
            info.uid = info.gid = 0; info.uname = info.gname = "root"; archive.addfile(info)
        for name, target in (("config", "/opt/Files/admin/config"), ("rc", "/opt/App/rc"), ("img", "/opt/Files/admin/img"), ("lightlib", "/opt/Files/admin/lightlib"), ("project", "/opt/Files/admin/project")):
            info = tarfile.TarInfo("./" + name); info.type = tarfile.SYMTYPE; info.linkname = target; info.mode = 0o777
            info.uid = info.gid = 0; info.uname = info.gname = "root"; archive.addfile(info)
        for name, value in files.items():
            raw = _encode(value); info = tarfile.TarInfo("./" + name); info.size = len(raw); info.mode = 0o644
            info.uid = info.gid = 0; info.uname = info.gname = "root"; archive.addfile(info, io.BytesIO(raw))
    return output.getvalue()


def export_anzhee_show(plan: dict, base_pro_path: str | Path | None = None) -> tuple[bytes, dict]:
    source = base_pro_path if base_pro_path is not None else io.BytesIO(_synthetic_base(plan))
    with tarfile.open(fileobj=source if base_pro_path is None else None, name=str(source) if base_pro_path is not None else None, mode="r:*") as base:
        replacements, report = _prepare_export(plan, base)
        return _write_archive(base, replacements), report
