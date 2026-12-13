import assert from "node:assert/strict";
import { test } from "node:test";
import { BridgeClient } from "../src/client.mjs";

function connected(phase = "idle") {
  const c = new BridgeClient();
  c.socket = { readyState: 1, send(data) { this.last = JSON.parse(data); } };
  c.receive({
    config: { revision: "mock:1", fixtures: [{ id: 1 }, { id: 2 }] },
    status: {
      ma2: "logged_in", mock: true, blackout: { phase }, blackout_epoch: 0,
      readiness: { actions: {
        general: { blackout: null },
        light: { dim: null, scene_flash_start: null, scene_flash_ping: null, scene_flash_stop: null },
      } },
    },
  });
  c.state.selected = [1];
  return c;
}

async function send(c, action) {
  const pending = c.action(action);
  const request = c.socket.last;
  c.receive({ request_id: request.request_id, ok: true, a: action.a });
  await pending;
  return request;
}

function read(c, updated_at, live_at, dim = 50, live_age) {
  c.receive({
    live: { 1: { dim, rgb: [100, 0, 0] }, 2: { dim: 90 } },
    values_meta: { live: { updated_at, source: "ma2", freshness: "fresh" }, live_at, live_age },
  });
}

test("blackout defaults follow the displayed phase and preserve explicit intent", async () => {
  for (const [phase, expected] of [["idle", "blackout"], ["active", "restore"]]) {
    const c = connected(phase);
    assert.equal((await send(c, { a: "blackout" })).target, expected);
    const explicit = expected === "restore" ? "blackout" : "restore";
    const request = await send(c, { a: "blackout", release: true, target: explicit });
    assert.equal(request.target, explicit);
    assert.equal(request.release, true);
    assert.equal(request.blackout_epoch, 0);
  }
});

test("each Flash hold has one token across start, ping and stop, and distinct request IDs", async () => {
  const c = connected();
  const tokens = new Set(), ids = new Set();
  for (let i = 0; i < 3; i++) {
    const flash_token = c.nextFlashToken();
    tokens.add(flash_token);
    for (const verb of ["start", "ping", "stop"]) {
      const request = await send(c, { a: "scene_flash_" + verb, id: "s", flash_token });
      assert.equal(request.flash_token, flash_token);
      assert.equal(request.request_id, c.prefix + ":" + (ids.size + 1));
      ids.add(request.request_id);
    }
  }
  assert.equal(tokens.size, 3);
  assert.equal(ids.size, 9);
});

test("another fixture's chunk cannot confirm pending dim, even for matching bytes", async () => {
  const c = connected(), t = Date.now() / 1000;
  read(c, t - 3, { 1: t - 4, 2: t - 3 }, 0);
  await send(c, { a: "dim", v: 50 });
  for (const stamp of [t - 4, t - 3, undefined]) {
    read(c, t - 2, { 1: stamp, 2: t - 2 });
    assert.equal(c.state.history[1].dim.quality, "pending");
    assert.equal(c.state.history[2].dim.quality, "confirmed");
  }
  read(c, t, { 1: t - 1, 2: t });
  assert.equal(c.state.history[1].dim.quality, "confirmed");
  assert.equal(c.state.history[1].dim.confirmedAt, c.receipts.values_meta.get("live").at - 1000);
  read(c, t, { 1: t - 1, 2: t }, 10);
  assert.equal(c.state.history[1].dim.value, 50);
});

test("pre-ACK and grace-period samples cannot be replayed as evidence", async () => {
  const c = connected(), t = Date.now() / 1000;
  const pending = c.action({ a: "dim", v: 50 });
  read(c, t - 2, { 1: t - 2, 2: t - 2 });
  c.receive({ request_id: c.socket.last.request_id, ok: true });
  await pending;
  read(c, t - 1, { 1: t - 2, 2: t - 1 });
  assert.equal(c.state.history[1].dim.quality, "pending");
  read(c, t, { 1: t - 1, 2: t }, 0);
  c.state.history[1].dim.ackAt -= 4000;
  read(c, t, { 1: t - 1, 2: t }, 0);
  assert.equal(c.state.history[1].dim.quality, "pending");
  read(c, t, { 1: t, 2: t });
  assert.equal(c.state.history[1].dim.quality, "confirmed");
});

test("per-fixture TTL, missing timestamps, and context floor override fresh aggregate metadata", async () => {
  const c = connected(), t = Date.now() / 1000;
  read(c, t - 2, { 1: t - 9, 2: t - 2 });
  assert.equal(c.state.history[1].dim.quality, "last");
  assert.equal(c.state.history[1].rgb.quality, "last");
  assert.equal(c.state.history[2].dim.quality, "confirmed");
  c.receive({ status: { ...c.state.status, blackout_epoch: 1 } });
  read(c, t, { 1: t - 2, 2: t });
  assert.notEqual(c.state.history[1].dim.quality, "confirmed");
  read(c, t, { 2: t });
  assert.notEqual(c.state.history[1].dim.quality, "confirmed");
  read(c, t, { 1: t - 1, 2: t });
  assert.equal(c.state.history[1].dim.quality, "confirmed");
  c.expireEvidence(t * 1000 + 5500);
  assert.equal(c.state.history[1].dim.quality, "last");
  assert.equal(c.state.history[2].dim.quality, "confirmed");
});

test("expired sample cannot resolve pending without a previous fixture observation", async () => {
  const c = connected(), t = Date.now() / 1000;
  await send(c, { a: "dim", v: 50 });
  read(c, t, { 1: t - 10, 2: t });
  assert.equal(c.state.history[1].dim.quality, "pending");
});

test("legacy bridge without live_at still uses shared readback metadata", () => {
  const c = connected();
  read(c, 10, undefined);
  assert.equal(c.state.history[1].dim.quality, "confirmed");
});

for (const skew of [-60, 60]) {
  test(`DMX TTL uses browser time with server skew ${skew}s, ordering stays on server`, async (t) => {
    const now = 1800000000000;
    t.mock.method(Date, "now", () => now);
    const server = now / 1000 + skew;
    for (const withAge of [true, false]) {
      const c = connected();
      const ages = withAge ? { 1: 1, 2: 8 } : undefined;
      read(c, server, { 1: server - 1, 2: server - (withAge ? 2 : 8) }, 50, ages);
      assert.equal(c.state.history[1].dim.confirmedAt, now - 1000);
      assert.equal(c.state.history[1].dim.quality, "confirmed");
      assert.equal(c.state.history[2].dim.quality, "last");
      assert.equal(c.observations.get("live:1:dim").updated_at, server - 1);
      c.expireEvidence(now + 5001);
      assert.equal(c.state.history[1].dim.quality, "last");
      await send(c, { a: "dim", v: 50 });
      assert.equal(c.state.history[1].dim.ackReadbackAt, server);
      read(c, server + 1, { 1: server }, 50, ages);
      assert.equal(c.state.history[1].dim.quality, "pending");
      read(c, server + 2, { 1: server + 1 }, 50, ages);
      assert.equal(c.state.history[1].dim.quality, "confirmed");
    }
  });
}

test("legacy timestamps on different scales use receipt time", () => {
  const c = connected();
  read(c, 1800000000, { 1: 12345 });
  assert.equal(c.state.history[1].dim.confirmedAt, c.receipts.values_meta.get("live").at);
});
