from copy import deepcopy
from hashlib import md5
import io
import json
from pathlib import Path
import tarfile

from fastapi.testclient import TestClient
import pytest

from ma2panel import artnet_server
from ma2panel.anzhee_export import export_anzhee_show
from ma2panel.anzhee_import import parse_anzhee_show
from ma2panel.artnet_server import create_artnet_app
from ma2panel.artnet_shows import default_empty_plan, find_show_source, save_portable_show, save_show_source
from ma2panel.show_adapters import detect_adapter, get_adapter, list_adapters


def _digest(raw):
    return md5(raw, usedforsecurity=False).hexdigest()


def _body(*levels, fade=1250):
    return {"light": [[1, 0, 0, True, *(100000 + val * 257 for val in levels)]], "proptime": fade}


@pytest.fixture
def base(tmp_path):
    library_key = "a" * 32
    roles = ("Dimmer", "Red", "Green", "Blue", "White", "Focus", "Shutter", "Pan")
    library = {"base": {"devname": "Spot"},
               "attribute": {str(i): {"control": [role]} for i, role in enumerate(roles, 1)},
               "mode": [{"name": "Full", "channel": [[str(i), i] for i in range(1, len(roles) + 1)]}]}
    red = _body(255, 255, 0, 0, 0, 0, 0, 53)
    blue = _body(0, 0, 0, 255, 255, 255, 255, 28)
    entries = {
        f"lightlib/{library_key}": library,
        "match.info": {library_key: {"1": [[1, 0, "Spot"]]}},
        "hash.info": {library_key: "Spot"},
        "light.info": [[1, 40, 50]],
        "Playback.info": [{"page": 0, "ver": 1000}, [0, 10], [4, 20], [28, 99]],
        "cue.json": {"0": [[10, 0, "Red", "", 0], [20, 1, "Pulse", "graffiti/chase.png", 0],
                           [99, 2, "Old", "", 0]], "fontfamily": {}},
        "cue/10": {"cue": red, "cues": [], "name": "Red"},
        "cue/20": {"cue": blue, "cues": [{"light": [[88, 0, 0, True, 100000]]}, red, blue],
                   "name": "Pulse", "cycle": True, "speed": 0.75, "fade": 0.4,
                   "picture": "graffiti/chase.png"},
        "cue/99": {"cue": _body(128, 128, 128, 128, 128, 128, 128, 128), "name": "Old"},
    }
    encoded = {name: json.dumps(val).encode() for name, val in entries.items()}
    encoded["cue.info"] = json.dumps({name: _digest(raw) for name, raw in encoded.items()
                                       if name.startswith("cue/")}).encode()
    encoded["graffiti/chase.png"] = b"picture\x00"
    path = tmp_path / "source.pro"
    with tarfile.open(path, "w", format=tarfile.GNU_FORMAT) as archive:
        directory = tarfile.TarInfo("./graffiti")
        directory.type = tarfile.DIRTYPE
        archive.addfile(directory)
        for name, raw in encoded.items():
            info = tarfile.TarInfo("./" + name)
            info.size = len(raw)
            archive.addfile(info, io.BytesIO(raw))
    return path, encoded


def _read_export(raw):
    assert raw[257:265] == tarfile.GNU_MAGIC
    with tarfile.open(fileobj=io.BytesIO(raw), mode="r:") as archive:
        for member in archive.getmembers():
            assert member.name.startswith("./")
            assert (member.uid, member.gid, member.uname, member.gname) == (0, 0, "root", "root")
            assert member.mode == (0o755 if member.isdir() else 0o777 if member.issym() else 0o644)
        assert archive.getmember("./graffiti").isdir()
        return {member.name[2:]: archive.extractfile(member).read()
                for member in archive.getmembers() if member.isfile()}


def test_registry_and_detection(base):
    path, _ = base
    assert [adapter.id for adapter in list_adapters()] == ["luma", "anzhee"]
    luma = get_adapter("luma")
    anzhee = get_adapter("anzhee")
    for filename in ("name.luma.json", "name.JSON"):
        assert detect_adapter(filename) is luma
    for filename in ("name.pro", "name.TAR"):
        assert detect_adapter(filename) is anzhee
    assert detect_adapter("unknown", b"\xef\xbb\xbf  {}") is luma
    assert detect_adapter("unknown", path.read_bytes()) is anzhee
    with pytest.raises(ValueError, match="Unrecognized"):
        detect_adapter("unknown", b"garbage")
    with pytest.raises(ValueError, match="Unknown"):
        get_adapter("invalid")
    assert anzhee.check_export({}) == (False, "empty_patch")
    assert anzhee.check_export({}, source_path=path) == (True, None)


def test_import_chaser(base):
    path, _ = base
    plan = parse_anzhee_show(path)
    assert plan["source"] == {"adapter": "anzhee", "filename": "source.pro"}
    static, chaser, _ = plan["scenes"]
    assert static["dmx_channels"]["1"] == [255, 255, 0, 0, 0, 0, 0, 53]
    assert static["kind"] == "scene" and static["fade_s"] == 1.25
    assert (chaser["kind"], chaser["storage"], chaser["exec"], chaser["playback_slot"]) == ("chaser", "local", None, 4)
    assert chaser["effect"] == {
        "type": "step_chaser", "direction": "forward", "step_fade": 40, "speed_mult": 0.75,
        "steps": [
            {"label": "#2", "items": [{"ids": [1], "dim": 100, "rgb": [100, 0, 0],
                                       "w": 0, "focus": 0, "strobe": 0}]},
            {"label": "#3", "items": [{"ids": [1], "dim": 0, "rgb": [0, 0, 100],
                                       "w": 100, "focus": 100, "strobe": 100}]},
        ],
    }


def test_full_anzhee_round_trip(base):
    path, original = base
    original_tar = path.read_bytes()
    plan = parse_anzhee_show(path, max_scenes=2)
    native, chaser = plan["scenes"]
    native.update(label="Updated red", fade_s=2.5)
    native["dmx_channels"]["1"][0] = 100
    chaser["label"] = "Updated pulse"
    chaser["effect"].update(speed_mult=1.5, step_fade=0.25)

    new_static = {"id": "static", "label": "New static", "kind": "scene", "source_cue_id": 120,
                  "dmx_channels": {"1": [0, 0, 0, 255, 255, 255, 255, 28]}, "fade_s": 0}
    new_steps = deepcopy(chaser)
    new_steps.update(id="steps", label="New steps")
    new_steps.pop("source_cue_id")
    new_refs = {"id": "refs", "label": "Scene references", "kind": "chaser",
                "effect": {"type": "step_chaser", "source_scene_ids": ["static", native["id"]]}}
    rainbow = {"id": "rainbow", "label": "Rainbow", "kind": "chaser", "effect": {"type": "rainbow"}}
    plan["scenes"].extend([new_static, new_steps, new_refs, rainbow])

    raw, report = export_anzhee_show(plan, path)
    assert path.read_bytes() == original_tar
    members = _read_export(raw)
    for name in set(original) - {"cue/10", "cue/20", "cue.json", "cue.info", "Playback.info"}:
        assert members[name] == original[name]
    hashes = json.loads(members["cue.info"])
    assert hashes == {name: _digest(body) for name, body in members.items() if name.startswith("cue/")}
    assert json.loads(members["Playback.info"]) == json.loads(original["Playback.info"]) + [[10, 100], [11, 101], [12, 102]]
    assert json.loads(members["cue/10"])["cue"]["light"][0][4] == 125700
    assert json.loads(members["cue/20"])["fade"] == 0.0025
    assert json.loads(members["cue/102"])["cycle"] is True
    assert json.loads(members["cue.json"])["0"][0][2] == "Updated red"
    assert report["target_page"] == 2
    assert [(r["cue_id"], r["slot"], r["fader"]) for r in report["updated"]] == [(10, 0, 1), (20, 4, 5)]
    assert [(r["id"], r["cue_id"], r["page"]) for r in report["added"]] == [
        ("static", 100, 2), ("steps", 101, 2), ("refs", 102, 2)]
    assert report["skipped"] == [{"id": "rainbow", "label": "Rainbow",
                                  "reason": "unsupported procedural effect: rainbow"}]
    assert report["warnings"] == ["Rainbow: unsupported procedural effect: rainbow"]

    imported = get_adapter("anzhee").import_bytes(raw, "export.pro")
    scenes = {scene["label"]: scene for scene in imported["scenes"]}
    assert scenes["Updated red"]["dmx_channels"] == native["dmx_channels"]
    assert scenes["Updated red"]["fade_s"] == 2.5
    assert scenes["New static"]["dmx_channels"] == new_static["dmx_channels"]
    assert scenes["New static"]["fade_s"] == 0
    for label in ("Updated pulse", "New steps"):
        effect = scenes[label]["effect"]
        assert effect["speed_mult"] == 1.5 and effect["step_fade"] == 0.25
        assert [step["items"] for step in effect["steps"]] == [step["items"] for step in chaser["effect"]["steps"]]
    items = [step["items"][0] for step in scenes["Scene references"]["effect"]["steps"]]
    assert [item["dim"] for item in items] == [0, 39]
    assert "Rainbow" not in scenes


def test_new_items_skip_partially_occupied_pages(base):
    path, _ = base
    plan = parse_anzhee_show(path, max_scenes=1)
    static = plan["scenes"][0].copy()
    static.pop("source_cue_id")
    plan["scenes"] = [dict(static, id=str(i), label=f"Scene {i}") for i in range(12)]
    _, report = export_anzhee_show(plan, path)
    assert [entry["slot"] for entry in report["added"]] == [*range(10, 20), 30, 31]


def test_luma_import_preview(tmp_path):
    app = create_artnet_app(default_empty_plan("Start"), dry_run=True, shows_dir=tmp_path / "shows")
    plan = {
        "show_name": "Indoor & Outdoor",
        "fixtures": [{"id": 1, "x": 0, "y": 0}, {"id": 2, "x": 0.5}, {"id": 3}],
        "groups": [{"id": "all", "fixtures": [1, 2, 3]}],
        "scenes": [{}, {"kind": "scene"}, {"kind": "chaser"}, {"effect": {"type": "rainbow"}},
                   {"effects": [{"type": "rainbow"}]}],
    }
    with TestClient(app) as client:
        response = client.post("/api/artnet/shows/import/preview", params={"name": "upload.luma.json"}, json=plan)
        assert response.status_code == 200, response.text
        assert response.json() == {
            "ok": True, "format": "luma", "format_label": "LUMA (.luma.json)",
            "show_name": "Indoor _ Outdoor", "has_layout": True,
            "counts": {"patch": 3, "layout": 2, "groups": 1, "scenes": 2, "chasers": 3},
        }

        response = client.post("/api/artnet/shows/import/preview", params={"name": "Virtual.luma.json"},
                               json={"fixtures": [], "fixture_layout": [{"id": 1, "x": 0, "y": 0}]})
        assert response.status_code == 200, response.text
        assert response.json()["show_name"] == "Virtual"
        assert response.json()["counts"]["layout"] == 1
        assert response.json()["has_layout"] is True


def test_anzhee_import_preview_is_read_only(base, tmp_path, monkeypatch):
    path, _ = base
    plan = parse_anzhee_show(path)
    plan["fixtures"][0].update(x=0.25, y=0.75)
    plan["groups"] = [{"id": "spots", "label": "Spots", "fixtures": [1]}]
    raw, _ = export_anzhee_show(plan)
    library = tmp_path / "shows"
    state_path = tmp_path / "state.json"
    app = create_artnet_app(plan, dry_run=True, shows_dir=library, state_path=state_path)
    api = "/api/artnet/shows"
    engine, show = app.state.engine, app.state.show

    def reject_switch(*args, **kwargs):
        pytest.fail("Import preview switched the active show")

    monkeypatch.setattr(show, "switch_plan", reject_switch)
    with TestClient(app) as client:
        engine.save()
        active_plan = engine.plan
        active_show = client.get(api + "/export").json()
        persisted = state_path.read_bytes()
        library_paths = sorted(library.rglob("*"))
        version = show.version

        response = client.post(api + "/import/preview", params={"name": "Preview.pro"}, content=raw)
        assert response.status_code == 200, response.text
        assert response.json() == {
            "ok": True, "format": "anzhee", "format_label": "Anzhee Eventure (.pro)",
            "show_name": "Preview", "has_layout": True,
            "counts": {"patch": 1, "layout": 1, "groups": 1, "scenes": 2, "chasers": 1},
        }

        response = client.post(api + "/import/preview", params={"format": "anzhee", "max_scenes": 2},
                               content=path.read_bytes())
        assert response.status_code == 200, response.text
        assert response.json()["counts"] == {"patch": 1, "layout": 1, "groups": 0, "scenes": 1, "chasers": 1}
        assert engine.plan is active_plan and show.version == version
        assert client.get(api + "/export").json() == active_show
        assert state_path.read_bytes() == persisted
        assert sorted(library.rglob("*")) == library_paths


@pytest.mark.parametrize(("name", "raw"), [
    ("", b"unrecognized"),
    ("broken.pro", b"corrupt archive"),
    ("broken.luma.json", b'{"fixtures": ['),
    ("broken.luma.json", b'{"fixtures": [null]}'),
])
def test_import_preview_rejects_invalid_files(tmp_path, name, raw):
    app = create_artnet_app(default_empty_plan("Start"), dry_run=True, shows_dir=tmp_path / "shows")
    with TestClient(app) as client:
        response = client.post("/api/artnet/shows/import/preview", params={"name": name}, content=raw)
        assert response.status_code == 400
        assert response.json()["detail"]


def test_show_api(base, tmp_path):
    path, _ = base
    library = tmp_path / "shows"
    state_path = tmp_path / "state.json"
    app = create_artnet_app(default_empty_plan("Start"), dry_run=True, shows_dir=library, state_path=state_path)
    api = "/api/artnet/shows"
    with TestClient(app) as client:
        formats = client.get(api + "/formats").json()
        assert formats["show"] == "Start"
        assert [(f["id"], f["export_available"], f["export_reason"]) for f in formats["formats"]] == [
            ("luma", True, None), ("anzhee", False, "empty_patch")]
        assert client.get(api + "/export?format=anzhee").status_code == 409
        unavailable = client.get(api + "/export/preview?format=anzhee").json()
        assert unavailable == {"ok": False, "format": "anzhee", "filename": "Start.pro", "available": False,
                               "reason": "empty_patch", "report": None}
        assert client.post(api + "/import?max_scenes=no", content=path.read_bytes()).status_code == 400
        assert client.post(api + "/import?format=anzhee", content=b"broken").status_code == 400
        imported = client.post(api + "/import?name=Event.pro&max_scenes=2", content=path.read_bytes()).json()
        assert [imported[key] for key in ("ok", "format", "current", "scenes")] == [True, "anzhee", "Event", 2]
        source = library / "_sources/Event.anzhee.pro"
        assert source.read_bytes() == path.read_bytes()
        available = client.get(api + "/formats").json()["formats"][1]
        assert available["export_available"] and available["export_reason"] is None

        preview = client.post(api + "/export/preview?format=anzhee").json()
        assert preview["ok"] and preview["report"]["updated"][1]["kind"] == "chaser"
        assert client.get(api + "/export/preview?format=anzhee").json() == preview
        download = client.get(api + "/export?format=anzhee")
        assert download.headers["content-disposition"] == 'attachment; filename="Event.pro"'
        assert download.headers["content-type"] == "application/x-tar"
        assert "cue/20" in _read_export(download.content)
        luma = client.get(api + "/export?format=luma")
        assert luma.headers["content-disposition"] == 'attachment; filename="Event.luma.json"'
        assert luma.json()["source"]["source_file"] == source.name
        assert client.get(api + "/export/preview").json()["report"] == {}

        saved = client.post(api + "/save", json={"name": "Renamed"})
        assert saved.json()["ok"]
        renamed = library / "_sources/Renamed.anzhee.pro"
        assert renamed.read_bytes() == source.read_bytes()
        assert client.get(api + "/export").json()["source"]["source_file"] == renamed.name
        assert client.get(api + "/export?format=anzhee").status_code == 200
        assert json.loads(state_path.read_text())["artnet_plan"]["source"]["source_file"] == renamed.name
        assert client.delete(api + "/Event").json()["ok"] and not source.exists()

        legacy = client.post(api + "/import-anzhee?name=Legacy.pro&save=0", content=path.read_bytes())
        assert legacy.json()["ok"]
        assert not (library / "_sources/Legacy.anzhee.pro").exists()
        legacy_src = client.get(api + "/export").json()["source"]["source_file"]
        assert legacy_src.startswith(".active-") and (library / "_sources" / legacy_src).read_bytes() == path.read_bytes()
        assert client.get(api + "/export?format=anzhee").status_code == 200
        assert not (library / "Legacy.luma.json").exists()
        luma_import = client.post(api + "/import?format=luma&name=Fresh", content=luma.content)
        assert luma_import.json()["current"] == "Fresh"
        old_import = client.post(api + "/import-luma?name=Ignored&save=0", content=luma.content)
        assert old_import.json()["current"] == "Event"
        assert client.post(api + "/switch", json={"name": "Renamed"}).json()["ok"]
        assert client.get(api + "/export?format=anzhee").status_code == 200


@pytest.mark.parametrize(("host", "forwarded", "allowed"), [
    ("127.0.0.1", None, True),
    ("::1", None, True),
    ("localhost", " ::1 , 192.0.2.1", True),
    ("192.0.2.1", None, False),
    ("192.0.2.1", "127.0.0.1", False),
    ("127.0.0.1", "192.0.2.1, 127.0.0.1", False),
    ("127.0.0.1", "", False),
])
def test_shows_folder_api(tmp_path, monkeypatch, host, forwarded, allowed):
    library = tmp_path / "nested" / "shows"
    app = create_artnet_app(default_empty_plan("Start"), dry_run=True, shows_dir=library)
    opened = []

    def open_folder(path):
        assert path.is_dir()
        opened.append(path)

    monkeypatch.setattr(artnet_server, "_open_folder_in_os", open_folder)
    headers = {} if forwarded is None else {"x-forwarded-for": forwarded}
    api = "/api/artnet/shows"
    with TestClient(app, client=(host, 50000), headers=headers) as client:
        listing = client.get(api)
        assert listing.json() == {"current": "Start", "shows": [],
                                  "shows_dir": str(library.resolve()), "can_open_folder": allowed}
        assert not library.exists()
        response = client.post(api + "/open-folder")
        if allowed:
            assert response.status_code == 200
            assert response.json() == {"ok": True, "shows_dir": str(library.resolve())}
            assert opened == [library.resolve()]
        else:
            assert response.status_code == 403
            assert response.json()["detail"] == "Opening the shows folder is only available on this computer"
            assert not opened
            assert not library.exists()


def test_open_shows_folder_reports_os_error(tmp_path, monkeypatch):
    def unavailable(_path):
        raise OSError("Opener unavailable")

    monkeypatch.setattr(artnet_server, "_open_folder_in_os", unavailable)
    app = create_artnet_app(default_empty_plan("Start"), dry_run=True, shows_dir=tmp_path / "shows")
    with TestClient(app, client=("127.0.0.1", 50000)) as client:
        response = client.post("/api/artnet/shows/open-folder")
        assert response.status_code == 500
        assert response.json()["detail"] == "Opener unavailable"


def test_open_shows_folder_rejects_cross_origin_post(tmp_path):
    library = tmp_path / "shows"
    app = create_artnet_app(default_empty_plan("Start"), dry_run=True, shows_dir=library)
    with TestClient(app, client=("127.0.0.1", 50000)) as client:
        response = client.post("/api/artnet/shows/open-folder", headers={"origin": "https://example.test"})
        assert response.status_code == 403
        assert response.json()["detail"] == "Origin not allowed"
        assert not library.exists()


def test_delete_saved_show_preserves_active_show(tmp_path):
    library = tmp_path / "shows"
    plan = default_empty_plan("Start")
    active = save_portable_show(library, "Start", plan)
    inactive = save_portable_show(library, "Spare show", plan)
    app = create_artnet_app(plan, dry_run=True, shows_dir=library)
    api = "/api/artnet/shows"
    with TestClient(app) as client:
        assert client.delete(api + "/Start").status_code == 400
        removed = client.delete(api + "/Spare%20show")
        assert removed.status_code == 200
        assert removed.json()["ok"]
        assert [show["name"] for show in removed.json()["shows"]] == ["Start"]
        assert active.is_file() and not inactive.exists()
        assert client.get(api).json()["current"] == "Start"
        assert client.delete(api + "/Spare%20show").status_code == 404


def test_source_paths_are_confined(tmp_path):
    with pytest.raises(ValueError):
        save_show_source(tmp_path, "../escape", "anzhee", b"")
    with pytest.raises(ValueError):
        save_show_source(tmp_path, "Name", "../adapter", b"")
    source = save_show_source(tmp_path, "Name", "anzhee", b"archive")
    assert find_show_source(tmp_path, "Name") == source
    assert find_show_source(tmp_path, "Name", {"source": {"adapter": "anzhee",
                                                        "source_file": "../Name.anzhee.pro"}}) is None
    other = tmp_path / "outside"
    other.write_bytes(b"untouched")
    source.unlink()
    source.symlink_to(other)
    assert find_show_source(tmp_path, "Name") is None
    with pytest.raises(ValueError):
        save_show_source(tmp_path, "Name", "anzhee", b"invalid")
    assert other.read_bytes() == b"untouched"


REAL = Path("/Users/nevereply/.t3/userdata/attachments/"
            "30c86d64-36c4-472b-aa6f-aa625bcb0a82-a52f3f21-4ea2-4c01-8e2d-06e976a32e1e-pro.pro")


@pytest.mark.skipif(not REAL.is_file(), reason="Local Eventure attachment unavailable")
def test_real_anzhee_chaser():
    plan = parse_anzhee_show(REAL, max_scenes=1000)
    chase = next(s for s in plan["scenes"] if s["source_cue_id"] == 353)
    assert len(chase["effect"]["steps"]) == 13
    assert chase["effect"]["speed_mult"] == 0.7
    assert chase["effect"]["step_fade"] == 100
    plan["scenes"] = [chase]
    raw, report = export_anzhee_show(plan, REAL)
    assert report["updated"][0]["cue_id"] == 353 and not report["warnings"]
    returned = get_adapter("anzhee").import_bytes(raw, "returned.pro", max_scenes=1000)
    actual = next(s for s in returned["scenes"] if s["source_cue_id"] == 353)
    assert actual["effect"] == chase["effect"]


def test_synthetic_archive_round_trip_and_permissions(base):
    path, _ = base
    plan = parse_anzhee_show(path, max_scenes=2)
    plan['fixtures'][0].update(x=.33, y=.71, rot=45)
    plan['groups'] = [{'id': 'g', 'label': 'Front', 'fixtures': [1], 'color': '#aabbcc'}]
    raw, report = export_anzhee_show(plan, None)
    assert len(report['added']) == 2 and not report['skipped']
    with tarfile.open(fileobj=io.BytesIO(raw)) as archive:
        members = archive.getmembers()
        assert archive.getmember('.').isdir()
        for member in members:
            assert (member.uid, member.gid, member.uname, member.gname) == (0, 0, 'root', 'root')
            assert member.mode == (0o755 if member.isdir() else 0o777 if member.issym() else 0o644)
        assert archive.getmember('./config').linkname == '/opt/Files/admin/config'
    restored = get_adapter('anzhee').import_bytes(raw, 'test.pro')
    assert restored['fixtures'][0]['x'] == .33 and restored['fixtures'][0]['y'] == .71
    assert restored['fixtures'][0]['rot'] == 45
    assert restored['groups'][0]['fixtures'] == [1]
    assert [s['kind'] for s in restored['scenes']] == ['scene', 'chaser']
    assert restored['scenes'][0]['dmx_channels'] == plan['scenes'][0]['dmx_channels']


def test_selective_merge_and_export(base, tmp_path):
    path, _ = base
    plan = parse_anzhee_show(path, max_scenes=2)
    app = create_artnet_app(plan, dry_run=True, shows_dir=tmp_path / 'shows', state_path=tmp_path / 'state')
    with TestClient(app) as client:
        api = '/api/artnet/shows'
        data = client.post(api + '/export', json={'include': ['patch', 'scenes'], 'scene_ids': [plan['scenes'][0]['id']]}).json()
        assert len(data['scenes']) == 1 and data['groups'] == []
        assert data['fixtures'][0]['x'] == .5
        response = client.post(api + '/import?format=luma&mode=merge&include=scenes&save=0', json=plan)
        assert response.status_code == 200, response.text
        assert response.json()['imported']['scenes'] == 1
        scenes = client.get(api + '/export').json()['scenes']
        assert len(scenes) == 3 and len({s['id'] for s in scenes}) == 3


@pytest.mark.skipif(not Path('/Users/nevereply/Downloads/soboreeeee.pro').is_file(), reason='real show unavailable')
def test_real_show_imports_both_indexes():
    plan = parse_anzhee_show('/Users/nevereply/Downloads/soboreeeee.pro')
    assert len(plan['fixtures']) == 23
    assert len(plan['scenes']) > 24
    assert any(scene['playback_slot'] is None for scene in plan['scenes'])


def test_diag_reads_packaged_version(tmp_path):
    app = create_artnet_app(default_empty_plan('Start'), dry_run=True, shows_dir=tmp_path / 'shows')
    with TestClient(app) as client:
        assert client.get('/api/diag').json()['version'] == (Path(__file__).resolve().parents[1] / 'ma2panel/VERSION').read_text().strip()


def test_output_loop_broadcasts_packet_count_without_source_change(tmp_path, monkeypatch):
    import asyncio
    app = create_artnet_app(default_empty_plan('Start'), dry_run=True, shows_dir=tmp_path / 'shows')
    show = app.state.show
    show.clients['test'] = set()
    show.merger.enabled = True
    messages = []
    monkeypatch.setattr(show, 'broadcast', messages.append)

    async def run():
        task = asyncio.create_task(show.output_loop())
        await asyncio.sleep(.15)
        show.merger.packets_received = 7
        await asyncio.sleep(1.1)
        task.cancel()
        with pytest.raises(asyncio.CancelledError):
            await task
    asyncio.run(run())
    assert any(msg.get('status', {}).get('artnet', {}).get('merge_in', {}).get('packets_received') == 7 for msg in messages)


def test_merge_filters_effect_fixtures_and_remaps_scene_references(base):
    from ma2panel.show_transfer import merge
    path, _ = base
    plan = parse_anzhee_show(path, max_scenes=2)
    static = plan['scenes'][0]
    second = {**static, 'id': 'second', 'identity': 'second'}
    chase = {'id': 'linked', 'kind': 'chaser', 'effect': {'type': 'step_chaser',
             'source_scene_ids': [static['id'], 'second']}}
    effect = {'id': 'effect', 'kind': 'chaser', 'effect': {'type': 'rainbow', 'fixture_ids': [1, 999]}}
    result, counts = merge(plan, {**plan, 'scenes': [static, second, chase, effect]}, {'scenes', 'chasers'})
    assert counts['scenes'] == 2 and counts['chasers'] == 2
    imported = result['scenes'][-4:]
    assert imported[2]['effect']['source_scene_ids'] == [imported[0]['id'], imported[1]['id']]
    assert imported[3]['effect']['fixture_ids'] == [1]
