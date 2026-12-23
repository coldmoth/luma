import asyncio
import time

from fastapi.testclient import TestClient

from ma2panel.artnet_server import create_artnet_app
from test_artnet_driver import plan  # noqa: F401


def test_client_error_endpoint_and_rings(plan):
    with TestClient(create_artnet_app(plan, dry_run=True)) as client:
        assert client.get("/api/diag/upload").json()["auto_diag_upload"] is False
        r = client.post("/api/diag/client-error", json={"code": "boom", "detail": "x\ny"})
        assert r.status_code == 200
        assert client.post("/api/diag/client-error", json={"code": "b2"}).status_code == 429
        assert client.post("/api/diag/client-error", content=b"{" + b" " * 3000 + b"}").status_code in (400, 429)
        errors = client.get("/api/diag").json()["errors"]
        assert errors[0]["a"] == "client:boom" and errors[0]["ok"] is False and errors[0]["msg"] == "x y"
        assert client.get("/api/log").json()[0]["a"] == "client:boom"


def test_auto_diag_throttled_and_uploads(plan, monkeypatch):
    calls = []
    monkeypatch.setattr("ma2panel.artnet_diag.ArtNetDiagUploader.queue",
                        lambda self, rid, report: calls.append(report) or {})
    app = create_artnet_app(plan, auto_diag_upload=True)
    with TestClient(app) as client:
        show = app.state.show
        async def trigger():
            show.record_error("flush", "UDP send failed")
            show.record_error("merger", "bind failed")

        client.portal.call(trigger)
        deadline = time.time() + 3
        while not calls and time.time() < deadline:
            time.sleep(0.05)
        time.sleep(0.2)
        assert len(calls) == 1 and len(calls[0]["description"]) <= 1000
        assert client.get("/api/diag/upload").json()["auto_diag_upload"] is True
