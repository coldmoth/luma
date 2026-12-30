import assert from "node:assert/strict";
import { once } from "node:events";
import { createServer } from "node:http";
import test from "node:test";
import { chromium } from "playwright";
import { createTranslator } from "../src/i18n.mjs";
import { SHOW_CATEGORIES } from "../src/showTransfer.mjs";
import { EXPORT_PRESETS, IMPORT_PRESETS, formatImportSummary, isOfflinePrepMode, resolveImportSelection } from "../src/shows/presets.mjs";
import { createTestViteServer } from "./vite-test-server.mjs";

test("the venue preset imports the hall without scenes or chasers", () => {
  assert.deepEqual(IMPORT_PRESETS.venue_only, { mode: "replace", include: ["patch", "layout", "groups"] });
});

test("full import and full export include every category", () => {
  assert.deepEqual(IMPORT_PRESETS.full_show, { mode: "replace", include: SHOW_CATEGORIES });
  assert.deepEqual(EXPORT_PRESETS.full, { include: SHOW_CATEGORIES, itemSelection: false });
});

test("scene merge preserves the current venue and custom export enables item filtering", () => {
  assert.deepEqual(IMPORT_PRESETS.merge_scenes, { mode: "merge", include: ["scenes", "chasers"] });
  assert.deepEqual(EXPORT_PRESETS.custom, { include: SHOW_CATEGORIES, itemSelection: true });
});

test("manual categories and mode override preset fields independently", () => {
  for (const [id, preset] of Object.entries(IMPORT_PRESETS)) {
    assert.deepEqual(resolveImportSelection(id), preset);
  }
  assert.deepEqual(resolveImportSelection(), IMPORT_PRESETS.venue_only);
  assert.deepEqual(resolveImportSelection("toString"), IMPORT_PRESETS.venue_only);
  assert.deepEqual(resolveImportSelection("venue_only", ["scenes", "patch", "patch", "unknown"]), {
    mode: "replace", include: ["patch", "scenes"],
  });
  assert.deepEqual(resolveImportSelection("venue_only", null, "merge"), {
    mode: "merge", include: ["patch", "layout", "groups"],
  });
  assert.deepEqual(resolveImportSelection("merge_scenes", [], "unknown"), { mode: "merge", include: [] });
});

test("offline prep works in populated and empty standalone shows with output off", () => {
  for (const protocol of ["artnet", "sacn", "both"]) {
    const status = { driver: "artnet", artnet: { protocol, dry_run: true } };
    assert.equal(isOfflinePrepMode(status, { fixtures: [{ id: 1 }] }), true);
    assert.equal(isOfflinePrepMode(status, { show: "New", fixtures: [] }), true);
    assert.equal(isOfflinePrepMode(status, null), false);
    assert.equal(isOfflinePrepMode({ ...status, artnet: { protocol, dry_run: false } }, {}), false);
  }
  assert.equal(isOfflinePrepMode({ driver: "artnet", artnet: { dry_run: false } }, {}), true);
  assert.equal(isOfflinePrepMode({ driver: "artnet", artnet: {} }, {}), false);
});

test("offline prep does not mask output errors, recovery, halted output or other drivers", () => {
  const net = { dry_run: true, protocol: "artnet" };
  for (const status of [
    null, { driver: "ma2", artnet: net }, { driver: "artnet" },
    { driver: "artnet", artnet: net, recovering: true },
    { driver: "artnet", artnet: net, halted: true },
    { driver: "artnet", artnet: { ...net, error: "Network unreachable" } },
  ]) assert.equal(isOfflinePrepMode(status, {}), false);
});

test("show summary uses localized plurals, zero counts and an optional layout", () => {
  const ru = createTranslator("ru");
  const en = createTranslator("en");
  assert.equal(formatImportSummary({
    has_layout: true, counts: { fixtures: 28, groups: 4, scenes: 12, chasers: 3 },
  }, ru), "28 приборов · план зала · 4 группы · 12 сцен · 3 чейзера");
  assert.equal(formatImportSummary({
    has_layout: false, counts: { patch: 1, groups: 1, scenes: 0, chasers: 2 },
  }, en), "1 fixture · 1 group · 0 scenes · 2 chasers");
  assert.equal(formatImportSummary({ counts: {} }, ru), "0 приборов");
});

test("settings and the show library open the folder and confirm deletion in place", async () => {
  const vite = await createTestViteServer({ server: { middlewareMode: true, hmr: false, ws: false }, appType: "custom" });
  const server = createServer(vite.middlewares);
  let browser;
  try {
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
        import "/src/styles.css";
        import { LanguageProvider, useLanguage } from "/src/Language.jsx";
        import ArtNetSettings, { OpenShowHubContext } from "/src/ArtNetSettings.jsx";
        import ShowHubDialog from "/src/shows/ShowHubDialog.jsx";
        const e = React.createElement;
        const state = { config: { show: "Active" } };
        function SettingsWithHub() {
          const [hub, setHub] = useState(null);
          const { t } = useLanguage();
          return e(OpenShowHubContext.Provider, { value: (tab, onClose) => setHub({ tab, onClose }) },
            e(ArtNetSettings, { state, section: "shows" }),
            e(ShowHubDialog, { open: Boolean(hub), initialTab: hub?.tab, state, t,
              onClose: () => { setHub(null); hub.onClose(); } }));
        }
        createRoot(document.querySelector("#root")).render(e(Theme, { theme: lumaTheme, mode: "dark" },
          e(LanguageProvider, { initialLanguage: "en" }, e(SettingsWithHub))));
      </script>`);
    server.listen(0, "127.0.0.1");
    await once(server, "listening");
    browser = await chromium.launch();
    const page = await browser.newPage({ viewport: { width: 1100, height: 900 } });
    page.setDefaultTimeout(10000);
    const api = "/api/artnet/shows";
    const showsDir = "/tmp/LUMA shows";
    let canOpenFolder = true;
    let shows = ["Active", "Settings spare", "Library spare"].map(name => ({ name, fixtures: 0, scenes: 0 }));
    const changes = [];
    await page.route("**/shows-test", route => route.fulfill({ contentType: "text/html", body: html }));
    await page.route("**/api/artnet/**", route => {
      const request = route.request();
      const path = new URL(request.url()).pathname;
      if (path === api) return route.fulfill({ json: { current: "Active", shows, shows_dir: showsDir, can_open_folder: canOpenFolder } });
      if (request.method() === "DELETE") {
        const name = decodeURIComponent(path.slice(api.length + 1));
        changes.push(["DELETE", name]);
        shows = shows.filter(show => show.name !== name);
        return route.fulfill({ json: { ok: true, shows } });
      }
      if (path === api + "/open-folder") changes.push([request.method(), path]);
      return route.fulfill({ json: { ok: true } });
    });
    await page.goto(`http://127.0.0.1:${server.address().port}/shows-test`);
    const settings = page.locator("[data-artnet-shows-card]");
    await settings.getByText(showsDir, { exact: true }).waitFor();
    await settings.getByRole("button", { name: "Open folder" }).click();
    assert.equal(await settings.locator(".show-row").filter({ hasText: "Active" }).getByRole("button", { name: "Delete", exact: true }).count(), 0);

    const settingsSpare = settings.locator(".show-row").filter({ hasText: "Settings spare" });
    const initialRow = await settingsSpare.boundingBox();
    await settingsSpare.getByRole("button", { name: "Delete", exact: true }).click();
    assert.deepEqual(await settingsSpare.boundingBox(), initialRow);
    await settingsSpare.getByRole("button", { name: "Cancel" }).click();
    assert.deepEqual(changes, [["POST", api + "/open-folder"]]);
    await settingsSpare.getByRole("button", { name: "Delete", exact: true }).click();
    await settingsSpare.getByRole("button", { name: "Confirm deletion" }).click();
    await settingsSpare.waitFor({ state: "detached" });

    await settings.getByRole("button", { name: "Import / Export (.pro / .luma.json)" }).click();
    const dialog = page.getByRole("dialog");
    await dialog.getByRole("button", { name: "Choose file (.pro / .luma.json)" }).waitFor();
    await dialog.getByText("My shows", { exact: true }).click();
    await dialog.getByText(showsDir, { exact: true }).waitFor();
    await dialog.getByRole("button", { name: "Open folder" }).click();
    assert.equal(await dialog.getByRole("listitem").filter({ hasText: "Active" }).getByRole("button", { name: "Delete", exact: true }).count(), 0);
    const librarySpare = dialog.getByRole("listitem").filter({ hasText: "Library spare" });
    await librarySpare.getByRole("button", { name: "Delete", exact: true }).click();
    await librarySpare.getByRole("button", { name: "Confirm deletion" }).click();
    await librarySpare.waitFor({ state: "detached" });
    await dialog.getByText(showsDir, { exact: true }).waitFor();
    assert.deepEqual(changes, [
      ["POST", api + "/open-folder"], ["DELETE", "Settings spare"],
      ["POST", api + "/open-folder"], ["DELETE", "Library spare"],
    ]);

    canOpenFolder = false;
    await dialog.getByRole("button", { name: "Close", exact: true }).click();
    await settings.getByText("Library spare", { exact: true }).waitFor({ state: "detached" });
    assert.equal(await settings.getByRole("button", { name: "Open folder" }).count(), 0);
    await settings.getByText(showsDir, { exact: true }).waitFor();
  } finally {
    await browser?.close();
    server.close();
    await vite.close();
  }
});
