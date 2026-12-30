import { test } from "node:test";
import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import { createElement as element } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { createTestViteServer } from "./vite-test-server.mjs";
import { en, ru } from "../src/messages.mjs";
import { artNetUniverseMapping } from "../src/artnetMapping.mjs";

test("Art-Net setup guide is bilingual and blocks only entry to LIVE on a local address", async () => {
  const vite = await createTestViteServer({
    server: { middlewareMode: true, ws: false },
    optimizeDeps: { noDiscovery: true },
    appType: "custom",
  });
  try {
    const { default: ArtNetWizard, isLoopbackArtNetHost } = await vite.ssrLoadModule("/src/ArtNetWizard.jsx");
    const { default: ArtNetEmptyHall } = await vite.ssrLoadModule("/src/ArtNetEmptyHall.jsx");
    const { default: ArtNetSettings } = await vite.ssrLoadModule("/src/ArtNetSettings.jsx");
    const { LanguageProvider } = await vite.ssrLoadModule("/src/Language.jsx");

    for (const host of ["", "  ", " 127.0.0.1 ", "127.0.0.2", "  LOCALHOST ", "localhost.", "sub.localhost", "::1", "[::1]", "0.0.0.0"]) {
      assert.equal(isLoopbackArtNetHost(host), true, JSON.stringify(host));
    }
    for (const host of ["2.0.0.17", "192.168.10.255", "255.255.255.255", "dmx-node.local"]) {
      assert.equal(isLoopbackArtNetHost(host), false, host);
    }

    const state = {
      connected: true,
      status: { driver: "artnet", artnet: { protocol: "artnet", host: "127.0.0.1", dry_run: true } },
      config: { show: "Show A", fixtures: [{ id: 1, label: "PAR" }], scenes: [] },
    };
    const network = (host, dry_run, overrides = {}) => ({
      ...state, status: { ...state.status, artnet: { protocol: "artnet", host, dry_run, ...overrides } },
    });

    for (const [language, messages] of Object.entries({ en, ru })) {
      const render = (component, props) => renderToStaticMarkup(
        element(LanguageProvider, { initialLanguage: language }, element(component, { state, ...props })),
      );
      const hasText = (html, key) => assert.ok(html.includes(messages[key]), `${language}: ${key}`);
      const checkSwitch = (html, disabled) => {
        const control = html.match(/<[^<>]+role="switch"[^<>]*>/)?.[0];
        assert.ok(control, `${language}: LIVE switch`);
        assert.equal(/\saria-disabled="true"/.test(control), disabled, control);
      };
      const wizard = (initialStep, props) => render(ArtNetWizard, { isOpen: true, initialStep, ...props });

      const home = wizard(0);
      for (const key of ["wizardTitle", "wizardHome", "wizardBuild", "wizardNetwork", "wizardLive",
        "wizardOfflineHint", "importAnzheeBtn", "importLumaBtn", "loadDemoShow", "wizardAddFixtures"]) {
        hasText(home, `artnet.${key}`);
      }
      assert.match(home, /Show A/);
      const build = wizard(1);
      hasText(build, "artnet.wizardBrowserColors");
      const exportLink = build.match(/<a\b[^>]*href="\/api\/artnet\/shows\/export"[^>]*>/)?.[0];
      assert.ok(exportLink, `${language}: export link`);
      assert.match(exportLink, /download="Show A\.luma\.json"/);
      const connection = wizard(2);
      hasText(connection, "artnet.wizardLaptopTitle");
      hasText(connection, "artnet.universeOffsetHint");
      assert.ok(connection.includes(language === "ru" ? "Патч 1 → Art-Net 0" : "Patch 1 → Art-Net 0"));
      hasText(connection, "artnet.loopbackWarning");
      assert.match(connection, /data-artnet-diagnostics-card/);
      hasText(connection, "artnet.sniffButton");

      const blocked = wizard(3);
      hasText(blocked, "artnet.loopbackWarning");
      hasText(blocked, "artnet.wizardReturnNetwork");
      hasText(blocked, "artnet.wizardDone");
      checkSwitch(blocked, true);
      checkSwitch(wizard(3, { state: network("127.0.0.1", false) }), false);
      checkSwitch(wizard(3, { state: network("192.168.1.20", true) }), false);

      const active = network("192.168.1.20", false, {
        test_fixture: { fixture_id: 1, dim: 50, remaining_s: 9.2 },
      });
      const resumed = wizard(3, { state: active });
      hasText(resumed, "artnet.wizardStopTest");
      assert.ok(resumed.includes(messages["artnet.wizardTestRemaining"].replace("{seconds}", "10")));
      assert.match(resumed, /PAR/);
      hasText(wizard(0, { state: active }), "artnet.wizardStopTest");

      const invalid = network("192.168.1.20", true, { protocol: "both", universe_offset: -1 });
      const invalidNetwork = wizard(2, { state: invalid });
      const invalidLive = wizard(3, { state: invalid });
      hasText(invalidNetwork, "artnet.universeMappingInvalid");
      hasText(invalidLive, "artnet.universeMappingInvalid");
      checkSwitch(invalidLive, true);
      checkSwitch(wizard(3, { state: network("192.168.1.20", false, { universe_offset: -1 }) }), false);

      hasText(render(ArtNetEmptyHall, { onOpenGuide() {} }), "artnet.emptyHallConnect");
      const settings = render(ArtNetSettings, { section: "connection", onOpenGuide() {} });
      hasText(settings, "connection.title");
      hasText(settings, "artnet.loopbackWarning");
      checkSwitch(settings, true);
      const invalidSettings = render(ArtNetSettings, { section: "connection", state: invalid });
      hasText(invalidSettings, "artnet.universeMappingInvalid");
      checkSwitch(invalidSettings, true);
      for (const [markup, key] of [[invalidNetwork, "artnet.wizardSaveNetwork"], [invalidSettings, "artnet.applyNetwork"]]) {
        const save = [...markup.matchAll(/<button\b[^>]*>.*?<\/button>/g)]
          .find(([button]) => button.includes(messages[key]))?.[0];
        assert.match(save ?? "", /aria-disabled="true"/);
      }
      checkSwitch(render(ArtNetSettings, { section: "connection", state: network("127.0.0.1", false) }), false);
    }
    assert.doesNotMatch(await readFile(new URL("../src/messages.mjs", import.meta.url), "utf8"), /собор/iu);
  } finally {
    await vite.close();
  }
});

test("Art-Net wizard saves the selected merge mode and uses server fixture tests", async () => {
  const vite = await createTestViteServer({
    server: { middlewareMode: true, ws: false },
    optimizeDeps: { noDiscovery: true },
    appType: "custom",
  });
  try {
    const {
      selectWizardScenario,
      buildWizardNetworkPayload,
      startFixtureTest,
      stopFixtureTest,
    } = await vite.ssrLoadModule("/src/ArtNetWizard.jsx");

    // Selecting merge scenario enables merge immediately so saving actually activates Merge.
    const mergeDraft = selectWizardScenario("merge", {});
    assert.equal(mergeDraft.enabled, true);
    const mergePayload = buildWizardNetworkPayload({
      host: " 192.168.1.255 ",
      protocol: "artnet",
      offset: 0,
      scenario: "merge",
      merge: { enabled: false, mode: "htp", ...mergeDraft },
    });
    assert.deepEqual(mergePayload, {
      host: "192.168.1.255",
      protocol: "artnet",
      universe_offset: 0,
      merge_in: { enabled: true, mode: "htp" },
    });

    // Switching back to direct disables merge on save even if draft previously had enabled: true.
    const directPayload = buildWizardNetworkPayload({
      host: "192.168.1.20",
      protocol: "sacn",
      offset: -1,
      scenario: "direct",
      merge: { enabled: true, mode: "ltp_luma" },
    });
    assert.deepEqual(directPayload, {
      host: "192.168.1.20",
      protocol: "sacn",
      universe_offset: -1,
      merge_in: { enabled: false },
    });

    const actions = [];
    const client = {
      async action(payload) {
        actions.push(payload);
      },
    };
    await startFixtureTest(7, client);
    await stopFixtureTest(7, client);
    assert.deepEqual(actions, [
      { a: "fixture_test_start", id: 7, dim: 50, ttl_s: 20 },
      { a: "fixture_test_stop", id: 7 },
    ]);
  } finally {
    await vite.close();
  }
});

test("universe mapping sorts the patch and validates each selected protocol", () => {
  const t = (key, values) => ru[key].replace("{universe}", values.universe).replace("{output}", values.output);
  const mapping = (universes, protocol, offset) =>
    artNetUniverseMapping(universes.map((universe) => ({ universe })), protocol, offset, t);
  assert.deepEqual(mapping([], "both", 0), { lines: ["Патч 1 → Art-Net 0 · sACN 1"], outOfRange: false });
  assert.deepEqual(mapping([3, 1, 3], "sacn", 2), {
    lines: ["Патч 1 → sACN 3", "Патч 3 → sACN 5"],
    outOfRange: false,
  });
  assert.equal(mapping([1], "both", -1).outOfRange, true);
  assert.equal(mapping([1], "both", 32767).outOfRange, false);
  assert.equal(mapping([1, 2], "artnet", 32767).outOfRange, true);
  assert.equal(mapping([1, 2], "sacn", 32767).outOfRange, false);
  assert.equal(mapping([63999], "sacn", 0).outOfRange, false);
  assert.equal(mapping([63999], "sacn", 1).outOfRange, true);
});
