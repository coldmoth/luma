import assert from "node:assert/strict";
import { once } from "node:events";
import { createServer } from "node:http";
import { after, before, test } from "node:test";
import { chromium } from "playwright";
import { createTranslator } from "../src/i18n.mjs";
import { ru } from "../src/messages.mjs";
import { createTestViteServer } from "./vite-test-server.mjs";

let vite;
let helpers;
before(async () => {
  vite = await createTestViteServer({ server: { middlewareMode: true, hmr: false, ws: false }, appType: "custom" });
  helpers = await vite.ssrLoadModule("/src/ArtNetSettings.jsx");
});
after(async () => { await vite?.close(); });

test("import sends the raw file to the universal endpoint in automatic and explicit modes", async (t) => {
  const { importArtNetShow } = helpers;
  const fetch = t.mock.method(globalThis, "fetch", async () => Response.json({ ok: true, current: "Моё шоу" }));
  const file = new File(["show contents"], "Моё шоу & свет.pro");
  for (const [args, format] of [
    [["auto", file, "Import failed"], "auto"],
    [[undefined, file, "Import failed"], "auto"],
    [[file, "Import failed"], "auto"],
    [["anzhee", file, "Import failed"], "anzhee"],
    [["luma", file, "Import failed"], "luma"],
  ]) {
    assert.equal((await importArtNetShow(...args)).current, "Моё шоу");
    assert.deepEqual(fetch.mock.calls.at(-1).arguments, [
      `/api/artnet/shows/import?format=${format}&name=${encodeURIComponent(file.name)}`,
      { method: "POST", body: file },
    ]);
  }
  fetch.mock.mockImplementationOnce(async () => Response.json({ detail: "Invalid show" }, { status: 422 }));
  await assert.rejects(importArtNetShow("auto", file, "Import failed"), /Invalid show/);
});

test("settings open the import and export panels with preview and selection", async () => {
  const html = await vite.transformIndexHtml("/shows-test", `
    <div id="root"></div>
    <script type="module">
      import React, { useState } from "react";
      import { createRoot } from "react-dom/client";
      import { Theme } from "@astryxdesign/core/theme";
      import "@astryxdesign/core/reset.css";
      import "@astryxdesign/core/astryx.css";
      import "@astryxdesign/theme-neutral/theme.css";
      import { lumaTheme } from "/src/theme/luma.js";
      import "/src/theme/luma.css";
      import "/src/styles.css";
      import "/src/artnet.css";
      import { LanguageProvider, useLanguage } from "/src/Language.jsx";
      import ArtNetSettings, { OpenShowHubContext } from "/src/ArtNetSettings.jsx";
      import ShowHubDialog from "/src/shows/ShowHubDialog.jsx";
      const e = React.createElement;
      const state = { config: { show: "Test show", scenes: [
        { id: "keep", label: "Оставить", kind: "scene" },
        { id: "drop", label: "Исключить", kind: "chaser" },
      ] } };
      function SettingsWithHub() {
        const [hub, setHub] = useState(null);
        const { t } = useLanguage();
        return e(OpenShowHubContext.Provider, { value: (tab, onClose) => setHub({ tab, onClose }) },
          e(ArtNetSettings, { state, section: "shows" }),
          e(ShowHubDialog, { open: Boolean(hub), initialTab: hub?.tab, state, t,
            onClose: () => { setHub(null); hub.onClose(); } }));
      }
      createRoot(document.querySelector("#root")).render(e(Theme, { theme: lumaTheme, mode: "dark" },
        e(LanguageProvider, { initialLanguage: "ru" }, e(SettingsWithHub))));
    </script>`);
  const importRequests = [];
  const exportPreviews = [];
  const downloads = [];
  const http = createServer(vite.middlewares);
  const api = "/api/artnet/shows";
  let browser;
  try {
    http.listen(0, "127.0.0.1");
    await once(http, "listening");
    browser = await chromium.launch();
    const page = await browser.newPage({ viewport: { width: 1100, height: 800 } });
    page.setDefaultTimeout(10000);
    let imported = false;
    let anzheeAvailable = false;
    await page.route("**/shows-test", (route) => route.fulfill({ contentType: "text/html", body: html }));
    await page.route("**/api/artnet/network", (route) => route.fulfill({ json: {} }));
    await page.route(`**${api}`, (route) => route.fulfill({ json: {
      shows: imported ? [{ name: "Новое шоу", fixtures: 4, scenes: 0 }] : [],
    } }));
    await page.route(`**${api}/import**`, (route) => {
      const request = route.request();
      const url = new URL(request.url());
      importRequests.push([url.pathname, Object.fromEntries(url.searchParams), request.method(), request.postData()]);
      if (url.pathname.endsWith("/preview")) {
        return route.fulfill({ json: { ok: true, format: "anzhee", format_label: "Anzhee Eventure",
          show_name: "Новое шоу", counts: { fixtures: 4, groups: 2 } } });
      }
      imported = true;
      return route.fulfill({ json: { ok: true, current: "Новое шоу" } });
    });
    await page.route(`**${api}/formats`, (route) => route.fulfill({ json: { formats: [
      { id: "luma", label: "LUMA (.luma.json)", extensions: [".luma.json"], can_export: true },
      { id: "anzhee", label: "Anzhee Eventure (.pro)", extensions: [".pro"], can_export: true },
    ] } }));
    await page.route(`**${api}/export/preview?format=anzhee`, (route) => {
      const request = route.request();
      const payload = request.postDataJSON();
      exportPreviews.push({ method: request.method(), payload });
      return route.fulfill({ json: anzheeAvailable
        ? { ok: true, available: true, report: { warnings: payload.scene_ids ? ["Проверить шаги"] : [] } }
        : { ok: false, available: false, reason: "empty_patch" } });
    });
    await page.route(`**${api}/export?format=anzhee`, (route) => {
      const request = route.request();
      downloads.push({ method: request.method(), payload: request.postDataJSON() });
      return route.fulfill({
        contentType: "application/octet-stream",
        headers: { "Content-Disposition": 'attachment; filename="test.pro"' },
        body: "test export",
      });
    });

    await page.goto(`http://127.0.0.1:${http.address().port}/shows-test`);
    const button = (key) => page.getByRole("button", { name: ru[key], exact: true });
    const dialog = page.getByRole("dialog");
    await button("showHub.importBtn").click();
    await button("showHub.import.choose").waitFor();
    const file = { name: "Моё шоу & свет.pro", mimeType: "application/octet-stream", buffer: Buffer.from("show contents") };
    await dialog.locator('input[type="file"]').setInputFiles(file);
    await dialog.getByText(file.name, { exact: true }).waitFor();
    await dialog.getByText("4 прибора · 2 группы", { exact: true }).waitFor();
    await dialog.getByRole("checkbox", { name: ru["artnet.showTransfer.groups"], exact: true }).uncheck();
    await button("showHub.import.apply").click();
    await dialog.getByText(createTranslator("ru")("showHub.import.done", { name: "Новое шоу" }), { exact: true }).waitFor();
    await dialog.getByRole("button", { name: "Close", exact: true }).click();
    await dialog.waitFor({ state: "hidden" });
    await page.getByText("Новое шоу", { exact: true }).waitFor();
    assert.deepEqual(importRequests, [
      [`${api}/import/preview`, { format: "auto", name: file.name }, "POST", "show contents"],
      [`${api}/import`, { format: "anzhee", name: "Новое шоу", mode: "replace", include: "patch,layout" }, "POST", "show contents"],
    ]);

    await button("showHub.exportBtn").click();
    const downloadButton = button("showHub.export.downloadPro");
    await downloadButton.waitFor();
    assert.equal(await button("showHub.import.choose").isVisible(), false);
    await dialog.getByText(ru["artnet.showExport.emptyPatch"], { exact: true }).waitFor();
    assert.ok(await downloadButton.isDisabled());
    assert.deepEqual(downloads, []);

    anzheeAvailable = true;
    await button("showHub.retry").click();
    await dialog.getByText(ru["showHub.export.preview"], { exact: true }).waitFor();
    assert.ok(await downloadButton.isEnabled());
    await dialog.getByRole("radio", { name: ru["showHub.export.custom"], exact: true }).click();
    await button("artnet.showExport.pickItems").click();
    await dialog.getByRole("checkbox", { name: "Исключить" }).uncheck();
    await dialog.getByText("Проверить шаги", { exact: true }).waitFor();

    const downloadPromise = page.waitForEvent("download");
    await downloadButton.click();
    const download = await downloadPromise;
    assert.equal(download.suggestedFilename(), "test.pro");
    assert.equal(await download.failure(), null);
    const payload = { include: ["patch", "layout", "groups", "scenes", "chasers"], scene_ids: ["keep"] };
    assert.deepEqual(exportPreviews.at(-1), { method: "POST", payload });
    assert.deepEqual(downloads, [{ method: "POST", payload }]);
  } finally {
    await browser?.close();
    http.close();
  }
});
