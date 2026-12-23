"""Panel action -> MA2 command lines. No network."""
import json
import math
import re

SIMPLE = {"scene_fader", "scene_go", "scene_off", "scene_flash_start", "scene_flash_stop", "scene_flash_ping", "blackout", "master", "page_go", "halt", "resume"}
FULL = {"scene_fade", "select_group", "select_fixtures", "dim", "color", "clear", "programmer_clear", "store_scene", "layout_save", "fixtures_fetch", "show_identify", "show_bind", "show_open_plan", "shows_list", "show_load", "show_new", "show_save", "show_delete",
        "nudge", "jog", "aim", "move_start", "move", "zoom", "focus", "strobe", "preset_save", "preset_go", "preset_delete",
        "focus_marker_save", "focus_marker_delete", "focus_marker_calibrate", "focus_marker_predict", "focus_marker_go", "focus_follow",
        "truss_save", "truss_delete",
        "bpm_set", "scene_flash_start", "scene_flash_stop", "scene_flash_ping", "scene_kind_set", "scene_reorder", "scene_page_set", "desk_pages_save", "custom_colors_save",
        "group_master_set", "group_masters_reset",
        "chaser_create", "chaser_update", "chaser_generate",
        "chaser_draft_start", "chaser_draft_capture", "chaser_draft_add_scene",
        "chaser_draft_remove_step", "chaser_draft_preview", "chaser_draft_cancel", "chaser_draft_commit",
        "group_save", "group_delete", "beam_home", "beam_invert", "scene_create", "scene_local_update", "scenes_import", "page_save",
        "scene_rename", "scene_delete", "scenes_delete_batch", "hall_save", "fixture_flag", "ma2_read", "ma2_import",
        "ma2_group_go", "ma2_preset_go", "group_store_ma2", "plan_copy", "dmx_map", "undo",
        "scene_slot_find", "scene_slot_cancel", "rdm_list", "rdm_link", "rdm_identify", "patch_plan", "patch_apply", "import_confirm_merge",
        "rdm_prepare", "rdm_start", "rdm_stop", "rdm_check", "blackout_clear"}
SLIDERS = {"scene_fader", "master", "dim", "color", "move", "jog", "zoom", "focus", "strobe", "focus_follow"}
# Lines built from the plan's fixture and executor numbers: refused while the desk has another show open.
# Blackout, Master, page change and Stop stay available.
PLAN_WRITES = (SLIDERS - {"master"}) | {"select_group", "select_fixtures", "store_scene", "nudge", "aim", "move_start", "preset_go",
                                        "focus_marker_go", "scene_go", "scene_off", "scene_flash_start", "scene_flash_stop",
                                        "scene_create", "chaser_create", "chaser_update", "chaser_generate",
                                        "chaser_draft_start", "chaser_draft_capture", "chaser_draft_add_scene",
                                        "chaser_draft_remove_step", "chaser_draft_preview", "chaser_draft_commit",
                                        "scene_rename", "page_save",
                                        "ma2_group_go", "ma2_preset_go", "group_store_ma2"}


# Status describes admission by action. Payload, target and per-line validation still run at execution.
LINK_REQUIRED = PLAN_WRITES | {"master", "bpm_set", "blackout", "page_go", "clear", "programmer_clear", "patch_apply", "rdm_identify", "show_save", "show_load", "show_new", "undo"}
READINESS_ACTIONS = {
    "view": {"show_status", "shows_list"},
    "plan": {"group_save", "group_delete", "desk_pages_save", "custom_colors_save", "scene_page_set", "layout_save", "hall_save", "fixture_flag", "scene_fade", "scene_kind_set", "scene_reorder",
             "preset_save", "preset_delete", "focus_marker_save", "focus_marker_delete",
             "focus_marker_calibrate", "focus_marker_predict",
             "truss_save", "truss_delete",
             "show_bind", "show_open_plan", "show_load", "show_new", "show_save", "show_delete", "plan_copy", "plan_editing",
             "edit_begin", "edit_end", "fixtures_fetch", "scenes_import", "scene_local_update", "scene_delete", "scenes_delete_batch"},
    "light": PLAN_WRITES | {"scene_slot_find", "scene_flash_ping", "highlight", "group_master_set", "group_masters_reset"},
    "general": {"master", "bpm_set", "blackout", "page_go", "clear", "programmer_clear"},
    "recovery": {"halt", "resume", "link_connect", "link_drop", "show_identify", "highlight_off",
                 "highlight_ping", "scene_flash_stop", "rdm_stop", "rdm_check", "scene_slot_cancel", "chaser_draft_cancel", "undo", "blackout_clear"},
}


def failure(err, code="action_failed", params=None):
    return {"ok": False, "err": err, "code": code, "params": params or {}}


class ActionError(Exception):
    def __init__(self, message, *, code=None, params=None):
        super().__init__(message)
        self.code = code
        self.params = params


def nudge_step(action, cfg):
    attr = action.get("attr")
    if attr not in ("pan", "tilt"):
        raise ActionError("шаг: нужен attr pan/tilt")
    step = action.get("step", cfg["attrs"][attr].get("step", 2))
    if isinstance(step, bool) or not isinstance(step, (int, float)) or not math.isfinite(step) or not 0 < step <= 10:
        raise ActionError(f"шаг {attr} должен быть от 0 до 10 градусов (attrs.{attr}.step)")
    return step


def _value(action, key):
    v = action.get(key)
    if isinstance(v, bool) or not isinstance(v, (int, float)) or not 0 <= v <= 100:
        raise ActionError(f"{key}: нужно число 0-100")
    return f"{round(v, 1):g}"


def fade_suffix(action, cfg):
    """Programmer fade for dim and colour; "" when absent or 0. `At 50 Fade 2`: MA2 3.9 manual p. 466; fade_fmt in config.json."""
    s = action.get("fade", 0)
    if isinstance(s, bool) or not isinstance(s, (int, float)) or not 0 <= s <= 30:
        raise ActionError("fade: нужно число 0-30")
    return cfg.get("fade_fmt", " Fade {s}").format(s=f"{s:g}") if s else ""


def find(items, id_):
    for item in items:
        if item["id"] == id_:
            return item
    raise ActionError(f"неизвестный id: {id_!r}")


def page_number(action: dict, key: str = "n") -> int:
    n = action.get(key)
    if type(n) is not int or not 1 <= n <= 999:
        raise ActionError("страница: нужно число 1-999")
    return n


def exec_page(ex: str) -> int:
    return int(str(ex).split(".")[0])


def store_lines(ex: str, label: str) -> list[str]:
    """No SaveShow: saving the whole show is the operator's decision, never the panel's."""
    return [f"StoreLook Executor {ex} Cue 1 /Source=Output", f'Label Executor {ex} "{label}"']


ECHO = re.compile(r"(?i)\s*executing\s*:")  # MA2 3.9.60 starts every reply with "Executing : <the command>"
PROMPT_PREFIX = re.compile(r"^(?:\s*(?:[A-Za-z0-9_.:/-]*\[[^\]\r\n]+\](?:[ \t]+[A-Za-z0-9_.:/()-]+)?|[A-Za-z][A-Za-z0-9_.:/-]*)>/?\s*)+")
PROMPT_ONLY = re.compile(r"^\s*(?:[A-Za-z0-9_.:/-]*\[[^\]\r\n]+\](?:[ \t]+[A-Za-z0-9_.:/()-]+)?|[A-Za-z][A-Za-z0-9_.:/-]*)>/?\s*$")
DASH_SEP = re.compile(r"^\s*-{2,}(?:\s+-{2,})*\s*$")


def _strip_prompt_prefix(line: str) -> str:
    """Remove leading console prompts such as '[Group]>' or 'Fixture>' from a single line."""
    if PROMPT_ONLY.fullmatch(line):
        return ""
    return PROMPT_PREFIX.sub("", line).strip()


def _reply_lines(reply: str):
    """Ignore standalone prompts, dashed table separators, and bare List command echoes."""
    for raw_line in reply.splitlines():
        line = _strip_prompt_prefix(raw_line)
        if (line and not ECHO.match(line) and not DASH_SEP.fullmatch(line)
                and not re.fullmatch(
                    r"List\s+(?:Executor\s+\d+\.\d+(?:\s+Thru\s+\d+\.\d+)?|Group\s+\d+(?:\s+Thru\s+\d+)?|Preset\s+\d+\.\d+(?:\s+Thru\s+\d+\.\d+)?|FixtureType|Page|Layout|Sequence)",
                    line,
                    re.I,
                )):
            yield line


def _find_table_columns(header_line: str) -> list[tuple[str, int, int]]:
    """Find (column_name, start, end) slices in a fixed-width MA2 List header line."""
    spans = [(m.group(), m.start()) for m in re.finditer(r"\S+", header_line)]
    return [
        (name, start, spans[i + 1][1] if i + 1 < len(spans) else -1)
        for i, (name, start) in enumerate(spans)
    ]


def _extract_table_col(line: str, columns: list[tuple[str, int, int]], name: str) -> str:
    for col_name, start, end in columns:
        if col_name.casefold() == name.casefold():
            return (line[start:] if end == -1 else line[start:end]).strip()
    return ""


def exec_verdict(reply: str, ex: str, empty_re: re.Pattern) -> tuple[str, str]:
    if any(e == ex for e, _ in parse_executors(reply)) or any(
        re.search(rf"(?<![\w.]){re.escape(ex)}(?![\w.])", line) for line in _reply_lines(reply)
    ):
        return "occupied", f"executor {ex} уже занят: перезапись запрещена"
    if empty_re.search(reply):
        return "empty", "пустое место подтверждено пультом"
    return "unknown", (f"ответ пульта на List Executor {ex} не распознан: место не считается свободным. "
                       "Сырой ответ — в Диагностике; если пульт так сообщает о пустом месте, "
                       "впишите шаблон в ma2.exec_empty_regex")


def unrecognised_lines(reply: str) -> int:
    lines = list(_reply_lines(reply))
    # A completed transport frame with no catalogue data is still unknown,
    # not evidence of an empty address range. Surface it through the existing warning.
    return sum(not parse_executors(line) for line in lines) if lines else 1


# An executor row: an optional leading word ("Executor", or "Exec" as the desk's other List replies use a short one),
# an optional pool number, the page.number, the same page.number once more if repeated, then the name.
# ponytail: real List Executor rows were never captured; widen here when the hall shows them.
EXEC_ROW = re.compile(r"\s*(?:(?:Executor|Exec)\s+)?(?:\d+\s+)?(\d+\.\d+)\s+(?:\1\s+)?(.+?)\s*$", re.I)
EXEC_NAME_KV = re.compile(r"(?:^|\s)Name=(.*?)(?=\s+[A-Za-z][A-Za-z0-9_.]*=|$)")


def parse_executors_meta(reply: str) -> list[tuple[str, str, dict]]:
    """(exec, label, meta) from a `List Executor` reply, preserving Chaser=on and desk source."""
    from .scene_runtime import _parse_tabular_exec_options
    found = []
    table_lines = [PROMPT_PREFIX.sub("", line) for line in reply.splitlines()]
    for line in _reply_lines(reply):
        if is_error_reply(line) or re.match(r"(?i)^(?:warning|no\.?\s+name)\b", line):
            continue
        m = EXEC_ROW.match(line)
        if not m:
            continue
        body = m[2]
        kv_name = EXEC_NAME_KV.search(body)
        raw_label = kv_name[1] if kv_name else re.split(r"\s{2,}", body)[0]
        label = raw_label.replace('"', "").strip()
        if label:
            meta: dict = {"source": "desk"}
            options = dict(_parse_tabular_exec_options(table_lines, line)) if "=" not in body else {}
            if re.search(r"(?:^|\s)Chaser=(?:on|yes)(?:\s|$)", body, re.I) or options.get("Chaser", "").lower() in ("on", "yes"):
                meta["kind"] = "chaser"
            found.append((m[1], label, meta))
    return found


def parse_executors(reply: str) -> list[tuple[str, str]]:
    """(exec, label) from a `List Executor` reply."""
    return [(ex, label) for ex, label, _ in parse_executors_meta(reply)]


def can_move(fixture: dict, cfg: dict | None = None) -> bool:
    """Heads: explicit fixture attributes/flag, or Pan+Tilt from a current confirmed type."""
    profile = (cfg or {}).get("dmx_map", {}).get(fixture.get("type"), {})
    return not fixture.get("missing") and (fixture.get("moves") is True or any(str(p).lower() in ("pan", "tilt") for p in fixture.get("params") or [])
            or not profile.get("stale") and not profile.get("unsupported") and "pos" in profile.get("has", []))


def parse_ma2_objects(reply: str, pattern: str, preset_type: int | None = None) -> list[dict]:
    """Catalogue rows from the site's assumed List format; never infer fixture membership."""
    cleaned_lines = []
    for raw_line in reply.splitlines():
        line = _strip_prompt_prefix(raw_line)
        if line and not ECHO.match(line) and not DASH_SEP.fullmatch(line):
            cleaned_lines.append(line)
    cleaned = "\n".join(cleaned_lines)
    found = {}
    for match in re.finditer(pattern, cleaned):
        row = match.groupdict()
        if preset_type is not None and row.get("type") and int(row["type"]) != preset_type:
            continue
        n, name = int(row["n"]), (row["name"] or row.get("name2") or "").strip()
        if 1 <= n <= 999 and name:
            entry = {"n": n, "name": name}
            if row.get("ids") and re.fullmatch(r"\d+(?:[ ,+]+\d+)*", row["ids"]):
                entry["ids"] = list(dict.fromkeys(map(int, re.findall(r"\d+", row["ids"]))))
            found[n] = entry
    if not found:
        # Fallback for fixed-width MA2 tables with header + dashed separator ("No.  Name ... / ---").
        raw_lines = [_strip_prompt_prefix(ln) for ln in reply.splitlines()]
        for idx in range(len(raw_lines) - 1):
            if DASH_SEP.fullmatch(raw_lines[idx + 1]) and "name" in raw_lines[idx].lower() and re.search(r"\bno\.?\b", raw_lines[idx], re.I):
                cols = _find_table_columns(raw_lines[idx])
                no_col = next((c[0] for c in cols if c[0].rstrip(".").lower() == "no"), None)
                name_col = next((c[0] for c in cols if c[0].lower() == "name"), None)
                if no_col and name_col:
                    for data_ln in raw_lines[idx + 2:]:
                        if not data_ln or ECHO.match(data_ln) or is_error_reply(data_ln):
                            continue
                        no_val = _extract_table_col(data_ln, cols, no_col)
                        name_val = _extract_table_col(data_ln, cols, name_col).strip('"')
                        if preset_type is not None:
                            m_no = re.fullmatch(r"(\d+)\.(\d+)", no_val)
                            if not m_no or int(m_no[1]) != preset_type:
                                continue
                            n = int(m_no[2])
                        else:
                            if not no_val.isdigit():
                                continue
                            n = int(no_val)
                        if 1 <= n <= 999 and name_val:
                            found[n] = {"n": n, "name": name_val}
                break
    return list(found.values())


def group_slot_empty(reply: str, n: int, pattern: str, empty_pattern: str) -> bool:
    """Only an explicit empty response is safe; echoes/prompts alone prove nothing."""
    if is_error_reply(reply) or any(row["n"] == n for row in parse_ma2_objects(reply, pattern)):
        return False
    lines = []
    for raw_line in reply.splitlines():
        line = _strip_prompt_prefix(raw_line)
        if line and not ECHO.match(line) and not DASH_SEP.fullmatch(line) and line.lower() != f"List Group {n}".lower():
            if re.search(rf"(?i)\bgroup\b\D*\b{n}\b", line):  # any row naming this group: occupied, whatever the regexes say
                return False
            lines.append(line)
    return bool(lines) and all(re.fullmatch(empty_pattern, line) for line in lines)


def parse_running(reply: str) -> dict[str, bool]:
    """exec -> running, only for lines that carry a status word."""
    state = {}
    ambiguous = set()
    for line in _reply_lines(reply):
        if is_error_reply(line) or re.match(r"(?i)^(?:warning|no\.?\s+name)\b", line):
            continue
        m = EXEC_ROW.match(line)
        if not m:
            continue
        cols = re.split(r"\s{2,}", m[2])[1:]
        words = {w.lower() for col in cols for w in col.split()}
        on = bool(words & {"running", "on", "active"})
        off = bool(words & {"off", "stopped"})
        if on == off:
            ambiguous.add(m[1])
        elif m[1] in state and state[m[1]] != on:
            ambiguous.add(m[1])
        else:
            state[m[1]] = on
    # A later row cannot turn conflicting or missing evidence into a known status.
    return {ex: value for ex, value in state.items() if ex not in ambiguous}


def movers(ids: list[int], cfg: dict) -> list[int]:
    moving = {f["id"] for f in cfg["fixtures"] if can_move(f, cfg)}
    return [id_ for id_ in ids if id_ in moving]


def scale(attr: str, v: float, cfg: dict) -> str:
    spec = cfg["attrs"][attr]
    x = round(spec["min"] + v / 100 * (spec["max"] - spec["min"]), 1)
    return f"{x:g}" if x else "0"


def attr_lines(values: dict[str, float], cfg: dict) -> list[str]:
    return [cfg["attrs"][attr]["cmd"].format(v=scale(attr, values[attr], cfg))
            for attr in ("pan", "tilt", "zoom", "focus", "strobe") if attr in values]


def head_lines(values: dict[int, dict[str, float]], cfg: dict) -> list[str]:
    """Pan/Tilt/... lines, each group of attribute lines behind its own explicit `Fixture` line."""
    if not values:
        return []
    first = next(iter(values.values()))
    if all(value == first for value in values.values()):
        return [select_line(list(values))] + attr_lines(first, cfg)
    # ponytail: по строке выбора на голову; заменить на одну команду, если в зале найдётся синтаксис
    lines = []
    for id_, value in values.items():
        lines.append(select_line([id_]))
        lines.extend(attr_lines(value, cfg))
    return lines


def select_line(ids: list[int]) -> str:
    return "Fixture " + " + ".join(map(str, ids))


def apply_move(base: dict[int, dict[str, float]], dx: float, dy: float) -> dict[int, dict[str, float]]:
    return {id_: {"pan": round(min(100, max(0, value["pan"] + dx)), 1),
                  "tilt": round(min(100, max(0, value["tilt"] + dy)), 1)}
            for id_, value in base.items()}


def check_move(action: dict) -> tuple[float, float]:
    values = (action.get("dx"), action.get("dy"))
    if any(isinstance(v, bool) or not isinstance(v, (int, float)) or not -100 <= v <= 100
           for v in values):
        raise ActionError("dx, dy: нужны числа -100…100")
    return tuple(float(v) for v in values)


def check_jog(action: dict) -> tuple[float, float]:
    """Joystick step in degrees since the last one: relative, so the desk and the panel can turn the same head."""
    values = (action.get("pan"), action.get("tilt"))
    if any(isinstance(v, bool) or not isinstance(v, (int, float)) or not -45 <= v <= 45 for v in values):
        raise ActionError("jog: pan, tilt — числа -45…45 градусов")
    if type(action.get("mirror", False)) is not bool:
        raise ActionError("mirror: true или false")
    return tuple(round(float(v), 2) for v in values)


def mirrored(ids: list[int], cfg: dict) -> set[int]:
    """Mirror mode: the left half of the heads on the plan (by x; unplaced ones by number) turns Pan the other way, so the
    beams close in and open out instead of moving in parallel. With an odd count the middle head moves as usual."""
    place = sorted(ids, key=lambda i: (find(cfg["fixtures"], i).get("x", 0.5), i))
    return set(place[:len(place) // 2])


def pan_flip(fixture: dict, mirror: set[int]) -> bool:
    return (fixture.get("flip_pan") is True) != (fixture["id"] in mirror)


def rel_lines(ids: list[int], deltas: dict[str, float], cfg: dict, mirror: set[int] = frozenset()) -> list[str]:
    """Relative Pan/Tilt lines in degrees; a head marked flip_pan / flip_tilt (hung upside down) gets the opposite sign."""
    groups = {}
    for id_ in ids:
        f = find(cfg["fixtures"], id_)
        groups.setdefault((pan_flip(f, mirror), f.get("flip_tilt") is True), []).append(id_)
    lines = []
    for flips, group in groups.items():
        steps = [(attr, -v if flip else v) for (attr, v), flip in zip(((k, deltas.get(k, 0)) for k in ("pan", "tilt")), flips) if v]
        if steps:
            lines.append(select_line(group))
        for attr, v in steps:
            template = cfg["attrs"][attr].get("rel_cmd", f'Attribute "{attr.title()}" At {{sign}} {{v}}')
            lines.append(template.format(sign="+" if v > 0 else "-", v=f"{abs(v):g}"))
    return lines


def parse_label(action: dict) -> str:
    label = action.get("label")
    if not isinstance(label, str) or not 1 <= len(label.strip()) <= 30:
        raise ActionError("метка: нужна строка 1-30 символов")
    return label.strip()


def build(action: dict, cfg: dict) -> list[str]:
    if not isinstance(action, dict):
        raise ActionError("действие должно быть объектом")
    a = action.get("a")
    if a in ("halt", "resume", "clear", "programmer_clear", "undo", "blackout_clear", "layout_save", "fixtures_fetch", "show_identify", "show_bind", "show_open_plan", "shows_list", "show_load", "show_new", "show_save", "show_delete", "move_start", "move", "preset_save", "preset_go",
             "preset_delete", "focus_marker_save", "focus_marker_delete", "focus_marker_calibrate", "focus_marker_predict", "focus_marker_go", "focus_follow",
             "truss_save", "truss_delete",
             "scene_flash_ping", "scene_kind_set", "scene_reorder", "chaser_create", "chaser_update",
             "group_save", "group_delete", "beam_home", "beam_invert",
             "scene_create", "scenes_import", "page_save", "scene_rename", "scene_delete", "scenes_delete_batch", "hall_save", "fixture_flag", "plan_copy"):
        return []
    if a == "bpm_set":
        bpm = action.get("bpm")
        if isinstance(bpm, bool) or not isinstance(bpm, (int, float)) or not math.isfinite(bpm) or not 15 <= bpm <= 300:
            raise ActionError("bpm: нужно число 15-300")
        sm = cfg.get("speed_master") or {"cmd": "SpecialMaster 3.1 At {bpm}"}
        return [sm["cmd"].format(bpm=f"{round(bpm, 1):g}")]
    if a in ("scene_flash_start", "scene_flash_stop"):
        scene = find(cfg["scenes"], action.get("id"))
        if scene.get("storage") == "local" or not scene.get("exec"):
            raise ActionError("локальная сцена не привязана к экзекьютору MA2")
        mode = action.get("mode") or scene.get("flash_mode") or "temp"
        if mode not in ("temp", "flash"):
            raise ActionError("flash mode: нужен temp или flash")
        verb = "Flash" if mode == "flash" else "Temp"
        edge = "On" if a == "scene_flash_start" else "Off"
        return [f"{verb} {edge} Executor {scene['exec']}"]
    if a == "scene_fader":
        scene = find(cfg["scenes"], action.get("id"))
        if scene.get("storage") == "local" or not scene.get("exec"):
            raise ActionError("локальная сцена не привязана к экзекьютору MA2")
        return [f"Executor {scene['exec']} At {_value(action, "v")}"]
    if a == "page_go":
        return [f"Page {page_number(action)}"]
    if a in ("scene_go", "scene_off", "store_scene"):
        scene = find(cfg["scenes"], action.get("id"))
        if scene.get("storage") == "local" or not scene.get("exec"):
            if a in ("scene_go", "scene_off"):
                return []
            raise ActionError("локальная сцена не привязана к экзекьютору MA2")
        ex = scene["exec"]
        if a == "scene_go":
            fade_suffix(action, cfg)
            return [f"Goto Cue 1 Executor {ex} Fade {action.get('fade', 0):g}"]
        if a == "scene_off":
            fade_suffix(action, cfg)
            return [f"Masterfade {action.get('fade', 0):g} Executor {ex}", f"Off Executor {ex}"]
        return store_lines(ex, scene["label"])
    if a == "blackout":
        raise ActionError("Blackout требует чтения и сохранения Grand Master мостом")
    if a == "master":
        return [cfg["master"]["cmd"].format(v=_value(action, "v"))]
    if a == "select_group":
        group = find(cfg["groups"], action.get("id"))  # always explicit fixture ids: MA2 group numbers are unverified
        return build({"a": "select_fixtures", "ids": group["fixtures"]}, cfg)
    if a == "select_fixtures":
        ids = action.get("ids")
        known = {f["id"] for f in cfg["fixtures"]}
        if not isinstance(ids, list) or not ids or any(type(i) is not int or i not in known for i in ids):
            raise ActionError("неизвестные приборы")
        return [select_line(ids)]
    if a == "dim":
        return [f"At {_value(action, 'v')}" + fade_suffix(action, cfg)]
    if a in ("zoom", "focus", "strobe"):
        _value(action, "v")
        return attr_lines({a: action["v"]}, cfg)
    if a == "jog":
        check_jog(action)
        return []
    if a == "nudge":
        attr, direction = action.get("attr"), action.get("dir")
        if attr not in ("pan", "tilt") or type(direction) is not int or direction not in (-1, 1):
            raise ActionError("шаг: нужны attr pan/tilt и dir 1/-1")
        spec = cfg["attrs"][attr]
        step = nudge_step(action, cfg)
        template = spec.get("rel_cmd", f'Attribute "{attr.title()}" At {{sign}} {{v}}')
        return [template.format(sign="+" if direction == 1 else "-", v=f"{step:g}")]
    if a == "aim":
        lines = []
        if not any(attr in action for attr in ("pan", "tilt")):
            raise ActionError("aim: нужен pan или tilt")
        for attr in ("pan", "tilt"):
            if attr not in action:
                continue
            v, spec = action.get(attr), cfg["attrs"][attr]
            if isinstance(v, bool) or not isinstance(v, (int, float)) or not spec["min"] <= v <= spec["max"]:
                raise ActionError(f'{attr}: нужно число {spec["min"]:g}…{spec["max"]:g} градусов')
            lines.append(spec["cmd"].format(v=f"{v:g}"))
        return lines
    if a == "color":
        fade = fade_suffix(action, cfg)
        spec = cfg.get("attrs", {}).get("color", {})
        names = spec.get("names", ["ColorRGB1", "ColorRGB2", "ColorRGB3"])
        values = [float(_value(action, k)) for k in ("r", "g", "b")]
        if spec.get("mode", "rgb") == "cmy":
            values = [100 - v for v in values]
        return [f'Attribute "{name}" At {v:g}{fade}' for name, v in zip(names, values)]
    raise ActionError(f"неизвестное действие: {a!r}")


def targets(action: dict, cfg: dict) -> list[int] | None:
    if not isinstance(action, dict):
        raise ActionError("действие должно быть объектом")
    if action.get("a") == "select_group":
        return list(find(cfg["groups"], action.get("id"))["fixtures"])
    if action.get("a") == "select_fixtures":
        build(action, cfg)
        return list(action["ids"])
    return None


HALL_WALL_STAGES = ("top", "bottom", "left", "right")
HALL_CORNER_STAGES = ("top-left", "top-right", "bottom-left", "bottom-right")
HALL_STAGES = HALL_WALL_STAGES + HALL_CORNER_STAGES
HALL_STAGE_SHAPES = ("rect", "diagonal", "arc")


def _finite_num(value) -> bool:
    return not isinstance(value, bool) and isinstance(value, (int, float)) and math.isfinite(value)


def validate_height_z(value) -> float | None:
    if value is None:
        return None
    if not _finite_num(value) or not 0 <= value <= 30:
        raise ActionError("высота z: нужно число 0–30 метров или null")
    return round(float(value), 2)


def validate_truss_t(value) -> float | None:
    if value is None:
        return None
    if not _finite_num(value) or not 0 <= value <= 1:
        raise ActionError("truss_t: нужно число 0–1 или null")
    return round(float(value), 5)


def validate_hall(hall) -> dict:
    allowed_keys = {"w", "d", "stage", "stageDepth", "stageWidth", "stageOffset", "stageShape", "ceilingHeight", "stageHeight"}
    if not isinstance(hall, dict) or not {"w", "d", "stage", "stageDepth"} <= set(hall) or set(hall) - allowed_keys:
        raise ActionError("hall: нужны w, d, stage, stageDepth")
    if any(not _finite_num(hall[k]) or not 2 <= hall[k] <= 80
           for k in ("w", "d", "stageDepth")):
        raise ActionError("hall: размеры должны быть числами 2–80 метров")
    if hall["stage"] not in HALL_STAGES:
        raise ActionError("hall.stage: нужно top, bottom, left, right, top-left, top-right, bottom-left или bottom-right")
    is_vertical_wall = hall["stage"] in ("left", "right")
    side = hall["w"] if is_vertical_wall else hall["d"]
    if hall["stageDepth"] >= side:
        raise ActionError("hall.stageDepth: глубина сцены должна быть меньше стороны зала")
    width = hall["d"] if is_vertical_wall else hall["w"]
    if "stageWidth" in hall and (not _finite_num(hall["stageWidth"]) or not 0 < hall["stageWidth"] <= width):
        raise ActionError("hall.stageWidth: ширина сцены должна помещаться в зале")
    if "stageOffset" in hall and (not _finite_num(hall["stageOffset"]) or not 0 <= hall["stageOffset"] <= 1):
        raise ActionError("hall.stageOffset: нужно число 0–1")
    if "stageShape" in hall and hall["stageShape"] is not None:
        if hall["stageShape"] not in HALL_STAGE_SHAPES:
            raise ActionError("hall.stageShape: нужно rect, diagonal или arc")
    if "ceilingHeight" in hall and hall["ceilingHeight"] is not None:
        if not _finite_num(hall["ceilingHeight"]) or not 2 <= hall["ceilingHeight"] <= 30:
            raise ActionError("hall.ceilingHeight: высота потолка должна быть числом 2–30 метров")
    if "stageHeight" in hall and hall["stageHeight"] is not None:
        if not _finite_num(hall["stageHeight"]) or not 0 <= hall["stageHeight"] <= 3:
            raise ActionError("hall.stageHeight: высота сцены должна быть числом 0–3 метров")
    return {k: v for k, v in hall.items() if v is not None}


def validate_truss_payload(action: dict, existing: dict | None = None) -> dict:
    if not isinstance(action, dict):
        raise ActionError("ферма должна быть объектом")
    if "label" in action or existing is None:
        label = parse_label(action)
    else:
        label = existing["label"]
    coords = {}
    for key in ("x1", "y1", "x2", "y2"):
        val = action[key] if key in action else (existing[key] if existing is not None else None)
        if not _finite_num(val) or not 0 <= val <= 1:
            raise ActionError(f"ферма.{key}: нужно число 0–1")
        coords[key] = round(float(val), 4)
    if "z" in action:
        z = validate_height_z(action["z"])
    elif existing is not None and "z" in existing:
        z = validate_height_z(existing["z"])
    else:
        z = None
    out = {"label": label, **coords}
    if z is not None:
        out["z"] = z
    return out


def validate_trusses(trusses) -> list[dict]:
    if not isinstance(trusses, list):
        raise ActionError("неверные данные плана: trusses")
    seen = set()
    out = []
    for item in trusses:
        if not isinstance(item, dict) or not isinstance(item.get("id"), str) or not item["id"].strip() or item["id"] in seen:
            raise ActionError("неверные данные плана: trusses")
        seen.add(item["id"])
        out.append({"id": item["id"], **validate_truss_payload(item)})
    return out


def parse_positions(action: dict, cfg: dict) -> dict[int, tuple[float, float] | None]:
    """x and y both null take the fixture off the plan, back to the tray."""
    if not isinstance(action, dict):
        raise ActionError("действие должно быть объектом")
    positions = action.get("pos")
    if not isinstance(positions, list) or not positions:
        raise ActionError("нужен непустой список позиций")
    known = {f["id"] for f in cfg["fixtures"]}
    result = {}
    for position in positions:
        if not isinstance(position, dict):
            raise ActionError("позиция должна быть объектом")
        id_ = position.get("id")
        if type(id_) is not int or id_ not in known:
            raise ActionError("неизвестный прибор")
        coordinates = (position.get("x"), position.get("y"))
        if coordinates == (None, None):
            result[id_] = None
            continue
        if any(isinstance(v, bool) or not isinstance(v, (int, float)) or not 0 <= v <= 1
               for v in coordinates):
            raise ActionError("координаты: нужны числа 0-1")
        result[id_] = tuple(float(v) for v in coordinates)
    return result


# MA2 3.9: "Error #43: LOGIN NEEDED", "Error : ...", "Login incorrect", "no login".
# Checked per line after stripping leading console prompts, and bare phrases only in MA2's upper case:
# a group, show or fixture named "Terror" or "error test" in a List/ListVar reply is not an error.
ERROR_NUMBERED = re.compile(r"(?i)^error\s+#(\d+)\s*:\s*(.*)$")
ERROR_BARE = re.compile(r"(?i)^(?:error\s*:\s*(.*)|error\b(.*)$|login\s+incorrect\b(.*)$|no\s+login\s*!?\s*$)")
ERROR_PHRASES = re.compile(r"UNKNOWN COMMAND|ILLEGAL COMMAND|ILLEGAL CHARACTER|COMMAND NOT EXECUTED|OBJECT DOES NOT EXIST|LOGIN NEEDED|NUMBER TOO LARGE")


def parse_error(text: str) -> dict | None:
    """Return {'code': int | None, 'text': str} when a grandMA2 Telnet reply reports an error, else None."""
    if not text:
        return None
    for raw_line in text.splitlines():
        line = _strip_prompt_prefix(raw_line)
        if not line or ECHO.match(line) or line.upper().startswith("WARNING"):
            continue
        if m := ERROR_NUMBERED.match(line):
            return {"code": int(m[1]), "text": m[2].strip()}
        if m := ERROR_BARE.match(line):
            detail = next((g.strip() for g in m.groups() if g and g.strip()), line.strip())
            return {"code": None, "text": detail}
        if m := ERROR_PHRASES.search(line):
            return {"code": None, "text": m[0]}
    return None


def is_error_reply(text: str) -> bool:
    return parse_error(text) is not None


def load_config(path: str) -> dict:
    try:
        with open(path, encoding="utf-8") as f:
            return json.load(f)
    except FileNotFoundError:
        raise SystemExit(f"Нет файла конфига: {path}")
    except json.JSONDecodeError as e:
        raise SystemExit(f"Битый JSON в {path}: {e}")


# DMX read-back through MA2 Lua: the only way found to learn what the desk outputs (Telnet lists no values).
# Single-address getdmx(address), 1-based; verified on isolated onPC 3.9.63.11. Needs Admin rights (Program: Error #44).
# Hall 2026-10-21 (v23, Admin): gma.feedback never reached Telnet and gma.show.setvar left nothing in ListVar, so the line
# runs the desk's own SetVar command (a global variable, which ListVar prints as "Global : $PANELDMX<address> = ...").
# The quotes come from %q and the dollar from string.char: a literal " would end the Lua argument, a $ would be substituted.
# One line per chunk of 32 values: the Lua line and the SetVar line it runs (32 values of up to 4 characters) both stay
# under 255 characters, the assumed MA2 command line limit.
DMX_CHUNK = 32
# Hall v24.1: the canary's SetVar reached ListVar, the data lines' did not; v26 (values rounded) reached it with every
# value -1 and $PANELST = -2: the undocumented getdmx(recycle, address, amount) form returns no table on onPC 3.9.60.
# So each address is read with the documented one-address form getdmx(address) -> 0-255 (also what MA's own Littlites
# plug-in uses), each call under pcall. Until values arrive the canary reports $PANELST (1 the call worked, -1 it failed)
# and $PANELV (the first address's raw value).
DMX_LUA = ("Lua \"local a,n,v={a},{n},{{}} for i=1,n do local ok,x=pcall(gma.show.getdmx,a+i-1) "
           "v[i]=ok and tonumber(x) and math.floor(x+.5) or -1 end "
           "gma.cmd(('SetVar %sPANELDMX%d = %q'):format(string.char(36),a,'T{nonce} '..a..' '..table.concat(v,',')))\"")
DMX_CANARY = ("Lua \"local D='SetVar '..string.char(36)..'PANEL' local ok,v=pcall(gma.show.getdmx,{a}) "
              "gma.cmd(D..'ST = '..(ok and 1 or -1)) gma.cmd(D..'V = '..(ok and tonumber(v) or -1))\"")
DMX_ROW = re.compile(r'PANELDMX\d+\s*=\s*"?([TS][0-9a-f]*) (\d+) (-?\d+(?:\.\d+)?(?:,-?\d+(?:\.\d+)?)*)"?[ \t]*$', re.M)


def absolute(address) -> int | None:
    """"1.289" -> 289, "2.001" -> 513."""
    m = re.fullmatch(r"(\d+)\.(\d+)", str(address or ""))
    return (int(m[1]) - 1) * 512 + int(m[2]) if m else None


def dmx_intervals(fixtures: list[dict]) -> list[tuple[int, int]]:
    """Sorted (start, count) ranges, without reading holes in a sparse patch."""
    spans = sorted((a, a + f["footprint"]) for f in fixtures
                   if not f.get("missing") and (a := absolute(f.get("address")))
                   and type(f.get("footprint")) is int and f["footprint"] > 0)
    merged = []
    for start, end in spans:
        if merged and start <= merged[-1][1]:
            merged[-1] = (merged[-1][0], max(merged[-1][1], end))
        else:
            merged.append((start, end))
    return [(start, end - start) for start, end in merged]


def dmx_read_chunks(fixtures: list[dict], max_gap=4, chunk_size=DMX_CHUNK, *, intervals=None) -> list[tuple[int, int]]:
    """Pack nearby addresses within each universe into bounded reads."""
    if chunk_size < 1:
        raise ValueError("chunk_size must be positive")
    if intervals is None:
        intervals = sorted((a, f["footprint"]) for f in fixtures
                           if not f.get("missing") and (a := absolute(f.get("address")))
                           and type(f.get("footprint")) is int and f["footprint"] > 0)
    chunks = []
    for start, count in sorted(intervals):
        end = start + count - 1
        while start <= end:
            universe_end = ((start - 1) // 512 + 1) * 512
            stop = min(end, universe_end, start + chunk_size - 1)
            if chunks:
                prev_start, prev_end = chunks[-1]
                if ((prev_start - 1) // 512 == (start - 1) // 512
                        and start - prev_end <= max_gap and max(stop, prev_end) - prev_start + 1 <= chunk_size):
                    chunks[-1] = (prev_start, max(stop, prev_end))
                    start = stop + 1
                    continue
            chunks.append((start, stop))
            start = stop + 1
    return [(start, end - start + 1) for start, end in chunks]


def dmx_span(fixtures: list[dict]) -> tuple[int, int] | None:
    """(first address, count) covering every patched fixture of the plan."""
    spans = [(a, a + n - 1) for a, n in dmx_intervals(fixtures)]
    return (min(s for s, _ in spans), max(e for _, e in spans) - min(s for s, _ in spans) + 1) if spans else None


def dmx_lua(start: int, count: int, *, nonce: str = "") -> list[str]:
    """One Lua line per chunk of DMX_CHUNK addresses."""
    if nonce and not re.fullmatch(r"[0-9a-f]{16}", nonce):
        raise ValueError("invalid DMX measurement marker")
    return [DMX_LUA.format(nonce=nonce, a=a, n=min(DMX_CHUNK, start + count - a)) for a in range(start, start + count, DMX_CHUNK)]


def parse_dmx(text: str, *, span: tuple[int, int] | None = None, nonce: str | None = None) -> dict[int, float]:
    """{absolute address: 0-255} from the Lua feedback or ListVar; -1 (unreadable) is left out."""
    out = {}
    for m in DMX_ROW.finditer(text):
        if nonce is not None and m[1] != "T" + nonce:
            continue
        if span is not None and (int(re.match(r"PANELDMX(\d+)", m[0])[1]) != span[0]
                                 or int(m[2]) != span[0] or len(m[3].split(",")) != span[1]):
            continue
        if int(m[2]) < 1:
            continue
        for i, v in enumerate(m[3].split(",")):
            value = float(v)
            if math.isfinite(value) and value.is_integer() and 0 <= value <= 255:
                out[int(m[2]) + i] = value
    return out


def live_from_dmx(fixtures: list[dict], dmx: dict[int, float], dmx_map: dict) -> dict[int, dict]:
    """What each fixture shows, from its type's channel numbers (1-based: dim, r, g, b). Without dim the level is the
    brightest colour; a confirmed dimmer-only profile is white."""
    live = {}
    for f in fixtures:
        start, spec = absolute(f.get("address")), dmx_map.get(f.get("type") or "")
        if f.get("missing") or f.get("patch_unsupported") or start is None or not spec or spec.get("stale") or spec.get("unsupported") or spec.get("color_unsupported"):
            continue
        get = lambda key: dmx.get(start + spec[key] - 1) if spec.get(key) else None  # noqa: E731
        # A missing mapped byte is unknown, not an absent channel in the profile.
        if any(spec.get(k) and get(k) is None for k in ("dim", "r", "g", "b", "w", "shutter")):
            continue
        rgb = [get(k) for k in "rgb"]
        dim = get("dim")
        if any(spec.get(k) for k in "rgb") and not all(spec.get(k) for k in "rgb"):
            continue
        if dim is None and None in rgb:
            continue
        rgb = [100.0, 100.0, 100.0] if None in rgb else [round(min(255.0, v + (get("w") or 0)) / 2.55, 1) for v in rgb]
        level = round(dim / 2.55, 1) if dim is not None else max(rgb)
        if spec.get("shutter"):
            shutter = get("shutter")
            opened = any(lo <= shutter <= hi for lo, hi in spec.get("shutter_open", []))
            closed = any(lo <= shutter <= hi for lo, hi in spec.get("shutter_closed", []))
            if opened == closed:  # strobe, overlap, unclassified or unknown range
                continue
            if closed:
                level = 0
        if dim is None and level:
            rgb = [round(v * 100 / level, 1) for v in rgb]
        live[f["id"]] = {"dim": level, "rgb": rgb}
    return live


def check_dmx_map(spec) -> dict:
    """{dim, r, g, b}: channel numbers 1-64 or absent."""
    if not isinstance(spec, dict) or set(spec) - {"dim", "r", "g", "b", "w"}:
        raise ActionError("каналы: dim, r, g, b, w")
    if any(type(v) is not int or not 1 <= v <= 64 for v in spec.values()):
        raise ActionError("номер канала: целое 1-64")
    return spec


# Patch and RDM (spec section 21). Commands from the grandMA2 3.9 manual: keyword Dmx ("Assign Dmx 1.101 At Fixture 2";
# assigning a fixture to a start address removes its old patch) and RdmSetParameter (PIDs dmx_start_address, identify_device).
UID = re.compile(r"\b([0-9A-Fa-f]{4}):?([0-9A-Fa-f]{8})\b")


def dmx_text(start: int) -> str:
    """289 -> "1.289"."""
    return f"{(start - 1) // 512 + 1}.{(start - 1) % 512 + 1:03d}"


def parse_address(value) -> int:
    """"1.290", "290" or 290 -> absolute 1-based address; anything else is refused."""
    m = re.fullmatch(r"(?:(\d{1,3})\.)?(\d{1,3})", str(value).strip()) if isinstance(value, (str, int)) and type(value) is not bool else None
    if not m or not 1 <= int(m[2]) <= 512 or m[1] is not None and not 1 <= int(m[1]) <= 256:
        raise ActionError("адрес: 1-512 или вселенная.адрес, например 1.290")
    return (int(m[1] or 1) - 1) * 512 + int(m[2])


def check_uid(value) -> str:
    m = UID.fullmatch(value.strip()) if isinstance(value, str) else None
    if not m:
        raise ActionError("UID: 12 шестнадцатеричных знаков, например 43500F019FCB")
    return (m[1] + m[2]).upper()


def patch_rows(fixtures: list[dict]) -> list[dict]:
    """One row per patched fixture: MA2 range (profile footprint) and, when read by RDM or entered, the physical one.
    conflicts: ids whose MA2 or physical range shares an address with this one. An unknown footprint is never guessed."""
    rows = []
    for f in fixtures:
        start = absolute(f.get("address"))
        if f.get("missing") or start is None:
            continue
        rdm = f.get("rdm") or {}
        # A patch universe is not evidence of the device's physical line.
        universe, address = rdm.get("universe"), rdm.get("address")
        phys_start = ((universe - 1) * 512 + address if type(universe) is int and 1 <= universe <= 256
                      and type(address) is int and 1 <= address <= 512 else None)
        rows.append({"id": f["id"], "start": start, "ma2": f.get("footprint"), "ma2_from": "List FixtureType" if f.get("footprint") else None,
                     "phys_start": phys_start, "phys": rdm.get("footprint"),
                     "uid": rdm.get("uid"), "conflicts": []})
    spans = [(r["id"], r["start"], r["start"] + (r["ma2"] or 1) - 1) for r in rows]
    spans += [(r["id"], r["phys_start"], r["phys_start"] + r["phys"] - 1) for r in rows if r["phys"] and r["phys_start"] is not None]
    for r in rows:
        mine = [(s, e) for i, s, e in spans if i == r["id"]]
        r["conflicts"] = sorted({i for i, s, e in spans if i != r["id"] and any(s <= me and ms <= e for ms, me in mine)})
    return rows


def patch_plan(fixtures: list[dict], fid: int, start: int, patch: bool, physical: bool) -> dict:
    """What a readdress changes, checked against every other fixture of the plan. token: the plan's fingerprint, so a
    write is accepted only for the exact plan the operator saw."""
    f = next((x for x in fixtures if x["id"] == fid and not x.get("missing")), None)
    if f is None or absolute(f.get("address")) is None:
        raise ActionError(f"прибор {fid} не в патче плана: сначала «Получить приборы»")
    if f.get("patch_unsupported"):
        raise ActionError("структура патча прибора не поддерживается: несколько адресов/instances/breaks")
    if type(start) is not int or not 1 <= start <= 256 * 512:
        raise ActionError("адрес вне границ DMX 1–256.512")
    if type(f.get("footprint")) is not int or not 1 <= f["footprint"] <= 512:
        raise ActionError(f"число каналов прибора {fid} в MA2 не прочитано: перечитайте патч, без него пересечения не проверить")
    if any(x.get("patch_unsupported") and not x.get("missing") for x in fixtures):
        raise ActionError("структура соседнего прибора не поддерживается: все пересечения проверить нельзя")
    unknown = [r["id"] for r in patch_rows(fixtures) if not r["ma2"]]
    if unknown:
        raise ActionError(f"число каналов приборов {unknown} в MA2 не прочитано: без него пересечения не проверить")
    if not patch and not physical:
        raise ActionError("нечего менять: выберите патч MA2, физический адрес или оба")
    uid = (f.get("rdm") or {}).get("uid")
    if physical and not uid:
        raise ActionError("физический адрес меняется только у прибора, связанного с RDM-устройством (UID)")
    def fits(address, size):
        return type(size) is int and 1 <= size <= 512 and (address - 1) % 512 + size <= 512
    if patch and not fits(start, f["footprint"]):
        raise ActionError("блок MA2 пересекает границу DMX-вселенной")
    if physical:
        rdm = f["rdm"]
        if not fits(start, rdm.get("footprint")):
            raise ActionError("физический footprint неизвестен или блок пересекает границу DMX-линии")
        universe = rdm.get("universe")
        if type(universe) is not int or not 1 <= universe <= 256:
            raise ActionError("физическая линия UID не подтверждена; запись RDM запрещена")
        if universe != (start - 1) // 512 + 1:
            raise ActionError("RDM не переносит прибор между физическими линиями: нужно переподключение")
    after = [dict(x, address=dmx_text(start)) if x["id"] == fid and patch else x for x in fixtures]
    if physical:
        after = [dict(x, rdm={**x["rdm"], "address": (start - 1) % 512 + 1}) if x["id"] == fid else x for x in after]
    row = next(r for r in patch_rows(after) if r["id"] == fid)
    old = absolute(f["address"])
    plan = {"id": fid, "name": f.get("name") or f.get("label"), "uid": uid, "patch": patch, "physical": physical,
            "old": dmx_text(old), "new": dmx_text(start), "old_phys": (f.get("rdm") or {}).get("address"),
            "ma2_range": [start if patch else old, (start if patch else old) + row["ma2"] - 1] if row["ma2"] else None,
            "phys_range": [row["phys_start"], row["phys_start"] + row["phys"] - 1] if row["phys"] and row["phys_start"] is not None else None,
            "conflicts": row["conflicts"], "lines": []}
    if physical:
        plan["lines"].append(f"RdmSetParameter dmx_start_address {(start - 1) % 512 + 1} / UID = {uid}")
    if patch:
        plan["lines"].append(f"Assign Fixture {fid} At Dmx {dmx_text(start)}")
    plan["token"] = f"{abs(hash(json.dumps([plan, f], sort_keys=True, ensure_ascii=False))):x}"
    return plan


def _strip_fixturetype_prompt(line: str) -> str:
    """Strip only a leading console prompt, preserving column indentation for fixed-width tables."""
    if PROMPT_ONLY.fullmatch(line):
        return ""
    return re.sub(r"^(?:[ \t]*\[[^\]\r\n]+\]>/?)+", "", line)


def parse_type_footprints(text: str) -> dict[str, int]:
    """{type number: DMX footprint} from List FixtureType. Hall 2026-10-21 (3.9.60.68): fixed-width columns under a header
    "No.  LongName ... DMXFootprint  Instances ...", rows "FixtureType 4 4    Mini-B ... 17            1 ...". The export
    counts fewer channels than the profile takes (Mini-B: 14 in the export, 17 here and in the patch spacing)."""
    lines = [_strip_fixturetype_prompt(ln) for ln in text.splitlines()]
    head = next((ln for ln in lines if "DMXFootprint" in ln and "Instances" in ln), None)
    if head is None:
        return {}
    a, b = head.index("DMXFootprint"), head.index("Instances")
    out = {}
    for ln in lines:
        if DASH_SEP.fullmatch(ln):
            continue
        row = ln.lstrip()
        shift = len(ln) - len(row)
        m = re.match(r"FixtureType\s+(\d+)\s+", row)
        if not m:
            continue
        fp_cell = ln[a + shift:b + shift].strip()
        inst_tail = ln[b + shift:].strip()
        instances = inst_tail.split(maxsplit=1)[0] if inst_tail else ""
        if fp_cell.isdigit() and instances == "1":
            out[m[1]] = int(fp_cell)
    return out


def parse_type_names(text: str) -> dict[str, str]:
    """Unique exact LongName -> number from the recorded MA2 FixtureType table.

    Do not guess from a short name, substring, or an ambiguous library name.
    """
    lines = [_strip_fixturetype_prompt(ln) for ln in text.splitlines()]
    head = next((ln for ln in lines if "LongName" in ln and "ShortName" in ln), None)
    if head is None:
        return {}
    a, b = head.index("LongName"), head.index("ShortName")
    names = {}
    for ln in lines:
        if DASH_SEP.fullmatch(ln):
            continue
        row = ln.lstrip()
        shift = len(ln) - len(row)
        m = re.match(r"FixtureType\s+(\d+)\s+", row)
        name = ln[a + shift:b + shift].strip()
        if m and name:
            names.setdefault(name, set()).add(m[1])
    return {name: next(iter(numbers)) for name, numbers in names.items() if len(numbers) == 1}


def type_no(kind) -> str | None:
    m = re.match(r"(\d+) ", kind or "")
    return m[1] if m else None


def parse_rdm_list(text: str) -> list[dict]:
    """RdmList feedback -> [{uid, line}]. ponytail: the 3.9 manual gives no column layout, so only the UID is taken;
    the line is kept as the desk wrote it. Address and footprint are read only when the line labels them."""
    out, by_uid, conflicts = [], {}, {}
    for line in text.splitlines():
        # Only a UID-led record can be device evidence. Commands, prompts and
        # diagnostics containing a UID are not replies from that device.
        m = UID.match(line.strip())
        if not m:
            continue
        uid = (m[1] + m[2]).upper()
        props = {}
        for key, label in (("address", r"(?:dmx\s*)?(?:start\s*)?addr(?:ess)?"), ("footprint", r"footprint")):
            tokens = re.findall(rf"(?i)\b{label}\s*[:=]?\s*(\S+)", line)
            values = [int(v) if re.fullmatch(r"[0-9]{1,3}", v) else None for v in tokens]
            if values and all(v is not None and 1 <= v <= 512 for v in values) and len(set(values)) == 1:
                props[key] = values[0]
        if uid not in by_uid:
            row = {"uid": uid, "line": " ".join(line.split())[:300], **props}
            by_uid[uid] = row
            conflicts[uid] = set()
            out.append(row)
        else:
            # Repeated UID records must agree in full; never synthesize a device
            # from incomplete fragments of an unconfirmed multiline layout.
            row = by_uid[uid]
            for key in ("address", "footprint"):
                if row.get(key) != props.get(key):
                    conflicts[uid].add(key)
                if key in conflicts[uid]:
                    row.pop(key, None)
    return out
