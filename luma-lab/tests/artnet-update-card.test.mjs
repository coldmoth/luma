import { test } from "node:test";
import assert from "node:assert/strict";
import { createElement as element } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { createTestViteServer } from "./vite-test-server.mjs";
import { en, ru } from "../src/messages.mjs";

test("ProgramUpdateCard renders in Art-Net connection/system settings with bridgeVersion", async () => {
  const vite = await createTestViteServer({
    server: { middlewareMode: true, ws: false },
    optimizeDeps: { noDiscovery: true },
    appType: "custom",
  });
  const previousWindow = globalThis.window;
  try {
    const { LanguageProvider } = await vite.ssrLoadModule("/src/Language.jsx");
    const { default: ArtNetSettings } = await vite.ssrLoadModule("/src/ArtNetSettings.jsx");
    const { default: Settings, ProgramUpdateCard } = await vite.ssrLoadModule("/src/Settings.jsx");
    assert.equal(typeof ProgramUpdateCard, "function");

    const state = {
      status: { driver: "artnet", live_luma: true, artnet: { dry_run: true } },
      config: { fixtures: [{ id: 1, label: "PAR", type: "rgbw_4ch" }] },
      selected: [],
    };

    for (const [language, messages] of Object.entries({ en, ru })) {
      const render = (component, props) => renderToStaticMarkup(
        element(
          LanguageProvider,
          { initialLanguage: language },
          element(component, { state, visuals: {}, ...props }),
        ),
      );

      const connection = render(ArtNetSettings, {
        section: "connection",
        isLocal: true,
        bridgeVersion: "3.7.1",
      });
      assert.match(connection, /update-program-card/);
      assert.ok(connection.includes(messages["settings.updateTitle"]));
      assert.ok(connection.includes(messages["settings.updateCheck"]));
      assert.ok(connection.includes("3.7.1"));

      const all = render(ArtNetSettings, {
        section: "all",
        isLocal: true,
        bridgeVersion: "3.7.1",
      });
      assert.match(all, /update-program-card/);

      const shows = render(ArtNetSettings, {
        section: "shows",
        isLocal: true,
        bridgeVersion: "3.7.1",
      });
      assert.doesNotMatch(shows, /update-program-card/);

      globalThis.window = { location: { hostname: "localhost" } };
      const systemTab = render(Settings, {
        section: "system",
        tools: {},
      });
      assert.match(systemTab, /update-program-card/);
      assert.ok(systemTab.includes(messages["settings.updateTitle"]));

      assert.ok(messages["settings.updateIncompatibleHint"].includes("LUMA.app"));
    }
  } finally {
    if (previousWindow === undefined) delete globalThis.window;
    else globalThis.window = previousWindow;
    await vite.close();
  }
});
