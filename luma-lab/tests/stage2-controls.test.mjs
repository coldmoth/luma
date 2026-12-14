import { test } from "node:test";
import assert from "node:assert/strict";
import { createServer as createHttpServer } from "node:http";
import { once } from "node:events";
import { chromium } from "playwright";
import { createServer } from "vite";

const fixtures = [
  { id: 1, label: "RGBW", color: "rgb", channels: [{ role: "white" }], type: "par", x: 120, y: 120 },
  { id: 2, label: "RGB", color: "rgb", channels: [{ role: "red" }], type: "par", x: 250, y: 170 },
];
const cue = { id: "cue", label: "Test cue", storage: "local", kind: "scene", fade_in_s: 0, fade_out_s: 3 };

test("Stage 2 controls send independent RGBW, fixture override and cue fade actions", async () => {
  const vite = await createServer({
    server: { middlewareMode: true, ws: false },
    appType: "custom",
    plugins: [{
      name: "stage2-test-fixture",
      configureServer(server) {
        server.middlewares.use("/stage2-test", async (_request, response) => {
          response.setHeader("Content-Type", "text/html");
          response.end(await server.transformIndexHtml("/stage2-test", `
            <div id="root"></div>
            <script type="module">
              import React from "react";
              import { createRoot } from "react-dom/client";
              import "@astryxdesign/core/reset.css";
              import "@astryxdesign/core/astryx.css";
              import "@astryxdesign/theme-neutral/theme.css";
              import { Theme } from "@astryxdesign/core/theme";
              import { lumaTheme } from "/src/theme/luma.js";
              import "/src/theme/luma.css";
              import "/src/styles.css";
              import "/src/artnet.css";
              import { LanguageProvider } from "/src/Language.jsx";
              import Inspector from "/src/Inspector.jsx";
              import Stage from "/src/Stage.jsx";
              import { RecordSceneModal, SceneCards, SceneCardSettings } from "/src/Scenes.jsx";
              import ScenesDesk from "/src/ScenesDesk.jsx";
              import ActiveCuesView from "/src/ActiveCuesView.jsx";
              import { bridge } from "/src/client.mjs";

              const e = React.createElement;
              const fixtures = ${JSON.stringify(fixtures)};
              const cue = ${JSON.stringify(cue)};
              const root = createRoot(document.querySelector("#root"));
              const show = { source: "artnet", state: "matched" };
              const state = {
                status: { driver: "artnet", mock: true, safety: { mode: "full" }, show, readiness: {
                  show,
                  actions: {
                    light: { color: null, white: null, fixture_mute: null, fixture_release: null },
                    plan: { scene_create: null, scene_set_fade: null, scene_local_update: null },
                  },
                }},
                config: { revision: "r1", fixtures, scenes: [cue] },
                selected: [1],
                live: { 1: { w: 42, manual: true }, 2: { muted: true } },
                history: {
                  1: { rgb: { value: [10, 20, 30], quality: "confirmed" }},
                  2: { rgb: { value: [40, 50, 60], quality: "confirmed" }},
                },
                panel_running: { cue: true },
              };
              const actions = window.actions = [];
              bridge.socket = {
                readyState: 1,
                send(raw) {
                  const { request_id, config_revision, blackout_epoch, ...payload } = JSON.parse(raw);
                  actions.push(payload);
                  queueMicrotask(() => {
                    const pending = bridge.pending.get(request_id);
                    clearTimeout(pending.timer);
                    bridge.pending.delete(request_id);
                    pending.resolve({ ok: true });
                  });
                },
              };

              window.render = (mode = "inspector", ids = [1], live = state.live) => {
                bridge.state = { ...bridge.state, ...state, selected: ids, live };
                const props = { state: bridge.state, slots: [] };
                const views = {
                  inspector: e(Inspector, { ...props, selected: fixtures.filter(({ id }) => ids.includes(id)),
                    tools: {}, visuals: {}, fade: 2, step: 1 }),
                  map: e(Stage, { ...props, top: true }),
                  record: e(RecordSceneModal, { ...props, onClose: () => window.render("menu") }),
                  menu: e(SceneCardSettings, { scene: cue, isArtNet: true }),
                  cards: e(SceneCards, { ...props, full: true }),
                  desk: e(ScenesDesk, { ...props, filter: "all" }),
                  active: e(ActiveCuesView, { ...props, isArtNet: true, bridge }),
                };
                root.render(e(Theme, { theme: lumaTheme, mode: "dark" },
                  e(LanguageProvider, { initialLanguage: "en" }, views[mode])));
              };
              window.render();
            </script>`));
        });
      },
    }],
  });
  const http = createHttpServer(vite.middlewares);
  let browser;
  try {
    http.listen(0, "127.0.0.1");
    await once(http, "listening");
    browser = await chromium.launch();
    const page = await browser.newPage();
    page.setDefaultTimeout(5000);
    await page.goto(`http://127.0.0.1:${http.address().port}/stage2-test`);
    const actions = () => page.evaluate(() => window.actions.splice(0));
    const slider = (channel) => page.locator(`[data-rgbw-channel="${channel}"]`);
    const rgbw = page.locator("[data-rgbw-collapsible]").getByRole("button", { name: "RGBW channels RGBW %", exact: true });
    const mute = page.locator("[data-fixture-mute-btn]");
    const release = page.locator("[data-fixture-release-btn]");
    const fade = page.locator("[data-cue-fade-control]");
    const hex = page.getByRole("textbox", { name: "Color HEX" });

    assert.equal(await rgbw.getAttribute("aria-expanded"), "false");
    assert.equal(await slider("r").isVisible(), false);
    await rgbw.click();
    assert.equal(await rgbw.getAttribute("aria-expanded"), "true");
    assert.equal(await slider("r").inputValue(), "10");
    assert.equal(await slider("g").inputValue(), "20");
    assert.equal(await slider("b").inputValue(), "30");
    assert.equal(await slider("w").inputValue(), "42");
    for (const [channel, pct] of [["r", "10%"], ["g", "20%"], ["b", "30%"], ["w", "42%"]]) {
      assert.equal(await slider(channel).evaluate((input) => input.style.getPropertyValue("--progress")), pct);
    }
    const startHex = await hex.inputValue();
    await slider("r").press("ArrowRight");
    const blueEntry = page.getByRole("spinbutton", { name: "B (%)" });
    await blueEntry.fill("75");
    await blueEntry.press("Enter");
    assert.equal(await hex.inputValue(), startHex);
    await page.getByRole("button", { name: "Color #fff0d5" }).click();
    assert.equal(await hex.inputValue(), startHex);
    await slider("w").press("ArrowRight");
    await page.locator("[data-rgbw-white-zero]").click();
    assert.deepEqual(await actions(), [
      { a: "color", r: 10.1, g: 20, b: 30, fade: 2 },
      { a: "color", r: 10.1, g: 20, b: 75, fade: 2 },
      { a: "color", r: 100, g: 94.1, b: 83.5, fade: 2 },
      { a: "white", v: 43, fade: 2 },
      { a: "white", v: 0, fade: 2 },
    ]);

    await page.getByText("Manual override", { exact: true }).waitFor();
    assert.equal(await mute.textContent(), "Mute");
    assert.equal(await mute.getAttribute("title"), "Force fixture off above all active scenes and effects (keeps saved levels)");
    await mute.click();
    await release.click();
    assert.deepEqual(await actions(), [
      { a: "fixture_mute", ids: [1], muted: true },
      { a: "fixture_release", ids: [1] },
    ]);
    await page.evaluate(() => window.render("inspector", [1, 2]));
    await page.getByText("Muted", { exact: true }).waitFor();
    await mute.click();
    await release.click();
    assert.deepEqual(await actions(), [
      { a: "fixture_mute", ids: [1, 2], muted: true },
      { a: "fixture_release", ids: [1, 2] },
    ]);
    await page.evaluate(() => window.render("inspector", [2]));
    await slider("w").waitFor({ state: "detached" });
    const rgb = page.locator("[data-rgbw-collapsible]").getByRole("button", { name: "RGB channels RGB %", exact: true });
    assert.equal(await rgb.getAttribute("aria-expanded"), "false");
    await rgb.click();
    assert.equal(await slider("r").inputValue(), "40");
    assert.equal(await page.locator("[data-rgbw-white-zero]").count(), 0);
    await page.getByRole("button", { name: "Unmute", exact: true }).click();
    assert.deepEqual(await actions(), [{ a: "fixture_mute", ids: [2], muted: false }]);
    await page.evaluate(() => window.render("inspector", [2], { 2: { manual: false, muted: false } }));
    await release.and(page.locator('[aria-disabled="true"]')).waitFor();

    await page.evaluate(() => window.render("map"));
    await page.locator('[data-fixture-manual="1"]').waitFor();
    await page.locator('[data-fixture-muted="1"]').waitFor();

    await page.evaluate(() => window.render("record"));
    await page.locator(".record-scene-form input[type=text]").first().fill("Recorded cue");
    await fade.getByRole("group", { name: "Fade in (s)" }).getByRole("button", { name: "0s", exact: true }).click();
    const fadeOut = fade.getByRole("spinbutton", { name: "Fade out (s)" });
    await fadeOut.fill("2.7");
    await fadeOut.press("Tab");
    await page.locator(".record-scene-form button[type=submit]").click();
    assert.deepEqual(await actions(), [
      { a: "scene_create", storage: "local", kind: "scene", label: "Recorded cue", scope: "all", fade_in_s: 0, fade_out_s: 2.7 },
    ]);

    await page.getByRole("button", { name: "Card mode" }).click();
    const fadeIn = fade.getByRole("spinbutton", { name: "Fade in (s)" });
    assert.equal(await fadeIn.inputValue(), "0");
    await fadeIn.fill("");
    await fadeIn.press("Tab");
    await fade.getByRole("group", { name: "Fade out (s)" }).getByRole("button", { name: "1.5s", exact: true }).click();
    await fade.getByRole("button", { name: "Apply" }).click();
    assert.deepEqual(await actions(), [{ a: "scene_set_fade", id: "cue", fade_in_s: null, fade_out_s: 1.5 }]);
    await page.getByRole("button", { name: "Card mode" }).click();
    await fade.getByRole("button", { name: "Reset" }).click();
    assert.deepEqual(await actions(), [{ a: "scene_set_fade", id: "cue", fade_in_s: null, fade_out_s: null }]);

    for (const [mode, selector] of [["cards", ".scene-detail"], ["desk", ".desk-channel"], ["active", ".active-cue-card"]]) {
      await page.evaluate((view) => window.render(view), mode);
      const badge = page.locator(`${selector} [data-cue-fade-badge]`);
      await badge.waitFor();
      assert.equal(await badge.textContent(), "↗ 0s · ↘ 3s");
      if (mode === "active") continue;
      const snapshot = page.getByRole("button", { name: "Update snapshot" });
      assert.equal(await snapshot.count(), 0);
      await page.getByRole("button", { name: "Card mode" }).click();
      const menu = page.locator(".scene-settings-menu");
      await menu.getByText("Overwrites this scene with the current live output (including active layers).", { exact: true }).waitFor();
      await menu.getByRole("button", { name: "Update snapshot" }).click();
      await menu.getByRole("button", { name: "Snapshot updated" }).waitFor();
      assert.deepEqual(await actions(), [{ a: "scene_local_update", id: "cue" }]);
      await page.keyboard.press("Escape");
      await menu.waitFor({ state: "detached" });
    }
  } finally {
    await browser?.close();
    await vite.close();
    if (http.listening) await new Promise((resolve) => http.close(resolve));
  }
});
