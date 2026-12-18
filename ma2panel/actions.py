"""Action metadata and payloads for the existing WebSocket protocol."""

import math
from dataclasses import dataclass

from .commands import READINESS_ACTIONS, ActionError, check_jog


@dataclass(frozen=True)
class ActionSpec:
    id: str
    kind: str
    category: str
    phases: tuple[str, ...]
    ws_actions: dict[str, str]
    release_category: str | None = None
    drivers: tuple[str, ...] = ("artnet", "ma2")
    target_type: str = "none"
    midi_bindable: bool = True
    value_range: tuple[float, float] | None = None


ACTION_SPECS = {
    spec.id: spec for spec in (
        ActionSpec("scene.toggle", "toggle", "light", ("press", "off"),
                   {"press": "scene_go", "off": "scene_off"}, target_type="scene"),
        ActionSpec("scene.go", "trigger", "light", ("press",),
                   {"press": "scene_go"}, target_type="scene"),
        ActionSpec("scene.off", "trigger", "light", ("press",),
                   {"press": "scene_off"}, target_type="scene"),
        ActionSpec("scene.flash", "hold", "light", ("press", "hold", "release"),
                   {"press": "scene_flash_start", "hold": "scene_flash_ping", "release": "scene_flash_stop"},
                   release_category="recovery", target_type="scene"),
        ActionSpec("scene.level", "fader", "light", ("press",),
                   {"press": "scene_fader"}, target_type="scene", value_range=(0, 100)),
        ActionSpec("blackout.toggle", "toggle", "general", ("press",), {"press": "blackout"}),
        ActionSpec("master.level", "fader", "general", ("press",), {"press": "master"},
                   value_range=(0, 100)),
        ActionSpec("group.master", "fader", "light", ("press",), {"press": "group_master_set"},
                   drivers=("artnet",), target_type="group", value_range=(0, 100)),
        ActionSpec("group.mute", "toggle", "light", ("press", "off"),
                   {"press": "group_master_set", "off": "group_master_set"},
                   drivers=("artnet",), target_type="group"),
        ActionSpec("group.reset_all", "trigger", "light", ("press",), {"press": "group_masters_reset"},
                   drivers=("artnet",)),
        ActionSpec("bpm.tap", "trigger", "light", ("press",), {"press": "bpm_tap"},
                   drivers=("artnet",)),
        ActionSpec("bpm.set", "fader", "general", ("press",), {"press": "bpm_set"},
                   value_range=(30, 240)),
        ActionSpec("desk.page", "trigger", "general", ("press",), {"press": "page_go"},
                   drivers=("ma2",), target_type="page"),
        ActionSpec("programmer.clear", "trigger", "general", ("press",), {"press": "programmer_clear"}),
        ActionSpec("bridge.halt", "trigger", "recovery", ("press",), {"press": "halt"},
                   drivers=("ma2",), midi_bindable=False),
        ActionSpec("bridge.resume", "trigger", "recovery", ("press",), {"press": "resume"},
                   drivers=("ma2",), midi_bindable=False),
        # Both protocols take the fixture selection from the WebSocket session.
        ActionSpec("fixture.dim", "fader", "light", ("press",), {"press": "dim"},
                   value_range=(0, 100)),
        ActionSpec("fixture.jog", "trigger", "light", ("press",), {"press": "jog"},
                   drivers=("ma2",), midi_bindable=False),
        ActionSpec("group.select", "trigger", "light", ("press",), {"press": "select_group"},
                   target_type="group"),
    )
}


def get_action_spec(action_id: str) -> ActionSpec | None:
    return ACTION_SPECS.get(action_id)


def serialize_action_spec(spec: ActionSpec) -> dict:
    return {
        "id": spec.id,
        "kind": spec.kind,
        "category": spec.category,
        "phases": list(spec.phases),
        "ws_actions": dict(spec.ws_actions),
        "release_category": spec.release_category,
        "drivers": list(spec.drivers),
        "target_type": spec.target_type,
        "midi_bindable": spec.midi_bindable,
        "value_range": list(spec.value_range) if spec.value_range is not None else None,
    }


def list_action_specs(*, driver: str | None = None, midi_only: bool = False) -> list[dict]:
    return [
        serialize_action_spec(spec) for spec in ACTION_SPECS.values()
        if (driver is None or driver in spec.drivers) and (not midi_only or spec.midi_bindable)
    ]


def evaluate_action_readiness(
    action_id: str, readiness_actions: dict | None, *, driver: str = "artnet", phase: str = "press",
) -> dict:
    spec = get_action_spec(action_id)
    if spec is None:
        blocked = {"code": "unknown_action", "message": f"Unknown action: {action_id}"}
    elif phase not in spec.phases:
        blocked = {"code": "invalid_phase", "message": f"Invalid phase for {action_id}: {phase}"}
    elif driver not in spec.drivers:
        blocked = {"code": "unsupported", "message": f"{action_id} is unavailable for {driver}"}
    else:
        ws_action = spec.ws_actions[phase]
        if not isinstance(readiness_actions, dict):
            return {
                "ok": False,
                "blocked": {"code": "readiness_unavailable", "message": "Readiness status is unavailable"},
                "ws_action": ws_action,
                "category": None,
            }
        preferred = []
        if phase == "release" and spec.release_category is not None:
            preferred.append(spec.release_category)
        if ws_action in READINESS_ACTIONS["recovery"] or ws_action in (readiness_actions.get("recovery") or {}):
            preferred.append("recovery")
        preferred.append(spec.category)
        for category in (*preferred, *readiness_actions.keys()):
            bucket = readiness_actions.get(category)
            if isinstance(bucket, dict) and ws_action in bucket:
                blocked = bucket[ws_action]
                return {"ok": blocked is None, "blocked": blocked, "ws_action": ws_action, "category": category}
        return {
            "ok": False,
            "blocked": {"code": "readiness_unavailable", "message": f"Readiness entry missing for {ws_action}"},
            "ws_action": ws_action,
            "category": None,
        }
    return {"ok": False, "blocked": blocked, "ws_action": None, "category": None}


def _value_in_range(value: float | int | None, bounds: tuple[float, float]) -> float | int:
    low, high = bounds
    if (isinstance(value, bool) or not isinstance(value, (int, float))
            or not low <= value <= high or not math.isfinite(value)):
        raise ValueError(f"value must be a finite number between {low} and {high}")
    return value


def resolve_ws_payload(
    action_id: str, *, phase: str = "press", target: str | None = None,
    value: float | int | None = None, extra: dict | None = None,
) -> dict:
    """Build a message. The caller supplies the current state via phase or protocol extras."""
    spec = get_action_spec(action_id)
    if spec is None:
        raise ValueError(f"Unknown action: {action_id}")
    if phase not in spec.phases:
        raise ValueError(f"Invalid phase for {action_id}: {phase}")

    payload = dict(extra or {})
    if payload.keys() & {"a", "id", "n", "v", "bpm"}:
        raise ValueError("extra cannot supply action, target ID, page number or value fields")
    payload["a"] = ws_action = spec.ws_actions[phase]

    if spec.target_type != "none":
        if not isinstance(target, str) or not target.strip():
            raise ValueError(f"{action_id} requires a {spec.target_type} target")
        if spec.target_type == "page":
            page = int(target, 10)
            if not 1 <= page <= 999:
                raise ValueError("page must be between 1 and 999")
            payload["n"] = page
        else:
            payload["id"] = target
    elif target is not None:
        raise ValueError(f"{action_id} does not accept a target")

    if spec.value_range is not None:
        value_key = "bpm" if ws_action == "bpm_set" else "v"
        payload[value_key] = _value_in_range(value, spec.value_range)
    elif action_id == "group.mute" and phase == "off":
        # Restoring a mute requires the level captured by the caller before muting.
        payload["v"] = _value_in_range(value, (0, 100))
    elif value is not None:
        raise ValueError(f"{action_id} does not accept a value in phase {phase}")
    elif action_id == "group.mute":
        payload["v"] = 0

    if ws_action == "jog":
        try:
            check_jog(payload)
        except ActionError as exc:
            raise ValueError(str(exc)) from exc
    if ws_action in {"dim", "jog"} and "ids" in payload:
        raise ValueError(f"{action_id} uses the current fixture selection")
    return payload
