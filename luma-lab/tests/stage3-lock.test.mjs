import { test } from "node:test";
import assert from "node:assert/strict";
import { createServer as createHttpServer } from "node:http";
import { once } from "node:events";
import { chromium } from "playwright";
import { createTestViteServer } from "./vite-test-server.mjs";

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
      channels: [{ role: "white" }], x: id === 1 ? 180 : 420, y: 180,
    }));
    const show = { source: "artnet", state: "matched" };
    const light = Object.fromEntries([
      "fixture_lock", "fixture_mute", "fixture_release", "dim", "color", "white",
      "aim", "jog", "zoom", "focus", "strobe", "focus_follow", "master",
    ].map((action) => [action, null]));
    const status = {
      driver: "artnet", mock: true, safety: { mode: "full" }, show,
      capabilities: { fixture_lock: true },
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
          clearTimeout(pending.timer);
          bridge.pending.delete(request_id);
          if (payload.a === "blackout") bridge.publish({ blackoutPending: false });
          pending.resolve({ ok: true });
        });
      },
    };
    bridge.publish({ connected: true, config: { revision: "r1", fixtures, scenes: [] } });
    window.setLocks = (lockedIds, liveIds = [], blocked = null) => bridge.publish({
      status: { ...status, artnet: { locked_fixtures: lockedIds },
        readiness: { ...status.readiness, actions: {
          ...status.readiness.actions, light: { ...light, fixture_lock: blocked },
        } },
      },
      live: Object.fromEntries(fixtures.map(({ id }) => [id, {
        locked: liveIds.includes(id), manual: true, w: 42, dim: 50, rgb: [10, 20, 30],
      }])),
    });
    window.setLocks([]);
    const e = React.createElement;
    createRoot(document.querySelector("#root")).render(e(Theme, { theme: lumaTheme, mode: "dark" },
      e(LanguageProvider, { initialLanguage: "en" }, e(App))));
  </script>
`;

test("Stage 3 fixture locking", async () => {
  const vite = await createTestViteServer({
    server: { middlewareMode: true, ws: false },
    appType: "custom",
    plugins: [{
      name: "stage3-fixture",
      configureServer(server) {
        server.middlewares.use("/stage3-test", async (_request, response) => {
          response.setHeader("Content-Type", "text/html");
          response.end(await server.transformIndexHtml("/stage3-test", pageSource));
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
    await page.route("**/api/artnet/templates", (route) => route.fulfill({ json: [] }));
    page.setDefaultTimeout(10000);
    page.setDefaultNavigationTimeout(30000);
    const url = `http://127.0.0.1:${http.address().port}/stage3-test`;
    await page.goto(`${url}#hall`, { timeout: 30000 });
    const actions = () => page.evaluate(() => window.actions.splice(0));
    const setLocks = (ids, liveIds, blocked) => page.evaluate(
      ([ids, liveIds, blocked]) => window.setLocks(ids, liveIds, blocked), [ids, liveIds, blocked],
    );
    const nav = page.locator(".main-nav");
    const hall = nav.getByRole("button", { name: "Hall", exact: true });
    const stage = page.locator(".stage-hall");
    const lock = page.locator("[data-fixture-lock-btn]");
    const rgbw = page.locator("[data-rgbw-collapsible]").getByRole("button", { name: /RGBW channels/ });
    const trigger = stage.locator(".zoom-controls .locked-fixtures-trigger");
    const popover = page.locator(".locked-fixtures-popover");
    const note = page.locator(".fixture-lock-notice");

    await stage.locator('[data-fixture="1"]').press("Enter");
    await lock.getByText("Lock fixtures").waitFor();
    assert.equal(await trigger.count(), 0);
    assert.equal(await page.locator("[data-fixture-mute-btn], [data-fixture-release-btn]").count(), 0);
    const multi = stage.locator(".stage-floating-top").getByRole("button", { name: "Multi", exact: true });
    const multiBox = await multi.boundingBox();
    await multi.click();
    assert.equal(await multi.getAttribute("aria-pressed"), "true");
    assert.deepEqual(await multi.boundingBox(), multiBox);
    await page.keyboard.press("Escape");
    assert.equal(await multi.getAttribute("aria-pressed"), "false");
    await actions();
    const lockBox = await lock.boundingBox();
    await lock.click();
    assert.deepEqual((await actions()).filter((a) => a.a === "fixture_lock"), [
      { a: "fixture_lock", ids: [1], locked: true },
    ]);

    await setLocks(["1"]);
    await note.getByRole("status").getByText("Locked. Scenes, effects and manual edits are blocked. Blackout and Master stay active.", { exact: true }).waitFor();
    assert.equal(await note.locator("button").count(), 0);
    assert.ok(await lock.evaluate((button) => button.parentElement.nextElementSibling?.matches(".fixture-lock-notice")));
    const lockedBox = await lock.boundingBox();
    assert.deepEqual({ x: lockedBox.x, y: lockedBox.y }, { x: lockBox.x, y: lockBox.y });
    await stage.locator('[data-fixture="1"].is-fixture-locked').waitFor({ state: "attached" });
    await stage.locator('.stage-fixture-markers [data-fixture-marker-for="1"] .fixture-lock-marker[aria-label="Locked"]')
      .waitFor({ state: "attached" });
    assert.equal(await lock.getAttribute("class").then((value) => value.includes("is-locked")), true);
    const controls = page.locator(".inspect-controls");
    assert.equal(await rgbw.getAttribute("aria-expanded"), "false");
    await rgbw.click();
    const disabledInputs = await controls.locator("input[type=range]").evaluateAll((inputs) =>
      inputs.filter((input) => input.disabled).length);
    assert.ok(disabledInputs >= 9);
    assert.equal(await controls.locator(".joystick").getAttribute("aria-disabled"), "true");
    assert.equal(await controls.getByRole("button", { name: "Color #fff0d5" }).isDisabled(), true);
    await lock.getByText("Unlock", { exact: true }).click();
    assert.deepEqual(await actions(), [{ a: "fixture_lock", ids: [1], locked: false }]);
    await hall.focus();
    await page.keyboard.down("ArrowRight");
    await page.waitForTimeout(170);
    await page.keyboard.up("ArrowRight");
    assert.deepEqual(await actions(), []);
    await page.keyboard.press("b");
    await page.keyboard.press("b");
    assert.deepEqual(await actions(), [{ a: "blackout", target: "blackout", release: true }]);

    await page.locator('[data-hall-group="all"]').click();
    await page.getByText("Edits apply only to unlocked fixtures.").waitFor();
    assert.equal(await rgbw.getAttribute("aria-expanded"), "false");
    await rgbw.click();
    assert.equal(await page.locator("[data-rgbw-channel=w]").isEnabled(), true);
    await hall.focus();
    await page.keyboard.down("ArrowRight");
    await page.waitForFunction(() => window.actions.some((action) => action.a === "jog"));
    await page.keyboard.up("ArrowRight");
    await lock.click();
    await page.getByRole("button", { name: "Unlock (1)", exact: true }).click();
    assert.deepEqual((await actions()).filter((a) => !["select_fixtures", "jog"].includes(a.a)), [
      { a: "fixture_lock", ids: [1, 2], locked: true },
      { a: "fixture_lock", ids: [1], locked: false },
    ]);
    await setLocks(["1", "2"], [2]);
    await note.waitFor();
    await lock.click();
    assert.deepEqual(await actions(), [{ a: "fixture_lock", ids: [1, 2], locked: false }]);
    await setLocks(["1"], [2]);
    await stage.locator('[data-fixture="2"].is-fixture-locked').waitFor();
    assert.equal(await trigger.getAttribute("aria-label"), "Locked: 1");
    assert.equal(await page.locator(".floating-banners .locked-fixtures-trigger").count(), 0);
    const zoomOut = stage.getByRole("button", { name: "Zoom out" });
    assert.ok((await trigger.boundingBox()).x < (await zoomOut.boundingBox()).x);
    await trigger.press("Enter");
    await popover.getByText("Locked: 1", { exact: true }).waitFor();
    await popover.getByText("Front wash", { exact: true }).waitFor();
    await page.keyboard.press("Escape");
    await popover.waitFor({ state: "detached" });
    assert.equal(await trigger.evaluate((button) => document.activeElement === button), true);
    await trigger.press("Enter");
    await popover.getByRole("button", { name: "Select", exact: true }).click();
    await popover.getByRole("button", { name: "Unlock all" }).click();
    assert.deepEqual(await actions(), [
      { a: "select_fixtures", ids: [1] },
      { a: "fixture_lock", ids: ["1"], locked: false },
    ]);
    await setLocks(["1"], [], { code: "halted" });
    await popover.locator('button:disabled, button[aria-disabled="true"]').filter({ hasText: "Unlock all" }).waitFor();
    await setLocks([]);
    await trigger.waitFor({ state: "detached" });
    await popover.waitFor({ state: "detached" });
  } finally {
    try {
      await browser?.close();
    } finally {
      http.closeAllConnections();
      await Promise.all([vite.close(), new Promise((resolve) => http.close(resolve))]);
    }
  }
});
