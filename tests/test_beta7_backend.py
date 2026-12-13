"""Protocol and timing regressions, with isolated mock console only."""
import asyncio
import json
import re
import time

import pytest

from ma2panel import bridge
from ma2panel.commands import ActionError
from ma2panel.protocol import RequestWindow, fixture_sample_times
from test_bridge import ask, bridge_cfg, scene_frame, until  # noqa: F401
from test_stage4_integration import client, desk_link
from test_status_evidence import authenticated_context, context  # noqa: F401


async def action(c, ws, name, **fields):
    return await c.handle(ws, json.dumps({"a": name, **fields}))


@pytest.mark.parametrize("target", ["blackout", "restore"])
def test_two_panels_cannot_toggle_back(context, target):
    c = context
    desk, calls = desk_link(c)

    async def run():
        a, b = client(c), client(c)
        if target == "restore":
            assert (await action(c, a, "blackout"))["ok"]
        epoch = c.state["blackout_epoch"]
        calls.clear()
        async with c.action_lock:
            first = asyncio.create_task(action(c, a, "blackout", target=target))
            await asyncio.sleep(0)
            assert c.state["blackout_epoch"] == epoch + 1
            for kwargs in ({"target": target}, {}, {"target": "restore"}):
                result = await asyncio.wait_for(action(c, b, "blackout", **kwargs), .2)
                assert not result["ok"] and result["code"] == "action_blocked"
            assert not calls
        assert (await first)["ok"]
        assert desk.grand_master == (0 if target == "blackout" else 100)
        assert len([line for line in calls if line.startswith("SpecialMaster ")]) == 1
        calls.clear()
        for bad in (target, "", None, 1, [], "toggle"):
            assert not (await action(c, b, "blackout", target=bad))["ok"]
        assert not calls and c.state["blackout_epoch"] == epoch + 1
        with pytest.raises(ActionError):
            await c.blackout.toggle(c.link.send, c.blackout.context, target=target)
        assert not calls

    asyncio.run(run())


def test_blackout_reserves_before_request_status_broadcast(context):
    c = context
    desk, calls = desk_link(c)

    async def run():
        a, b = client(c), client(c)
        results = []

        async def receive(msg):
            if "ok" in msg:
                results.append(msg)

        for ws in (a, b):
            c.sessions[ws]["legacy_revision"] = c.config_revision()
            c.clients.add(ws)
            ws.send_json = receive

        async def press(ws, rid):
            await c.perform_action(ws, json.dumps({"a": "blackout", "request_id": rid, "target": "blackout"}))

        async with c.broadcast_lock, c.action_lock:
            first = asyncio.create_task(press(a, "a:1"))
            await asyncio.sleep(0)
            second = asyncio.create_task(press(b, "b:1"))
            await asyncio.sleep(0)
            assert c.state["blackout_epoch"] == 1
            assert len(results) == 1 and results[0]["request_id"] == "b:1"
            assert results[0]["outcome"] == "failed" and results[0]["command_evidence"] == []
        await asyncio.gather(first, second)
        assert desk.grand_master == 0 and calls.count("SpecialMaster 2.1 At 0") == 1

    asyncio.run(run())


def test_global_release_skips_local_and_unbound_executors(context):
    c = context
    desk, calls = desk_link(c)
    c.cfg["show"] = "different plan"
    c.cfg["scenes"].append({"id": "local", "storage": "local", "exec": None})
    c.local_running_scenes().add("local")
    ws = client(c)
    result = asyncio.run(action(c, ws, "blackout", target="blackout", release=True))
    assert result["ok"] and desk.grand_master == 0
    assert "ClearAll" in calls and "Off Executor 1.101" in calls
    assert "Off Executor None" not in calls
    assert not c.local_running_scenes()


def test_follow_rechecks_changed_show_at_deadline(authenticated_context):
    c = authenticated_context
    desk, calls = desk_link(c)

    async def run():
        await c.confirm_write_show(c.link._gen)
        assert c.state["last_show_check_at"] <= time.monotonic()
        calls.clear()
        desk.show_name = "Different show"
        c.state["last_follow_at"] = time.monotonic()
        task = asyncio.create_task(c.poll_running())
        try:
            c.poll_wake.set()
            await asyncio.sleep(.035)
            assert not calls
            async with c.action_lock:
                c.state["last_show_check_at"] -= bridge.SHOW_RECONFIRM_DEADLINE_S
                c.poll_wake.set()
                await asyncio.sleep(.035)
                assert not calls
            async with asyncio.timeout(.5):
                while c.state["show"]["name"] != desk.show_name:
                    await asyncio.sleep(.005)
            assert calls == ["ListVar"]
            assert c.state["last_show_check_at"] >= c.state["last_follow_at"]
            assert c.show_block()
        finally:
            task.cancel()
            await asyncio.gather(task, return_exceptions=True)

    asyncio.run(run())


def test_long_session_and_bounded_replay_window():
    ids = RequestWindow()
    for seq in range(1, 25_002):
        assert ids.accept(f"tab:part:{seq}")
    for seq in (1, 20_905, 20_906, 25_001):
        assert not ids.accept(f"tab:part:{seq}")
    assert ids.accept("other:1")
    assert ids.accept("tab:part:25004")
    assert ids.accept("tab:part:25002")
    assert not ids.accept("tab:part:025002")
    assert ids.accept("tab:part:" + "9" * 80)
    assert not ids.accept("tab:part:25003")
    assert ids.sequences["tab:part"][1].bit_length() <= ids.window
    for i in range(5000):
        assert ids.accept(f"legacy-{i}")
    assert len(ids.legacy) == ids.window
    assert not ids.accept("legacy-4999")
    assert ids.accept("legacy-0")


def test_socket_rejects_replayed_and_expired_sequence_and_stays_open(bridge_cfg):
    with bridge_cfg() as (ws, mock, _):
        for rid, ok in [("p:25001", True), ("p:1", False), ("p:25001", False), ("p:25002", True)]:
            reply = ask(ws, {"a": "show_status", "request_id": rid})
            assert reply["ok"] is ok and reply["request_id"] == rid
            if not ok:
                assert "уже использован" in reply["err"] and not reply["command_evidence"]


def test_flash_takeover_and_stale_stop_ping_disconnect(context):
    c = context
    _, calls = desk_link(c)

    async def run():
        a, b = client(c), client(c)

        async def flash(ws, verb, **kw):
            return await action(c, ws, "scene_flash_" + verb, id="pianist", **kw)

        for token in ("", " ", None, 1, {}, "x" * 101):
            assert not (await flash(a, "start", flash_token=token))["ok"]
        assert not calls
        assert (await flash(a, "start", flash_token="a", mode="temp"))["flash_token"] == "a"
        first = c.active_flashes["1.101"]
        assert (await flash(b, "start", flash_token="b", mode="flash"))["flash_token"] == "b"
        assert calls == ["Temp On Executor 1.101", "Temp Off Executor 1.101", "Flash On Executor 1.101"]
        assert (await flash(b, "start", flash_token="c", mode="flash"))["ok"]
        calls.clear()
        entry = c.active_flashes["1.101"]
        entry["expires"] = 1
        for ws, args in [(a, {"flash_token": "c"}), (a, {}), (b, {"flash_token": "b"}), (b, {})]:
            assert (await flash(ws, "ping", **args))["ignored"]
            assert (await flash(ws, "stop", **args))["ignored"]
        await c.flash_disconnect(a)
        await c.release_flash("1.101", expected_entry=first)
        assert not calls and entry["expires"] == 1
        assert (await flash(b, "ping", flash_token="c"))["ok"]
        assert entry["expires"] > time.monotonic()
        await c.flash_disconnect(b)
        assert (await flash(b, "stop", flash_token="c"))["ignored"]
        assert calls == ["Flash Off Executor 1.101"] and not c.active_flashes
        assert (await flash(a, "start"))["flash_token"]
        assert (await flash(b, "stop"))["ignored"]
        assert (await flash(a, "stop"))["ok"]
        assert calls[-1] == "Temp Off Executor 1.101"

    asyncio.run(run())


def test_retry_discards_sample_after_light_and_rereads_same_chunk(context, monkeypatch):
    c = context
    c.state["types_context"] = (c.state["plan_epoch"], c.link._gen)
    c.cfg["fixtures"].append({"id": 13, "type": "Par", "address": "2.001", "footprint": 4})
    samples, reads = [], []

    async def send(line, **kw):
        if "local a,n,v=" in line:
            samples.append((int(re.search(r"local a,n,v=(\d+)", line)[1]), re.search(r"'T([0-9a-f]+) '", line)[1]))
        if line == "ListVar":
            start, nonce = samples[-1]
            reads.append(start)
            values = "255,0,0,0" if len(samples) == 1 else "51,255,0,0"
            return True, "" if len(reads) == 1 else f'$PANELDMX{start} = "T{nonce} {start} {values}"'
        return True, ""

    async def sleep(delay):
        if delay == .25:
            c.state["last_light_at"] = time.monotonic()

    async def run():
        c.link.send = send
        monkeypatch.setattr(bridge.asyncio, "sleep", sleep)
        assert await c.read_dmx() == .05
        assert not c.state["live"] and not c.dmx_cycle["seen"] and reads == [120]
        await c.read_dmx()
        assert reads == [120, 120] and samples[0] != samples[1]
        assert c.state["live"][12]["dim"] == 20
        first = c.values_meta()["live_at"]
        await c.read_dmx()
        both = c.values_meta()["live_at"]
        assert first[12] == both[12] < both[13]
        assert abs(both[13] - time.time()) < 1

    asyncio.run(run())


def test_fixture_uses_oldest_seen_channel():
    fixtures = [{"id": 1, "address": "1.001", "footprint": 3}, {"id": 2, "address": "1.004", "footprint": 1}]
    assert fixture_sample_times(fixtures, {1, 2}, {1: 5, 2: 2, 3: 6, 4: 8}, 100) == {1: 102, 2: 108}
    assert fixture_sample_times(fixtures, {1, 2}, {}, 100) == {}


def test_programmer_clear_publishes_no_local_layers_and_off_cannot_replay(bridge_cfg):
    def edit(cfg):
        cfg["scenes"] = [{"id": sid, "storage": "local", "exec": None, "label": sid, "kind": "layer",
                          "snapshot": {"1": {"dim": value}}} for sid, value in (("one", 25), ("two", 75))]

    with bridge_cfg(edit) as (ws, mock, _):
        for sid in ("one", "two"):
            assert ask(ws, {"a": "scene_go", "id": sid})["ok"]
        ws.send_json({"a": "programmer_clear"})
        msg = until(ws, lambda m: "panel_running" in m or "ok" in m)
        assert msg.get("panel_running") == {}
        assert until(ws, lambda m: "ok" in m)["ok"]
        mock.received.clear()
        assert ask(ws, {"a": "scene_off", "id": "one"})["ok"]
        assert not any(line.startswith(("ClearAll", "Fixture ", "At ")) for line in mock.received)


def test_executor_reprobed_after_five_seconds(context):
    c = context
    desk, calls = desk_link(c)
    ws = client(c)

    async def run():
        msg = scene_frame(c.config_msg()["config"], {"a": "scene_go", "id": "pianist"})
        for _ in range(2):
            assert (await c.handle(ws, json.dumps(msg)))["ok"]
        assert calls.count("List Executor 1.101") == 1
        desk.cue_triggers["1.101"] = "Follow"
        for key in c.confirmed_scene_execs:
            c.confirmed_scene_execs[key] -= 5.01
        calls.clear()
        assert not (await c.handle(ws, json.dumps(msg)))["ok"]
        assert "List Executor 1.101" in calls
        assert not any(line.startswith(("Goto", "Go Executor", "Off Executor")) for line in calls)

    asyncio.run(run())


def test_legacy_blackout_queued_on_second_socket_cannot_restore(context):
    c = context
    desk, calls = desk_link(c)

    class Socket:
        headers = {}
        client = None

        def __init__(self):
            self.inbox = asyncio.Queue()
            self.replies = asyncio.Queue()
            self.waiting = asyncio.Event()
            self.resume = asyncio.Event()
            self.received = asyncio.Event()

        async def accept(self):
            pass

        async def receive_text(self):
            self.received.set()
            name = await self.inbox.get()
            if name is None:
                raise bridge.WebSocketDisconnect()
            return json.dumps({"a": name})

        async def send_json(self, msg):
            if msg.get("a") == "show_status":
                self.waiting.set()
                await self.resume.wait()
            elif msg.get("a") == "blackout":
                self.replies.put_nowait(msg)

    async def run():
        a, b = Socket(), Socket()
        tasks = [asyncio.create_task(c.serve_ws(ws, False)) for ws in (a, b)]
        async with asyncio.timeout(2):
            b.inbox.put_nowait("show_status")
            await b.waiting.wait()
            async with c.action_lock:
                a.inbox.put_nowait("blackout")
                while not c.state.get("blackout_in_flight"):
                    await asyncio.sleep(0)
                b.received.clear()
                b.inbox.put_nowait("blackout")
                await b.received.wait()  # queued, worker still busy
            assert (await a.replies.get())["ok"]
            b.resume.set()
            assert (await b.replies.get())["code"] == "action_blocked"
            assert desk.grand_master == 0 and c.blackout.state["phase"] == "active"
            assert [v for v in calls if v.startswith("SpecialMaster ")] == ["SpecialMaster 2.1 At 0"]
            for ws in (a, b):
                ws.inbox.put_nowait(None)
            await asyncio.gather(*tasks)

    asyncio.run(run())


def test_flash_rejects_unbound_and_replaced_scenes(context):
    c = context
    _, calls = desk_link(c)
    ws = client(c)
    c.cfg["scenes"].extend([{"id": "local", "storage": "local", "exec": "1.101"}, {"id": "unbound"}])

    async def run():
        for sid in ("local", "unbound"):
            for verb in ("start", "ping", "stop"):
                reply = await action(c, ws, "scene_flash_" + verb, id=sid)
                assert not reply["ok"] and "не поддерживает Flash" in reply["err"]
        sc = next(row for row in c.cfg["scenes"] if row["id"] == "pianist")
        original = dict(id=sc["id"], scene_identity=sc["identity"], config_revision=c.revision_token())
        sc.update(identity="replacement", exec="1.102")
        assert (await action(c, ws, "scene_flash_start", **original))["code"] == "scene_context_changed"
        original["config_revision"] = c.revision_token()
        assert (await action(c, ws, "scene_flash_start", **original))["code"] == "scene_target_changed"
        assert not calls and not c.active_flashes

    asyncio.run(run())


def configure_follow(cfg):
    cfg["fixtures"][0].update(id=12, moves=True)
    cfg["focus_markers"] = [
        {"id": str(i), "x": x, "y": y, "calibrations": {"12": {"pan": 10*x, "tilt": 20*y}}}
        for i, (x, y) in enumerate([(0, 0), (1, 0), (0, 1)])
    ]


def test_light_commands_invalidate_inflight_dmx(follow_context):
    c = follow_context
    _, calls = desk_link(c)
    c.cfg["presets"] = [{"id": "p", "pos": {"12": {"pan": 20, "tilt": 30}}}]
    c.cfg["ma2presets"] = {"colors": [{"n": 1}]}
    ws = client(c)
    s = c.sessions[ws]
    s.update(base={12: {"pan": 50, "tilt": 50}}, editing=True)

    async def run():
        for name, fields in [
            ("scene_fader", dict(id="pianist", v=74)), ("move", dict(dx=1, dy=2)),
            ("nudge", dict(attr="pan", dir=1)), ("preset_go", dict(id="p")),
            ("focus_follow", dict(x=.25, y=.25)), ("ma2_preset_go", dict(type="color", n=1)),
            ("highlight", dict(id=12)), ("highlight_off", {}), ("programmer_clear", {}),
        ]:
            c.dmx_wake.clear()
            calls.clear()
            sampled_at = time.monotonic()
            if name in ("ma2_preset_go", "highlight", "highlight_off", "programmer_clear"):
                reply = await action(c, ws, name, **fields)
                assert reply["ok"], reply
            else:
                err = await c.execute(name, {"a": name, **fields}, s, [12])
                assert not err, (name, err)
            assert calls and c.state["last_light_at"] > sampled_at and c.dmx_wake.is_set(), name

    asyncio.run(run())


@pytest.fixture
def follow_context(tmp_path, monkeypatch, request):
    from pathlib import Path
    from types import SimpleNamespace
    from test_bridge import CONFIG, FULL

    captured = []
    monkeypatch.setattr(bridge, "register_api", lambda app, c, local: captured.append(c))
    cfg = json.loads(Path(CONFIG).read_text())
    cfg["ma2"]["export_dir"] = str(tmp_path)
    cfg["fixtures"] = [{"id": 12, "type": "Head", "address": "1.120"}]
    configure_follow(cfg)
    bridge.create_app(cfg, mock=True, config_path=str(tmp_path / "config.json"),
                      settings={**FULL, "safety": {"mode": "full", "allow_highlight": True},
                                "poll_seconds": getattr(request, "param", 30)})
    c = captured[0]
    c.link.state = "logged_in"
    c.link._writer = SimpleNamespace(is_closing=lambda: False)
    c.state["show"] = {"name": "Mock show", "source": "ma2"}
    yield c
    bridge.log.removeHandler(c.diag_handler)


@pytest.mark.parametrize("follow_context", [30, 0], indirect=True)
def test_follow_deadline_independent_of_poll_interval(follow_context):
    c = follow_context
    desk, calls = desk_link(c)

    async def run():
        await c.confirm_write_show(c.link._gen)
        calls.clear()
        s = c.sessions[client(c)]
        task = asyncio.create_task(c.poll_running()) if c.poll_seconds else None
        try:
            await asyncio.sleep(.01)
            c.state["last_show_check_at"] = time.monotonic() - bridge.SHOW_RECONFIRM_DEADLINE_S + .15
            follow = {"a": "focus_follow", "x": .25, "y": .25}
            assert not await c.execute("focus_follow", follow, s, [12])
            assert "ListVar" not in calls
            calls.clear()
            desk.show_name = "Different show"
            if task:
                async with asyncio.timeout(.7):
                    while not c.show_block():
                        await asyncio.sleep(.005)
            else:
                c.state["last_show_check_at"] -= .2
                assert await c.execute("focus_follow", {**follow, "x": .4}, s, [12])
            assert calls == ["ListVar"] and c.state["show"]["name"] == desk.show_name
        finally:
            if task:
                task.cancel()
                await asyncio.gather(task, return_exceptions=True)

    asyncio.run(run())


def test_live_age_uses_oldest_monotonic_channel(context):
    c = context
    c.state["live"] = {12: {"dim": 10}}
    now = time.monotonic()
    c.dmx_cycle["seen"].update({120: now - 7, 121: now - 2})
    assert c.values_meta()["live_age"][12] == pytest.approx(7, abs=.05)
