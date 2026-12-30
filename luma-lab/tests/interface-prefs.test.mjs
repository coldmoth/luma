import { test } from "node:test";
import assert from "node:assert/strict";
import { createServer as createHttpServer } from "node:http";
import { once } from "node:events";
import { chromium } from "playwright";
import { createTestViteServer } from "./vite-test-server.mjs";
import {
  DEFAULT_UI_PREFS,
  SCENE_TILE_COL_OPTIONS,
  UI_DENSITY_OPTIONS,
  UI_PRESETS,
  getUiPreset,
  matchUiPreset,
  normalizeUiPrefs,
} from "../src/uiPrefs.mjs";
import { en, ru } from "../src/messages.mjs";

test("normalizeUiPrefs fills defaults and sanitizes invalid values", () => {
  assert.deepEqual(normalizeUiPrefs(null), { ...DEFAULT_UI_PREFS });
  assert.deepEqual(normalizeUiPrefs(undefined), { ...DEFAULT_UI_PREFS });
  assert.deepEqual(
    normalizeUiPrefs({
      scenesTileCols: 99,
      scenesDefaultView: "invalid",
      uiDensity: "huge",
      confirmBlackout: "yes",
      hallShowMultiSelect: false,
      scenesGroupByKind: false,
    }),
    {
      ...DEFAULT_UI_PREFS,
      hallShowMultiSelect: false,
      scenesGroupByKind: false,
    },
  );
  assert.equal(normalizeUiPrefs({ scenesTileCols: "4" }).scenesTileCols, 4);
  assert.equal(normalizeUiPrefs({ scenesTileCols: 6 }).scenesTileCols, 6);
  assert.equal(normalizeUiPrefs({ scenesDefaultView: "desk" }).scenesDefaultView, "desk");
  assert.equal(normalizeUiPrefs({ uiDensity: "tablet" }).uiDensity, "tablet");
  assert.deepEqual(SCENE_TILE_COL_OPTIONS, [4, 6, 8]);
  assert.deepEqual(UI_DENSITY_OPTIONS, ["desktop", "tablet"]);
});

test("UI_PRESETS and matchUiPreset identify live, standard, full and custom without affecting uiDensity", () => {
  assert.deepEqual(UI_PRESETS.map((p) => p.id), ["live", "standard", "full"]);
  assert.equal(matchUiPreset({ uiPrefs: DEFAULT_UI_PREFS, top: false, beams: true, ids: true, tools: {} }), "full");
  for (const id of ["live", "standard", "full"]) {
    const preset = getUiPreset(id);
    assert.ok(preset, `Preset ${id} should exist`);
    assert.equal(
      matchUiPreset({
        uiPrefs: { ...DEFAULT_UI_PREFS, ...preset.uiPrefs, uiDensity: "tablet" },
        ...preset.hall,
        tools: preset.tools,
      }),
      id,
      `Preset ${id} should match regardless of uiDensity`,
    );
  }
  assert.equal(
    matchUiPreset({
      uiPrefs: { ...DEFAULT_UI_PREFS, scenesTileCols: 4 },
      top: false,
      beams: true,
      ids: true,
      tools: {},
    }),
    "custom",
  );
});

test("Stage 2 Interface Settings translations exist in both EN and RU", () => {
  const keys = [
    "shell.clickBlackoutAgain",
    "shell.blackoutClickArmed",
    "settings.hallMultiSelect",
    "settings.hallFollow",
    "settings.hallStatusBadges",
    "settings.inspectorSection",
    "settings.inspectorColorPalette",
    "settings.inspectorExactColor",
    "settings.inspectorScenesTab",
    "settings.inspectorFixtureLock",
    "settings.scenesDefaultView",
    "settings.scenesTileCols",
    "settings.scenesActiveBar",
    "settings.scenesFadeBadge",
    "settings.scenesGroupByKind",
    "settings.consoleSection",
    "settings.uiDensity",
    "settings.densityDesktop",
    "settings.densityTablet",
    "settings.confirmBlackout",
    "settings.resetInterfaceBtn",
    "settings.resetInterfaceDone",
    "settings.interfaceTabGeneral",
    "settings.interfaceTabView",
    "settings.interfacePresetsTitle",
    "settings.interfacePresetsHint",
    "settings.interfacePresetCustom",
    "settings.interfacePreset.live.title",
    "settings.interfacePreset.live.desc",
    "settings.interfacePreset.standard.title",
    "settings.interfacePreset.standard.desc",
    "settings.interfacePreset.full.title",
    "settings.interfacePreset.full.desc",
  ];
  for (const key of keys) {
    assert.ok(en[key], `Missing EN translation: ${key}`);
    assert.ok(ru[key], `Missing RU translation: ${key}`);
  }
});

const pageSource = `
  <div id="root"></div>
  <script type="module">
    import React from "react";
    import { createRoot } from "react-dom/client";
    import { Theme } from "@astryxdesign/core/theme";
    import "@astryxdesign/core/reset.css";
    import "@astryxdesign/core/astryx.css";
    import "@astryxdesign/theme-neutral/theme.css";
    import { lumaTheme } from "/src/theme/luma.js";
    import "/src/theme/luma.css";
    import "/src/styles.css";
    import "/src/artnet.css";
    import { LanguageProvider } from "/src/Language.jsx";
    import App from "/src/App.jsx";
    import { bridge } from "/src/client.mjs";

    const fixtures = [1, 2].map((id) => ({
      id, label: id === 1 ? "Front wash" : "Back wash", type: "Moving head",
      params: ["Dimmer", "Pan", "Tilt", "Zoom", "Focus", "Strobe"], moves: true, color: "rgb",
      channels: [{ role: "white" }], x: id === 1 ? 0.35 : 0.65, y: 0.5,
    }));
    const scenes = [
      { id: "sc1", label: "Warm Hall", kind: "scene", color: "#4ad97b", local: true, fade_in_s: 1.5, exec: "1.1" },
      { id: "ly1", label: "Blue Accent", kind: "layer", local: true, fade_in_s: 0.5, exec: "1.2" },
    ];
    window.__bridge = bridge;
    const show = { source: "artnet", state: "matched" };
    const light = Object.fromEntries([
      "fixture_lock", "dim", "color", "white", "aim", "jog", "zoom", "focus", "strobe",
      "focus_follow", "master", "scene_go", "scene_off", "scene_fade", "scene_fader",
      "scene_flash_start", "scene_flash_stop", "scene_create", "scene_delete", "scene_reorder",
    ].map((action) => [action, null]));
    const baseStatus = {
      driver: "artnet", mock: true, safety: { mode: "full" }, show,
      capabilities: { fixture_lock: true, local_faders: true },
      artnet: { locked_fixtures: [1] },
      blackout: { phase: "idle" },
      readiness: { show, actions: { light, general: { select_fixtures: null, clear: null, blackout: null } } },
    };
    const actions = window.actions = [];
    bridge.connect = () => {};
    bridge.socket = {
      readyState: 1,
      send(raw) {
        const { request_id, config_revision, blackout_epoch, ...payload } = JSON.parse(raw);
        actions.push(payload);
        queueMicrotask(() => {
          const pending = bridge.pending.get(request_id);
          if (pending) {
            clearTimeout(pending.timer);
            bridge.pending.delete(request_id);
            pending.resolve({ ok: true });
          }
          if (payload.a === "blackout") {
            const nextPhase = payload.target === "restore" ? "idle" : "active";
            bridge.publish({
              blackoutPending: false,
              status: { ...bridge.state.status, blackout: { phase: nextPhase } },
            });
          }
        });
      },
    };
    localStorage.setItem("luma.recentColors", JSON.stringify(["#ffaa33"]));
    bridge.publish({
      connected: true,
      config: { revision: "r1", fixtures, scenes },
      status: baseStatus,
      running: { sc1: true, ly1: false },
      live: {
        1: { locked: true, manual: true, dim: 60, rgb: [100, 80, 50], w: 20 },
        2: { locked: false, manual: true, dim: 50, rgb: [40, 60, 100], w: 0 },
      },
    });
    const e = React.createElement;
    createRoot(document.querySelector("#root")).render(e(Theme, { theme: lumaTheme, mode: "dark" },
      e(LanguageProvider, { initialLanguage: "en" }, e(App))));
  </script>
`;

test("Stage 2 Interface Settings customize Hall, Inspector, Scenes, Console and reset cleanly", async () => {
  const vite = await createTestViteServer({
    server: { middlewareMode: true, ws: false },
    appType: "custom",
    plugins: [{
      name: "stage2-interface-prefs",
      configureServer(server) {
        server.middlewares.use("/api/settings", (_request, response) => {
          response.setHeader("Content-Type", "application/json");
          response.end(JSON.stringify({ settings: { port: 8080, safety: { mode: "full" } } }));
        });
        server.middlewares.use("/api/diag", (_request, response) => {
          response.setHeader("Content-Type", "application/json");
          response.end(JSON.stringify({ version: "3.6.0-beta.7" }));
        });
        server.middlewares.use("/interface-prefs-test", async (_request, response) => {
          response.setHeader("Content-Type", "text/html");
          response.end(await server.transformIndexHtml("/interface-prefs-test", pageSource));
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
    const page = await browser.newPage({ viewport: { width: 1280, height: 800 } });
    const url = `http://127.0.0.1:${http.address().port}/interface-prefs-test`;
    const takeActions = () => page.evaluate(() => window.actions.splice(0));

    await page.goto(url, { timeout: 30000 });
    await page.locator(".shell").waitFor();

    // 1. Default state: density=desktop, blackout double-click confirmation enabled, restore 1-click
    assert.equal(await page.locator(".shell").getAttribute("data-ui-density"), "desktop");
    const blackoutBtn = page.locator("button.blackout");
    await blackoutBtn.click();
    assert.deepEqual(await takeActions(), [], "1st Blackout click should arm, not trigger");
    assert.ok(await page.locator(".shell-status").getByText(/blackout/i).count());
    await blackoutBtn.click();
    assert.deepEqual(await takeActions(), [{ a: "blackout", target: "blackout", release: true }]);
    await page.waitForFunction(() => document.querySelector("button.blackout")?.classList.contains("active"));
    // Restore is always 1 click
    await blackoutBtn.click();
    assert.deepEqual(await takeActions(), [{ a: "blackout", target: "restore", release: true }]);
    await page.waitForFunction(() => !document.querySelector("button.blackout")?.classList.contains("active"));

    // Select fixture #2 to verify Inspector defaults
    await page.locator('[data-fixture="2"]').click();
    await page.locator(".inspect-controls").waitFor();
    assert.equal(await page.locator("[data-follow-toggle]").count(), 1);
    assert.equal(await page.locator(".stage-floating-top button", { hasText: "Multi" }).count(), 1);
    assert.ok((await page.locator(".fixture-lock-marker").count()) >= 1);
    assert.ok((await page.locator(".fixture-override-marker").count()) >= 1);
    assert.equal(await page.locator(".dock-switcher-bar").count(), 1);
    assert.equal(await page.locator("[data-fixture-lock-btn]").count(), 1);
    assert.equal(await page.locator("[data-rgbw-collapsible]").count(), 1);
    assert.equal(await page.locator(".color-advanced", { hasText: "Saved and recent colors" }).count(), 1);

    // 2. Open Settings -> Interface: verify General/View sub-tabs & Presets
    await page.locator("header nav button", { hasText: "Settings" }).click();
    await page.locator(".settings-nav button", { hasText: "Interface" }).click();
    assert.equal(await page.locator('[data-interface-subtabs]').count(), 1);
    assert.equal(await page.locator('[data-interface-section="presets"]').count(), 1);
    assert.equal(await page.locator('[data-interface-section="console"]').count(), 1);
    assert.equal(await page.locator('[data-interface-section="hall"]').count(), 0);
    assert.equal(await page.locator('[data-interface-preset-badge]').getAttribute("data-interface-preset-badge"), "custom");

    const perspective = page.locator('[data-interface-setting="hall-perspective"] input[type="checkbox"]');
    await page.locator('[data-interface-subtabs]').getByText("View", { exact: true }).click();
    assert.equal(await perspective.isChecked(), false);
    await page.locator('[data-interface-subtabs]').getByText("General", { exact: true }).click();

    // Apply "Live" preset, then "Standard", then "Full"
    await page.locator('[data-ui-preset="live"]').click();
    assert.equal(await page.locator('[data-interface-preset-badge]').getAttribute("data-interface-preset-badge"), "live");
    await page.locator('[data-ui-preset="standard"]').click();
    assert.equal(await page.locator('[data-interface-preset-badge]').getAttribute("data-interface-preset-badge"), "standard");
    await page.locator('[data-ui-preset="full"]').click();
    assert.equal(await page.locator('[data-interface-preset-badge]').getAttribute("data-interface-preset-badge"), "full");

    // Change Console settings on General sub-tab: Tablet density, disable Blackout confirmation
    const toggleSwitch = async (id) => {
      await page.locator(`[data-interface-setting="${id}"] input[type="checkbox"]`).click({ force: true });
    };
    await page.locator('[data-interface-setting="ui-density"]').getByText("Tablet", { exact: true }).click();
    assert.equal(await page.locator('[data-interface-preset-badge]').getAttribute("data-interface-preset-badge"), "full");
    await toggleSwitch("confirm-blackout");
    assert.equal(await page.locator('[data-interface-preset-badge]').getAttribute("data-interface-preset-badge"), "custom");

    // Switch to View sub-tab and verify Hall, Inspector, Scenes sections
    await page.locator('[data-interface-subtabs]').getByText("View", { exact: true }).click();
    for (const sec of ["hall", "inspector", "scenes"]) {
      assert.equal(await page.locator(`[data-interface-section="${sec}"]`).count(), 1);
    }

    // Disable Hall items
    await toggleSwitch("hall-multi-select");
    await toggleSwitch("hall-follow");
    await toggleSwitch("hall-status-badges");

    // Disable Inspector items
    await toggleSwitch("inspector-color-palette");
    await toggleSwitch("inspector-exact-color");
    await toggleSwitch("inspector-scenes-tab");
    await toggleSwitch("inspector-fixture-lock");

    // Change Scenes settings: 4 cols, hide active bar, hide fade badge, ungroup scenes/layers
    await page.locator('[data-interface-setting="scenes-tile-cols"]').getByText("4", { exact: true }).click();
    await toggleSwitch("scenes-active-bar");
    await toggleSwitch("scenes-fade-badge");
    await toggleSwitch("scenes-group-by-kind");

    // Verify immediate density & 1-click Blackout
    assert.equal(await page.locator(".shell").getAttribute("data-ui-density"), "tablet");
    await takeActions();
    await blackoutBtn.click();
    assert.deepEqual(await takeActions(), [{ a: "blackout", target: "blackout", release: true }]);
    await page.waitForFunction(() => document.querySelector("button.blackout")?.classList.contains("active"));
    await blackoutBtn.click();
    await takeActions();

    // Verify Hall + Inspector changes applied
    await page.locator("header nav button", { hasText: "Hall" }).click();
    assert.equal(await page.locator("[data-follow-toggle]").count(), 0);
    assert.equal(await page.locator(".stage-floating-top button", { hasText: "Multi" }).count(), 0);
    assert.equal(await page.locator(".fixture-lock-marker").count(), 0);
    assert.equal(await page.locator(".fixture-override-marker").count(), 0);
    assert.equal(await page.locator(".dock-switcher-bar").count(), 0);
    assert.equal(await page.locator("[data-fixture-lock-btn]").count(), 0);
    assert.equal(await page.locator("[data-rgbw-collapsible]").count(), 0);
    assert.equal(await page.locator(".color-advanced", { hasText: "Saved and recent colors" }).count(), 0);

    // Verify Scenes changes applied
    await page.locator("header nav button", { hasText: "Scenes" }).click();
    assert.equal(await page.locator(".scene-grid").evaluate((el) => el.style.getPropertyValue("--scene-cols")), "4");
    assert.equal(await page.locator(".live-scenes-bar").count(), 0);
    assert.equal(await page.locator("[data-cue-fade-badge]").count(), 0);
    assert.equal(await page.locator(".scenes-group").count(), 0);

    // 3. Persistence across reload
    await page.reload();
    await page.locator(".shell").waitFor();
    assert.equal(await page.locator(".shell").getAttribute("data-ui-density"), "tablet");
    const stored = await page.evaluate(() => JSON.parse(localStorage.getItem("luma.uiPrefs")));
    assert.equal(stored.scenesTileCols, 4);
    assert.equal(stored.confirmBlackout, false);
    assert.equal(stored.hallShowStatusBadges, false);

    // 4. Default view switch (Desk) and Reset to defaults (Zero Layout Shift on Reset button)
    await page.locator("header nav button", { hasText: "Settings" }).click();
    await page.locator('[data-interface-subtabs]').getByText("View", { exact: true }).click();
    assert.equal(await perspective.isChecked(), true);
    await page.locator('[data-interface-setting="scenes-default-view"]').getByText("Desk", { exact: true }).click();
    await page.locator("header nav button", { hasText: "Scenes" }).click();
    assert.equal(await page.locator(".desk-workspace").count(), 1);

    await page.locator("header nav button", { hasText: "Settings" }).click();
    const resetBtn = page.locator("[data-reset-ui-prefs]");
    await resetBtn.scrollIntoViewIfNeeded();
    const beforeBox = await resetBtn.boundingBox();
    await resetBtn.click();
    const afterBox = await resetBtn.boundingBox();
    assert.ok(beforeBox && afterBox);
    assert.ok(Math.abs(afterBox.y - beforeBox.y) <= 1, `Reset button shifted vertically: ${beforeBox.y} -> ${afterBox.y}`);
    assert.equal(await page.locator(".shell").getAttribute("data-ui-density"), "desktop");
    assert.equal(await page.locator('[data-interface-preset-badge]').getAttribute("data-interface-preset-badge"), "custom");
    assert.equal(await page.evaluate(() => localStorage.getItem("luma.topView")), "true");

    // The reset restores grouped cards and fade badges. On Air appears when playback starts.
    await page.locator("header nav button", { hasText: "Scenes" }).click();
    assert.equal(await page.locator(".scenes-group").count(), 2);
    assert.equal(await page.locator(".scene-grid").first().evaluate((el) => el.style.getPropertyValue("--scene-cols")), "8");
    assert.equal(await page.locator(".live-scenes-bar").count(), 0);
    assert.ok((await page.locator("[data-cue-fade-badge]").count()) >= 1);

    // 5. Desk view: tall faders, visible playback controls and stable positioning when On Air appears.
    await page.locator(".scenes-toolbar-row").getByText("Desk", { exact: true }).click();
    const fader = page.getByRole("slider", { name: "Warm Hall" });
    const strip = page.locator(".desk-workspace .desk-fader").filter({ has: fader });
    await fader.waitFor();
    assert.equal(await strip.evaluate((element) => element.style.getPropertyValue("--desk-strip-color")), "#4ad97b");
    for (const vp of [
      { width: 1280, height: 720 },
      { width: 1440, height: 860 },
      { width: 1024, height: 768 },
    ]) {
      await page.setViewportSize(vp);
      const faderWrapBox = await fader.boundingBox();
      const playbackBox = await strip.getByRole("button").boundingBox();
      assert.ok(faderWrapBox && faderWrapBox.height >= 200, `Expected tall fader wrap >= 200px at ${vp.width}x${vp.height}, got ${faderWrapBox?.height}`);
      assert.ok(
        playbackBox && playbackBox.y + playbackBox.height <= vp.height,
        `Playback button overflowed viewport at ${vp.width}x${vp.height}: bottom=${playbackBox ? playbackBox.y + playbackBox.height : "null"}`,
      );
    }
    await page.setViewportSize({ width: 1280, height: 800 });

    // Idle (0 active) -> Live (1 active): fader Y coordinate must not jump
    await page.evaluate(() => window.__bridge.publish({ running: { sc1: false, ly1: false }, panel_running: {} }));
    await page.locator(".live-scenes-bar").waitFor({ state: "detached" });
    const idleFaderBox = await fader.boundingBox();
    await page.evaluate(() => window.__bridge.publish({ running: { sc1: true, ly1: false }, panel_running: { sc1: true } }));
    await page.locator(".live-scenes-bar.live").waitFor();
    const liveFaderBox = await fader.boundingBox();
    assert.ok(idleFaderBox && liveFaderBox);
    assert.ok(
      Math.abs(liveFaderBox.y - idleFaderBox.y) <= 1,
      `Desk fader shifted vertically when On Air appeared: ${idleFaderBox.y} -> ${liveFaderBox.y}`,
    );
  } finally {
    try {
      await browser?.close();
    } finally {
      http.close();
      await vite.close();
    }
  }
});
