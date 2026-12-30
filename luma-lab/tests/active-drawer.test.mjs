import { test } from "node:test";
import assert from "node:assert/strict";
import { existsSync } from "node:fs";
import { chromium } from "playwright";
import { createTestViteServer } from "./vite-test-server.mjs";

const output = {
  status: { driver: "artnet", mock: true, highlight: { state: "active", target: 1 } },
  connected: true,
  config: {
    show: "Performance with a long show name",
    revision: "r1",
    scenes: [{ id: "wash", label: "Wash", identity: "i1" }],
    fixtures: [
      { id: 1, label: "Front wash" },
      { id: 2, label: "Manual wash" },
      { id: 3, label: "Muted wash" },
      { id: 4, label: "White strip", type: "strip" },
      { id: 5, label: "Missing wash", missing: true },
      { id: 6, label: "Closed dimmer" },
    ],
    dmx_map: { strip: { r: 1, g: 2, b: 3, w: 4 } },
  },
  panel_running: { wash: true },
  values_meta: { live: { source: "artnet", freshness: "fresh" } },
  live: {
    1: { dim: 50, rgb: [100, 0, 0] },
    2: { dim: 25, manual: true },
    3: { dim: 80, muted: true },
    4: { dim: 0, w: 20 },
    5: { dim: 100, manual: true },
    6: { dim: 0, rgb: [0, 100, 0] },
  },
  history: { 1: { dim: { value: 5, quality: "last" } } },
};

test("active output combines scene and per-fixture readback with grandMA2 display values", async () => {
  const vite = await createTestViteServer({
    server: { middlewareMode: true, ws: false }, optimizeDeps: { noDiscovery: true }, appType: "custom",
  });
  try {
    const { getActiveOutputSummary } = await vite.ssrLoadModule("/src/ActiveOutputDrawer.jsx");
    const artnet = getActiveOutputSummary(output);
    assert.deepEqual(artnet.activeScenes.map(({ id }) => id), ["wash"]);
    assert.deepEqual(artnet.litFixtures.map(({ id, dim }) => [id, dim]), [[1, 50], [2, 25], [4, 20]]);
    assert.deepEqual(artnet.litFixtures[0].rgb, [100, 0, 0]);
    assert.deepEqual(artnet.manualFixtures.map(({ id, manual, muted, locked, isLit }) =>
      [id, manual, muted, locked, isLit]), [[2, true, false, false, true], [3, false, true, false, false]]);
    assert.equal(artnet.badgeCount, 3);

    const staleRgb = getActiveOutputSummary({
      ...output,
      values_meta: { live: { source: "artnet", freshness: "stale" } },
      live: { 4: { dim: 0, rgb: [100, 0, 0], w: 50 } },
      shown: { 4: { dim: 0, rgb: [0, 0, 0], w: 0 } },
      history: {},
    });
    assert.deepEqual(staleRgb.litFixtures, []);

    const desk = {
      status: { driver: "ma2", mock: true },
      config: { fixtures: [{ id: 1 }, { id: 2 }, { id: 3 }, { id: 4 }] },
      live: { 1: { dim: 99 }, 2: { dim: 75 } },
      history: { 1: { dim: { value: 42, quality: "last" } }, 4: { dim: { value: 0 } } },
      shown: { 3: { dim: 30 }, 4: { dim: 100 } },
      values_meta: { live: { source: "ma2", freshness: "stale" } },
    };
    assert.deepEqual(getActiveOutputSummary(desk).litFixtures.map(({ dim }) => dim), [42, 30]);
    desk.values_meta.live.freshness = "fresh";
    const demo = getActiveOutputSummary(desk);
    assert.deepEqual(demo.litFixtures.map(({ dim }) => dim), [99, 75, 30]);
    assert.equal(demo.badgeCount, 0);
  } finally {
    await vite.close();
  }
});

test("Studio and LIVE open the active drawer and dispatch targeted output actions", {
  skip: existsSync(chromium.executablePath()) ? false : "Playwright Chromium is not installed",
}, async () => {
  const vite = await createTestViteServer({
    server: { host: "127.0.0.1", port: 0, strictPort: false, ws: false },
    plugins: [{
      name: "active-drawer-fixture",
      configureServer(server) {
        server.middlewares.use("/active-drawer-test", async (_request, response) => {
          response.setHeader("Content-Type", "text/html");
          response.end(await server.transformIndexHtml("/active-drawer-test", `
            <div id="root"></div>
            <script type="module">
              import React from "react";
              import { createRoot } from "react-dom/client";
              import { Theme } from "@astryxdesign/core/theme";
              import { lumaTheme } from "/src/theme/luma.js";
              import "@astryxdesign/core/reset.css";
              import "@astryxdesign/core/astryx.css";
              import "@astryxdesign/theme-neutral/theme.css";
              import "/src/theme/luma.css";
              import "/src/styles.css";
              import "/src/artnet.css";
              import "/src/desk/desk.css";
              import { LanguageProvider } from "/src/Language.jsx";
              import App from "/src/App.jsx";
              import { bridge } from "/src/client.mjs";
              window.actions = [];
              bridge.action = async (payload) => { window.actions.push(payload); };
              bridge.blockReason = (action) => window.blocked === action ? { code: "connecting" } : null;
              bridge.connect = bridge.disconnect = () => {};
              window.publish = (patch) => bridge.publish(patch);
              window.publish(${JSON.stringify(output)});
              const e = React.createElement;
              createRoot(document.querySelector("#root")).render(e(Theme, { theme: lumaTheme, mode: "dark" },
                e(LanguageProvider, { initialLanguage: location.search === "?ru" ? "ru" : "en" }, e(App))));
            </script>`));
        });
      },
    }],
  });
  let browser;
  try {
    await vite.listen(0);
    browser = await chromium.launch();
    const page = await browser.newPage({ viewport: { width: 960, height: 900 } });
    const url = `http://127.0.0.1:${vite.httpServer.address().port}/active-drawer-test`;
    await page.goto(`${url}#fixtures`);
    const trigger = page.locator(".global-actions [data-active-drawer-trigger]");
    const drawer = page.getByRole("dialog", { name: "Active output" });
    await trigger.getByText("Scenes 1 · Manual 2", { exact: true }).waitFor();
    assert.equal(await trigger.locator(".active-drawer-trigger-label").isVisible(), false);
    const header = await page.locator(".global-bar").evaluate((bar) => ({
      scroll: bar.scrollWidth, width: bar.clientWidth,
      items: [...bar.querySelectorAll(".global-bar > *, .global-actions > *")].map((item) => [
        item.classList.item(item.classList.length - 1), Math.round(item.getBoundingClientRect().width),
      ]),
    }));
    assert.ok(header.scroll <= header.width, JSON.stringify(header));
    const box = await trigger.boundingBox();
    await trigger.click();
    await drawer.waitFor();
    assert.equal(await trigger.getAttribute("aria-expanded"), "true");
    const clickSegment = (name) => drawer.getByRole("radio", { name, exact: true }).click();
    const row = (name) => drawer.getByRole("listitem").filter({ hasText: name });
    const actions = () => page.evaluate(() => window.actions.splice(0));
    await drawer.locator(".active-cue-card .active-cue-off").click();
    await row("Front wash").getByRole("button", { name: "Turn off" }).click();
    assert.equal(await row("Muted wash").count(), 0);
    await clickSegment("Manual only (2)");
    assert.equal(await row("Front wash").count(), 0);
    await row("Manual wash").getByRole("button", { name: "Release" }).click();
    await row("Muted wash").getByRole("button", { name: "Unmute" }).click();
    assert.deepEqual(await actions(), [
      { a: "scene_off", id: "wash", scene_identity: "i1", config_revision: "r1" },
      { a: "fixture_mute", ids: [1], muted: true },
      { a: "fixture_release", ids: [2] },
      { a: "fixture_mute", ids: [3], muted: false },
    ]);
    await page.evaluate(() => {
      window.blocked = "fixture_release";
      window.publish({ bpm: 123 });
    });
    const release = row("Manual wash").getByRole("button", { name: "Release" });
    assert.ok(await release.isDisabled());
    assert.ok(await release.getAttribute("title"));
    await page.evaluate(() => {
      window.blocked = null;
      window.publish({ live: { 1: { dim: 50, rgb: [100, 0, 0] }, 2: { dim: 25, manual: true, locked: true }, 3: { dim: 80, muted: true }, 4: { dim: 0, w: 20 } } });
    });
    assert.ok(await release.isDisabled());
    assert.equal(await release.getAttribute("title"), "Locked");
    const lockedOff = row("Manual wash").getByRole("button", { name: "Turn off" });
    assert.ok(await lockedOff.isDisabled());
    assert.equal(await lockedOff.getAttribute("title"), "Locked");
    await page.evaluate(() => {
      window.publish({ live: { 1: { dim: 50, rgb: [100, 0, 0] }, 2: { dim: 25, manual: true }, 3: { dim: 80, muted: true }, 4: { dim: 0, w: 20 } } });
    });
    await clickSegment("Fixtures (3)");
    assert.equal(await drawer.locator(".active-cue-card").count(), 0);
    await row("Manual wash").getByRole("button", { name: /Manual wash/ }).first().click();
    await drawer.waitFor({ state: "hidden" });
    assert.equal(new URL(page.url()).hash, "#hall");
    assert.deepEqual(await actions(), [{ a: "select_fixtures", ids: [2] }]);

    await page.evaluate(() => {
      window.publish({ panel_running: {}, live: {}, values_meta: {}, shown: {} });
    });
    await trigger.getByText("Scenes 0 · Manual 0", { exact: true }).waitFor();
    assert.equal((await trigger.boundingBox()).width, box.width);

    await page.evaluate(() => localStorage.setItem("luma.liveMode", "true"));
    await page.reload();
    const liveTrigger = page.locator(".live-top-bar__right [data-active-drawer-trigger]");
    await liveTrigger.click();
    await drawer.waitFor();
    await page.evaluate(() => window.publish({
      status: { driver: "ma2", mock: true },
      live: {},
      shown: { 1: { dim: 60 } },
      history: {},
    }));
    await row("Front wash").getByRole("button", { name: "Turn off" }).click();
    assert.deepEqual(await actions(), [{ a: "select_fixtures", ids: [1] }, { a: "dim", v: 0 }]);
    await clickSegment("Manual only (No data)");
    await drawer.getByText("grandMA2 does not report programmer status per fixture.").waitFor();
    await drawer.getByRole("button", { name: "Clear manual control (ClearAll)" }).click();
    assert.deepEqual(await actions(), [{ a: "programmer_clear" }]);
    await page.keyboard.press("Escape");
    await drawer.waitFor({ state: "hidden" });
    assert.equal(await liveTrigger.getAttribute("aria-expanded"), "false");

    await page.evaluate(() => localStorage.removeItem("luma.liveMode"));
    await page.goto(`${url}?ru#fixtures`);
    await trigger.getByText("Сцены 1 · Вручную 2", { exact: true }).waitFor();
    for (const width of [960, 1081, 1181]) {
      await page.setViewportSize({ width, height: 900 });
      assert.ok(await page.locator(".global-bar").evaluate((bar) => bar.scrollWidth <= bar.clientWidth),
        `Russian Studio header at ${width}px`);
    }
  } finally {
    await browser?.close();
    await vite.close();
  }
});
