import { test } from "node:test";
import assert from "node:assert/strict";
import { BridgeClient, deskOnline } from "../src/client.mjs";
import { currentDimmer, sceneRunning, sceneRunningSource } from "../src/model.mjs";

test("Art-Net uses the open socket, matched show and driver-specific feedback", () => {
  const c = new BridgeClient();
  c.socket = { readyState: 1 };
  const status = { driver: "artnet", live_luma: true, show: { source: "artnet", name: "A" },
    readiness: { show: { state: "matched", name: "A" }, actions: { light: { scene_fader: null } } } };
  const meta = { source: "artnet", freshness: "fresh", updated_at: Date.now() / 1000 };
  const feedback = { live: { 1: { dim: 42 } }, values_meta: { live: meta, master: meta },
    master: 80, running: { a: true }, running_meta: { a: meta } };
  c.receive({ status, ...feedback });
  c.state.selected = [1];
  assert.equal(c.blockReason("scene_fader"), null);
  assert.equal(c.state.history[1].dim.quality, "confirmed");
  assert.equal(currentDimmer(c.state), 42);
  assert.equal(c.state.masterEvidence.quality, "confirmed");
  assert.equal(sceneRunning(c.state, "a"), true);
  assert.equal(sceneRunningSource(c.state, "a"), "artnet");
  for (const flag of ["halted", "recovering"])
    assert.equal(deskOnline({ ...status, [flag]: true }, c.socket), false);
  assert.equal(deskOnline(status, { readyState: 3 }), false);
  c.receive({ status: { ...status, show: { source: "ma2" } } });
  assert.ok(c.blockReason("scene_fader"));
  const ma = new BridgeClient();
  ma.receive({ status: { ma2: "logged_in" }, ...feedback });
  assert.equal(ma.state.history[1]?.dim, undefined);
  assert.notEqual(ma.state.masterEvidence.quality, "confirmed");
  assert.equal(sceneRunning(ma.state, "a"), null);
});
