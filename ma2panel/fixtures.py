"""MA2 fixture export parsing and config persistence."""
import json
import os
import re
import tempfile
import xml.etree.ElementTree as ET


def local(tag) -> str:
    return tag.rsplit("}", 1)[-1] if isinstance(tag, str) else ""


def describe(root) -> str:
    """What the file contains, for the error text and the diagnostics: the real MA2 XML layout has not been seen yet."""
    names = {}
    for e in root.iter():
        names[local(e.tag)] = names.get(local(e.tag), 0) + 1
    top = ", ".join(f"{n}×{c}" for n, c in sorted(names.items(), key=lambda kv: -kv[1])[:8])
    first = next((e for e in root.iter() if local(e.tag).endswith("Fixture")), None)
    attrs = f"; атрибуты первого {local(first.tag)}: {', '.join(first.attrib) or 'нет'}" if first is not None else ""
    return f"корень <{local(root.tag)}>, элементы: {top}{attrs}"


def dmx_address(text: str) -> str:
    """"200" -> "1.200", as List Fixture shows it. ponytail: absolute address assumed ((universe-1)*512 + channel), seen only in universe 1."""
    if not text.isdigit() or int(text) < 1:
        return text
    n = int(text) - 1
    return f"{n // 512 + 1}.{n % 512 + 1:03d}"


# ponytail: the 3.9 export names no attributes and channel counts do not separate heads from LED bars (hall: Oxygen and Mini-B both 14),
# so heads are guessed from the type name only. The operator corrects it with «Голова» (one fixture or the whole type).
HEAD_TYPE = re.compile(r"(?i)\b(?:moving|mover|beam|sharpy|pointe|oxygen|robin|viper|mac\s?\w+|mh\d*|head)\b")


def guess_head(type_name: str) -> bool:
    return bool(HEAD_TYPE.search(type_name or ""))


def parse_group_export(xml_text: str, listed: dict) -> dict:
    """{group number: [fixture ids]} from an `Export Group` XML. listed: {n: name} from List Group.
    ponytail: the 3.9 group XML is unseen on the desk; members are any `fix_id`/`fixture_id` under <Group>, and the
    pool position `index` is taken as 0-based unless the names say it is the number itself."""
    try:
        root = ET.fromstring(xml_text)
    except ET.ParseError as e:
        raise ValueError(f"битый XML: {e}") from e
    found = {}
    for elem in root.iter():
        if local(elem.tag) != "Group" or not elem.get("index", "").isdigit():
            continue
        i, name = int(elem.get("index")), elem.get("name")
        n = i if name is not None and listed.get(i) == name and listed.get(i + 1) != name else i + 1
        ids = [int(v) for e in elem.iter() for k in ("fix_id", "fixture_id") if (v := e.get(k, "")).isdigit()]
        found[n] = list(dict.fromkeys(ids))
    if not found:
        raise ValueError(f"в XML не найдено групп ({describe(root)})")
    return found


def parse_export(xml_text: str, skipped: list | None = None) -> list[dict]:
    """Fixtures with a Fixture ID. skipped, if given, gets the names of <Fixture> entries without one (a channel-only
    patch, hall 2026-10-21): the panel commands by `Fixture N`, so it cannot drive them, but it must say so."""
    # ponytail: the real MA2 3.9 fixture XML has not been seen; the layout below is still a guess (see describe() in errors)
    try:
        root = ET.fromstring(xml_text)
    except ET.ParseError as e:
        raise ValueError(f"битый XML: {e}") from e
    if local(root.tag) != "MA":
        raise ValueError(f"некорректный XML-экспорт MA2 ({describe(root)})")
    found = []
    seen = set()
    had_fixture_elem = False
    for elem in root.iter():
        if local(elem.tag) != "Fixture":  # SubFixture, FixtureType and the like are not fixtures
            continue
        had_fixture_elem = True
        # The id the operator sees (FixId). A bare "index" is the 0-based pool position: using it would shift every id.
        raw_id = next((elem.get(key) for key in ("fixture_id", "id") if elem.get(key, "").isdigit()), None)
        if raw_id is None:
            if any(elem.get(key) for key in ("fixture_id", "id")):
                raise ValueError("неверный Fixture ID: импорт неполон")
            if skipped is not None:
                skipped.append(elem.get("name") or "?")
            continue
        fid = int(raw_id)
        if not 1 <= fid <= 9999:
            raise ValueError("Fixture ID вне поддерживаемого диапазона 1–9999")
        if fid in seen:
            raise ValueError(f"повтор id {fid}")
        seen.add(fid)
        params = list(dict.fromkeys(e.get("name") for e in elem.iter() if e is not elem
                                    and local(e.tag) in ("Attribute", "Channel", "SubAttribute") and e.get("name")))
        kind = next((e for e in elem.iter() if e is not elem and local(e.tag) == "FixtureType"), None)
        # MA2 3.9.60: <Patch><Address>200</Address></Patch>, the Patch element itself holds only whitespace
        texts = [e.text.strip() for e in elem.iter() if e is not elem and local(e.tag) in ("Address", "Patch") and (e.text or "").strip()]
        channels = sum(1 for e in elem.iter() if local(e.tag) == "Channel")
        entry = {"id": fid, "name": elem.get("name", ""),
                 "type": elem.get("type", elem.get("fixture_type", kind.get("name", "") if kind is not None else "")),
                 "params": params, "address": dmx_address(texts[0]) if texts else None}
        for node in elem.iter():
            if node is not elem and local(node.tag) != "SubFixture":
                continue
            for key, value in node.attrib.items():
                for axis in ("pan", "tilt"):
                    if key.lower() in (f"{axis}_dmx_invert", f"invert_{axis}_dmx", f"{axis}dmxinvert"):
                        flag = f"dmx_invert_{axis}"
                        entry[flag] = entry.get(flag, False) or value.strip().lower() in ("true", "yes", "1", "on")
        # Physical 3D mounting coordinates (<AbsolutePosition>) are stored separately from 2D plan icon coords (x, y).
        abs_pos = next((e for e in elem.iter() if local(e.tag) == "AbsolutePosition"), None)
        if abs_pos is not None:
            loc = next((e for e in abs_pos if local(e.tag) == "Location"), None)
            rot = next((e for e in abs_pos if local(e.tag) == "Rotation"), None)
            def _num(node, key):
                try:
                    return float(node.get(key)) if node is not None and node.get(key) is not None else 0.0
                except ValueError:
                    return 0.0
            px, py, pz = _num(loc, "x"), _num(loc, "y"), _num(loc, "z")
            rx, ry, rz = _num(rot, "x"), _num(rot, "y"), _num(rot, "z")
            if any(v != 0.0 for v in (px, py, pz, rx, ry, rz)):
                entry["physical_pos"] = {"x": px, "y": py, "z": pz, "rot_x": rx, "rot_y": ry, "rot_z": rz}
        if len(texts) > 1 or sum(local(e.tag) == "SubFixture" for e in elem.iter()) > 1:
            entry["patch_unsupported"] = True
        if channels and not params:
            entry["channels"] = channels  # the 3.9 export lists channels by index only, without attribute names
        found.append(entry)
    if not found:
        if not had_fixture_elem:
            return []
        raise ValueError(f"в XML не найдено приборов с fixture_id ({describe(root)})")
    return found


# MA2 attribute names of the plan's read-back; RGB fixtures in the MA2 library use COLORRGB1-3 for red, green, blue.
TYPE_ATTRS = {"DIM": "dim", "COLORRGB1": "r", "COLORRGB2": "g", "COLORRGB3": "b", "COLORRGB5": "w", "COLORRGBW": "w", "COLORW": "w", "WHITE": "w"}


def _float_attr(elem, key: str) -> float | None:
    raw = elem.get(key)
    if raw is None or raw == "":
        return None
    try:
        return float(raw)
    except ValueError:
        return None


def parse_fixture_type(xml_text: str) -> dict:
    """{dim, r, g, b}: 1-based DMX channel of each attribute, from an Export FixtureType file (<ChannelType attribute=.. coarse=..>).
    Only a single unshifted module instance is supported."""
    spec, root = {}, ET.fromstring(xml_text)
    has = set()
    axes = set()
    pos_channels: dict[str, dict] = {}
    extra_color = False
    has_cmy = False
    instances = [e for e in root.iter() if local(e.tag) == "Instance"]
    if (sum(local(e.tag) == "Module" for e in root.iter()) > 1
            or len(instances) > 1
            or any((e.get("module_index") or "0") != "0" or (e.get("patch") or "1") != "1" for e in instances)
            or any(local(e.tag) == "Instances" and not instances for e in root.iter())):
        return {"unsupported": True, "has": []}
    module = next((e for e in root.iter() if local(e.tag) == "Module"), root)
    for e in module.iter():
        if local(e.tag) != "ChannelType":
            continue
        attr = e.get("attribute") or ""
        if attr.upper().startswith("SHUTTER"):
            coarse = e.get("coarse", "")
            if coarse.isdigit() and 1 <= int(coarse) <= 64 and not e.get("fine"):
                spec["shutter"] = int(coarse)
                for child in e.iter():
                    name = (child.get("name") or "").strip().lower()
                    if re.fullmatch(r"(?:shutter\s+)?open(?:\s*\(\d+\))?", name):
                        key = "shutter_open"
                    elif re.fullmatch(r"(?:shutter\s+)?closed?(?:\s*\(\d+\))?", name):
                        key = "shutter_closed"
                    else:
                        key = None
                    lo, hi = child.get("from_dmx", ""), child.get("to_dmx", "")
                    if key and lo.isdigit() and hi.isdigit() and 0 <= int(lo) <= int(hi) <= 255:
                        spec.setdefault(key, []).append([int(lo), int(hi)])
                if not spec.get("shutter_open") and not spec.get("shutter_closed"):
                    sets = [c for c in e.iter() if local(c.tag) == "ChannelSet"]
                    funcs = [c for c in e.iter() if local(c.tag) == "ChannelFunction"]
                    if not sets and len(funcs) == 1:
                        fn = funcs[0]
                        sub = " ".join((fn.get(k) or "") for k in ("subattribute", "name")).lower()
                        f_val, t_val = _float_attr(fn, "from"), _float_attr(fn, "to")
                        pf, pt = _float_attr(fn, "physfrom"), _float_attr(fn, "physto")
                        lo_dmx, hi_dmx = fn.get("from_dmx"), fn.get("to_dmx")
                        dmx_full = (lo_dmx is None or lo_dmx == "0") and (hi_dmx is None or hi_dmx == "255")
                        if (f_val == 0.0 and t_val == 100.0 and pf is not None and pf > 0
                                and (pt is None or pt > 0) and dmx_full
                                and not any(w in sub for w in ("strob", "close", "pulse", "random"))):
                            spec["shutter_open"] = [[0, 255]]
            else:
                spec["unsupported"] = True
        attr_up = attr.upper()
        if attr_up in ("PAN", "TILT"):
            axes.add(attr_up)
        pos_key = (
            attr_up.lower() if attr_up in ("PAN", "TILT", "ZOOM", "FOCUS")
            else "zoom" if attr_up.startswith("ZOOM") and "zoom" not in pos_channels
            else "focus" if attr_up.startswith("FOCUS") and "focus" not in pos_channels
            else None
        )
        if pos_key and (pos_key not in pos_channels or attr_up == pos_key.upper()):
            coarse_raw = e.get("coarse") or ""
            if coarse_raw.isdigit() and 1 <= int(coarse_raw) <= 64:
                ch_info: dict = {"coarse": int(coarse_raw)}
                fine_raw = e.get("fine") or ""
                if fine_raw.isdigit() and 1 <= int(fine_raw) <= 64:
                    ch_info["fine"] = int(fine_raw)
                pf, pt = _float_attr(e, "physfrom"), _float_attr(e, "physto")
                if pf is None or pt is None:
                    for child in e.iter():
                        if local(child.tag) != "ChannelFunction":
                            continue
                        cpf, cpt = _float_attr(child, "physfrom"), _float_attr(child, "physto")
                        if cpf is not None and cpt is not None:
                            pf, pt = cpf, cpt
                            break
                if pf is not None and pt is not None and pf != pt:
                    ch_info["physfrom"] = pf
                    ch_info["physto"] = pt
                pos_channels[pos_key] = ch_info
        key = TYPE_ATTRS.get(attr.upper())
        if attr_up == "COLORRGB4":
            names = " ".join((child.get(k) or "") for child in e.iter() for k in ("name", "subattribute")).lower()
            if "white" in names and not any(word in names for word in ("amber", "yellow", "uv")):
                key = "w"
        # A wheel, CMY, white/amber emitter, or CT channel alone cannot prove white output from DMX dim.
        # Keep the rest of the profile (dim, footprint, strobe, pos, zoom, focus, and RGB when COLORRGB1..3 exist) usable.
        if attr.upper().startswith("COLOR") and key not in ("r", "g", "b"):
            extra_color = True
            if attr.upper().startswith("COLORCMY"):
                has_cmy = True
        if key and key not in spec and (e.get("coarse") or "").isdigit() and 1 <= int(e.get("coarse")) <= 64:
            spec[key] = int(e.get("coarse"))
        elif key:
            spec["unsupported"] = True
        for name in ("zoom", "focus"):
            if attr.upper().startswith(name.upper()):
                has.add(name)
        if attr.upper().startswith(("SHUTTER", "STROBE")):
            strobe = {"attr": attr}
            candidates = []
            special_modes = ("random", "rnd", "pulse", "ramp", "open", "close", "blackout",
                             "sound", "audio", "thunder", "lightning")
            for child in e.iter():
                if local(child.tag) not in ("ChannelFunction", "ChannelSet"):
                    continue
                bounds = {}
                for bound in ("from", "to"):
                    raw = next((child.get(k) for k in (f"{bound}_dmx", f"dmx_{bound}", bound) if child.get(k) is not None), None)
                    try:
                        dmx = float(raw)
                        if 0 <= dmx <= 255:
                            bounds[bound] = dmx
                    except (TypeError, ValueError):
                        pass
                name = (child.get("name") or "").lower()
                if "strob" in name and "from" in bounds and "to" in bounds and bounds["to"] > bounds["from"]:
                    regular = not any(mode in name for mode in special_modes)
                    candidates.append((regular, bounds["to"] - bounds["from"], bounds))
                if "open" in name and "from" in bounds:
                    strobe["open"] = round(bounds["from"] * 100 / 255, 1)
            if candidates and "open" in strobe:
                _, _, bounds = max(candidates, key=lambda candidate: candidate[:2])
                strobe.update({bound: round(dmx * 100 / 255, 1) for bound, dmx in bounds.items()})
                spec["strobe"] = strobe
                has.add("strobe")
    if axes == {"PAN", "TILT"}:
        has.add("pos")
    if not spec.get("unsupported") and (has_cmy or (extra_color and not all(k in spec for k in ("r", "g", "b")))):
        spec["color_unsupported"] = True
    if pos_channels:
        spec["pos_channels"] = pos_channels
    spec["has"] = sorted(has)
    return spec


def merge_fixtures(old: list[dict], found: list[dict], *, choices=None) -> list[dict]:
    """Preserve placement; only a one-to-one name/type match can be automatic.

    Ambiguous entries carry candidates until every choice is explicit. JSON keys
    are strings; null means keep this fixture new. Never consume candidates while
    deciding which groups are ambiguous: two new fixtures can share one old one.
    """
    merged = {f["id"]: {**f, "missing": True} for f in old}
    old_by_id = {f["id"]: f for f in old}
    # Reserve unchanged identities first. An ID reused by another fixture is
    # available as a transfer source even though that number is still present.
    def unchanged(f):
        previous = old_by_id.get(f['id'])
        identity = (f.get('name'), f.get('type'))
        if not previous or not all(identity) or identity != (previous.get('name'), previous.get('type')):
            return False
        peers = [n for n in found if n['id'] != f['id'] and (n.get('name'), n.get('type')) == identity]
        # A new row with the same generic name/type may be the old fixture at
        # another ID. Reserve this number only with unique unchanged patch data.
        return not peers or (previous.get('address') and f.get('address') == previous['address']
                             and all(n.get('address') and n['address'] != previous['address'] for n in peers))
    stable = {f['id'] for f in found if unchanged(f)}
    candidates, ambiguous = {}, {}
    for f in found:
        fid = f['id']
        if fid in stable:
            continue
        peers = [o for o in old if o['id'] not in stable and f.get('name') and f.get('type')
                 and (o.get('name'), o.get('type')) == (f['name'], f['type'])]
        previous = old_by_id.get(fid)
        candidates[fid] = ([previous] if previous is not None else []) + [o for o in peers if o['id'] != fid]
    claims = {}
    for options in candidates.values():
        for previous in options:
            claims[previous['id']] = claims.get(previous['id'], 0) + 1
    for fid, options in candidates.items():
        if fid in old_by_id or len(options) > 1 or any(claims[o['id']] > 1 for o in options):
            ambiguous[str(fid)] = options
    if choices is not None:
        if not isinstance(choices, dict) or set(choices) != set(ambiguous):
            raise ValueError("нужен явный выбор для каждого неоднозначного прибора")
        used = set()
        for fid, selected in choices.items():
            if selected is None:
                continue
            if type(selected) is not int or selected not in {o["id"] for o in ambiguous[fid]}:
                raise ValueError("выбранный прибор не входит в список кандидатов")
            if selected in used:
                raise ValueError("старый прибор нельзя использовать дважды")
            used.add(selected)
    resolved, consumed = {}, set()
    for f in found:
        fid = f["id"]
        key = str(fid)
        gone = candidates.get(fid, [])
        old_id = (choices[key] if choices is not None else None) if key in ambiguous else (gone[0]["id"] if gone else None)
        if old_id is not None:
            if old_id in consumed:
                raise ValueError("старый прибор нельзя использовать дважды")
            entry = {**old_by_id[old_id], "id": fid}
            if old_id != fid:
                entry["repatched_from"] = old_id
            consumed.add(old_id)
        elif key not in ambiguous and fid in old_by_id:
            if fid in consumed:
                raise ValueError("старый прибор нельзя использовать дважды")
            entry = dict(old_by_id[fid])
            consumed.add(fid)
        else:
            entry = {"id": fid, "label": f["name"] or f"#{fid}"}
            if fid in old_by_id:
                entry["identity_reset"] = True
        if any(entry.get(k) != f.get(k) for k in ("address", "type")) or old_id is not None:
            if entry.get("rdm"):
                entry["rdm"] = {k: v for k, v in entry["rdm"].items() if k != "address"}
                entry["rdm"]["stale"] = True
        entry.pop("footprint", None)  # export Channel count is not current profile evidence
        entry.pop("channels", None)
        entry.pop("patch_unsupported", None)
        if f.get("patch_unsupported"):
            entry["patch_unsupported"] = True
        entry.update(type=f["type"], name=f["name"], params=f.get("params", []), address=f["address"])
        for flag in ("dmx_invert_pan", "dmx_invert_tilt"):
            if flag in f:
                entry[flag] = f[flag]
        if "physical_pos" in f:
            entry["physical_pos"] = dict(f["physical_pos"])
        if "channels" in f:
            entry["channels"] = f["channels"]
        entry.pop("missing", None)
        entry.pop("ambiguous_candidates", None)
        if "moves" not in entry and guess_head(f["type"]):
            entry.update(moves=True, moves_auto=True)
        if key in ambiguous and choices is None:
            entry["ambiguous_candidates"] = [{"old_id": o["id"], "label": o.get("label", f"#{o['id']}")} for o in ambiguous[key]]
        resolved[fid] = entry
    merged = {fid: f for fid, f in merged.items() if fid not in consumed}
    merged.update(resolved)
    return [merged[fid] for fid in sorted(merged)]


def save_config(path: str, cfg: dict, *, before_replace=None) -> None:
    folder = os.path.dirname(os.path.abspath(path))
    with tempfile.NamedTemporaryFile("w", encoding="utf-8", dir=folder, suffix=".tmp", delete=False) as f:
        try:
            json.dump(cfg, f, ensure_ascii=False, indent=2)
            f.close()
            if before_replace is not None:
                before_replace()
            os.replace(f.name, path)
        finally:
            if os.path.exists(f.name):
                os.unlink(f.name)
