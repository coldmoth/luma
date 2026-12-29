import assert from "node:assert/strict";
import { test } from "node:test";
import { evaluateEffectPreview, previewFixtureIds, previewStepFrames } from "../src/effectPreview.mjs";

const red = [100, 0, 0];
const blue = [0, 0, 100];
const preview = (type, options = {}, time) => evaluateEffectPreview({ type, fixture_ids: [1, 2], ...options }, time);

test("rainbow renders hue, saturation, speed, direction and fixture spread", () => {
  const initial = preview("rainbow", { dim: 70 });
  assert.deepEqual(initial.frame[1], { rgb: red, dim: 70 });
  assert.deepEqual(initial.frame[2].rgb, [0, 100, 100]);
  assert.deepEqual(preview("rainbow", { saturation: 0 }).frame[2].rgb, [100, 100, 100]);

  const options = { spread: 0.5, speed_mult: 0.5, smoothness: 0 };
  const time = { beat: 1 };
  assert.deepEqual(preview("rainbow", options, time).frame[2].rgb, [100, 100, 0]);
  assert.deepEqual(preview("rainbow", { ...options, direction: "backward" }, time).frame[2].rgb, blue);
});

test("color wave respects palette smoothness and preserves unspecified dimmer", () => {
  const options = { speed_mult: 1, colors: [red, blue] };
  const time = { beat: 0.25 };
  assert.deepEqual(preview("color_wave", { ...options, smoothness: 0 }, time).frame[1].rgb, red);
  assert.deepEqual(preview("color_wave", options, time).frame[1], { rgb: [50, 0, 50], dim: undefined });
});

test("dimmer wave and beat pulse respond to current beat and shape", () => {
  const wave = { speed_mult: 1, shape: "triangle", min_dim: 20, max_dim: 80 };
  assert.equal(preview("dimmer_wave", wave, { beat: 0 }).frame[1].dim, 20);
  assert.equal(preview("dimmer_wave", wave, { beat: 0.5 }).frame[1].dim, 80);
  const pulse = { decay: 4, min_dim: 20, max_dim: 80 };
  assert.equal(preview("beat_pulse", pulse).frame[1].dim, 80);
  assert.ok(preview("beat_pulse", pulse, { beat: 0.75 }).frame[1].dim < 25);
});

test("strobe uses Hz or beat sync and blinder previews its attack and release", () => {
  const strobe = { rate_hz: 5, duty: 0.25 };
  assert.equal(preview("strobe", strobe, { elapsed: 0.02 }).frame[1].dim, 100);
  assert.equal(preview("strobe", strobe, { elapsed: 0.08 }).frame[1].dim, 0);
  assert.equal(preview("strobe", { ...strobe, bpm_sync: true }, { beat: 0.125 }).frame[1].dim, 0);

  const blinder = { attack_s: 0.2, release_s: 0.2, dim: 80, rgb: red, w: 0 };
  assert.deepEqual(preview("blinder", blinder, { elapsed: 0.1 }).frame[1], { rgb: red, dim: 40 });
  assert.equal(preview("blinder", blinder, { elapsed: 1.1 }).frame[1].dim, 0);
});

test("chaser resolves captured scenes and fades into the active step", () => {
  const fixtures = [{ id: 1, channels: [{ role: "dimmer" }] }, { id: 2 }];
  const scenes = [
    { id: "red", snapshot: { 1: { rgb: red, dim: 100 }, 2: { dim: 80 } } },
    { id: "blue", dmx_channels: { 1: [0] }, snapshot: { 1: { rgb: blue } } },
  ];
  const effect = { type: "step_chaser", source_scene_ids: ["red", "blue", "missing"], step_fade: 50 };
  const frames = previewStepFrames(effect, scenes, fixtures);
  const ids = previewFixtureIds(frames);
  assert.deepEqual(ids, ["1", "2"]);
  const result = evaluateEffectPreview(effect, { beat: 1.25, frames, ids });
  assert.equal(result.step, 1);
  assert.deepEqual(result.frame[1], { rgb: [50, 0, 50], dim: 50 });
  assert.equal(result.frame[2].dim, 40);
  assert.equal(evaluateEffectPreview({ ...effect, direction: "backward" }, { beat: 1, frames, ids }).step, 2);
  assert.equal(evaluateEffectPreview({ ...effect, direction: "bounce" }, { beat: 3, frames, ids }).step, 1);
});

test("chaser resolves generated steps and ignores fixtures outside the patch", () => {
  const effect = {
    type: "step_chaser",
    steps: [{ items: [{ ids: [1, 999], dim: 30 }, { ids: [1], rgb: red }] }],
  };
  assert.deepEqual(previewStepFrames(effect, [], [{ id: 1 }]), [{ 1: { dim: 30, rgb: red } }]);
  assert.deepEqual(evaluateEffectPreview(effect), { frame: {}, step: null });
});
