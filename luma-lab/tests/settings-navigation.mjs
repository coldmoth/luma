import { test } from "node:test";
import assert from "node:assert/strict";
import { chromium } from "playwright";
import { createTestViteServer } from "./vite-test-server.mjs";

test("settings navigation preserves MA2 draft and password and never emits commands", async () => {
  const vite = await createTestViteServer({ server: { host: "127.0.0.1", ws: false, proxy: {} }, appType: "custom", plugins: [{ name: "settings-test", configureServer(server) {
    server.middlewares.use("/settings-test", async (_req, res) => {
      res.setHeader("Content-Type", "text/html");
      res.end(await server.transformIndexHtml("/settings-test", `<div id="root"></div><script type="module">
        import React, {useState} from 'react'; import {createRoot} from 'react-dom/client';
        import '@astryxdesign/core/reset.css'; import '@astryxdesign/core/astryx.css'; import '@astryxdesign/theme-neutral/theme.css';
        import {Theme} from '@astryxdesign/core/theme'; import {lumaTheme} from '/src/theme/luma.js';
        import '/src/theme/luma.css'; import '/src/styles.css'; import '/src/settings/settings.css'; import '/src/artnet.css';
        import {LanguageProvider} from '/src/Language.jsx'; import Settings from '/src/Settings.jsx'; import {bridge} from '/src/client.mjs';
        bridge.blockReason=()=>null; window.actions=[]; bridge.action=async a=>window.actions.push(a);
        const state={connected:true,status:{driver:'ma2',live_luma:true,readiness:{show:{state:'matched',name:'A'}}},config:{show:'A',fixtures:[],scenes:[]}};
        function Test(){const [section,setSection]=useState('system'); return React.createElement(Settings,{state,section,onSectionChange:setSection,tools:{},onNavigate:p=>{window.page=p}})}
        createRoot(document.querySelector('#root')).render(React.createElement(Theme,{theme:lumaTheme,mode:'dark'},React.createElement(LanguageProvider,{initialLanguage:new URLSearchParams(location.search).get('lang')||'en'},React.createElement(Test))));
      </script>`));
    });
  } }] });
  let browser;
  try {
    await vite.listen(0);
    browser = await chromium.launch();
    const page = await browser.newPage({ viewport: { width: 1200, height: 800 } });
    const posts = [];
    await page.route("**/api/**", route => {
      const req = route.request(), path = new URL(req.url()).pathname;
      if (req.method() === "POST") { posts.push({ path, body: req.postDataJSON() }); return route.fulfill({ json: { ok: false, err: "save rejected" }, status: 400 }); }
      if (path === "/api/settings") return route.fulfill({ json: { settings: { ma2: { host: "10.0.0.1", port: 30000, user: "Remote", auto_launch: true, extra: 7 }, safety: { mode: "test" }, extra: 9 }, network: { lan_urls: [] }, password_set: true } });
      return route.fulfill({ json: { ok: true, phase: "idle", version: "1.0" } });
    });
    const base = `http://127.0.0.1:${vite.resolvedUrls.local[0].match(/:(\d+)\//)[1]}/settings-test`;
    await page.goto(base);
    await page.locator('input[value="10.0.0.1"]').fill("10.0.0.2");
    await page.getByRole("button", { name: "Permissions", exact: true }).click();
    assert.match(await page.locator(".native-save-bar").innerText(), /Save/i);
    await page.getByText("Advanced restrictions", { exact: true }).click();
    await page.locator('[data-range-field="fixtures"] input').fill("invalid");
    await page.getByText("Advanced restrictions", { exact: true }).click();
    await page.getByRole("button", { name: "Connection", exact: true }).click();
    assert.equal(await page.locator('input[value="10.0.0.2"]').count(), 1);
    await page.locator('.native-save-bar button[type="submit"]').click();
    await page.locator('[data-range-field="fixtures"] input').waitFor({ state: "visible" });
    await page.waitForFunction(() => document.activeElement === document.querySelector('[data-range-field="fixtures"] input'));
    await page.locator('[data-range-field="fixtures"] input').fill("");
    await page.getByRole("button", { name: "Connection", exact: true }).click();
    await page.locator('.native-save-bar button[type="submit"]').click();
    await page.getByText("save rejected").waitFor();
    const save = posts.find(p => p.path === "/api/settings");
    assert.equal(save.body.settings.extra, 9); assert.equal(save.body.settings.ma2.extra, 7);
    assert.equal("password" in save.body, false); assert.equal(save.body.clear_password, false);
    await page.getByRole("button", { name: "Tablet", exact: true }).click();
    assert.equal(await page.locator(".qr-plate").count(), 0);
    await page.getByRole("button", { name: "Shows and fixtures", exact: true }).click();
    await page.getByRole("button", { name: "Open layout" }).click();
    assert.equal(await page.evaluate(() => window.page), "layout");
    assert.deepEqual(await page.evaluate(() => window.actions.filter(a => /fixture|dimmer|move|dmx|focus/i.test(a.a))), []);
    await page.setViewportSize({ width: 390, height: 844 });
    await page.getByRole("button", { name: "Back to sections" }).click();
    assert.equal(await page.locator(".settings-nav").isVisible(), true);
    await page.keyboard.press("Tab");
    await page.getByRole("button", { name: "Permissions", exact: true }).click();
    assert.equal(await page.locator(".settings-nav").isVisible(), false);
    await page.goto(`${base}?lang=ru`);
    await page.getByRole("button", { name: "Назад к разделам" }).click();
    assert.equal(await page.getByRole("button", { name: "Права", exact: true }).count(), 1);
  } finally { await browser?.close(); await vite.close(); }
});
