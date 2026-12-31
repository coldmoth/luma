import assert from "node:assert/strict";
import { test } from "node:test";
import { buildBeamModels } from "../src/hall/beams.mjs";
import { DEFAULT_CAMERA_3D, TOP_CAMERA, FIXTURE_KINDS, project3D, stageGeometry } from "../src/model.mjs";

const hall = { w: 18, d: 24, ceilingHeight: 6 };
const fixtures = FIXTURE_KINDS.map((icon, id) => ({ id, icon, x: 0.28 + id * 0.04, y: 0.4, z: 4, rot: 15 }));
const base = { dim: 50, rgb: [100, 0, 0], pan: 50, tilt: 65 };

function build(top, values = base, overrides = {}) {
  const camera = top ? TOP_CAMERA : DEFAULT_CAMERA_3D;
  return buildBeamModels({
    fixtures, top, hall, camera, is3D: !top, beams: true,
    baseValuesById: Object.fromEntries(fixtures.map((f) => [f.id, values])),
    effectiveFixture: (f) => f,
    fixtureZOf: (f) => f.z,
    p: (x, y, z) => project3D(x, y, z, camera, hall),
    stageGeom: stageGeometry(hall),
    headDirection: () => 0.2,
    ...overrides,
  });
}

test("all fixture kinds emit finite 2D and 3D geometry with the expected modes and origins", () => {
  const top = build(true);
  const orbit = build(false);
  assert.deepEqual(top.map(({ mode }) => mode), ["head", "bar", "profile", "wash", "wash", "wash", "wash"]);
  for (const models of [top, orbit]) {
    for (const [i, model] of models.entries()) {
      const fixture = fixtures[i];
      const isTop = models === top;
      const origin = project3D(fixture.x, fixture.y, isTop ? 0 : fixture.z, isTop ? TOP_CAMERA : DEFAULT_CAMERA_3D, hall);
      assert.deepEqual([model.sx, model.sy], origin.slice(0, 2));
      assert.equal(model.opacity, model.maxOpacity / 2);
      assert.equal(model.color, "#ff0000");
      if (model.mode === "bar") {
        assert.equal(model.geom, undefined);
        assert.equal(model.washAngle, 15 + (isTop ? 0 : DEFAULT_CAMERA_3D.yaw));
      } else {
        assert.match(model.geom.d, /^M .+ Z$/);
        assert.ok(!model.geom.d.includes("NaN"));
        assert.ok(model.geom.r1 > model.geom.r0);
      }
    }
  }
  assert.notDeepEqual(top.map((model) => model.geom?.d), orbit.map((model) => model.geom?.d));
});

test("zoom scales projected spread for every kind, with a matching default at 35 percent", () => {
  for (const top of [true, false]) {
    const narrow = build(top, { ...base, zoom: 0 });
    const wide = build(top, { ...base, zoom: 100 });
    assert.deepEqual(build(top), build(top, { ...base, zoom: 35 }));
    assert.deepEqual(narrow, build(top, { ...base, zoom: -100 }));
    assert.deepEqual(wide, build(top, { ...base, zoom: 130 }));
    for (const [index, a] of narrow.entries()) {
      const b = wide[index];
      if (a.mode === "bar") {
        assert.ok(b.washScale > a.washScale);
      } else {
        assert.ok(b.geom.r0 > a.geom.r0, fixtures[index].icon);
        // Short projected cones cap the end radius to keep the cone shape stable.
        assert.ok(b.geom.r1 >= a.geom.r1, fixtures[index].icon);
        if (top) assert.ok(b.geom.r1 > a.geom.r1, fixtures[index].icon);
        if (a.mode === "head") assert.ok(b.blur > a.blur && b.spotRadius > a.spotRadius);
        if (a.mode === "wash") {
          assert.ok(b.haloRx > a.haloRx && b.haloRy > a.haloRy);
          assert.ok(b.maxOpacity < a.maxOpacity);
        }
      }
    }
  }
});

test("dark effect targets keep zero-opacity beams with full opacity capacity", () => {
  const activeEffectFixtureIds = new Set(fixtures.map((f) => String(f.id)));
  for (const top of [true, false]) {
    const values = { ...base, dim: 0, source: "last" };
    const effectOptions = { activeEffectFixtureIds };
    const dark = build(top, values, effectOptions);
    const lit = build(top, { ...values, dim: 100 });
    assert.equal(dark.length, fixtures.length);
    assert.deepEqual(dark.map(({ maxOpacity }) => maxOpacity), lit.map(({ opacity }) => opacity));
    assert.ok(dark.every(({ opacity, baseOpacity, maxOpacity }) => opacity === 0 && baseOpacity === maxOpacity));
    assert.deepEqual(build(top, values), []);
    assert.deepEqual(build(top, values, { ...effectOptions, blackoutActive: true }), []);
    assert.deepEqual(build(top, values, { ...effectOptions, beams: false }), []);
    assert.deepEqual(build(top, { ...values, muted: true }, effectOptions), []);
    assert.deepEqual(build(top, values, { ...effectOptions, fixtures: [{ ...fixtures[0], missing: true }] }), []);
    assert.equal(build(top, values, { transitionFixtureIds: new Set(["1"]) })[0].mode, "bar");
  }
});
