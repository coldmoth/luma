import { SETTINGS_SECTION_IDS, settingsSection } from "./settings/sections.mjs";
export const clamp = (v, lo = 0, hi = 100) => Math.max(lo, Math.min(hi, v));
export function deskConfigSnapshot(config) {
  return { deskPages: config?.desk_pages ?? [] };
}

export function groupMastersSnapshot(levels) {
  const groupMastersSupported = levels != null && typeof levels === "object" && !Array.isArray(levels);
  return { groupMasters: groupMastersSupported ? levels : {}, groupMastersSupported };
}

export const FIXTURE_KINDS = ["head", "bar", "profile", "fresnel", "par", "washer", "generic"];
export function fixtureKind(f) {
  if (FIXTURE_KINDS.includes(f.icon)) return f.icon;
  const name = (f.type || "").toLowerCase();
  if (/bar|баттен|линей/.test(name)) return "bar";
  if (/wash.*wall|wall.*wash|панель/.test(name)) return "washer";
  if (/fresnel|френел/.test(name)) return "fresnel";
  if (/profile|профил|ellipsoid|source four/.test(name)) return "profile";
  if (
    f.moves ||
    /moving|beam|head/.test(name) ||
    ((f.params || []).some((p) => /^pan$/i.test(p)) &&
      (f.params || []).some((p) => /^tilt$/i.test(p)))
  )
    return "head";
  if (/par|залив/.test(name)) return "par";
  return "generic";
}
export function supports(f, key, config = {}) {
  if (f.missing) return false;
  const params = f.params || [];
  if (key === "pos")
    return (
      f.moves === true ||
      ["Pan", "Tilt"].every((p) =>
        params.some((v) => v.toLowerCase() === p.toLowerCase()),
      )
    );
  if (key === "color" && f.color === "none") return false;
  if (key === "color" && ["rgb", "cmy"].includes(f.color)) return true;
  const re = {
    dim: /dim|intens/i,
    color: /colorrgb|red|green|blue|cyan|magenta|yellow/i,
    zoom: /^zoom$/i,
    focus: /^focus$/i,
    strobe: /strob|shutter/i,
  }[key];
  if (re && params.some((p) => re.test(p))) return true;
  const map = config.dmx_map?.[f.type];
  if (!map || map.stale || map.unsupported) {
    if (key === "dim") return true;
    if (key === "color") return f.color !== "none";
    return false;
  }
  if (key === "dim") return Number.isInteger(map.dim) && map.dim > 0;
  if (key === "color")
    return ["r", "g", "b"].every((k) => Number.isInteger(map[k]) && map[k] > 0);
  return (map.has || []).includes(key);
}
export function displayValues(state, id) {
  const out = {}, quality = {};
  for (const [key, entry] of Object.entries(state.history?.[id] || {})) {
    out[key] = entry.value;
    quality[key] = entry.quality;
  }
  return {...out, quality, source: Object.values(quality).some(q => ["pending","unconfirmed"].includes(q)) ? "pending"
    : Object.values(quality).includes("last") ? "last"
    : Object.values(quality).includes("confirmed") ? "readback" : "unknown"};
}
export function isLocalScene(scene) {
  return scene.storage === "local" || !scene.exec;
}

export function currentDimmer(state, now = Date.now()) {
  const meta = state.values_meta?.live;
  const expectedSource = state.status?.driver === "artnet" ? "artnet" : "ma2";
  if (meta?.source !== expectedSource || meta.freshness !== "fresh") return null;
  const liveTtlMs = Math.max(6000, Math.round((state.status?.dmx_ttl || 6) * 1000));
  const values = state.selected.map((id) => {
    const entry = state.history?.[id]?.dim;
    return entry?.quality === "confirmed" && now - entry.confirmedAt <= liveTtlMs &&
      Number.isFinite(entry.value) && entry.value >= 0 && entry.value <= 100 &&
      state.live?.[id]?.dim === entry.value ? entry.value : null;
  });
  const distinct = new Set(values.filter((value) => value !== null));
  if (distinct.size > 1) return "mixed";
  return values.includes(null) ? null : values[0] ?? null;
}
export function dimmerSupportCount(state) {
  const fixtures = state.config?.fixtures || [];
  const blockedTypes = state.status?.no_attr?.dim || [];
  return state.selected.filter((id) => {
    const fixture = fixtures.find((f) => f.id === id);
    return fixture && supports(fixture, "dim", state.config) && !blockedTypes.includes(fixture.type);
  }).length;
}
export function fixtureAngle(f, kind, hall = {}) {
  if (Number.isFinite(f.rot)) return f.rot;
  return kind === "bar" && Math.min(f.x, 1-f.x) * (hall.w || 1) < Math.min(f.y, 1-f.y) * (hall.d || 1) ? 90 : 0;
}
export const DEFAULT_HALL = {w: 18, d: 24, stage: "top", stageDepth: 4};
export const CORNER_STAGES = ["top-left", "top-right", "bottom-left", "bottom-right"];
export const WALL_STAGES = ["top", "bottom", "left", "right"];
export const ALL_STAGES = [...WALL_STAGES, ...CORNER_STAGES];
export const STAGE_SHAPES = ["rect", "diagonal", "arc"];

export function isCornerStage(stage) {
  return CORNER_STAGES.includes(stage);
}

export function stageRect(hall = DEFAULT_HALL) {
  const w = hall.w || 18;
  const d = hall.d || 24;
  if (isCornerStage(hall.stage)) {
    const sw = clamp((hall.stageWidth ?? hall.stageDepth ?? 4) / w, 0, 1);
    const sd = clamp((hall.stageDepth || 4) / d, 0, 1);
    const rx = hall.stage.endsWith("right") ? 1 - sw : 0;
    const ry = hall.stage.startsWith("bottom") ? 1 - sd : 0;
    return [rx, ry, sw, sd];
  }
  const horizontal = !["left","right"].includes(hall.stage),
    width = horizontal ? w : d,
    depth = horizontal ? d : w,
    span = clamp((hall.stageWidth ?? width)/width,0,1),
    thick = clamp((hall.stageDepth || 4)/depth,0,1),
    start = (1-span)*(hall.stageOffset ?? .5);
  return horizontal ? [start, hall.stage === "bottom" ? 1-thick : 0, span, thick]
    : [hall.stage === "right" ? 1-thick : 0, start, thick, span];
}

export function stageGeometry(hall = DEFAULT_HALL) {
  const stage = ALL_STAGES.includes(hall?.stage) ? hall.stage : "top";
  const corner = isCornerStage(stage);
  const shape = STAGE_SHAPES.includes(hall?.stageShape)
    ? hall.stageShape
    : corner
      ? "diagonal"
      : "rect";
  const ceilingHeight = Number.isFinite(hall?.ceilingHeight) ? clamp(hall.ceilingHeight, 2, 30) : 6;
  const stageHeight = Number.isFinite(hall?.stageHeight) ? clamp(hall.stageHeight, 0, 3) : 0.8;
  const rect = stageRect({ ...DEFAULT_HALL, ...hall, stage });
  const [rx, ry, rw, rh] = rect;

  let polygon;
  let center;
  let edges = [];

  if (corner) {
    const cx = stage.endsWith("right") ? 1 : 0;
    const cy = stage.startsWith("bottom") ? 1 : 0;
    const ax = stage.endsWith("right") ? 1 - rw : rw;
    const by = stage.startsWith("bottom") ? 1 - rh : rh;
    const C = [cx, cy];
    const A = [ax, cy];
    const B = [cx, by];
    const D = [ax, by];
    if (shape === "diagonal") {
      polygon = [C, A, B];
      center = [(C[0] + A[0] + B[0]) / 3, (C[1] + A[1] + B[1]) / 3];
      edges = [[A, B]];
    } else if (shape === "arc") {
      const steps = 16;
      const arcPts = [];
      for (let i = 0; i <= steps; i++) {
        const theta = (i / steps) * (Math.PI / 2);
        arcPts.push([
          cx + (ax - cx) * Math.cos(theta),
          cy + (by - cy) * Math.sin(theta),
        ]);
      }
      polygon = [C, ...arcPts];
      center = [cx + (ax - cx) * 0.42, cy + (by - cy) * 0.42];
      for (let i = 0; i < arcPts.length - 1; i++) {
        edges.push([arcPts[i], arcPts[i + 1]]);
      }
    } else {
      polygon = [C, A, D, B];
      center = [(C[0] + A[0]) / 2, (C[1] + B[1]) / 2];
      edges = [[A, D], [D, B]];
    }
  } else if (shape === "arc") {
    const steps = 16;
    const arcPts = [];
    if (stage === "top") {
      for (let i = 0; i <= steps; i++) {
        const u = i / steps;
        const bulge = Math.sin(u * Math.PI);
        arcPts.push([rx + rw * (1 - u), ry + rh * (0.68 + 0.32 * bulge)]);
      }
      polygon = [[rx, ry], [rx + rw, ry], ...arcPts];
      center = [rx + rw / 2, ry + rh * 0.48];
    } else if (stage === "bottom") {
      for (let i = 0; i <= steps; i++) {
        const u = i / steps;
        const bulge = Math.sin(u * Math.PI);
        arcPts.push([rx + rw * u, ry + rh * (0.32 - 0.32 * bulge)]);
      }
      polygon = [[rx, ry + rh], ...arcPts, [rx + rw, ry + rh]];
      center = [rx + rw / 2, ry + rh * 0.52];
    } else if (stage === "left") {
      for (let i = 0; i <= steps; i++) {
        const u = i / steps;
        const bulge = Math.sin(u * Math.PI);
        arcPts.push([rx + rw * (0.68 + 0.32 * bulge), ry + rh * u]);
      }
      polygon = [[rx, ry], ...arcPts, [rx, ry + rh]];
      center = [rx + rw * 0.48, ry + rh / 2];
    } else {
      for (let i = 0; i <= steps; i++) {
        const u = i / steps;
        const bulge = Math.sin(u * Math.PI);
        arcPts.push([rx + rw * (0.32 - 0.32 * bulge), ry + rh * (1 - u)]);
      }
      polygon = [[rx + rw, ry], [rx + rw, ry + rh], ...arcPts];
      center = [rx + rw * 0.52, ry + rh / 2];
    }
    for (let i = 0; i < arcPts.length - 1; i++) {
      edges.push([arcPts[i], arcPts[i + 1]]);
    }
  } else if (shape === "diagonal") {
    const bevel = 0.16;
    if (stage === "top") {
      const p1 = [rx + rw, ry + rh * 0.65];
      const p2 = [rx + rw * (1 - bevel), ry + rh];
      const p3 = [rx + rw * bevel, ry + rh];
      const p4 = [rx, ry + rh * 0.65];
      polygon = [[rx, ry], [rx + rw, ry], p1, p2, p3, p4];
      edges = [[p1, p2], [p2, p3], [p3, p4]];
    } else if (stage === "bottom") {
      const p1 = [rx, ry + rh * 0.35];
      const p2 = [rx + rw * bevel, ry];
      const p3 = [rx + rw * (1 - bevel), ry];
      const p4 = [rx + rw, ry + rh * 0.35];
      polygon = [[rx, ry + rh], p1, p2, p3, p4, [rx + rw, ry + rh]];
      edges = [[p1, p2], [p2, p3], [p3, p4]];
    } else if (stage === "left") {
      const p1 = [rx + rw * 0.65, ry];
      const p2 = [rx + rw, ry + rh * bevel];
      const p3 = [rx + rw, ry + rh * (1 - bevel)];
      const p4 = [rx + rw * 0.65, ry + rh];
      polygon = [[rx, ry], p1, p2, p3, p4, [rx, ry + rh]];
      edges = [[p1, p2], [p2, p3], [p3, p4]];
    } else {
      const p1 = [rx + rw * 0.35, ry + rh];
      const p2 = [rx, ry + rh * (1 - bevel)];
      const p3 = [rx, ry + rh * bevel];
      const p4 = [rx + rw * 0.35, ry];
      polygon = [[rx + rw, ry], [rx + rw, ry + rh], p1, p2, p3, p4];
      edges = [[p1, p2], [p2, p3], [p3, p4]];
    }
    center = [rx + rw / 2, ry + rh / 2];
  } else {
    polygon = [[rx, ry], [rx + rw, ry], [rx + rw, ry + rh], [rx, ry + rh]];
    center = [rx + rw / 2, ry + rh / 2];
    if (stage === "top") {
      edges = [[[rx, ry + rh], [rx + rw, ry + rh]]];
      if (rx > 0) edges.push([[rx, ry], [rx, ry + rh]]);
      if (rx + rw < 1) edges.push([[rx + rw, ry], [rx + rw, ry + rh]]);
    } else if (stage === "bottom") {
      edges = [[[rx, ry], [rx + rw, ry]]];
      if (rx > 0) edges.push([[rx, ry], [rx, ry + rh]]);
      if (rx + rw < 1) edges.push([[rx + rw, ry], [rx + rw, ry + rh]]);
    } else if (stage === "left") {
      edges = [[[rx + rw, ry], [rx + rw, ry + rh]]];
      if (ry > 0) edges.push([[rx, ry], [rx + rw, ry]]);
      if (ry + rh < 1) edges.push([[rx, ry + rh], [rx + rw, ry + rh]]);
    } else {
      edges = [[[rx, ry], [rx, ry + rh]]];
      if (ry > 0) edges.push([[rx, ry], [rx + rw, ry]]);
      if (ry + rh < 1) edges.push([[rx, ry + rh], [rx + rw, ry + rh]]);
    }
  }

  return {
    stage,
    isCorner: corner,
    shape,
    rect,
    polygon,
    center,
    edges,
    ceilingHeight,
    stageHeight,
  };
}

export function polygonSvgPath(points, projectFn, zOffset = 0) {
  if (!points?.length) return "";
  return (
    points
      .map(([x, y], i) => {
        const [px, py] = projectFn(x, y);
        return `${i === 0 ? "M" : "L"}${(px).toFixed(2)},${(py - zOffset).toFixed(2)}`;
      })
      .join(" ") + " Z"
  );
}
export function commonValue(values, key) {
  if (!values.length) return null;
  const vs = values.map((v) => v[key] ?? null);
  if (vs.every((v) => v === null)) return null;
  return vs.every((v) => JSON.stringify(v) === JSON.stringify(vs[0]))
    ? vs[0]
    : "mixed";
}
export function blackoutKey(phase, armedAt, now) {
  if (phase === "active") return { armedAt: null, send: true };
  if (phase !== "idle") return { armedAt: null, send: false };
  if (armedAt !== null && now - armedAt <= 600 && now >= armedAt)
    return { armedAt: null, send: true };
  return { armedAt: now, send: false };
}
export function hexToRGB(hex) {
  return [1, 3, 5].map(
    (i) => Math.round((parseInt(hex.slice(i, i + 2), 16) / 255) * 1000) / 10,
  );
}
export function visibleLitColor(rgb, fallback = "#ede8ff") {
  return !Array.isArray(rgb) || rgb.length < 3 || Math.max(rgb[0] || 0, rgb[1] || 0, rgb[2] || 0) < 8 ? fallback : rgbToHex(rgb);
}

export function rgbToHex(rgb) {
  return (
    "#" +
    rgb
      .map((n) =>
        Math.round(clamp(n) * 2.55)
          .toString(16)
          .padStart(2, "0"),
      )
      .join("")
  );
}
export function hsvToHex(h, s, v) {
  const c = ((v / 100) * s) / 100,
    x = c * (1 - Math.abs(((h / 60) % 2) - 1)),
    m = v / 100 - c;
  const p =
    h < 60
      ? [c, x, 0]
      : h < 120
        ? [x, c, 0]
        : h < 180
          ? [0, c, x]
          : h < 240
            ? [0, x, c]
            : h < 300
              ? [x, 0, c]
              : [c, 0, x];
  return rgbToHex(p.map((n) => (n + m) * 100));
}
export function hexToHSV(hex) {
  const [r, g, b] = hexToRGB(hex).map((v) => v / 100),
    max = Math.max(r, g, b),
    min = Math.min(r, g, b),
    d = max - min;
  let h =
    d === 0
      ? 0
      : max === r
        ? 60 * (((g - b) / d) % 6)
        : max === g
          ? 60 * ((b - r) / d + 2)
          : 60 * ((r - g) / d + 4);
  return [
    Math.round((h + 360) % 360),
    Math.round(max === 0 ? 0 : (d / max) * 100),
    Math.round(max * 100),
  ];
}
export function project(x, y, top, hall) {
  if (hall) {
    const ratio = hall.w/hall.d, h = Math.min(380,720/ratio), w = h*ratio;
    return [470+(x-.5)*w*(top?1:.72+y*.28),280+(y-.5)*h];
  }
  return top
    ? [110 + x * 720, 90 + y * 380]
    : [470 + (x - 0.5) * (510 + y * 290), 90 + y * 380];
}
// Bounds cover the room wall, rotated fixture bodies and ID labels, in SVG units.
export function stageViewBox(hall, top, fixtures = []) {
  const p = (x,y) => project(x,y,top,hall);
  const points = [[0,0],[1,0],[1,1],[0,1]].map(([x,y])=>p(x,y));
  const ceilPx = Math.round(clamp((hall?.ceilingHeight ?? 6) * 7, 24, 96));
  if (!top) points.push(...[p(0,0),p(1,0)].map(([x,y])=>[x,y-ceilPx]));
  for (const f of fixtures) {
    const [x,y]=p(f.x,f.y);
    points.push([x-23,y-23],[x+23,y+31]);
  }
  const xs=points.map(p=>p[0]),ys=points.map(p=>p[1]),pad=14;
  return [Math.min(...xs)-pad,Math.min(...ys)-pad,Math.max(...xs)-Math.min(...xs)+pad*2,Math.max(...ys)-Math.min(...ys)+pad*2].join(' ');
}
export function inspectorLimits(viewport, sidebar = 0) {
  const max = Math.max(120, Math.min(980, viewport * 0.68, viewport - sidebar - 360));
  return {min:Math.min(280,max),max};
}
export function headBeamGeometry(sx, sy, tx, ty, options = {}) {
  const dx = tx - sx;
  const dy = ty - sy;
  const length = Math.hypot(dx, dy);
  if (!Number.isFinite(length) || length < 1) return null;
  const ux = dx / length;
  const uy = dy / length;
  const nx = -uy;
  const ny = ux;
  const r0 = options.startHalf ?? 3.5;
  const baseR1 = options.endHalf ?? clamp(length * 0.24, 18, 24);
  const r1 = Math.min(baseR1, Math.max(r0 + 2, length * 0.65));
  const bulge = r1 * 0.55;
  const s1x = sx + nx * r0;
  const s1y = sy + ny * r0;
  const s2x = sx - nx * r0;
  const s2y = sy - ny * r0;
  const e1x = tx + nx * r1;
  const e1y = ty + ny * r1;
  const e2x = tx - nx * r1;
  const e2y = ty - ny * r1;
  const cx = tx + ux * bulge;
  const cy = ty + uy * bulge;
  const rnd = (n) => Math.round(n * 100) / 100;
  return {
    d: `M ${rnd(s1x)} ${rnd(s1y)} L ${rnd(e1x)} ${rnd(e1y)} Q ${rnd(cx)} ${rnd(cy)} ${rnd(e2x)} ${rnd(e2y)} L ${rnd(s2x)} ${rnd(s2y)} Z`,
    length,
    ux,
    uy,
    nx,
    ny,
    r0,
    r1,
    grad: {
      x1: rnd(sx),
      y1: rnd(sy),
      x2: rnd(tx + ux * bulge * 0.65),
      y2: rnd(ty + uy * bulge * 0.65),
    },
  };
}
export function unproject(x, y, top, hall) {
  if (hall) {
    const ratio = hall.w/hall.d, h = Math.min(380,720/ratio), w = h*ratio,
      ny=clamp(.5+(y-280)/h,0,1);
    return [clamp(.5+(x-470)/(w*(top?1:.72+ny*.28)),0,1),ny];
  }
  const ny = clamp((y - 90) / 380, 0, 1);
  return [
    clamp(top ? (x - 110) / 720 : 0.5 + (x - 470) / (510 + ny * 290), 0, 1),
    ny,
  ];
}
export function sceneActive(state, id) {
  return state.running_meta?.[id]?.freshness === "fresh" &&
    typeof state.running?.[id] === "boolean"
    ? state.running[id]
    : null;
}

export function sceneRunning(state, id) {
  const confirmed = sceneActive(state, id);
  if (confirmed !== null) return confirmed;
  return state.panel_running?.[id] === true ? true : null;
}

export function activeCues(state) {
  return (state.config?.scenes || []).filter(({ id }) => {
    const running = sceneRunning(state, id);
    return (
      running === true ||
      (running !== false && (state.faders?.[id] ?? 0) > 0) ||
      (state.flashing || []).includes(id)
    );
  });
}

export function effectSmoothness(effect) {
  const pulse = effect.type === "beat_pulse" ||
    (effect.type === "dimmer_wave" && (effect.waveform ?? effect.shape) === "pulse");
  return effect.smoothness ?? (pulse ? 0 : 100);
}

export function sceneRunningSource(state, id) {
  if (sceneActive(state, id) !== null) {
    return state.running_meta?.[id]?.source === "artnet" || state.status?.driver === "artnet"
      ? "artnet"
      : "ma2";
  }
  if (state.panel_running?.[id] === true) return "panel";
  return "unknown";
}

export const FOCUS_MARKER_ICONS = ["target", "piano", "mic", "person", "podium"];
export const FOCUS_MARKER_COLORS = [
  "#f59e0b",
  "#a78bfa",
  "#38bdf8",
  "#34d399",
  "#fb7185",
  "#f97316",
];

export function calibratedHeadIds(marker, fixtures = [], config = {}) {
  const cals = marker?.calibrations || {};
  return fixtures
    .filter((f) => !f.missing && supports(f, "pos", config) && Object.hasOwn(cals, String(f.id)))
    .map((f) => f.id);
}

export function markerPointsForFixture(markers = [], fixtureId, { excludeMarkerId = null } = {}) {
  const key = String(fixtureId);
  const pts = [];
  for (const m of markers || []) {
    if (excludeMarkerId != null && m.id === excludeMarkerId) continue;
    const cal = m?.calibrations?.[key];
    if (cal && Number.isFinite(cal.pan) && Number.isFinite(cal.tilt)) {
      pts.push({
        id: m.id,
        x: Number(m.x),
        y: Number(m.y),
        pan: Number(cal.pan),
        tilt: Number(cal.tilt),
        zoom: Number.isFinite(cal.zoom) ? Number(cal.zoom) : null,
        focus: Number.isFinite(cal.focus) ? Number(cal.focus) : null,
      });
    }
  }
  return pts;
}

function dedupFocusPoints(points) {
  const unique = [];
  for (const pt of points || []) {
    const idx = unique.findIndex((u) => Math.hypot(u.x - pt.x, u.y - pt.y) < 1e-7);
    if (idx >= 0) unique[idx] = pt;
    else unique.push(pt);
  }
  return unique;
}

export function hasNonCollinearPoints(points) {
  const pts = dedupFocusPoints(points);
  const n = pts.length;
  if (n < 3) return false;
  for (let i = 0; i < n - 2; i++) {
    const { x: x0, y: y0 } = pts[i];
    for (let j = i + 1; j < n - 1; j++) {
      const dx1 = pts[j].x - x0;
      const dy1 = pts[j].y - y0;
      for (let k = j + 1; k < n; k++) {
        if (Math.abs(dx1 * (pts[k].y - y0) - dy1 * (pts[k].x - x0)) > 1e-6) return true;
      }
    }
  }
  return false;
}

function inCircumcircle2D(px, py, ax, ay, bx, by, cx, cy) {
  if ((bx - ax) * (cy - ay) - (by - ay) * (cx - ax) < 0) {
    [bx, by, cx, cy] = [cx, cy, bx, by];
  }
  const adx = ax - px, ady = ay - py;
  const bdx = bx - px, bdy = by - py;
  const cdx = cx - px, cdy = cy - py;
  const det =
    (adx * adx + ady * ady) * (bdx * cdy - bdy * cdx) -
    (bdx * bdx + bdy * bdy) * (adx * cdy - ady * cdx) +
    (cdx * cdx + cdy * cdy) * (adx * bdy - ady * bdx);
  return det > 1e-12;
}

function delaunayEdges2D(pts) {
  const n = pts.length;
  if (n < 3) return [];
  const xs = pts.map((p) => p.x), ys = pts.map((p) => p.y);
  const minX = Math.min(...xs), maxX = Math.max(...xs);
  const minY = Math.min(...ys), maxY = Math.max(...ys);
  const dmax = Math.max(maxX - minX, maxY - minY, 1);
  const midX = (minX + maxX) * 0.5, midY = (minY + maxY) * 0.5;
  const coords = [
    ...pts.map((p) => [p.x, p.y]),
    [midX - 20 * dmax, midY - dmax],
    [midX, midY + 20 * dmax],
    [midX + 20 * dmax, midY - dmax],
  ];
  let triangles = [[n, n + 1, n + 2]];
  for (let p = 0; p < n; p++) {
    const [px, py] = coords[p];
    const bad = [];
    for (const tri of triangles) {
      const [ax, ay] = coords[tri[0]];
      const [bx, by] = coords[tri[1]];
      const [cx, cy] = coords[tri[2]];
      if (inCircumcircle2D(px, py, ax, ay, bx, by, cx, cy)) bad.push(tri);
    }
    const edgeCounts = new Map();
    const edgeDir = new Map();
    for (const [i, j, k] of bad) {
      for (const [u, v] of [[i, j], [j, k], [k, i]]) {
        const key = u < v ? `${u}:${v}` : `${v}:${u}`;
        edgeCounts.set(key, (edgeCounts.get(key) || 0) + 1);
        edgeDir.set(key, [u, v]);
      }
    }
    const badSet = new Set(bad);
    triangles = triangles.filter((t) => !badSet.has(t));
    for (const [key, count] of edgeCounts) {
      if (count === 1) {
        const [u, v] = edgeDir.get(key);
        triangles.push([u, v, p]);
      }
    }
  }
  const seen = new Set();
  const edges = [];
  for (const [i, j, k] of triangles) {
    if (i >= n || j >= n || k >= n) continue;
    const [ax, ay] = coords[i], [bx, by] = coords[j], [cx, cy] = coords[k];
    if (Math.abs((bx - ax) * (cy - ay) - (by - ay) * (cx - ax)) <= 1e-12) continue;
    for (const [u, v] of [[i, j], [j, k], [k, i]]) {
      const key = u < v ? `${u}:${v}` : `${v}:${u}`;
      if (!seen.has(key)) {
        seen.add(key);
        edges.push([u, v]);
      }
    }
  }
  return edges;
}

export function headFollowInfo(markers = [], fixtureId) {
  const pts = dedupFocusPoints(markerPointsForFixture(markers, fixtureId));
  const ready = hasNonCollinearPoints(pts);
  let panWrapWarning = false;
  if (ready) {
    for (const [u, v] of delaunayEdges2D(pts)) {
      if (Math.abs(pts[u].pan - pts[v].pan) > 180) {
        panWrapWarning = true;
        break;
      }
    }
  }
  return { count: pts.length, ready, panWrapWarning };
}

export function followReadyHeads(markers = [], fixtures = [], config = {}) {
  const readyIds = [];
  const panWrapIds = [];
  for (const f of fixtures || []) {
    if (f.missing || !supports(f, "pos", config)) continue;
    const info = headFollowInfo(markers, f.id);
    if (info.ready) {
      readyIds.push(f.id);
      if (info.panWrapWarning) panWrapIds.push(f.id);
    }
  }
  return { readyIds, panWrapIds };
}

export function resolveFollowTargets(selectedIds = [], markers = [], fixtures = [], config = {}) {
  const { readyIds, panWrapIds } = followReadyHeads(markers, fixtures, config);
  const readySet = new Set(readyIds);
  const selectedReady = (selectedIds || []).filter((id) => readySet.has(id));
  const ids = selectedReady.length > 0 ? selectedReady : readyIds;
  const wrapSet = new Set(panWrapIds);
  return {
    ids,
    allReadyIds: readyIds,
    panWrapIds: ids.filter((id) => wrapSet.has(id)),
  };
}

// --- Smart Guides, Alignment, Distribution, Line-up & Truss Layout ---

export function projectPointToSegment(px, py, x1, y1, x2, y2) {
  const dx = x2 - x1;
  const dy = y2 - y1;
  const lenSq = dx * dx + dy * dy;
  if (lenSq < 1e-12) return { x: x1, y: y1, t: 0, dist: Math.hypot(px - x1, py - y1) };
  const t = clamp(((px - x1) * dx + (py - y1) * dy) / lenSq, 0, 1);
  const x = x1 + t * dx;
  const y = y1 + t * dy;
  return { x, y, t, dist: Math.hypot(px - x, py - y) };
}

export function trussAngleDeg(truss, hall = DEFAULT_HALL) {
  const w = hall?.w || 18;
  const d = hall?.d || 24;
  const rad = Math.atan2((truss.y2 - truss.y1) * d, (truss.x2 - truss.x1) * w);
  const deg = ((rad * 180) / Math.PI + 360) % 360;
  return Math.round(deg * 10) / 10;
}

export function computeSnap({
  x,
  y,
  movingIds = [],
  fixtures = [],
  trusses = [],
  hall = DEFAULT_HALL,
  tolX = 0.014,
  tolY = 0.014,
}) {
  const movingSet = new Set(movingIds);
  const others = (fixtures || []).filter(
    (f) => !movingSet.has(f.id) && Number.isFinite(f.x) && Number.isFinite(f.y),
  );
  const geom = stageGeometry(hall);
  const guides = [];

  // 1. Axis snap candidates for X and Y
  let bestX = null; // { value, dist, guide }
  let bestY = null; // { value, dist, guide }

  const considerX = (value, guide, priority = 0) => {
    const dist = Math.abs(x - value);
    if (dist > tolX) return;
    if (!bestX || dist < bestX.dist - 1e-6 || (Math.abs(dist - bestX.dist) <= 1e-6 && priority > bestX.priority)) {
      bestX = { value, dist, guide, priority };
    }
  };
  const considerY = (value, guide, priority = 0) => {
    const dist = Math.abs(y - value);
    if (dist > tolY) return;
    if (!bestY || dist < bestY.dist - 1e-6 || (Math.abs(dist - bestY.dist) <= 1e-6 && priority > bestY.priority)) {
      bestY = { value, dist, guide, priority };
    }
  };

  // Room center
  considerX(0.5, { kind: "v", source: "center", x1: 0.5, y1: 0, x2: 0.5, y2: 1 }, 1);
  considerY(0.5, { kind: "h", source: "center", x1: 0, y1: 0.5, x2: 1, y2: 0.5 }, 1);

  // Stage center
  considerX(geom.center[0], { kind: "v", source: "stage", x1: geom.center[0], y1: 0, x2: geom.center[0], y2: 1 }, 1);
  considerY(geom.center[1], { kind: "h", source: "stage", x1: 0, y1: geom.center[1], x2: 1, y2: geom.center[1] }, 1);

  // Other fixtures X / Y
  for (const f of others) {
    considerX(f.x, { kind: "v", source: "fixture", x1: f.x, y1: Math.min(f.y, y), x2: f.x, y2: Math.max(f.y, y) }, 2);
    considerY(f.y, { kind: "h", source: "fixture", x1: Math.min(f.x, x), y1: f.y, x2: Math.max(f.x, x), y2: f.y }, 2);
  }

  // Equal spacing along rows (same Y) and columns (same X) for 3+ fixtures
  const rowPeers = others
    .filter((f) => Math.abs(f.y - (bestY ? bestY.value : y)) <= tolY * 1.25)
    .sort((a, b) => a.x - b.x);
  if (rowPeers.length >= 2) {
    for (let i = 0; i < rowPeers.length - 1; i++) {
      const a = rowPeers[i];
      const b = rowPeers[i + 1];
      const gap = b.x - a.x;
      if (gap < tolX * 1.5) continue;
      const rowY = bestY ? bestY.value : (a.y + b.y) / 2;
      const targets = [
        { val: a.x - gap, seg: [[a.x - gap, rowY], [a.x, rowY], [b.x, rowY]] },
        { val: b.x + gap, seg: [[a.x, rowY], [b.x, rowY], [b.x + gap, rowY]] },
        { val: (a.x + b.x) / 2, seg: [[a.x, rowY], [(a.x + b.x) / 2, rowY], [b.x, rowY]] },
      ];
      for (const item of targets) {
        if (item.val < 0 || item.val > 1) continue;
        considerX(
          item.val,
          { kind: "spacing", axis: "x", source: "spacing", x1: item.seg[0][0], y1: rowY, x2: item.seg[2][0], y2: rowY, midX: item.seg[1][0], midY: rowY },
          1.5,
        );
      }
    }
  }

  const colPeers = others
    .filter((f) => Math.abs(f.x - (bestX ? bestX.value : x)) <= tolX * 1.25)
    .sort((a, b) => a.y - b.y);
  if (colPeers.length >= 2) {
    for (let i = 0; i < colPeers.length - 1; i++) {
      const a = colPeers[i];
      const b = colPeers[i + 1];
      const gap = b.y - a.y;
      if (gap < tolY * 1.5) continue;
      const colX = bestX ? bestX.value : (a.x + b.x) / 2;
      const targets = [
        { val: a.y - gap, seg: [[colX, a.y - gap], [colX, a.y], [colX, b.y]] },
        { val: b.y + gap, seg: [[colX, a.y], [colX, b.y], [colX, b.y + gap]] },
        { val: (a.y + b.y) / 2, seg: [[colX, a.y], [colX, (a.y + b.y) / 2], [colX, b.y]] },
      ];
      for (const item of targets) {
        if (item.val < 0 || item.val > 1) continue;
        considerY(
          item.val,
          { kind: "spacing", axis: "y", source: "spacing", x1: colX, y1: item.seg[0][1], x2: colX, y2: item.seg[2][1], midX: colX, midY: item.seg[1][1] },
          1.5,
        );
      }
    }
  }

  // 2. Segment snaps: trusses + stage edges (including diagonal edges)
  let bestSeg = null; // { x, y, t, normDist, guide, priority, truss }
  const considerSeg = (x1, y1, x2, y2, source, priority, truss = null) => {
    const proj = projectPointToSegment(x, y, x1, y1, x2, y2);
    const normDist = Math.hypot((proj.x - x) / tolX, (proj.y - y) / tolY);
    if (normDist > 1) return;
    if (!bestSeg || normDist < bestSeg.normDist - 1e-6 || (Math.abs(normDist - bestSeg.normDist) <= 1e-6 && priority > bestSeg.priority)) {
      bestSeg = {
        x: proj.x,
        y: proj.y,
        t: proj.t,
        normDist,
        priority,
        truss,
        guide: { kind: "segment", source, x1, y1, x2, y2 },
      };
    }
  };

  for (const tr of trusses || []) {
    if (Number.isFinite(tr.x1) && Number.isFinite(tr.y1) && Number.isFinite(tr.x2) && Number.isFinite(tr.y2)) {
      considerSeg(tr.x1, tr.y1, tr.x2, tr.y2, "truss", 3, tr);
    }
  }
  for (const [[ex1, ey1], [ex2, ey2]] of geom.edges) {
    considerSeg(ex1, ey1, ex2, ey2, "stage", 2);
  }

  let sx = bestX ? bestX.value : x;
  let sy = bestY ? bestY.value : y;
  let snappedTruss = null;

  if (bestSeg) {
    const segDx = Math.abs(bestSeg.guide.x2 - bestSeg.guide.x1);
    const segDy = Math.abs(bestSeg.guide.y2 - bestSeg.guide.y1);
    const isHorizSeg = segDy < 1e-5;
    const isVertSeg = segDx < 1e-5;
    if (isHorizSeg) {
      if (!bestY || bestSeg.normDist <= bestY.dist / tolY) {
        sy = bestSeg.y;
        bestY = { value: sy, dist: Math.abs(y - sy), guide: bestSeg.guide, priority: bestSeg.priority };
        if (bestSeg.truss) {
          const pFinal = projectPointToSegment(sx, sy, bestSeg.truss.x1, bestSeg.truss.y1, bestSeg.truss.x2, bestSeg.truss.y2);
          if (Math.abs(pFinal.y - sy) < 1e-4 && Math.abs(pFinal.x - sx) < 1e-4) {
            snappedTruss = {
              id: bestSeg.truss.id,
              t: Number(clamp(pFinal.t, 0, 1).toFixed(5)),
              z: Number.isFinite(bestSeg.truss.z) ? bestSeg.truss.z : null,
            };
          }
        }
      }
    } else if (isVertSeg) {
      if (!bestX || bestSeg.normDist <= bestX.dist / tolX) {
        sx = bestSeg.x;
        bestX = { value: sx, dist: Math.abs(x - sx), guide: bestSeg.guide, priority: bestSeg.priority };
        if (bestSeg.truss) {
          const pFinal = projectPointToSegment(sx, sy, bestSeg.truss.x1, bestSeg.truss.y1, bestSeg.truss.x2, bestSeg.truss.y2);
          if (Math.abs(pFinal.x - sx) < 1e-4 && Math.abs(pFinal.y - sy) < 1e-4) {
            snappedTruss = {
              id: bestSeg.truss.id,
              t: Number(clamp(pFinal.t, 0, 1).toFixed(5)),
              z: Number.isFinite(bestSeg.truss.z) ? bestSeg.truss.z : null,
            };
          }
        }
      }
    } else {
      // Diagonal segment (e.g. diagonal truss or corner stage edge): snap directly onto segment
      sx = bestSeg.x;
      sy = bestSeg.y;
      bestX = null;
      bestY = null;
      guides.push(bestSeg.guide);
      if (bestSeg.truss) {
        snappedTruss = {
          id: bestSeg.truss.id,
          t: Number(clamp(bestSeg.t, 0, 1).toFixed(5)),
          z: Number.isFinite(bestSeg.truss.z) ? bestSeg.truss.z : null,
        };
      }
    }
  }

  if (bestX) {
    const g = { ...bestX.guide };
    if (g.kind === "v" && g.source === "fixture") {
      g.y1 = Math.min(g.y1, sy);
      g.y2 = Math.max(g.y2, sy);
    }
    guides.push(g);
  }
  if (bestY) {
    const g = { ...bestY.guide };
    if (g.kind === "h" && g.source === "fixture") {
      g.x1 = Math.min(g.x1, sx);
      g.x2 = Math.max(g.x2, sx);
    }
    guides.push(g);
  }

  return {
    x: clamp(Number(sx.toFixed(5)), 0, 1),
    y: clamp(Number(sy.toFixed(5)), 0, 1),
    guides,
    snappedTruss,
  };
}

export function alignFixtures(items, mode) {
  if (!items || items.length < 2) return items || [];
  if (mode === "horizontal") {
    const avgY = clamp(items.reduce((acc, f) => acc + f.y, 0) / items.length, 0, 1);
    return items.map((f) => ({ ...f, y: Number(avgY.toFixed(5)), truss_id: null, truss_t: null }));
  }
  if (mode === "vertical") {
    const avgX = clamp(items.reduce((acc, f) => acc + f.x, 0) / items.length, 0, 1);
    return items.map((f) => ({ ...f, x: Number(avgX.toFixed(5)), truss_id: null, truss_t: null }));
  }
  return items;
}

export function distributeFixtures(items, axis) {
  if (!items || items.length < 3) return items || [];
  const key = axis === "vertical" ? "y" : "x";
  const sorted = [...items].sort((a, b) => a[key] - b[key] || a.id - b.id);
  const start = sorted[0][key];
  const end = sorted[sorted.length - 1][key];
  const byId = new Map();
  sorted.forEach((f, idx) => {
    const val = start + ((end - start) * idx) / (sorted.length - 1);
    byId.set(f.id, { ...f, [key]: Number(clamp(val, 0, 1).toFixed(5)), truss_id: null, truss_t: null });
  });
  return items.map((f) => byId.get(f.id));
}

export function lineUpFixtures(items, hall = DEFAULT_HALL) {
  if (!items || items.length < 2) return items || [];
  const w = hall?.w || 18;
  const d = hall?.d || 24;
  // Find the two farthest fixtures A and B
  let bestA = items[0];
  let bestB = items[1];
  let maxDist = -1;
  for (let i = 0; i < items.length; i++) {
    for (let j = i + 1; j < items.length; j++) {
      const dist = Math.hypot((items[j].x - items[i].x) * w, (items[j].y - items[i].y) * d);
      if (dist > maxDist) {
        maxDist = dist;
        bestA = items[i];
        bestB = items[j];
      }
    }
  }
  if (maxDist < 1e-6) return items;
  // Normalize direction left-to-right (or top-to-bottom if vertical) for stability
  if (bestA.x > bestB.x + 1e-6 || (Math.abs(bestA.x - bestB.x) <= 1e-6 && bestA.y > bestB.y)) {
    [bestA, bestB] = [bestB, bestA];
  }
  const vx = bestB.x - bestA.x;
  const vy = bestB.y - bestA.y;
  const lenSq = vx * vx + vy * vy;
  const ordered = [...items].sort((a, b) => {
    const ta = ((a.x - bestA.x) * vx + (a.y - bestA.y) * vy) / lenSq;
    const tb = ((b.x - bestA.x) * vx + (b.y - bestA.y) * vy) / lenSq;
    return ta - tb || a.id - b.id;
  });
  const byId = new Map();
  ordered.forEach((f, idx) => {
    const t = ordered.length === 1 ? 0.5 : idx / (ordered.length - 1);
    byId.set(f.id, {
      ...f,
      x: Number(clamp(bestA.x + vx * t, 0, 1).toFixed(5)),
      y: Number(clamp(bestA.y + vy * t, 0, 1).toFixed(5)),
      truss_id: null,
      truss_t: null,
    });
  });
  return items.map((f) => byId.get(f.id));
}

export function placeFixturesOnTruss(items, truss, { applyZ = true, applyAngle = false, hall = DEFAULT_HALL } = {}) {
  if (!items?.length || !truss) return items || [];
  const vx = truss.x2 - truss.x1;
  const vy = truss.y2 - truss.y1;
  const lenSq = vx * vx + vy * vy;
  const ordered = [...items].sort((a, b) => {
    const ta = lenSq > 1e-10 ? ((a.x - truss.x1) * vx + (a.y - truss.y1) * vy) / lenSq : 0;
    const tb = lenSq > 1e-10 ? ((b.x - truss.x1) * vx + (b.y - truss.y1) * vy) / lenSq : 0;
    return ta - tb || a.id - b.id;
  });
  const angle = applyAngle ? trussAngleDeg(truss, hall) : undefined;
  const byId = new Map();
  ordered.forEach((f, idx) => {
    const t = ordered.length === 1 ? 0.5 : idx / (ordered.length - 1);
    const next = {
      ...f,
      x: Number(clamp(truss.x1 + vx * t, 0, 1).toFixed(5)),
      y: Number(clamp(truss.y1 + vy * t, 0, 1).toFixed(5)),
      truss_id: truss.id,
      truss_t: Number(t.toFixed(5)),
    };
    if (applyZ && Number.isFinite(truss.z)) {
      next.z = truss.z;
    }
    if (applyAngle && angle !== undefined) {
      next.rot = angle;
    }
    byId.set(f.id, next);
  });
  return items.map((f) => byId.get(f.id));
}

export function bindFixtureToTruss(fixture, truss) {
  if (!fixture || !truss) return null;
  const proj = projectPointToSegment(
    fixture.x ?? 0.5,
    fixture.y ?? 0.5,
    truss.x1,
    truss.y1,
    truss.x2,
    truss.y2,
  );
  const patch = {
    id: fixture.id,
    x: Number(clamp(proj.x, 0, 1).toFixed(5)),
    y: Number(clamp(proj.y, 0, 1).toFixed(5)),
    truss_id: truss.id,
    truss_t: Number(clamp(proj.t, 0, 1).toFixed(5)),
  };
  if (Number.isFinite(truss.z)) {
    patch.z = truss.z;
  }
  return patch;
}

export function applyTrussToFixtures(fixtures, truss) {
  if (!truss) return fixtures || [];
  const hasZ = Number.isFinite(truss.z);
  return (fixtures || []).map((f) => {
    if (f.truss_id !== truss.id) return f;
    const t = clamp(Number.isFinite(f.truss_t) ? f.truss_t : 0.5, 0, 1);
    return {
      ...f,
      x: Number(clamp(truss.x1 + (truss.x2 - truss.x1) * t, 0, 1).toFixed(5)),
      y: Number(clamp(truss.y1 + (truss.y2 - truss.y1) * t, 0, 1).toFixed(5)),
      ...(hasZ ? { z: truss.z } : {}),
    };
  });
}

// --- Pure-SVG 3D Orbit Camera Projection & Ray-Plane Unprojection ---

export const DEFAULT_CAMERA_3D = { yaw: -22, pitch: 38 };
export const TOP_CAMERA = { yaw: 0, pitch: 90 };

function cameraParams3D(camera, hall) {
  const w = hall?.w || 18;
  const d = hall?.d || 24;
  const ceilH = Number.isFinite(hall?.ceilingHeight) ? clamp(hall.ceilingHeight, 2, 30) : 6;
  const yaw = Number.isFinite(camera?.yaw) ? camera.yaw : DEFAULT_CAMERA_3D.yaw;
  const pitch = clamp(Number.isFinite(camera?.pitch) ? camera.pitch : DEFAULT_CAMERA_3D.pitch, 8, 90);
  const yawRad = (yaw * Math.PI) / 180;
  const pitchRad = (pitch * Math.PI) / 180;
  const cy = Math.cos(yawRad);
  const sy = Math.sin(yawRad);
  const cp = Math.cos(pitchRad);
  const sp = Math.sin(pitchRad);
  const s0 = Math.min(380 / d, 720 / w);
  const dist = 2.4 * Math.hypot(w, d, ceilH);
  const persp = pitch >= 89.5 ? 0 : clamp((89.5 - pitch) / 12, 0, 1);
  return { w, d, ceilH, yaw, pitch, cy, sy, cp, sp, s0, dist, persp };
}

export function cameraDirection3D(camera = DEFAULT_CAMERA_3D) {
  const yaw = Number.isFinite(camera?.yaw) ? camera.yaw : DEFAULT_CAMERA_3D.yaw;
  const pitch = clamp(Number.isFinite(camera?.pitch) ? camera.pitch : DEFAULT_CAMERA_3D.pitch, 8, 90);
  const yawRad = (yaw * Math.PI) / 180;
  const pitchRad = (pitch * Math.PI) / 180;
  const cp = Math.cos(pitchRad);
  const sp = Math.sin(pitchRad);
  return [cp * Math.sin(yawRad), cp * Math.cos(yawRad), sp];
}

export function project3D(x, y, z = 0, camera = DEFAULT_CAMERA_3D, hall = DEFAULT_HALL) {
  const { w, d, cy, sy, cp, sp, s0, dist, persp } = cameraParams3D(camera, hall);
  const wx = (x - 0.5) * w;
  const wy = (y - 0.5) * d;
  const wz = Number.isFinite(z) ? z : 0;
  const rx = wx * cy - wy * sy;
  const ry = wx * sy + wy * cy;
  const rz = wz;
  const vx = rx;
  const vy = ry * sp - rz * cp;
  const vz = -ry * cp - rz * sp;
  const k = persp === 0 ? 1 : dist / Math.max(dist * 0.25, dist + persp * vz);
  return [470 + vx * s0 * k, 280 + vy * s0 * k, vz];
}

export function unproject3D(svgX, svgY, zPlane = 0, camera = DEFAULT_CAMERA_3D, hall = DEFAULT_HALL) {
  const { w, d, cy, sy, cp, sp, s0, dist, persp } = cameraParams3D(camera, hall);
  const rz = Number.isFinite(zPlane) ? zPlane : 0;
  const ux = (svgX - 470) / s0;
  const uy = (svgY - 280) / s0;
  let rx, ry;
  if (persp === 0) {
    ry = (uy + rz * cp) / Math.max(1e-6, sp);
    rx = ux;
  } else {
    const denom = dist * sp + uy * persp * cp;
    if (Math.abs(denom) < 1e-6) {
      return [0.5, 0.5];
    }
    ry = (uy * (dist - persp * rz * sp) + dist * rz * cp) / denom;
    const vz = -ry * cp - rz * sp;
    const k = dist / Math.max(dist * 0.25, dist + persp * vz);
    rx = ux / k;
  }
  const wx = rx * cy + ry * sy;
  const wy = -rx * sy + ry * cy;
  return [clamp(0.5 + wx / w, 0, 1), clamp(0.5 + wy / d, 0, 1)];
}

export function stageViewBox3D(hall = DEFAULT_HALL, camera = DEFAULT_CAMERA_3D, fixtures = []) {
  const pitch = clamp(Number.isFinite(camera?.pitch) ? camera.pitch : DEFAULT_CAMERA_3D.pitch, 8, 90);
  if (pitch >= 89.5) {
    return stageViewBox(hall, true, fixtures);
  }
  const ceilH = Number.isFinite(hall?.ceilingHeight) ? clamp(hall.ceilingHeight, 2, 30) : 6;
  const corners = [];
  for (const x of [0, 1]) {
    for (const y of [0, 1]) {
      for (const z of [0, ceilH]) {
        corners.push([x, y, z]);
      }
    }
  }
  // Rotation-invariant envelope across 360° yaw & representative pitches so orbiting never wobbles or clips.
  const pts = [];
  for (const samplePitch of [12, 38, 65]) {
    for (let yaw = 0; yaw < 360; yaw += 45) {
      const sampleCam = { yaw, pitch: samplePitch };
      for (const [x, y, z] of corners) {
        const [sx, sy] = project3D(x, y, z, sampleCam, hall);
        pts.push([sx, sy]);
      }
    }
  }
  const xs = pts.map((pt) => pt[0]);
  const ys = pts.map((pt) => pt[1]);
  const pad = 28;
  const minX = Math.min(...xs) - pad;
  const maxX = Math.max(...xs) + pad;
  const minY = Math.min(...ys) - pad;
  const maxY = Math.max(...ys) + pad;
  return [minX, minY, maxX - minX, maxY - minY].map((v) => Math.round(v * 10) / 10).join(" ");
}

export function isMacPlatform(nav = typeof navigator !== "undefined" ? navigator : null) {
  const platform = nav?.userAgentData?.platform || nav?.platform || nav?.userAgent || "";
  return /mac|iphone|ipad|ipod/i.test(platform);
}

export function isOrbitModifier(e, mac = isMacPlatform()) {
  return Boolean(mac ? e?.metaKey : e?.ctrlKey);
}

export function orbitModifierLabel(mac = isMacPlatform()) {
  return mac ? "⌘" : "Ctrl";
}

const NAV_PAGES = ["hall", "fixtures", "scenes", "layout", "settings"];
const NAV_TABS = SETTINGS_SECTION_IDS;
export function parseNavState(hash, storedPage, storedTab) {
  const match = /^#([a-z]+)(?:\/([a-z0-9_-]+))?$/.exec(hash === "#active" ? "#scenes" : hash || "");
  const valid = match && NAV_PAGES.includes(match[1]) && (!match[2] || match[1] === "settings");
  return { page: valid ? match[1] : (storedPage === "active" ? "scenes" : NAV_PAGES.includes(storedPage) ? storedPage : "hall"), settingsTab: valid && match[2] ? settingsSection(match[2]) : settingsSection(storedTab) };
}
export function formatNavHash(page, settingsTab) {
  const nav = parseNavState("", page, settingsTab);
  return `#${nav.page}${nav.page === "settings" ? `/${nav.settingsTab}` : ""}`;
}
