import { test } from "node:test";
import assert from "node:assert/strict";
import { existsSync } from "node:fs";
import { createElement as element } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { chromium } from "playwright";
import { createTestViteServer } from "./vite-test-server.mjs";
import { TAP_RESET_MS } from "../src/bpm.mjs";
import { en, ru } from "../src/messages.mjs";
import { activeCues, effectSmoothness, formatNavHash, parseNavState } from "../src/model.mjs";

const state = {
  config: { revision: "r1", fixtures: [{ id: 1, label: "Fixture 1" }], scenes: [
    { id: "wave", label: "Wave", identity: "i1", effect: { type: "dimmer_wave", shape: "pulse", fixture_ids: [1] } },
    { id: "chase", label: "Chase", effect: { type: "step_chaser", step_fade: 20 } },
    { id: "strobe", label: "Strobe", kind: "flash", effect: { type: "strobe", bpm_sync: false } },
    { id: "idle", label: "Idle" },
  ] },
  panel_running: { wave: true },
  faders: { chase: 70 },
  flashing: ["strobe"],
};

test("active navigation and active cues use the running, fader and flash state", () => {
  assert.deepEqual(parseNavState("#active", "hall", "system"), { page: "scenes", settingsTab: "system" });
  assert.equal(parseNavState("#bad", "active").page, "scenes");
  assert.equal(formatNavHash("active", "system"), "#scenes");
  assert.deepEqual(activeCues(state).map(({ id }) => id), ["wave", "chase", "strobe"]);
  assert.equal(effectSmoothness({ type: "dimmer_wave", waveform: "pulse" }), 0);
  assert.equal(effectSmoothness({ type: "beat_pulse" }), 0);
  assert.equal(effectSmoothness({ type: "rainbow" }), 100);
  assert.equal(effectSmoothness({ type: "color_wave", smoothness: 0 }), 0);
});

test("stage 1 labels exist in EN and RU", () => {
  const keys = [
    "nav.active", "artnet.downbeat", "artnet.smoothnessPercent",
    ...["title", "empty", "desk", "map", "off", "stopped", "go", "clearStopped", "offAll", "effect", "flash", "level",
      "tune", "smoothness", "sharp", "smooth", "hertz"].map((k) => `activeCues.${k}`),
  ];
  for (const locale of [en, ru]) {
    for (const key of keys) assert.ok(locale[key]?.trim(), key);
  }
});

test("downbeat is absent from the closed BPM control, and active cues render empty and populated states", async () => {
  const vite = await createTestViteServer({
    server: { middlewareMode: true, ws: false },
    optimizeDeps: { noDiscovery: true },
    appType: "custom",
  });
  try {
    const { LanguageProvider } = await vite.ssrLoadModule("/src/Language.jsx");
    const { default: BpmControl } = await vite.ssrLoadModule("/src/BpmControl.jsx");
    const { default: ActiveCuesView } = await vite.ssrLoadModule("/src/ActiveCuesView.jsx");
    const render = (component, props) => renderToStaticMarkup(
      element(LanguageProvider, { initialLanguage: "en" }, element(component, props)),
    );
    assert.doesNotMatch(render(BpmControl, { onSyncPhase() {}, disabled: true }), /data-bpm-downbeat/);
    const bridge = { blockReason: () => null };
    const empty = render(ActiveCuesView, { state: {}, bridge });
    assert.match(empty, /No active cues[\s\S]*Cue desk[\s\S]*Stage map/);
    assert.doesNotMatch(empty, /active-cue-card/);
    const live = render(ActiveCuesView, { state, bridge, isArtNet: true });
    assert.equal([...live.matchAll(/class="[^"]*\bactive-cue-card(?= |")/g)].length, 3);
    assert.match(live, /Wave[\s\S]*Chase[\s\S]*Strobe/);
    assert.match(live, /Speed Master/);
    assert.equal([...live.matchAll(/aria-expanded="false"/g)].length, 3);
    assert.doesNotMatch(live, /Transition smoothness|Speed multiplier|Strobe rate/);
    const staticOnly = {
      ...state,
      config: { ...state.config, scenes: state.config.scenes.map(({ effect, ...scene }) => scene) },
    };
    assert.doesNotMatch(render(ActiveCuesView, { state: staticOnly, bridge, isArtNet: true }), /Speed Master|Tune/);
    assert.match(live, /--progress:70%/);
    assert.doesNotMatch(live, /Sync phase/);
    assert.doesNotMatch(live, /Idle/);
    assert.doesNotMatch(render(ActiveCuesView, { state, bridge }), /Transition smoothness/);
  } finally {
    await vite.close();
  }
});

test("BPM and active cue controls dispatch operator actions in Chromium", {
  skip: existsSync(chromium.executablePath()) ? false : "Playwright Chromium is not installed",
}, async () => {
  const vite = await createTestViteServer({
    server: { host: "127.0.0.1", port: 0, strictPort: false, ws: false },
    plugins: [{
      name: "stage1-test-fixture",
      configureServer(server) {
        server.middlewares.use("/stage1-test", async (_request, response) => {
          response.setHeader("Content-Type", "text/html");
          response.end(await server.transformIndexHtml("/stage1-test", `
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
              import { LanguageProvider } from "/src/Language.jsx";
              import App from "/src/App.jsx";
              import BpmControl from "/src/BpmControl.jsx";
              import ActiveCuesView from "/src/ActiveCuesView.jsx";
              import ArtNetEffectStudio from "/src/ArtNetEffectStudio.jsx";
              import { bridge } from "/src/client.mjs";
              const e = React.createElement;
              const state = ${JSON.stringify(state)};
              const messages = window.operatorActions = [];
              bridge.blockReason = (action) => window.blockedAction === action ? { code: "connecting" } : null;
              bridge.action = async (payload) => { messages.push(payload); };
              bridge.connect = bridge.disconnect = () => {};
              window.publish = (patch) => bridge.publish(patch);
              const root = createRoot(document.querySelector("#root"));
              window.render = (mode = "active") => root.render(e(Theme, { theme: lumaTheme, mode: "dark" },
                e(LanguageProvider, { initialLanguage: "en" },
                  e(BpmControl, { bpm: 120, onSyncPhase: () => messages.push({ a: "bpm_downbeat" }) }),
                  mode === "studio"
                    ? e(ArtNetEffectStudio, { state, editScene: state.config.scenes[0] })
                    : e(ActiveCuesView, {
                      state: mode === "empty" ? {} : state, isArtNet: true, bridge,
                      onNavigate: (page) => messages.push({ page }),
                    })),
              ));
              window.renderApp = (language = "en") => {
                history.replaceState(null, "", "#active");
                bridge.publish({
                  ...state,
                  config: { ...state.config, show: "Performance with a long show name" },
                  status: {
                    driver: "artnet", mock: false, live_luma: true, artnet: { protocol: "artnet", dry_run: true, merge_in: { enabled: true, active: true } },
                    highlight: { state: "active", target: 1 },
                  },
                  connected: true,
                  bpm: 120,
                });
                root.render(e(Theme, { theme: lumaTheme, mode: "dark" },
                  e(LanguageProvider, { initialLanguage: language, key: language }, e(App))));
              };
              window.render("empty");
            </script>`));
        });
      },
    }],
  });
  let browser;
  try {
    await vite.listen(0);
    browser = await chromium.launch();
    const page = await browser.newPage({ viewport: { width: 390, height: 900 } });
    await page.goto(`http://127.0.0.1:${vite.httpServer.address().port}/stage1-test`, { timeout: 30000 });
    const actions = () => page.evaluate(() => window.operatorActions.splice(0));
    const downbeat = page.locator(".bpm-menu [data-bpm-downbeat]");
    const bpmReadout = page.locator("[data-bpm-readout]");
    await bpmReadout.waitFor();
    assert.equal(await page.locator("[data-bpm-downbeat]").count(), 0);
    await bpmReadout.click();
    await downbeat.click();
    assert.match(await downbeat.getAttribute("class"), /\bflash\b/);
    assert.deepEqual(await actions(), [{ a: "bpm_downbeat" }]);
    await page.keyboard.press("Escape");
    assert.ok(await page.getByRole("button", { name: "Turn all off" }).isDisabled());
    await page.getByRole("button", { name: "Cue desk" }).click();
    await page.getByRole("button", { name: "Stage map" }).click();
    assert.deepEqual(await actions(), [{ page: "scenes" }, { page: "hall" }]);

    await page.evaluate(() => window.render());
    const wave = page.locator(".active-cue-card").filter({ hasText: "Wave" });
    const chase = page.locator(".active-cue-card").filter({ hasText: "Chase" });
    const strobe = page.locator(".active-cue-card").filter({ hasText: "Strobe" });
    const speed = wave.getByRole("slider", { name: "Speed multiplier" });
    assert.equal(await speed.count(), 0);
    for (const card of [wave, chase, strobe]) {
      const tune = card.getByRole("button", { name: "Tune" });
      assert.equal(await tune.getAttribute("aria-expanded"), "false");
      await tune.click();
      assert.equal(await tune.getAttribute("aria-expanded"), "true");
    }
    await wave.getByRole("button", { name: "2×" }).click();
    await wave.getByRole("button", { name: "50%" }).click();
    await chase.getByRole("button", { name: "100%" }).click();
    await strobe.getByRole("slider", { name: "Strobe rate" }).press("ArrowRight");
    await wave.getByRole("slider", { name: "Level" }).press("ArrowLeft");
    assert.deepEqual(await actions(), [
      { a: "effect_tune", id: "wave", speed_mult: 2, persist: true },
      { a: "effect_tune", id: "wave", smoothness: 50, persist: true },
      { a: "effect_tune", id: "chase", step_fade: 100, persist: true },
      { a: "effect_tune", id: "strobe", rate_hz: 11, persist: true },
      { a: "scene_fader", id: "wave", v: 99 },
    ]);

    const { x, y, width, height } = await speed.boundingBox();
    await page.mouse.move(x + width * 0.25, y + height / 2);
    await page.mouse.down();
    await page.mouse.move(x + width * 0.75, y + height / 2);
    await page.mouse.up();
    const sliderActions = await actions();
    assert.ok(sliderActions.length >= 2);
    assert.ok(sliderActions.slice(0, -1).every(({ a, id, persist }) =>
      a === "effect_tune" && id === "wave" && persist === false));
    assert.equal(sliderActions.at(-1).persist, true);
    assert.ok(sliderActions.at(-1).speed_mult > 2);
    await wave.getByRole("button", { name: "Tune" }).click();
    assert.equal(await speed.count(), 0);

    await page.getByRole("group", { name: "Speed Master" }).getByRole("button", { name: "0.5×" }).click();
    await wave.getByRole("button", { name: "Stop Wave" }).click();
    await page.getByRole("button", { name: "Turn all off" }).click();
    assert.deepEqual((await actions()).map(({ a, id, v }) => [a, id ?? v]), [
      ["speed_master_set", 0.5], ["scene_off", "wave"],
      ["scene_off", "wave"], ["scene_off", "chase"], ["scene_off", "strobe"],
    ]);

    await page.evaluate(() => { window.blockedAction = "scene_off"; window.render(); });
    await page.getByRole("button", { name: "Turn all off" }).and(page.locator('[aria-disabled="true"]')).waitFor();
    assert.ok(await page.getByRole("button", { name: "Turn all off" }).isDisabled());
    await page.evaluate(() => window.render("studio"));
    const studio = page.locator("[data-artnet-effect-studio]");
    const smoothness = studio.getByRole("slider", { name: "Transition smoothness (%)" });
    assert.equal(await smoothness.inputValue(), "0");
    await studio.getByRole("button", { name: "50%" }).click();
    await studio.evaluate((form) => form.requestSubmit());
    await page.waitForFunction(() => window.operatorActions.some(({ a }) => a === "effect_update"));
    const [saved] = await actions();
    assert.equal(saved.a, "effect_update");
    assert.equal(saved.effect.smoothness, 50);

    await page.evaluate(() => {
      window.blockedAction = null;
      window.renderApp();
      window.tapTime = 100;
      performance.now = () => window.tapTime;
    });
    const scenesTab = page.locator(".bottom-nav").getByRole("button", { name: "Scenes (3)" });
    await scenesTab.waitFor();
    assert.equal(await scenesTab.getAttribute("aria-current"), "page");
    assert.equal(new URL(page.url()).hash, "#scenes");
    assert.equal(await page.locator(".bottom-nav button").count(), 5);
    await page.getByText("Active (3)", { exact: true }).click();
    await page.locator(".active-cues-view").waitFor();
    assert.equal(await page.getByRole("group", { name: "Scene library" }).count(), 0);

    const cards = page.locator(".active-cue-card");
    const names = () => cards.locator("h2").allTextContents();
    assert.deepEqual(await names(), ["Wave", "Chase", "Strobe"]);
    await page.evaluate(() => window.publish({ panel_running: { idle: true } }));
    const stopped = cards.filter({ hasText: "Wave" });
    await stopped.and(page.locator('[data-cue-stopped="true"]')).waitFor();
    assert.deepEqual(await names(), ["Wave", "Chase", "Strobe", "Idle"]);
    assert.ok(await stopped.getByRole("slider", { name: "Level" }).isDisabled());
    await stopped.getByRole("button", { name: "Turn on" }).click();
    assert.deepEqual(await actions(), [{ a: "scene_go", id: "wave", scene_identity: "i1", config_revision: "r1" }]);
    await page.getByRole("button", { name: "Remove stopped cues" }).click();
    await stopped.waitFor({ state: "detached" });
    assert.deepEqual(await names(), ["Chase", "Strobe", "Idle"]);

    await page.evaluate(() => window.publish({ panel_running: {}, faders: {}, flashing: [] }));
    await page.getByRole("button", { name: "Remove stopped cues" }).waitFor();
    await page.getByText("Cards", { exact: true }).click();
    await page.getByText("Active", { exact: true }).click();
    await page.getByRole("heading", { name: "No active cues" }).waitFor();
    await page.getByRole("button", { name: "Cue desk" }).click();
    await page.locator(".active-cues-view").waitFor({ state: "detached" });

    await page.setViewportSize({ width: 1440, height: 900 });
    const tap = page.locator("[data-bpm-tap]");
    const tapAt = async (now) => {
      await page.evaluate((time) => { window.tapTime = time; }, now);
      await tap.click();
      return actions();
    };
    assert.deepEqual(await tapAt(100), [{ a: "effect_phase_reset" }]);
    assert.deepEqual(await tapAt(600), [{ a: "bpm_set", bpm: 120 }]);
    assert.deepEqual(await tapAt(1100), [{ a: "bpm_set", bpm: 120 }]);
    assert.deepEqual(await tapAt(1101 + TAP_RESET_MS), [{ a: "effect_phase_reset" }]);
    await page.evaluate(() => { window.blockedAction = "effect_phase_reset"; });
    assert.deepEqual(await tapAt(1102 + 2 * TAP_RESET_MS), []);
    await page.evaluate(() => {
      window.blockedAction = null;
      window.publish({ status: { driver: "ma2", mock: true } });
    });
    assert.deepEqual(await tapAt(1103 + 3 * TAP_RESET_MS), []);

    for (const language of ["en", "ru"]) {
      await page.evaluate((locale) => window.renderApp(locale), language);
      await page.locator(".connection-button").filter({ hasText: language === "ru" ? "Подключить" : "Connect" }).waitFor();
      for (const width of [1280, 1366, 1440, 1481, 1920]) {
        await page.setViewportSize({ width, height: 900 });
        await page.locator(".main-nav .nav-count-badge").waitFor();
        await page.evaluate(() => new Promise(resolve => requestAnimationFrame(() => requestAnimationFrame(resolve))));
        const header = await page.locator(".global-bar").evaluate((bar) => ({
          scrollWidth: bar.scrollWidth, clientWidth: bar.clientWidth,
          items: [...bar.querySelectorAll(".global-bar > *, .global-actions > *")].map((el) => {
            const rect = el.getBoundingClientRect();
            return [el.classList.item(el.classList.length - 1), Math.round(rect.left), Math.round(rect.right)];
          }).filter(([, left, right]) => right > left),
        }));
        assert.ok(header.scrollWidth <= header.clientWidth, `${language}, ${width}px: ${JSON.stringify(header)}`);
      }
    }
  } finally {
    try {
      await browser?.close();
    } finally {
      await vite.close();
    }
  }
});
