import { test } from "node:test";
import assert from "node:assert/strict";
import {
  createDeskPageDraft, hasReducedGroupMasters, resolveDeskPages, resolveGroupMasters, slicePageSlots,
} from "../src/desk/deskModel.mjs";

test("configured pages preserve scene order and put legacy and orphan assignments on the first page", () => {
  const pages = [{ id: "p1", name: "First" }, { id: "p2", name: "Second" }];
  const scenes = [
    { id: "a" }, { id: "b", page_id: "p2" }, { id: "c", page_id: null },
    { id: "d", page_id: "deleted" }, { id: "e", page_id: "p1" },
  ];
  assert.deepEqual(resolveDeskPages(pages, scenes), [
    { ...pages[0], scenes: [scenes[0], scenes[2], scenes[3], scenes[4]] },
    { ...pages[1], scenes: [scenes[1]] },
  ]);
});

test("automatic pages cover all scenes and keep one empty page for an empty show", () => {
  const scenes = Array.from({ length: 13 }, (_, id) => ({ id }));
  const pages = resolveDeskPages(undefined, scenes);
  assert.deepEqual(pages.map(({ id }) => id), ["auto-1", "auto-2", "auto-3"]);
  assert.deepEqual(pages.map((page) => page.scenes.length), [6, 6, 1]);
  assert.deepEqual(pages.flatMap((page) => page.scenes), scenes);
  assert.deepEqual(resolveDeskPages([], scenes, 8).map((page) => page.scenes.length), [8, 5]);
  assert.deepEqual(resolveDeskPages([], []), [{ id: "auto-1", name: "1", scenes: [] }]);
});

test("banks clamp their index and pad the last bank to the strip count", () => {
  const scenes = Array.from({ length: 7 }, (_, id) => ({ id }));
  assert.deepEqual(slicePageSlots(scenes, 0), { slots: scenes.slice(0, 6), bankCount: 2 });
  assert.deepEqual(slicePageSlots(scenes, 99), {
    slots: [scenes[6], null, null, null, null, null], bankCount: 2,
  });
  assert.deepEqual(slicePageSlots([], -2, 8), { slots: Array(8).fill(null), bankCount: 1 });
});

test("only supported local masters are projected, with missing levels at 100%", () => {
  const groups = [
    { id: "ma2:4", label: "Desk group" },
    { id: "g1", label: "Front", color: "#123456", fixtures: [101, 102] },
    { id: "g2", name: "Back", ids: [103] },
  ];
  assert.deepEqual(resolveGroupMasters(groups, { g1: 0 }, false), []);
  const masters = resolveGroupMasters(groups, { g1: 0, "ma2:4": 20 }, true);
  assert.deepEqual(masters, [
    { id: "g1", label: "Front", color: "#123456", fixtureCount: 2, level: 0, muted: true },
    { id: "g2", label: "Back", color: null, fixtureCount: 1, level: 100, muted: false },
  ]);
  assert.equal(hasReducedGroupMasters(masters), true);
  assert.equal(hasReducedGroupMasters(resolveGroupMasters(groups, { g1: 150 }, true)), false);
  assert.equal(hasReducedGroupMasters([]), false);
});

test("new page identifiers are unique and names follow the backend limits", () => {
  const pages = [{ id: "p1" }, { id: "p3" }];
  assert.deepEqual(createDeskPageDraft(pages, "  Контровой  "), { id: "p2", name: "Контровой" });
  assert.equal(createDeskPageDraft(pages, "New", ["p2"]).id, "p4");
  assert.equal(createDeskPageDraft(pages, " "), null);
  assert.equal(createDeskPageDraft(pages, "🔥".repeat(33)), null);
  assert.equal(createDeskPageDraft(pages, "🔥".repeat(32)).name, "🔥".repeat(32));
  assert.equal(createDeskPageDraft(Array.from({ length: 8 }, (_, id) => ({ id })), "Ninth"), null);
});
