"""Fake grandMA2 Telnet server for --mock and tests."""
import asyncio
import os
import re
import shutil
import copy
import time
from pathlib import Path

SAMPLE = Path(__file__).parent / "resources" / "mock" / "sample_export.xml"
TYPE_LIST = Path(__file__).parent / "resources" / "mock" / "list_fixturetype_3.9.60.txt"  # hall 2026-10-21, List FixtureType rows
REAL_EXPORT = Path(__file__).parent / "resources" / "mock" / "real_export_3.9.60.xml"
EMPTY_LIST = "WARNING, NO OBJECTS FOUND FOR LIST"


class MockMA2:
    def __init__(self, user: str, export_dir: str | None):
        self.simulation = None
        self.strict_console = False
        self.user = user
        self.export_dir = export_dir
        self.export_text: str | None = None
        self.export_mode = "write"  # test knob: "write" | "none" (accepted, no file appears) | "reject" (error reply)
        self.fixture_dir: str | None = None  # test knob: where Export Fixture writes (the real MA2: ..\\fixtures, not importexport)
        self.export_delay = 0.0     # test knob: the file appears this many seconds after the reply
        self.received: list[str] = []
        self.paused = False
        self.mute = False       # test knob: take commands, never answer (a console that hangs)
        self.fault_once = None  # demo/test knob: next non-poll command: delay | error | unknown
        self.on_save = None  # optional isolated demo show-file writer
        self.no_prompt = False  # test knob: answer without the "]>" prompt
        self.late = 0.0         # test knob: answer every non-login line this many seconds late (a slow console)
        self.echo = False       # test knob: echo the command line back first, as some consoles do
        self.ansi = False       # test knob: MA2 3.9.60 wire format: colour codes, "[Channel]>cmd" echo, prompt + \x1b[K
        self.chunk = 0          # test knob: write every reply in pieces of this many bytes, 20 ms apart
        self.show_name = "Mock show"
        self.shows = ["Mock show", "Demo"]
        self.list_garbage = False
        self.missing_attrs: set[str] = set()  # test knob: these attributes answer Error #14, as Focus on a head without one
        self.rows = {"1.101": "Pianist", "1.102": "Rehearsal"}
        self.groups = {1: "Front"}
        self.layouts: dict[int, str] = {1: "Main Hall"}
        self.group_members = {}  # optional explicit fixture membership for isolated sync tests
        self.dmx: dict[int, int] = {}  # test knob: what getdmx returns, absolute address -> 0-255
        self.fixture_types: dict[int, str] = {}  # test knob: Export FixtureType <no> -> XML text
        self.vars: dict[str, str] = {}  # global variables set by SetVar from the DMX Lua line
        self.lua_error = False  # test knob: the desk refuses the Lua line
        self.patch: dict[int, int] = {}  # Assign Fixture N At Dmx: fixture -> absolute address, applied to the next export
        self.assign_error = False  # test knob: the desk refuses Assign
        # RDM (spec 21). ponytail: the RdmList line layout is invented here; the real one is unknown until the hall reads it.
        self.rdm_devices = [{"uid": "43500F019FCB", "address": 289, "footprint": 10, "label": "ARTIST FL 1000"}]
        self.rdm_error = False  # test knob: the device refuses RdmSetParameter
        self.rdm_global = False  # Assign Root "Settings"."Global" /EnableRDM
        self.rdm_universes = {1: True}  # universe RDM flags the state read reports
        self.presets = {4: {1: "Red"}, 2: {1: "Stage"}}
        self.grand_master = 100.0
        self.native_blackout = False
        self.programmer = {}
        self.positions = {}  # explicit desk positions; missing values stay unknown
        self.position_ranges = {}
        self.selection = []
        self.cues = {ex: {1: {}} for ex in self.rows}
        self.cue_triggers = {}
        self.cue_commands = {}
        self.playback_options = {}
        self.speed_bpm = 120.0
        self.chaser_execs: dict[str, dict] = {}
        self.sim_cues: dict[str, dict[int, dict]] = {}
        self.flash_active: dict[str, tuple[str, dict]] = {}
        self.off_times = {}
        self.transitions = {}
        self.clock = time.monotonic
        self.running: set[str] = set()
        self.exec_levels: dict[str, float] = {}
        self.port = 0
        self._writers: set[asyncio.StreamWriter] = set()
        # MA2_MOCK_REAL=1: answer like the hall console (onPC 3.9.60.68, show "big room v2", probe 2026-10-18)
        self.real = os.environ.get("MA2_MOCK_REAL") == "1"
        self.exec_ceiling = 200  # real mode: a wider List Executor gets Error #9 (the real ceiling is unknown, 250 failed)
        if self.real:
            self.show_name, self.shows = "big room v2", ["big room v2", "big room", "Demo"]
            self.groups = {1: "HEAD STAGE", 2: "ACME FRONT", 3: "BAR ALL", 4: "FRESNEL", 5: "ACME FRONT", 6: "STAGE HEAD",
                           7: "STAGE BAR", 8: "PAR ALL"}
            self.presets = {4: {1: "red", 2: "green", 3: "blue", 4: "cyan", 5: "yellow", 6: "magenta", 7: "White"}, 2: {}}
            self.export_text = REAL_EXPORT.read_text(encoding="utf-8")

    def output(self, suppressed=True):
        """Small LTP/soft-transfer test model; not a console emulator or evidence."""
        values, priorities = {}, {}
        for ex in list(self.running):
            transition = self.transitions.get(ex)
            if not transition:
                cue = copy.deepcopy(self.cues.get(ex, {}).get(1, {}))
                for attrs in cue.values():
                    if "dim" in attrs:
                        attrs["dim"] *= self.exec_levels.get(ex, 100.0) / 100
                values.update(cue)
                continue
            start, duration, origin, target, releasing, order = transition
            ratio = min(1, max(0, (self.clock() - start) / duration)) if duration else 1
            if releasing and ratio == 1:
                self.running.discard(ex)
                self.transitions.pop(ex, None)
                continue
            # Newer incoming playbacks win; outgoing dimmers retain their own fade.
            for fid, attrs in target.items():
                for attr, value in attrs.items():
                    old = origin.get(fid, {}).get(attr, 0)
                    key = (fid, attr)
                    if key not in priorities or priorities[key] <= order:
                        values.setdefault(fid, {})[attr] = (old + (value - old) * ratio) * (self.exec_levels.get(ex, 100.0) / 100 if attr == "dim" else 1)
                        priorities[key] = order
        for fid, attrs in self.programmer.items():
            values.setdefault(fid, {}).update(attrs)
        if suppressed:
            for attrs in values.values():
                if 'dim' in attrs:
                    attrs['dim'] *= 0 if self.native_blackout else self.grand_master / 100
        return values

    def _next_sim_seq(self):
        self.sim_ltp_seq = getattr(self, 'sim_ltp_seq', 0) + 1
        return self.sim_ltp_seq

    def configure_simulation(self, config):
        """Synthetic fixture-space output; never DMX or evidence from a console."""
        self.simulation = {f['id']: {'dim': 0, 'rgb': [100, 100, 100], 'pan': 50, 'tilt': 50,
                                   'zoom': 0, 'focus': 0, 'strobe': 0} for f in config['fixtures']}
        from .mock_console import COLORS, RANGES
        self.sim_attrs = {k: {'cmd': f'Attribute "{k}" At {{v}}', 'min': v[0], 'max': v[1]}
                          for k, v in RANGES.items()}
        self.sim_colors = COLORS.copy()
        self.sim_cmy = False
        self.sim_selection = []
        self.sim_programmer = {}
        self.sim_ltp_seq = 0
        self.sim_prog_order = {}
        self.sim_active_order = {}
        self.sim_scenes = {}
        self.sim_active = {}
        self.sim_master = 100
        self.sim_fade = None
        self.sim_fixtures = copy.deepcopy(config.get('fixtures', []))
        self.sim_dmx_map = copy.deepcopy(config.get('dmx_map', {}))
        self.sim_config_attrs = copy.deepcopy(config.get('attrs', {}))
        for index, scene in enumerate(config.get('scenes', [])):
            look = copy.deepcopy(self.simulation)
            for values in look.values():
                values.update(dim=70, rgb=[[100, 30, 10], [0, 0, 100], [100, 100, 100]][index % 3])
            self.sim_scenes[scene['exec']] = look
            if scene['exec'] in self.running:
                self.sim_active[scene['exec']] = copy.deepcopy(look)
                self.sim_active_order[scene['exec']] = self._next_sim_seq()

    def simulation_output(self, master=True):
        output = copy.deepcopy(self.simulation)
        attr_order = {}
        active_order = getattr(self, 'sim_active_order', {})
        prog_order = getattr(self, 'sim_prog_order', {})
        for ex, look in self.sim_active.items():
            order = active_order.get(ex, 0)
            for fid, values in look.items():
                if fid in output:
                    for attr, val in values.items():
                        if order >= attr_order.get((fid, attr), 0):
                            output[fid][attr] = copy.deepcopy(val)
                            attr_order[(fid, attr)] = order
        for ex in list(self.running):
            ch = self.chaser_execs.get(ex)
            if not ch or not ch['steps']:
                continue
            order = active_order.get(ex, 0)
            steps = ch['steps']
            beats = max(0.0, self.clock() - ch['started_at']) * self.speed_bpm / 60.0
            n, frac = int(beats), beats % 1
            def index(i):
                direction = ch['direction']
                if direction == 'backward': return (-i) % len(steps)
                if direction == 'bounce' and len(steps) > 1:
                    k = i % (2 * len(steps) - 2)
                    return k if k < len(steps) else 2 * len(steps) - 2 - k
                if direction == 'random': return ((i * 1103515245 + 12345) & 0x7fffffff) % len(steps)
                return i % len(steps)
            current, previous = steps[index(n)], steps[index(n - 1)]
            fade = ch['step_fade'] / 100.0
            for fid, vals in current.items():
                if fid not in output: continue
                for attr, value in vals.items():
                    if order < attr_order.get((fid, attr), 0):
                        continue
                    old = previous.get(fid, {}).get(attr, value)
                    if fade and frac < fade and attr in ('dim', 'rgb', 'pan', 'tilt'):
                        t = frac / fade
                        value = ([a + (b-a)*t for a, b in zip(old, value)] if isinstance(value, list) and isinstance(old, list) else old + (value-old)*t)
                    output[fid][attr] = copy.deepcopy(value)
                    attr_order[(fid, attr)] = order
        for fid, values in self.sim_programmer.items():
            if fid in output:
                for attr, val in values.items():
                    order = prog_order.get((fid, attr))
                    if order is None or order >= attr_order.get((fid, attr), 0):
                        output[fid][attr] = copy.deepcopy(val)
                        if order is not None:
                            attr_order[(fid, attr)] = order
        for mode, look in self.flash_active.values():
            if mode == 'flash':
                for fid, values in output.items():
                    if fid not in look: values['dim'] = 0
            for fid, values in look.items():
                if fid in output:
                    dim = max(output[fid].get('dim', 0), values.get('dim', 0)) if mode == 'temp' else max(100, values.get('dim', 0))
                    output[fid].update(copy.deepcopy(values))
                    output[fid]['dim'] = dim
        if self.sim_fade:
            start, duration, before = self.sim_fade
            fraction = min(1, (time.monotonic() - start) / duration)
            if fraction < 1:
                for fid, values in output.items():
                    for attr, target in values.items():
                        old = before.get(fid, {}).get(attr, target)
                        values[attr] = ([a + (b-a)*fraction for a, b in zip(old, target)] if isinstance(target, list)
                                        else old + (target-old)*fraction)
            else:
                self.sim_fade = None
        if master:
            for values in output.values():
                values['dim'] *= self.sim_master / 100
        return output

    def _simulation_dmx(self) -> dict[int, int]:
        """Convert simulated fixture output into DMX bytes (including 16-bit pan/tilt and 8-bit zoom/focus)."""
        if self.simulation is None:
            return {}
        from .commands import absolute
        from .focus import head_pos_to_dmx
        out = self.simulation_output(master=True)
        dmx_map = getattr(self, "sim_dmx_map", {}) or {}
        cfg_attrs = {"attrs": getattr(self, "sim_config_attrs", None) or {
            k: {"min": v["min"], "max": v["max"]} for k, v in getattr(self, "sim_attrs", {}).items()
        }}
        dmx: dict[int, int] = {}
        for f in getattr(self, "sim_fixtures", []):
            start_addr = absolute(f.get("address"))
            spec = dmx_map.get(f.get("type") or "")
            vals = out.get(f["id"])
            if not start_addr or not spec or not vals:
                continue
            if spec.get("dim"):
                dmx[start_addr + spec["dim"] - 1] = int(round(max(0.0, min(100.0, vals.get("dim", 0))) * 2.55))
            rgb = vals.get("rgb") or [100, 100, 100]
            for idx, ch in enumerate(("r", "g", "b")):
                if spec.get(ch):
                    dmx[start_addr + spec[ch] - 1] = int(round(max(0.0, min(100.0, rgb[idx])) * 2.55))
            if spec.get("shutter") and spec.get("shutter_open"):
                dmx[start_addr + spec["shutter"] - 1] = spec["shutter_open"][0][0]
            dmx.update(head_pos_to_dmx(f, vals, dmx_map, cfg_attrs))
        return dmx

    def _simulate(self, text):
        fade = re.search(r' Fade ([\d.]+)', text)
        duration = float(fade[1]) if fade else 0
        # Scene fades interpolate the composed output; commands still apply only after acceptance.
        before = self.simulation_output(master=False) if duration else None
        if re.fullmatch(r'Fixture \d+(?: \+ \d+)*', text):
            self.sim_selection = [int(n) for n in re.findall(r'\d+', text) if int(n) in self.simulation]
        elif m := re.fullmatch(r'Group (\d+)', text):
            from .mock_console import GROUPS
            number = int(m[1])
            ids = GROUPS.get(number, ('', []))[1] if self.strict_console else [number, number + 1] if number in self.groups else []
            self.sim_selection = [fid for fid in ids if fid in self.simulation]
        elif text == 'ClearAll':
            self.sim_programmer.clear()
            self.sim_prog_order.clear()
            self.sim_selection = []
        elif text in ('BlindEdit On', 'BlindEdit Off'):
            self.sim_blind_edit = (text == 'BlindEdit On')
        elif text.startswith('Fixture Thru At 0'):
            seq = self._next_sim_seq()
            self.sim_programmer = {fid: {'dim': 0} for fid in self.simulation}
            self.sim_prog_order = {(fid, 'dim'): seq for fid in self.simulation}
            self.sim_fade = None
        elif m := re.match(r'(?:Master \S+|SpecialMaster 2\.1) At ([\d.]+)', text):
            self.sim_master = float(m[1])
        elif m := re.fullmatch(
            r'Store Executor (\d+\.\d+) Cue (\d+) '
            r'(?:/Source=(Output) /Use=Allforselected|/Source=(Prog) /Use=Active(?: /CueOnly)?)'
            r'(?: /Overwrite)?',
            text,
        ):
            ex, cue_num = m[1], int(m[2])
            if m[3] == 'Output':
                output = self.simulation_output(master=False)
                step_look = {fid: copy.deepcopy(output[fid]) for fid in self.sim_selection if fid in output}
            else:
                step_look = {fid: copy.deepcopy(vals) for fid, vals in self.sim_programmer.items() if fid in self.simulation and vals}
            if cue_num == 1:
                self.sim_scenes[ex] = copy.deepcopy(step_look)
            self.sim_cues.setdefault(ex, {})[cue_num] = copy.deepcopy(step_look)
            if ex in self.chaser_execs:
                self.chaser_execs[ex]['steps'] = [copy.deepcopy(self.sim_cues[ex][k]) for k in sorted(self.sim_cues[ex])]
        elif m := re.fullmatch(r'Delete Cue (\d+) Executor (\d+\.\d+)(?: /NC)?', text):
            cue_num, ex = int(m[1]), m[2]
            if ex in self.sim_cues:
                self.sim_cues[ex].pop(cue_num, None)
                if ex in self.chaser_execs:
                    self.chaser_execs[ex]['steps'] = [copy.deepcopy(self.sim_cues[ex][k]) for k in sorted(self.sim_cues[ex])]
        elif m := re.match(r'Delete Executor (\d+\.\d+)(?: /NC)?', text):
            ex = m[1]
            self.sim_scenes.pop(ex, None)
            self.sim_cues.pop(ex, None)
            self.sim_active.pop(ex, None)
            self.sim_active_order.pop(ex, None)
            self.chaser_execs.pop(ex, None)
        elif m := re.match(r'StoreLook Executor (\S+)', text):
            self.sim_scenes[m[1]] = self.simulation_output(master=False)
        elif text.startswith('Off Executor 0.1.1 Thru'):
            self.sim_active.clear()
            self.sim_active_order.clear()
            self.sim_fade = None
        elif m := re.match(r'Goto Cue (\d+) Executor (\S+)', text):
            cue_num, ex = int(m[1]), m[2]
            if ex in self.sim_cues and cue_num in self.sim_cues[ex] and ex not in self.chaser_execs:
                self.sim_active.pop(ex, None)
                self.sim_active[ex] = copy.deepcopy(self.sim_cues[ex][cue_num])
                self.sim_active_order[ex] = self._next_sim_seq()
                self.sim_fade = (time.monotonic(), duration, before) if duration else None
            elif ex in self.chaser_execs:
                return
            else:
                self.sim_active.pop(ex, None)
                self.sim_active[ex] = copy.deepcopy(self.sim_scenes.get(ex, {}))
                self.sim_active_order[ex] = self._next_sim_seq()
                self.sim_fade = (time.monotonic(), duration, before) if duration else None
        elif m := re.match(r'Go Executor (\S+)', text):
            if m[1] in self.chaser_execs:
                self.sim_active.pop(m[1], None)
                self.sim_active_order[m[1]] = self._next_sim_seq()
                return
            self.sim_active.pop(m[1], None)  # the most recently started look owns overlapping attributes
            self.sim_active[m[1]] = copy.deepcopy(self.sim_scenes.get(m[1], {}))
            self.sim_active_order[m[1]] = self._next_sim_seq()
            self.sim_fade = (time.monotonic(), duration, before) if duration else None
        elif m := re.match(r'Off Executor (\S+)', text):
            self.sim_active.pop(m[1], None)
            self.sim_active_order.pop(m[1], None)
            if duration:
                self.sim_fade = (time.monotonic(), duration, before)
        elif m := re.match(r'(?:At|Attribute "([^"\n]+)" At) ([+-] )?(-?[\d.]+)', text):
            name = (m[1] or 'dim').lower()
            attr = self.sim_colors.get(name, {'dimmer': 'dim'}.get(name, name))
            value = 100 - float(m[3]) if name in self.sim_colors and self.sim_cmy else float(m[3])
            for key, spec in self.sim_attrs.items():
                if key in ('pan', 'tilt', 'zoom', 'focus', 'strobe') and name in spec.get('cmd', '').lower():
                    attr = key
                    if key in ('pan', 'tilt') and not m[2]:
                        value = (float(m[3]) - spec['min']) / (spec['max'] - spec['min']) * 100
                    break
            current = self.simulation_output(master=False)
            seq = self._next_sim_seq()
            for fid in self.sim_selection:
                target = self.sim_programmer.setdefault(fid, {})
                if attr in ('r', 'g', 'b'):
                    rgb = list(current[fid]['rgb'])
                    rgb['rgb'.index(attr)] = value
                    target['rgb'] = rgb
                    self.sim_prog_order[(fid, 'rgb')] = seq
                elif attr in current[fid]:
                    delta = value
                    if m[2] and attr in ('pan', 'tilt'):
                        spec = self.sim_attrs.get(attr, {'min': 0, 'max': 100})
                        delta = value / (spec['max'] - spec['min']) * 100
                    target[attr] = max(0, min(100, current[fid][attr] + delta * (-1 if m[2] == '- ' else 1) if m[2] else value))
                    self.sim_prog_order[(fid, attr)] = seq
            self.sim_fade = (time.monotonic(), duration, before) if duration else None

    async def _handle(self, reader, writer):
        if self.paused:
            writer.close()
            return
        self._writers.add(writer)
        try:
            writer.write(self._wire("Welcome to grandMA2 (mock)\r\n[Channel]>").encode())
            while line := await reader.readline():
                text = line.decode(errors="replace").strip()
                self.received.append(text)
                if self.mute and not text.lower().startswith("login"):
                    continue
                fault = None
                if not text.lower().startswith(('login', 'list', 'lua', 'export')):
                    fault, self.fault_once = self.fault_once, None
                if fault == 'delay':
                    await asyncio.sleep(.8)
                reply = "Error #72: DEMO COMMAND REJECTED\r\n[Channel]>" if fault == 'error' else self._reply(text)
                if fault == 'unknown':
                    continue  # may have applied; no reply, no automatic retry
                if re.fullmatch(r'LoadShow "([^"\r\n]+)" /nosave', text) and not reply.startswith("Error"):
                    # One drop per load, then the normal bridge reconnect/login path.
                    break
                if self.echo:
                    reply = text + "\r\n" + reply
                if self.late and not text.lower().startswith("login"):
                    await asyncio.sleep(self.late)
                data = self._wire(reply.replace("[Channel]>", "") if self.no_prompt else reply).encode()
                for i in range(0, len(data), self.chunk or len(data) or 1):
                    writer.write(data[i:i + (self.chunk or len(data))])
                    await writer.drain()
                    if self.chunk:
                        await asyncio.sleep(0.02)
        except ConnectionError:
            pass
        finally:
            self._writers.discard(writer)
            writer.close()

    def _wire(self, reply: str) -> str:
        if not self.ansi:
            return reply
        return "\x1b[37m" + reply.replace("[Channel]>", "\x1b[32m[Channel]>\x1b[37m\x1b[K")

    def _reply(self, text: str) -> str:
        if self.strict_console:
            from .mock_console import validate
            error = validate(text, self.sim_selection)
            if error:
                return f'Error #14: {error}\r\n[Channel]>'
        reply = self._answer(text)
        if self.simulation is not None and not re.search(r"Error|WARNING", reply, re.I):
            self._simulate(text)
        if self.real and not text.lower().startswith("login"):
            reply = f"Executing : {text}\r\n" + reply
        return reply

    def _answer(self, text: str) -> str:
        if text.lower().startswith("login") and text.split('"')[1:2] != [self.user]:
            return "Error: login failed\r\n"
        if text.lower().startswith("login"):
            return f"Logged in as User '{self.user}'\r\n[Channel]>"
        if m := re.fullmatch(r'NewShow "([^"\r\n]+)"(?: /(?:noconfirm|nc|nosave|ns))*', text):
            self.show_name = m[1]
            if m[1] not in self.shows:
                self.shows.append(m[1])
            self.running.clear()
            return "OK\r\n[Channel]>"
        if m := re.fullmatch(r'LoadShow "([^"\r\n]+)" /nosave', text):
            if m[1] not in self.shows:
                return "Error: unknown show\r\n[Channel]>"
            self.show_name = m[1]
            self.running.clear()
            return "OK\r\n[Channel]>"
        if m := re.fullmatch(r'SaveShow(?: "([^"\r\n]+)")?', text):
            if m[1]:
                self.show_name = m[1]
                if m[1] not in self.shows:
                    self.shows.append(m[1])
            if self.on_save:
                self.on_save()
            return "OK\r\n[Channel]>"
        name = re.search(r'"([^"]*)"', text)
        if text.startswith("Attribute") and name and name[1] in self.missing_attrs:
            return f"Executing : {text}\r\nError : {text}\r\nError #14: OBJECT DOES NOT EXIST\r\n[Channel]>"
        if text.startswith("Export") and self.export_mode == "reject":
            return f"Executing : {text}\r\nError #72: COMMAND NOT EXECUTED\r\n[Channel]>"
        # real MA2 3.9.60.68 (hall, 2026-10-18): Export Fixture names the file "fixture-<name>.xml" and writes nothing with /o
        if m := re.fullmatch(r'Export FixtureType (\d+) "([^"]+)"', text):  # ponytail: guessed library folder and file name
            if self.export_dir and int(m[1]) in self.fixture_types:
                folder = Path(self.export_dir).parent / "fixture_types"
                folder.mkdir(exist_ok=True)
                (folder / f"{m[2]}.xml").write_text(self.fixture_types[int(m[1])], encoding="utf-8")
                return f"Executing : {text}\r\n[Channel]>"
            return f"Executing : {text}\r\nError #14: OBJECT DOES NOT EXIST\r\n[Channel]>"
        if text.startswith("Export") and self.export_dir and name and self.export_mode != "none" and not re.search(r" /o(verwrite)?$", text, re.I):
            fixture = text.startswith("Export Fixture")
            path = Path(self.fixture_dir if fixture and self.fixture_dir else self.export_dir) / (f"fixture-{name[1]}.xml" if fixture else f"{name[1]}.xml")
            body = self.export_text if text.startswith("Export Fixture") else '<MA xmlns="urn:ma"><Info/></MA>'
            if fixture and self.patch:
                body = body if body is not None else SAMPLE.read_text(encoding="utf-8")
                for fid, address in self.patch.items():  # the export shows the new patch, as the desk's would
                    body = re.sub(rf'(<Fixture[^>]*fixture_id="{fid}".*?<(Address|Patch)>)[^<]*(</\2>)', rf"\g<1>{address}\g<3>", body, count=1, flags=re.S)
            if text.startswith("Export Group"):  # ponytail: guessed layout, see fixtures.parse_group_export
                from .mock_console import GROUPS
                body = '<MA xmlns="urn:ma">' + ''.join(
                    f'<Group index="{n-1}" name="{g}"><Subfixtures>' + ''.join(
                        f'<Subfixture fix_id="{fid}"/>' for fid in (GROUPS[n][1] if self.strict_console else self.group_members.get(n, [n, n+1]))) +
                    '</Subfixtures></Group>' for n, g in sorted(self.groups.items())) + '</MA>'
            write = (lambda: shutil.copy(SAMPLE, path)) if body is None else (lambda: path.write_text(body, encoding="utf-8"))
            if self.export_delay:
                asyncio.get_running_loop().call_later(self.export_delay, write)
            else:
                write()
        if text.startswith("Lua") and self.lua_error:
            return "Error #72: COMMAND NOT EXECUTED\r\n[Channel]>"
        if m := re.search(r"PANELRDM([0-9a-f]{32})", text):  # RDM state read-back: feedback rows like the real line would
            nonce = m[1]
            rows = [f"PANELRDM{nonce} GLOBAL {'On' if self.rdm_global else 'Off'}"]
            rows += [f"PANELRDM{nonce} UNIVERSE {n} {'On' if on else 'Off'}" for n, on in self.rdm_universes.items()]
            rows.append(f"PANELRDM{nonce} END {len(self.rdm_universes)}")
            return f"Executing : {text}\r\n" + "".join(r + "\r\n" for r in rows) + "[Channel]>"
        if m := re.fullmatch(r'Assign Root "Settings"\."Global" /EnableRDM=(On|Off)', text):
            self.rdm_global = m[1] == "On"
            return f"Executing : {text}\r\n[Channel]>"
        if "PANELLUA" in text:  # the read-back's canary line
            self.vars["PANELLUA"] = "1"
            return f"Executing : {text}\r\n[Channel]>"
        if m := re.match(r"Lua \"local a,n,v=(\d+),(\d+),", text):  # DMX read-back: answers by feedback like the real line would
            a, n = int(m[1]), int(m[2])
            tag = re.search(r"'T([0-9a-f]*) '", text)[1]
            dmx_source = self.dmx if self.dmx else (self._simulation_dmx() if self.simulation is not None else {})
            self.vars[f"PANELDMX{a}"] = f"T{tag} {a} " + ",".join(str(dmx_source.get(i, 0)) for i in range(a, a + n))  # by SetVar, as the line asks
            return f"Executing : {text}\r\n[Channel]>"
        if text == "List FixtureType":
            return f"Executing : {text}\r\n" + TYPE_LIST.read_text(encoding="utf-8").replace("\n", "\r\n") + "[Channel]>"
        if m := re.fullmatch(r"Assign Fixture (\d+) At Dmx (\d+)\.(\d+)", text):
            if self.assign_error:
                return f"Executing : {text}\r\nError #72: COMMAND NOT EXECUTED\r\n[Channel]>"
            self.patch[int(m[1])] = (int(m[2]) - 1) * 512 + int(m[3])
            return f"Executing : {text}\r\n[Channel]>"
        if m := re.fullmatch(r"RdmList(?: / UID = (\w+))?", text):
            rows = [d for d in self.rdm_devices if not m[1] or d["uid"] == m[1]]
            return f"Executing : {text}\r\n" + "".join(f"{d['uid']}  {d['label']}  Address {d['address']}  Footprint {d['footprint']}\r\n" for d in rows) + "[Channel]>"
        if m := re.fullmatch(r"RdmSetParameter (dmx_start_address|identify_device) (\d+) / UID = (\w+)", text):
            device = next((d for d in self.rdm_devices if d["uid"] == m[3]), None)
            if self.rdm_error or device is None:
                return f"Executing : {text}\r\nError #72: COMMAND NOT EXECUTED\r\n[Channel]>"
            if m[1] == "dmx_start_address":
                device["address"] = int(m[2])
            return f"Executing : {text}\r\n[Channel]>"
        if 'PANELSCENE' in text:
            ex = re.search(r"handle\('Executor (\d+\.\d+) Cue 1'\)", text)
            nonce = re.search(r"(?:setvar\('PANELSCENE','|SetVar %sPANELSCENE = %q'\):format\(string\.char\(36\),')([0-9a-f]{16}) ", text)
            if ex and nonce:
                cues = self.cues.get(ex[1], {})
                manual = (set(cues) == {1} and self.cue_triggers.get(ex[1], 'Go') == 'Go'
                          and not self.cue_commands.get(ex[1], ''))
                self.vars['PANELSCENE'] = f'"{nonce[1]} ' + ('manual"' if manual else 'unknown"')
        if m := re.search(r"(?:gma\.show\.setvar\('PANELGM','|SetVar %sPANELGM = %q'\):format\(string\.char\(36\),')([0-9a-f]{16}) ", text):
            self.vars['PANELGM'] = f'"{m[1]} {self.grand_master:g}%"'
        if m := re.fullmatch(r'SpecialMaster 2\.1 At (\d+(?:\.\d+)?)', text):
            self.grand_master = float(m[1])
            self.sim_master = self.grand_master
        if m := re.fullmatch(r"Executor (\d+\.\d+) At (\d+(?:\.\d+)?)", text):
            self.exec_levels[m[1]] = float(m[2])
        if m := re.fullmatch(r'Masterfade (\d+(?:\.\d+)?) Executor (\d+\.\d+)', text):
            self.off_times[m[2]] = float(m[1])
        if m := re.fullmatch(r'Fixture (\d+(?: \+ \d+)*)', text):
            self.selection = [int(x) for x in m[1].split(' + ')]
        if m := re.fullmatch(r'Attribute "(Pan|Tilt)" At ([+-]) (\d+(?:\.\d+)?)', text):
            attr, step = m[1].lower(), float(m[3]) * (1 if m[2] == '+' else -1)
            for fid in self.selection:
                values = self.positions.get(fid, {})
                if attr in values:
                    lo, hi = self.position_ranges.get(fid, {}).get(attr, (-float('inf'), float('inf')))
                    values[attr] = min(hi, max(lo, values[attr] + step))
        if m := re.fullmatch(
            r'Store Executor (\d+\.\d+) Cue (\d+) '
            r'(?:/Source=(Output) /Use=Allforselected|/Source=(Prog) /Use=Active(?: /CueOnly)?)'
            r'(?: /Overwrite)?',
            text,
        ):
            ex, cue_num = m[1], int(m[2])
            self.rows.setdefault(ex, 'New scene')
            if m[3] == 'Output':
                output = self.output()
                cue_data = {fid: copy.deepcopy(output.get(fid, {'dim': 0})) for fid in self.selection}
            else:
                cue_data = {fid: copy.deepcopy(vals) for fid, vals in self.programmer.items() if vals}
            self.cues.setdefault(ex, {})[cue_num] = cue_data
        def chaser(ex):
            return self.chaser_execs.setdefault(ex, {'steps': [], 'cue_map': {}, 'direction': 'forward', 'step_fade': 0.0, 'speed_master': '3.1', 'started_at': self.clock()})
        if m := re.fullmatch(r'Delete Cue (\d+) Executor (\d+\.\d+)(?: /NC)?', text):
            cue_num, ex = int(m[1]), m[2]
            if ex in self.cues:
                self.cues[ex].pop(cue_num, None)
        if m := re.fullmatch(r'SpecialMaster 3\.\d+ At ([\d.]+)', text):
            self.speed_bpm = float(m[1])
        if m := re.fullmatch(r'Assign Executor (\d+\.\d+) /chaser=(on|off)', text, re.I):
            self.playback_options.setdefault(m[1], {'Priority': 'Normal', 'SoftLTP': 'On'})['Chaser'] = m[2].capitalize()
            if m[2].lower() == 'on' and self.simulation is not None and m[1] in self.sim_cues:
                ch = chaser(m[1])
                ch['steps'] = [copy.deepcopy(self.sim_cues[m[1]][k]) for k in sorted(self.sim_cues[m[1]])]
        if m := re.fullmatch(r'Assign Executor (\d+\.\d+) /speedmaster=speed(\d+)', text, re.I):
            chaser(m[1])['speed_master'] = '3.' + m[2]
        if m := re.fullmatch(r'StepFade ([\d.]+) Executor (\d+\.\d+)', text):
            chaser(m[2])['step_fade'] = float(m[1])
        if m := re.fullmatch(r'(Temp|Flash) (On|Off) Executor (\d+\.\d+)', text):
            if m[2] == 'Off': self.flash_active.pop(m[3], None)
            elif self.simulation is not None: self.flash_active[m[3]] = (m[1].lower(), copy.deepcopy(self.sim_scenes.get(m[3], {})))
        if m := re.fullmatch(r'Copy Cue ([12]) Executor (\d+\.\d+) At Cue (\d+) Executor (\d+\.\d+)( /CueOnly)?( /Overwrite)?', text):
            if not m[5]:
                return 'Copying Cue: Choose copy method :\r\n[1]: Copy\r\n 2 : Cancel\r\n 3 : CueOnly\r\n 4 : Status\r\n'
            if int(m[1]) not in self.cues.get(m[2], {}):
                return 'Error: source cue missing\r\n[Channel]>'
            self.cues.setdefault(m[4], {})[int(m[3])] = copy.deepcopy(self.cues[m[2]][int(m[1])])
            self.rows.setdefault(m[4], 'New chaser')
            if self.simulation is not None:
                ch = chaser(m[4])
                ch.setdefault('cue_map', {})[int(m[3])] = copy.deepcopy(self.sim_scenes.get(m[2], {}))
                ch['steps'] = [ch['cue_map'][k] for k in sorted(ch['cue_map'])]
        if m := re.fullmatch(r'Goto Cue (\d+) Executor (\d+\.\d+) Fade (\d+(?:\.\d+)?)', text):
            cue_num, ex, seconds = int(m[1]), m[2], float(m[3])
            origin = self.output(suppressed=False)
            self.running.add(ex)
            self.transitions[ex] = (self.clock(), seconds, origin, copy.deepcopy(self.cues.get(ex, {}).get(cue_num, {})), False, len(self.received))
        if m := re.fullmatch(r'Off Executor (\d+\.\d+)', text):
            ex = m[1]
            self.output(suppressed=False)
            if ex in self.running:
                existing = self.transitions.get(ex)
                if existing and existing[4]:
                    # Already releasing: second Off completes immediately instead of restarting the fade timer.
                    self.running.discard(ex)
                    self.transitions.pop(ex, None)
                else:
                    origin = self.output(suppressed=False)
                    target = {fid: {k: 0 if k == 'dim' else v for k, v in attrs.items()}
                              for fid, attrs in self.cues.get(ex, {}).get(1, {}).items()}
                    self.transitions[ex] = (self.clock(), self.off_times.get(ex, 0), origin, target, True, -1)
                    if not self.off_times.get(ex, 0): self.running.discard(ex)
        if m := re.match(r"Delete Executor (\d+\.\d+)(?: /NC)?", text):
            ex = m[1]
            self.exec_levels.pop(ex, None)
            self.rows.pop(ex, None)
            self.cues.pop(ex, None)
            self.chaser_execs.pop(ex, None)
            self.playback_options.pop(ex, None)
            self.running.discard(ex)
            self.transitions.pop(ex, None)
        if text == "Off Executor 0.1.1 Thru Fade 0":
            self.running.clear()
        elif m := re.match(r"(Go|Off) Executor (\S+)", text):
            if m[1] == 'Go':
                self.running.add(m[2])
                if m[2] in self.chaser_execs: self.chaser_execs[m[2]]['started_at'] = self.clock()
            elif m[2] not in self.transitions: self.running.discard(m[2])
            if m[1] == 'Off': self.flash_active.pop(m[2], None)
        if m := re.match(r"StoreLook Executor (\d+\.\d+)", text):
            self.rows[m[1]] = "New scene"
        if m := re.fullmatch(r'Label Executor (\d+\.\d+) "([^"\r\n]*)"', text):
            if m[1] in self.rows:
                self.rows[m[1]] = m[2]
        if m := re.fullmatch(r'Store Group (\d+) "([^"\r\n]+)"', text):
            if int(m[1]) in self.groups:
                return "Error: group occupied\r\n[Channel]>"
            self.groups[int(m[1])] = m[2]
        # ponytail: ListVar/ListShows reply formats are assumed; verify on MA2 in the hall.
        if text == "ListVar" and not self.list_garbage:
            return (f"Global : $USER = {self.user}\r\nGlobal : $USERRIGHTS = Program\r\nGlobal : $VERSION = 3.9.60.68\r\n"
                    f"Global : $SHOWFILE = {self.show_name}\r\n" + "".join(f"Global : ${k} = {v}\r\n" for k, v in self.vars.items()) + "[Channel]>")
        if text == "ListShows" and not self.list_garbage and self.real:
            return "".join(f"{name} 18:57 18.Oct.2026 {100 + i} KB\r\n" for i, name in enumerate(self.shows)) + "[Channel]>"
        if text == "ListShows" and not self.list_garbage:
            return "\r\n".join(f'"{name}"' for name in self.shows) + "\r\n[Channel]>"
        if text == "List Page" and not self.list_garbage:  # hall 2026-10-18 format: "(N)" only on pages that hold objects
            pages = sorted({int(e.split(".")[0]) for e in self.rows} | {1})
            counts = {p: sum(e.split(".")[0] == str(p) for e in self.rows) for p in pages}
            return "        No.  Name  Info  \r\n" + "".join(f"Page {p:2} {p:<4} Page" + (f"         ({counts[p]})" if counts[p] else "") + "\r\n" for p in pages) + "[Channel]>"
        if m := re.fullmatch(r'Import "([^"\r\n]+)" At Layout (\d+)', text):
            slot = int(m[2])
            self.layouts[slot] = m[1]
            return f"Executing : {text}\r\n[Channel]>"
        if m := re.fullmatch(r"List Layout (\d+)(?: Thru (\d+))?", text):
            lo, hi = int(m[1]), int(m[2] or m[1])
            rows = [f'Layout {n} {n}    {name}\r\n' for n, name in sorted(self.layouts.items()) if lo <= n <= hi]
            return ("".join(rows) or EMPTY_LIST + "\r\n") + "[Channel]>"
        if text.startswith("List"):
            if self.list_garbage:
                return "???\r\n[Channel]>"
            # ponytail: assumed List Group / List Preset rows, not captured from MA2.
            if self.real and (r := self._real_list(text)) is not None:
                return r
            if m := re.fullmatch(r"List Group (\d+)(?: Thru (\d+))?", text):
                rows = [f'Group {n} "{name}"\r\n' for n, name in self.groups.items()
                        if int(m[1]) <= n <= int(m[2] or m[1])]
                return ("".join(rows) or "No objects found\r\n") + "[Channel]>"
            if m := re.fullmatch(r"List Preset (\d+)\.(\d+)(?: Thru (\d+)\.(\d+))?", text):
                rows = [f'Preset {m[1]}.{n} "{name}"\r\n' for n, name in self.presets.get(int(m[1]), {}).items()
                        if int(m[2]) <= n <= int(m[4] or m[2])]
                return ("".join(rows) or "No objects found\r\n") + "[Channel]>"
            m = re.fullmatch(r"List Executor (\d+\.\d+)(?: Thru (\d+\.\d+))?", text)
            rows = []
            if m:
                self.output(suppressed=False)
                key = lambda ex: tuple(map(int, ex.split(".")))
                rows = [(e, n) for e, n in self.rows.items() if key(m[1]) <= key(e) <= key(m[2] or m[1])]
            def profile(e):
                opts = self.playback_options.get(e, {})
                if isinstance(opts, tuple): opts = dict(zip(('Priority', 'SoftLTP'), opts))
                return f" Priority={opts.get('Priority', 'LTP')} SoftLTP={opts.get('SoftLTP', 'On')} Chaser={opts.get('Chaser', 'off')}" if m and not m[2] else ""
            return ("".join(f"  Executor {e}  {n}  Sequence 1  {'Running' if e in self.running else 'Off'}{profile(e)}\r\n"
                            for e, n in rows) or "No objects found\r\n") + "[Channel]>"
        return "OK\r\n[Channel]>"

    def _real_list(self, text: str) -> str | None:
        """Rows as the hall console printed them; executor rows were never captured, so those keep the assumed form."""
        if m := re.fullmatch(r"List Group (\d+)(?: Thru (\d+))?", text):
            rows = [f"Group {n} {n}    {name}\r\n" for n, name in self.groups.items() if int(m[1]) <= n <= int(m[2] or m[1])]
            return ("        No.  Name        Info  \r\n" + "".join(rows) if rows else EMPTY_LIST + "\r\n") + "[Channel]>"
        if m := re.fullmatch(r"List Preset (\d+)\.(\d+)(?: Thru (\d+)\.(\d+))?", text):
            kind = {1: "Dimmer", 2: "Position", 3: "Gobo", 4: "Color", 5: "Beam"}.get(int(m[1]), "All")
            rows = [f"{kind} {m[1]}.{n} {m[1]}.{n}  {name}      Normal\r\n" for n, name in self.presets.get(int(m[1]), {}).items()
                    if int(m[2]) <= n <= int(m[4] or m[2])]
            return ("          No.  Name     Special  Info  \r\n" + "".join(rows) if rows else EMPTY_LIST + "\r\n") + "[Channel]>"
        if (m := re.fullmatch(r"List Executor \d+\.\d+ Thru \d+\.(\d+)", text)) and int(m[1]) > self.exec_ceiling:
            return f"Error : {text}\r\nError #9: NUMBER TOO LARGE\r\n[Channel]>"
        if text.startswith("List Executor") and not any(e for e in self.rows if text.endswith(e) or " Thru " in text):
            return EMPTY_LIST + "\r\n[Channel]>"
        return None

    def drop(self) -> None:
        for w in list(self._writers):
            w.close()


async def start_mock(port: int, user: str, export_dir: str | None = None) -> MockMA2:
    mock = MockMA2(user, export_dir)
    server = await asyncio.start_server(mock._handle, "127.0.0.1", port)
    mock.port = server.sockets[0].getsockname()[1]
    return mock
