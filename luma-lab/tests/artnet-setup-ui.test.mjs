import { test } from "node:test";
import assert from "node:assert/strict";
import { createElement as element } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { createTestViteServer } from "./vite-test-server.mjs";
import { en, ru } from "../src/messages.mjs";

test("Art-Net setup controls render only in the relevant modes and settings sections", async () => {
  const vite = await createTestViteServer({ server: { middlewareMode: true, ws: false }, optimizeDeps: { noDiscovery: true }, appType: "custom" });
  const previousWindow = globalThis.window;
  try {
    const { LanguageProvider } = await vite.ssrLoadModule("/src/Language.jsx");
    const { default: ArtNetSettings, OpenShowHubContext } = await vite.ssrLoadModule("/src/ArtNetSettings.jsx");
    const { default: Settings } = await vite.ssrLoadModule("/src/Settings.jsx");
    const { default: FixturesWorkspace } = await vite.ssrLoadModule("/src/FixturesWorkspace.jsx");
    const state = {
      status: { driver: "artnet", live_luma: true, artnet: { dry_run: true } },
      config: { fixtures: [{ id: 1, label: "PAR", type: "rgbw_4ch" }] },
      selected: [],
    };

    for (const [language, messages] of Object.entries({ en, ru })) {
      const render = (component, props, openShowHub = null) => renderToStaticMarkup(
        element(LanguageProvider, { initialLanguage: language },
          element(OpenShowHubContext.Provider, { value: openShowHub }, element(component, { state, visuals: {}, ...props }))),
      );
      const shows = render(ArtNetSettings, { section: "shows" });
      assert.ok(shows.includes(messages["artnet.newShowName"]));
      assert.ok(shows.includes(messages["artnet.createShow"]));
      const showsWithHub = render(ArtNetSettings, { section: "shows" }, () => {});
      for (const key of ["showHub.importBtn", "showHub.exportBtn"]) {
        assert.ok(showsWithHub.includes(messages[key]));
        assert.ok(!shows.includes(messages[key]));
      }
      for (const key of ["artnet.showImportUniversal", "artnet.showExport.format"]) {
        assert.ok(!showsWithHub.includes(messages[key]));
      }
      assert.doesNotMatch(showsWithHub, /type="file"|show-transfer-picker|show-transfer-categories|artnet-export-controls|artnet-export-report/);
      assert.doesNotMatch(showsWithHub, /data-artnet-diagnostics-card/);

      const connection = render(ArtNetSettings, { section: "connection" });
      assert.doesNotMatch(connection, /data-artnet-diagnostics-card/);
      assert.doesNotMatch(render(ArtNetSettings), /data-artnet-diagnostics-card/);
      assert.ok(!connection.includes(messages["artnet.sniffButton"]));
      assert.doesNotMatch(connection, /data-artnet-shows-card/);

      globalThis.window = { location: { hostname: "localhost" } };
      const preparation = render(Settings, { section: "preparation" });
      assert.ok(preparation.includes(messages["settings.goFixtures"]));
      assert.ok(preparation.includes(messages["settings.goLayout"]));
      assert.ok(!preparation.includes(messages["settings.goCalibration"]));

      const diagnostics = render(Settings, { section: "diagnostics", tools: {} });
      assert.match(diagnostics, /data-artnet-diagnostics-card/);
      assert.ok(diagnostics.includes(messages["artnet.sniffButton"]));
      assert.ok(diagnostics.includes(messages["settings.diagUploadSendBtn"]));
      assert.ok(!diagnostics.includes(messages["artnet.diagSend"]));
      const ma2Diagnostics = render(Settings, { section: "diagnostics", tools: {}, state: { ...state, status: { live_luma: true } } });
      assert.doesNotMatch(ma2Diagnostics, /data-artnet-diagnostics-card/);
      if (previousWindow === undefined) delete globalThis.window;
      else globalThis.window = previousWindow;

      const fixtures = render(FixturesWorkspace, { artnetMode: true });
      assert.ok(fixtures.includes(messages["artnet.fixture.addButton"]));
      assert.ok(fixtures.includes(messages["artnet.fixture.editNamed"].replace("{name}", "PAR")));
      assert.ok(fixtures.includes(messages["artnet.fixture.deleteNamed"].replace("{name}", "PAR")));
      assert.doesNotMatch(render(FixturesWorkspace, { artnetMode: false }), /artnet-fixture-/);
      assert.equal(Object.keys(messages).filter((key) => key.startsWith("artnet.template.")).length, 7);
    }
  } finally {
    if (previousWindow === undefined) delete globalThis.window;
    else globalThis.window = previousWindow;
    await vite.close();
  }
});
