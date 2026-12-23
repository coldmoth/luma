import { test } from "node:test";
import assert from "node:assert/strict";
import { createServer as createHttpServer } from "node:http";
import { once } from "node:events";
import { chromium } from "playwright";
import { createTestViteServer } from "./vite-test-server.mjs";
import { en, ru } from "../src/messages.mjs";

const fixtures = [
  { id: 1, x: 0.1, y: 0.2, z: 0, rot: 45, icon: "par", truss_id: "A", truss_t: 0.4 },
  { id: 2, x: 0.3, y: 0.4, z: 2, rot: null, icon: null, truss_id: null, truss_t: null },
];

test("Interface settings and bulk fixture height controls", async (t) => {
  const vite = await createTestViteServer({
    server: { middlewareMode: true, ws: false },
    appType: "custom",
    plugins: [{
      name: "bulk-z-test-fixture",
      configureServer(server) {
        for (const path of ["/api/settings", "/api/diag"]) {
          server.middlewares.use(path, (_request, response) => {
            response.setHeader("Content-Type", "application/json");
            response.end("{}");
          });
        }
        server.middlewares.use("/bulk-z-test", async (_request, response) => {
          response.setHeader("Content-Type", "text/html");
          response.end(await server.transformIndexHtml("/bulk-z-test", `
            <div id="root"></div>
            <script type="module">
              import { createElement as e } from "react";
              import { createRoot } from "react-dom/client";
              import { Theme } from "@astryxdesign/core/theme";
              import { lumaTheme } from "/src/theme/luma.js";
              import { LanguageProvider } from "/src/Language.jsx";
              import Settings from "/src/Settings.jsx";
              import { AlignPanel } from "/src/LayoutWorkspace.jsx";

              const root = createRoot(document.querySelector("#root"));
              window.actions = [];
              function render(component, language) {
                root.render(e(Theme, { theme: lumaTheme, mode: "dark" },
                  e(LanguageProvider, { key: language, initialLanguage: language }, component)));
              }
              window.renderSettings = (language) => render(e(Settings, {
                section: "interface",
                state: { status: { mock: true } },
                tools: {},
              }), language);
              window.renderAlign = (fixtures, ready = true) => render(e(AlignPanel, {
                fixtures,
                ready,
                trusses: [{ id: "A", label: "Truss A", z: 4.125 }],
                hall: { stageHeight: 0.854, ceilingHeight: 6.235 },
                onApply: (patches) => window.actions.push(patches),
              }), "en");
              window.renderSettings("en");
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
    await page.goto(`http://127.0.0.1:${http.address().port}/bulk-z-test`, { timeout: 30000 });

    await t.test("Interface shows five enabled inspector switches and the MOCK badge", async () => {
      for (const [language, messages] of Object.entries({ en, ru })) {
        await page.waitForFunction(() => typeof window.renderSettings === "function");
        await page.evaluate((lang) => window.renderSettings(lang), language);
        assert.equal(await page.locator(".settings-mode-badge").textContent(), "MOCK");
        await page.locator("[data-interface-subtabs]").getByText(messages["settings.interfaceTabView"], { exact: true }).click();
        const tools = page.locator(".tool-settings");
        for (const key of ["color", "pos", "zoom", "focus", "strobe"]) {
          const toggle = tools.getByRole("switch", { name: messages[`tool.${key}`], exact: true });
          await toggle.waitFor();
          assert.equal(await toggle.isEnabled(), true);
        }
        assert.equal(await tools.getByRole("switch").count(), 5);
        assert.equal(await tools.getByRole("switch", { name: messages["tool.dim"], exact: true }).count(), 0);
        assert.equal(await tools.getByText(messages["settings.alwaysOn"], { exact: true }).count(), 0);
        assert.equal(await page.locator(".settings-classic-link").count(), 0);
        assert.equal(await page.getByText(messages["shell.classic"], { exact: true }).count(), 0);
        await page.locator("[data-interface-subtabs]").getByText(messages["settings.interfaceTabGeneral"], { exact: true }).click();
      }
    });

    await t.test("bulk Z presets and manual entry apply a single patch batch and preserve truss binding", async () => {
      await page.evaluate((items) => window.renderAlign(items), [
        ...fixtures,
        { id: 3, z: 6.24 },
      ]);
      const panel = page.locator("[data-align-z-panel]");
      const preset = (key) => panel.locator(`[data-align-z-preset="${key}"]`);
      const input = panel.locator("[data-align-z-input]");
      const save = panel.getByRole("button", { name: en["common.save"], exact: true });
      const actions = () => page.evaluate(() => window.actions.splice(0));
      const render = (items, ready = true) => page.evaluate(({ items, ready }) => window.renderAlign(items, ready), { items, ready });

      assert.equal(await panel.locator("strong").textContent(), en["layout.heightZ"]);
      for (const [key, title] of [["floor", "0 m"], ["stage", "0.85 m"], ["truss", "4.13 m"], ["ceiling", "6.24 m"]]) {
        assert.equal(await preset(key).getAttribute("title"), title);
        assert.equal(await preset(key).getAttribute("aria-pressed"), "false");
      }
      assert.equal(await input.inputValue(), "");
      assert.equal(await input.getAttribute("placeholder"), "—");

      await preset("ceiling").click();
      assert.deepEqual(await actions(), [fixtures.map((fixture) => ({ ...fixture, z: 6.24 }))]);

      await render(fixtures.map((fixture) => ({ ...fixture, z: 6.24 })));
      await preset("ceiling").and(page.locator('[aria-pressed="true"]')).waitFor();
      assert.equal(await input.inputValue(), "6.24");
      await input.fill("3.456");
      await save.click();
      assert.deepEqual(await actions(), [fixtures.map((fixture) => ({ ...fixture, z: 3.46 }))]);

      for (const value of ["", "-1", "30.01"]) {
        await input.fill(value);
        await save.click();
      }
      assert.deepEqual(await actions(), []);

      await render(fixtures.map((fixture) => ({ ...fixture, id: fixture.id + 10, z: 6.24 })));
      await page.waitForFunction(() => document.querySelector("[data-align-z-input]")?.value === "6.24");

      for (const [items, ready] of [[fixtures, false], [[], true]]) {
        await render(items, ready);
        await input.and(page.locator(":disabled")).waitFor();
        assert.equal(await preset("ceiling").isDisabled(), true);
        assert.equal(await save.isDisabled(), true);
      }
    });
  } finally {
    try {
      await browser?.close();
    } finally {
      await vite.close();
      if (http.listening) await new Promise((resolve) => http.close(resolve));
    }
  }
});
