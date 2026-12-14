"""In-memory editing of Art-Net show plans. Callers handle persistence and output."""
from copy import deepcopy
import re

from .anzhee_import import PARAMS, RGB
from .commands import ActionError, HALL_STAGE_SHAPES, validate_truss_payload
from .focus import validate_marker_payload


def _template(template_id, label, *names):
    channels = [
        {"offset": offset, "name": name, "role": name.lower() if " " not in name else "other"}
        for offset, name in enumerate(names, 1)
    ]
    roles = {channel["role"] for channel in channels}
    rgb = all(role in roles for role in RGB)
    return {
        "id": template_id,
        "label": label,
        "channel_count": len(channels),
        "channels": channels,
        "color": "rgb" if rgb else "none",
        "moves": bool(roles & {"pan", "tilt"}),
        "params": [name for role, name in PARAMS.items() if (rgb if role == "red" else role in roles)],
    }


FIXTURE_TEMPLATES: dict[str, dict] = {
    template["id"]: template
    for template in (
        _template("dimmer_1ch", "Dimmer 1ch", "Dimmer"),
        _template("rgb_3ch", "LED RGB 3ch", "Red", "Green", "Blue"),
        _template("rgbw_4ch", "LED RGBW 4ch", "Red", "Green", "Blue", "White"),
        _template("dim_rgbw_5ch", "LED PAR Dim+RGBW 5ch", "Dimmer", "Red", "Green", "Blue", "White"),
        _template("dim_rgbw_shutter_6ch", "LED PAR 6ch", "Dimmer", "Red", "Green", "Blue", "White", "Shutter"),
        _template("wwcw_3ch", "Warm/Cold White 3ch", "Dimmer", "White", "Amber"),
        _template(
            "head_rgbw_12ch", "Moving Head RGBW 12ch",
            "Pan", "Pan Fine", "Tilt", "Tilt Fine", "Dimmer", "Shutter",
            "Red", "Green", "Blue", "White", "Focus", "Zoom",
        ),
    )
}
_DEFAULT_HALL = {"w": 18, "d": 24, "h": 8, "stage": "top", "stageDepth": 4}
_STAGE_POSITIONS = ("top", "bottom", "left", "right", "center",
                    "top-left", "top-right", "bottom-left", "bottom-right")
_STAGE_SHAPES = (*HALL_STAGE_SHAPES, "curved", "round")


def list_fixture_templates() -> list[dict]:
    return deepcopy(list(FIXTURE_TEMPLATES.values()))


def _number(field, value, low, high, *, integer=False):
    types = (int,) if integer else (int, float)
    if type(value) not in types or not low <= value <= high:
        raise ValueError(f"{field} must be {'an integer' if integer else 'a number'} in {low}..{high}")
    return value


def _object(value, field):
    if not isinstance(value, dict):
        raise ValueError(f"{field} must be an object")
    return value


def save_hall(plan: dict, payload: dict) -> dict:
    patch = deepcopy(_object(_object(payload, "payload").get("hall", payload), "hall"))
    old = plan.get("hall", {})
    hall = {**_DEFAULT_HALL, **old, **patch}
    for key in ("trusses", "markers", "focus_markers"):
        if key in old:
            hall[key] = old[key]
    if "ceilingHeight" in patch:
        _number("hall.ceilingHeight", patch["ceilingHeight"], 2, 60)
    old_height = old.get("h", old.get("ceilingHeight", _DEFAULT_HALL["h"]))
    height = patch.get("h", patch.get("ceilingHeight", old_height))
    hall["h"] = hall["ceilingHeight"] = _number("hall.h", height, 2, 60)
    for key, low, high in (("w", 2, 200), ("d", 2, 200), ("stageDepth", 0.5, 100)):
        _number(f"hall.{key}", hall[key], low, high)
    if hall["stage"] not in _STAGE_POSITIONS:
        raise ValueError(f"hall.stage must be one of {', '.join(_STAGE_POSITIONS)}")
    for key, low, high in (("stageWidth", 0.1, 200), ("stageOffset", 0, 1), ("stageHeight", 0, 20)):
        if key in hall:
            _number(f"hall.{key}", hall[key], low, high)
    if "stageShape" in hall and hall["stageShape"] not in _STAGE_SHAPES:
        raise ValueError(f"hall.stageShape must be one of {', '.join(_STAGE_SHAPES)}")
    plan["hall"] = hall
    return hall


def _geometry_collection(plan, key):
    keys = (key, "markers") if key == "focus_markers" else (key,)
    for section in (plan, plan.get("hall", {})):
        for name in keys:
            if name in section:
                return section, name
    return plan, key


def _save_geometry(plan, payload, key, wrapper, prefix, validate):
    fields = _object(_object(payload, "payload").get(wrapper, payload), wrapper)
    section, name = _geometry_collection(plan, key)
    entries = section.get(name, [])
    entry_id = fields.get("id")
    old = next((entry for entry in entries if entry["id"] == entry_id), None)
    if entry_id is not None and old is None:
        raise ValueError(f"Unknown {wrapper} ID {entry_id!r}")
    if old is None:
        numbers = [
            int(entry["id"][len(prefix):])
            for entry in entries if re.fullmatch(rf"{prefix}[0-9]+", str(entry["id"]))
        ]
        entry_id = f"{prefix}{max(numbers, default=0) + 1}"
    try:
        updated = {"id": entry_id, **validate({**(old or {}), **fields}, existing=old)}
    except ActionError as exc:
        raise ValueError(str(exc)) from exc

    if key == "trusses" and old is not None:
        fixtures = []
        for fixture in plan.get("fixtures", []):
            if fixture.get("truss_id") == entry_id:
                position = fixture.get("truss_t", 0.5)
                fixture = {**fixture}
                for axis in ("x", "y"):
                    first, last = updated[f"{axis}1"], updated[f"{axis}2"]
                    fixture[axis] = round(first + (last - first) * position, 5)
                if "z" in updated:
                    fixture["z"] = updated["z"]
            fixtures.append(fixture)
        plan["fixtures"] = fixtures

    section[name] = [updated if entry is old else entry for entry in entries]
    if old is None:
        section[name].append(updated)
    return updated


def _delete_geometry(plan, key, entry_id):
    section, name = _geometry_collection(plan, key)
    entries = section.get(name, [])
    remaining = [entry for entry in entries if entry["id"] != entry_id]
    if len(remaining) == len(entries):
        return False
    section[name] = remaining
    return True


def save_truss(plan: dict, payload: dict) -> dict:
    return _save_geometry(plan, payload, "trusses", "truss", "t", validate_truss_payload)


def delete_truss(plan: dict, truss_id: str) -> bool:
    if not _delete_geometry(plan, "trusses", truss_id):
        return False
    for fixture in plan.get("fixtures", []):
        if fixture.get("truss_id") == truss_id:
            fixture.pop("truss_id")
            fixture.pop("truss_t", None)
    return True


def save_focus_marker(plan: dict, payload: dict) -> dict:
    return _save_geometry(plan, payload, "focus_markers", "focus_marker", "fm", validate_marker_payload)


def delete_focus_marker(plan: dict, marker_id: str) -> bool:
    return _delete_geometry(plan, "focus_markers", marker_id)


def _dmx_range(universe, address, channel_count):
    _number("DMX universe", universe, 1, 63999, integer=True)
    _number("DMX address", address, 1, 512, integer=True)
    _number("DMX channel count", channel_count, 1, 512, integer=True)
    end = address + channel_count - 1
    if end > 512:
        raise ValueError(f"DMX range {address}..{end} exceeds channel 512")
    return end


def _occupied(plan, universe, exclude_id=None):
    for fixture in plan.get("fixtures", []):
        fid = int(fixture["id"])
        if int(fixture["universe"]) == universe and fid != exclude_id:
            start = int(fixture["address"])
            width = int(fixture.get("channel_count", len(fixture.get("channels", ()))))
            yield start, start + width - 1, fid


def next_free_address(plan: dict, universe: int, channel_count: int) -> int:
    _dmx_range(universe, 1, channel_count)
    address = 1
    for start, end, _ in sorted(_occupied(plan, universe)):
        if address + channel_count <= start:
            break
        address = max(address, end + 1)
    if address + channel_count - 1 > 512:
        raise ValueError(f"No free DMX range for {channel_count} channels in universe {universe}")
    return address


def check_dmx_overlap(plan: dict, universe: int, address: int, channel_count: int, *,
                      exclude_id: int | None = None) -> int | None:
    end = _dmx_range(universe, address, channel_count)
    return next(
        (fid for occupied_start, occupied_end, fid in _occupied(plan, universe, exclude_id)
         if address <= occupied_end and occupied_start <= end),
        None,
    )


def _require_free(plan, universe, address, width, *, exclude_id=None):
    conflict = check_dmx_overlap(plan, universe, address, width, exclude_id=exclude_id)
    if conflict is not None:
        raise ValueError(f"DMX overlap with fixture {conflict} in universe {universe} at address {address}")


def _fixture_profile(template_id):
    if not isinstance(template_id, str) or template_id not in FIXTURE_TEMPLATES:
        raise ValueError(f"Unknown fixture template {template_id!r}")
    template = deepcopy(FIXTURE_TEMPLATES[template_id])
    del template["id"], template["label"]
    return {
        **template, "template_id": template_id, "type": template_id,
        "factory": "", "mode": f"{template['channel_count']}ch",
    }


def _update_dmx_map(plan, fixtures, fixture=None, old_type=None):
    mapping = dict(plan.get("dmx_map", {}))
    if old_type is not None and not any(f.get("type") == old_type for f in fixtures):
        mapping.pop(old_type, None)
    if fixture is not None:
        offsets = {channel["role"]: channel["offset"] for channel in fixture["channels"]}
        mapping[fixture["type"]] = dict(dim=offsets.get("dimmer"), r=offsets.get("red"),
                                       g=offsets.get("green"), b=offsets.get("blue"), has=list(fixture["params"]))
    return mapping


def _fixture_position(patch):
    position = {}
    for key, low, high in (("x", 0, 1), ("y", 0, 1), ("z", 0, 30), ("rot", -360, 360)):
        if key in patch:
            value = patch[key]
            position[key] = None if value is None and key in ("z", "rot") else _number(key, value, low, high)
    return position


def _fixture_label(label, *, allow_empty=False):
    if not isinstance(label, str) or (not allow_empty and not label.strip()):
        raise ValueError("Fixture label must be a non-empty string")
    return label.strip()


def add_fixtures(plan: dict, *, template_id: str, label: str = "", universe: int = 1,
                 address: int | None = None, count: int = 1, x: float | None = None,
                 y: float | None = None, z: float | None = None) -> list[dict]:
    _number("Fixture count", count, 1, 32, integer=True)
    profile = _fixture_profile(template_id)
    width = profile["channel_count"]
    label = _fixture_label(label, allow_empty=True) or FIXTURE_TEMPLATES[template_id]["label"]
    coords = _fixture_position({k: v for k, v in (("x", x), ("y", y), ("z", z)) if v is not None})
    fixtures = list(plan.get("fixtures", []))
    pending = {"fixtures": fixtures}
    first_id = max((int(f["id"]) for f in fixtures), default=0) + 1
    if address is not None:
        _dmx_range(universe, address, width * count)
    added = []
    for index in range(count):
        start = next_free_address(pending, universe, width) if address is None else address + index * width
        _require_free(pending, universe, start, width)
        default_x = 0.5 if count == 1 else round(0.15 + 0.7 * index / (count - 1), 5)
        fixture = {
            **deepcopy(profile), "id": first_id + index,
            "label": label if count == 1 else f"{label} {index + 1}",
            "universe": universe, "address": start,
            "x": default_x, "y": 0.25, "z": None, "rot": 0, **coords,
        }
        added.append(fixture)
        fixtures.append(fixture)
    plan.update(fixtures=fixtures, dmx_map=_update_dmx_map(plan, fixtures, added[0]))
    return added


def _without_scene_values(scene, fixture_id):
    result = dict(scene)
    for key in ("snapshot", "dmx_channels"):
        if isinstance(scene.get(key), dict):
            result[key] = {fid: data for fid, data in scene[key].items() if fid not in (fixture_id, str(fixture_id))}
    return result


def update_fixture(plan: dict, fixture_id: int, patch: dict) -> dict:
    _object(patch, "patch")
    fixtures = list(plan.get("fixtures", []))
    index = next((i for i, f in enumerate(fixtures) if int(f["id"]) == fixture_id), None)
    if index is None:
        raise ValueError(f"Unknown fixture ID {fixture_id}")
    old = fixtures[index]
    fixture = {**old, **_fixture_position(patch)}
    if "label" in patch:
        fixture["label"] = _fixture_label(patch["label"])
    if "template_id" in patch:
        fixture.update(_fixture_profile(patch["template_id"]))
    fixture["universe"] = patch.get("universe", int(old["universe"]))
    fixture["address"] = patch.get("address", int(old["address"]))
    width = int(fixture.get("channel_count", len(fixture["channels"])))
    _require_free(plan, fixture["universe"], fixture["address"], width, exclude_id=fixture_id)
    fixtures[index] = fixture
    changes = {"fixtures": fixtures}
    if "template_id" in patch:
        changes["dmx_map"] = _update_dmx_map(plan, fixtures, fixture, old.get("type"))
        if old["channels"] != fixture["channels"] and "scenes" in plan:
            # Raw DMX bytes from a different mode must not be replayed as this profile.
            changes["scenes"] = [_without_scene_values(scene, fixture_id) for scene in plan["scenes"]]
    if (old["channels"] != fixture["channels"] or old.get("channel_count", len(old["channels"])) != width) and isinstance(plan.get("locked_fixtures"), dict):
        plan["locked_fixtures"].pop(str(fixture_id), None)
    plan.update(changes)
    return fixture


def _without_effect_target(scene, fixture_id):
    effect = scene.get("effect")
    if not effect:
        return
    if "fixture_ids" in effect:
        targets = [fid for fid in effect["fixture_ids"] if fid != fixture_id]
        if targets:
            scene["effect"] = {**effect, "fixture_ids": targets}
            return
    elif "steps" in effect:
        steps = []
        for step in effect["steps"]:
            items = []
            for item in step["items"]:
                targets = [fid for fid in item["ids"] if fid != fixture_id]
                if targets:
                    items.append({**item, "ids": targets})
            if items:
                steps.append({**step, "items": items})
        if len(steps) >= 2:
            scene["effect"] = {**effect, "steps": steps}
            return
    else:
        return
    # Keep the scene ID for other chasers that refer to it.
    del scene["effect"]
    scene.setdefault("dmx_channels", {})
    scene.setdefault("snapshot", {})
    if scene.get("kind") == "chaser":
        scene["kind"] = "scene"


def delete_fixture(plan: dict, fixture_id: int) -> bool:
    old = next((f for f in plan.get("fixtures", []) if int(f["id"]) == fixture_id), None)
    if old is None:
        return False
    fixtures = [f for f in plan["fixtures"] if f is not old]
    groups = [
        {**group, "fixtures": [fid for fid in group.get("fixtures", []) if fid not in (fixture_id, str(fixture_id))]}
        for group in plan.get("groups", [])
    ]
    scenes = [_without_scene_values(scene, fixture_id) for scene in plan.get("scenes", [])]
    for scene in scenes:
        _without_effect_target(scene, fixture_id)
    plan.update(fixtures=fixtures, groups=groups, scenes=scenes,
                dmx_map=_update_dmx_map(plan, fixtures, old_type=old.get("type")))
    if isinstance(plan.get("locked_fixtures"), dict):
        plan["locked_fixtures"].pop(str(fixture_id), None)
    return True


def create_empty_plan(name: str = "New Show", *, hall: dict | None = None) -> dict:
    plan = {"show_name": _fixture_label(name), "fixtures": [], "groups": [], "scenes": [], "dmx_map": {}}
    save_hall(plan, {} if hall is None else hall)
    return plan
