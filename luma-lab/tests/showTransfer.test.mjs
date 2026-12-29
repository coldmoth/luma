import assert from "node:assert/strict";
import { readFile, readdir } from "node:fs/promises";
import { test } from "node:test";
import { en, ru } from "../src/messages.mjs";
import { SHOW_CATEGORIES, showDownloadFilename, showExportSelection, showImportUrl } from "../src/showTransfer.mjs";

test("selective import sends mode and categories with either raw file format", () => {
  for (const [mode, name] of [["replace", "Тест & свет.pro"], ["merge", "Шоу.luma.json"]]) {
    const include = ["patch", "groups", "chasers"];
    const url = new URL(showImportUrl("auto", name, { mode, include }), "http://localhost");
    assert.equal(url.pathname, "/api/artnet/shows/import");
    assert.deepEqual(Object.fromEntries(url.searchParams), { format: "auto", name, mode, include: include.join(",") });
  }
});

test("export omits scene_ids for all selected and keeps explicit empty selections", () => {
  const scenes = [{ id: "scene", kind: "scene" }, { id: "chaser", kind: "chaser" }, { id: "flash", kind: "flash" }];
  assert.deepEqual(showExportSelection(SHOW_CATEGORIES, scenes, new Set()), { include: SHOW_CATEGORIES });
  assert.deepEqual(showExportSelection(SHOW_CATEGORIES, scenes, new Set(["chaser"])), { include: SHOW_CATEGORIES, scene_ids: ["scene", "flash"] });
  assert.deepEqual(showExportSelection(["chasers"], scenes, new Set(["chaser", "flash"])), { include: ["chasers"], scene_ids: [] });
  assert.deepEqual(showExportSelection(["scenes"], scenes, new Set(["chaser"])), { include: ["scenes"] });
});

test("download names honor UTF-8 headers and otherwise use format fallbacks", () => {
  assert.equal(showDownloadFilename("attachment; filename*=UTF-8''%D0%A8%D0%BE%D1%83.pro", "anzhee"), "Шоу.pro");
  assert.equal(showDownloadFilename('attachment; filename="Room 2.pro"; filename*=UTF-8\'\'%X', "anzhee"), "Room 2.pro");
  assert.equal(showDownloadFilename(null, "anzhee"), "show.pro");
  assert.equal(showDownloadFilename(null, "luma"), "show.luma.json");
});

test("new controls are localized and the former effects label is gone", async () => {
  const keys = (messages) => Object.keys(messages).filter((key) => /^artnet\.(showTransfer|showExport|livePreview)\./.test(key)).sort();
  assert.deepEqual(keys(en), keys(ru));
  assert.equal(en["artnet.modeEffects"], "Effects");
  assert.equal(ru["artnet.modeEffects"], "Эффекты");
  const source = new URL("../src/", import.meta.url);
  for (const file of await readdir(source)) {
    if (!/\.(mjs|jsx)$/.test(file)) continue;
    assert.doesNotMatch(await readFile(new URL(file, source), "utf8"), /(?<![\p{L}\p{N}_])(?:rock|рок)(?![\p{L}\p{N}_])/iu, file);
  }
});
