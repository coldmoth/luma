"""A self-contained Art-Net show for trying the local lighting controls."""


def build_demo_plan(name: str = "Демо-зал") -> dict:
    fixtures = []
    address = 1
    for fid in range(1, 11):
        roles = (["dimmer", "red", "green", "blue", "white"] if fid <= 4 else
                 ["dimmer", "red", "green", "blue", "pan", "tilt"] if fid <= 8 else ["dimmer"])
        fixtures.append({"id": fid, "label": f"{'PAR' if fid <= 4 else 'Head' if fid <= 8 else 'Blinder'} {fid}",
                         "universe": 1, "address": address, "channel_count": len(roles),
                         "channels": [{"offset": i, "role": role} for i, role in enumerate(roles, 1)],
                         "x": round(0.14 + ((fid - 1) % 5) * 0.18, 3), "y": 0.28 if fid <= 5 else 0.72})
        address += len(roles)
    groups = [{"id": key, "label": name, "fixtures": ids} for key, name, ids in (
        ("front", "Фронт", [1, 2]), ("wash", "Заливка", [1, 2, 3, 4]),
        ("heads", "Головы", [5, 6, 7, 8]), ("blinders", "Блайндеры", [9, 10]))]
    def snapshot(color, dim):
        return {str(f["id"]): ([dim, *color, 0] if f["id"] <= 4 else [dim, *color, 128, 128])
                for f in fixtures if f["id"] <= 8}
    steps = [{"label": "Левая", "items": [{"ids": [1, 3, 5, 7], "dim": 100, "rgb": [100, 25, 0]}]},
             {"label": "Правая", "items": [{"ids": [2, 4, 6, 8], "dim": 100, "rgb": [0, 30, 100]}]}]
    scenes = [
        {"id": "warm", "label": "Тёплый зал", "kind": "scene", "fade_in_s": 1.5, "fade_out_s": 1.0, "dmx_channels": snapshot([255, 130, 45], 190)},
        {"id": "blue", "label": "Синий концерт", "kind": "scene", "fade_in_s": 0.8, "fade_out_s": 1.2, "dmx_channels": snapshot([20, 50, 255], 200)},
        {"id": "bright", "label": "Яркая сцена", "kind": "scene", "fade_in_s": 0.4, "fade_out_s": 0.8, "dmx_channels": snapshot([255, 255, 255], 255)},
        {"id": "chase", "label": "Чейзер", "kind": "chaser", "chaser": {"direction": "forward", "step_fade": 35, "steps": steps}, "effect": {"type": "step_chaser", "direction": "forward", "step_fade": 35, "steps": steps}},
        {"id": "wave", "label": "Цветовая волна", "kind": "layer", "effect": {"type": "color_wave", "fixture_ids": [5, 6, 7, 8], "colors": [[100, 0, 20], [0, 20, 100]]}},
        {"id": "blinder", "label": "Блайндер", "kind": "flash", "flash_mode": "flash", "effect": {"type": "blinder", "fixture_ids": [9, 10], "dim": 100, "release_s": 0.4}},
        {"id": "soft", "label": "Мягкий акцент", "kind": "flash", "flash_mode": "temp", "fade_in_s": 0.5, "fade_out_s": 0.8, "dmx_channels": snapshot([255, 120, 45], 255)},
    ]
    return {"show_name": name, "hall": {"w": 18, "h": 24, "d": 24}, "scene_fade": 1.0,
            "fixtures": fixtures, "groups": groups, "scenes": scenes}
