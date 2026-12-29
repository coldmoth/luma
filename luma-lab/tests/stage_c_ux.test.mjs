import assert from "node:assert/strict";
import { test } from "node:test";
import { createElement as element } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { createTestViteServer } from "./vite-test-server.mjs";
import { en, ru } from "../src/messages.mjs";

test("Russian translations use localized scene terminology", () => {
  for (const [key, value] of Object.entries(ru)) {
    const forms = typeof value === "string" ? [value] : Object.values(value);
    for (const form of forms) {
      assert.doesNotMatch(form, /\b(?:cues?|flash|temp)\b/i, key);
    }
  }
});

test("Stage C controls and statuses have English and Russian translations", () => {
  const keys = [
    "artnet.emptyHallTitle", "artnet.emptyHallIntro", "artnet.emptyHallAddFixtures", "artnet.emptyHallConnection",
    "artnet.loadDemoShow", "artnet.demoShowLoaded", "artnet.demoShowError", "artnet.showImportError",
    "artnet.importAnzheeBtn", "artnet.importLumaBtn",
    "wizard.step3.title", "wizard.step3.intro", "wizard.step3.ready.badge", "wizard.step3.checkConnection",
    ...["disconnected", "no_fixtures"].flatMap((status) =>
      ["title", "hint", "badge"].map((part) => `wizard.step3.${status}.${part}`)),
    "scenes.flashActionUpper", "chaser.draftCueLabel",
  ];
  for (const [language, messages] of Object.entries({ en, ru })) {
    for (const key of keys) {
      assert.ok(messages[key]?.trim(), `${language}: ${key}`);
    }
  }
});

test("the MA2 finish status and Art-Net empty-hall card follow setup state", async () => {
  const vite = await createTestViteServer({ server: { middlewareMode: true, ws: false }, optimizeDeps: { noDiscovery: true }, appType: "custom" });
  const previousMatchMedia = globalThis.matchMedia;
  globalThis.matchMedia = () => ({ matches: false });
  try {
    const { LanguageProvider } = await vite.ssrLoadModule("/src/Language.jsx");
    const { default: Stage } = await vite.ssrLoadModule("/src/Stage.jsx");
    const { wizardFinishStatus } = await vite.ssrLoadModule("/src/OnboardingWizard.jsx");

    assert.equal(wizardFinishStatus(false, 0), "disconnected");
    assert.equal(wizardFinishStatus(false, 1), "disconnected");
    assert.equal(wizardFinishStatus(true, 0), "no_fixtures");
    assert.equal(wizardFinishStatus(true, 1), "ready");

    const empty = { status: { driver: "artnet" }, config: { fixtures: [] }, selected: [] };
    const renderHall = (state, props) => renderToStaticMarkup(
      element(LanguageProvider, { initialLanguage: "ru" }, element(Stage, { state, ...props })),
    );
    const live = renderHall(empty);
    assert.ok(live.includes(ru["desk.holdToExitLive"]));
    assert.doesNotMatch(live, /type="file"|artnet-empty-hall-actions/);
    const hall = renderHall(empty, { onOpenGuide() {} });
    assert.match(hall, /data-artnet-empty-hall/);
    assert.ok(hall.includes(ru["artnet.emptyHallTitle"]));
    assert.ok(hall.includes(ru["artnet.loadDemoShow"]));
    assert.equal([...hall.matchAll(/type="file"/g)].length, 2);

    assert.doesNotMatch(renderHall({ ...empty, config: null }), /data-artnet-empty-hall/);
    assert.doesNotMatch(renderHall({ ...empty, status: { driver: "ma2" } }), /data-artnet-empty-hall/);
    assert.doesNotMatch(renderHall({ ...empty, config: { fixtures: [{ id: 1 }] } }), /data-artnet-empty-hall/);
    assert.doesNotMatch(renderHall(empty, { editing: true }), /data-artnet-empty-hall/);
    assert.doesNotMatch(renderHall(empty, { draftIds: [] }), /data-artnet-empty-hall/);
  } finally {
    if (previousMatchMedia === undefined) delete globalThis.matchMedia;
    else globalThis.matchMedia = previousMatchMedia;
    await vite.close();
  }
});

test("demo and import use the Art-Net show API request formats", async (t) => {
  const vite = await createTestViteServer({ server: { middlewareMode: true, ws: false }, optimizeDeps: { noDiscovery: true }, appType: "custom" });
  try {
    const { loadArtNetDemoShow, importArtNetShow } = await vite.ssrLoadModule("/src/ArtNetSettings.jsx");
    const fetch = t.mock.method(globalThis, "fetch", async () => Response.json({ ok: true }));
    await loadArtNetDemoShow("Demo failed");
    assert.deepEqual(fetch.mock.calls[0].arguments, [
      "/api/artnet/shows/demo",
      { method: "POST", headers: { "Content-Type": "application/json" }, body: "{}" },
    ]);

    for (const [format, name] of [["anzhee", "My show.pro"], ["luma", "My show.luma.json"]]) {
      const file = new File(["show contents"], name);
      await importArtNetShow(format, file, "Import failed");
      assert.deepEqual(fetch.mock.calls.at(-1).arguments, [
        `/api/artnet/shows/import?format=${format}&name=${encodeURIComponent(name)}`,
        { method: "POST", body: file },
      ]);
    }

    fetch.mock.mockImplementationOnce(async () => Response.json({ detail: "Library unavailable" }, { status: 400 }));
    await assert.rejects(loadArtNetDemoShow("Demo failed"), /Library unavailable/);
  } finally {
    await vite.close();
  }
});
