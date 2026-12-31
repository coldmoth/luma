import { useLayoutEffect, useRef } from "react";
import { clamp, visibleLitColor } from "../model.mjs";
import { strobePercentToHz } from "../strobe.mjs";
import { evaluateHallLiveFrame, hasLiveAnimation, interpolateValues } from "./liveEffects.mjs";

const READBACK_MS = 140;
const bindings = {
  beam: "opacity",
  bar: "opacity",
  "bar-fill": "fill",
  halo: "opacity",
  body: "color",
  unlit: "visibility",
  label: "fill",
  "grad-stop": "stop-color",
};

function collectNodes(svg, ids) {
  const fixtures = new Map();
  if (!ids.size) return fixtures;
  for (const [part, attribute] of Object.entries(bindings)) {
    const key = `data-live-${part}`;
    for (const node of svg.querySelectorAll(`[${key}]`)) {
      const id = node.getAttribute(key);
      if (!ids.has(id)) continue;
      if (!fixtures.has(id)) fixtures.set(id, []);
      fixtures.get(id).push({ part, attribute, node });
    }
  }
  return fixtures;
}

function setAttribute(node, attribute, value) {
  const text = String(value);
  if (node.getAttribute(attribute) !== text) node.setAttribute(attribute, text);
}

function paint(nodesById, beamMaxOpacityById, frame, baseValuesById, previous) {
  for (const [id, nodes] of nodesById) {
    const base = baseValuesById[id];
    const sample = frame.get(id) ?? { dim: 0, level: 0, strobeFactor: 1, color: visibleLitColor(base?.rgb) };
    const { dim, level, strobeFactor, color } = sample;
    const last = previous.get(id);
    if (last?.dim === dim && last.level === level && last.color === color) continue;
    previous.set(id, sample);
    const lit = dim > 0;
    const opacity = (beamMaxOpacityById.get(id) ?? 0) * level;
    for (const { part, attribute, node } of nodes) {
      switch (part) {
        case "beam":
        case "bar":
          setAttribute(node, attribute, opacity);
          break;
        case "halo":
          setAttribute(node, attribute, lit ? clamp(dim / 100, 0.18, 0.85) * strobeFactor : 0);
          break;
        case "body": {
          const baseDim = base?.dim > 0 ? base.dim : 100;
          setAttribute(node, attribute, color);
          setAttribute(node, "visibility", lit ? "visible" : "hidden");
          setAttribute(node, "opacity", lit ? clamp(dim / baseDim, 0.18, 1) * strobeFactor : 1);
          break;
        }
        case "unlit":
          setAttribute(node, attribute, lit ? "hidden" : "visible");
          break;
        case "label":
          setAttribute(node, attribute, lit ? color : "var(--sub)");
          setAttribute(node, "fill-opacity", lit ? 0.92 : 0.88);
          break;
        default:
          setAttribute(node, attribute, color);
      }
    }
  }
}

function sameReadback(a, b) {
  return (a.dim ?? 0) === (b.dim ?? 0) &&
    (a.rgb === b.rgb || (Array.isArray(a.rgb) && Array.isArray(b.rgb) &&
      a.rgb.length === b.rgb.length && a.rgb.every((value, i) => value === b.rgb[i])));
}

function syncReadbacks(readbacks, snapshot, nowMs) {
  if (snapshot.mode !== "ma2" || snapshot.blackoutActive) return new Map();
  const next = new Map();
  for (const fixture of snapshot.fixtures) {
    const id = String(fixture.id);
    const target = snapshot.baseValuesById[id];
    if (fixture.missing || fixture.muted || target.muted) continue;
    const previous = readbacks.get(id);
    if (!previous) {
      next.set(id, { target });
    } else if (sameReadback(previous.target, target)) {
      next.set(id, { ...previous, target });
    } else {
      const from = previous.from
        ? interpolateValues(previous.from, previous.target, (nowMs - previous.startedAt) / READBACK_MS)
        : previous.target;
      next.set(id, { target, from, startedAt: nowMs });
    }
  }
  return next;
}

function syncEffectPhases(phases, activeEffects, mode, blackoutActive, nowMs) {
  if (blackoutActive || mode === "ma2" || !activeEffects.length) {
    phases.clear();
    return;
  }
  const activeKeys = new Set();
  for (const item of activeEffects) {
    const key = item.key ?? item.effect?.type;
    if (!key) continue;
    activeKeys.add(key);
    if (!phases.has(key)) {
      phases.set(key, { beat: 0, elapsed: 0, lastMs: nowMs });
    }
  }
  for (const key of [...phases.keys()]) {
    if (!activeKeys.has(key)) phases.delete(key);
  }
}

function advanceEffectPhases(phases, bpm, timeMs) {
  const beatsPerSecond = clamp(Number(bpm) || 120, 20, 300) / 60;
  for (const entry of phases.values()) {
    const dt = Math.max(0, (timeMs - entry.lastMs) / 1000);
    entry.elapsed += dt;
    entry.beat += dt * beatsPerSecond;
    entry.lastMs = timeMs;
  }
}

export function useHallLiveLoop(svgRef, readbacks, snapshot) {
  const latest = useRef(null);
  const effectPhases = useRef(new Map());
  const previousIds = useRef(new Set());

  // Refresh only after a committed render. Cache the SVG nodes before entering the frame loop.
  useLayoutEffect(() => {
    const svg = svgRef.current;
    if (!svg) return;
    latest.current = snapshot;
    const { fixtures, baseValuesById, activeEffects, affectedFixtureIds, blackoutActive, mode } = snapshot;
    const nowMs = performance.now();
    readbacks.current = syncReadbacks(readbacks.current, snapshot, nowMs);
    syncEffectPhases(effectPhases.current, activeEffects, mode, blackoutActive, nowMs);

    const simulateEffects = mode !== "ma2";
    const animated = blackoutActive ? [] : fixtures.filter((fixture) => {
      const id = String(fixture.id);
      const base = baseValuesById[id];
      return !fixture.missing && !fixture.muted && !base.muted && (
        (simulateEffects && affectedFixtureIds.has(id)) || readbacks.current.get(id)?.from ||
        (base.dim > 0 && strobePercentToHz(base.strobe) > 0)
      );
    });
    const animatedIds = new Set(animated.map((f) => String(f.id)));
    const reset = fixtures.filter((f) => previousIds.current.has(String(f.id)) && !animatedIds.has(String(f.id)));
    previousIds.current = animatedIds;
    const resetNodes = collectNodes(svg, new Set(reset.map((f) => String(f.id))));
    if (resetNodes.size) {
      const base = evaluateHallLiveFrame({ ...snapshot, fixtures: reset, activeEffects: [], nowMs: 0 });
      paint(resetNodes, snapshot.beamMaxOpacityById, base, baseValuesById, new Map());
    }

    if (!animated.length) return;
    const nodes = collectNodes(svg, animatedIds);
    const previousFrame = new Map();
    const hasActiveStrobe = animated.some((f) => {
      const base = baseValuesById[f.id];
      return base.dim > 0 && strobePercentToHz(base.strobe) > 0;
    });
    let frameId;
    function tick(timeMs) {
      const current = latest.current;
      const interpolatedById = Object.create(null);
      let hasInterpolation = false;
      for (const fixture of animated) {
        const id = String(fixture.id);
        const readback = readbacks.current.get(id);
        if (!readback?.from) continue;
        const t = (timeMs - readback.startedAt) / READBACK_MS;
        if (t >= 1) {
          readbacks.current.set(id, { target: readback.target });
        } else {
          interpolatedById[id] = interpolateValues(readback.from, readback.target, t);
          hasInterpolation = true;
        }
      }
      if (current.mode !== "ma2" && effectPhases.current.size) {
        advanceEffectPhases(effectPhases.current, current.bpm, timeMs);
      }
      const frame = evaluateHallLiveFrame({
        ...current,
        fixtures: animated,
        nowMs: timeMs,
        effectTimings: effectPhases.current,
        interpolatedById,
      });
      paint(nodes, current.beamMaxOpacityById, frame, current.baseValuesById, previousFrame);
      if (hasLiveAnimation({
        hasActiveStrobe,
        activeEffects: current.activeEffects,
        hasInterpolation,
        blackoutActive: current.blackoutActive,
        mode: current.mode,
      })) {
        frameId = requestAnimationFrame(tick);
      }
    }
    tick(nowMs);
    return () => {
      if (frameId != null) cancelAnimationFrame(frameId);
    };
  });
}
