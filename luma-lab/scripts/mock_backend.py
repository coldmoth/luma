"""Local lab harness. Imports the unmodified release backend; never connects to a desk."""
import json
import os
from pathlib import Path
import sys

ROOT = Path(__file__).resolve().parents[2]
RUNTIME = Path(os.environ.get('LUMA_RUNTIME_DIR', ROOT / 'luma-lab' / '.runtime')).expanduser().resolve()
sys.path[:0] = [str(ROOT), str(ROOT / 'scripts')]
from concert_demo import demo_data, seed_mock, network_guard
from ma2panel import bridge


def main():
    RUNTIME.mkdir(parents=True, exist_ok=True)
    config_path, settings_path = RUNTIME / 'config.json', RUNTIME / 'settings.json'
    ports = [int(os.environ.get('LUMA_BACKEND_PORT', '18781')), int(os.environ.get('LUMA_SIMPLE_PORT', '18782'))]
    if not config_path.exists():
        resources = ROOT / 'ma2panel' / 'resources'
        cfg = json.loads((resources / 'config.example.json').read_text())
        settings = json.loads((resources / 'settings.example.json').read_text())
        cfg, settings = demo_data(cfg, settings, RUNTIME, ports)
        # Isolated mock show, not the user's show or LUMA's hard-coded fixture array.
        samples = cfg['fixtures']
        picks = [*range(40, 48), *range(0, 6), *range(48, 52), *range(56, 58)]
        coords = [(.2,.12),(.4,.12),(.6,.12),(.8,.12),(.05,.35),(.05,.6),(.95,.35),(.95,.6),
                  (.12,.22),(.5,.22),(.88,.22),(.18,.86),(.5,.88),(.82,.86),
                  (.12,.73),(.34,.84),(.66,.84),(.88,.73),(.4,.98),(.6,.98)]
        fixtures = []
        for i, (sample, xy) in enumerate(zip(picks, coords), 1):
            f = dict(samples[sample]);kind = 'bar' if i<=8 else 'head' if i<=14 else 'par' if i<=18 else 'fresnel'
            f.update(id=i, label=f'{dict(bar="LED Bar",head="Moving Head",par="PAR",fresnel="Fresnel")[kind]} {i:02}',
                     name=f'LUMA mock {i}', x=xy[0], y=xy[1], icon=kind)
            fixtures.append(f)
        cfg.update(show='LUMA · Mock Hall',fixtures=fixtures,scenes=cfg['scenes'][:6],presets=[],ma2groups=[],
                   scene_fade=1.5,groups=[{'id':'bars','label':'LED-бары','fixtures':list(range(1,9))},
                   {'id':'heads','label':'Движущиеся головы','fixtures':list(range(9,15))},
                   {'id':'front','label':'Фронтальный свет','fixtures':list(range(15,21))}])
        settings['safety']['allow_show_load']=False
        settings['safety']['allow_show_save']=False
        config_path.write_text(json.dumps(cfg,ensure_ascii=False,indent=2))
        settings_path.write_text(json.dumps(settings,ensure_ascii=False,indent=2))
    # Even after editing settings, listeners and every outbound socket stay isolated.
    cfg_existing = json.loads(config_path.read_text())
    head_map = cfg_existing.get('dmx_map', {}).get('1 Demo Head')
    if isinstance(head_map, dict) and 'pos_channels' not in head_map:
        head_map['pos_channels'] = {
            'pan': {'coarse': 5, 'fine': 6, 'physfrom': -270.0, 'physto': 270.0},
            'tilt': {'coarse': 7, 'fine': 8, 'physfrom': -135.0, 'physto': 135.0},
            'zoom': {'coarse': 9},
            'focus': {'coarse': 10},
        }
        if 'pos' not in head_map.get('has', []):
            head_map['has'] = sorted(set(head_map.get('has', [])) | {'pos'})
        config_path.write_text(json.dumps(cfg_existing, ensure_ascii=False, indent=2))
    readback = os.environ.get('LUMA_MOCK_READBACK', '1') == '1'
    settings=json.loads(settings_path.read_text());settings.update(bind='127.0.0.1',port=ports[0],simple_port=ports[1])
    settings.setdefault('safety', {})['allow_speed'] = True
    settings['lab_group_masters'] = True
    settings['dmx_seconds'] = 1 if readback else 0
    cfg_live = json.loads(config_path.read_text())
    cfg_changed = False
    if readback:
        settings.setdefault('safety', {})['allow_layout_import'] = True
        for f in cfg_live.get('fixtures', []):
            if f.get('channels') and f.get('footprint', 0) < f['channels']:
                f['footprint'] = f['channels']
                cfg_changed = True
    scenes_live = cfg_live.setdefault('scenes', [])
    if not any(sc.get('kind') == 'chaser' for sc in scenes_live):
        scenes_live.append({
            'id': 'chaser-demo-1',
            'identity': 'c1a2b3c4d5e6f708192a3b4c5d6e7f01',
            'exec': '1.107',
            'label': 'Волна баров',
            'kind': 'chaser',
            'flash_mode': 'temp',
            'chaser': {
                'steps': [
                    {'scene_id': 'step1', 'exec': '1.101', 'label': 'Янтарь'},
                    {'scene_id': 'step2', 'exec': '1.102', 'label': 'Синий'},
                    {'scene_id': 'step3', 'exec': '1.103', 'label': 'Фиолет'},
                    {'scene_id': 'step4', 'exec': '1.104', 'label': 'Бирюза'},
                ],
                'direction': 'forward',
                'step_fade': 25,
                'speed_master': '3.1',
            },
        })
        cfg_changed = True
    if not any(sc.get('kind') == 'flash' for sc in scenes_live):
        scenes_live.append({
            'id': 'flash-demo-1',
            'identity': 'f1a2b3c4d5e6f708192a3b4c5d6e7f02',
            'exec': '1.108',
            'label': 'Блайндер',
            'kind': 'flash',
            'flash_mode': 'flash',
        })
        cfg_changed = True
    if cfg_changed:
        config_path.write_text(json.dumps(cfg_live, ensure_ascii=False, indent=2))
    settings_path.write_text(json.dumps(settings,ensure_ascii=False,indent=2))
    allowed=set();sys.addaudithook(network_guard(allowed))
    original_start=bridge.start_mock
    async def start(*args,**kwargs):
        mock=await original_start(*args,**kwargs);allowed.add(mock.port)
        cfg = json.loads(config_path.read_text())
        # A saved plan can omit the footprint until FixtureType discovery.
        for fixture in cfg["fixtures"]:
            fixture.setdefault("footprint", fixture.get("channels") or 0)
        seed_mock(mock, cfg, RUNTIME)
        if cfg.get('show') and cfg['show'] not in mock.shows:
            mock.shows.insert(0, cfg['show'])
        mock.configure_simulation(cfg)
        # Test-state initialization, never an action sent by the browser.
        palettes=[[[100,58,20],[100,80,42]],[[16,28,100],[56,46,100]],[[55,30,100],[100,20,58]],
                  [[100,86,64],[100,96,82]],[[100,8,24],[100,35,46]],[[5,50,62],[22,26,60]]]
        for index,scene in enumerate(cfg['scenes']):
            if scene.get('kind') == 'flash':
                for fid,values in mock.sim_scenes[scene['exec']].items():
                    values.update(rgb=[100,96,86],dim=100 if fid>=9 else 75,zoom=60,tilt=58)
            else:
                for fid,values in mock.sim_scenes[scene['exec']].items():
                    values.update(rgb=palettes[index%6][fid%2],dim=65 if fid<=14 else 38,zoom=35,tilt=60)
        mock.sim_active={ex:mock.sim_scenes[ex] for ex in mock.running if ex in mock.sim_scenes}
        mock.cues={s['exec']:{1:{}} for s in cfg['scenes']}
        wave_colors=[[100,45,10],[10,45,100],[78,18,100],[10,95,82]]
        for scene in cfg['scenes']:
            if scene.get('kind') == 'chaser':
                ex = scene['exec']
                mock.playback_options[ex] = {'Priority': 'Normal', 'SoftLTP': 'On', 'Chaser': 'On'}
                ch_steps = []
                for step_i, col in enumerate(wave_colors):
                    step_look = {}
                    for f in cfg['fixtures']:
                        fid = f['id']
                        in_wave = (fid <= 8 and (fid - 1) % 4 == step_i) or (9 <= fid <= 14 and (fid - 9) % 4 == step_i)
                        if in_wave:
                            step_look[fid] = {'dim': 100, 'rgb': list(col), 'pan': 40 + step_i * 7, 'tilt': 62, 'zoom': 40, 'focus': 0, 'strobe': 0}
                        elif fid <= 14:
                            step_look[fid] = {'dim': 14, 'rgb': list(col), 'pan': 50, 'tilt': 58, 'zoom': 35, 'focus': 0, 'strobe': 0}
                    ch_steps.append(step_look)
                ch_cfg = scene.get('chaser') or {}
                mock.chaser_execs[ex] = {
                    'steps': ch_steps,
                    'direction': ch_cfg.get('direction', 'forward'),
                    'step_fade': float(ch_cfg.get('step_fade', 25)),
                    'speed_master': ch_cfg.get('speed_master', '3.1'),
                    'started_at': mock.clock(),
                }
        if readback:
            type_list_path = RUNTIME / 'tests' / 'list_fixturetype_3.9.60.txt'
            orig_answer = mock._answer
            def answer_with_dmx(text):
                if text == 'List FixtureType' and type_list_path.exists():
                    return f"Executing : {text}\r\n" + type_list_path.read_text(encoding='utf-8').replace('\n', '\r\n') + "[Channel]>"
                if 'PANELDMX' in text:
                    live_cfg = json.loads(config_path.read_text())
                    mock.sim_fixtures = live_cfg.get('fixtures', [])
                    mock.sim_dmx_map = live_cfg.get('dmx_map', {})
                    mock.sim_config_attrs = live_cfg.get('attrs', {})
                    mock.dmx = mock._simulation_dmx()
                return orig_answer(text)
            mock._answer = answer_with_dmx
        return mock
    bridge.start_mock=start
    sys.argv=[str(ROOT/'bridge.py'),'--mock','--config',str(config_path),'--settings',str(settings_path)]
    bridge.main()

if __name__=='__main__':main()
