import assert from "node:assert/strict";
import { createServer } from "node:http";
import { once } from "node:events";
import { test } from "node:test";
import { chromium } from "playwright";
import { createTestViteServer } from "./vite-test-server.mjs";

const fixture = `
import React from "react";
import { createRoot } from "react-dom/client";
import { Theme } from "@astryxdesign/core/theme";
import { LanguageProvider } from "/src/Language.jsx";
import { lumaTheme } from "/src/theme/luma.js";
import { ColorPalettePicker, normalizeShowColors } from "/src/ColorPalettePicker.jsx";
import "@astryxdesign/core/reset.css";
import "@astryxdesign/core/astryx.css";
import "@astryxdesign/theme-neutral/theme.css";
import "/src/theme/luma.css";

let pending;
const calls = [];
const picks = [];
let enabled = false;
let config = { show: "Test show" };
const bridge = {
  blockReason: () => enabled ? null : "unsupported",
  action: (payload) => {
    calls.push(payload);
    return new Promise((resolve, reject) => { pending = { resolve, reject }; });
  },
};
const root = createRoot(document.querySelector("#root"));
function render() {
  const state = { config };
  root.render(
    <LanguageProvider initialLanguage="en">
      <Theme theme={lumaTheme} mode="dark">
        <section id="first"><ColorPalettePicker state={state} bridge={bridge} onPick={(choice) => picks.push(choice)} /></section>
        <section id="second"><ColorPalettePicker state={state} bridge={bridge} onPick={() => {}} /></section>
      </Theme>
    </LanguageProvider>
  );
}
window.fixture = {
  calls, picks, normalizeShowColors,
  configure(nextConfig, nextEnabled) {
    config = { show: "Test show", ...nextConfig };
    enabled = nextEnabled;
    render();
  },
  settle(ok) {
    if (ok) pending.resolve();
    else pending.reject(new Error("save failed"));
  },
};
render();
`;

test("show palette and synchronized color storage in Chromium", async (t) => {
  const vite = await createTestViteServer({
    appType: "custom",
    server: { middlewareMode: true, ws: false },
    plugins: [{
      name: "color-palette-test",
      configureServer(server) {
        server.middlewares.use("/palette-test", async (_request, response) => {
          response.setHeader("Content-Type", "text/html");
          response.end(await server.transformIndexHtml("/palette-test",
            '<!doctype html><div id="root"></div><script type="module" src="/palette-fixture.jsx"></script>'));
        });
      },
      resolveId: (id) => id === "/palette-fixture.jsx" ? id : null,
      load: (id) => id === "/palette-fixture.jsx" ? fixture : null,
    }],
  });
  const http = createServer(vite.middlewares);
  const browser = await chromium.launch();
  t.after(async () => {
    await browser.close();
    await new Promise((resolve) => http.close(resolve));
    await vite.close();
  });
  http.listen(0, "127.0.0.1");
  await once(http, "listening");
  const page = await browser.newPage();
  page.setDefaultTimeout(10000);
  await page.addInitScript(() => localStorage.setItem("luma.savedColors", '["#FFEEAA"]'));
  await page.goto(`http://127.0.0.1:${http.address().port}/palette-test`, { timeout: 30000 });
  await page.waitForFunction(() => window.fixture);

  const values = Array.from({ length: 28 }, (_, i) => `#${i.toString(16).padStart(6, "0")}`);
  const normalized = await page.evaluate((raw) => window.fixture.normalizeShowColors(raw),
    [" #ABCDEF ", "abcdef", "bad", null, ...values]);
  assert.deepEqual(normalized, ["#abcdef", ...values.slice(0, 23)]);
  assert.deepEqual(await page.evaluate(() => window.fixture.normalizeShowColors(null)), []);

  const first = page.locator("#first");
  const second = page.locator("#second");
  const red = first.getByRole("button", { name: "Red", exact: true });
  await red.click();
  const originalBox = await red.boundingBox();

  async function pickCustom(hex, button = "Save and select") {
    await first.getByRole("button", { name: "Custom color" }).click();
    const dialog = page.getByRole("dialog", { name: "Custom color" });
    assert.deepEqual(await red.boundingBox(), originalBox);
    const input = dialog.getByRole("textbox");
    const initial = await input.inputValue();
    const wheel = await dialog.getByRole("group", { name: /Color wheel/ }).boundingBox();
    await page.mouse.move(wheel.x + wheel.width * 0.75, wheel.y + wheel.height / 2);
    await page.mouse.down();
    await page.mouse.move(wheel.x + wheel.width + 10, wheel.y + wheel.height / 2);
    await page.mouse.up();
    assert.notEqual(await input.inputValue(), initial);
    await input.fill(hex);
    await dialog.getByRole("button", { name: button }).click();
    await dialog.waitFor({ state: "hidden" });
  }

  await pickCustom("#0011FF", "Select only");
  assert.equal(await first.getByRole("button", { name: "#0011FF" }).count(), 0);
  await pickCustom("#123456");
  await second.getByRole("button", { name: "#123456" }).waitFor();
  assert.deepEqual(await page.evaluate(() => window.fixture.picks), [
    { hex: "#ff141f", rgb: [100, 8, 12], label: "Red", id: "red", custom: false },
    { hex: "#0011ff", rgb: [0, 6.7, 100], label: "#0011FF", id: "#0011ff", custom: true },
    { hex: "#123456", rgb: [7.1, 20.4, 33.7], label: "#123456", id: "#123456", custom: true },
  ]);
  assert.deepEqual(await page.evaluate(() => window.fixture.calls), []);
  assert.equal(await page.evaluate(() => localStorage.getItem("luma.savedColors")), '["#ffeeaa","#123456"]');

  await first.getByRole("button", { name: "Edit" }).click();
  await first.getByRole("button", { name: "Remove color #123456" }).click();
  await second.getByRole("button", { name: "#123456" }).waitFor({ state: "detached" });
  assert.equal(await page.evaluate(() => localStorage.getItem("luma.savedColors")), '["#ffeeaa"]');
  await first.getByRole("button", { name: "Done" }).click();
  await pickCustom("#123456");

  await page.evaluate(() => window.fixture.configure({ custom_colors: [] }, true));
  await page.waitForFunction(() => window.fixture.calls.length === 1);
  assert.deepEqual(await page.evaluate(() => window.fixture.calls[0]), {
    a: "custom_colors_save", colors: ["#ffeeaa", "#123456"],
  });
  await page.evaluate(() => {
    window.fixture.settle(true);
    window.fixture.configure({ custom_colors: ["#ffeeaa", "#123456"] }, true);
  });
  await pickCustom("#778899");
  await second.getByRole("button", { name: "#778899" }).waitFor();
  assert.deepEqual(await page.evaluate(() => window.fixture.calls[1]), {
    a: "custom_colors_save", colors: ["#ffeeaa", "#123456", "#778899"],
  });
  await page.evaluate(() => {
    window.fixture.settle(true);
    window.fixture.configure({ custom_colors: ["#ffeeaa", "#123456", "#778899"] }, true);
  });

  await first.getByRole("button", { name: "Edit" }).click();
  await first.getByRole("button", { name: "Remove color #123456" }).click();
  await second.getByRole("button", { name: "#123456" }).waitFor({ state: "detached" });
  assert.deepEqual(await page.evaluate(() => window.fixture.calls[2]), {
    a: "custom_colors_save", colors: ["#ffeeaa", "#778899"],
  });
  await page.evaluate(() => window.fixture.settle(false));
  await second.getByRole("button", { name: "#123456" }).waitFor();
  await page.evaluate((colors) => window.fixture.configure({ custom_colors: colors }, true), values);
  await first.getByRole("button", { name: "#000017", exact: true }).waitFor();
  await first.getByRole("button", { name: "Done" }).click();
  assert.equal(await first.getByRole("button", { name: "#000018" }).count(), 0);
  await first.getByRole("button", { name: "Custom color" }).click();
  const fullDialog = page.getByRole("dialog", { name: "Custom color" });
  assert.equal(await fullDialog.getByRole("button", { name: "Save and select" }).isDisabled(), true);
  assert.equal(await fullDialog.getByRole("button", { name: "Select only" }).isEnabled(), true);
});
