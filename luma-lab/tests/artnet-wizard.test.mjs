import { test } from "node:test";
import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import { createElement as element } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { createTestViteServer } from "./vite-test-server.mjs";
import { en, ru } from "../src/messages.mjs";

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
      status: { driver: "artnet", artnet: { host: "127.0.0.1", dry_run: true } },
      config: { show: "Show A", fixtures: [{ id: 1, label: "PAR" }], scenes: [] },
    };
    const network = (host, dry_run) => ({
      ...state, status: { ...state.status, artnet: { host, dry_run } },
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

      hasText(render(ArtNetEmptyHall, { onOpenGuide() {} }), "artnet.wizardTitle");
      const settings = render(ArtNetSettings, { section: "connection", onOpenGuide() {} });
      hasText(settings, "artnet.openConnectionGuide");
      hasText(settings, "artnet.loopbackWarning");
      checkSwitch(settings, true);
      checkSwitch(render(ArtNetSettings, { section: "connection", state: network("127.0.0.1", false) }), false);
    }
    assert.doesNotMatch(await readFile(new URL("../src/messages.mjs", import.meta.url), "utf8"), /собор/iu);
  } finally {
    await vite.close();
  }
});

test("Art-Net wizard merge scenario enables merge on save and stop-test releases only the tested fixture", async () => {
  const vite = await createTestViteServer({
    server: { middlewareMode: true, ws: false },
    optimizeDeps: { noDiscovery: true },
    appType: "custom",
  });
  try {
    const {
      selectWizardScenario,
      buildWizardNetworkPayload,
      clearTest,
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

    // Stopping fixture test releases ONLY that fixture, never global programmer_clear.
    const actions = [];
    const client = {
      state: { status: { capabilities: { fixture_release: true } } },
      async action(payload) {
        actions.push(payload);
      },
    };
    const job = { fixtureId: 7, needsClear: true, cancelled: false, promise: Promise.resolve() };
    await clearTest(job, client);
    assert.equal(job.cancelled, true);
    assert.equal(job.needsClear, false);
    assert.deepEqual(actions, [{ a: "fixture_release", ids: [7] }]);

    // Repeated clearTest is a no-op once cleared.
    await clearTest(job, client);
    assert.equal(actions.length, 1);

    // Fallback to programmer_clear only if backend explicitly lacks fixture_release.
    const legacyActions = [];
    const legacyClient = {
      state: { status: { capabilities: { fixture_release: false } } },
      async action(payload) {
        legacyActions.push(payload);
      },
    };
    await clearTest({ fixtureId: 7, needsClear: true, cancelled: false, promise: Promise.resolve() }, legacyClient);
    assert.deepEqual(legacyActions, [{ a: "programmer_clear" }]);
  } finally {
    await vite.close();
  }
});
