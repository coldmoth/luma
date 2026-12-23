import { test } from "node:test";
import assert from "node:assert/strict";
import { createServer as createHttpServer } from "node:http";
import { once } from "node:events";
import { createElement as h } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { chromium } from "playwright";
import { createTestViteServer } from "./vite-test-server.mjs";
import { BridgeClient, sceneLaunchAction } from "../src/client.mjs";
import { activeCues } from "../src/model.mjs";

function makeReadyStatus() {
  return {
    mock: true,
    ma2: "logged_in",
    blackout: { phase: "idle" },
    blackout_epoch: 1,
    show: { name: "Mock show", source: "ma2" },
    readiness: {
      connection: "authenticated",
      show: { state: "matched", name: "Mock show" },
      actions: {
        light: {
          scene_go: null,
          scene_off: null,
          scene_fader: null,
          chaser_update: null,
        },
        general: { clear: null },
      },
    },
  };
}

function makeClient() {
  const client = new BridgeClient();
  const sent = [];
  client.socket = {
    readyState: 1,
    send(raw) {
      sent.push(JSON.parse(raw));
    },
    close() {
      this.readyState = 3;
    },
  };
  client.receive({
    status: makeReadyStatus(),
    config: {
      revision: "r1",
      show: "Mock show",
      fixtures: [{ id: 1 }],
      scenes: [
        { id: "s1", label: "Scene 1", exec: "1.1" },
        { id: "s2", label: "Scene 2", exec: "1.2", kind: "chaser" },
      ],
    },
  });
  return { client, sent };
}

test("socket.onmessage separates JSON.parse errors, logs, throttles diag POST, and publishes response_invalid", (t) => {
  const client = new BridgeClient();
  const calls = [];
  const errors = [];
  let now = 100_000;
  t.mock.method(Date, "now", () => now);
  t.mock.method(console, "error", (...args) => errors.push(args));
  const origFetch = globalThis.fetch;
  globalThis.fetch = async (url, opts) => {
    calls.push({ url, opts });
    return { ok: true };
  };
  const origWS = globalThis.WebSocket;
  const origLoc = globalThis.location;
  let socketInstance = null;
  globalThis.location = { protocol: "http:", host: "127.0.0.1:8080" };
  globalThis.WebSocket = class FakeWS {
    readyState = 1;
    constructor() {
      socketInstance = this;
    }
    close() {
      this.readyState = 3;
    }
  };
  t.after(() => {
    client.disconnect();
    globalThis.fetch = origFetch;
    globalThis.WebSocket = origWS;
    if (origLoc === undefined) delete globalThis.location;
    else globalThis.location = origLoc;
  });

  client.connect();
  socketInstance.onmessage({ data: "{bad json" });
  assert.equal(client.state.error?.code, "response_invalid");
  assert.equal(errors.length, 1);
  assert.equal(errors[0][0], "LUMA WS JSON parse error");
  assert.equal(calls.length, 1);
  assert.equal(calls[0].url, "/api/diag/client-error");
  assert.equal(JSON.parse(calls[0].opts.body).code, "ws_json_parse");

  // Second error within 30s is throttled.
  now += 10_000;
  socketInstance.onmessage({ data: "{still bad" });
  assert.equal(calls.length, 1);

  // After 30s, another diag POST is sent.
  now += 25_000;
  socketInstance.onmessage({ data: "{bad again" });
  assert.equal(calls.length, 2);
});

test("receive guards null meta/attrs and settles pending ACK even if subscriber throws", async (t) => {
  const { client, sent } = makeClient();
  const diagCalls = [];
  const errors = [];
  t.mock.method(console, "error", (...args) => errors.push(args));
  const origFetch = globalThis.fetch;
  globalThis.fetch = async (url, opts) => {
    diagCalls.push({ url, body: JSON.parse(opts.body) });
    return { ok: true };
  };
  t.after(() => {
    globalThis.fetch = origFetch;
  });

  // Null/invalid entries in running_meta, values_meta, shown, live should not throw.
  client.receive({
    running: { s1: true },
    running_meta: { s1: null, s2: { freshness: "fresh", updated_at: 10 } },
    values_meta: { live: { freshness: "fresh", source: "ma2", updated_at: 10 }, bad: null },
    shown: { 1: null },
    live: { 1: null },
  });
  assert.equal(client.state.error, null);
  assert.equal(client.state.running.s1, true);

  // If a subscriber throws during state publish, ACK must still settle immediately.
  const reqPromise = client.action({ a: "scene_go", id: "s1" });
  const reqId = sent.at(-1).request_id;
  let shouldThrow = true;
  const unsub = client.subscribe(() => {
    if (shouldThrow) {
      shouldThrow = false;
      throw new Error("subscriber boom");
    }
  });
  client.receive({
    request_id: reqId,
    a: "scene_go",
    ok: true,
    outcome: "completed",
    running: { s1: true },
  });
  unsub();

  const reply = await reqPromise;
  assert.equal(reply.ok, true);
  assert.equal(client.pending.size, 0);
  assert.equal(client.state.error?.code, "response_invalid");
  assert.ok(errors.some((e) => e[0] === "LUMA WS receive error"));
  assert.equal(diagCalls.length, 1);
  assert.equal(diagCalls[0].body.code, "ws_receive_error");
});

test("receive prunes deleted scene IDs from faders, running, and running_meta on config update", () => {
  const { client } = makeClient();
  client.receive({
    faders: { s1: 80, s2: 100 },
    running: { s1: true, s2: true },
    running_meta: {
      s1: { freshness: "fresh", updated_at: 1 },
      s2: { freshness: "fresh", updated_at: 2 },
    },
  });
  assert.deepEqual(client.state.faders, { s1: 80, s2: 100 });
  assert.deepEqual(client.state.running, { s1: true, s2: true });

  // Incremental update without config preserves existing keys.
  client.receive({ faders: { s1: 60 } });
  assert.deepEqual(client.state.faders, { s1: 60, s2: 100 });

  // Config update removing s2 prunes s2 from faders, running, running_meta.
  client.receive({
    config: {
      revision: "r2",
      show: "Mock show",
      fixtures: [{ id: 1 }],
      scenes: [{ id: "s1", label: "Scene 1", exec: "1.1" }],
    },
  });
  assert.deepEqual(client.state.faders, { s1: 60 });
  assert.deepEqual(client.state.running, { s1: true });
  assert.deepEqual(Object.keys(client.state.running_meta), ["s1"]);
});

test("activeCues ignores lingering fader level when running is confirmed false", () => {
  const state = {
    config: {
      scenes: [
        { id: "stopped", label: "Stopped" },
        { id: "unknown_fader", label: "Unknown Fader" },
        { id: "flashing_stopped", label: "Flashing Stopped" },
        { id: "live", label: "Live" },
      ],
    },
    running: { stopped: false, flashing_stopped: false, live: true },
    running_meta: {
      stopped: { freshness: "fresh" },
      flashing_stopped: { freshness: "fresh" },
      live: { freshness: "fresh" },
    },
    faders: { stopped: 100, unknown_fader: 80, flashing_stopped: 100 },
    flashing: ["flashing_stopped"],
  };
  assert.deepEqual(
    activeCues(state).map((s) => s.id),
    ["unknown_fader", "flashing_stopped", "live"],
  );
});

test("sceneLaunchAction toggles running chasers to scene_off", () => {
  assert.equal(sceneLaunchAction({ kind: "chaser" }, true), "scene_off");
  assert.equal(sceneLaunchAction({ kind: "chaser" }, false), "scene_go");
  assert.equal(sceneLaunchAction({ kind: "chaser" }, null), "scene_go");
  assert.equal(sceneLaunchAction({ kind: "layer" }, true), "scene_off");
  assert.equal(sceneLaunchAction({ kind: "scene" }, true), "scene_go");
});

test("HallScenesPanel renders chaser step count for both MA2 array and Art-Net numeric steps", async () => {
  const vite = await createTestViteServer({
    server: { middlewareMode: true, hmr: false, ws: false },
    appType: "custom",
  });
  try {
    const { LanguageProvider } = await vite.ssrLoadModule("/src/Language.jsx");
    const { HallScenesPanel } = await vite.ssrLoadModule("/src/Scenes.jsx");
    const state = {
      config: {
        revision: "r1",
        scenes: [
          { id: "ma2_chaser", label: "MA2 Chase", kind: "chaser", exec: "1.1", chaser: { steps: [{}, {}, {}] } },
          { id: "artnet_chaser", label: "ArtNet Chase", kind: "chaser", exec: "1.2", chaser: { steps: 6 } },
        ],
      },
      running: {},
      running_meta: {},
    };
    const html = renderToStaticMarkup(
      h(LanguageProvider, { initialLanguage: "en" }, h(HallScenesPanel, { state })),
    );
    assert.match(html, /3 steps/);
    assert.match(html, /6 steps/);
  } finally {
    await vite.close();
  }
});

test("Stop buttons stay clickable while scene_go is pending and SceneCardSettings adapts to procedural effects", async () => {
  const vite = await createTestViteServer({
    server: { middlewareMode: true, ws: false },
    appType: "custom",
    plugins: [{
      name: "chaser-stop-fixture",
      configureServer(server) {
        server.middlewares.use("/chaser-stop-test", async (_req, res) => {
          res.setHeader("Content-Type", "text/html");
          res.end(await server.transformIndexHtml("/chaser-stop-test", `
            <div id="root"></div>
            <script type="module">
              import React from "react";
              import { createRoot } from "react-dom/client";
              import { Theme } from "@astryxdesign/core/theme";
              import { lumaTheme } from "/src/theme/luma.js";
              import { LanguageProvider } from "/src/Language.jsx";
              import { SceneCards, SceneCardSettings, HallScenesPanel } from "/src/Scenes.jsx";
              import { bridge } from "/src/client.mjs";

              const e = React.createElement;
              const root = createRoot(document.querySelector("#root"));
              const show = { source: "artnet", state: "matched" };
              const scenes = [
                { id: "s1", label: "Cue One", kind: "scene", exec: "1.1" },
                { id: "s2", label: "Cue Two", kind: "scene", exec: "1.2" },
                { id: "c1", label: "Rainbow Chase", kind: "chaser", exec: "1.3", effect: { type: "rainbow", direction: "bounce" } },
                { id: "c2", label: "Step Chase", kind: "chaser", exec: "1.4", effect: { type: "step_chaser", direction: "backward" }, chaser: { step_fade: 25, steps: 4 } },
              ];
              const state = {
                status: {
                  driver: "artnet",
                  mock: true,
                  show,
                  readiness: {
                    show,
                    actions: {
                      light: { scene_go: null, scene_off: null, chaser_update: null },
                      plan: { scene_kind_set: null, scene_delete: null, scene_rename: null },
                    },
                  },
                },
                config: { revision: "r1", fixtures: [], scenes },
                running: { s1: false, s2: true, c1: true, c2: false },
                running_meta: {
                  s1: { freshness: "fresh" },
                  s2: { freshness: "fresh" },
                  c1: { freshness: "fresh" },
                  c2: { freshness: "fresh" },
                },
              };
              const actions = window.actions = [];
              const pendingReqs = window.pendingReqs = [];
              bridge.socket = {
                readyState: 1,
                send(raw) {
                  const msg = JSON.parse(raw);
                  actions.push({ a: msg.a, id: msg.id });
                  // Hold scene_go pending to verify Stop is never locked out; resolve scene_off immediately.
                  if (msg.a === "scene_go") {
                    pendingReqs.push(msg.request_id);
                  } else {
                    queueMicrotask(() => bridge.receive({ request_id: msg.request_id, a: msg.a, ok: true }));
                  }
                },
              };
              bridge.state = { ...bridge.state, ...state };

              window.renderMode = (mode) => {
                const view = mode === "cards"
                  ? e(SceneCards, { state: bridge.state, slots: [], full: true })
                  : mode === "hall"
                    ? e(HallScenesPanel, { state: bridge.state, slots: [] })
                    : mode === "settings-procedural"
                      ? e(SceneCardSettings, { key: mode, scene: scenes[2], isArtNet: true, config: state.config })
                      : e(SceneCardSettings, { key: mode, scene: scenes[3], isArtNet: true, config: state.config });
                root.render(e(Theme, { theme: lumaTheme, mode: "dark" },
                  e(LanguageProvider, { initialLanguage: "en" }, view)));
              };
              window.renderMode("cards");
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
    await page.goto(`http://127.0.0.1:${http.address().port}/chaser-stop-test`, { timeout: 30000 });

    // 1. SceneCards: trigger pending scene_go on s1, then stop s2 and toggle running chaser c1 while s1 is pending.
    await page.locator('[data-scene-id="s1"] .scene-launch').click();
    const s2Stop = page.locator('[data-scene-id="s2"] .scene-stop-btn');
    const c1Launch = page.locator('[data-scene-id="c1"] .scene-launch');
    assert.equal(await s2Stop.isDisabled(), false);
    assert.equal(await c1Launch.isDisabled(), false);
    await s2Stop.click();
    await c1Launch.click();

    const cardsActions = await page.evaluate(() => window.actions.splice(0));
    assert.deepEqual(cardsActions, [
      { a: "scene_go", id: "s1" },
      { a: "scene_off", id: "s2" },
      { a: "scene_off", id: "c1" },
    ]);

    // 2. HallScenesPanel: trigger pending scene_go on s1, then stop active s2 immediately.
    await page.evaluate(() => window.renderMode("hall"));
    await page.locator('[data-hall-scene="s1"]').click();
    const hallS2 = page.locator('[data-hall-scene="s2"]');
    assert.equal(await hallS2.isDisabled(), false);
    await hallS2.click();
    const hallActions = await page.evaluate(() => window.actions.splice(0));
    assert.deepEqual(hallActions, [
      { a: "scene_go", id: "s1" },
      { a: "scene_off", id: "s2" },
    ]);

    // 3. SceneCardSettings for procedural Art-Net effect (rainbow): direction reads effect.direction, no random, no step_fade.
    await page.evaluate(() => window.renderMode("settings-procedural"));
    await page.locator(".scene-card-gear").click();
    const procControls = page.locator(".scene-chaser-controls");
    await procControls.waitFor({ state: "visible" });
    assert.equal(await procControls.getByText("⚡").count(), 0);
    assert.equal(await procControls.locator('input[type="range"]').count(), 0);
    const bounceBtn = procControls.getByRole("radio", { name: "⇄" });
    assert.equal(await bounceBtn.getAttribute("aria-checked"), "true");

    // 4. SceneCardSettings for step_chaser: direction reads effect.direction ("backward"), random & step_fade shown.
    await page.evaluate(() => window.renderMode("settings-step"));
    await page.locator(".scene-card-gear").click();
    const stepControls = page.locator(".scene-chaser-controls");
    await stepControls.waitFor({ state: "visible" });
    assert.equal(await stepControls.getByText("⚡").count(), 1);
    assert.equal(await stepControls.locator('input[type="range"]').count(), 1);
    const backwardBtn = stepControls.getByRole("radio", { name: "←" });
    assert.equal(await backwardBtn.getAttribute("aria-checked"), "true");
  } finally {
    await browser?.close();
    http.close();
    await vite.close();
  }
});
