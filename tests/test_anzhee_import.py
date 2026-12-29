import io
import json
from pathlib import Path
import shlex
import tarfile
from unittest.mock import Mock

import pytest

from ma2panel.anzhee_import import parse_anzhee_show
from ma2panel.artnet_server import run_artnet_server
from scripts import probe_anzhee as probe


@pytest.fixture
def show(tmp_path):
    path = tmp_path / "demo.pro"
    digest = "a" * 32
    names = ["Dimmer", "RED", "Green", "Blue", "Amber", "Pan", "Colour_Mode", "Custom"]
    channels = [[str(i), i] for i in range(1, len(names) + 1)]
    library = {
        "base": {"factory": "Demo", "devname": "Spot"},
        "attribute": {str(i): {"control": [name]} for i, name in enumerate(names, 1)},
        "mode": [{"name": "single", "channel": channels[:1]},
                 {"name": "wide", "seqno": 7, "id": 9, "channel": channels}],
    }
    entries = {
        digest: library,
        "match.info": {digest: {"7": [[1, 0, "A"]], "9": [[2, 512, "B"]]}},
        "light.info": [[1, 100, 3], [2, 200, 3],
                       [90, 999, 44, 0, 0, 0, "", "All", 255, 0, 0, 0, "group", {"1": 2, "2": 1}]],
        "Playback.info": [{"page": 0}, [10, 4], [2, 2], [1, 3], [0, 1]],
        "cue.json": {"0": [[1, 0, "New Cue"], [4, 1, "New Chase"], [5, 2, "Custom"]]},
    }
    for cid, value in enumerate([132768, 132768, 0, 165535, 200000], 1):
        entries[f"cue/{cid}"] = {"cue": {
            "light": [[1, 0, 0, cid != 3, value, 65535, -4, 0, 65535],
                      [2, 0, 0, False, 100000 if cid == 5 else 0, 32768]],
            "proptime": {"abc": {"time": [[0, 15000, 0, 1000]]}},
        }}
    with tarfile.open(path, "w", format=tarfile.GNU_FORMAT) as archive:
        for name, entry in entries.items():
            body = json.dumps(entry).encode()
            info = tarfile.TarInfo("./" + name)
            info.size = len(body)
            archive.addfile(info, io.BytesIO(body))
    return path


def test_import(show):
    plan = parse_anzhee_show(show)
    assert plan["show_name"] == "demo"
    a, b = plan["fixtures"]
    assert [(f["universe"], f["address"], f["x"], f["y"]) for f in (a, b)] == [
        (1, 1, 0.1, 0.5), (2, 1, 0.9, 0.5)]
    assert a["mode"] == b["mode"] == "wide"
    assert a["moves"] and a["params"] == ["Dimmer", "ColorRGB1", "Pan"]
    assert [c["role"] for c in a["channels"]][-2:] == ["color", "other"]
    assert plan["dmx_map"]["Demo Spot"]["r"] == 2
    assert plan["groups"][0]["fixtures"] == [2, 1]
    assert [s["source_cue_id"] for s in plan["scenes"]] == [1, 5, 4]
    first, custom, last = plan["scenes"]
    assert first["dmx_channels"] == {"1": [128, 255, 0, 0, 255, 0, 0, 0]}
    assert first["snapshot"] == {"1": {"dim": 50, "rgb": [255, 0, 0]}}
    assert first["fade_s"] == 10 and first["label"].startswith("П1 Ф1")
    assert custom["label"] == "Custom" and custom["playback_slot"] is None
    assert custom["dmx_channels"]["2"][:2] == [0, 128]
    assert custom["dmx_channels"]["1"][0] == 255
    assert last["label"].startswith("П2 Ф1")
    assert parse_anzhee_show(show, max_scenes=2)["scenes"] == [first, custom]
    assert parse_anzhee_show(show, max_scenes=0)["scenes"] == plan["scenes"]


REAL = Path("/Users/nevereply/Desktop/soboreeeee.pro")


@pytest.mark.skipif(not REAL.is_file(), reason="Local Eventure show unavailable")
def test_real_show():
    plan = parse_anzhee_show(REAL)
    fixtures = {f["id"]: f for f in plan["fixtures"]}
    assert len(plan["fixtures"]) == 23 and len(plan["groups"]) == 4
    assert set(fixtures) == set(range(1, 26)) - {21, 24}
    assert fixtures[12]["channel_count"] == 1
    assert (fixtures[12]["universe"], fixtures[12]["address"]) == (1, 60)
    occupied = set()
    for f in fixtures.values():
        assert f["universe"] in (1, 2)
        for offset in range(f["channel_count"]):
            address = f["address"] + offset
            assert 1 <= address <= 512
            slot = f["universe"], address
            assert slot not in occupied
            occupied.add(slot)
    assert len(plan["scenes"]) == 16
    scene = next(s for s in plan["scenes"] if s["label"] == "SLUZHEBNYI")
    assert scene["source_cue_id"] == 624
    assert scene["dmx_channels"]["4"][1:6] == [255, 13, 0, 64, 255]


def test_poll():
    assert probe.art_poll()[:14] == b"Art-Net\0\x00\x20\x00\x0e\x00\x10"
    reply = bytearray(239)
    reply[:10] = b"Art-Net\0\x00\x21"
    reply[18:20] = bytes([4, 5])
    reply[26:30], reply[44:49] = b"Node", b"Model"
    reply[173:176] = bytes([2, 128, 64])
    reply[190], reply[187] = 3, 7
    node = probe.parse_poll_reply(reply)
    assert (node["net"], node["sub"], node["short_name"], node["long_name"]) == (4, 5, "Node", "Model")
    assert node["ports"] == [dict(output=True, input=False, sw_out=3, sw_in=0),
                             dict(output=False, input=True, sw_out=0, sw_in=7)]
    assert probe.parse_poll_reply(reply[:207]) == node
    assert probe.parse_poll_reply(reply[:206]) is None
    assert probe.parse_poll_reply(reply[:194]) is None
    assert probe.parse_poll_reply(bytes(239)) is None


@pytest.mark.parametrize("channel", [1, 60, 512])
def test_levels(channel):
    art = probe.art_dmx(0x1234, channel, 64, 7)
    assert art[:18] == b"Art-Net\0\x00P\x00\x0e\x07\x004\x12\x02\x00"
    assert len(art) == 530 and sum(art[18:]) == art[17 + channel] == 64
    packet = probe.sacn(0x1234, channel, 64, 7)
    assert len(packet) == 638 and packet[4:16] == b"ASC-E1.17\0\0\0"
    for start in (16, 38, 115):
        assert int.from_bytes(packet[start:start+2], "big") == 0x7000 | (len(packet) - start)
    assert packet[111:115] == bytes([7, 0, 0x12, 0x35])
    assert packet[123:126] == bytes([2, 1, 0])
    assert sum(packet[126:]) == packet[125 + channel] == 64


def test_interrupted_ramp(monkeypatch):
    packets = []

    class Socket:
        def sendto(self, data, target):
            packets.append((target[1], data[-512:]))
            if len(packets) == 3:
                raise KeyboardInterrupt

    monkeypatch.setattr(probe.time, "sleep", lambda _: None)
    with pytest.raises(KeyboardInterrupt):
        probe.ramp(Socket(), "192.0.2.1", 0, 60)
    assert packets[2][1][59] > 0
    assert packets[-2:] == [(6454, bytes(512)), (5568, bytes(512))]


def test_default_probe_only_sends_poll(monkeypatch, capsys, show):
    sent = []

    class Socket:
        def __enter__(self):
            return self

        def __exit__(self, *args):
            pass

        def bind(self, addr):
            assert addr == ("", 6454)

        def setsockopt(self, *args):
            pass

        def settimeout(self, seconds):
            assert 0 < seconds <= 2.5

        def sendto(self, data, addr):
            sent.append((data, addr))

        def recvfrom(self, size):
            raise probe.socket.timeout

    monkeypatch.setattr("sys.argv", ["probe_anzhee.py", "192.0.2.1"])
    monkeypatch.setattr(probe, "scan", lambda ip: [])
    with monkeypatch.context() as probe_patch:
        probe_patch.setattr(probe.socket, "socket", lambda *args: Socket())
        home = show.parent / "Local User"
        path = home / "Desktop" / "soboreeeee.pro"
        path.parent.mkdir(parents=True)
        show.rename(path)
        monkeypatch.setattr(Path, "home", lambda: home)
        probe.main()
    assert sent == [(probe.art_poll(), ("192.0.2.1", 6454))]
    output = capsys.readouterr().out
    assert "Вариант D" in output and "unicast на 192.0.2.1" in output and "--broadcast" in output
    command = shlex.split(output.splitlines()[-1].split(": ", 1)[1])
    assert command == ["python3", "bridge.py", "--driver", "artnet", "--anzhee-show", str(path),
                       "--artnet-host", "192.0.2.1"]
    captured = {}

    async def fake_serve(self):
        captured["app"] = self.config.app

    monkeypatch.setattr("uvicorn.Server.serve", fake_serve)
    with pytest.raises(SystemExit) as exc:
        run_artnet_server(command[4:])
    assert exc.value.code == 0
    app = captured["app"]
    assert app.state.engine.show_name == "soboreeeee" and app.state.transport.target_host == "192.0.2.1"


def test_probe_rejects_abbreviated_test_light_before_network(monkeypatch):
    monkeypatch.setattr("sys.argv", ["probe_anzhee.py", "192.0.2.1", "--t"])
    monkeypatch.setattr(probe, "scan", lambda ip: pytest.fail("unexpected network activity"))
    with pytest.raises(SystemExit) as exc:
        probe.main()
    assert exc.value.code == 2


@pytest.mark.parametrize("answered", [True, False])
def test_probe_broadcast_only_as_opt_in_fallback(answered):
    sock = Mock()
    ip = "192.0.2.1"
    reply = (b"Art-Net\0\x00\x21" + bytes(197), (ip, 6454))
    sock.recvfrom.side_effect = ([reply, probe.socket.timeout()] if answered else
                                 [probe.socket.timeout(), reply, probe.socket.timeout()])
    assert probe.discover(sock, ip, broadcast=True)
    targets = [call.args[1] for call in sock.sendto.call_args_list]
    assert targets == [(ip, 6454)] + ([] if answered else [("255.255.255.255", 6454)])
