import assert from "node:assert/strict";
import { once } from "node:events";
import { createServer } from "node:http";
import { after, before, test } from "node:test";
import { chromium } from "playwright";
import { createTranslator } from "../src/i18n.mjs";
import { en, ru } from "../src/messages.mjs";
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

test("formats use server capabilities and fall back when offline or unsupported", async (t) => {
  const { fetchArtNetShowFormats } = helpers;
  const formats = [{ id: "anzhee", can_export: true, export_available: true }];
  const fetch = t.mock.method(globalThis, "fetch", async () => Response.json({ show: "Test", formats }));
  assert.deepEqual(await fetchArtNetShowFormats("Formats unavailable"), formats);
  assert.deepEqual(fetch.mock.calls[0].arguments, ["/api/artnet/shows/formats"]);

  fetch.mock.mockImplementationOnce(async () => Response.json({}, { status: 404 }));
  const fallback = await fetchArtNetShowFormats("Formats unavailable");
  assert.deepEqual(fallback.map(({ id, export_available }) => [id, export_available]), [["luma", true], ["anzhee", true]]);
  assert.equal(fallback[1].export_reason, null);
  fetch.mock.mockImplementationOnce(async () => { throw new TypeError("Offline"); });
  assert.deepEqual(await fetchArtNetShowFormats("Formats unavailable"), fallback);
  fetch.mock.mockImplementationOnce(async () => new Response("<html>Mock</html>"));
  assert.deepEqual(await fetchArtNetShowFormats("Formats unavailable"), fallback);
});

test("preview returns the export report or availability reason and surfaces failures", async (t) => {
  const { previewArtNetShowExport } = helpers;
  const preview = { ok: true, format: "anzhee", available: true, filename: "show.pro", report: { target_page: 13 } };
  const fetch = t.mock.method(globalThis, "fetch", async () => Response.json(preview));
  assert.deepEqual(await previewArtNetShowExport("anzhee", "Preview failed"), preview);
  assert.deepEqual(fetch.mock.calls[0].arguments, [
    "/api/artnet/shows/export/preview?format=anzhee",
    { method: "POST", headers: { "Content-Type": "application/json" }, body: "{}" },
  ]);
  for (const ok of [true, false]) {
    const unavailable = { ok, available: false, reason: "empty_patch" };
    fetch.mock.mockImplementationOnce(async () => Response.json(unavailable));
    assert.deepEqual(await previewArtNetShowExport("anzhee", "Preview failed"), unavailable);
  }
  fetch.mock.mockImplementationOnce(async () => Response.json({ ok: false, available: true, reason: "Invalid source" }));
  await assert.rejects(previewArtNetShowExport("anzhee", "Preview failed"), /Invalid source/);
  fetch.mock.mockImplementationOnce(async () => Response.json({ detail: "Preview error" }, { status: 500 }));
  await assert.rejects(previewArtNetShowExport("luma", "Preview failed"), /Preview error/);
  fetch.mock.mockImplementationOnce(async () => new Response("<html>Mock</html>"));
  await assert.rejects(previewArtNetShowExport("luma", "Preview failed"), /Preview failed/);
});

test("export slot labels and import/export keys are localized in Russian and English", () => {
  const { formatExportSlot } = helpers;
  const keys = (messages) => Object.keys(messages)
    .filter((key) => key.startsWith("artnet.showExport.") || key === "artnet.showImportUniversal")
    .sort();
  assert.deepEqual(keys(en), keys(ru));
  assert.ok(keys(ru).length > 0);
  for (const key of keys(ru)) {
    assert.doesNotMatch(ru[key], /\bcues?\b/i);
    const placeholders = (value) => value.match(/\{\w+\}/g)?.sort() ?? [];
    assert.deepEqual(placeholders(ru[key]), placeholders(en[key]));
  }
  assert.equal(formatExportSlot({ page: 13, fader: 1 }, createTranslator("ru")), "П13 Ф1");
  assert.equal(formatExportSlot({ page: 13, fader: 1 }, createTranslator("en")), "P13 F1");
  assert.equal(formatExportSlot({ page: 13 }, createTranslator("en")), "");
  assert.equal(formatExportSlot({ page: null, fader: 1 }, createTranslator("ru")), "");
});

test("export refreshes availability and renders the report below stationary controls", async () => {
  const html = await vite.transformIndexHtml("/shows-test", `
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
      import ArtNetSettings from "/src/ArtNetSettings.jsx";
      const e = React.createElement;
      const state = { config: { show: "Test show", scenes: [
        { id: "keep", label: "Оставить", kind: "scene" },
        { id: "drop", label: "Исключить", kind: "chaser" },
      ] } };
      createRoot(document.querySelector("#root")).render(e(Theme, { theme: lumaTheme, mode: "dark" },
        e(LanguageProvider, { initialLanguage: "ru" }, e(ArtNetSettings, { state, section: "shows" }))));
    </script>`);
  const requests = [];
  const http = createServer((request, response) => {
    if (request.url === "/api/artnet/shows/export?format=anzhee") {
      const chunks = [];
      request.on("data", (chunk) => chunks.push(chunk));
      request.on("end", () => {
        requests.push({ method: request.method, payload: JSON.parse(Buffer.concat(chunks).toString()) });
        response.writeHead(200, {
          "Content-Type": "application/octet-stream",
          "Content-Disposition": 'attachment; filename="test.pro"',
        });
        response.end("test export");
      });
      return;
    }
    vite.middlewares(request, response);
  });
  let browser;
  try {
    http.listen(0, "127.0.0.1");
    await once(http, "listening");
    browser = await chromium.launch();
    const page = await browser.newPage({ viewport: { width: 1100, height: 800 } });
    page.setDefaultTimeout(10000);
    let anzheeAvailable = false;
    await page.route("**/shows-test", (route) => route.fulfill({ contentType: "text/html", body: html }));
    await page.route("**/api/artnet/network", (route) => route.fulfill({ json: {} }));
    await page.route("**/api/artnet/shows", (route) => route.fulfill({ json: { shows: [] } }));
    await page.route("**/api/artnet/shows/formats", (route) => route.fulfill({ json: { show: "Test show", formats: [
      { id: "luma", label: "LUMA (.luma.json)", can_export: true, export_available: true },
      { id: "anzhee", label: "Anzhee Eventure (.pro)", can_export: true, export_available: anzheeAvailable, export_reason: "empty_patch" },
    ] } }));
    await page.route("**/api/artnet/shows/export/preview?format=anzhee", (route) => {
      requests.push({ method: route.request().method(), payload: route.request().postDataJSON() });
      return route.fulfill({ json: { ok: true, available: true, filename: "test.pro", report: {
        updated: [], added: [{ id: "new", label: "Чейзер", page: 13, fader: 1 }], target_page: 13,
        skipped: [{ id: "skip", label: "Эффект", reason: "Ошибка" }], warnings: ["Проверить шаги"],
      } } });
    });
    await page.goto(`http://127.0.0.1:${http.address().port}/shows-test`);
    const exportButton = page.getByRole("button", { name: ru["artnet.showExport.action"] });
    await exportButton.waitFor();
    const initialPosition = await exportButton.boundingBox();
    await page.getByText("Anzhee Eventure (.pro)", { exact: true }).click();
    const hint = page.getByText(ru["artnet.showExport.emptyPatch"], { exact: true });
    await hint.waitFor();
    assert.ok(await exportButton.isDisabled());
    assert.deepEqual(await exportButton.boundingBox(), initialPosition);

    anzheeAvailable = true;
    await page.getByRole("button", { name: ru["settings.showsRefresh"] }).click();
    await hint.waitFor({ state: "hidden" });
    const picker = page.getByText(ru["artnet.showExport.pickItems"], { exact: true });
    await picker.click();
    await page.getByRole("checkbox", { name: "Исключить" }).uncheck();
    await picker.click();

    const downloadPromise = page.waitForEvent("download");
    await exportButton.click();
    const download = await downloadPromise;
    assert.equal(download.suggestedFilename(), "test.pro");
    assert.equal(await download.failure(), null);
    const payload = { include: ["patch", "layout", "groups", "scenes", "chasers"], scene_ids: ["keep"] };
    assert.deepEqual(requests, [{ method: "POST", payload }, { method: "POST", payload }]);
    const report = page.locator(".artnet-export-report");
    const reportText = (await report.innerText()).replace(/\s+/g, " ");
    for (const text of ["Обновлено: 0", "Добавлено: 1 · П13", "П13 Ф1 · Чейзер", "Пропущено: 1", "Проверить шаги"]) {
      assert.ok(reportText.includes(text), reportText);
    }
    assert.deepEqual(await exportButton.boundingBox(), initialPosition);
  } finally {
    await browser?.close();
    http.close();
  }
});
