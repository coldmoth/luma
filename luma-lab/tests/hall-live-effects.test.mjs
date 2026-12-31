import assert from "node:assert/strict";
import { test } from "node:test";
import { once } from "node:events";
import { createServer } from "node:http";
import { chromium } from "playwright";
import { createTestViteServer } from "./vite-test-server.mjs";
import {
  evaluateHallLiveFrame, extractActiveEffects, hasLiveAnimation, interpolateValues, resolveLiveEffectMode,
} from "../src/hall/liveEffects.mjs";

const fixtures = [{ id: 1 }, { id: 2 }, { id: 3, missing: true }, { id: 4 }];
const wave = { type: "dimmer_wave", fixture_ids: [1, 2], speed_mult: 1, shape: "triangle", spread: 0 };
const flash = { type: "strobe", fixture_ids: [4], rgb: [100, 10, 0], bpm_sync: true, speed_mult: 1 };
const chaser = {
  type: "step_chaser", speed_mult: 1, step_fade: 50,
  steps: [{ items: [{ ids: [1], dim: 100, rgb: [100, 0, 0] }] },
    { items: [{ ids: [2], dim: 80, rgb: [0, 0, 100] }] }],
};

function active(scenes, extra = {}) {
  const running = Object.fromEntries(scenes.map(({ id }) => [id, true]));
  const running_meta = Object.fromEntries(scenes.map(({ id }) => [id, { freshness: "fresh" }]));
  return extractActiveEffects({ config: { scenes }, running, running_meta, ...extra }, fixtures);
}

function frame(activeEffects = [], overrides = {}) {
  return evaluateHallLiveFrame({
    fixtures, baseValuesById: {}, activeEffects, bpm: 120, startMs: 1000, nowMs: 1000,
    mode: "artnet", ...overrides,
  });
}

test("extracts confirmed, panel_running, fader and flashing effects, clamps faders and skips invalid or inactive", () => {
  const scenes = [
    { id: "wave", effect: wave, effects: [null, { type: "unknown" }, { type: "step_chaser", steps: [null] }] },
    { id: "flash", effect: flash },
    { id: "stale", effect: wave },
    { id: "panel", effect: wave },
    { id: "faderOnly", effect: wave },
    { id: "silent", effect: wave },
    { id: "chaser", effects: [chaser] },
  ];
  const { effects, affectedFixtureIds } = active(scenes, {
    running: { wave: true, flash: false, stale: false, silent: true, chaser: true },
    running_meta: { wave: { freshness: "fresh" }, stale: { freshness: "fresh" },
      silent: { freshness: "fresh" }, chaser: { freshness: "fresh" } },
    panel_running: { panel: true },
    faders: { wave: 35, flash: 0, panel: 70, faderOnly: 40, silent: -10, chaser: 140 },
    flashing: ["flash"],
  });
  assert.deepEqual(effects.map(({ effect, weight }) => [effect.type, weight]), [
    ["dimmer_wave", 0.35], ["strobe", 1], ["dimmer_wave", 0.7], ["dimmer_wave", 0.4], ["step_chaser", 1],
  ]);
  assert.deepEqual(effects[4].ids, ["1", "2"]);
  assert.equal(effects[4].frames.length, 2);
  assert.deepEqual(affectedFixtureIds, new Set(["1", "2", "4"]));
  assert.deepEqual(extractActiveEffects(undefined, fixtures).effects, []);
});

test("source-scene chasers precompute target fixtures from snapshots", () => {
  const { effects } = active([
    { id: "red", snapshot: { 1: { dim: 80, rgb: [100, 0, 0] } } },
    { id: "blue", snapshot: { 2: { dim: 75, rgb: [0, 0, 100] } } },
    { id: "chaser", effect: { type: "step_chaser", speed_mult: 1, source_scene_ids: ["red", "blue"] } },
  ]);
  assert.deepEqual(effects[0].ids, ["1", "2"]);
  assert.equal(frame(effects, { nowMs: 1500 }).get("2").dim, 75);
});

test("dimmer waves track BPM, scale by fader and override stale readback dim in troughs while color effects keep base dim", () => {
  const { effects } = active([{ id: "wave", effect: wave }], { faders: { wave: 60 } });
  const bases = { 1: { dim: 100 }, 2: { dim: 80 } };
  const at120 = frame(effects, { baseValuesById: bases, nowMs: 1250 });
  assert.equal(at120.get("1").dim, 60);
  assert.equal(at120.get("2").dim, 60);
  // Trough at beat 0 drops to 0 even when readback base dim was 100
  assert.equal(frame(effects, { baseValuesById: bases, nowMs: 1000 }).get("1").dim, 0);
  assert.equal(frame(effects, { baseValuesById: bases, nowMs: 1250, bpm: 60 }).get("1").dim, 30);
  assert.deepEqual(frame(effects, { nowMs: 1250, bpm: 900 }), frame(effects, { nowMs: 1250, bpm: 300 }));
  assert.deepEqual(frame(effects, { nowMs: 1250, bpm: "invalid" }), frame(effects, { nowMs: 1250 }));
  // Pure color effect preserves base dimmer
  const { effects: colorOnly } = active([{ id: "c", effect: { type: "color_wave", fixture_ids: [1], colors: [[0, 100, 0]] } }]);
  assert.equal(frame(colorOnly, { baseValuesById: { 1: { dim: 75 } }, nowMs: 1000 }).get("1").dim, 75);
});

test("steps follow BPM and fade between targets while later effects win RGB", () => {
  const { effects } = active([{ id: "chaser", effect: chaser }]);
  assert.equal(frame(effects).get("1").dim, 100);
  assert.equal(frame(effects, { nowMs: 1625 }).get("1").dim, 50);
  assert.equal(frame(effects, { nowMs: 1750 }).get("1").dim, 0);
  assert.equal(frame(effects, { nowMs: 1750 }).get("2").dim, 80);
  assert.equal(frame(effects, { nowMs: 1750, bpm: 60 }).get("1").dim, 100);
  const { effects: layered } = active([
    { id: "chaser", effect: chaser },
    { id: "color", effect: { type: "color_wave", fixture_ids: [1], colors: [[0, 100, 0]] } },
  ]);
  assert.deepEqual(frame(layered).get("1"), {
    dim: 100, rgb: [0, 100, 0], color: "#00ff00", strobeFactor: 1, level: 1,
  });
});

test("artnet and demo simulate effects + DMX strobe while ma2 uses readback + DMX strobe only", () => {
  assert.equal(resolveLiveEffectMode({ status: { driver: "artnet", mock: true } }), "artnet");
  assert.equal(resolveLiveEffectMode({ status: { mock: true } }), "demo");
  assert.equal(resolveLiveEffectMode(), "ma2");

  const { effects } = active([{ id: "wave", effect: { ...wave, fixture_ids: [1, 2, 3, 4], min_dim: 100 } }]);
  const baseValuesById = { 1: { dim: 0, strobe: 50 }, 2: { dim: 90, strobe: 50, muted: true },
    3: { dim: 100, strobe: 50 }, 4: { dim: 0, strobe: 0 } };
  const on = frame(effects, { baseValuesById, nowMs: 1000 });
  const options = { baseValuesById, nowMs: 1050 };
  const off = frame(effects, options);
  assert.equal(on.get("1").level, 1);
  assert.equal(off.get("1").level, 0.06);
  for (const id of ["2", "3"]) {
    assert.equal(off.get(id).level, 0);
    assert.equal(off.get(id).strobeFactor, 1);
  }
  assert.equal(off.get("4").level, 1);
  assert.deepEqual(frame(effects, { ...options, mode: "demo" }), off);
  // In ma2 mode, local effect simulation does NOT override readback dim=0
  assert.equal(frame(effects, { ...options, mode: "ma2" }).get("1").level, 0);
  // In ma2 mode, DMX strobe still modulates lit readback fixtures
  assert.equal(frame(effects, { baseValuesById: { 1: { dim: 100, strobe: 50 } }, nowMs: 1050, mode: "ma2" }).get("1").level, 0.06);
  assert.deepEqual(frame(effects, { ...options, blackoutActive: true }), new Map());
});

test("MA2 uses eased readback dim and RGB without client-side effect overlay", () => {
  const prev = { dim: 20, rgb: [100, 0, 0] };
  const target = { dim: 80, rgb: [0, 0, 100] };
  const half = interpolateValues(prev, target, 0.5);
  assert.deepEqual(half, { dim: 50, rgb: [50, 0, 50] });
  assert.deepEqual(interpolateValues(prev, target, -1), prev);
  assert.equal(interpolateValues(prev, target, 2), target);
  assert.ok(interpolateValues(prev, target, 0.25).dim < 35);
  const { effects } = active([{ id: "wave", effect: wave }], { faders: { wave: 65 } });
  const options = { baseValuesById: { 1: target }, interpolatedById: { 1: half }, nowMs: 1250 };
  assert.equal(frame(effects, { ...options, mode: "ma2" }).get("1").dim, 50);
  assert.deepEqual(frame(effects, { ...options, mode: "ma2" }).get("1").rgb, half.rgb);
  assert.equal(frame(effects, options).get("1").dim, 65);
});

test("per-effect timings allow independent phases and smooth BPM changes", () => {
  const { effects } = active([
    { id: "w1", effect: { ...wave, fixture_ids: [1] } },
    { id: "w2", effect: { ...wave, fixture_ids: [2] } },
  ]);
  const effectTimings = new Map([
    [effects[0].key, { beat: 0.5, elapsed: 0.25 }],
    [effects[1].key, { beat: 0, elapsed: 0 }],
  ]);
  const out = frame(effects, { effectTimings });
  assert.equal(out.get("1").dim, 100);
  assert.equal(out.get("2").dim, 0);
});

test("animation gate stops at idle or blackout and ignores effects in ma2 mode", () => {
  const idle = { hasActiveStrobe: false, activeEffects: [], hasInterpolation: false, mode: "artnet" };
  assert.equal(hasLiveAnimation(idle), false);
  for (const source of [{ hasActiveStrobe: true }, { activeEffects: [{}] }, { hasInterpolation: true }]) {
    assert.equal(hasLiveAnimation({ ...idle, ...source }), true);
    assert.equal(hasLiveAnimation({ ...idle, ...source, blackoutActive: true }), false);
  }
  assert.equal(hasLiveAnimation({ ...idle, activeEffects: [{}], mode: "ma2" }), false);
});

test("the mounted loop updates SVG in place, retargets readback and cancels frames at idle", async () => {
  const vite = await createTestViteServer({ server: { middlewareMode: true, ws: false }, appType: "custom" });
  const html = `<div id="root"></div><script type="module">
    import React, { useRef } from "react";
    import { flushSync } from "react-dom";
    import { createRoot } from "react-dom/client";
    import { useHallLiveLoop } from "/src/hall/useHallLiveLoop.js";
    const e = React.createElement;
    const root = createRoot(document.querySelector("#root"));
    let now = 1000;
    let token = 0;
    let renders = 0;
    const pending = new Map();
    performance.now = () => now;
    window.requestAnimationFrame = (fn) => { pending.set(++token, fn); return token; };
    window.cancelAnimationFrame = (id) => pending.delete(id);
    window.step = (advance) => {
      now += advance;
      const frame = [...pending.values()];
      pending.clear();
      frame.forEach((fn) => fn(now));
    };

    function Hall({ dim, rgb, mode, effect, blackoutActive }) {
      renders++;
      const ref = useRef(null);
      const readbacks = useRef(new Map());
      const effects = effect ? [{ effect: { type: "rainbow", speed_mult: 1, dim: 100 }, ids: ["1"], weight: 1 }] : [];
      useHallLiveLoop(ref, readbacks, {
        fixtures: [{ id: 1 }], baseValuesById: { 1: { dim, rgb } }, mode, blackoutActive, bpm: 120,
        activeEffects: effects, affectedFixtureIds: new Set(effect ? ["1"] : []),
        beamMaxOpacityById: new Map([["1", 0.8]]),
      });
      return e("svg", { ref }, e("g", { "data-live-beam": "1", opacity: blackoutActive ? 0 : dim / 125 }),
        e("stop", { "data-live-grad-stop": "1", stopColor: "#ff0000" }));
    }

    window.renderHall = (options = {}) => flushSync(() => root.render(e(Hall, {
      dim: 0, rgb: [100, 0, 0], mode: "artnet", ...options,
    })));
    window.sample = () => ({
      opacity: Number(Number(document.querySelector("[data-live-beam]").getAttribute("opacity")).toFixed(3)),
      color: document.querySelector("stop").getAttribute("stop-color"),
      pending: pending.size, renders,
    });
  </script>`;
  const server = createServer((request, response) => {
    vite.middlewares(request, response, () => {
      vite.transformIndexHtml("/", html).then((body) => {
        response.setHeader("Content-Type", "text/html");
        response.end(body);
      });
    });
  });
  let browser;
  try {
    server.listen(0, "127.0.0.1");
    await once(server, "listening");
    browser = await chromium.launch();
    const page = await browser.newPage();
    await page.goto(`http://127.0.0.1:${server.address().port}`);
    await page.waitForFunction(() => window.renderHall);
    const samples = await page.evaluate(() => {
      const result = [];
      const record = () => result.push(window.sample());
      window.renderHall();
      record();
      window.renderHall({ effect: true });
      record();
      window.step(250);
      record();
      window.renderHall({ effect: true, blackoutActive: true });
      record();
      window.renderHall({ mode: "ma2" });
      window.renderHall({ mode: "ma2", dim: 100, rgb: [0, 0, 100] });
      window.step(70);
      record();
      window.renderHall({ mode: "ma2", dim: 80, rgb: [0, 0, 100] });
      record();
      window.step(140);
      record();
      return result;
    });

    assert.deepEqual(samples, [
      { opacity: 0, color: "#ff0000", pending: 0, renders: 1 },
      { opacity: 0.8, color: "#ff0000", pending: 1, renders: 2 },
      { opacity: 0.8, color: "#00ffff", pending: 1, renders: 2 },
      { opacity: 0, color: "#ff0000", pending: 0, renders: 3 },
      { opacity: 0.4, color: "#7f007f", pending: 1, renders: 5 },
      { opacity: 0.4, color: "#7f007f", pending: 1, renders: 6 },
      { opacity: 0.64, color: "#0000ff", pending: 0, renders: 6 },
    ]);
  } finally {
    await browser?.close();
    await vite.close();
    if (server.listening) await new Promise((resolve) => server.close(resolve));
  }
});
