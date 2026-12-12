import pytest

from ma2panel.safety import DEFAULT_SAFETY, make_guard, validate_settings


def test_protect_desk_blocks_blind_edit_even_for_chaser_draft():
    safety = {**DEFAULT_SAFETY, 'mode': 'full', 'protect_desk': True}
    guard = make_guard(safety, chaser_draft_execs=('1.101',))
    assert 'protect_desk' in guard('BlindEdit On')
    assert 'protect_desk' in guard('BlindEdit Off')


def test_local_scene_plan_snapshot_validation():
    import pytest
    from ma2panel.commands import ActionError
    from ma2panel.show_plans import validate_auto_plan

    scene = {'id': 'local-1', 'exec': None, 'storage': 'local',
             'snapshot': {'1': {'dim': 50, 'rgb': [1, 2, 3]}}}
    plan = {'show': 'Concert', 'fixtures': [], 'groups': [], 'scenes': [scene],
            'presets': [], 'attrs': {}}
    validate_auto_plan(plan, plan)
    scene['snapshot'] = {'1': {'unexpected': 1}}
    with pytest.raises(ActionError, match='scenes.snapshot'):
        validate_auto_plan(plan, plan)
from ma2panel.status_evidence import Evidence


def test_protect_desk_blocks_writes_even_in_full_mode():
    safety = {**DEFAULT_SAFETY, 'mode': 'full', 'protect_desk': True,
              'allow_show_save': True, 'extra_allowed_regex': ['.*']}
    guard = make_guard(safety)
    for line in ['Store Executor 1.1', 'StoreLook Executor 1.1 Cue 1 /Source=Output',
                 'Delete Executor 1.1', 'Label Executor 1.1 "x"', 'Assign Fixture 1 At Dmx 1.1',
                 'Copy Executor 1.1 At 1.2', 'Move Executor 1.1 At 1.2', 'SaveShow "x"',
                 'LoadShow "x"', 'NewShow "x"', 'Import "x"', 'RdmSetParameter x', 'SelectDrive 1']:
        assert 'protect_desk' in guard(line)
    assert guard('Fixture 1') is None
    assert guard('Go Executor 1.1') is None


def test_protect_desk_requires_boolean():
    with pytest.raises(ValueError):
        validate_settings({'safety': {'protect_desk': 'true'}})


def test_evidence_ttl_override():
    now = [0.0]
    evidence = Evidence(clock=lambda: now[0], ttl=10)
    evidence.observe('x', 1)
    now[0] = 7
    assert evidence.snapshot(['x'])[0]['x'] == 1
    assert evidence.snapshot(['x'], ttl=6)[1]['x']['freshness'] == 'stale'
    now[0] = 10
    assert evidence.snapshot(['x'])[1]['x']['freshness'] == 'stale'


def test_save_as_guard_validates_name():
    guard = make_guard({**DEFAULT_SAFETY, 'mode': 'full', 'allow_show_save': True})
    assert guard('SaveShow "New"') is None
    assert guard('SaveShow "bad\x01name"') is not None
