"""Procedural effects, step chasers, and rock accents for standalone Art-Net / sACN DMX."""
from __future__ import annotations

import colorsys
import math


EFFECT_TYPES = {
    "step_chaser",
    "rainbow",
    "color_wave",
    "dimmer_wave",
    "beat_pulse",
    "strobe",
    "blinder",
}
DIRECTIONS = {"forward", "backward", "bounce", "random"}
DIMMER_ROLES = {"dimmer", "dimmer2"}
RGB_ROLES = ("red", "green", "blue")
INTENSITY_ROLES = {*RGB_ROLES, "white", "amber", "uv"}
STROBE_ROLES = {"strobe", "shutter"}
ATTR_TO_ROLE = {
    "w": "white",
    "white": "white",
    "amber": "amber",
    "uv": "uv",
    "strobe": "strobe",
    "shutter": "shutter",
    "focus": "focus",
    "zoom": "zoom",
    "pan": "pan",
    "tilt": "tilt",
}


def _clamp(value: float, low: float, high: float) -> float:
    return max(low, min(high, value))


def _num(value, low: float, high: float, default: float | None = None) -> float:
    if value is None and default is not None:
        return float(default)
    if type(value) not in (int, float) or not math.isfinite(value) or not low <= value <= high:
        raise ValueError(f"Expected number in {low}..{high}")
    return float(value)


def _byte(percent: float) -> int:
    return int(round(_clamp(percent, 0.0, 100.0) * 255.0 / 100.0))


def _validate_rgb(rgb) -> list[float]:
    if not isinstance(rgb, (list, tuple)) or len(rgb) != 3:
        raise ValueError("Expected RGB triplet [r, g, b] in 0..100")
    return [_num(c, 0.0, 100.0) for c in rgb]


def _validate_fixture_ids(ids, patch: dict[int, tuple]) -> list[int]:
    if not isinstance(ids, list) or not ids:
        raise ValueError("Effect requires at least one fixture")
    out = []
    seen = set()
    for raw in ids:
        if type(raw) is not int or raw not in patch:
            raise ValueError(f"Unknown fixture ID {raw!r}")
        if raw not in seen:
            seen.add(raw)
            out.append(raw)
    return out


def validate_effect(effect: dict, patch: dict[int, tuple], scenes: dict[str, dict] | None = None) -> dict:
    """Validate and normalize an effect definition for storage and 30fps evaluation."""
    if not isinstance(effect, dict):
        raise ValueError("Effect must be an object")
    etype = effect.get("type")
    if etype not in EFFECT_TYPES:
        raise ValueError(f"Unknown effect type: {etype!r}")

    direction = effect.get("direction", "forward")
    if direction not in DIRECTIONS:
        raise ValueError(f"Invalid effect direction: {direction!r}")

    if etype == "step_chaser":
        speed_mult = _num(effect.get("speed_mult"), 0.0625, 16.0, 1.0)
        step_fade = _num(effect.get("step_fade"), 0.0, 100.0, 0.0)
        source_ids = effect.get("source_scene_ids")
        steps = effect.get("steps")
        if source_ids is not None:
            if not isinstance(source_ids, list) or len(source_ids) < 2:
                raise ValueError("Step chaser requires at least 2 source scenes")
            norm_ids = []
            for sid in source_ids:
                sid_s = str(sid)
                if scenes is not None and sid_s not in scenes:
                    raise ValueError(f"Unknown source scene {sid_s!r}")
                norm_ids.append(sid_s)
            return {
                "type": "step_chaser",
                "source_scene_ids": norm_ids,
                "direction": direction,
                "step_fade": step_fade,
                "speed_mult": speed_mult,
            }
        if not isinstance(steps, list) or len(steps) < 2 or len(steps) > 64:
            raise ValueError("Step chaser requires 2..64 steps")
        norm_steps = []
        for idx, step in enumerate(steps):
            if not isinstance(step, dict):
                raise ValueError("Invalid chaser step")
            label = str(step.get("label") or f"#{idx + 1}")
            items = step.get("items")
            if not isinstance(items, list) or not items:
                raise ValueError(f"Step {label} has no items")
            norm_items = []
            for item in items:
                if not isinstance(item, dict):
                    raise ValueError("Invalid step item")
                fids = _validate_fixture_ids(item.get("ids"), patch)
                clean = {"ids": fids}
                if "dim" in item and item["dim"] is not None:
                    clean["dim"] = _num(item["dim"], 0.0, 100.0)
                if "rgb" in item and item["rgb"] is not None:
                    clean["rgb"] = _validate_rgb(item["rgb"])
                for key in ("w", "white", "amber", "uv", "strobe", "shutter", "focus", "zoom"):
                    if key in item and item[key] is not None:
                        clean[key] = _num(item[key], 0.0, 100.0)
                norm_items.append(clean)
            norm_steps.append({"label": label, "items": norm_items})
        return {
            "type": "step_chaser",
            "steps": norm_steps,
            "direction": direction,
            "step_fade": step_fade,
            "speed_mult": speed_mult,
        }

    fids = _validate_fixture_ids(effect.get("fixture_ids"), patch)

    if etype == "rainbow":
        return {
            "type": "rainbow",
            "fixture_ids": fids,
            "spread": _num(effect.get("spread"), 0.0, 4.0, 1.0),
            "saturation": _num(effect.get("saturation"), 0.0, 100.0, 100.0),
            "smoothness": _num(effect.get("smoothness"), 0.0, 100.0, 100.0),
            "dim": None if effect.get("dim") is None else _num(effect.get("dim"), 0.0, 100.0),
            "direction": direction if direction != "random" else "forward",
            "speed_mult": _num(effect.get("speed_mult"), 0.0625, 16.0, 0.25),
        }

    if etype == "color_wave":
        raw_colors = effect.get("colors")
        if not isinstance(raw_colors, list) or len(raw_colors) < 2 or len(raw_colors) > 16:
            raise ValueError("Color wave requires 2..16 colors")
        colors = [_validate_rgb(c) for c in raw_colors]
        return {
            "type": "color_wave",
            "fixture_ids": fids,
            "colors": colors,
            "smoothness": _num(effect.get("smoothness"), 0.0, 100.0, 100.0),
            "spread": _num(effect.get("spread"), 0.0, 4.0, 1.0),
            "dim": None if effect.get("dim") is None else _num(effect.get("dim"), 0.0, 100.0),
            "direction": direction if direction != "random" else "forward",
            "speed_mult": _num(effect.get("speed_mult"), 0.0625, 16.0, 0.25),
        }

    if etype == "dimmer_wave":
        shape = effect.get("shape", "sine")
        if shape not in {"sine", "triangle", "pulse"}:
            raise ValueError(f"Invalid wave shape: {shape!r}")
        min_dim = _num(effect.get("min_dim"), 0.0, 100.0, 0.0)
        max_dim = _num(effect.get("max_dim"), 0.0, 100.0, 100.0)
        if min_dim > max_dim:
            min_dim, max_dim = max_dim, min_dim
        rgb = None if effect.get("rgb") is None else _validate_rgb(effect.get("rgb"))
        return {
            "type": "dimmer_wave",
            "fixture_ids": fids,
            "shape": shape,
            "smoothness": _num(effect.get("smoothness"), 0.0, 100.0, 0.0 if shape == "pulse" else 100.0),
            "min_dim": min_dim,
            "max_dim": max_dim,
            "spread": _num(effect.get("spread"), 0.0, 4.0, 1.0),
            "width": _num(effect.get("width"), 0.1, 1.0, 0.5),
            "rgb": rgb,
            "direction": direction if direction != "random" else "forward",
            "speed_mult": _num(effect.get("speed_mult"), 0.0625, 16.0, 0.5),
        }

    if etype == "beat_pulse":
        min_dim = _num(effect.get("min_dim"), 0.0, 100.0, 5.0)
        max_dim = _num(effect.get("max_dim"), 0.0, 100.0, 100.0)
        if min_dim > max_dim:
            min_dim, max_dim = max_dim, min_dim
        rgb = None if effect.get("rgb") is None else _validate_rgb(effect.get("rgb"))
        return {
            "type": "beat_pulse",
            "fixture_ids": fids,
            "min_dim": min_dim,
            "max_dim": max_dim,
            "decay": _num(effect.get("decay"), 0.5, 12.0, 3.5),
            "smoothness": _num(effect.get("smoothness"), 0.0, 100.0, 0.0),
            "spread": _num(effect.get("spread"), 0.0, 2.0, 0.0),
            "rgb": rgb,
            "speed_mult": _num(effect.get("speed_mult"), 0.0625, 16.0, 1.0),
        }

    if etype == "strobe":
        mode = effect.get("mode", "auto")
        if mode not in {"auto", "hardware", "software"}:
            raise ValueError(f"Invalid strobe mode: {mode!r}")
        rgb = None if effect.get("rgb") is None else _validate_rgb(effect.get("rgb"))
        w = None if effect.get("w") is None else _num(effect.get("w"), 0.0, 100.0)
        hw_min = int(round(_num(effect.get("hw_min"), 1, 255, 140)))
        hw_max = int(round(_num(effect.get("hw_max"), 1, 255, 250)))
        if hw_min > hw_max:
            hw_min, hw_max = hw_max, hw_min
        return {
            "type": "strobe",
            "fixture_ids": fids,
            "mode": mode,
            "rate_hz": _num(effect.get("rate_hz"), 1.0, 25.0, 10.0),
            "bpm_sync": bool(effect.get("bpm_sync", False)),
            "speed_mult": _num(effect.get("speed_mult"), 0.25, 16.0, 4.0),
            "duty": _num(effect.get("duty"), 0.1, 0.9, 0.4),
            "rgb": rgb,
            "w": w,
            "hw_min": hw_min,
            "hw_max": hw_max,
            "override_dim": bool(effect.get("override_dim", True)),
        }

    # blinder
    rgb = _validate_rgb(effect.get("rgb", [100, 86, 62]))
    return {
        "type": "blinder",
        "fixture_ids": fids,
        "dim": _num(effect.get("dim"), 0.0, 100.0, 100.0),
        "rgb": rgb,
        "w": _num(effect.get("w"), 0.0, 100.0, 100.0),
        "attack_s": _num(effect.get("attack_s"), 0.0, 5.0, 0.05),
        "release_s": _num(effect.get("release_s"), 0.0, 5.0, 0.35),
    }


def step_index_at(index: int, count: int, direction: str) -> int:
    """Deterministic step selection matching LUMA ChaserStudio patterns."""
    if count <= 0:
        return 0
    i = max(0, int(index))
    if direction == "backward":
        return ((-i) % count + count) % count
    if direction == "bounce" and count > 1:
        cycle = 2 * count - 2
        k = i % cycle
        return k if k < count else cycle - k
    if direction == "random":
        # LCG avoids repeating the exact same step twice in a row when count > 1.
        h = ((i * 1103515245 + 12345) & 0x7FFFFFFF) % count
        if count > 1 and i > 0:
            prev = (((i - 1) * 1103515245 + 12345) & 0x7FFFFFFF) % count
            if h == prev:
                h = (h + 1) % count
        return h
    return i % count


def _channel_frame_from_attrs(roles: list[str], has_dim: bool, *,
                              dim: float | None = None,
                              rgb: list[float] | None = None,
                              extra: dict[str, float] | None = None) -> list[int | None]:
    out: list[int | None] = [None] * len(roles)
    extra = extra or {}
    for i, role in enumerate(roles):
        if role in DIMMER_ROLES:
            if dim is not None:
                out[i] = _byte(dim)
        elif role in RGB_ROLES:
            if rgb is not None:
                val = rgb[RGB_ROLES.index(role)]
                if not has_dim and dim is not None:
                    val = val * (dim / 100.0)
                out[i] = _byte(val)
            elif not has_dim and dim is not None:
                out[i] = _byte(dim)
        elif role == "white":
            if "white" in extra:
                val = extra["white"]
                if not has_dim and dim is not None:
                    val = val * (dim / 100.0)
                out[i] = _byte(val)
            elif not has_dim and dim is not None and rgb is None:
                out[i] = _byte(dim)
        elif role in ("amber", "uv", "strobe", "shutter", "focus", "zoom"):
            if role in extra:
                out[i] = _byte(extra[role])
    return out


def _eval_step_payload(step: dict, patch: dict[int, tuple]) -> dict[str, list[int | None]]:
    frames: dict[str, list[int | None]] = {}
    for item in step["items"]:
        dim = item.get("dim")
        rgb = item.get("rgb")
        extra = {}
        for k, role in ATTR_TO_ROLE.items():
            if k in item and item[k] is not None:
                extra[role] = item[k]
        for fid in item["ids"]:
            if fid not in patch:
                continue
            _, _, roles, has_dim = patch[fid]
            ch = _channel_frame_from_attrs(roles, has_dim, dim=dim, rgb=rgb, extra=extra)
            key = str(fid)
            if key not in frames:
                frames[key] = ch
            else:
                prev = frames[key]
                frames[key] = [b if b is not None else a for a, b in zip(prev, ch)]
    return frames


def _eval_scene_ref(sid: str, patch: dict[int, tuple], scenes: dict[str, dict]) -> dict[str, list[int | None]]:
    scene = scenes.get(sid)
    if not scene:
        return {}
    raw = scene.get("dmx_channels") or {}
    out: dict[str, list[int | None]] = {}
    for fid_str, data in raw.items():
        fid = int(fid_str)
        if fid in patch and len(data) == len(patch[fid][2]):
            out[fid_str] = list(data)
    return out


def _blend_step_frames(prev_map: dict[str, list[int | None]],
                       curr_map: dict[str, list[int | None]],
                       mix: float,
                       patch: dict[int, tuple]) -> dict[str, dict]:
    result: dict[str, dict] = {}
    keys = set(prev_map) | set(curr_map)
    for key in keys:
        fid = int(key)
        if fid not in patch:
            continue
        width = len(patch[fid][2])
        a = prev_map.get(key)
        b = curr_map.get(key)
        if mix >= 1.0 or a is None:
            ch = b if b is not None else [None] * width
        elif mix <= 0.0:
            ch = a
        else:
            ch = []
            for i in range(width):
                va = a[i] if a is not None else None
                vb = b[i] if b is not None else None
                if va is None and vb is None:
                    ch.append(None)
                elif va is None:
                    ch.append(int(round(vb * mix)))
                elif vb is None:
                    ch.append(int(round(va * (1.0 - mix))))
                else:
                    ch.append(int(round(va + (vb - va) * mix)))
        result[key] = {"channels": ch}
    return result


def _fixture_phase_offset(index: int, total: int, spread: float, direction: str, base_phase: float) -> float:
    pos = (index / max(1, total)) * spread
    if direction == "backward":
        return (base_phase + pos) % 1.0
    if direction == "bounce":
        # Ping-pong phase back and forth smoothly
        tri = abs((base_phase % 2.0) - 1.0)
        return (tri - pos) % 1.0
    return (base_phase - pos) % 1.0


def _smoothstep(t: float) -> float:
    return t * t * (3.0 - 2.0 * t)


def _segment_mix(frac: float, smoothness: float) -> float:
    start = 1.0 - smoothness
    if smoothness <= 0.001 or frac <= start:
        return 0.0
    return _smoothstep((frac - start) / smoothness)


def _sample_palette(colors: list[list[float]], phase: float, smoothness: float = 100.0) -> list[float]:
    n = len(colors)
    scaled = (phase % 1.0) * n
    i0 = int(scaled) % n
    i1 = (i0 + 1) % n
    frac = scaled - math.floor(scaled)
    mix = _segment_mix(frac, _clamp(smoothness / 100.0, 0.0, 1.0))
    c0, c1 = colors[i0], colors[i1]
    if mix == 0.0:
        return c0
    return [c0[k] + (c1[k] - c0[k]) * mix for k in range(3)]


def _dimmer_wave_level(phase: float, shape: str, width: float, smoothness: float) -> float:
    if shape == "pulse":
        edge = 0.5 * smoothness * min(width, 1.0 - width)
        if smoothness <= 0.001 or edge == 0.0:
            return 1.0 if phase < width else 0.0
        if phase < edge or phase > 1.0 - edge:
            wrapped = phase if phase < edge else phase - 1.0
            return _smoothstep((wrapped + edge) / (2.0 * edge))
        if abs(phase - width) < edge:
            return _smoothstep((width + edge - phase) / (2.0 * edge))
        return 1.0 if phase < width else 0.0

    if shape == "triangle":
        raw = 1.0 - abs(2.0 * phase - 1.0)
    else:
        raw = 0.5 * (1.0 - math.cos(2.0 * math.pi * phase))
    if smoothness >= 0.999:
        return raw
    if smoothness <= 0.001:
        return 1.0 if raw >= 0.5 else 0.0
    return _clamp((raw - 0.5) / smoothness + 0.5, 0.0, 1.0)


def _beat_envelope(frac: float, decay: float, smoothness: float) -> float:
    if smoothness <= 0.001:
        return math.exp(-decay * frac)
    attack = 0.35 * smoothness
    tail = math.exp(-decay)
    if frac < attack:
        return tail + (1.0 - tail) * _smoothstep(frac / attack)
    return math.exp(-decay * (frac - attack) / max(1.0 - attack, 1e-6))


def evaluate_effect(effect: dict, *,
                    beat_phase: float,
                    elapsed_s: float,
                    patch: dict[int, tuple],
                    scenes: dict[str, dict] | None = None) -> dict[str, dict]:
    """Evaluate an effect at the given beat phase and elapsed seconds.

    Returns mapping ``fixture_id_str -> {"channels": [int | None, ...], "dim_override": float | None}``.
    Channels with ``None`` are left untouched by this layer so lower layers show through.
    """
    etype = effect["type"]
    scenes = scenes or {}

    if etype == "step_chaser":
        speed_mult = effect.get("speed_mult", 1.0)
        direction = effect.get("direction", "forward")
        step_fade = effect.get("step_fade", 0.0)
        pos = max(0.0, beat_phase * speed_mult)
        step_num = int(math.floor(pos))
        frac = pos - step_num

        if "source_scene_ids" in effect:
            src = effect["source_scene_ids"]
            count = len(src)
            curr_idx = step_index_at(step_num, count, direction)
            prev_idx = step_index_at(max(0, step_num - 1), count, direction)
            curr_map = _eval_scene_ref(src[curr_idx], patch, scenes)
            prev_map = _eval_scene_ref(src[prev_idx], patch, scenes) if step_num > 0 else curr_map
        else:
            steps = effect["steps"]
            count = len(steps)
            curr_idx = step_index_at(step_num, count, direction)
            prev_idx = step_index_at(max(0, step_num - 1), count, direction)
            curr_map = _eval_step_payload(steps[curr_idx], patch)
            prev_map = _eval_step_payload(steps[prev_idx], patch) if step_num > 0 else curr_map

        fade_frac = _clamp(step_fade / 100.0, 0.0, 1.0)
        if fade_frac <= 0.001 or step_num == 0 or frac >= fade_frac:
            mix = 1.0
        else:
            mix = _clamp(frac / fade_frac, 0.0, 1.0)
        return _blend_step_frames(prev_map, curr_map, mix, patch)

    fids = [fid for fid in effect["fixture_ids"] if fid in patch]
    total = len(fids)
    out: dict[str, dict] = {}
    if not total:
        return out

    if etype == "rainbow":
        base = beat_phase * effect.get("speed_mult", 0.25)
        spread = effect.get("spread", 1.0)
        sat = effect.get("saturation", 100.0) / 100.0
        smoothness = effect.get("smoothness", 100.0)
        dim = effect.get("dim")
        direction = effect.get("direction", "forward")
        for idx, fid in enumerate(fids):
            hue = _fixture_phase_offset(idx, total, spread, direction, base)
            if smoothness < 99.9:
                scaled = hue * 6.0
                sector = math.floor(scaled)
                hue = ((sector + _segment_mix(scaled - sector, smoothness / 100.0)) / 6.0) % 1.0
            r, g, b = colorsys.hsv_to_rgb(hue, sat, 1.0)
            rgb = [r * 100.0, g * 100.0, b * 100.0]
            _, _, roles, has_dim = patch[fid]
            out[str(fid)] = {"channels": _channel_frame_from_attrs(roles, has_dim, dim=dim, rgb=rgb)}
        return out

    if etype == "color_wave":
        base = beat_phase * effect.get("speed_mult", 0.25)
        spread = effect.get("spread", 1.0)
        colors = effect["colors"]
        smoothness = effect.get("smoothness", 100.0)
        dim = effect.get("dim")
        direction = effect.get("direction", "forward")
        for idx, fid in enumerate(fids):
            phase = _fixture_phase_offset(idx, total, spread, direction, base)
            rgb = _sample_palette(colors, phase, smoothness)
            _, _, roles, has_dim = patch[fid]
            out[str(fid)] = {"channels": _channel_frame_from_attrs(roles, has_dim, dim=dim, rgb=rgb)}
        return out

    if etype == "dimmer_wave":
        base = beat_phase * effect.get("speed_mult", 0.5)
        spread = effect.get("spread", 1.0)
        min_dim = effect.get("min_dim", 0.0)
        max_dim = effect.get("max_dim", 100.0)
        shape = effect.get("shape", "sine")
        smoothness = effect.get("smoothness", 0.0 if shape == "pulse" else 100.0) / 100.0
        width = effect.get("width", 0.5)
        rgb = effect.get("rgb")
        direction = effect.get("direction", "forward")
        for idx, fid in enumerate(fids):
            phase = _fixture_phase_offset(idx, total, spread, direction, base)
            wave = _dimmer_wave_level(phase, shape, width, smoothness)
            dim = min_dim + (max_dim - min_dim) * wave
            _, _, roles, has_dim = patch[fid]
            out[str(fid)] = {"channels": _channel_frame_from_attrs(roles, has_dim, dim=dim, rgb=rgb)}
        return out

    if etype == "beat_pulse":
        base = beat_phase * effect.get("speed_mult", 1.0)
        min_dim = effect.get("min_dim", 5.0)
        max_dim = effect.get("max_dim", 100.0)
        decay = effect.get("decay", 3.5)
        smoothness = effect.get("smoothness", 0.0) / 100.0
        spread = effect.get("spread", 0.0)
        rgb = effect.get("rgb")
        for idx, fid in enumerate(fids):
            offset = (idx / max(1, total)) * spread
            frac = (base - offset) % 1.0
            envelope = _beat_envelope(frac, decay, smoothness)
            dim = min_dim + (max_dim - min_dim) * envelope
            _, _, roles, has_dim = patch[fid]
            out[str(fid)] = {"channels": _channel_frame_from_attrs(roles, has_dim, dim=dim, rgb=rgb)}
        return out

    if etype == "strobe":
        mode = effect.get("mode", "auto")
        rate_hz = effect.get("rate_hz", 10.0)
        bpm_sync = effect.get("bpm_sync", False)
        speed_mult = effect.get("speed_mult", 4.0)
        duty = effect.get("duty", 0.4)
        rgb = effect.get("rgb")
        w = effect.get("w")
        hw_min = effect.get("hw_min", 140)
        hw_max = effect.get("hw_max", 250)
        override_dim = effect.get("override_dim", True)

        cycle = (beat_phase * speed_mult) % 1.0 if bpm_sync else (elapsed_s * rate_hz) % 1.0
        is_on = cycle < duty
        rate_norm = _clamp((rate_hz - 1.0) / 24.0, 0.0, 1.0)
        hw_val = int(round(hw_min + (hw_max - hw_min) * rate_norm))
        extra_base = {"white": w} if w is not None else {}

        for fid in fids:
            _, _, roles, has_dim = patch[fid]
            has_hw = bool(STROBE_ROLES.intersection(roles))
            use_hw = mode == "hardware" or (mode == "auto" and has_hw)
            if use_hw and has_hw:
                ch = _channel_frame_from_attrs(roles, has_dim, dim=100.0, rgb=rgb, extra=extra_base)
                for i, role in enumerate(roles):
                    if role in STROBE_ROLES:
                        ch[i] = hw_val
                out[str(fid)] = {"channels": ch, "dim_override": None}
            else:
                dim_val = 100.0 if is_on else 0.0
                ch = _channel_frame_from_attrs(roles, has_dim, dim=dim_val, rgb=rgb, extra=extra_base)
                out[str(fid)] = {
                    "channels": ch,
                    "dim_override": (1.0 if is_on else 0.0) if override_dim else None,
                }
        return out

    # blinder
    dim = effect.get("dim", 100.0)
    rgb = effect.get("rgb", [100.0, 86.0, 62.0])
    w = effect.get("w", 100.0)
    for fid in fids:
        _, _, roles, has_dim = patch[fid]
        out[str(fid)] = {
            "channels": _channel_frame_from_attrs(roles, has_dim, dim=dim, rgb=rgb, extra={"white": w}),
            "dim_override": None,
        }
    return out
