import { test } from "node:test";
import assert from "node:assert/strict";
import { once } from "node:events";
import { createServer } from "node:http";
import { chromium } from "playwright";
import { createTestViteServer } from "./vite-test-server.mjs";

test("LIVE shares desk pages, fits both tablet orientations and exits only after a hold", async () => {
  const vite = await createTestViteServer({
    server: { middlewareMode: true, ws: false },
    appType: "custom",
    plugins: [{
      name: "live-desk-test",
      configureServer(server) {
        server.middlewares.use("/live-desk-test", async (_request, response) => {
          response.setHeader("Content-Type", "text/html");
          response.end(await server.transformIndexHtml("/live-desk-test", `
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
              import App from "/src/App.jsx";
              import { bridge } from "/src/client.mjs";

              const scenes = Array.from({ length: 7 }, (_, index) => ({
                id: "s" + index, label: "Cue " + (index + 1), kind: "scene",
                storage: "local", page_id: index === 6 ? "p2" : null, identity: "cue-" + index,
              }));
              const groups = Array.from({ length: 4 }, (_, index) => ({
                id: "g" + index, label: "Group " + (index + 1), fixtures: [1],
              }));
              const config = {
                show: "Very long test show name that cannot fit in the title", revision: "r1", scenes, groups,
                fixtures: [{ id: 1, label: "Test light", type: "par", x: 120, y: 120 }],
              };
              bridge.connect = () => {};
              bridge.disconnect = () => {};
              bridge.blockReason = () => null;
              window.actions = [];
              bridge.socket = {
                readyState: 1,
                send(raw) {
                  const { request_id, blackout_epoch, ...payload } = JSON.parse(raw);
                  window.actions.push(payload);
                  queueMicrotask(() => {
                    if (payload.a === "scene_off") {
                      bridge.publish({ panel_running: { ...bridge.state.panel_running, [payload.id]: false } });
                    }
                    if (payload.a === "scene_page_set") {
                      bridge.publish({ config: { ...bridge.state.config,
                        scenes: bridge.state.config.scenes.map((scene) => scene.id === payload.id
                          ? { ...scene, page_id: payload.page_id } : scene),
                      } });
                    }
                    const pending = bridge.pending.get(request_id);
                    clearTimeout(pending.timer);
                    bridge.pending.delete(request_id);
                    pending.resolve({ ok: true });
                  });
                },
              };
              bridge.publish({
                config, connected: true, bridgePhase: "authenticated",
                status: { mock: true, driver: "artnet", capabilities: { local_faders: true } },
                deskPages: [{ id: "p1", name: "Front" }, { id: "p2", name: "Back" }],
                groupMastersSupported: true,
                panel_running: { s0: true, s6: true },
              });
              const e = React.createElement;
              createRoot(document.querySelector("#root")).render(e(Theme, { theme: lumaTheme, mode: "dark" },
                e(LanguageProvider, { initialLanguage: "en" }, e(App))));
            </script>`));
        });
      },
    }],
  });
  const http = createServer(vite.middlewares);
  let browser;
  try {
    http.listen(0, "127.0.0.1");
    await once(http, "listening");
    browser = await chromium.launch();
    const page = await browser.newPage({ viewport: { width: 1024, height: 768 } });
    page.setDefaultTimeout(7000);
    await page.goto(`http://127.0.0.1:${http.address().port}/live-desk-test#scenes`, { timeout: 30000 });
    const bar = page.locator(".live-top-bar");
    const enter = page.locator(".global-bar").getByRole("button", { name: "Performance", exact: true });
    const exit = bar.getByRole("button", { name: "Performance", exact: true });
    const desk = page.locator(".desk-workspace");
    const grid = desk.locator(".desk-scene-grid");

    await page.locator(".scene-card-gear").first().click();
    const selector = page.locator(".scene-settings-menu").getByRole("combobox", { name: "Desk page" });
    assert.match(await selector.innerText(), /First page \/ Unassigned/);
    await selector.click();
    await page.getByRole("option", { name: "Back", exact: true }).click();
    await page.keyboard.press("Escape");
    assert.deepEqual(await page.evaluate(() => window.actions.splice(0)), [
      { a: "scene_page_set", id: "s0", page_id: "p2", config_revision: "r1" },
    ]);

    await enter.click();
    await bar.waitFor();
    assert.equal(await page.locator(".global-bar, .bottom-nav, .scenes-toolbar-row, .desk-workspace .desk-page-bar").count(), 0);
    assert.equal(await page.evaluate(() => localStorage.getItem("luma.liveMode")), "true");
    assert.equal(await desk.locator(".desk-fader").count(), 11);
    assert.equal(await bar.getByRole("button", { name: "BLACKOUT" }).count(), 0);
    assert.equal(await desk.getByRole("button", { name: "BLACKOUT" }).count(), 1);

    for (const [width, height] of [[1024, 768], [768, 1024]]) {
      await page.setViewportSize({ width, height });
      const layout = await desk.evaluate((element) => {
        const main = element.closest("main");
        return {
          width: document.documentElement.scrollWidth,
          height: document.documentElement.scrollHeight,
          contentWidth: main.scrollWidth,
          mainWidth: main.clientWidth,
          contentHeight: main.scrollHeight,
          mainHeight: main.clientHeight,
          tracks: [...element.querySelectorAll(".desk-fader__track")].map((track) => {
            const rect = track.getBoundingClientRect();
            return { height: rect.height, bottom: rect.bottom, width: track.closest(".desk-fader").offsetWidth };
          }),
        };
      });
      assert.equal(layout.width, width);
      assert.equal(layout.height, height);
      assert.equal(layout.contentWidth, layout.mainWidth);
      assert.equal(layout.contentHeight, layout.mainHeight);
      if (width === 1024) {
        assert.ok(layout.tracks.slice(0, 10).every((track) => track.width >= 76 && track.width <= 88), JSON.stringify(layout.tracks));
        assert.ok(layout.tracks.every((track) => track.height > 500 && track.bottom === layout.tracks[0].bottom), JSON.stringify(layout.tracks));
      }
    }

    await bar.getByRole("tab", { name: "Back" }).click();
    await grid.getByRole("slider", { name: "Cue 7" }).waitFor();
    const stop = bar.getByRole("button", { name: "Stop all (2)" });
    const stopBox = await stop.boundingBox();
    await stop.click();
    const stopped = bar.getByRole("button", { name: "Stop all (0)" });
    await stopped.waitFor();
    assert.equal(await stopped.isDisabled(), true);
    assert.deepEqual(await stopped.boundingBox(), stopBox);
    assert.deepEqual(await page.evaluate(() => window.actions.splice(0)), [
      { a: "scene_off", id: "s0", scene_identity: "cue-0", config_revision: "r1" },
      { a: "scene_off", id: "s6", scene_identity: "cue-6", config_revision: "r1" },
    ]);
    await bar.getByRole("button", { name: "Hall", exact: true }).click();
    assert.equal(await bar.getByRole("button", { name: "BLACKOUT" }).count(), 1);
    assert.equal(await page.locator(".stage-hall").count(), 1);
    await bar.getByRole("button", { name: "Desk", exact: true }).click();
    await grid.getByRole("slider", { name: "Cue 7" }).waitFor();

    await page.clock.install();
    await exit.click();
    await bar.getByRole("status").filter({ hasText: "Hold Performance to exit" }).waitFor();
    await exit.hover();
    await page.mouse.down();
    await page.clock.runFor(500);
    await exit.dispatchEvent("pointercancel", { pointerId: 1, isPrimary: true });
    await page.mouse.up();
    await page.clock.runFor(800);
    assert.equal(await bar.count(), 1);
    await exit.focus();
    await page.keyboard.down("Space");
    await page.clock.runFor(1250);
    await page.keyboard.up("Space");
    await enter.waitFor();
    await page.locator(".scene-card-gear").first().waitFor();
    await page.locator(".scenes-toolbar-row").getByText("Desk", { exact: true }).click();
    assert.equal(await desk.getByRole("tab", { name: "Back" }).getAttribute("aria-selected"), "true");
    await enter.click();
    await page.reload();
    await bar.waitFor();
    await exit.hover();
    await page.mouse.down();
    await page.clock.runFor(1250);
    await page.mouse.up();
    await enter.waitFor();
  } finally {
    try {
      await browser?.close();
    } finally {
      http.close();
      await vite.close();
    }
  }
});
