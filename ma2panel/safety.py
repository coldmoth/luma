"""Site settings (settings.json + secret.env) and the last line of defence: what may leave the bridge for MA2.

The guard works on the final text line, whatever code built it. In "test" and "store" modes a line that is not in the
allowlist below is never sent. Nothing here talks to the network.
"""
import ipaddress
import json
import math
import os
import re
import tempfile
import threading
from pathlib import Path

MODES = ("test", "store", "full")
RUNTIME_MODES = ("artnet", "ma2", "mock")

DEFAULT_SAFETY = {
    "protect_desk": False,
    "mode": "test",              # test: live light only | store: + writing into store_execs | full: everything the panel can do
    "allowed_fixtures": [],      # fixture ids the panel may touch in test/store; empty = none
    "allowed_scenes": [],        # executors ("1.101") the panel may Go/Off in test/store; empty = none
    "store_execs": [],           # store mode only: executors the panel may write into
    "allow_master": False,       # Master 2.1 is a real fader on the console: off until checked
    "allow_speed": False,
    "allow_page_change": False,  # Page N switches the console's executor page for everybody
    "allow_fixture_read": False,
    "allow_highlight": False,
    "allow_show_load": False,
    "allow_show_save": False,
    "allow_group_store": False,
    "allow_layout_import": False, # Import "<file>" At Layout N: writes a Layout slot on MA2
    "allow_patch": False,        # Assign Fixture N At Dmx: changes the show's patch (spec 21)
    "allow_rdm": False,          # RdmList and RdmSetParameter by UID: changes real devices, every show (spec 21)
    "extra_allowed_regex": [],   # whole-line patterns added to the allowlist (e.g. a different attribute name)
}
# ponytail: ListShows formatting must be checked on MA2; both common filename and quoted forms are accepted.
DEFAULT_MA2 = {"listshows_regex": r'(?im)"([^"\r\n]+?)"(?:\.show(?:\.gz)?)?|^\s*(.+?)\.show(?:\.gz)?\s*$|^\s*(.+?)\s+\d{1,2}:\d{2}\s+\d{1,2}\.\S+?\.\d{4}\s+\d+\s*[KMG]?B\s*$',
               "newshow_cmd": 'NewShow "{name}" /noconfirm /nosave', "loadshow_cmd": 'LoadShow "{name}" /nosave', "load_timeout": 120, "shows_dir": "",
               "export_cmd": 'Export Fixture 1 Thru 9999 "panel_fixtures"',
               "export_wait": 5, "export_search": ["C:/ProgramData/MA Lighting Technologies/grandma/*/importexport"],
               "showfile_regex": r'(?im)\$?SHOWFILE[ \t]*[=:][ \t]*"?([^"\r\n]+?)"?\s*$',
               "host": "127.0.0.1", "port": 30000, "user": "Remote", "require_prompt": True,
               "auto_launch": True, "exe_path": ""}
# MA2 3.9.60.68 (hall 2026-10-18): "Group 1 1    HEAD STAGE", "Color 4.1 4.1  red      Normal" (columns 2+ spaces apart),
# empty: "WARNING, NO OBJECTS FOUND FOR LIST". The older quoted form Group n "Name" / Preset t.n "Name" still parses.
DEFAULT_MA2.update({
    "list_group_cmd": "List Group 1 Thru 999",
    "list_preset_cmd": "List Preset {type}.1 Thru {type}.999",
    "preset_types": {"color": 4, "position": 2},
    "group_regex": r'(?im)^[ \t]*Group[ \t]+(?P<n>\d+)[ \t]+(?:"(?P<name>[^"\r\n]+)"|\d+[ \t]+(?P<name2>\S(?:[^\r\n]*?\S)??)(?:[ \t]{2,}[^\r\n]*)?)[ \t]*$',
    "preset_regex": r'(?im)^[ \t]*(?:Preset|[A-Za-z]+)[ \t]+(?P<type>\d+)\.(?P<n>\d+)[ \t]+(?:"(?P<name>[^"\r\n]+)"|\d+\.\d+[ \t]+(?P<name2>\S(?:[^\r\n]*?\S)??)(?:[ \t]{2,}[^\r\n]*)?)[ \t]*$',
    "group_empty_regex": r'(?i)(?:warning,?\s*)?no objects? found(?: for list)?|nothing found',
    "group_go_cmd": "Group {n}",
    "preset_go_cmd": "At Preset {type}.{n}",
    "group_store_cmd": 'Store Group {n} "{name}"',
    # List Group gives no members; the group export does (one-off name like the fixture export).
    "group_export_cmd": 'Export Group 1 Thru 999 "panel_groups"',
})

NUM = r"\d+(?:\.\d+)?"
FADE = rf"(?: Fade {NUM})?"
LIVE = [
    r"Fixture \d+(?: \+ \d+)*",
    rf"At {NUM}{FADE}",
    rf'Attribute "(?:ColorRGB[123]|Pan|Tilt|Zoom|Focus|Strobe)" At -?{NUM}{FADE}',
]
READ = [r"ListVar", r"ListShows", r"List Executor \d+\.\d+(?: Thru \d+\.\d+)?", r"List (?:Group|Sequence|Page|Layout|Macro|User|Fixture|FixtureType|Attribute)"]
READ += [r"List Group \d+(?: Thru \d+)?", r"List Preset \d+\.\d+(?: Thru \d+\.\d+)?", r"List Layout \d+(?: Thru \d+)?"]
# The exact global RDM switch lines (forum-sourced, unverified on 3.9.60): only the search coordinator sends them,
# only through rdm_extra admission, always subject to allow_rdm.
RDM_GLOBAL = ('Assign Root "Settings"."Global" /EnableRDM=On', 'Assign Root "Settings"."Global" /EnableRDM=Off')
SCENE = r"(Go|Off) Executor (\d+\.\d+)"
SCENE_FADE = rf"Goto Cue 1 Executor (\d+\.\d+) Fade {NUM}"


_settings_lock = threading.RLock()
_SETTINGS_JOURNAL = ".settings-transaction.json"


def _atomic_bytes(path, data):
    with tempfile.NamedTemporaryFile(dir=path.parent, prefix="secret.env.", delete=False) as f:
        try:
            f.write(data)
            f.flush()
            os.fsync(f.fileno())
            f.close()
            os.replace(f.name, path)
        finally:
            Path(f.name).unlink(missing_ok=True)


def recover_settings(folder):
    """Roll back an interrupted pair before either file is consumed. Keep the journal on failure."""
    with _settings_lock:
        journal = folder / _SETTINGS_JOURNAL
        if not journal.exists():
            return
        old = json.loads(journal.read_text(encoding="utf-8"))
        for name, data in old.items():
            if Path(name).name != name:
                raise OSError("invalid settings recovery target")
            target = folder / name
            if data is None:
                target.unlink(missing_ok=True)
            else:
                _atomic_bytes(target, bytes.fromhex(data))
        journal.unlink()


def save_settings_pair(path, proposed, secret):
    """Durable undo journal: a crash before removing it restores the previous complete pair.

    secret=None leaves secret.env untouched. All material is local and the journal is mode 0600.
    File fsync does not claim directory/NTFS power-loss durability.
    """
    with _settings_lock:
        recover_settings(path.parent)
        targets = {path: (json.dumps(proposed, ensure_ascii=False, indent=2) + "\n").encode("utf-8")}
        if secret is not None:
            targets[path.parent / "secret.env"] = f"MA2_PASSWORD={secret}\n".encode("utf-8")
        old = {p.name: p.read_bytes().hex() if p.exists() else None for p in targets}
        # Prepare every replacement before committing either file.
        prepared = []
        journal = path.parent / _SETTINGS_JOURNAL
        try:
            for target, data in targets.items():
                with tempfile.NamedTemporaryFile(dir=path.parent, prefix="secret.env.", delete=False) as f:
                    prepared.append((Path(f.name), target))
                    f.write(data)
                    f.flush()
                    os.fsync(f.fileno())
            _atomic_bytes(journal, json.dumps(old).encode("utf-8"))
            try:
                for source, target in prepared:
                    os.replace(source, target)
                journal.unlink()
            except OSError:
                recover_settings(path.parent)
                raise
        finally:
            for source, _ in prepared:
                source.unlink(missing_ok=True)


def load_secret(folder: Path) -> str:
    """Password from the MA2_PASSWORD variable or secret.env (one line MA2_PASSWORD=...). Never goes into settings or logs."""
    recover_settings(folder)
    if os.environ.get("MA2_PASSWORD") is not None:
        return os.environ["MA2_PASSWORD"]
    path = folder / "secret.env"
    if path.exists():
        for line in path.read_text(encoding="utf-8-sig").splitlines():
            key, _, value = line.partition("=")
            if key.strip() == "MA2_PASSWORD":
                return value.strip().strip('"')
    return ""


DEFAULT_MASTER_CMD = "SpecialMaster 2.1 At {v}"
DEFAULT_SPEED_MASTER = {"id": "3.2", "cmd": "SpecialMaster 3.2 At {bpm}"}


def effective_speed_master(settings=None, cfg=None):
    raw = (settings or {}).get("speed_master")
    if raw is None:
        raw = (cfg or {}).get("speed_master")
    ident = raw.get("id") if isinstance(raw, dict) else None
    if not isinstance(ident, str) or not re.fullmatch(r"3\.(?:[1-9]|1[0-5])", ident):
        ident = DEFAULT_SPEED_MASTER["id"]
    return {"id": ident, "cmd": f"SpecialMaster {ident} At {{bpm}}"}
LEGACY_MASTER_CMD = "Master 2.1 At {v}"


def effective_master(settings: dict | None = None, cfg: dict | None = None) -> dict:
    raw = (settings or {}).get("master")
    if raw is None and cfg is not None:
        raw = cfg.get("master")
    master = dict(raw) if isinstance(raw, dict) else {}
    cmd = master.get("cmd")
    if not cmd or cmd == LEGACY_MASTER_CMD:
        master["cmd"] = DEFAULT_MASTER_CMD
    return master


def load_settings(path: Path) -> dict:
    recover_settings(path.parent)
    if not path.exists():
        return {}
    try:
        data = json.loads(path.read_text(encoding="utf-8-sig"))
    except json.JSONDecodeError as e:
        raise SystemExit(f"Битый JSON в {path}: {e}")
    if without_passwords(data) != data:
        raise SystemExit(f"Пароль нельзя хранить в {path}: положите его в secret.env (MA2_PASSWORD=...)")
    if isinstance(data, dict) and isinstance(data.get("master"), dict) and data["master"].get("cmd") == LEGACY_MASTER_CMD:
        data = {**data, "master": {**data["master"], "cmd": DEFAULT_MASTER_CMD}}
    return data


def read_settings_pair(path: Path):
    """One recoverable snapshot for the settings UI, including fallback eligibility."""
    with _settings_lock:
        recover_settings(path.parent)
        stored = json.loads(path.read_text(encoding="utf-8-sig")) if path.exists() else {}
        return stored, load_secret(path.parent), (path.parent / "secret.env").exists()


def effective_safety(settings: dict) -> dict:
    safety = {**DEFAULT_SAFETY, **settings.get("safety", {})}
    if safety["mode"] not in MODES:
        raise SystemExit(f"safety.mode должен быть один из {MODES}, а не {safety['mode']!r}")
    safety["allowed_fixtures"] = [int(i) for i in safety["allowed_fixtures"]]
    return safety


LOGIN_ECHO = re.compile(r'(?i)(\blogin\s+"[^"\r\n]*"\s+)"[^"\r\n]*"')
ENV_SECRET = re.compile(r"(?im)^(\s*MA2_PASSWORD\s*=).*$")
MIN_LITERAL_SECRET = 6


def redact(text: str, secrets=()) -> str:
    """Hide the password in diagnostics without eating ordinary text.

    Login echoes and MA2_PASSWORD= lines are hidden by shape. A literal search for the password is only safe for a
    long one: a one-character password like "1" would otherwise blank every 1 in addresses, dates and fixture ids.
    """
    for secret in sorted(secrets, key=len, reverse=True):
        if len(secret) >= MIN_LITERAL_SECRET:
            text = text.replace(secret, "***")
    return ENV_SECRET.sub(r"\1***", LOGIN_ECHO.sub(r'\1"***"', text))


def make_guard(safety: dict, attr_names=None, export_cmd=None, export_extra=(), rdm_extra=(), chaser_draft_execs=()):
    """guard(line) -> None when the line may be sent, else the reason it is blocked.

    attr_names: a set the bridge may grow later with names read from fixture type exports (checked at call time).
    export_extra: a set the bridge fills with the exact export lines of one diagnostics run (checked at call time).
    rdm_extra: the exact global RDM On/Off lines of the search coordinator; nothing else admits them. A truthy value
    also admits the coordinator's nonce-signed Lua state reads, but only while allow_rdm.
    chaser_draft_execs: a live set of confirmed-empty executors owned by an active chaser recording/generation."""
    names = attr_names if attr_names is not None else ["ColorRGB1", "ColorRGB2", "ColorRGB3", "Pan", "Tilt", "Zoom", "Focus", "Strobe"]
    rdm_extra = {str(x) for x in rdm_extra}
    if any(not isinstance(n, str) or not re.fullmatch(r"[A-Za-z0-9_]+", n) for n in names):
        raise SystemExit("имя атрибута должно содержать только A-Z, a-z, 0-9 и _")
    attribute = re.compile(rf'Attribute "([A-Za-z0-9_]+)" At (?:-?{NUM}|[+-] {NUM}){FADE}')
    execs = {str(e) for e in safety["allowed_scenes"]}
    stores = {str(e) for e in safety["store_execs"]} if safety["mode"] == "store" else set()
    fixtures = set(safety["allowed_fixtures"])
    patterns = [re.compile(p) for p in LIVE[:2] + READ +
                [r"Group \d+", r"At Preset \d+\.\d+", r"ClearAll"] + safety["extra_allowed_regex"]]  # ClearAll: programmer only, before a scene
    master = re.compile(rf"Master \d+\.\d+ At {NUM}") if safety["allow_master"] else None
    page = re.compile(r"Page \d+") if safety["allow_page_change"] else None
    store = [re.compile(rf"StoreLook Executor ({re.escape(e)}) Cue 1 /Source=Output"
                        rf"|Label Executor ({re.escape(e)}) \"[^\"\r\n]*\"") for e in stores]

    def guard(line: str):
        if safety.get("protect_desk") is True and re.match(r'(?i)^BlindEdit\b', line):
            return "заблокировано режимом «Не трогать grandMA2» (protect_desk)"
        if line in ("BlindEdit On", "BlindEdit Off"):
            return None if chaser_draft_execs and safety["mode"] in ("full", "store") else "BlindEdit разрешён только при записи чейзера"
        if not line or line != line.strip() or "\n" in line or "\r" in line:
            return "пустая или многострочная команда"
        if safety.get("protect_desk") is True and re.match(r'(?i)^(?:Store\w*|Delete|Label|Assign|Copy|Move|SaveShow\w*|LoadShow\w*|NewShow\w*|Import|RdmSetParameter|SelectDrive)\b', line):
            return "заблокировано режимом «Не трогать grandMA2» (protect_desk)"
        if m := re.fullmatch(rf"Executor (\d+\.\d+) At ({NUM})", line):
            return None if float(m[2]) <= 100 and (safety["mode"] == "full" or m[1] in execs) else "фейдер вне разрешённой области"
        if re.match(r"(?i)executor\s+\S+\s+at\b", line):
            return "недопустимый фейдер"
        # Check privileged families before full mode or extra_allowed_regex can allow them.
        low = line.lower()
        if low.startswith('lua'):
            from .scene_runtime import is_probe_command
            if is_probe_command(line):
                return None
        # Privileged scene transaction forms are checked before full/extra regex.
        draft_store = re.fullmatch(
            r'Store Executor (\d+\.\d+) Cue ([1-9]|1\d|2[0-4]) '
            r'(?:/Source=Output /Use=Allforselected|/Source=Prog /Use=Active(?: /CueOnly)?)'
            r'( /Overwrite)?',
            line,
        )
        if draft_store and draft_store[1] in chaser_draft_execs:
            if safety['mode'] == 'full' or safety['mode'] == 'store' and draft_store[1] in stores:
                return None
            return 'запись Cue вне разрешённой области'
        chaser_copy = re.fullmatch(r'Copy Cue 1 Executor (\d+\.\d+) At Cue ([1-9]|1\d|2[0-4]) Executor (\d+\.\d+) /CueOnly', line)
        if chaser_copy and (safety['mode'] == 'full' or safety['mode'] == 'store' and chaser_copy[3] in stores and chaser_copy[1] in (execs | stores)):
            return None
        copy_cue = re.fullmatch(r'Copy Cue ([12]) Executor (\d+\.\d+) At Cue ([12]) Executor (\d+\.\d+) /CueOnly( /Overwrite)?', line)
        if re.search(r"/Overwrite\b", line, re.I) and not (copy_cue and copy_cue[1] == copy_cue[3] == '1'):
            return "перезапись запрещена: только commit подготовленного Cue 1"
        if low.startswith("copy cue ") and not copy_cue:
            return "копирование Cue требует явный безопасный метод CueOnly"
        if copy_cue:
            if safety['mode'] == 'full' or safety['mode'] == 'store' and {copy_cue[2], copy_cue[4]} <= stores:
                return None
            return "копирование Cue вне разрешённой области записи"
        if re.match(r"delete\s+cue\b", low):
            m = re.fullmatch(r'Delete Cue ([1-9]|1\d|2[0-4]) Executor (\d+\.\d+) /NC', line)
            if m and m[2] in chaser_draft_execs and (safety['mode'] == 'full' or safety['mode'] == 'store' and m[2] in stores):
                return None
            return "удаление Cue разрешено только в активном черновике чейзера"
        if re.match(r'(?:blackout|specialmaster|masterfade)\b', low):
            if m := re.fullmatch(r'SpecialMaster 3\.(?:[1-9]|1[0-5]) At (\d+(?:\.\d+)?)', line):
                return None if 15 <= float(m[1]) <= 300 and (safety['mode'] == 'full' or safety.get('allow_speed') is True) else 'скорость запрещена или вне диапазона'
            if re.fullmatch(r'SpecialMaster 2\.1 At (?:100(?:\.0+)?|\d{1,2}(?:\.\d+)?)', line):
                return None if safety['mode'] == 'full' or safety.get('allow_master') is True else 'общая яркость / затемнение требуют allow_master или режим full'
            if m := re.fullmatch(rf'Masterfade {NUM} Executor (\d+\.\d+)', line):
                return None if safety['mode'] == 'full' or m[1] in execs else 'Executor не разрешён'
            return 'неразрешённая глобальная команда'
        if line.startswith('Store Executor ') or line.startswith('Assign Cue '):
            m = re.fullmatch(r'Store Executor (\d+\.\d+) Cue 1 /Source=Output /Use=Allforselected|Assign Cue 1 Executor (\d+\.\d+) /Trig=Go', line)
            if m and (safety['mode'] == 'full' or safety['mode'] == 'store' and (m[1] or m[2]) in stores):
                return None
            return 'запись Cue вне разрешённой области'
        if line.startswith('Lua "local h=gma.show.getobj.handle(\'SpecialMaster 2.1\')'):
            from .scene_runtime import is_grand_probe_command
            return None if (safety['mode'] == 'full' or safety.get('allow_master') is True) and is_grand_probe_command(line) else 'недопустимое чтение Grand Master'
        if re.match(r"store\s+group\b", low):
            valid = re.fullmatch(r'Store Group [1-9]\d* "[^";\x00-\x1f\x7f-\x9f]+"', line)
            return None if safety.get("allow_group_store") is True and valid else "запись группы заблокирована: allow_group_store и безопасная команда Store Group"
        if low.startswith("export"):
            return None if safety.get("allow_fixture_read") is True and (line == export_cmd or line in export_extra) else "экспорт заблокирован: allow_fixture_read и ma2.export_cmd"
        if low.startswith("import"):
            valid = re.fullmatch(r'Import "[^"/\\;\x00-\x1f\x7f-\x9f]+" At Layout [1-9]\d{0,2}', line)
            return None if safety.get("allow_layout_import") is True and valid and line in export_extra else "импорт Layout в MA2 заблокирован: allow_layout_import и подтверждённый файл"
        if low.startswith("lua"):  # only the bridge's own read lines (DMX read-back, RDM state), never a free Lua line
            if rdm_extra:  # the coordinator's nonce-signed state reads; lazy import avoids a safety/rdm_search cycle
                from . import rdm_search
                if rdm_search.is_read_command(line):
                    return None if safety.get("allow_rdm") is True else "RDM заблокирован: allow_rdm"
            return None if safety.get("allow_fixture_read") is True and (line in export_extra or line in rdm_extra) else "Lua заблокирован: только чтение мостом при allow_fixture_read"
        if m := re.fullmatch(r'(Temp|Flash) (On|Off) Executor (\d+\.\d+)', line):
            return None if safety['mode'] == 'full' or m[3] in execs else 'Executor не разрешён'
        if m := re.fullmatch(r'StepFade (\d+(?:\.\d+)?) Executor (\d+\.\d+)', line):
            return None if 0 <= float(m[1]) <= 100 and (safety['mode'] == 'full' or m[2] in (execs | stores)) else 'StepFade запрещён'
        if m := re.fullmatch(r'Assign Executor (\d+\.\d+) /(?:chaser=(?:on|off)|speedmaster=speed(?:[1-9]|1[0-5]))', line):
            return None if safety['mode'] == 'full' or safety['mode'] == 'store' and m[1] in stores else 'Executor не разрешён для записи'
        if re.match(r"assign\b", low):  # patch: only the bridge's line for one confirmed plan, never in a free form
            if line in RDM_GLOBAL:  # the two exact lines, and nothing like them; the coordinator passes its own set anyway
                return None if safety.get("allow_rdm") is True and line in rdm_extra else "RDM: глобальный On/Off отправляет только координатор поиска"
            valid = re.fullmatch(r"Assign Fixture \d+ At Dmx \d+\.\d{3}", line) and line in export_extra
            return None if safety.get("allow_patch") is True and valid else "патч заблокирован: allow_patch и подтверждённый план"
        if low.startswith("rdm"):  # RdmList reads; RdmSetParameter only for a confirmed plan; Autopatch and the rest never
            if safety.get("allow_rdm") is not True:
                return "RDM заблокирован: allow_rdm"
            if re.fullmatch(r"RdmList(?: / UID = [0-9A-F]{12})?", line):
                return None
            valid = re.fullmatch(r"RdmSetParameter (?:dmx_start_address \d{1,3}|identify_device [01]) / UID = [0-9A-F]{12}", line)
            return None if valid and line in export_extra else "RDM: только RdmList и RdmSetParameter подтверждённого плана"
        if re.match(r"off\s+fixture\b", low):
            m = re.fullmatch(r"Off Fixture (\d+(?: \+ \d+)*)", line)
            if safety.get("allow_highlight") is not True or not m:
                return "подсветка заблокирована: allow_highlight"
            if safety["mode"] != "full" and any(int(i) not in fixtures for i in m[1].split(" + ")):
                return "прибор не разрешён (allowed_fixtures)"
            return None
        if low.startswith("newshow"):
            valid = re.fullmatch(r'NewShow "[^"\x00-\x1f\x7f-\x9f]+"(?: /(?:noconfirm|nc|nosave|ns))*', line)
            return None if safety.get("allow_show_load") is True and valid else "создание шоу заблокировано: allow_show_load"
        if low.startswith("loadshow"):
            valid = re.fullmatch(r'LoadShow "[^"\x00-\x1f\x7f-\x9f]+"(?: /nosave)?', line)
            return None if safety.get("allow_show_load") is True and valid else "загрузка шоу заблокирована: allow_show_load"
        if low.startswith("selectdrive"):
            allowed_drive = (
                safety.get("allow_show_load") is True
                or safety.get("allow_show_save") is True
                or safety.get("allow_layout_import") is True
                or safety.get("allow_fixture_read") is True
            )
            return None if line == "SelectDrive 1" and line in export_extra and allowed_drive else "выбор диска: только подтверждённая операция файла шоу или импорта/экспорта"
        if low.startswith("saveshow"):
            return None if safety.get("allow_show_save") is True and re.fullmatch(r'SaveShow(?: "[^"\x00-\x1f\x7f-\x9f]+")?', line) else "сохранение шоу заблокировано: allow_show_save"
        if re.match(r"delete\s+executor\b", low):  # scene_delete with desk: only one executor, only where storing is allowed
            m = re.fullmatch(r"Delete Executor (\d+\.\d+)( /NC)?", line)
            if m and m[2]:
                return None if m[1] in chaser_draft_execs and (safety["mode"] == "full" or safety["mode"] == "store" and m[1] in stores) else "удаление черновика чейзера разрешено только для активного черновика"
            return None if m and (safety["mode"] == "full" or m[1] in stores) else "удаление сцены на пульте: только режим full или store_execs"
        if m := re.fullmatch(r"Goto Cue ([1-9]|1\d|2[0-4]) Executor (\d+\.\d+) Fade 0", line):
            if m[2] in chaser_draft_execs and (safety["mode"] == "full" or safety["mode"] == "store" and m[2] in stores):
                return None
        if m := re.fullmatch(r"Off Executor (\d+\.\d+)", line):
            if m[1] in chaser_draft_execs and (safety["mode"] == "full" or safety["mode"] == "store" and m[1] in stores):
                return None
        if safety["mode"] == "full":
            return None
        m = re.fullmatch(r"Fixture (\d+(?: \+ \d+)*)", line)
        if m:
            bad = [i for i in map(int, m[1].split(" + ")) if i not in fixtures]
            return f"прибор {bad[0]} не разрешён (allowed_fixtures)" if bad else None
        m = re.fullmatch(SCENE_FADE, line)
        if m:
            return None if m[1] in execs else f"сцена {m[1]} не разрешена (allowed_scenes)"
        m = re.fullmatch(SCENE, line)
        if m:
            return None if m[2] in execs else f"сцена {m[2]} не разрешена (allowed_scenes)"
        if any(p.fullmatch(line) for p in patterns):
            return None
        m = attribute.fullmatch(line)
        if m and m[1] in names:
            return None
        if master and master.fullmatch(line) or page and page.fullmatch(line):
            return None
        if any(p.fullmatch(line) for p in store):
            return None
        return f"команда не в списке разрешённых режима {safety['mode']}"

    return guard


def without_passwords(value):
    if isinstance(value, dict):
        return {k: without_passwords(v) for k, v in value.items() if "password" not in k.lower()}
    if isinstance(value, list):
        return [without_passwords(v) for v in value]
    return value


def validate_settings(value):
    """Validate the entire replacement before touching disk or the running link."""
    if not isinstance(value, dict):
        raise ValueError("settings должен быть объектом")
    if without_passwords(value) != value:
        raise ValueError("Пароль нельзя хранить в настройках: используйте отдельное поле пароля")
    for key in ("ma2", "safety", "attrs", "features"):
        if key in value and not isinstance(value[key], dict):
            raise ValueError(f"{key} должен быть объектом")
    if "mode" in value and (not isinstance(value["mode"], str) or value["mode"] not in RUNTIME_MODES):
        raise ValueError("mode: invalid runtime mode")
    artnet = value.get("artnet", {})
    if not isinstance(artnet, dict):
        raise ValueError("artnet: expected object")
    if "host" in artnet and (not isinstance(artnet["host"], str) or not artnet["host"] or any(c.isspace() or ord(c) < 32 or ord(c) == 127 for c in artnet["host"])):
        raise ValueError("artnet.host: invalid host")
    if "protocol" in artnet and artnet["protocol"] not in ("artnet", "sacn", "both"):
        raise ValueError("artnet.protocol: invalid protocol")
    if "universe_offset" in artnet and (type(artnet["universe_offset"]) is not int or not -16 <= artnet["universe_offset"] <= 32767):
        raise ValueError("artnet.universe_offset: invalid value")
    if "dry_run" in artnet and type(artnet["dry_run"]) is not bool:
        raise ValueError("artnet.dry_run: expected bool")
    merge = artnet.get("merge_in", {})
    if not isinstance(merge, dict):
        raise ValueError("artnet.merge_in: expected object")
    if "enabled" in merge and type(merge["enabled"]) is not bool:
        raise ValueError("merge_in.enabled: expected bool")
    if "mode" in merge and merge["mode"] not in ("htp", "ltp_luma", "ltp_external"):
        raise ValueError("merge_in.mode: invalid mode")
    if "listen_port" in merge and (type(merge["listen_port"]) is not int or not 1 <= merge["listen_port"] <= 65535):
        raise ValueError("merge_in.listen_port: invalid port")
    if "timeout_s" in merge and (type(merge["timeout_s"]) not in (int, float) or not math.isfinite(merge["timeout_s"]) or not .2 <= merge["timeout_s"] <= 60):
        raise ValueError("merge_in.timeout_s: invalid timeout")
    if "source_filter" in merge:
        try:
            source = merge["source_filter"]
            if not isinstance(source, str):
                raise ValueError()
            if source:
                ipaddress.IPv4Address(source)
        except ValueError:
            raise ValueError("merge_in.source_filter: invalid IPv4") from None
    effective_safety(value)  # SystemExit is translated by the endpoint
    for key in ("protect_desk", "allow_fixture_read", "allow_highlight", "allow_show_load", "allow_show_save", "allow_group_store", "allow_layout_import", "allow_patch", "allow_rdm"):
        if key in value.get("safety", {}) and type(value["safety"][key]) is not bool:
            raise ValueError(f"safety.{key}: требуется bool")
    ma2 = value.get("ma2", {})
    if "auto_launch" in ma2 and type(ma2["auto_launch"]) is not bool:
        raise ValueError("ma2.auto_launch: требуется bool")
    if "exe_path" in ma2 and (not isinstance(ma2["exe_path"], str) or any(c in ma2["exe_path"] for c in "\r\n\0")):
        raise ValueError("ma2.exe_path: требуется строка пути без переносов строки")
    for label, obj in (("port", value), ("ma2.port", ma2)):
        if "port" in obj and (type(obj["port"]) is not int or not 1 <= obj["port"] <= 65535):
            raise ValueError(f"{label}: требуется целое число от 1 до 65535")
    simple_port = value.get("simple_port", 8090)
    if simple_port is not None:
        if type(simple_port) is not int or not 1 <= simple_port <= 65535:
            raise ValueError("simple_port: требуется целое число от 1 до 65535 или null")
        if simple_port == value.get("port", 8080):
            raise ValueError("simple_port должен отличаться от port")
    if "bind" in value:
        try:
            if not isinstance(value["bind"], str):
                raise ValueError("bind")
            ipaddress.IPv4Address(value["bind"])
        except (ValueError, TypeError):
            raise ValueError("bind: требуется IPv4-адрес, например 127.0.0.1 или 0.0.0.0") from None
    for key, obj, low, high in (("rate_hz", value, 1, 10), ("poll_seconds", value, 0, math.inf), ("dmx_seconds", value, 0, math.inf),
                                 ("timeout", ma2, 0.001, math.inf), ("load_timeout", ma2, 0.001, math.inf)):
        if key in obj and (type(obj[key]) not in (int, float) or not math.isfinite(obj[key]) or not low <= obj[key] <= high):
            raise ValueError(f"{key}: требуется число от {low} до {high}")
    for key, pattern in ma2.items():
        if key.endswith("_regex"):
            try:
                compiled = re.compile(pattern)
                if key in ("group_regex", "preset_regex") and not {"n", "name"} <= compiled.groupindex.keys():
                    raise ValueError(f"ma2.{key}: нужны именованные группы n и name")
                # An empty-slot pattern that also fits an occupied row would let Store Group overwrite it.
                if key == "group_empty_regex" and any(compiled.fullmatch(t) for t in ("", 'Group 1 "Front"', "1 Front")):
                    raise ValueError(f"ma2.{key}: шаблон пустого ответа подходит и к занятой группе")
            except (re.error, TypeError):
                raise ValueError(f"ma2.{key}: неверное регулярное выражение") from None
    for name, attr in value.get("attrs", {}).items():
        if not isinstance(attr, dict):
            raise ValueError(f"attrs.{name} должен быть объектом")
        for key in ("cmd", "rel_cmd"):
            if key in attr and (not isinstance(attr[key], str) or "{v}" not in attr[key]
                                or not re.search(r'Attribute "[A-Za-z0-9_]+"', attr[key])):
                raise ValueError(f'attrs.{name}.{key}: требуется Attribute "Имя" и {{v}}; имя содержит только A-Z, a-z, 0-9, _')
    if any(type(v) not in (bool, str) for v in value.get("features", {}).values()):
        raise ValueError("Функции: требуется флажок или строка с причиной блокировки")
