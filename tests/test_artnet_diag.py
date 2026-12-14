import errno
from concurrent.futures import ThreadPoolExecutor
import json
import socket
import sys
import threading
import time
import uuid
from datetime import datetime
from types import SimpleNamespace
from unittest.mock import Mock

import pytest

from ma2panel import artnet_diag as diag
from ma2panel.artnet_driver import (
    DMXEngine, build_artdmx_packet, build_sacn_packet, parse_artpoll_reply,
)
from ma2panel.diagnostic_upload import UNKNOWN, UploadError
from scripts import probe_anzhee


def fixture(fid, address, model, roles):
    return {"id": fid, "type": model, "universe": 1, "address": address, "channel_count": len(roles),
            "channels": [{"offset": offset, "role": role} for offset, role in enumerate(roles, 1)]}


def test_dimmer2_stays_fine_for_manual_effects_and_explicit_scene():
    profile = fixture(1, 1, "Anzhee Profile_60_zoom_rgbw(6ch)",
                      ["color", "saturation", "dimmer", "dimmer2", "cct", "shutter"])
    engine = DMXEngine({"fixtures": [profile], "scenes": [
        {"id": "cue", "fade_s": 0, "dmx_channels": {"1": [0, 0, 43, 7, 0, 0]}},
        {"id": "other", "fade_s": 0, "dmx_channels": {"1": [0, 0, 65, 8, 0, 0]}},
    ]})
    engine.set_manual([1], "dim", 60)
    assert engine.render_universes()[1][2:4] == bytes([153, 0])
    engine.scene_go("cue")
    assert engine.render_universes()[1][2:4] == bytes([43, 7])
    engine.set_manual([1], "dim", 60)
    assert engine.render_universes()[1][2:4] == bytes([153, 7])
    engine.programmer_clear()
    assert engine.build_live_values()[0]["1"]["dim"] == pytest.approx(16.86)
    wave = engine.create_effect_scene("Wave", {"type": "dimmer_wave", "fixture_ids": [1],
                                              "min_dim": 80, "max_dim": 80})
    engine.scene_go(wave["id"], fade=0)
    assert engine.render_universes()[1][2:4] == bytes([204, 7])
    engine.scene_off("cue", fade=0)
    assert engine.render_universes()[1][2:4] == bytes([204, 0])
    engine.scene_off(wave["id"], fade=0)
    chaser = engine.create_effect_scene("Cue chaser", {"type": "step_chaser",
                                                      "source_scene_ids": ["cue", "other"]})
    engine.scene_go(chaser["id"], fade=0)
    assert engine.render_universes()[1][2:4] == bytes([43, 7])


def test_wwcw_manual_dimmer_and_color():
    euro = fixture(1, 1, "EURO DJ eurowwcw", ["white", "amber", "dimmer", "shutter", "color", "color", "other"])
    amber = fixture(2, 8, "Amber only", ["amber", "dimmer"])
    white = fixture(3, 10, "White only", ["white", "dimmer"])
    engine = DMXEngine({"fixtures": [euro, amber, white], "scenes": [
        {"id": "cue", "fade_s": 0, "dmx_channels": {"1": [0, 17, 0, 0, 0, 0, 0]}},
    ]})
    engine.set_manual([1, 2, 3], "dim", 50)
    assert engine.render_universes()[1][:3] == bytes([255, 0, 128])
    assert engine.render_universes()[1][7:11] == bytes([255, 128, 255, 128])
    engine.scene_go("cue")
    assert engine.render_universes()[1][:3] == bytes([0, 17, 0])
    engine.set_manual([1], "dim", 50)
    assert engine.render_universes()[1][:3] == bytes([0, 17, 128])
    engine.set_manual([1, 2, 3], "rgb", [100, 50, 20])
    warm = engine.render_universes()[1]
    assert 0 < warm[0] < warm[1] < 255
    assert warm[7] == warm[9] == 255
    engine.set_manual([1], "rgb", [20, 50, 100])
    cold = engine.render_universes()[1]
    assert 0 < cold[1] < cold[0] < 255
    engine.set_manual([1], "rgb", [0.01, 0.01, 0.01])
    assert engine.render_universes()[1][:2] == bytes([1, 0])
    engine.set_manual([1], "rgb", [0, 0, 0])
    assert engine.render_universes()[1][:2] == bytes(2)
    engine.set_manual([1], "dim", 70)
    assert engine.render_universes()[1][:3] == bytes([255, 0, 178])
    engine.set_blackout(True)
    assert not any(engine.render_universes()[1][:3])


LEVELS = b"\x00\x0f" + bytes(509) + b"\xff"
ARTNET = build_artdmx_packet(4, LEVELS, 1)
SACN = build_sacn_packet(6, LEVELS, 1, bytes(16))


def test_parse_artnet_dmx():
    assert diag.parse_artnet_dmx(ARTNET) == (5, LEVELS)
    assert diag.parse_artnet_dmx(ARTNET[:16] + b"\x00\x02" + LEVELS[:2]) == (5, LEVELS[:2].ljust(512, b"\0"))
    for data in (b"", ARTNET[1:], ARTNET[:9] + b"\x20" + ARTNET[10:], ARTNET[:-1],
                 ARTNET + b"\x00", ARTNET[:11] + b"\x0d" + ARTNET[12:],
                 ARTNET[:15] + b"\x80" + ARTNET[16:], ARTNET[:16] + b"\x00\x03" + LEVELS[:3],
                 ARTNET[:16] + b"\x02\x02" + LEVELS + b"\0\0"):
        assert diag.parse_artnet_dmx(data) is None


def test_parse_sacn_dmx():
    assert diag.parse_sacn_dmx(SACN) == (6, LEVELS)
    short = bytearray(SACN[:128])
    for start in (16, 38, 115):
        short[start:start + 2] = (0x7000 | (len(short) - start)).to_bytes(2, "big")
    short[123:125] = b"\x00\x03"
    assert diag.parse_sacn_dmx(short) == (6, LEVELS[:2].ljust(512, b"\0"))
    for index in (0, 16, 21, 38, 43, 115, 117, 118, 120, 122, 124, 125):
        bad = bytearray(SACN)
        bad[index] ^= 0xff
        assert diag.parse_sacn_dmx(bad) is None
    for universe in (0, 64000):
        assert diag.parse_sacn_dmx(SACN[:113] + universe.to_bytes(2, "big") + SACN[115:]) is None
    assert diag.parse_sacn_dmx(SACN[:-1]) is None


def test_artpoll_status_can_include_port_universes():
    reply = bytearray(207)
    reply[:10] = b"Art-Net\0\0\x21"
    reply[18:20] = bytes([1, 3])
    reply[173:176] = bytes([2, 128, 64])
    reply[190], reply[187] = 4, 7
    node = parse_artpoll_reply(reply, ("192.0.2.1", 6454), include_universes=True)
    assert node["out_universes"] == [308]
    assert node["in_universes"] == [311]


@pytest.mark.parametrize("owns_port", [True, False])
def test_sniff_uses_merger_cache_without_reading_its_socket(owns_port):
    with socket.socket(socket.AF_INET, socket.SOCK_DGRAM) as owner:
        owner.bind(("", 0))
        port = owner.getsockname()[1]
        now = time.monotonic()
        frames = {3: (LEVELS, now, "192.0.2.1"), 4: (LEVELS, now - 60, "192.0.2.2")}
        merger_socket = Mock()
        merger = SimpleNamespace(enabled=True, listen_port=port, _socket=merger_socket if owns_port else None,
                                 _frames=frames,
                                 timeout_s=3, universe_offset=2)
        captured = diag.sniff_dmx(0, artnet_port=port, sacn_port=0, merger=merger)
        assert captured["duration_s"] >= 0.2
        assert bool(captured["errors"]) is not owns_port
        assert captured["sources"] == [{"ip": "192.0.2.1", "protocol": "artnet",
                                        "universes": [5], "packets": 1}]
        assert captured["universes"]["5"]["nonzero"] == {"2": 15, "512": 255}
        assert len(merger._frames) == 2
        assert not merger_socket.mock_calls


@pytest.mark.parametrize("artnet_busy", [False, True])
def test_sniff_loopback_udp(monkeypatch, artnet_busy):
    selector_factory = diag.selectors.DefaultSelector
    ready = threading.Event()
    endpoints = {}

    class TrackingSelector(selector_factory):
        def register(self, sock, events, data=None):
            endpoints[data[0]] = sock.getsockname()[1]
            return super().register(sock, events, data)

        def select(self, timeout=None):
            ready.set()
            return super().select(timeout)

    monkeypatch.setattr(diag.selectors, "DefaultSelector", TrackingSelector)
    with socket.socket(socket.AF_INET, socket.SOCK_DGRAM) as owner:
        if artnet_busy:
            owner.bind(("", 0))
        artnet_port = owner.getsockname()[1]
        with ThreadPoolExecutor() as pool:
            result = pool.submit(diag.sniff_dmx, 0.35, artnet_port, 0)
            assert ready.wait(2)
            with socket.socket(socket.AF_INET, socket.SOCK_DGRAM) as sender:
                for protocol, port in endpoints.items():
                    sender.sendto(b"not DMX", ("127.0.0.1", port))
                    sender.sendto(ARTNET if protocol == "artnet" else SACN, ("127.0.0.1", port))
            captured = result.result(timeout=2)
    assert captured["packets"] == (1 if artnet_busy else 2)
    assert datetime.fromisoformat(captured["captured_at"]).utcoffset().total_seconds() == 0
    assert captured["universes"]["6"] == {"protocol": "sacn", "source": "127.0.0.1",
                                          "nonzero": {"2": 15, "512": 255}, "nonzero_count": 2}
    if artnet_busy:
        assert captured["errors"][0].startswith(f"artnet_error: [Errno {errno.EADDRINUSE}]")
    else:
        assert captured["universes"]["5"]["protocol"] == "artnet"
        assert not captured["errors"]


def test_sniff_external_deadline_limits_long_request():
    captured = diag.sniff_dmx(100, artnet_port=0, sacn_port=0, deadline_fn=lambda: time.monotonic() - 1)
    assert captured["duration_s"] < 1
    assert captured["packets"] == 0


@pytest.mark.parametrize(("panel_version", "expected"), [("3.6.0-beta.7", "3.6.0-beta.7"), ("bad\ud800", UNKNOWN)])
def test_schema_one_relay_report(panel_version, expected):
    relay = pytest.importorskip("scripts.relay.app", exc_type=ModuleNotFoundError)
    plan = {"show_name": "Шоу\ud800" + "Ж" * 5000, "fixtures": [1, 2], "groups": [1], "scenes": []}
    status = {"host": "192.168.1.1", "dry_run": True, "protocol": "both", "universe_offset": 1,
              "error": "none", "nodes": [{"ip": "192.168.1.2", "short_name": "Anzhee",
                                         "out_universes": [1, 2], "in_universes": [3]}],
              "merge_in": {"mode": "htp", "packets_received": 250, "sources": ["192.168.1.3"]},
              "universes": {str(u): [255] * 200 + [0] * 312 for u in range(1, 40)}}
    sniff = {"packets": 50, "sources": [{"ip": "192.168.1.4", "protocol": "sacn"}],
             "universes": {str(u): {"nonzero": {str(i): i for i in range(1, 201)}, "nonzero_count": 200}
                           for u in range(1, 40)}}
    report = diag.build_artnet_relay_report(status, plan, sniff, "Заметка " + "🔥" * 5000, panel_version)
    assert relay._valid_report(report) is True
    assert len(json.dumps({"report": report}, ensure_ascii=False).encode("utf-8")) <= 65536
    assert report["counts"] == {"fixtures": 2, "groups": 1, "scenes": 0}
    assert (report["mock"], report["mode"], report["panel_version"]) == (True, "test", expected)
    description = report["description"]
    assert description.startswith("[ARTNET]")
    assert len(description) <= 1000
    for field in ("proto=both", "host=192.168.1.1", "dry_run=True", "universe_offset=1", "error=none",
                  "192.168.1.2 Anzhee out=1,2 in=3", "mode=htp rx=250 sources=192.168.1.3",
                  "sniff: packets=50 sources=192.168.1.4/sacn", "200=200", "200nz 1=255", "note: Заметка"):
        assert field in description


def test_diag_summary_redacts_secrets_paths_and_public_ips_while_keeping_zeroes():
    report = diag.build_artnet_relay_report(
        {"host": "8.8.8.8", "protocol": "artnet", "dry_run": False, "universe_offset": 0,
         "error": "failed /Users/alice/secret.pro token=abc123456",
         "merge_in": {"mode": "htp", "packets_received": 0, "sources": ["192.0.2.9"]}},
        {"show_name": "hall", "fixtures": [], "groups": [], "scenes": []},
        {"packets": 0, "sources": [], "universes": {}, "errors": []},
        note="Bearer supersecret999 ghp_abcdefghij",
    )
    desc = report["description"]
    assert "universe_offset=0" in desc
    assert "rx=0" in desc
    assert "packets=0" in desc
    assert "host=<public-ip>" in desc
    for forbidden in ("8.8.8.8", "192.0.2.9", "/Users/alice", "abc123456", "supersecret999", "ghp_abcdefghij"):
        assert forbidden not in desc


def test_uploader_keeps_receipt_and_validates_uuid(monkeypatch):
    report_id = str(uuid.uuid4())
    relay = Mock()
    monkeypatch.setattr(diag, "Relay", lambda: relay)
    relay.put.return_value = {"state": "sent", "report_id": report_id, "number": 123}
    uploader = diag.ArtNetDiagUploader()
    with pytest.raises(UploadError, match="invalid"):
        uploader.queue("invalid", {})
    assert uploader.status()["state"] == "idle"
    report = diag.build_artnet_relay_report({}, {})
    result = uploader.queue(report_id, report)
    relay.put.assert_called_once_with(report_id, report)
    assert result == uploader.status()
    assert (result["state"], result["report_id"], result["number"]) == ("sent", report_id, 123)
    relay.put.side_effect = UploadError("relay_limit")
    result = uploader.queue(str(uuid.uuid4()), report)
    assert result["state"] == "rejected" and result["error"] == "relay_limit"
    assert result["number"] is None


def test_uploader_rejects_concurrent_submission(monkeypatch):
    ready, finish = threading.Event(), threading.Event()

    def put(report_id, report):
        ready.set()
        assert finish.wait(2)
        return {"state": "pending", "report_id": report_id}

    monkeypatch.setattr(diag, "Relay", lambda: SimpleNamespace(put=put))
    uploader = diag.ArtNetDiagUploader()
    report_id = str(uuid.uuid4())
    thread = threading.Thread(target=uploader.queue, args=(report_id, {}))
    thread.start()
    try:
        assert ready.wait(2)
        assert uploader.status()["state"] == "queued"
        with pytest.raises(UploadError, match="busy"):
            uploader.queue(str(uuid.uuid4()), {})
    finally:
        finish.set()
        thread.join(timeout=2)
    assert not thread.is_alive()
    assert uploader.status()["state"] == "pending"


def test_probe_passive_without_ip_and_json(monkeypatch, tmp_path, capsys):
    capture = {"packets": 0, "sources": [], "universes": {}, "errors": []}
    monkeypatch.setattr(diag, "sniff_dmx", Mock(return_value=capture))
    monkeypatch.setattr(probe_anzhee, "scan", Mock(side_effect=AssertionError))
    monkeypatch.setattr(probe_anzhee, "discover", Mock(side_effect=AssertionError))
    output = tmp_path / "capture.json"
    monkeypatch.setattr(sys, "argv", ["probe_anzhee.py", "--sniff", "--out-json", str(output)])
    probe_anzhee.main()
    assert json.loads(output.read_text()) == capture
    assert "[ARTNET]" in capsys.readouterr().out
    diag.sniff_dmx.assert_called_once_with(5.0)


def test_probe_upload_uses_artpoll_and_relay(monkeypatch, capsys):
    monkeypatch.setattr(diag, "sniff_dmx", Mock(return_value={"packets": 0}))
    discover = Mock(return_value=[{"net": 0, "sub": 0, "short_name": "Anzhee",
                                   "ports": [{"output": True, "input": False, "sw_out": 1}]}])
    monkeypatch.setattr(probe_anzhee, "discover", discover)
    sock = Mock()
    monkeypatch.setattr(probe_anzhee.socket, "socket", Mock(return_value=sock))
    sock.__enter__ = Mock(return_value=sock)
    sock.__exit__ = Mock(return_value=False)
    relay = Mock()
    relay.put.side_effect = lambda rid, report: {"report_id": rid, "state": "sent", "number": 5}
    monkeypatch.setattr("ma2panel.diagnostic_relay.Relay", lambda: relay)
    monkeypatch.setattr(sys, "argv", ["probe_anzhee.py", "192.168.1.50", "--upload-diag"])
    probe_anzhee.main()
    report_id, report = relay.put.call_args.args
    assert str(uuid.UUID(report_id)) == report_id
    assert "192.168.1.50 Anzhee out=1" in report["description"]
    assert f"report_id={report_id}" in capsys.readouterr().out
    discover.assert_called_once_with(sock, "192.168.1.50", broadcast=False)
