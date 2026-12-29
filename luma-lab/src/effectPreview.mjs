import { stepIndexAtBeat } from "./chaserPatterns.mjs";

const unit = (value) => Math.min(1, Math.max(0, value));
const wrap = (value) => {
  const w = value - Math.floor(value);
  return w >= 1 || w < 0 ? 0 : w;
};
const smoothstep = (value) => value * value * (3 - 2 * value);
const mix = (from, to, amount) => from + (to - from) * amount;
const white = [100, 100, 100];
const primaryColors = [[100, 0, 0], [100, 100, 0], [0, 100, 0], [0, 100, 100], [0, 0, 100], [100, 0, 100]];

function samplePalette(colors, phase, smoothness, hue = false) {
  const pos = wrap(phase) * colors.length;
  const index = Math.floor(pos) % colors.length;
  const fraction = wrap(pos);
  const amount = smoothness <= 0.001 ? 0 : unit((fraction - (1 - smoothness)) / smoothness);
  const eased = hue && smoothness >= 0.999 ? fraction : smoothstep(amount);
  return colors[index].map((value, i) => mix(value, colors[(index + 1) % colors.length][i], eased));
}

function dimmerWave(phase, shape, width, smoothness) {
  if (shape === "pulse") {
    const edge = 0.5 * smoothness * Math.min(width, 1 - width);
    if (edge > 0) {
      if (phase < edge || phase > 1 - edge) {
        const pos = phase < edge ? phase : phase - 1;
        return smoothstep((pos + edge) / (2 * edge));
      }
      if (Math.abs(phase - width) < edge) return smoothstep((width + edge - phase) / (2 * edge));
    }
    return Number(phase < width);
  }
  const raw = shape === "triangle" ? 1 - Math.abs(2 * phase - 1) : (1 - Math.cos(2 * Math.PI * phase)) / 2;
  if (smoothness <= 0.001) return Number(raw >= 0.5);
  return unit((raw - 0.5) / smoothness + 0.5);
}

function beatEnvelope(phase, decay, smoothness) {
  const attack = 0.35 * smoothness;
  if (phase < attack) return mix(Math.exp(-decay), 1, smoothstep(phase / attack));
  return Math.exp(-decay * (phase - attack) / (1 - attack));
}

function colorWithWhite(rgb, intensity) {
  if (!intensity) return rgb;
  return (rgb ?? [0, 0, 0]).map((value) => Math.max(value, intensity));
}

function sceneFrame(scene, fixturesById) {
  const frame = {};
  const raw = scene?.dmx_channels || {};
  const snapshots = scene?.snapshot || {};
  for (const id of new Set([...Object.keys(raw), ...Object.keys(snapshots)])) {
    const fixture = fixturesById.get(id);
    if (!fixture) continue;
    const snapshot = snapshots[id] || {};
    const attrs = {};
    fixture.channels?.forEach((channel, index) => {
      const value = raw[id]?.[index];
      if (Number.isFinite(value)) attrs[channel.role] ??= value * 100 / 255;
    });
    const rgb = ["red", "green", "blue"].every((key) => attrs[key] !== undefined)
      ? [attrs.red, attrs.green, attrs.blue] : snapshot.rgb;
    const color = colorWithWhite(rgb, attrs.white ?? snapshot.w);
    const dim = attrs.dimmer ?? attrs.dimmer2 ?? snapshot.dim;
    if (color || Number.isFinite(dim)) {
      frame[id] = { rgb: color, dim: dim ?? 100 };
    }
  }
  return frame;
}

export function previewStepFrames(effect, scenes, fixtures) {
  const fixturesById = new Map(fixtures.map((fixture) => [String(fixture.id), fixture]));
  if (effect.source_scene_ids) {
    const sources = new Map(scenes.map((scene) => [scene.id, scene]));
    return effect.source_scene_ids.map((id) => sceneFrame(sources.get(id), fixturesById));
  }
  return (effect.steps ?? []).map(({ items }) => {
    const frame = {};
    for (const item of items ?? []) {
      const rgb = colorWithWhite(item.rgb, item.w);
      for (const id of item.ids ?? []) {
        if (!fixturesById.has(String(id))) continue;
        frame[id] = {
          ...frame[id],
          ...(Number.isFinite(item.dim) ? { dim: item.dim } : {}),
          ...(rgb ? { rgb } : {}),
        };
      }
    }
    return frame;
  });
}

export function previewFixtureIds(frames) {
  return [...new Set(frames.flatMap((frame) => Object.keys(frame)))];
}

function effectStepIndex(index, count, direction) {
  const step = stepIndexAtBeat(index, count, direction);
  if (direction === "random" && count > 1 && index > 0 && step === stepIndexAtBeat(index - 1, count, direction)) {
    return (step + 1) % count;
  }
  return step;
}

function stepPreview(effect, beat, frames, ids) {
  const count = frames.length;
  if (!count) return { frame: {}, step: null };
  const pos = Math.max(0, beat * (effect.speed_mult ?? 1));
  const index = Math.floor(pos);
  const step = effectStepIndex(index, count, effect.direction);
  const fade = unit((effect.step_fade ?? 0) / 100);
  const amount = index > 0 && fade > 0.001 ? unit(wrap(pos) / fade) : 1;
  const current = frames[step];
  const previous = frames[effectStepIndex(Math.max(0, index - 1), count, effect.direction)];
  const frame = {};
  for (const id of ids) {
    const to = current[id];
    const from = previous[id];
    frame[id] = to
      ? { ...to, ...(amount < 1 && from ? {
        dim: mix(from.dim ?? 100, to.dim ?? 100, amount),
        rgb: (from.rgb ?? white).map((value, channel) => mix(value, (to.rgb ?? white)[channel], amount)),
      } : {}) }
      : { ...from, dim: mix(from?.dim ?? 0, 0, amount) };
  }
  return { frame, step };
}

const DEFAULT_SPEED = { rainbow: 0.25, color_wave: 0.25, dimmer_wave: 0.5, beat_pulse: 1, strobe: 4 };

export function evaluateEffectPreview(effect, { beat = 0, elapsed = 0, frames = [], ids = effect.fixture_ids ?? [] } = {}) {
  const { type } = effect;
  if (type === "step_chaser") return stepPreview(effect, beat, frames, ids);
  const base = beat * (effect.speed_mult ?? DEFAULT_SPEED[type] ?? 1);
  const spread = effect.spread ?? (type === "beat_pulse" ? 0 : 1);
  const smoothness = unit((effect.smoothness ?? (type === "beat_pulse" || effect.shape === "pulse" ? 0 : 100)) / 100);
  const dimRange = (value) => mix(effect.min_dim ?? (type === "beat_pulse" ? 5 : 0), effect.max_dim ?? 100, value);
  const frame = {};
  ids.forEach((id, i) => {
    const offset = i / ids.length * spread;
    const direction = effect.direction;
    const phase = wrap(direction === "backward" ? base + offset
      : direction === "bounce" ? Math.abs(base % 2 - 1) - offset : base - offset);
    let { rgb, dim } = effect;
    switch (type) {
      case "rainbow": {
        const saturation = unit((effect.saturation ?? 100) / 100);
        rgb = samplePalette(primaryColors, phase, smoothness, true).map((value) => mix(100, value, saturation));
        break;
      }
      case "color_wave":
        if (effect.colors?.length) rgb = samplePalette(effect.colors, phase, smoothness);
        break;
      case "dimmer_wave":
        dim = dimRange(dimmerWave(phase, effect.shape ?? effect.waveform, effect.width ?? 0.5, smoothness));
        break;
      case "beat_pulse":
        dim = dimRange(beatEnvelope(wrap(base - offset), effect.decay ?? 3.5, smoothness));
        break;
      case "strobe":
        dim = wrap(effect.bpm_sync ? base : elapsed * (effect.rate_hz ?? 10)) < (effect.duty ?? 0.4) ? 100 : 0;
        rgb = colorWithWhite(rgb, effect.w);
        break;
      case "blinder": {
        const attack = effect.attack_s ?? 0.05;
        const release = effect.release_s ?? 0.35;
        const time = elapsed % (attack + release + 1);
        const envelope = time < attack ? time / attack : time < attack + 0.65 ? 1
          : release > 0 ? unit(1 - (time - attack - 0.65) / release) : 0;
        dim = (dim ?? 100) * envelope;
        rgb = (rgb ?? [100, 86, 62]).map((value) => mix(value, 100, (effect.w ?? 100) / 200));
        break;
      }
    }
    frame[id] = { rgb, dim };
  });
  return { frame, step: null };
}
