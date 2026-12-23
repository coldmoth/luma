import asyncio
import math

import pytest

from ma2panel.artnet_driver import DMXEngine
from ma2panel.artnet_server import _Show, _dumps_safe
from test_artnet_driver import plan  # noqa: F401


def _chaser_plan(plan):
    plan["scenes"] += [
        {"id": "ch", "identity": "c", "fade_s": 0, "dmx_channels": {},
         "effect": {"type": "step_chaser", "source_scene_ids": ["red", "blue"]}},
    ]
    return plan


def test_dumps_safe_sanitizes_non_finite():
    text = _dumps_safe({"a": float("nan"), "b": [math.inf, -math.inf, 1.5]})
    assert text == '{"a":0.0,"b":[0.0,0.0,1.5]}'


def test_programmer_clear_keeps_flash_ramps(plan):
    e = DMXEngine(plan)
    e._ramps[("x", "flash")] = (0, 1, 0, 100)
    e._ramps[("1", "dim")] = (0, 1, 0, 100)
    e.programmer_clear()
    assert ("x", "flash") in e._ramps and ("1", "dim") not in e._ramps


def test_repeated_scene_off_snaps(plan):
    plan["scenes"][0]["fade_out_s"] = 10
    sid = plan["scenes"][0]["id"]
    e = DMXEngine(plan)
    e.scene_go(sid, fade=0, now=0)
    e.scene_off(sid, now=1)
    assert e.scene_faders[sid] > 0
    e.scene_off(sid, now=2)
    assert e.scene_faders[sid] == 0 and not e.scene_running[sid]


def test_step_chaser_restart_resets_phase(plan):
    e = DMXEngine(_chaser_plan(plan))
    e.tick(0)
    e.tick(3)
    e.scene_go("ch", fade=0, now=3)
    assert e._effect_phase_bias["ch"] == pytest.approx(-e.beat_phase)


def test_delete_scene_used_by_chaser_rejected(plan):
    e = DMXEngine(_chaser_plan(plan))
    with pytest.raises(ValueError, match="used by a chaser"):
        e.delete_scene("red")
    assert "red" in e.scenes


def test_enqueue_keeps_acks_and_sheds_telemetry():
    show = _Show.__new__(_Show)
    show.clients = {}
    q = asyncio.Queue(maxsize=3)
    show.clients[q] = []
    show.enqueue(q, "ack", False)
    show.enqueue(q, "t1", True)
    show.enqueue(q, "t2", True)
    assert show.enqueue(q, "ack2", False) and q in show.clients
    texts = [q.get_nowait()[1] for _ in range(3)]
    assert texts == ["ack", "t2", "ack2"]


def test_enqueue_evicts_only_when_full_of_acks():
    show = _Show.__new__(_Show)
    show.clients = {}
    q = asyncio.Queue(maxsize=2)
    show.clients[q] = []
    show.enqueue(q, "a1", False)
    show.enqueue(q, "a2", False)
    assert show.enqueue(q, "t", True) is False and q in show.clients
    assert show.enqueue(q, "a3", False) is False and q not in show.clients
    assert q.get_nowait() is None
