import pytest
from ma2panel.artnet_driver import ArtNetTransport, DMXEngine
from ma2panel.artnet_server import _Show


def make_show():
    plan = {"scene_fade": 0, "fixtures": [{"id": 1, "universe": 1, "address": 1,
            "channels": [{"offset": 1, "role": "dimmer"}, {"offset": 2, "role": "red"},
                         {"offset": 3, "role": "green"}, {"offset": 4, "role": "blue"}]}],
            "scenes": [{"id": "a", "dmx_channels": {"1": [100, 255, 0, 0]}},
                       {"id": "b", "dmx_channels": {"1": [200, 0, 255, 0]}}]}
    return _Show(DMXEngine(plan), ArtNetTransport('127.0.0.1', dry_run=True))


def run(show, a, **kwargs):
    return show.command({'a': a, **kwargs}, [1], None)


def test_manual_coalescing_and_sequential_undo():
    show = make_show()
    run(show, 'dim', v=20)
    run(show, 'dim', v=80)
    assert len(show.history) == 1
    run(show, 'color', rgb=[100, 0, 0])
    with pytest.raises(ValueError):
        run(show, 'undo', n=1)
    run(show, 'undo', n=2)
    assert show.engine.manual[1]['dim'] == 80
    assert 'rgb' not in show.engine.manual[1]
    run(show, 'undo', n=1)
    assert not show.engine.manual
    assert all(e['done'] for e in show.history_frame()['history'])
    with pytest.raises(ValueError):
        run(show, 'undo', n=1)


def test_scene_blackout_and_clear_restore():
    show = make_show()
    run(show, 'scene_go', id='a', fade=0)
    run(show, 'scene_go', id='b', fade=0)
    run(show, 'undo', n=2)
    assert show.engine.scene_faders == {'a': 100, 'b': 0}
    run(show, 'blackout')
    assert show.engine.blackout
    run(show, 'undo', n=3)
    assert not show.engine.blackout
    run(show, 'dim', v=50)
    run(show, 'fixture_mute')
    run(show, 'programmer_clear')
    assert not show.engine.manual and not show.engine._muted
    run(show, 'undo', n=6)
    assert show.engine.manual[1]['dim'] == 50 and '1' in show.engine._muted


def test_invalid_command_has_no_history_and_undo_readiness():
    show = make_show()
    with pytest.raises((ValueError, KeyError)):
        run(show, 'dim', v='bad')
    assert not show.history
    assert show.status()['status']['readiness']['actions']['recovery']['undo'] is None
