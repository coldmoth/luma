import assert from "node:assert/strict";
import { test } from "node:test";
import { createElement as element } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { fitHallViewBox, hallViewportBounds } from "../src/hall/viewport.mjs";
import { project3D, stageViewBox3D, TOP_CAMERA } from "../src/model.mjs";
import { createTestViteServer } from "./vite-test-server.mjs";

const hall = { w: 18, d: 24, ceilingHeight: 6 };
const center = ([x, y, width, height]) => [x + width / 2, y + height / 2];

test("top view fits the room and nearby fixtures around the room center", () => {
  const baseline = hallViewportBounds(hall, [], true).bounds;
  const fixtures = [{ id: 1, x: -0.07, y: 0.5 }, { id: 2, x: 0.5, y: 0.95 }];
  const { bounds, outliers } = hallViewportBounds(hall, fixtures, true);
  assert.deepEqual(center(bounds), [470, 280]);
  assert.deepEqual(outliers, []);
  assert.ok(bounds[2] > baseline[2] && bounds[3] > baseline[3]);
  assert.ok(bounds[2] < baseline[2] * 1.3 && bounds[3] < baseline[3] * 1.3);

  const [fixtureX] = project3D(fixtures[0].x, fixtures[0].y, 0, TOP_CAMERA, hall);
  const [, fixtureY] = project3D(fixtures[1].x, fixtures[1].y, 0, TOP_CAMERA, hall);
  assert.ok(bounds[0] <= fixtureX - 23);
  assert.ok(bounds[1] + bounds[3] >= fixtureY + 31);

  for (const [width, height] of [[1000, 400], [400, 800]]) {
    const fitted = fitHallViewBox(bounds, width, height);
    assert.deepEqual(center(fitted), center(bounds));
    assert.ok(Math.abs(fitted[2] / fitted[3] - width / height) < 1e-10);
  }
});

test("outliers do not move or shrink the room in either projection", () => {
  const normal = { id: 1, x: 0.5, y: 0.5 };
  const outliers = [
    { id: 2, x: -1, y: 0.5 },
    { id: 3, x: -50, y: 0.5 },
    { id: 4, x: 0.5, y: 2 },
  ];
  const fixtures = [normal, ...outliers, { id: 5, x: null, y: 0.5 }];
  for (const top of [true, false]) {
    const result = hallViewportBounds(hall, fixtures, top);
    assert.deepEqual(result.bounds, hallViewportBounds(hall, [normal], top).bounds);
    assert.deepEqual(result.outliers, outliers);
  }
  assert.equal(hallViewportBounds(hall, fixtures, false).bounds.join(" "), stageViewBox3D(hall));
});

test("Stage uses identical base bounds in hall and editor and renders tools outside the viewport", async () => {
  const vite = await createTestViteServer({ server: { middlewareMode: true, ws: false }, appType: "custom" });
  const previousMatchMedia = globalThis.matchMedia;
  globalThis.matchMedia = () => ({ matches: false });
  try {
    const { default: Stage } = await vite.ssrLoadModule("/src/Stage.jsx");
    const { LanguageProvider } = await vite.ssrLoadModule("/src/Language.jsx");
    const fixtures = [{ id: 1, x: -0.07, y: 0.5 }, { id: 2, x: -1, y: 0.5 }];
    const state = { config: { hall, fixtures }, selected: [] };
    for (const top of [true, false]) {
      const renderStage = (editing) => renderToStaticMarkup(
        element(LanguageProvider, { initialLanguage: "en" }, element(Stage, { state, top, editing })),
      );
      const viewer = renderStage(false);
      const editor = renderStage(true);
      const getViewBox = (markup) => markup.match(/class="stage-viewport"><svg viewBox="([^"]+)"/)?.[1];
      assert.equal(getViewBox(viewer), hallViewportBounds(hall, fixtures, top).bounds.join(" "));
      assert.equal(getViewBox(editor), getViewBox(viewer));
      assert.match(viewer, /class="stage-floating-top stage-tool-strip">.*<\/div><div class="stage-viewport">/s);
    }
  } finally {
    globalThis.matchMedia = previousMatchMedia;
    await vite.close();
  }
});
