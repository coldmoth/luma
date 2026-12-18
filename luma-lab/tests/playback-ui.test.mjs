import { test } from "node:test";
import assert from "node:assert/strict";
import { createElement as element } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { createTestViteServer } from "./vite-test-server.mjs";

test("local playback controls and uncalibrated follow controls render in the operator UI", async () => {
  const vite = await createTestViteServer({ server: { middlewareMode: true, hmr: false }, appType: "custom" });
  try {
    const { LanguageProvider } = await vite.ssrLoadModule("/src/Language.jsx");
    const { default: Desk } = await vite.ssrLoadModule("/src/ScenesDesk.jsx");
    const { HallScenesPanel, SceneCards } = await vite.ssrLoadModule("/src/Scenes.jsx");
    const { default: Inspector } = await vite.ssrLoadModule("/src/Inspector.jsx");
    const { default: Stage } = await vite.ssrLoadModule("/src/Stage.jsx");
    const render = (component, props) => renderToStaticMarkup(
      element(LanguageProvider, { initialLanguage: "en" }, element(component, props)),
    );
    for (const scene of [{ storage: "local", exec: "1.1" }, { exec: "" }]) {
      const state = { config: { scenes: [{ id: "s1", ...scene }] }, panel_running: { s1: true } };
      const desk = render(Desk, { state, filter: "all" });
      assert.match(desk, /class="desk-channel desk-scene is-active/);
      assert.match(desk, /class="desk-channel-card"[^>]*>.*ON AIR/);
      assert.doesNotMatch(desk, /Update snapshot/);
      assert.doesNotMatch(desk, /role="slider"|class="desk-flash-button/);
    }

    const scene = { id: "s1", label: "Local flash", storage: "local", kind: "flash" };
    for (const [component, padClass] of [[HallScenesPanel, "hall-scene-tile is-flash"], [SceneCards, "scene-flash-pad"]]) {
      const props = { slots: [], state: { connected: true, config: { scenes: [scene] } } };
      const unsupported = render(component, props);
      assert.doesNotMatch(unsupported, new RegExp(padClass));
      const supported = render(component, { ...props, state: { ...props.state, status: { driver: "artnet" } } });
      assert.match(supported, new RegExp(padClass));
      assert.match(supported, />Hold</);
    }

    const head = { id: 1, type: "Head", params: ["Pan", "Tilt"] };
    const state = { config: { fixtures: [head] }, selected: [1] };
    const inspector = render(Inspector, {
      state, selected: [head], tools: {}, visuals: {}, step: 1, onStartFollow() {},
    });
    assert.match(inspector, /Follow cursor/);
    assert.match(inspector, /0\/3 focus points/);
    globalThis.matchMedia = () => ({ matches: false });
    const stage = render(Stage, { state, followReadyCount: 0, setFollowActive() {} });
    const toggle = stage.match(/<button[^>]*data-follow-toggle[^>]*>/)?.[0];
    assert.ok(toggle);
    assert.doesNotMatch(toggle, / disabled/);
  } finally {
    delete globalThis.matchMedia;
    await vite.close();
  }
});
