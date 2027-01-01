import json
from unittest.mock import Mock

import pytest
from fastapi.testclient import TestClient
from starlette.websockets import WebSocketDisconnect

from ma2panel.artnet_driver import (
    ArtNetTransport, DMXEngine, build_artdmx_packet, build_artpoll_packet,
    build_sacn_packet, parse_artpoll_reply,
)
from ma2panel.artnet_server import _Show, create_artnet_app, run_artnet_server
from ma2panel.commands import FULL, READINESS_ACTIONS, SIMPLE


@pytest.fixture
def plan():
    def fixture(fid, u, start, roles):
        return {"id": fid, "universe": u, "address": start, "channel_count": len(roles),
                "channels": [{"offset": i, "role": r} for i, r in enumerate(roles, 1)]}

    return {"show_name": "Test", "groups": [], "hall": {"w": 18, "d": 24},
            "fixtures": [fixture(1, 1, 3, ["dimmer", "red", "green", "blue", "shutter", "focus", "dimmer2"]),
                         fixture(2, 2, 509, ["red", "green", "blue", "white"])],
            "scenes": [
                {"id": "red", "identity": "a", "fade_s": 0,
                 "dmx_channels": {"1": [200, 255, 0, 0, 0, 77, 80], "2": [100, 0, 0, 80]}},
                {"id": "blue", "identity": "b", "fade_s": 0,
                 "dmx_channels": {"1": [50, 0, 0, 255, 2, 99, 130]}},
            ]}


def test_packets():
    dmx = bytes(range(256)) * 2
    assert build_artdmx_packet(0x1234, dmx, 255) == (
        b"Art-Net\0\x00\x50\x00\x0e\xff\x00\x34\x12\x02\x00" + dmx)
    cid = bytes(range(16))
    packet = build_sacn_packet(0x1235, dmx, 7, cid)
    assert len(packet) == 638
    assert packet[:16] == b"\0\x10\0\0ASC-E1.17\0\0\0"
    assert packet[18:38] == b"\0\0\0\x04" + cid
    for start in (16, 38, 115):
        assert int.from_bytes(packet[start:start+2], "big") == 0x7000 | (len(packet) - start)
    assert packet[40:108] == b"\0\0\0\x02LUMA" + bytes(60)
    assert packet[108:115] == bytes([100, 0, 0, 7, 0, 0x12, 0x35])
    assert packet[117:126] == bytes([2, 161, 0, 0, 0, 1, 2, 1, 0])
    assert packet[126:] == dmx
    assert build_artpoll_packet() == b"Art-Net\0\x00\x20\x00\x0e\x00\x10"
    reply = bytearray(239)
    reply[:16] = b"Art-Net\0\0\x21\x0a\0\0\x01\x36\x19"
    reply[26:30], reply[44:48], reply[173] = b"Node", b"Desk", 4
    addr = ("10.0.0.1", 6454)
    node = parse_artpoll_reply(bytes(reply), addr)
    assert node == dict(ip=addr[0], port=6454, short_name="Node", long_name="Desk", num_ports=4, bind_index=0)
    assert parse_artpoll_reply(bytes(reply[:207]), addr) == node
    assert parse_artpoll_reply(bytes(reply[:206]), addr) is None
    assert parse_artpoll_reply(packet, addr) is None
    with pytest.raises(ValueError):
        build_sacn_packet(0, dmx, 0, cid)
    with pytest.raises(ValueError):
        build_artdmx_packet(32768, dmx, 1)
    with pytest.raises(ValueError):
        build_artdmx_packet(0, dmx[:-1], 1)


def test_transport_dry_run_and_protocols(monkeypatch):
    factory = Mock()
    monkeypatch.setattr("ma2panel.artnet_driver.socket.socket", factory)
    t = ArtNetTransport("192.0.2.1", protocol="both", dry_run=True)
    assert t.send_frame({2: bytes(512)}) is True
    assert t.discover_nodes() == []
    t.close()
    factory.assert_not_called()
    t = ArtNetTransport("192.0.2.1", protocol="both")
    assert t.send_frame({2: bytes(512)}) is True
    art, sacn = factory.return_value.sendto.call_args_list
    assert art.args == (build_artdmx_packet(1, bytes(512), 1), ("192.0.2.1", 6454))
    assert sacn.args == (build_sacn_packet(2, bytes(512), 0, t.cid), ("192.0.2.1", 5568))
    t.close()
    factory.return_value.close.assert_called_once()


def test_htp_ltp_blackout_master(plan):
    plan["scenes"][1]["kind"] = "layer"
    e = DMXEngine(plan)
    assert e.render_universes() == {1: bytes(512), 2: bytes(512)}
    e.scene_go("red")
    e.scene_fader("red", 50)
    e.scene_go("blue")
    assert e.render_universes()[1][2:9] == bytes([100, 0, 0, 255, 2, 99, 130])
    e.set_manual([1], "dim", 80)
    e.set_manual([1], "rgb", [0, 100, 0])
    assert e.render_universes()[1][2:9] == bytes([204, 0, 255, 0, 2, 99, 130])
    e.scene_go("red")
    e.master = 50
    assert e.render_universes()[1][2:9] == bytes([100, 0, 0, 255, 2, 99, 65])
    assert e.render_universes()[2][-4:] == bytes([50, 0, 0, 40])
    e.blackout = True
    assert e.render_universes()[1][2:9] == bytes([0, 0, 0, 0, 2, 99, 0])
    assert not any(e.render_universes()[2])
    e.blackout = False
    assert e.render_universes()[1][2] == 100
    e.programmer_clear()
    assert e.render_universes()[1][2] == 100


def test_fades_and_flash(plan):
    e = DMXEngine(plan)
    e.scene_go("red", fade=2, now=10)
    e.tick(11)
    assert e.scene_faders["red"] == 50 and e.render_universes()[1][2] == 100
    e.scene_off("red", fade=2, now=11)
    assert e.render_universes(12)[1][2] == 50
    assert not any(e.render_universes(13)[1])
    assert not e.scene_running["red"]
    e.set_manual([1], "dim", 100, fade=2, now=14)
    e.set_manual([1], "rgb", [100, 0, 0], fade=2, now=14)
    assert e.render_universes(15)[1][2:6] == bytes([128, 128, 0, 0])
    assert e.render_universes(16)[1][2:6] == bytes([255, 255, 0, 0])
    e.programmer_clear()
    e.scene_go("red", now=17)
    e.scene_flash_start("blue", now=18)
    assert e.render_universes(20)[1][2:6] == bytes([200, 0, 0, 255])
    e.scene_flash_ping("blue", now=20)
    assert e.render_universes(22)[1][5] == 255
    assert e.render_universes(23)[1][5] == 0 and not e.flashing
    e.scene_flash_ping("blue", now=24)
    assert not e.flashing


def test_manual_fade_starts_from_scene_and_retarget_is_smooth(plan):
    e = DMXEngine(plan)
    e.set_manual([1], "rgb", [0, 100, 0], now=10)
    e.scene_go("red", now=11)
    e.set_manual([1], "rgb", [0, 0, 100], fade=4, now=12)
    assert e.render_universes(12)[1][3:6] == bytes([255, 0, 0])
    assert e.render_universes(14)[1][3:6] == bytes([128, 0, 128])
    e.set_manual([1], "rgb", [0, 100, 0], fade=4, now=14)
    assert e.render_universes(14)[1][3:6] == bytes([128, 0, 128])
    assert e.render_universes(16)[1][3:6] == bytes([64, 128, 64])


def test_manual_fade_zero_and_locked_fixture(plan):
    e = DMXEngine(plan)
    e.scene_go("red", now=10)
    e.set_manual([1], "rgb", [0, 0, 100], fade=0, now=11)
    assert e.render_universes(11)[1][3:6] == bytes([0, 0, 255])
    e.set_fixture_lock([1])
    with pytest.raises(ValueError, match="locked"):
        e.set_manual([1], "rgb", [0, 100, 0], fade=4, now=12)
    assert e.render_universes(12)[1][3:6] == bytes([0, 0, 255])


def test_manual_fade_preserves_hidden_color_without_dimmer(plan):
    e = DMXEngine(plan)
    e.set_manual([2], "rgb", [0, 100, 0], now=10)
    e.set_manual([2], "dim", 0, now=10)
    e.set_manual([2], "rgb", [0, 0, 100], fade=4, now=11)
    assert e.manual[2]["rgb"] == [0, 100, 0]
    e.tick(13)
    assert e.manual[2]["rgb"] == [0, 50, 50]


def test_manual_fade_uses_scene_color_while_muted(plan):
    e = DMXEngine(plan)
    e.set_manual([1], "rgb", [0, 100, 0], now=10)
    e.scene_go("red", now=11)
    e.set_fixture_mute([1], True)
    e.set_manual([1], "rgb", [0, 0, 100], fade=4, now=12)
    assert e.manual[1]["rgb"] == [100, 0, 0]


def test_capture_and_restore(plan, tmp_path):
    path = tmp_path / "sub" / "state.json"
    e = DMXEngine(plan, path)
    e.set_manual([1], "dim", 100)
    e.set_manual([1], "rgb", [100, 0, 0])
    e.master = 50
    scene = e.capture_scene("Look", "selected", [1])
    assert scene["dmx_channels"] == {"1": [255, 255, 0, 0, 0, 0, 0]}
    assert scene["snapshot"]["1"]["rgb"] == [255, 0, 0]
    assert json.loads(path.read_text())["scenes"][-1] == scene
    reloaded = DMXEngine(plan, path)
    assert not any(reloaded.render_universes()[1])
    reloaded.scene_go(scene["id"], 0)
    assert reloaded.render_universes()[1][2:9] == bytes(scene["dmx_channels"]["1"])
    with pytest.raises(ValueError):
        reloaded.capture_scene("Empty", "selected", [])
    with pytest.raises(ValueError):
        DMXEngine({**plan, "show_name": "Different"}, path)


def handshake(ws):
    frames = [ws.receive_json() for _ in range(6)]
    assert [next(iter(frame)) for frame in frames] == [
        "status", "config", "values_revision", "history", "running", "chaser_draft"]
    return frames


def send(ws, a, ok=True, **fields):
    ws.send_json({"a": a, "request_id": a, **fields})
    for _ in range(40):
        reply = ws.receive_json()
        if reply.get("request_id") == a:
            assert reply["ok"] is ok, reply
            if ok:
                assert reply == dict(a=a, request_id=a, ok=True, outcome="sent", command_evidence=["sent"])
            return reply
    pytest.fail("Missing ACK")


def test_luma_ws_and_http(plan, tmp_path):
    path = tmp_path / "state.json"
    ui = tmp_path / "static" / "luma"
    ui.mkdir(parents=True)
    (ui / "index.html").write_text("LUMA")
    (ui / "asset.js").write_text("code")
    app = create_artnet_app(plan, target_host="192.0.2.1", dry_run=True, state_path=path, static_dir=ui.parent)
    e = app.state.engine
    with TestClient(app) as c:
        assert c.get("/").text == c.get("/luma/").text == "LUMA"
        assert c.get("/luma/asset.js").text == "code"
        settings = c.get("/api/settings").json()
        assert settings["settings"]["ma2"]["host"] == "192.0.2.1" and settings["driver"] == "artnet"
        assert c.post("/api/artnet/discover").json()["nodes"] == []
        with c.websocket_connect("/ws") as ws:
            status, config, light, history, scenes, draft = handshake(ws)
            status = status["status"]
            assert status["driver"] == "artnet" and status["artnet"]["dry_run"]
            actions = status["readiness"]["actions"]
            for category, names in READINESS_ACTIONS.items():
                assert names <= actions[category].keys()
            allowed = {name for group in actions.values() for name, block in group.items() if block is None}
            assert allowed == {
                "select_fixtures", "select_group", "clear", "programmer_clear", "undo", "dim", "color", "zoom",
                "focus", "strobe", "pan", "tilt", "master", "bpm_set", "bpm_tap", "speed_master_set",
                "effect_phase_reset", "blackout", "blackout_clear", "scene_go",
                "white", "fixture_mute", "fixture_release", "fixture_lock", "scene_set_fade",
                "scene_off", "scene_fader", "scene_flash_start", "scene_flash_stop", "scene_flash_ping",
                "scene_create", "scene_local_update", "scene_rename", "scene_delete", "scene_fade_set", "scene_fade",
                "scene_reorder", "scene_kind_set", "scene_page_set", "desk_pages_save", "custom_colors_save",
                "group_master_set", "group_masters_reset", "chaser_create", "chaser_generate", "chaser_update",
                "effect_create", "effect_update", "effect_tune", "group_save", "group_delete", "layout_save",
                "fixture_pos", "fixture_update", "plan_save", "plan_editing", "edit_begin", "edit_end",
                "hall_save", "truss_save", "truss_delete", "focus_marker_save", "focus_marker_delete",
                "fixture_add", "fixture_delete",
            }
            for group in actions.values():
                for name, block in group.items():
                    if name not in allowed:
                        assert block == {"code": "unsupported", "message": "Не поддерживается в режиме Art-Net"}
            for name in ("halt", "resume", "aim", "jog", "nudge", "move", "page_go"):
                send(ws, name, ok=False)
            assert FULL | SIMPLE <= set().union(*actions.values())
            assert config["config"]["show"] == "Test"
            assert history == {"history": []} and draft == {"chaser_draft": None}
            assert light["live"] == light["shown"] and light["live"]["1"]["dim"] == 0
            assert set(light["values_meta"]) == {"live", "master"}
            for meta in [*light["values_meta"].values(), *scenes["running_meta"].values()]:
                assert meta["source"] == "artnet" and meta["freshness"] == "fresh" and meta["updated_at"] > 0
            send(ws, "select_fixtures", ids=[1])
            send(ws, "dim", v=80)
            send(ws, "color", r=100, g=0, b=0)
            send(ws, "dim", ok=False, v=101)
            assert c.get("/api/artnet/status").json()["universes"]["1"][2:6] == [204, 255, 0, 0]
            send(ws, "scene_create", label="Look", scope="selected")
            assert e.plan["scenes"][-1]["dmx_channels"]["1"][0] == 204
            send(ws, "programmer_clear")
            assert not e.manual
            send(ws, "scene_go", id="blue", fade=0)
            send(ws, "scene_fader", id="blue", v=50)
            assert e.render_universes()[1][2] == 25
            send(ws, "scene_flash_start", id="red", flash_token="a")
            assert e.render_universes()[1][2] == 200
            send(ws, "scene_flash_stop", id="red", flash_token="a")
            assert not e.flashing
            send(ws, "blackout", target="blackout", release=True)
            assert e.blackout and e.render_universes()[1][2] == 0
            send(ws, "blackout", release=True)
            assert not e.blackout and e.render_universes()[1][2] == 25
            send(ws, "blackout")
            send(ws, "blackout_clear")
            assert not e.blackout and e.blackout_epoch == 5


def test_edits_and_session_isolation(plan, tmp_path):
    path = tmp_path / "state.json"
    app = create_artnet_app(plan, dry_run=True, state_path=path)
    with TestClient(app) as c, c.websocket_connect("/ws") as a, c.websocket_connect("/ws") as b:
        handshake(a)
        handshake(b)
        send(a, "group_save", ids=[1], label="Group")
        gid = app.state.engine.plan["groups"][0]["id"]
        send(a, "select_group", id=gid)
        send(b, "dim", ok=False, v=90)
        send(a, "dim", v=90)
        send(a, "clear")
        send(a, "dim", ok=False, v=70)
        send(a, "group_delete", id=gid)
        send(a, "layout_save", pos=[{"id": 1, "x": .4, "y": .7, "rot": 90}])
        send(a, "plan_save", ok=False, pos=[{"id": 1, "x": .1, "y": .1}, {"id": 99, "x": 1, "y": 1}])
        send(a, "scene_reorder", ids=["blue", "red"])
        send(a, "scene_rename", id="blue", label="Blue")
        send(a, "scene_delete", id="red")
        send(a, "scene_fade_set", fade=.4)
    e = DMXEngine(plan, path)
    assert not e.plan["groups"] and e.fixtures[1]["x"] == .4 and e.fixtures[1]["rot"] == 90
    assert list(e.scenes) == ["blue"] and e.scenes["blue"]["label"] == "Blue"
    assert e.plan["scene_fade"] == .4


def test_cli_default_and_alias(monkeypatch, plan, tmp_path):
    path = tmp_path / "plan.json"
    path.write_text(json.dumps(plan))
    captured = {}

    class FakeServer:
        def __init__(self, config):
            captured["config"] = config
            self.started = False
            self.should_exit = False

        async def serve(self):
            captured["served"] = True

    monkeypatch.setattr("uvicorn.Server", FakeServer)
    with pytest.raises(SystemExit) as exc:
        run_artnet_server(["--plan", str(path), "--artnet-target", "192.0.2.1", "--dry-run"])
    assert exc.value.code == 0
    config = captured["config"]
    app = config.app
    assert config.host == "0.0.0.0" and config.port == 8080 and captured["served"]
    assert app.state.transport.target_host == "192.0.2.1" and app.state.transport.dry_run


@pytest.mark.parametrize("origin", [
    "https://foreign.example", "http://testserver:8080", "http://localhost", "null",
    "http://testserver:bad", "http://other@testserver", "http://testserver/path",
])
def test_ws_blocks_foreign_or_invalid_origin(plan, origin):
    app = create_artnet_app(plan, dry_run=True)
    with TestClient(app) as c, pytest.raises(WebSocketDisconnect) as error:
        with c.websocket_connect("/ws", headers={"origin": origin}):
            pytest.fail("Origin accepted")
    assert error.value.code == 1008


@pytest.mark.parametrize(("host", "origin"), [
    ("show.example:8080", "https://SHOW.example:8080"),
    ("localhost:8080", "http://127.0.0.1:5178"),
    ("127.0.0.1:8080", "http://localhost:8080"),
])
def test_ws_allows_same_origin_and_loopback_aliases(plan, host, origin):
    app = create_artnet_app(plan, dry_run=True)
    with TestClient(app) as c, c.websocket_connect("/ws", headers={"host": host, "origin": origin}) as ws:
        handshake(ws)


def test_blackout_cancels_flash_without_losing_underlying_level(plan):
    app = create_artnet_app(plan, dry_run=True)
    e = app.state.engine
    with TestClient(app) as c, c.websocket_connect("/ws") as ws:
        handshake(ws)
        send(ws, "scene_fader", id="blue", v=50)
        before = e.render_universes()
        send(ws, "scene_flash_start", id="red", flash_token="a")
        send(ws, "scene_flash_start", id="blue", flash_token="b")
        assert e.render_universes() != before
        epoch = e.blackout_epoch
        send(ws, "blackout")
        send(ws, "blackout")
        assert e.blackout_epoch == epoch + 1 and not e.flashing and not e._flash_order
        send(ws, "scene_flash_start", ok=False, id="red", flash_token="a")
        send(ws, "scene_flash_ping", ok=False, id="blue", flash_token="b")
        send(ws, "blackout", ok=False, release=True, blackout_epoch=epoch)
        assert e.blackout and not e.flashing
        send(ws, "blackout", release=True, blackout_epoch=epoch + 1)
        send(ws, "scene_flash_ping", id="red", flash_token="a")
        assert not e.flashing and e.render_universes() == before
        assert e.blackout_epoch == epoch + 2


def test_transport_reopens_after_socket_errors(monkeypatch):
    broken, working = Mock(), Mock()
    broken.sendto.side_effect = [530, OSError("sACN unavailable")]
    factory = Mock(side_effect=[OSError("no socket"), broken, working])
    monkeypatch.setattr("ma2panel.artnet_driver.socket.socket", factory)
    transport = ArtNetTransport("192.0.2.1", protocol="both")
    frames = {1: bytes(512)}
    assert transport.send_frame(frames) is False
    assert transport.send_frame(frames) is False
    broken.close.assert_called_once()
    assert transport.send_frame(frames) is True
    assert working.sendto.call_count == 2
    assert working.sendto.call_args_list[0].args[0][12] == 2
    transport.close()


def test_retry_next_tick_even_when_frame_matches_last_success(plan):
    transport = ArtNetTransport("192.0.2.1", dry_run=True)
    transport.send_frame = Mock(side_effect=[True, False, False, True])
    show = _Show(DMXEngine(plan), transport)
    frames = show.engine.render_universes()
    assert show.flush(frames, 10)
    show.engine.set_blackout(True)
    dark = show.engine.render_universes()
    assert not show.flush(dark, 10.01, force=True)
    assert not show.flush(dark, 10.04)
    assert show._last_sent_frames is frames and show._last_send_at == 10
    assert show.flush(dark, 10.07)
    assert show._last_sent_frames is dark and show._last_send_at == 10.07
    assert show.flush(dark, 10.10)
    assert transport.send_frame.call_count == 4


def test_udp_blackout_failure_ack_stale_and_recovery(plan):
    app = create_artnet_app(plan, dry_run=True)
    transport = app.state.transport
    transport.send_frame = Mock(return_value=True)
    with TestClient(app) as c, c.websocket_connect("/ws") as ws:
        handshake(ws)
        send(ws, "scene_go", id="red")
        assert transport.send_frame.call_args.args[0][1][2] == 200
        transport.send_frame.return_value = False
        reply = send(ws, "blackout", ok=False)
        assert reply["outcome"] == "failed" and reply["command_evidence"] == ["failed"]
        assert app.state.engine.blackout and transport.send_frame.call_args.args[0][1][2] == 0
        with c.websocket_connect("/ws") as observer:
            status, _, values, _, scenes, _ = handshake(observer)
            assert status["status"]["artnet"]["error"]
            for entry in [*values["values_meta"].values(), *scenes["running_meta"].values()]:
                assert entry["freshness"] == "stale"
            transport.send_frame.return_value = True
            recovered = set()
            for _ in range(12):
                frame = observer.receive_json()
                for key in ("values_meta", "running_meta"):
                    if key in frame and all(m["freshness"] == "fresh" for m in frame[key].values()):
                        recovered.add(key)
                if len(recovered) == 2:
                    break
            assert recovered == {"values_meta", "running_meta"}
            assert c.get("/api/artnet/status").json()["error"] is None
            assert transport.send_frame.call_args.args[0][1][2] == 0


def test_flash_scene_kind_create_change_and_reload(plan, tmp_path):
    path = tmp_path / "state.json"
    app = create_artnet_app(plan, dry_run=True, state_path=path)
    with TestClient(app) as c, c.websocket_connect("/ws") as ws:
        handshake(ws)
        send(ws, "scene_create", label="Moment", kind="flash")
        scene = app.state.engine.plan["scenes"][-1]
        assert scene["kind"] == "flash"
        send(ws, "scene_create", ok=False, label="Invalid", kind="unknown")
        for kind in ("layer", "scene", "flash"):
            send(ws, "scene_kind_set", id="red", kind=kind)
            assert app.state.engine.scenes["red"]["kind"] == kind
        send(ws, "scene_kind_set", ok=False, id="red", kind="unknown")
        send(ws, "scene_kind_set", ok=False, id="red")
        # Color and flash_mode updates work without passing kind
        send(ws, "scene_kind_set", id="red", color="#4AD97B")
        assert app.state.engine.scenes["red"]["color"] == "#4ad97b"
        send(ws, "scene_kind_set", id="red", flash_mode="flash")
        assert app.state.engine.scenes["red"]["flash_mode"] == "flash"
        send(ws, "scene_kind_set", ok=False, id="red", color="green")
        send(ws, "scene_kind_set", ok=False, id="red", flash_mode="bogus")
        # Atomic validation: invalid field in compound request does not mutate valid fields
        send(ws, "scene_kind_set", ok=False, id="red", kind="scene", color="green")
        send(ws, "scene_kind_set", ok=False, id="red", kind="layer", flash_mode="bogus")
        assert app.state.engine.scenes["red"]["kind"] == "flash"
        assert app.state.engine.scenes["red"]["color"] == "#4ad97b"
        assert app.state.engine.scenes["red"]["flash_mode"] == "flash"
        # Rollback on persist failure
        orig_save = app.state.engine.save
        def fail_save():
            raise OSError("disk full")
        app.state.engine.save = fail_save
        try:
            send(ws, "scene_kind_set", ok=False, id="red", kind="layer", color="#112233", flash_mode="temp")
        finally:
            app.state.engine.save = orig_save
        assert app.state.engine.scenes["red"]["kind"] == "flash"
        assert app.state.engine.scenes["red"]["color"] == "#4ad97b"
        assert app.state.engine.scenes["red"]["flash_mode"] == "flash"
        send(ws, "scene_kind_set", id="red", color="")
        assert "color" not in app.state.engine.scenes["red"]
        send(ws, "scene_kind_set", id="red", kind="flash", color="#6e91ff", flash_mode="temp")
        assert app.state.engine.scenes["red"]["color"] == "#6e91ff"
        assert app.state.engine.scenes["red"]["flash_mode"] == "temp"
    e = DMXEngine(plan, path)
    assert e.scenes[scene["id"]]["kind"] == e.scenes["red"]["kind"] == "flash"
    assert e.scenes["red"]["color"] == "#6e91ff"
    assert e.scenes["red"]["flash_mode"] == "temp"
    assert len(e.scenes) == 3


@pytest.mark.parametrize(("scene_fade", "fields", "expected"), [
    (0, {}, 0), (12, {"fade": None}, 12), (12, {"fade": 0}, 0), (None, {}, 6),
])
def test_ws_scene_go_fade_precedence(plan, scene_fade, fields, expected):
    plan["scene_fade"] = 6
    plan["scenes"][0]["fade_s"] = scene_fade
    app = create_artnet_app(plan, dry_run=True)
    e = app.state.engine
    with TestClient(app) as c, c.websocket_connect("/ws") as ws:
        handshake(ws)
        send(ws, "scene_go", id="red", **fields)
        if expected:
            assert e._ramps["red", "scene"][1] == expected
        else:
            assert e.scene_faders["red"] == 100
