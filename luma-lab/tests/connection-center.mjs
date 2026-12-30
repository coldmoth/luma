import assert from "node:assert/strict";
import { test } from "node:test";
import { chromium } from "playwright";
import { createTestViteServer } from "./vite-test-server.mjs";
import { en } from "../src/messages.mjs";

// No external bridge. Serve only the frontend, intercept all APIs and replace the socket in memory.
test("connection center, performance mode, network guards and restart recovery", async () => {
  const vite = await createTestViteServer({
    server: { host: "127.0.0.1", strictPort: false, ws: false, allowedHosts: ["remote.test"], proxy: {} }, appType: "custom",
    plugins: [{ name: "connection-test", configureServer(server) {
      server.middlewares.use("/connection-test", async (_req, res) => {
        res.setHeader("Content-Type", "text/html");
        res.end(await server.transformIndexHtml("/connection-test", `
          <div id="root"></div><script type="module">
          import React from "react";
          import { createRoot } from "react-dom/client";
          import "@astryxdesign/core/reset.css";
          import "@astryxdesign/core/astryx.css";
          import "@astryxdesign/theme-neutral/theme.css";
          import { Theme } from "@astryxdesign/core/theme";
          import { lumaTheme } from "/src/theme/luma.js";
          import "/src/theme/luma.css";
          import "/src/styles.css";
          import "/src/settings/settings.css";
          import "/src/studio-modals.css";
          import "/src/artnet.css";
          import "/src/desk/desk.css";
          import { LanguageProvider } from "/src/Language.jsx";
          import App from "/src/App.jsx";
          import { bridge } from "/src/client.mjs";
          bridge.connect = bridge.disconnect = () => {};
          bridge.blockReason = () => null;
          window.actions = [];
          window.net = patch => bridge.publish({status:{...bridge.state.status,
            artnet:{...bridge.state.status.artnet, ...patch}}});
          bridge.action = async action => {
            window.actions.push(action);
            if (action.a === "fixture_test_start") window.net({test_fixture:{fixture_id:action.id,remaining_s:20}});
            if (action.a === "fixture_test_stop") {
              if (window.failStop) throw Error("Stop failed");
              window.net({test_fixture:null});
            }
          };
          const data = await (await fetch("/api/test-state")).json();
          localStorage.setItem("luma.liveMode", JSON.stringify(!!data.live));
          bridge.publish(data);
          const e = React.createElement;
          createRoot(document.querySelector("#root")).render(e(Theme,{theme:lumaTheme, mode:"dark"},
            e(LanguageProvider,{initialLanguage:"en"},e(App))));
          </script>`));
      });
    } }],
  });
  let browser;
  try {
    await vite.listen(0);
    browser = await chromium.launch({ args: ["--host-resolver-rules=MAP remote.test 127.0.0.1"] });
    const page = await browser.newPage({ viewport: { width: 1366, height: 768 } });
    page.setDefaultTimeout(6000);
    const errors = [], posts = [];
    page.on("pageerror", err => { errors.push(err.message); console.error(err.message); });
    let mode, instance, result, reads, options;
    await page.route("**/api/**", route => {
      const req = route.request();
      const path = new URL(req.url()).pathname;
      const send = (json, status = 200) => route.fulfill({ json, status });
      const driver = mode === "artnet" ? mode : "ma2";
      const ma2 = options.ma2 || "logged_in";
      if (req.method() === "POST") {
        posts.push({ path, data: req.postData() ? req.postDataJSON() : null, stop: req.headers()["x-stop"] });
        if (path === "/api/mode") {
          if (result === "lost") return route.abort();
          if (typeof result === "number") return send({ ok: false }, result);
          return send({ ok: true, restarting: result !== "manual", instance });
        }
        if (path === "/api/diag/link_test") return send({ ok: true, target: "10.0.0.1:30000", bare_connect: { bytes: 15 } });
        return send({ ok: true });
      }
      if (path === "/api/test-state") return send({
        connected: true, live: options.live,
        config: { show: "A", scenes: [], groups: [], fixtures: options.empty ? [] : [{ id: 1, label: "PAR", x: 120, y: 120 }] },
        status: { driver, mock: mode === "mock", live_luma: true, ma2,
          readiness: { connection: ma2 === "logged_in" ? "authenticated" : "disconnected",
            show: { state: "matched", name: options.show || "A" } },
          ...(mode === "artnet" && { artnet: { host: "2.0.0.2", protocol: "artnet", dry_run: true, ...options.net } }) },
      });
      if (path === "/api/mode") return options.forbid ? send({}, 403) : send({
        ok: true, mode, configured_mode: mode, driver, mock: mode === "mock", instance, can_restart: true,
        available_modes: options.trial ? ["ma2", "artnet"] : ["ma2", "artnet", "mock"],
      });
      if (path === "/api/settings") return send({ settings: { ma2: { host: options.fresh ? "ma2-unconfigured.invalid" : "10.0.0.1" } } });
      if (path === "/api/setup") return send({ ok: true, instance, ma2: { state: ma2, ready: ma2 === "logged_in", host: "10.0.0.1", port: 30000 } });
      if (path === "/api/restart/status") {
        if (++reads === 2) { instance = "new"; mode = "mock"; }
        return send({ ok: true, instance });
      }
      return send({});
    });
    const button = name => page.getByRole("button", { name, exact: true });
    const header = page.locator(".connection-button");
    const dialog = page.getByRole("dialog");
    const see = text => dialog.getByText(text, { exact: true }).first().waitFor();
    const close = async () => { await page.keyboard.press("Escape"); await dialog.waitFor({ state: "hidden" }); };
    let visitId = 0;
    async function visit(name, opts = {}) {
      mode = name; instance = "old"; reads = 0; options = opts; posts.length = 0;
      const host = opts.remote ? "remote.test" : "127.0.0.1";
      await page.goto(`http://${host}:${vite.httpServer.address().port}/connection-test?case=${++visitId}${opts.setup ? "&setup=1" : ""}#hall`);
      await header.waitFor();
    }
    await visit("ma2", { fresh: true, trial: true, ma2: "manual_off" });
    await see(en["connection.choose"]);
    assert.equal(await dialog.getByText("Demo", { exact: true }).count(), 0);
    await button("Continue").click();
    await button("Connect to MA2").waitFor();
    assert.equal(await dialog.count(), 1);
    await button("Check availability").click();
    await dialog.getByText(/10.0.0.1:30000 · The address responded/).waitFor();
    assert.deepEqual(await page.evaluate(() => window.actions), []);
    await button("Connect to MA2").click();
    assert.deepEqual(await page.evaluate(() => window.actions), [{ a: "link_connect" }]);
    await close();
    await header.click();
    await see(en["connection.manual"]);
    await close();
    await page.waitForFunction(() => document.activeElement.matches(".connection-button"));
    await visit("ma2", { ma2: "login_failed", remote: true });
    await header.click();
    await see(en["settings.runtimeModeLocalOnly"]);
    await see(en["connection.login_failed"]);
    assert.equal(await button("Change mode").count(), 0);
    await visit("ma2", { show: "B" });
    await header.click();
    await see(en["connection.planPending"]);
    await button(en["connection.next.plan"]).click();
    await page.locator('[data-wizard-step="2"]').waitFor();
    assert.equal(posts.length, 0);
    await visit("mock", { setup: true });
    await button("Continue").click();
    await see(en["connection.demoHelp"]);
    assert.equal(await dialog.locator("input").count(), 0);
    await button(en["connection.next.demo"]).click();
    await dialog.waitFor({ state: "hidden" });
    assert.equal(posts.length, 0);
    await visit("artnet", { live: true, empty: true, setup: true });
    await page.locator("[data-artnet-empty-hall]").waitFor();
    assert.equal(await page.locator("[data-artnet-empty-hall] :is(button,input),dialog[open]").count(), 0);
    await header.click();
    await see(en["desk.holdToExitLive"]);
    await see(en["connection.preview"]);
    assert.equal(await dialog.locator("input,[role=switch],.connection-options").count(), 0);
    await close();
    assert.equal(posts.length, 0);
    for (const protocol of ["artnet", "sacn"]) {
      await visit("artnet", { net: { protocol, host: "127.0.0.1", merge_in: { enabled: true, active: protocol === "sacn" } } });
      await header.click();
      await see(en[protocol === "sacn" ? "connection.receiving" : "connection.waiting"]);
      await button(en["connection.next.output"]).click();
      const toggle = dialog.getByRole("switch");
      assert.ok(await toggle.isDisabled());
      assert.equal(posts.length, 0);
      await page.evaluate(() => window.net({ dry_run: false }));
      await toggle.click();
      assert.deepEqual(posts.map(p => p.data), [{ dry_run: true }]);
    }
    await visit("artnet", { net: { dry_run: false } });
    for (const width of [960, 1024, 1280, 1366, 1440, 1920]) {
      await page.setViewportSize({ width, height: 768 });
      const hit = await header.evaluate(el => {
        const rect = el.getBoundingClientRect();
        return [0.1, 0.5, 0.9].every(x => el.contains(document.elementFromPoint(rect.x + rect.width * x, rect.y + rect.height / 2)));
      });
      assert.ok(hit, `Connection button hit area at ${width}`);
    }
    await header.click();
    await button(en["connection.next.output"]).click();
    await dialog.getByRole("combobox").click();
    await page.getByRole("option", { name: "PAR" }).click();
    await button(en["artnet.wizardTest"]).click();
    await button(en["artnet.wizardStopTest"]).waitFor();
    await page.evaluate(() => { window.failStop = true; });
    await page.keyboard.press("Escape");
    await see("Stop failed");
    await page.evaluate(() => { window.failStop = false; });
    await close();
    assert.deepEqual(await page.evaluate(() => window.actions), [
      { a: "fixture_test_start", id: 1, dim: 50, ttl_s: 20 },
      { a: "fixture_test_stop", id: 1 }, { a: "fixture_test_stop", id: 1 },
    ]);
    await page.evaluate(() => { location.hash = "#settings/system"; });
    await button(en["connection.title"]).click();
    await see(en["connection.sending"]);
    assert.equal(await dialog.count(), 1);
    await close();
    assert.equal(posts.length, 0);
    await visit("artnet", { forbid: true });
    await header.click();
    await see(en["connection.forbidden"]);
    assert.equal(await button("Change mode").count(), 0);
    for (const [response, key] of [[403, "connection.forbidden"], [409, "connection.conflict"],
      ["lost", "connection.uncertain"], ["manual", "settings.runtimeModeSavedManualRestart"], ["restart", null]]) {
      result = response;
      await visit("artnet", { setup: true });
      await dialog.getByText("Demo", { exact: true }).click();
      assert.deepEqual(posts, []);
      await button(en["settings.runtimeModeSwitch"]).click();
      if (key) {
        await see(en[key]);
        await button(en["connection.next.refresh"]).click();
      } else {
        await close();
        await see(en["connection.demoHelp"]);
        assert.equal(reads, 2);
      }
      assert.deepEqual(posts, [{ path: "/api/mode", data: { mode: "mock", restart: true }, stop: "1" }]);
    }
    assert.deepEqual(errors, []);
  } finally { await browser?.close(); await vite.close(); }
});
