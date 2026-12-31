import { isArtNetDriver } from "../client.mjs";
import { evaluateEffectPreview, previewFixtureIds, previewStepFrames } from "../effectPreview.mjs";
import { activeCues, clamp, visibleLitColor } from "../model.mjs";
import { strobeFlashFactor, strobePercentToHz } from "../strobe.mjs";

const effectTypes = new Set(["step_chaser", "rainbow", "color_wave", "dimmer_wave", "beat_pulse", "strobe", "blinder"]);
const validId = (id) => typeof id === "string" || Number.isFinite(id);
const validRgb = (rgb) => Array.isArray(rgb) && rgb.length === 3 && rgb.every(Number.isFinite);

export function resolveLiveEffectMode(state) {
  if (isArtNetDriver(state?.status)) return "artnet";
  return state?.status?.mock === true ? "demo" : "ma2";
}

function validEffect(effect) {
  if (!effectTypes.has(effect?.type)) return false;
  if (effect.type === "step_chaser" && effect.source_scene_ids != null) {
    return Array.isArray(effect.source_scene_ids) && effect.source_scene_ids.every(validId);
  }
  if (effect.type === "step_chaser") {
    return Array.isArray(effect.steps) && effect.steps.every((step) =>
      Array.isArray(step?.items) && step.items.every((item) =>
        Array.isArray(item?.ids) && item.ids.every(validId) && (item.rgb == null || validRgb(item.rgb))));
  }
  return Array.isArray(effect.fixture_ids) && effect.fixture_ids.every(validId) &&
    (effect.rgb == null || validRgb(effect.rgb)) &&
    (effect.colors == null || (Array.isArray(effect.colors) && effect.colors.every(validRgb)));
}

export function extractActiveEffects(state, fixtures = []) {
  const effects = [];
  const affectedFixtureIds = new Set();
  if (!state) return { effects, affectedFixtureIds };
  const scenes = state.config?.scenes ?? [];
  const fixtureIds = new Set(fixtures.filter((f) => !f.missing).map((f) => String(f.id)));
  for (const scene of activeCues(state)) {
    const flashing = state.flashing?.includes(scene.id);
    const weight = flashing ? 1 : clamp((state.faders?.[scene.id] ?? 100) / 100, 0, 1);
    if (!(weight > 0)) continue;
    const definitions = Array.isArray(scene.effects) ? scene.effects : [];
    let index = 0;
    for (const effect of new Set([scene.effect, ...definitions])) {
      if (!validEffect(effect)) continue;
      const isChaser = effect.type === "step_chaser";
      const frames = isChaser ? previewStepFrames(effect, scenes, fixtures) : [];
      const ids = (isChaser ? previewFixtureIds(frames) : effect.fixture_ids).map(String);
      if (!ids.some((id) => fixtureIds.has(id))) continue;
      effects.push({ key: `${scene.id}:${index++}:${effect.type}`, effect, weight, frames, ids });
      for (const id of ids) {
        if (fixtureIds.has(id)) affectedFixtureIds.add(id);
      }
    }
  }
  return { effects, affectedFixtureIds };
}

export function interpolateValues(prev, target, t) {
  const amount = clamp(t, 0, 1);
  if (amount === 1) return target;
  const eased = amount * amount * (3 - 2 * amount);
  const mix = (a, b) => a + (b - a) * eased;
  return {
    ...target,
    dim: mix(prev.dim ?? 0, target.dim ?? 0),
    rgb: validRgb(prev.rgb) && validRgb(target.rgb)
      ? prev.rgb.map((value, i) => mix(value, target.rgb[i]))
      : target.rgb,
  };
}

export function hasLiveAnimation({ hasActiveStrobe, activeEffects, hasInterpolation, blackoutActive, mode }) {
  const hasEffects = mode !== "ma2" && Boolean(activeEffects?.length);
  return !blackoutActive && Boolean(hasActiveStrobe || hasEffects || hasInterpolation);
}

export function evaluateHallLiveFrame({
  fixtures, baseValuesById, activeEffects = [], bpm, nowMs, startMs = nowMs,
  blackoutActive, mode, interpolatedById, effectTimings,
}) {
  const result = new Map();
  if (blackoutActive) return result;
  const fallbackElapsed = Math.max(0, (nowMs - startMs) / 1000);
  const fallbackBeat = fallbackElapsed * clamp(Number(bpm) || 120, 20, 300) / 60;
  const outputs = mode === "ma2" ? [] : activeEffects.map(({ key, effect, weight, frames, ids }) => {
    const timingKey = key ?? effect?.type;
    const timing = timingKey && effectTimings?.get(timingKey);
    const elapsed = timing ? timing.elapsed : fallbackElapsed;
    const beat = timing ? timing.beat : fallbackBeat;
    return {
      ...evaluateEffectPreview(effect, { elapsed, beat, frames, ids }),
      weight,
    };
  });

  for (const fixture of fixtures) {
    const id = String(fixture.id);
    const base = baseValuesById[id] ?? {};
    const values = mode === "ma2" ? interpolatedById?.[id] ?? base : base;
    let dim = Number.isFinite(values.dim) ? clamp(values.dim) : 0;
    let rgb = values.rgb;
    if (fixture.missing || fixture.muted || base.muted) {
      dim = 0;
    } else if (outputs.length) {
      let effectDim = null;
      for (const { frame, weight } of outputs) {
        const sample = Object.hasOwn(frame, id) ? frame[id] : undefined;
        if (Number.isFinite(sample?.dim)) {
          effectDim = Math.max(effectDim ?? 0, clamp(sample.dim) * weight);
        }
        if (validRgb(sample?.rgb)) rgb = sample.rgb;
      }
      if (effectDim !== null) dim = effectDim;
    }
    const strobeFactor = dim > 0 ? strobeFlashFactor(strobePercentToHz(base.strobe), nowMs) : 1;
    result.set(id, { dim, rgb, color: visibleLitColor(rgb), strobeFactor, level: dim / 100 * strobeFactor });
  }
  return result;
}
