import { test } from "node:test";
import assert from "node:assert/strict";
import { createServer as createHttpServer } from "node:http";
import { once } from "node:events";
import { chromium } from "playwright";
import { createServer } from "vite";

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
  const vite = await createServer({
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
    page.setDefaultTimeout(5000);
    const url = `http://127.0.0.1:${http.address().port}/stage3-test`;
    await page.goto(`${url}#hall`);
    const actions = () => page.evaluate(() => window.actions.splice(0));
    const setLocks = (ids, liveIds, blocked) => page.evaluate(
      ([ids, liveIds, blocked]) => window.setLocks(ids, liveIds, blocked), [ids, liveIds, blocked],
    );
    const nav = page.locator(".main-nav");
    const fixtures = nav.getByRole("button", { name: "Fixtures", exact: true });
    const hall = nav.getByRole("button", { name: "Hall", exact: true });
    const stage = page.locator(".stage-hall");
    const lock = page.locator("[data-fixture-lock-btn]");
    const mute = page.locator("[data-fixture-mute-btn]");
    const release = page.locator("[data-fixture-release-btn]");
    const rgbw = page.locator("[data-rgbw-collapsible]").getByRole("button", { name: /RGBW channels/ });
    const banner = page.locator(".locked-fixtures-banner");
    const note = page.locator(".fixture-lock-notice");

    await stage.locator('[data-fixture="1"]').press("Enter");
    await lock.getByText("Lock fixtures").waitFor();
    assert.equal(await mute.isEnabled(), true);
    assert.equal(await release.isEnabled(), true);
    await lock.click();
    assert.deepEqual((await actions()).filter((a) => a.a === "fixture_lock"), [
      { a: "fixture_lock", ids: [1], locked: true },
    ]);

    await setLocks(["1"]);
    await note.waitFor();
    await stage.locator('[data-fixture="1"].is-fixture-locked .fixture-lock-marker[aria-label="Locked"]').waitFor({ state: "attached" });
    assert.match(await mute.getAttribute("title"), /manual edits/);
    assert.equal(await mute.isDisabled(), true);
    assert.equal(await release.isDisabled(), true);
    assert.equal(await lock.getAttribute("class").then((value) => value.includes("is-locked")), true);
    const controls = page.locator(".inspect-controls");
    assert.equal(await rgbw.getAttribute("aria-expanded"), "false");
    await rgbw.click();
    const disabledInputs = await controls.locator("input[type=range]").evaluateAll((inputs) =>
      inputs.filter((input) => input.disabled).length);
    assert.ok(disabledInputs >= 9);
    assert.equal(await controls.locator(".joystick").getAttribute("aria-disabled"), "true");
    assert.equal(await controls.getByRole("button", { name: "Color #fff0d5" }).isDisabled(), true);
    await note.getByRole("button", { name: "Unlock", exact: true }).click();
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
    assert.equal(await mute.isEnabled(), true);
    assert.equal(await release.isEnabled(), true);
    await hall.focus();
    await page.keyboard.down("ArrowRight");
    await page.waitForFunction(() => window.actions.some((action) => action.a === "jog"));
    await page.keyboard.up("ArrowRight");
    await mute.click();
    await release.click();
    await lock.click();
    await page.getByRole("button", { name: "Unlock (1)", exact: true }).click();
    assert.deepEqual((await actions()).filter((a) => !["select_fixtures", "jog"].includes(a.a)), [
      { a: "fixture_mute", ids: [2], muted: true },
      { a: "fixture_release", ids: [2] },
      { a: "fixture_lock", ids: [1, 2], locked: true },
      { a: "fixture_lock", ids: [1], locked: false },
    ]);
    await setLocks(["1", "2"], [2]);
    await note.waitFor();
    await lock.click();
    assert.deepEqual(await actions(), [{ a: "fixture_lock", ids: [1, 2], locked: false }]);
    await setLocks(["1"], [2]);
    await stage.locator('[data-fixture="2"].is-fixture-locked').waitFor();
    await fixtures.click();
    await banner.getByText("Locked: 1", { exact: true }).waitFor();
    await banner.getByText("Front wash", { exact: true }).waitFor();
    await banner.getByRole("button", { name: "Select", exact: true }).click();
    await banner.getByRole("button", { name: "Unlock all" }).click();
    assert.deepEqual(await actions(), [
      { a: "select_fixtures", ids: [1] },
      { a: "fixture_lock", ids: ["1"], locked: false },
    ]);
    await setLocks(["1"], [], { code: "halted" });
    await banner.locator('button:disabled, button[aria-disabled="true"]').filter({ hasText: "Unlock all" }).waitFor();
    await setLocks([]);
    await banner.waitFor({ state: "detached" });
  } finally {
    await browser?.close();
    http.closeAllConnections();
    await Promise.all([vite.close(), new Promise((resolve) => http.close(resolve))]);
  }
});
