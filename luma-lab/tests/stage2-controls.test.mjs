import { test } from "node:test";
import assert from "node:assert/strict";
import { createServer as createHttpServer } from "node:http";
import { once } from "node:events";
import { chromium } from "playwright";
import { createTestViteServer } from "./vite-test-server.mjs";

const fixtures = [
  { id: 1, label: "RGBW", color: "rgb", channels: [{ role: "white" }], type: "par", x: 120, y: 120 },
  { id: 2, label: "RGB", color: "rgb", channels: [{ role: "red" }], type: "par", x: 250, y: 170 },
];
const cue = { id: "cue", label: "Test cue", storage: "local", kind: "scene", fade_in_s: 0, fade_out_s: 3 };

test("Stage 2 controls send independent RGBW and cue fade actions and save the selected scene options", async () => {
  const vite = await createTestViteServer({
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
              import Scenes, { RecordSceneModal, SceneCards, SceneCardSettings } from "/src/Scenes.jsx";
              import ScenesDesk from "/src/ScenesDesk.jsx";
              import ActiveCuesView from "/src/ActiveCuesView.jsx";
              import { bridge } from "/src/client.mjs";

              const e = React.createElement;
              const fixtures = ${JSON.stringify(fixtures)};
              const cue = ${JSON.stringify(cue)};
              const effectScenes = [
                { ...cue, id: "single", label: "Long lighting effect label that needs two lines", effect: { type: "rainbow" } },
                { ...cue, id: "multi", kind: "layer", effects: [{ type: "strobe" }, { type: "blinder" }] },
                { ...cue, id: "inactive", kind: "flash", effect: { type: "strobe" } },
                cue,
              ];
              const libraryScenes = [...effectScenes, ...Array.from({ length: 6 }, (_, index) => ({
                ...cue, id: "extra-" + index, label: "Cue " + (index + 5),
              }))];
              const root = createRoot(document.querySelector("#root"));
              const show = { source: "artnet", state: "matched" };
              const state = {
                status: { driver: "artnet", mock: true, safety: { mode: "full" }, show, readiness: {
                  show,
                  actions: {
                    light: { color: null, white: null, scene_go: null, scene_off: null, scene_fader: null },
                    plan: { scene_create: null, scene_set_fade: null, scene_local_update: null,
                      scene_delete: null, scene_reorder: null, scene_kind_set: null },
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

              window.render = (mode = "inspector", ids = [1]) => {
                const scenes = mode === "library" || mode === "grid-cards" ? libraryScenes
                  : mode === "effect-cards" || mode === "record-effects" ? effectScenes : [cue];
                const config = { ...state.config, scenes };
                bridge.state = { ...bridge.state, ...state, config, selected: ids,
                  panel_running: { ...state.panel_running, single: true, multi: true },
                };
                const props = { state: bridge.state, slots: [] };
                const views = {
                  inspector: e(Inspector, { ...props, selected: fixtures.filter(({ id }) => ids.includes(id)),
                    tools: {}, visuals: {}, fade: 2, step: 1 }),
                  map: e(Stage, { ...props, top: true }),
                  record: e(RecordSceneModal, { ...props, onClose: () => window.render("menu") }),
                  "record-effects": e(RecordSceneModal, { ...props, onClose: () => window.render("menu") }),
                  "effect-cards": e(SceneCards, { ...props, full: true }),
                  "grid-cards": e(SceneCards, { ...props, full: true }),
                  library: e(Scenes, { ...props, onEditEffect: (scene) => { window.editedScene = scene.id; } }),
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
    page.setDefaultTimeout(10000);
    page.setDefaultNavigationTimeout(30000);
    await page.goto(`http://127.0.0.1:${http.address().port}/stage2-test`);
    const actions = () => page.evaluate(() => window.actions.splice(0));
    const slider = (channel) => page.locator(`[data-rgbw-channel="${channel}"]`);
    const rgbw = page.locator("[data-rgbw-collapsible]").getByRole("button", { name: "RGBW channels RGBW %", exact: true });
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

    await page.evaluate(() => window.render("inspector", [2]));
    await slider("w").waitFor({ state: "detached" });
    const rgb = page.locator("[data-rgbw-collapsible]").getByRole("button", { name: "RGB channels RGB %", exact: true });
    assert.equal(await rgb.getAttribute("aria-expanded"), "false");
    await rgb.click();
    assert.equal(await slider("r").inputValue(), "40");
    assert.equal(await page.locator("[data-rgbw-white-zero]").count(), 0);
    await page.evaluate(() => window.render("map"));
    await page.locator('[data-fixture-manual="1"]').waitFor();
    await page.locator('[data-fixture-muted="1"]').waitFor();

    await page.evaluate(() => window.render("record"));
    await page.locator(".record-scene-form input[type=text]").first().fill("Recorded cue");
    await fade.getByRole("group", { name: "Fade in (s)" }).getByRole("button", { name: "−0.5s", exact: true }).click();
    const fadeOut = fade.getByRole("spinbutton", { name: "Fade out (s)" });
    await fadeOut.fill("2.7");
    await fadeOut.press("Tab");
    await page.locator(".record-scene-form button[type=submit]").click();
    assert.deepEqual(await actions(), [
      { a: "scene_create", storage: "local", kind: "scene", include_effects: true, label: "Recorded cue", scope: "all", fade_in_s: 0, fade_out_s: 2.7 },
    ]);

    await page.evaluate(() => window.render("record-effects"));
    const onlySelected = page.getByRole("checkbox", { name: "Only selected fixtures (1)" });
    const includeEffects = page.getByRole("checkbox", { name: "Include active effects (2)" });
    await includeEffects.waitFor();
    assert.equal(await includeEffects.isChecked(), true);
    assert.equal(await onlySelected.isChecked(), false);
    await page.getByText("Replaces the current scene (active layers stay on top)", { exact: true }).waitFor();
    await page.getByRole("radio", { name: "Layer", exact: true }).click();
    await page.getByText("Layers over the current scene (toggle on/off)", { exact: true }).waitFor();
    assert.equal(await onlySelected.isChecked(), true);
    assert.equal(await includeEffects.count(), 0);
    await page.getByRole("radio", { name: "Scene", exact: true }).click();
    assert.equal(await onlySelected.isChecked(), false);
    await onlySelected.click();
    await page.getByRole("radio", { name: "Layer", exact: true }).click();
    await page.getByRole("radio", { name: "Scene", exact: true }).click();
    assert.equal(await onlySelected.isChecked(), true);
    await onlySelected.click();
    await includeEffects.click();
    await page.locator(".record-scene-form input[type=text]").first().fill("Without effects");
    await page.locator(".record-scene-form button[type=submit]").click();
    assert.deepEqual(await actions(), [
      { a: "scene_create", storage: "local", kind: "scene", include_effects: false, label: "Without effects", scope: "all" },
    ]);

    await page.getByRole("button", { name: "Card mode" }).click();
    const fadeIn = fade.getByRole("spinbutton", { name: "Fade in (s)" });
    const fadeInSteps = fade.getByRole("group", { name: "Fade in (s)" });
    const fadeOutSteps = fade.getByRole("group", { name: "Fade out (s)" });
    const minusIn = fadeInSteps.getByRole("button", { name: "−0.5s" });
    const plusIn = fadeInSteps.getByRole("button", { name: "+0.5s" });
    assert.equal(await fadeIn.inputValue(), "0");
    await minusIn.click({ trial: true });
    const inputBox = await fadeIn.locator("..").boundingBox();
    const minusBox = await minusIn.boundingBox();
    const plusBox = await plusIn.boundingBox();
    assert.ok(minusBox.x >= inputBox.x + inputBox.width && plusBox.x > minusBox.x);
    assert.ok(Math.abs((inputBox.y + inputBox.height / 2) - (minusBox.y + minusBox.height / 2)) <= 2, JSON.stringify({ inputBox, minusBox }));
    await fadeIn.fill("");
    await fadeIn.press("Tab");
    await minusIn.click();
    assert.equal(await fadeIn.inputValue(), "0");
    await minusIn.click();
    assert.equal(await fadeIn.inputValue(), "0");
    await fadeIn.fill("");
    await fadeIn.press("Tab");
    await plusIn.click();
    assert.equal(await fadeIn.inputValue(), "0.5");
    const menuFadeOut = fade.getByRole("spinbutton", { name: "Fade out (s)" });
    await fadeOutSteps.getByRole("button", { name: "−0.5s" }).click();
    assert.equal(await menuFadeOut.inputValue(), "2.5");
    await menuFadeOut.fill("59.8");
    await menuFadeOut.press("Tab");
    await fadeOutSteps.getByRole("button", { name: "+0.5s" }).click();
    assert.equal(await menuFadeOut.inputValue(), "60");
    await fade.getByRole("button", { name: "Apply" }).click();
    assert.deepEqual(await actions(), [{ a: "scene_set_fade", id: "cue", fade_in_s: 0.5, fade_out_s: 60 }]);
    await page.getByRole("button", { name: "Card mode" }).click();
    await fade.getByRole("button", { name: "Reset" }).click();
    assert.deepEqual(await actions(), [{ a: "scene_set_fade", id: "cue", fade_in_s: null, fade_out_s: null }]);

    await page.evaluate(() => window.render("effect-cards"));
    const cards = page.locator(".scene-card");
    await cards.last().waitFor();
    await page.locator('[data-scene-id="single"]').getByRole("img", { name: "Rainbow" }).waitFor();
    await page.locator('[data-scene-id="multi"]').getByRole("img", { name: "Effects: 2" }).waitFor();
    for (const width of [1280, 360]) {
      await page.setViewportSize({ width, height: 800 });
      const boxes = await cards.evaluateAll((elements) => elements.map((card) => {
        const { width, height, bottom, top } = card.getBoundingClientRect();
        const contentBottom = card.querySelector(".scene-detail").getBoundingClientRect().bottom;
        return { width, height, top, overflow: contentBottom - bottom };
      }));
      assert.ok(boxes.every(({ width, height, overflow }) => Math.abs(width - height) < 1 && overflow < 1));
      if (width === 1280) assert.ok(boxes.every(({ top }) => top === boxes[0].top));
    }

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
    await page.setViewportSize({ width: 1920, height: 1080 });
    await page.evaluate(() => window.render("grid-cards"));
    await cards.nth(9).waitFor();
    const rows = await cards.evaluateAll((elements) => elements.map((card) => card.offsetTop));
    assert.equal(rows.filter((top) => top === rows[0]).length, 8);

    await page.evaluate(() => window.render("library"));
    const toolbar = page.locator(".scenes-toolbar-row");
    const cardsMode = toolbar.getByText("Cards", { exact: true });
    const deskMode = toolbar.getByText("Desk", { exact: true });
    const activeMode = toolbar.getByText(/^Active/);
    const deleteToggle = page.locator(".scenes-delete-toggle");
    const position = async (target) => {
      const { x, y } = await target.boundingBox();
      return { x, y };
    };
    for (const width of [1920, 360]) {
      await page.setViewportSize({ width, height: 1080 });
      await cardsMode.click();
      const anchor = await position(cardsMode);
      for (const mode of [deskMode, activeMode, cardsMode]) {
        await mode.click();
        assert.deepEqual(await position(cardsMode), anchor);
      }
      const shortcuts = page.locator(".section-heading .button-row .ax-btn").nth(1);
      const shortcutsBox = await position(shortcuts);
      await deleteToggle.click();
      await page.locator(".scenes-delete-bar").waitFor();
      assert.deepEqual(await position(cardsMode), anchor);
      assert.deepEqual(await position(shortcuts), shortcutsBox);
      await deleteToggle.click();
    }

    await page.setViewportSize({ width: 1920, height: 1080 });
    await deskMode.click();
    const desk = page.locator("[data-scenes-desk]");
    const grid = desk.locator(".desk-grid");
    const channel = (id) => desk.locator('[data-desk-channel="' + id + '"]');
    const card = (id) => channel(id).locator(".desk-channel-card");
    const box = await channel("single").locator(".desk-channel-fader").boundingBox();
    assert.ok(box.y >= (await card("single").boundingBox()).y + (await card("single").boundingBox()).height);
    assert.ok(box.y + box.height <= 1080);
    for (const [width, columns] of [[1920, 8], [800, 4], [360, 2]]) {
      await page.setViewportSize({ width, height: 1080 });
      assert.equal(await grid.evaluate((element) => getComputedStyle(element).gridTemplateColumns.split(" ").length), columns);
    }
    await page.setViewportSize({ width: 1920, height: 1080 });
    await card("single").locator(".desk-ch-num").click();
    await card("extra-0").getByRole("button", { name: "Cue 5" }).press("Enter");
    await card("inactive").locator(".desk-ch-title").click();
    await card("single").getByRole("button", { name: "Edit" }).click();
    assert.equal(await page.evaluate(() => window.editedScene), "single");
    await card("single").getByRole("button", { name: "Card mode" }).click();
    await page.locator(".scene-settings-menu").waitFor();
    await page.keyboard.press("Escape");
    await card("multi").locator(".scene-kind-chip").click();
    await page.keyboard.press("Escape");
    assert.deepEqual(await actions(), [
      { a: "scene_off", id: "single" },
      { a: "scene_go", id: "extra-0" },
    ]);

    const bank = desk.getByRole("button", { name: "Bank 2 (9–16)" });
    const bankPosition = await position(bank);
    await desk.getByRole("button", { name: "Reorder" }).click();
    assert.deepEqual(await position(bank), bankPosition);
    await card("single").locator(".desk-ch-title").click();
    await card("single").getByRole("button", { name: "Move right" }).click();
    const [reorder] = await actions();
    assert.equal(reorder?.a, "scene_reorder");
    assert.deepEqual(reorder.ids.slice(0, 3), ["multi", "single", "inactive"]);
    await desk.getByRole("button", { name: "Done" }).click();
    assert.deepEqual(await position(bank), bankPosition);
  } finally {
    try {
      await browser?.close();
    } finally {
      await vite.close();
      if (http.listening) await new Promise((resolve) => http.close(resolve));
    }
  }
});
