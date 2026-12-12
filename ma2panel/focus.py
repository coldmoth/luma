"""Focus markers, 16-bit DMX head position decoding, and 2D Delaunay followspot interpolation (stdlib only)."""
import math
import re

from .commands import ActionError, absolute, parse_label

MARKER_ICONS = ("target", "piano", "mic", "person", "podium")
HEX_COLOR_RE = re.compile(r"^#[0-9a-fA-F]{6}$")
VALID_SOURCES = ("dmx16", "dmx8", "panel", "manual")
_AREA_EPS = 1e-6
_EPS = 1e-12


def _finite_number(v) -> bool:
    return not isinstance(v, bool) and isinstance(v, (int, float)) and math.isfinite(v)


def attr_bounds(attr: str, cfg: dict | None = None) -> tuple[float, float]:
    defaults = {"pan": (-270.0, 270.0), "tilt": (-135.0, 135.0), "zoom": (0.0, 100.0), "focus": (0.0, 100.0)}
    spec = (cfg or {}).get("attrs", {}).get(attr) or {}
    lo = spec.get("min", defaults[attr][0])
    hi = spec.get("max", defaults[attr][1])
    return float(lo), float(hi)


def deg_to_pct(attr: str, deg: float, cfg: dict | None = None) -> float:
    lo, hi = attr_bounds(attr, cfg)
    if hi == lo:
        return 50.0
    return max(0.0, min(100.0, (float(deg) - lo) / (hi - lo) * 100.0))


def pct_to_deg(attr: str, pct: float, cfg: dict | None = None) -> float:
    lo, hi = attr_bounds(attr, cfg)
    return round(lo + max(0.0, min(100.0, float(pct))) / 100.0 * (hi - lo), 2)


def validate_calibration(cal: dict, cfg: dict | None = None, *, allow_extra: bool = False) -> dict:
    """Validate and normalize one fixture calibration entry. Never stores dim/color/strobe."""
    if not isinstance(cal, dict):
        raise ActionError("калибровка должна быть объектом")
    out: dict = {}
    for attr in ("pan", "tilt"):
        v = cal.get(attr)
        lo, hi = attr_bounds(attr, cfg)
        if not _finite_number(v) or not min(lo, hi) - 1e-6 <= float(v) <= max(lo, hi) + 1e-6:
            raise ActionError(f"{attr}: нужно число {min(lo, hi):g}…{max(lo, hi):g} градусов")
        out[attr] = round(max(min(lo, hi), min(max(lo, hi), float(v))), 2)
    for attr in ("zoom", "focus"):
        if attr in cal and cal[attr] is not None:
            v = cal[attr]
            if not _finite_number(v) or not 0.0 <= float(v) <= 100.0:
                raise ActionError(f"{attr}: нужно число 0…100%")
            out[attr] = round(float(v), 1)
    source = cal.get("source")
    if source is not None:
        if not isinstance(source, str) or source not in VALID_SOURCES:
            raise ActionError("неизвестный источник калибровки")
        out["source"] = source
    return out


def validate_marker_payload(action: dict, existing: dict | None = None) -> dict:
    """Validate focus_marker_save fields, preserving existing calibrations on edit."""
    label = parse_label(action)
    x = action.get("x", existing["x"] if existing else None)
    y = action.get("y", existing["y"] if existing else None)
    if not _finite_number(x) or not _finite_number(y) or not (0.0 <= float(x) <= 1.0 and 0.0 <= float(y) <= 1.0):
        raise ActionError("координаты маркера: нужны числа 0…1")
    icon = action.get("icon", existing.get("icon", "target") if existing else "target")
    if not isinstance(icon, str) or icon not in MARKER_ICONS:
        raise ActionError(f"иконка маркера: допустимы {', '.join(MARKER_ICONS)}")
    color = action.get("color", existing.get("color", "#f59e0b") if existing else "#f59e0b")
    if not isinstance(color, str) or not HEX_COLOR_RE.fullmatch(color):
        raise ActionError("цвет маркера: нужен #RRGGBB")
    return {
        "label": label,
        "icon": icon,
        "color": color,
        "x": round(float(x), 4),
        "y": round(float(y), 4),
        "calibrations": dict(existing.get("calibrations", {})) if existing else {},
    }


def validate_focus_markers(markers, cfg: dict | None = None) -> list[dict]:
    """Validate a list of focus_markers (e.g. when loading an auto-plan)."""
    if not isinstance(markers, list):
        raise ActionError("focus_markers: нужен список")
    seen: set[str] = set()
    out: list[dict] = []
    for row in markers:
        if not isinstance(row, dict):
            raise ActionError("focus_markers: элемент должен быть объектом")
        mid = row.get("id")
        if not isinstance(mid, str) or not mid.strip() or mid in seen:
            raise ActionError("focus_markers: неверный или дублирующийся id")
        seen.add(mid)
        base = validate_marker_payload(row)
        cals_raw = row.get("calibrations", {})
        if not isinstance(cals_raw, dict):
            raise ActionError("focus_markers.calibrations: нужен словарь")
        cals = {}
        for k, v in cals_raw.items():
            if not isinstance(k, str) or not k.isdigit() or int(k) <= 0:
                raise ActionError("focus_markers.calibrations: ключ должен быть ID прибора")
            cals[k] = validate_calibration(v, cfg)
        out.append({"id": mid, **base, "calibrations": cals})
    return out


def head_dmx_span(fixture: dict, dmx_map: dict) -> tuple[int, int] | None:
    """(start_addr, count) covering all pos_channels (coarse/fine) for one head."""
    start = absolute(fixture.get("address"))
    spec = (dmx_map or {}).get(fixture.get("type") or "")
    if fixture.get("missing") or fixture.get("patch_unsupported") or start is None or not spec:
        return None
    if spec.get("stale") or spec.get("unsupported"):
        return None
    pos_ch = spec.get("pos_channels")
    if not isinstance(pos_ch, dict) or "pan" not in pos_ch or "tilt" not in pos_ch:
        return None
    offsets = []
    for key in ("pan", "tilt", "zoom", "focus"):
        ch = pos_ch.get(key)
        if isinstance(ch, dict) and isinstance(ch.get("coarse"), int):
            offsets.append(ch["coarse"])
            if isinstance(ch.get("fine"), int):
                offsets.append(ch["fine"])
    if not offsets:
        return None
    lo, hi = min(offsets), max(offsets)
    return start + lo - 1, hi - lo + 1


def _read_channel_norm(start: int, ch_spec: dict, dmx: dict[int, float | int]) -> tuple[float | None, bool]:
    coarse_ch = ch_spec.get("coarse")
    if not isinstance(coarse_ch, int):
        return None, False
    coarse = dmx.get(start + coarse_ch - 1)
    if coarse is None:
        return None, False
    fine_ch = ch_spec.get("fine")
    if isinstance(fine_ch, int):
        fine = dmx.get(start + fine_ch - 1)
        if fine is None:
            return None, False
        raw16 = int(round(coarse)) * 256 + int(round(fine))
        return max(0.0, min(1.0, raw16 / 65535.0)), True
    return max(0.0, min(1.0, float(coarse) / 255.0)), False


def dmx_to_head_pos(
    fixture: dict,
    dmx: dict[int, float | int],
    dmx_map: dict,
    cfg: dict | None = None,
    *,
    include_beam: bool = True,
) -> dict | None:
    """Decode 16-bit (or 8-bit) DMX bytes into physical pan/tilt degrees and optional zoom/focus %."""
    start = absolute(fixture.get("address"))
    spec = (dmx_map or {}).get(fixture.get("type") or "")
    if fixture.get("missing") or fixture.get("patch_unsupported") or start is None or not spec:
        return None
    if spec.get("stale") or spec.get("unsupported"):
        return None
    pos_ch = spec.get("pos_channels")
    if not isinstance(pos_ch, dict) or "pan" not in pos_ch or "tilt" not in pos_ch:
        return None

    result: dict = {}
    is_16bit = False
    for attr in ("pan", "tilt"):
        ch_spec = pos_ch.get(attr)
        if not isinstance(ch_spec, dict):
            return None
        norm, bit16 = _read_channel_norm(start, ch_spec, dmx)
        if norm is None:
            return None
        is_16bit = is_16bit or bit16
        pf, pt = ch_spec.get("physfrom"), ch_spec.get("physto")
        if _finite_number(pf) and _finite_number(pt) and float(pf) != float(pt):
            lo, hi = min(float(pf), float(pt)), max(float(pf), float(pt))
        else:
            lo, hi = attr_bounds(attr, cfg)
        if fixture.get(f"dmx_invert_{attr}") is True:
            norm = 1.0 - norm
        deg = round(lo + norm * (hi - lo), 2)
        cfg_lo, cfg_hi = attr_bounds(attr, cfg)
        deg = round(max(min(cfg_lo, cfg_hi), min(max(cfg_lo, cfg_hi), deg)), 2)
        result[attr] = deg

    if include_beam:
        for attr in ("zoom", "focus"):
            ch_spec = pos_ch.get(attr)
            if isinstance(ch_spec, dict):
                norm, _ = _read_channel_norm(start, ch_spec, dmx)
                if norm is not None:
                    result[attr] = round(norm * 100.0, 1)

    result["source"] = "dmx16" if is_16bit else "dmx8"
    return result


def head_pos_to_dmx(
    fixture: dict,
    values: dict,
    dmx_map: dict,
    cfg: dict | None = None,
) -> dict[int, int]:
    """Encode head position (pan/tilt in 0..100% or degrees via values_pct, zoom/focus in 0..100%) to DMX bytes.
    Used by mock simulation to provide realistic 16-bit DMX bytes."""
    start = absolute(fixture.get("address"))
    spec = (dmx_map or {}).get(fixture.get("type") or "")
    if start is None or not spec or spec.get("stale") or spec.get("unsupported"):
        return {}
    pos_ch = spec.get("pos_channels")
    if not isinstance(pos_ch, dict):
        return {}
    out: dict[int, int] = {}
    for attr in ("pan", "tilt"):
        ch_spec = pos_ch.get(attr)
        if not isinstance(ch_spec, dict) or attr not in values:
            continue
        # values[attr] in mock simulation is 0..100% of cfg["attrs"][attr]
        deg = pct_to_deg(attr, values[attr], cfg)
        pf, pt = ch_spec.get("physfrom"), ch_spec.get("physto")
        if _finite_number(pf) and _finite_number(pt) and float(pf) != float(pt):
            lo, hi = min(float(pf), float(pt)), max(float(pf), float(pt))
        else:
            lo, hi = attr_bounds(attr, cfg)
        norm = max(0.0, min(1.0, (deg - lo) / (hi - lo))) if hi != lo else 0.5
        if fixture.get(f"dmx_invert_{attr}") is True:
            norm = 1.0 - norm
        if isinstance(ch_spec.get("fine"), int):
            val16 = int(round(norm * 65535))
            out[start + ch_spec["coarse"] - 1] = (val16 >> 8) & 0xFF
            out[start + ch_spec["fine"] - 1] = val16 & 0xFF
        elif isinstance(ch_spec.get("coarse"), int):
            out[start + ch_spec["coarse"] - 1] = int(round(norm * 255))
    for attr in ("zoom", "focus"):
        ch_spec = pos_ch.get(attr)
        if not isinstance(ch_spec, dict) or attr not in values:
            continue
        norm = max(0.0, min(1.0, float(values[attr]) / 100.0))
        if isinstance(ch_spec.get("fine"), int):
            val16 = int(round(norm * 65535))
            out[start + ch_spec["coarse"] - 1] = (val16 >> 8) & 0xFF
            out[start + ch_spec["fine"] - 1] = val16 & 0xFF
        elif isinstance(ch_spec.get("coarse"), int):
            out[start + ch_spec["coarse"] - 1] = int(round(norm * 255))
    return out


# --- 2D Delaunay triangulation (Bowyer-Watson) & Followspot interpolation ---

def _dedup_points(points: list[dict]) -> list[dict]:
    """Keep unique (x, y) coordinates (latest wins if two markers sit on the exact same spot)."""
    unique: list[dict] = []
    for pt in points:
        x, y = float(pt["x"]), float(pt["y"])
        replaced = False
        for i, existing in enumerate(unique):
            if math.hypot(existing["x"] - x, existing["y"] - y) < 1e-7:
                unique[i] = {**pt, "x": x, "y": y}
                replaced = True
                break
        if not replaced:
            unique.append({**pt, "x": x, "y": y})
    return unique


def has_non_collinear(points: list[dict]) -> bool:
    pts = _dedup_points(points)
    n = len(pts)
    if n < 3:
        return False
    for i in range(n - 2):
        x0, y0 = pts[i]["x"], pts[i]["y"]
        for j in range(i + 1, n - 1):
            x1, y1 = pts[j]["x"], pts[j]["y"]
            dx1, dy1 = x1 - x0, y1 - y0
            for k in range(j + 1, n):
                area2 = abs(dx1 * (pts[k]["y"] - y0) - dy1 * (pts[k]["x"] - x0))
                if area2 > _AREA_EPS:
                    return True
    return False


def _in_circumcircle(
    px: float, py: float,
    ax: float, ay: float,
    bx: float, by: float,
    cx: float, cy: float,
) -> bool:
    """Strictly inside circumcircle test (oriented CCW)."""
    orient = (bx - ax) * (cy - ay) - (by - ay) * (cx - ax)
    if orient < 0:
        bx, by, cx, cy = cx, cy, bx, by
    adx, ady = ax - px, ay - py
    bdx, bdy = bx - px, by - py
    cdx, cdy = cx - px, cy - py
    det = (
        (adx * adx + ady * ady) * (bdx * cdy - bdy * cdx)
        - (bdx * bdx + bdy * bdy) * (adx * cdy - ady * cdx)
        + (cdx * cdx + cdy * cdy) * (adx * bdy - ady * bdx)
    )
    return det > _EPS


def delaunay_triangulate(coords: list[tuple[float, float]]) -> list[tuple[int, int, int]]:
    """2D Bowyer-Watson Delaunay triangulation returning index triples (i, j, k)."""
    n = len(coords)
    if n < 3:
        return []
    xs = [c[0] for c in coords]
    ys = [c[1] for c in coords]
    min_x, max_x = min(xs), max(xs)
    min_y, max_y = min(ys), max(ys)
    dmax = max(max_x - min_x, max_y - min_y, 1.0)
    mid_x, mid_y = (min_x + max_x) * 0.5, (min_y + max_y) * 0.5

    # Super-triangle enclosing all points comfortably
    pts = list(coords) + [
        (mid_x - 20.0 * dmax, mid_y - dmax),
        (mid_x, mid_y + 20.0 * dmax),
        (mid_x + 20.0 * dmax, mid_y - dmax),
    ]
    triangles: list[tuple[int, int, int]] = [(n, n + 1, n + 2)]

    for p_idx in range(n):
        px, py = pts[p_idx]
        bad: list[tuple[int, int, int]] = []
        for tri in triangles:
            ax, ay = pts[tri[0]]
            bx, by = pts[tri[1]]
            cx, cy = pts[tri[2]]
            if _in_circumcircle(px, py, ax, ay, bx, by, cx, cy):
                bad.append(tri)

        edge_counts: dict[tuple[int, int], int] = {}
        edge_dir: dict[tuple[int, int], tuple[int, int]] = {}
        for tri in bad:
            for u, v in ((tri[0], tri[1]), (tri[1], tri[2]), (tri[2], tri[0])):
                key = (u, v) if u < v else (v, u)
                edge_counts[key] = edge_counts.get(key, 0) + 1
                edge_dir[key] = (u, v)

        bad_set = set(bad)
        triangles = [tri for tri in triangles if tri not in bad_set]

        for key, count in edge_counts.items():
            if count == 1:
                u, v = edge_dir[key]
                triangles.append((u, v, p_idx))

    # Drop triangles connected to super-triangle or degenerate zero-area triangles
    final: list[tuple[int, int, int]] = []
    for i, j, k in triangles:
        if i >= n or j >= n or k >= n:
            continue
        ax, ay = coords[i]
        bx, by = coords[j]
        cx, cy = coords[k]
        if abs((bx - ax) * (cy - ay) - (by - ay) * (cx - ax)) > _EPS:
            final.append((i, j, k))
    return final


def _boundary_edges(triangles: list[tuple[int, int, int]]) -> list[tuple[int, int]]:
    counts: dict[tuple[int, int], int] = {}
    for i, j, k in triangles:
        for u, v in ((i, j), (j, k), (k, i)):
            key = (u, v) if u < v else (v, u)
            counts[key] = counts.get(key, 0) + 1
    return [edge for edge, count in counts.items() if count == 1]


def _all_edges(triangles: list[tuple[int, int, int]]) -> set[tuple[int, int]]:
    edges: set[tuple[int, int]] = set()
    for i, j, k in triangles:
        for u, v in ((i, j), (j, k), (k, i)):
            edges.add((u, v) if u < v else (v, u))
    return edges


def detect_pan_wrap(points: list[dict], triangles: list[tuple[int, int, int]]) -> bool:
    """True if any edge of the Delaunay triangulation jumps by more than 180 degrees in Pan."""
    for u, v in _all_edges(triangles):
        if abs(float(points[u]["pan"]) - float(points[v]["pan"])) > 180.0:
            return True
    return False


def _weighted_interp(pts: list[dict], indices: tuple[int, ...], weights: tuple[float, ...], include_beam: bool) -> dict:
    pan = sum(w * float(pts[idx]["pan"]) for idx, w in zip(indices, weights))
    tilt = sum(w * float(pts[idx]["tilt"]) for idx, w in zip(indices, weights))
    out: dict = {"pan": round(pan, 2), "tilt": round(tilt, 2)}
    if include_beam:
        for attr in ("zoom", "focus"):
            num = 0.0
            den = 0.0
            for idx, w in zip(indices, weights):
                v = pts[idx].get(attr)
                if v is not None:
                    num += w * float(v)
                    den += w
            if den > 1e-9:
                out[attr] = round(num / den, 1)
    return out


def interpolate_head(
    points: list[dict],
    x: float,
    y: float,
    *,
    include_beam: bool = True,
) -> dict | None:
    """Interpolate (pan, tilt, optional zoom/focus) for (x, y) using Delaunay barycentric interpolation.

    - Exact (0° error) at every calibrated marker.
    - Inside convex hull: barycentric interpolation on the containing Delaunay triangle.
    - Outside convex hull: clamped to the nearest point on the hull boundary (edge or vertex).
    - Returns None when fewer than 3 non-collinear calibrated points exist.
    """
    pts = _dedup_points(points)
    if not has_non_collinear(pts):
        return None
    coords = [(p["x"], p["y"]) for p in pts]
    triangles = delaunay_triangulate(coords)
    if not triangles:
        return None
    pan_wrap = detect_pan_wrap(pts, triangles)
    qx, qy = float(x), float(y)

    # Check containing triangle
    for i, j, k in triangles:
        x0, y0 = coords[i]
        x1, y1 = coords[j]
        x2, y2 = coords[k]
        denom = (y1 - y2) * (x0 - x2) + (x2 - x1) * (y0 - y2)
        if abs(denom) < _EPS:
            continue
        w0 = ((y1 - y2) * (qx - x2) + (x2 - x1) * (qy - y2)) / denom
        w1 = ((y2 - y0) * (qx - x2) + (x0 - x2) * (qy - y2)) / denom
        w2 = 1.0 - w0 - w1
        if w0 >= -1e-9 and w1 >= -1e-9 and w2 >= -1e-9:
            w0 = max(0.0, w0)
            w1 = max(0.0, w1)
            w2 = max(0.0, w2)
            total = w0 + w1 + w2
            w0, w1, w2 = w0 / total, w1 / total, w2 / total
            res = _weighted_interp(pts, (i, j, k), (w0, w1, w2), include_beam)
            res["clamped"] = False
            res["pan_wrap_warning"] = pan_wrap
            return res

    # Outside convex hull: project onto nearest boundary edge / vertex
    best_dist2 = float("inf")
    best_edge = None
    best_t = 0.0
    for u, v in _boundary_edges(triangles):
        xu, yu = coords[u]
        xv, yv = coords[v]
        dx, dy = xv - xu, yv - yu
        len2 = dx * dx + dy * dy
        t = 0.0 if len2 <= _EPS else max(0.0, min(1.0, ((qx - xu) * dx + (qy - yu) * dy) / len2))
        cx, cy = xu + t * dx, yu + t * dy
        dist2 = (qx - cx) ** 2 + (qy - cy) ** 2
        if dist2 < best_dist2:
            best_dist2 = dist2
            best_edge = (u, v)
            best_t = t

    if best_edge is None:
        return None
    u, v = best_edge
    res = _weighted_interp(pts, (u, v), (1.0 - best_t, best_t), include_beam)
    res["clamped"] = True
    res["pan_wrap_warning"] = pan_wrap
    return res


def calibration_points_for_fixture(
    markers: list[dict],
    fixture_id: int,
    *,
    exclude_marker_id: str | None = None,
) -> list[dict]:
    """Collect calibrated marker points for one fixture_id."""
    key = str(fixture_id)
    pts: list[dict] = []
    for m in markers or []:
        if exclude_marker_id is not None and m.get("id") == exclude_marker_id:
            continue
        cal = (m.get("calibrations") or {}).get(key)
        if isinstance(cal, dict) and _finite_number(cal.get("pan")) and _finite_number(cal.get("tilt")):
            pts.append({
                "id": m.get("id"),
                "x": float(m["x"]),
                "y": float(m["y"]),
                "pan": float(cal["pan"]),
                "tilt": float(cal["tilt"]),
                "zoom": float(cal["zoom"]) if _finite_number(cal.get("zoom")) else None,
                "focus": float(cal["focus"]) if _finite_number(cal.get("focus")) else None,
            })
    return pts


def fixture_follow_status(markers: list[dict], fixture_id: int) -> dict:
    """Return calibration count, follow readiness, and pan_wrap_warning for one fixture."""
    pts = calibration_points_for_fixture(markers, fixture_id)
    dedup = _dedup_points(pts)
    ready = has_non_collinear(dedup)
    pan_wrap = False
    if ready:
        tris = delaunay_triangulate([(p["x"], p["y"]) for p in dedup])
        pan_wrap = detect_pan_wrap(dedup, tris)
    return {"count": len(pts), "ready": ready, "pan_wrap_warning": pan_wrap}
