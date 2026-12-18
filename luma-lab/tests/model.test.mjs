import { test } from "node:test";
import assert from "node:assert/strict";
import {
  deskConfigSnapshot,
  groupMastersSnapshot,
  fixtureKind,
  currentDimmer,
  supports,
  commonValue,
  displayValues,
  blackoutKey,
  hexToRGB,
  rgbToHex,
  project,
  isMacPlatform,
  isOrbitModifier,
  orbitModifierLabel,
} from "../src/model.mjs";

test("classification and explicit visual override never alter MA2 type", () => {
  assert.equal(fixtureKind({ type: "LED Bar 18" }), "bar");
  assert.equal(
    fixtureKind({ type: "Generic", params: ["Pan", "Tilt"] }),
    "head",
  );
  assert.equal(fixtureKind({ type: "Profile Spot" }), "profile");
  assert.equal(fixtureKind({ type: "Fresnel" }), "fresnel");
  assert.equal(fixtureKind({ type: "Wall Washer" }), "washer");
  assert.equal(fixtureKind({ type: "Unknown" }), "generic");
  assert.equal(fixtureKind({ type: "Moving Head", icon: "bar" }), "bar");
});
test("dim/color stay controllable without valid dmx_map, missing fixture never controllable", () => {
  assert.equal(supports({ type: "Unknown" }, "dim", {}), true);
  assert.equal(supports({ type: "Unknown" }, "color", {}), true);
  assert.equal(supports({ type: "Unknown", color: "none" }, "color", {}), false);
  assert.equal(supports({ type: "Unknown" }, "zoom", {}), false);
  assert.equal(supports({ type: "Stale" }, "dim", { dmx_map: { Stale: { stale: true } } }), true);
  assert.equal(supports({ type: "Unsup" }, "color", { dmx_map: { Unsup: { unsupported: true } } }), true);
  assert.equal(supports({ type: "DimOnly" }, "dim", { dmx_map: { DimOnly: { dim: 1, has: [] } } }), true);
  assert.equal(supports({ type: "DimOnly" }, "color", { dmx_map: { DimOnly: { dim: 1, has: [] } } }), false);
  assert.equal(
    supports({ missing: true, params: ["Dimmer"] }, "dim", {}),
    false,
  );
  assert.equal(supports({ params: ["Pan", "Tilt"] }, "pos", {}), true);
  assert.equal(
    supports({ type: "A" }, "zoom", { dmx_map: { A: { has: ["zoom"] } } }),
    true,
  );
  assert.equal(
    supports({ color: "none", params: ["ColorRGB1"] }, "color", {}),
    false,
  );
});
test("per-parameter evidence never labels panel history as readback",()=>{
 const v=displayValues({history:{1:{dim:{value:70,quality:"confirmed"},pan:{value:60,quality:"pending"}}}},1);
 assert.equal(v.dim,70);assert.equal(v.quality.dim,"confirmed");assert.equal(v.quality.pan,"pending");
 assert.equal(displayValues({},1).source,"unknown");
});
test("mixed and unknown values never become zero", () => {
  assert.equal(commonValue([{ dim: 20 }, { dim: 60 }], "dim"), "mixed");
  assert.equal(commonValue([{}, {}], "dim"), null);
  assert.equal(commonValue([{ dim: 20 }, {}], "dim"), "mixed");
});
test("Blackout B requires a second non-repeated press, unknown never restores", () => {
  assert.deepEqual(blackoutKey("idle", null, 100), {
    armedAt: 100,
    send: false,
  });
  assert.equal(blackoutKey("idle", 100, 650).send, true);
  assert.equal(blackoutKey("idle", 100, 701).send, false);
  assert.equal(blackoutKey("unknown", 100, 200).send, false);
  assert.equal(blackoutKey("active", null, 100).send, true);
});
test("RGB/HEX roundtrip uses protocol percentages; stage projects same coordinate source", () => {
  assert.deepEqual(hexToRGB("#ff8000"), [100, 50.2, 0]);
  assert.equal(rgbToHex([100, 50.2, 0]), "#ff8000");
  assert.deepEqual(project(0.5, 0.5, false), [470, 280]);
  assert.deepEqual(project(0.5, 0.5, true), [470, 280]);
});

test("last known survives freshness and pending is not confirmed readback", () => {
  const state = {status:{ma2:"down"}, history:{1:{pan:{value:29.63, quality:"last"},dim:{value:64,quality:"pending"}}}};
  assert.equal(displayValues(state,1).pan,29.63);
  assert.equal(displayValues(state,1).quality.pan,"last");
  assert.equal(displayValues(state,1).quality.dim,"pending");
});

test("plan projection inverses both views and wall orientation respects manual zero",async()=>{
 const {project,unproject,fixtureAngle,stageRect}=await import('../src/model.mjs');
 for(const top of [true,false])for(const xy of [[.1,.2],[.85,.93],[.5,.5]]){
  const hall={w:18,d:26,stage:'left',stageDepth:4,stageWidth:10,stageOffset:.25};
  const actual=unproject(...project(...xy,top,hall),top,hall);
  assert(actual.every((v,i)=>Math.abs(v-xy[i])<1e-10));
  assert.deepEqual(stageRect(hall),[0,(1-10/26)*.25,4/18,10/26]);
 }
 assert.equal(fixtureAngle({x:.03,y:.4},'bar'),90);
 assert.equal(fixtureAngle({x:.4,y:.03},'bar'),0);
 assert.equal(fixtureAngle({x:.03,y:.4,rot:0},'bar'),0);
 assert.equal(fixtureAngle({x:.03,y:.4,rot:37.5},'bar'),37.5);
});

test('auto bars use nearest wall in metres and preserve manual precision', async () => {
 const {fixtureAngle}=await import('../src/model.mjs');
 assert.equal(fixtureAngle({x:.2,y:.1},'bar',{w:4,d:40}),90);
 assert.equal(fixtureAngle({x:.1,y:.2},'bar',{w:40,d:4}),0);
 assert.equal(fixtureAngle({x:.2,y:.1,rot:45.1},'bar',{w:4,d:40}),45.1);
});

test('inspectorLimits allows side dock on laptop and tablet landscape, bottom dock on portrait', async () => {
 const {inspectorLimits}=await import('../src/model.mjs');
 assert(inspectorLimits(1440).max === 640);
 assert(inspectorLimits(1024).max >= 400);
 assert(inspectorLimits(1280, 190).max >= 280);
 assert(inspectorLimits(1366, 190).max >= 280);
 assert(inspectorLimits(1024, 68).max >= 280);
 assert(inspectorLimits(1024, 190).max >= 280);
 assert(inspectorLimits(820, 68).max < 280);
});

test('headBeamGeometry builds symmetric perpendicular cones at every angle and rejects degenerate lengths', async () => {
 const {headBeamGeometry}=await import('../src/model.mjs');
 assert.equal(headBeamGeometry(100, 100, 100.4, 100.3), null);
 for (const deg of [0, 35, 90, 135, 180, 225, 270, 315]) {
  const rad = (deg * Math.PI) / 180;
  const tx = 200 + Math.cos(rad) * 110;
  const ty = 200 + Math.sin(rad) * 110;
  const g = headBeamGeometry(200, 200, tx, ty);
  assert(g, `angle ${deg} should build geometry`);
  assert(Math.abs(g.ux * g.nx + g.uy * g.ny) < 1e-9, 'normal must be perpendicular to beam vector');
  assert(g.r1 >= 18 && g.r1 <= 24, `expected cone endHalf in 18..24, got ${g.r1}`);
  // Horizontal beams (0° / 180°) must preserve full vertical thickness (never collapse into a needle).
  const nums = g.d.match(/-?\d+(?:\.\d+)?/g).map(Number);
  const ys = nums.filter((_, i) => i % 2 === 1);
  const xs = nums.filter((_, i) => i % 2 === 0);
  if (deg === 0 || deg === 180) {
   assert(Math.max(...ys) - Math.min(...ys) >= 36, `horizontal beam at ${deg}° collapsed vertically`);
  }
  if (deg === 90 || deg === 270) {
   assert(Math.max(...xs) - Math.min(...xs) >= 36, `vertical beam at ${deg}° collapsed horizontally`);
  }
  // Gradient runs strictly along the beam direction from source toward target.
  const gx = g.grad.x2 - g.grad.x1;
  const gy = g.grad.y2 - g.grad.y1;
  const gLen = Math.hypot(gx, gy);
  assert(Math.abs((gx / gLen) - g.ux) < 0.01 && Math.abs((gy / gLen) - g.uy) < 0.01);
 }
});

test('focus markers: calibrated head counting, non-collinear Followspot readiness, Pan-wrap detection, and target resolution', async () => {
  const {
    calibratedHeadIds,
    hasNonCollinearPoints,
    headFollowInfo,
    followReadyHeads,
    resolveFollowTargets,
  } = await import('../src/model.mjs');

  const fixtures = [
    { id: 1, type: 'PAR', params: ['Dimmer'] },
    { id: 9, type: 'Head', moves: true, params: ['Dimmer', 'Pan', 'Tilt'] },
    { id: 10, type: 'Head', moves: true, params: ['Dimmer', 'Pan', 'Tilt'] },
    { id: 11, type: 'Head', moves: true, missing: true },
  ];
  const markers = [
    { id: 'fm1', x: 0.2, y: 0.2, calibrations: { '9': { pan: -20, tilt: 15 }, '10': { pan: -170, tilt: 15 }, '11': { pan: 0, tilt: 0 } } },
    { id: 'fm2', x: 0.8, y: 0.2, calibrations: { '9': { pan: 20, tilt: 15 }, '10': { pan: 170, tilt: 15 } } },
    { id: 'fm3', x: 0.5, y: 0.2, calibrations: { '9': { pan: 0, tilt: 15 } } }, // collinear with fm1 & fm2!
  ];

  // Missing head #11 is excluded from calibratedHeadIds
  assert.deepEqual(calibratedHeadIds(markers[0], fixtures, {}), [9, 10]);

  // Collinear 3 points are NOT ready for Followspot
  assert.equal(hasNonCollinearPoints(markers.map((m) => ({ x: m.x, y: m.y }))), false);
  assert.equal(headFollowInfo(markers, 9).ready, false);
  assert.deepEqual(followReadyHeads(markers, fixtures, {}), { readyIds: [], panWrapIds: [] });

  // Adding a 4th non-collinear marker makes head 9 & head 10 ready; head 10 triggers panWrapWarning (>180°)
  const with4th = [
    ...markers,
    { id: 'fm4', x: 0.5, y: 0.8, calibrations: { '9': { pan: 0, tilt: 55 }, '10': { pan: 0, tilt: 55 } } },
  ];
  assert.deepEqual(headFollowInfo(with4th, 9), { count: 4, ready: true, panWrapWarning: false });
  assert.deepEqual(headFollowInfo(with4th, 10), { count: 3, ready: true, panWrapWarning: true });
  assert.deepEqual(followReadyHeads(with4th, fixtures, {}), { readyIds: [9, 10], panWrapIds: [10] });

  // Target resolution: empty selection -> all ready heads; selected ready head -> only that head; selected PAR -> falls back to all ready
  assert.deepEqual(resolveFollowTargets([], with4th, fixtures, {}), {
    ids: [9, 10],
    allReadyIds: [9, 10],
    panWrapIds: [10],
  });
  assert.deepEqual(resolveFollowTargets([9], with4th, fixtures, {}), {
    ids: [9],
    allReadyIds: [9, 10],
    panWrapIds: [],
  });
  assert.deepEqual(resolveFollowTargets([1], with4th, fixtures, {}), {
    ids: [9, 10],
    allReadyIds: [9, 10],
    panWrapIds: [10],
  });
});

test('stageGeometry supports 4 wall stages, 4 corner stages, shapes, heights, and preserves stageRect', async () => {
  const { stageGeometry, stageRect, isCornerStage } = await import('../src/model.mjs');

  // Legacy wall stage defaults to rect shape and 6m ceiling / 0.8m stage
  const topRect = stageGeometry({ w: 18, d: 24, stage: 'top', stageDepth: 4 });
  assert.equal(topRect.isCorner, false);
  assert.equal(topRect.shape, 'rect');
  assert.equal(topRect.ceilingHeight, 6);
  assert.equal(topRect.stageHeight, 0.8);
  assert.equal(topRect.polygon.length, 4);
  assert.deepEqual(topRect.rect, stageRect({ w: 18, d: 24, stage: 'top', stageDepth: 4 }));

  // Corner stages default to diagonal (3-point triangle) with 1 diagonal front edge
  for (const corner of ['top-left', 'top-right', 'bottom-left', 'bottom-right']) {
    assert.equal(isCornerStage(corner), true);
    const geom = stageGeometry({ w: 20, d: 20, stage: corner, stageDepth: 6, stageWidth: 8, ceilingHeight: 9, stageHeight: 1.2 });
    assert.equal(geom.isCorner, true);
    assert.equal(geom.shape, 'diagonal');
    assert.equal(geom.polygon.length, 3);
    assert.equal(geom.edges.length, 1);
    assert.equal(geom.ceilingHeight, 9);
    assert.equal(geom.stageHeight, 1.2);

    const arcGeom = stageGeometry({ w: 20, d: 20, stage: corner, stageDepth: 6, stageWidth: 8, stageShape: 'arc' });
    assert.equal(arcGeom.shape, 'arc');
    assert(arcGeom.polygon.length > 10);
    assert(arcGeom.edges.length >= 16);

    const rectGeom = stageGeometry({ w: 20, d: 20, stage: corner, stageDepth: 6, stageWidth: 8, stageShape: 'rect' });
    assert.equal(rectGeom.shape, 'rect');
    assert.equal(rectGeom.polygon.length, 4);
    assert.equal(rectGeom.edges.length, 2);
  }
});

test('computeSnap snaps to fixtures, hall center, diagonal trusses, corner stage edge, and equal spacing', async () => {
  const { computeSnap } = await import('../src/model.mjs');
  const hall = { w: 20, d: 20, stage: 'top-left', stageDepth: 6, stageWidth: 6, stageShape: 'diagonal' };
  const fixtures = [
    { id: 1, x: 0.2, y: 0.5 },
    { id: 2, x: 0.4, y: 0.5 },
    { id: 3, x: 0.61, y: 0.505 },
  ];
  // Snap fixture 3 to row Y=0.5 and equal spacing X=0.6
  const spaced = computeSnap({ x: 0.606, y: 0.505, movingIds: [3], fixtures, trusses: [], hall, tolX: 0.02, tolY: 0.02 });
  assert.equal(spaced.x, 0.6);
  assert.equal(spaced.y, 0.5);
  assert(spaced.guides.some((g) => g.kind === 'spacing'));

  // Snap to hall center (0.5, 0.5)
  const centerSnap = computeSnap({ x: 0.508, y: 0.494, movingIds: [1], fixtures: [{ id: 1, x: 0.1, y: 0.1 }], trusses: [], hall, tolX: 0.02, tolY: 0.02 });
  assert.equal(centerSnap.x, 0.5);
  assert.equal(centerSnap.y, 0.5);

  // Snap orthogonally onto diagonal truss (0.1, 0.4) -> (0.4, 0.1) (x + y = 0.5)
  const trusses = [{ id: 't1', label: 'Diag', x1: 0.1, y1: 0.4, x2: 0.4, y2: 0.1, z: 5.5 }];
  const trussSnap = computeSnap({ x: 0.255, y: 0.255, movingIds: [1], fixtures: [{ id: 1, x: 0.8, y: 0.8 }], trusses, hall, tolX: 0.02, tolY: 0.02 });
  assert(Math.abs(trussSnap.x + trussSnap.y - 0.5) < 1e-4, `expected projection on x+y=0.5, got (${trussSnap.x}, ${trussSnap.y})`);
  assert(trussSnap.guides.some((g) => g.source === 'truss'));

  // Snap onto diagonal corner stage edge (0.3, 0) -> (0, 0.3) (x + y = 0.3)
  const stageSnap = computeSnap({ x: 0.155, y: 0.155, movingIds: [1], fixtures: [{ id: 1, x: 0.8, y: 0.8 }], trusses: [], hall, tolX: 0.02, tolY: 0.02 });
  assert(Math.abs(stageSnap.x + stageSnap.y - 0.3) < 1e-4);
  assert(stageSnap.guides.some((g) => g.source === 'stage'));
});

test('alignFixtures, distributeFixtures, lineUpFixtures, and placeFixturesOnTruss compute exact layouts', async () => {
  const { alignFixtures, distributeFixtures, lineUpFixtures, placeFixturesOnTruss } = await import('../src/model.mjs');
  const items = [
    { id: 1, x: 0.1, y: 0.2 },
    { id: 2, x: 0.3, y: 0.6 },
    { id: 3, x: 0.9, y: 0.4 },
  ];

  // Align horizontal (same Y = average 0.4) & vertical (same X = average 0.43333)
  const ah = alignFixtures(items, 'horizontal');
  assert(ah.every((f) => Math.abs(f.y - 0.4) < 1e-4));
  const av = alignFixtures(items, 'vertical');
  assert(av.every((f) => Math.abs(f.x - (0.1 + 0.3 + 0.9) / 3) < 1e-4));

  // Distribute horizontally keeps endpoints 0.1 and 0.9 and moves middle to 0.5
  const dh = distributeFixtures(items, 'horizontal');
  assert.equal(dh.find((f) => f.id === 1).x, 0.1);
  assert.equal(dh.find((f) => f.id === 2).x, 0.5);
  assert.equal(dh.find((f) => f.id === 3).x, 0.9);

  // Line up at arbitrary diagonal angle from (0.1, 0.1) to (0.7, 0.7)
  const diag = [
    { id: 1, x: 0.1, y: 0.1 },
    { id: 2, x: 0.5, y: 0.2 },
    { id: 3, x: 0.7, y: 0.7 },
  ];
  const lined = lineUpFixtures(diag, { w: 20, d: 20 });
  assert.deepEqual(
    lined.map((f) => [f.x, f.y]),
    [[0.1, 0.1], [0.4, 0.4], [0.7, 0.7]],
  );

  // Place along diagonal truss with height Z and angle
  const truss = { id: 't1', label: 'Diag', x1: 0.2, y1: 0.8, x2: 0.8, y2: 0.2, z: 5.5 };
  const onTruss = placeFixturesOnTruss(items, truss, { applyZ: true, applyAngle: true, hall: { w: 20, d: 20 } });
  const xs = onTruss.map((f) => f.x).sort((a, b) => a - b);
  assert.deepEqual(xs, [0.2, 0.5, 0.8]);
  assert(onTruss.every((f) => f.z === 5.5 && f.rot === 315 && f.truss_id === 't1' && Number.isFinite(f.truss_t)));
});

test('project3D and unproject3D roundtrip across yaw/pitch/z planes and match legacy top view at pitch=90', async () => {
  const { project, project3D, unproject3D, TOP_CAMERA, stageViewBox3D } = await import('../src/model.mjs');
  const hall = { w: 18, d: 24, stage: 'top', stageDepth: 4, ceilingHeight: 7, stageHeight: 0.8 };

  // At pitch=90, yaw=0, z=0, project3D matches legacy 2D project() exactly
  for (const [x, y] of [[0, 0], [0.5, 0.5], [1, 1], [0.25, 0.75]]) {
    const [lx, ly] = project(x, y, true, hall);
    const [sx, sy] = project3D(x, y, 0, TOP_CAMERA, hall);
    assert(Math.abs(sx - lx) < 1e-6, `top X mismatch: ${sx} vs ${lx}`);
    assert(Math.abs(sy - ly) < 1e-6, `top Y mismatch: ${sy} vs ${ly}`);
  }

  // Roundtrip project3D -> unproject3D across yaw, pitch, and z heights
  const cameras = [
    { yaw: 0, pitch: 38 },
    { yaw: -22, pitch: 38 },
    { yaw: 45, pitch: 25 },
    { yaw: 135, pitch: 55 },
    { yaw: -160, pitch: 15 },
    { yaw: 90, pitch: 88 },
    { yaw: 0, pitch: 90 },
  ];
  for (const cam of cameras) {
    for (const zPlane of [0, 0.8, 5.5]) {
      for (const [x, y] of [[0.15, 0.25], [0.5, 0.5], [0.82, 0.71]]) {
        const [sx, sy] = project3D(x, y, zPlane, cam, hall);
        const [ux, uy] = unproject3D(sx, sy, zPlane, cam, hall);
        assert(Math.abs(ux - x) < 1e-4, `X roundtrip failed for cam=${JSON.stringify(cam)} z=${zPlane}: ${ux} vs ${x}`);
        assert(Math.abs(uy - y) < 1e-4, `Y roundtrip failed for cam=${JSON.stringify(cam)} z=${zPlane}: ${uy} vs ${y}`);
      }
    }
  }

  // Rotation-invariant 3D viewBox keeps all 8 room corners inside at every yaw
  const vb = stageViewBox3D(hall, { yaw: -22, pitch: 38 }, []).split(' ').map(Number);
  assert.equal(vb.length, 4);
  for (let yaw = 0; yaw < 360; yaw += 30) {
    for (const x of [0, 1]) {
      for (const y of [0, 1]) {
        for (const z of [0, 7]) {
          const [sx, sy] = project3D(x, y, z, { yaw, pitch: 38 }, hall);
          assert(sx >= vb[0] && sx <= vb[0] + vb[2], `sx=${sx} clipped outside [${vb[0]}, ${vb[0] + vb[2]}] at yaw=${yaw}`);
          assert(sy >= vb[1] && sy <= vb[1] + vb[3], `sy=${sy} clipped outside [${vb[1]}, ${vb[1] + vb[3]}] at yaw=${yaw}`);
        }
      }
    }
  }
});

test('truss binding helpers: snap binds, align detaches, applyTrussToFixtures syncs', async () => {
  const {
    computeSnap,
    bindFixtureToTruss,
    applyTrussToFixtures,
    alignFixtures,
    distributeFixtures,
    lineUpFixtures,
  } = await import('../src/model.mjs');
  const hall = { w: 20, d: 20, stage: 'top', stageDepth: 4 };
  const hTruss = { id: 't1', label: 'Front', x1: 0.1, y1: 0.3, x2: 0.9, y2: 0.3, z: 5.5 };
  const dTruss = { id: 't2', label: 'Diag', x1: 0.1, y1: 0.5, x2: 0.5, y2: 0.1, z: 6.0 };

  // computeSnap returns snappedTruss on horizontal & diagonal trusses
  const snapH = computeSnap({ x: 0.5, y: 0.305, movingIds: [1], fixtures: [], trusses: [hTruss], hall, tolX: 0.02, tolY: 0.02 });
  assert(snapH.snappedTruss && snapH.snappedTruss.id === 't1');
  assert(Math.abs(snapH.snappedTruss.t - 0.5) < 1e-4);
  assert.equal(snapH.snappedTruss.z, 5.5);

  const snapD = computeSnap({ x: 0.305, y: 0.305, movingIds: [1], fixtures: [], trusses: [dTruss], hall, tolX: 0.02, tolY: 0.02 });
  assert(snapD.snappedTruss && snapD.snappedTruss.id === 't2');
  assert(Math.abs(snapD.snappedTruss.t - 0.5) < 1e-4);

  // bindFixtureToTruss + applyTrussToFixtures
  const patch = bindFixtureToTruss({ id: 1, x: 0.5, y: 0.4 }, hTruss);
  assert.equal(patch.truss_id, 't1');
  assert.equal(patch.truss_t, 0.5);
  assert.equal(patch.z, 5.5);
  const movedTruss = { ...hTruss, x1: 0.2, y1: 0.6, x2: 0.8, y2: 0.6, z: 6.2 };
  const synced = applyTrussToFixtures([patch, { id: 2, x: 0.1, y: 0.1 }], movedTruss);
  assert.equal(synced[0].x, 0.5);
  assert.equal(synced[0].y, 0.6);
  assert.equal(synced[0].z, 6.2);
  assert.equal(synced[1].x, 0.1);

  // Align / distribute / lineUp clear truss binding
  const boundPair = [
    { id: 1, x: 0.1, y: 0.2, truss_id: 't1', truss_t: 0 },
    { id: 2, x: 0.5, y: 0.4, truss_id: 't1', truss_t: 0.5 },
    { id: 3, x: 0.9, y: 0.3, truss_id: 't1', truss_t: 1 },
  ];
  assert(alignFixtures(boundPair, 'horizontal').every((f) => f.truss_id === null && f.truss_t === null));
  assert(distributeFixtures(boundPair, 'horizontal').every((f) => f.truss_id === null && f.truss_t === null));
  assert(lineUpFixtures(boundPair, hall).every((f) => f.truss_id === null && f.truss_t === null));
});

test("3D orbit uses Command on macOS and Ctrl on other platforms", () => {
  assert.equal(isMacPlatform({ platform: "MacIntel" }), true);
  assert.equal(isMacPlatform({ userAgentData: { platform: "macOS" }, platform: "" }), true);
  assert.equal(isMacPlatform({ platform: "Win32" }), false);
  assert.equal(isMacPlatform({ platform: "Linux x86_64" }), false);
  assert.equal(isOrbitModifier({ metaKey: true, ctrlKey: false }, true), true);
  assert.equal(isOrbitModifier({ metaKey: false, ctrlKey: true }, true), false);
  assert.equal(isOrbitModifier({ metaKey: false, ctrlKey: true }, false), true);
  assert.equal(isOrbitModifier({ metaKey: true, ctrlKey: false }, false), false);
  assert.equal(orbitModifierLabel(true), "⌘");
  assert.equal(orbitModifierLabel(false), "Ctrl");
});

test("dimmer readback honors the configured TTL and its six-second minimum", () => {
  const state = {
    selected: [1], live: { 1: { dim: 70 } },
    history: { 1: { dim: { value: 70, quality: "confirmed", confirmedAt: 100 } } },
    values_meta: { live: { source: "ma2", freshness: "fresh" } },
  };
  for (const [ttl, age] of [[undefined, 6000], [1, 6000], [12.5, 12500]]) {
    state.status = { dmx_ttl: ttl };
    assert.equal(currentDimmer(state, 100 + age), 70);
    assert.equal(currentDimmer(state, 101 + age), null);
  }
});

test("desk config and runtime group masters distinguish legacy snapshots from supported empty state", () => {
  const pages = [{ id: "p1", name: "Front" }];
  assert.deepEqual(deskConfigSnapshot({ desk_pages: pages }), { deskPages: pages });
  assert.deepEqual(deskConfigSnapshot(), { deskPages: [] });
  assert.deepEqual(deskConfigSnapshot({ desk_pages: [] }), { deskPages: [] });
  assert.deepEqual(groupMastersSnapshot(undefined), { groupMasters: {}, groupMastersSupported: false });
  assert.deepEqual(groupMastersSnapshot(null), { groupMasters: {}, groupMastersSupported: false });
  assert.deepEqual(groupMastersSnapshot({}), { groupMasters: {}, groupMastersSupported: true });
  assert.deepEqual(groupMastersSnapshot({ front: 0, back: 43 }), {
    groupMasters: { front: 0, back: 43 }, groupMastersSupported: true,
  });
});
