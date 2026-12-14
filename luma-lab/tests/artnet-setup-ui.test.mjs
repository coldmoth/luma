import { test } from "node:test";
import assert from "node:assert/strict";
import { createElement as element } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { createServer } from "vite";
import { en, ru } from "../src/messages.mjs";

test("Art-Net setup controls render only in the relevant modes and settings sections", async () => {
  const vite = await createServer({ server: { middlewareMode: true, ws: false }, appType: "custom" });
  try {
    const { LanguageProvider } = await vite.ssrLoadModule("/src/Language.jsx");
    const { default: ArtNetSettings } = await vite.ssrLoadModule("/src/ArtNetSettings.jsx");
    const { default: FixturesWorkspace } = await vite.ssrLoadModule("/src/FixturesWorkspace.jsx");
    const state = {
      status: { driver: "artnet", artnet: { dry_run: true } },
      config: { fixtures: [{ id: 1, label: "PAR", type: "rgbw_4ch" }] },
      selected: [],
    };

    for (const [language, messages] of Object.entries({ en, ru })) {
      const render = (component, props) => renderToStaticMarkup(
        element(LanguageProvider, { initialLanguage: language }, element(component, { state, visuals: {}, ...props })),
      );
      const shows = render(ArtNetSettings, { section: "shows" });
      assert.ok(shows.includes(messages["artnet.newShowName"]));
      assert.ok(shows.includes(messages["artnet.createShow"]));
      assert.doesNotMatch(shows, /data-artnet-diagnostics-card/);

      const connection = render(ArtNetSettings, { section: "connection" });
      assert.match(connection, /data-artnet-diagnostics-card/);
      assert.ok(connection.includes(messages["artnet.sniffButton"]));
      assert.ok(connection.includes(messages["artnet.diagSend"]));
      assert.doesNotMatch(connection, /data-artnet-shows-card/);

      const fixtures = render(FixturesWorkspace, { artnetMode: true });
      assert.ok(fixtures.includes(messages["artnet.fixture.addButton"]));
      assert.ok(fixtures.includes(messages["artnet.fixture.editNamed"].replace("{name}", "PAR")));
      assert.ok(fixtures.includes(messages["artnet.fixture.deleteNamed"].replace("{name}", "PAR")));
      assert.doesNotMatch(render(FixturesWorkspace, { artnetMode: false }), /artnet-fixture-/);
      assert.equal(Object.keys(messages).filter((key) => key.startsWith("artnet.template.")).length, 7);
    }
  } finally {
    await vite.close();
  }
});
