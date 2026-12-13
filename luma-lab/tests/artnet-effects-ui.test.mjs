import { test } from "node:test";
import assert from "node:assert/strict";
import { BridgeClient, isArtNetDriver, supportsLocalFlash } from "../src/client.mjs";
import { en, ru } from "../src/messages.mjs";

test("Art-Net translation keys exist in both EN and RU", () => {
  const enArtnet = Object.keys(en).filter((k) => k.startsWith("artnet.")).sort();
  const ruArtnet = Object.keys(ru).filter((k) => k.startsWith("artnet.")).sort();
  assert.ok(enArtnet.length >= 60, `Expected >=60 artnet keys, got ${enArtnet.length}`);
  assert.deepEqual(enArtnet, ruArtnet);
  for (const key of enArtnet) {
    assert.ok(typeof en[key] === "string" && en[key].trim().length > 0, `Empty en[${key}]`);
    assert.ok(typeof ru[key] === "string" && ru[key].trim().length > 0, `Empty ru[${key}]`);
  }
});

test("BridgeClient tracks Art-Net speedMasterFactor, offline dry_run and merge_in status", () => {
  const c = new BridgeClient();
  c.socket = { readyState: 1 };
  const status = {
    driver: "artnet",
    live_luma: true,
    show: { source: "artnet", name: "Cathedral" },
    artnet: {
      host: "192.168.1.44",
      protocol: "artnet",
      dry_run: true,
      universe_offset: 0,
      merge_in: { enabled: true, mode: "htp", active: true, sources: ["192.168.1.10"], packets_received: 42 },
    },
    capabilities: { driver: "artnet", local_faders: true, local_flash: true, local_effects: true },
    readiness: {
      show: { state: "matched", name: "Cathedral" },
      actions: {
        plan: { effect_create: null, effect_update: null, chaser_create: null, chaser_generate: null },
        light: { speed_master_set: null, effect_phase_reset: null, scene_flash_start: null },
      },
    },
  };
  c.receive({
    status,
    bpm: 128,
    speed_master: "×2",
    speed_master_factor: 2,
  });
  assert.equal(isArtNetDriver(c.state.status), true);
  assert.equal(supportsLocalFlash(c.state.status), true);
  assert.equal(c.state.speedMaster, "×2");
  assert.equal(c.state.speedMasterFactor, 2);
  assert.equal(c.state.status.artnet.dry_run, true);
  assert.equal(c.state.status.artnet.merge_in.active, true);
  assert.equal(c.blockReason("effect_create"), null);
  assert.equal(c.blockReason("speed_master_set"), null);
  assert.equal(c.blockReason("effect_phase_reset"), null);
});
