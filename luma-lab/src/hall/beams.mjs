import { visibleHallBeamTarget } from "../beam3d.mjs";
import { clamp, fixtureAngle, fixtureKind, headBeamGeometry, visibleLitColor } from "../model.mjs";

function opacityModel(level, maxOpacity) {
  return { opacity: level * maxOpacity, baseOpacity: maxOpacity, maxOpacity };
}

export function buildBeamModels({
  beams, blackoutActive, fixtures, baseValuesById, activeEffectFixtureIds, transitionFixtureIds,
  visuals = {}, effectiveFixture, fixtureZOf, p, is3D, top, hall, camera, stageGeom, tilt,
  headDirection,
}) {
  if (!beams || blackoutActive) return [];
  const stageCenter = p(stageGeom.center[0], stageGeom.center[1], 0);
  return fixtures.map((f) => {
    const v = baseValuesById[f.id] ?? {};
    const kind = visuals[f.id] || fixtureKind(f);
    if (f.missing || f.muted || v.muted) return null;
    const level = Number.isFinite(v.dim) ? clamp(v.dim / 100, 0, 1) : 0;
    const id = String(f.id);
    if (!level && !activeEffectFixtureIds?.has(id) && !transitionFixtureIds?.has(id)) return null;
    const shownF = effectiveFixture(f);
    const fz = fixtureZOf(shownF);
    const [floorX, floorY] = p(shownF.x, shownF.y, 0);
    const [sx, sy] = is3D ? p(shownF.x, shownF.y, fz) : [floorX, floorY];
    const color = visibleLitColor(v.rgb);
    const zoomNorm = Number.isFinite(v.zoom) ? clamp(v.zoom, 0, 100) / 100 : 0.35;
    const staleFactor = v.source === "last" ? 0.34 : 1;

    if (kind === "bar") {
      const baseAngle = fixtureAngle(shownF, kind, hall);
      const washAngle =
        (Number.isFinite(shownF.rot)
          ? baseAngle
          : baseAngle === 90 && shownF.x < 0.5
            ? -90
            : baseAngle === 0 && shownF.y > 0.5
              ? 180
              : baseAngle) + (is3D ? camera.yaw : 0);
      return {
        id: f.id,
        mode: "bar",
        sx,
        sy,
        color,
        ...opacityModel(level, 0.8 * staleFactor),
        washScale: 0.72 + zoomNorm * 0.8,
        washAngle,
      };
    }

    if (kind === "head") {
      if (v.pan == null || v.tilt == null) return null;
      const direction = headDirection(shownF, v);
      if (direction == null) return null;
      const tiltSpec = tilt || { min: -135, max: 135 };
      const tiltSpan = (tiltSpec.max ?? 135) - (tiltSpec.min ?? -135);
      const tiltDeg =
        tiltSpan !== 0
          ? (tiltSpec.min ?? -135) + (clamp(v.tilt, 0, 100) / 100) * tiltSpan
          : ((clamp(v.tilt, 0, 100) - 50) / 50) * 135;
      const absDeg = Math.abs(tiltDeg);
      const hit = visibleHallBeamTarget({ origin: { x: shownF.x, y: shownF.y, z: fz }, directionRad: direction, tiltDeg, hall });
      if (!hit) return null;
      const [tx, ty] = p(hit.x, hit.y, hit.z);
      const floorSpotOpacity = 1;
      const dist = Math.hypot(tx - sx, ty - sy);
      const startHalf = 2.8 + zoomNorm * 5.2;
      const endHalf = clamp(9 + zoomNorm * 34 + dist * (0.05 + zoomNorm * 0.14), 9, 50);
      const blur = Number((1.6 + zoomNorm * 8.4).toFixed(2));
      const zoomDiffusion = 1 - zoomNorm * 0.24;
      const upwardFade = absDeg > 90 ? 1 - clamp((absDeg - 90) / 60, 0, 0.32) : 1;
      const geom = headBeamGeometry(sx, sy, tx, ty, { startHalf, endHalf });
      const spotRadius = Math.round(geom ? geom.r1 : 10 + zoomNorm * 22);
      return {
        id: f.id,
        mode: "head",
        sx,
        sy,
        tx,
        ty,
        spotRadius,
        floorSpotOpacity,
        blur,
        color,
        ...opacityModel(level, 0.84 * zoomDiffusion * upwardFade * staleFactor),
        geom,
      };
    }

    // Static fixtures: PAR, Fresnel, Washer, Profile, Generic
    const wDir = Number.isFinite(shownF.rot)
      ? ((shownF.rot - 90) * Math.PI) / 180
      : Math.atan2(
          (stageGeom.center[1] - shownF.y) * (hall?.d || 24),
          (stageGeom.center[0] - shownF.x) * (hall?.w || 18),
        );
    const dir = Number.isFinite(shownF.rot)
      ? ((shownF.rot - 90) * Math.PI) / 180
      : Math.atan2(stageCenter[1] - sy, stageCenter[0] - sx);
    const ux = Math.cos(dir);
    const uy = Math.sin(dir);
    if (kind === "profile") {
      let tx, ty;
      if (is3D) {
        [tx, ty] = p(
          clamp(shownF.x + (Math.cos(wDir) * 3.5) / (hall?.w || 18), 0.01, 0.99),
          clamp(shownF.y + (Math.sin(wDir) * 3.5) / (hall?.d || 24), 0.01, 0.99),
          0,
        );
      } else {
        tx = sx + ux * 76;
        ty = sy + uy * 76;
      }
      const geom = headBeamGeometry(sx, sy, tx, ty, {
        startHalf: 4.5 + (zoomNorm - 0.35) * 3.8,
        endHalf: 19 + (zoomNorm - 0.35) * 24,
      });
      if (!geom) return null;
      return {
        id: f.id,
        mode: "profile",
        sx,
        sy,
        tx,
        ty,
        color,
        ...opacityModel(level, 0.68 * staleFactor),
        geom,
      };
    }

    const washScale = 1 + (zoomNorm - 0.35) * 0.8;
    const zoomDiffusion = (1 - zoomNorm * 0.16) / (1 - 0.35 * 0.16);
    const haloRadius = (kind === "washer" ? 44 : kind === "fresnel" ? 40 : 35) * washScale;
    const puffDist = kind === "washer" ? 50 : kind === "fresnel" ? 54 : 46;
    let tx, ty, cx, cy;
    if (is3D) {
      const throwM = kind === "washer" ? 2.4 : kind === "fresnel" ? 2.6 : 2.1;
      [tx, ty] = p(
        clamp(shownF.x + (Math.cos(wDir) * throwM) / (hall?.w || 18), 0.01, 0.99),
        clamp(shownF.y + (Math.sin(wDir) * throwM) / (hall?.d || 24), 0.01, 0.99),
        0,
      );
      cx = tx;
      cy = ty;
    } else {
      tx = sx + ux * puffDist;
      ty = sy + uy * puffDist;
      cx = sx + ux * 12;
      cy = sy + uy * 12;
    }
    const geom = headBeamGeometry(sx, sy, tx, ty, {
      startHalf: (kind === "washer" ? 10 : 7) * washScale,
      endHalf: (kind === "washer" ? 28 : 23) * washScale,
    });
    return {
      id: f.id,
      mode: "wash",
      sx,
      sy,
      cx,
      cy,
      haloRx: haloRadius,
      haloRy: top ? haloRadius : Math.round(haloRadius * 0.72),
      color,
      ...opacityModel(level, 0.74 * zoomDiffusion * staleFactor),
      geom,
    };
  }).filter(Boolean);
}
