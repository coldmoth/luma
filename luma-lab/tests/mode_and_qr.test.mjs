import assert from "node:assert/strict";
import { after, test } from "node:test";
import react from "@vitejs/plugin-react";
import { createElement as element } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { createTestViteServer } from "./vite-test-server.mjs";
import { en, ru } from "../src/messages.mjs";

const vite = await createTestViteServer({
  configFile: false,
  plugins: [react()],
  server: { middlewareMode: true, ws: false },
  optimizeDeps: { noDiscovery: true },
  appType: "custom",
});
after(() => vite.close());

const { default: ArtNetSettings, selectArtNetQrUrls } = await vite.ssrLoadModule("/src/ArtNetSettings.jsx");
const { resolveRestartComplete, resolveRuntimeModes } = await vite.ssrLoadModule("/src/ModeSwitcherCard.jsx");
const { LanguageProvider } = await vite.ssrLoadModule("/src/Language.jsx");

test("Art-Net QR URLs are available only when the network provides a LAN address", () => {
  const lan = "http://192.168.1.5:8080/luma/";
  assert.deepEqual(selectArtNetQrUrls(null), { loopbackOnly: false, urls: [] });
  assert.deepEqual(
    selectArtNetQrUrls({ loopback_only: true, urls: [lan], primary_url: "http://localhost:8080/luma/" }),
    { loopbackOnly: true, urls: [] },
  );
  assert.deepEqual(
    selectArtNetQrUrls({ urls: [null, lan, ""], primary_url: "http://localhost:8080/luma/" }),
    { loopbackOnly: false, urls: [lan] },
  );
  assert.deepEqual(selectArtNetQrUrls({ urls: [], primary_url: lan }), { loopbackOnly: false, urls: [lan] });
  for (const host of ["localhost", "localhost.", "127.0.0.1", "127.0.0.2", "[::1]"]) {
    assert.deepEqual(selectArtNetQrUrls({ urls: [], primary_url: `http://${host}:8080/` }), {
      loopbackOnly: false,
      urls: [],
    });
  }
});

test("Art-Net connection settings render the mode card and tablet help without using the page URL as a QR fallback", () => {
  const previousWindow = globalThis.window;
  globalThis.window = { location: { hostname: "localhost", href: "http://localhost:8080/luma/" } };
  try {
    const markup = renderToStaticMarkup(element(LanguageProvider, { initialLanguage: "en" },
      element(ArtNetSettings, { state: { status: { driver: "artnet" } }, section: "connection" }),
    ));
    assert.match(markup, /data-runtime-mode-card/);
    assert.match(markup, /data-artnet-qr-card.*data-artnet-network-card.*data-artnet-merge-card/);
    assert.ok(markup.includes(en["settings.qrUnavailable"]));
    assert.ok(markup.includes(en["wizard.step3.tabletHelpTrigger"]));
    assert.doesNotMatch(markup, /qr-plate|http:\/\/localhost:8080\/luma\//);
  } finally {
    if (previousWindow === undefined) delete globalThis.window;
    else globalThis.window = previousWindow;
  }
});

test("restart completion requires an OK response and a different process instance", () => {
  assert.equal(resolveRestartComplete({ ok: true, instance: "new" }, "old"), true);
  assert.equal(resolveRestartComplete({ ok: true, instance: "old" }, "old"), false);
  assert.equal(resolveRestartComplete({ ok: false, instance: "new" }, "old"), false);
  assert.equal(resolveRestartComplete({ instance: "new" }, "old"), false);
  assert.equal(resolveRestartComplete({ ok: true }, "old"), false);
  assert.equal(resolveRestartComplete({ ok: true, instance: "new" }, null), false);
  assert.equal(resolveRestartComplete(null, "old"), false);
});

test("runtime modes use the API options and fall back to bridge status in development", () => {
  const availableModes = ["artnet", "ma2", "mock"];
  assert.deepEqual(resolveRuntimeModes(null, { driver: "artnet" }), { activeMode: "artnet", availableModes });
  assert.deepEqual(resolveRuntimeModes(null, { mock: true }), { activeMode: "mock", availableModes });
  assert.deepEqual(resolveRuntimeModes(null, {}), { activeMode: "ma2", availableModes });
  assert.deepEqual(
    resolveRuntimeModes({ mode: "mock", available_modes: ["mock", "artnet", "unknown", "mock"] }, { driver: "artnet" }),
    { activeMode: "mock", availableModes: ["mock", "artnet"] },
  );
  assert.deepEqual(
    resolveRuntimeModes({ mode: "ma2", available_modes: [] }, { mock: true }),
    { activeMode: "ma2", availableModes: [] },
  );
});

test("English and Russian define every mode switcher and tablet help message", () => {
  const keys = [
    "settings.runtimeModeTitle",
    "settings.runtimeModeHint",
    "settings.runtimeMode.artnet",
    "settings.runtimeMode.ma2",
    "settings.runtimeMode.mock",
    "settings.runtimeModeSwitch",
    "settings.runtimeModeLocalOnly",
    "settings.runtimeModeSavedManualRestart",
    "settings.runtimeModeRestarting",
    "settings.runtimeModeSwitchError",
    "settings.runtimeModeRestartTimeout",
    "wizard.step3.tabletHelpTrigger",
    "wizard.step3.tabletHelpFirewall",
    "wizard.step3.tabletHelpPrivate",
    "wizard.step3.tabletHelpMacFirewall",
    "wizard.step3.tabletHelpMacLocalNetwork",
    "wizard.step3.tabletHelpMacLaunch",
    "wizard.step3.tabletHelpNetworkTitle",
    "wizard.step3.tabletHelpSameNetwork",
    "wizard.step3.tabletHelpVpnIsolation",
  ].sort();
  for (const messages of [en, ru]) {
    assert.deepEqual(Object.keys(messages).filter((key) => /^(settings\.runtimeMode|wizard\.step3\.tabletHelp)/.test(key)).sort(), keys);
    for (const key of keys) assert.ok(messages[key]?.trim(), key);
  }
});
