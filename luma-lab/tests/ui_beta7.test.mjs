import { test, after } from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { Children, createElement as h } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { createRoot } from "react-dom/client";
import { flushSync } from "react-dom";
import { createTestViteServer } from "./vite-test-server.mjs";

const vite = await createTestViteServer({ server: { middlewareMode: true, hmr: false, ws: false }, appType: "custom" });
after(() => vite.close());
const { LanguageProvider } = await vite.ssrLoadModule("/src/Language.jsx");
const { bridge } = await vite.ssrLoadModule("/src/client.mjs");
const { default: Desk } = await vite.ssrLoadModule("/src/ScenesDesk.jsx");
const { useFlashHold } = await vite.ssrLoadModule("/src/ChaserBuilderModal.jsx");
const { default: useHotkeys } = await vite.ssrLoadModule("/src/useHotkeys.jsx");
const { SceneCards, LiveSceneBar, HallScenesPanel } = await vite.ssrLoadModule("/src/Scenes.jsx");
const { default: Inspector, TactileCapsule } = await vite.ssrLoadModule("/src/Inspector.jsx");
const { default: Settings } = await vite.ssrLoadModule("/src/Settings.jsx");
const { default: InterfaceSettings } = await vite.ssrLoadModule("/src/InterfaceSettings.jsx");
const scenes = ["Amber", "Blue"].map((label, i) => ({ id: label, label, kind: "layer", exec: "1." + (i + 1) }));
const state = { config: { scenes }, panel_running: { Amber: true, Blue: true } };
const render = (component, props) => renderToStaticMarkup(
  h(LanguageProvider, { initialLanguage: "en" }, h(component, props)),
);

test("legacy dim:false leaves both inspectors on and Settings describes the fixed dimmer", () => {
  const head = { id: 1, type: "Head", params: ["Pan", "Tilt"] };
  const props = { state: { config: { fixtures: [head] }, selected: [1], status: { mock: true } },
    selected: [head], tools: { dim: false }, visuals: {}, step: 1 };
  assert.match(render(Inspector, props), /class="dimmer-control"/);
  const capsule = render(TactileCapsule, props);
  assert.match(capsule, /capsule-dimmer/);
  assert.match(capsule, /capsule-quick-dim/);
  globalThis.window = { location: { hostname: "localhost" } };
  try {
    const settings = render(Settings, { ...props, section: "interface" });
    assert.match(settings, /data-interface-subtabs/);
    const viewSettings = render(InterfaceSettings, { ...props, initialSubTab: "view" });
    assert.match(viewSettings, /Dimmer is always shown\. Choose extra controls in the inspector\./);
    const controls = viewSettings.split('class="tool-settings"')[1].split('class="settings-section"')[0];
    assert.doesNotMatch(controls, /<b>Dimmer<\/b>/);
    assert.match(controls, /<b>Color<\/b>/);
  } finally { delete globalThis.window; }
});

// Capture React props during SSR to exercise the actual handlers without a browser or transport.
function find(node, predicate) {
  if (!node?.props) return;
  if (predicate(node.props)) return node;
  for (const child of Children.toArray(node.props.children)) {
    const match = find(child, predicate);
    if (match) return match;
  }
}
function capture(component, props) {
  let tree;
  render(function Probe() { tree = component(props); return null; });
  return tree;
}
function channel(overrides = {}) {
  const desk = capture(Desk, { state, filter: "all" });
  const entry = find(desk, (p) => p.scene?.id === "Amber");
  const card = capture(entry.type, { ...entry.props, faderBlock: null, flashBlock: null,
    goBlock: null, offBlock: null, startFlash: () => assert.fail("FLASH started"), ...overrides });
  const fader = find(card, (p) => p.toggleRef);
  const slider = fader && find(capture(fader.type, fader.props), (p) => p.role === "slider").props;
  return { card, slider, toggleCard: find(card, (p) => p.className === "desk-channel-card") };
}
const touch = () => ({
  pointerType: "touch", pointerId: 1, clientX: 5, clientY: 63, preventDefault() {},
  currentTarget: { getBoundingClientRect: () => ({ height: 100, bottom: 100 }) },
});
const cardClick = (control = false) => ({
  target: { closest: () => control },
  currentTarget: { contains: () => true },
});

test("reordering blocks slider input, FLASH, card clicks and local playback", (t) => {
  const action = t.mock.method(bridge, "action", async () => {});
  const { card, slider, toggleCard } = channel({ reordering: true });
  assert.equal(slider.tabIndex, -1);
  assert.equal(slider["aria-disabled"], true);
  slider.onPointerDown(touch());
  slider.onPointerUp(touch());
  slider.onKeyDown({ key: "Home", preventDefault() {} });
  slider.onWheel({ deltaY: 1, preventDefault() {} });
  const flash = find(card, (p) => p.className?.includes("desk-flash-button"));
  assert.equal(flash.props.disabled, true);
  flash.props.onPointerDown(touch());
  const local = channel({ reordering: true, scene: { id: "local", storage: "local" } });
  assert.equal(find(local.card, (p) => p["aria-pressed"] !== undefined), undefined);
  const settings = find(local.card, (p) => p.scene?.id === "local" && p.disabled === true);
  const gear = find(capture(settings.type, settings.props), (p) => p.className === "scene-card-gear");
  assert.equal(gear.props.disabled, true);
  toggleCard.props.onClick(cardClick());
  local.toggleCard.props.onClick(cardClick());
  assert.equal(action.mock.callCount(), 0);
});

test("track taps set the touched level and single card clicks switch directly to full or off", (t) => {
  const sent = [];
  t.mock.method(bridge, "action", async ({ a, v }) => sent.push([a, v]));
  const { card, slider, toggleCard } = channel();
  const e = touch();
  slider.onPointerDown(e);
  slider.onPointerUp(e);
  toggleCard.props.onClick(cardClick(true));
  assert.equal(card.props.onClick, undefined);
  assert.ok(sent.length && sent.every(([a, v]) => a === "scene_fader" && v === 37));
  sent.length = 0;
  channel({ on: false }).toggleCard.props.onClick(cardClick());
  assert.deepEqual(sent, [["scene_fader", 100], ["scene_go", undefined]]);
  sent.length = 0;
  channel().toggleCard.props.onClick(cardClick());
  assert.deepEqual(sent, [["scene_off", undefined]]);
  sent.length = 0;
  channel({ kind: "flash", scene: { id: "pad", storage: "local" } }).toggleCard.props.onClick(cardClick());
  assert.deepEqual(sent, []);
});

test("all live layers stay visible across filters with individual full-bar stops", () => {
  const hall = render(HallScenesPanel, { state, compact: true }).split('class="hall-scenes-grid')[0];
  assert.equal(hall.match(/class="hall-scenes-live-pill"/g)?.length, 2);
  for (const label of ["Amber", "Blue"]) assert.ok(hall.includes(label));
  for (const component of [LiveSceneBar, Desk]) {
    const bar = render(component, { state, filter: "scene" });
    assert.equal(bar.match(/class="live-stop-btn"/g)?.length, 2);
    for (const label of ["Amber", "Blue"]) assert.ok(bar.includes(label));
  }
});

test("FLASH explains disabled controls visibly and STOP/FLASH have 44px touch targets", (t) => {
  t.mock.method(bridge, "blockReason", (a) => a === "scene_flash_start" ? { err: "Mock lock" } : null);
  const config = { scenes: [...scenes, { id: "pad", kind: "flash", exec: "1.3" }] };
  for (const component of [Desk, SceneCards, HallScenesPanel]) {
    const html = render(component, { state: { config }, filter: "all", slots: [] });
    const id = html.match(/id="([^"]+)" role="status" class="flash-block-status">FLASH unavailable · Mock lock</)?.[1];
    assert.ok(id);
    assert.equal(html.split('aria-describedby="' + id + '"').length - 1, 3);
  }
  const css = readFileSync(new URL("../src/styles.css", import.meta.url), "utf8");
  for (const name of ["live-stop-btn", "scene-stop-btn", "hall-scene-stop-tag", "desk-flash-button", "hall-scene-flash-btn", "scene-flash-bolt"]) {
    const rule = css.slice(css.lastIndexOf("." + name)).split("}")[0];
    assert.match(rule, /min-height: 44px/);
    assert.match(rule, /min-width: 44px/);
  }
});

test("Hall only offers FLASH for scenes bound to executors", () => {
  const local = { id: "local", label: "Local", storage: "local", kind: "layer" };
  const hall = render(HallScenesPanel, { state: { config: { scenes: [...scenes, local] } } });
  assert.match(hall, /data-hall-scene="local"/);
  assert.doesNotMatch(hall, /data-hall-flash="local"/);
  assert.match(hall, /data-hall-flash="Amber"/);
});

// Mount just the hooks. An event target is enough for a React root with no rendered nodes.
function mountControls(t) {
  const sent = [];
  const previous = bridge.state;
  bridge.state = { ...state, connected: true, selected: [] };
  t.mock.method(bridge, "blockReason", () => null);
  t.mock.method(bridge, "action", async (msg) => sent.push(msg));
  globalThis.window = Object.assign(new EventTarget(), { HTMLIFrameElement: class {} });
  globalThis.document = Object.assign(new EventTarget(), {
    defaultView: window, hasFocus: () => true, querySelectorAll: () => [], querySelector: () => null,
  });
  globalThis.MutationObserver = class { observe() {} disconnect() {} };
  const root = createRoot(Object.assign(new EventTarget(), { nodeType: 1, nodeName: "DIV", tagName: "DIV", ownerDocument: document }));
  t.after(async () => {
    root.unmount();
    await new Promise(setImmediate); // Let React finish scheduled root cleanup before removing window.
    bridge.state = previous;
    delete globalThis.window;
    delete globalThis.document;
    delete globalThis.MutationObserver;
  });
  let hold;
  function Probe() {
    hold = useFlashHold(state);
    useHotkeys({ state: bridge.state, slots: scenes, invalidSlots: [], enabled: true, onArm() {} });
    return null;
  }
  flushSync(() => root.render(h(Probe)));
  return { hold, sent };
}

test("reordering suppresses digit GO and Shift+digit FLASH", (t) => {
  const { sent } = mountControls(t);
  const press = (key, shiftKey = false) => window.dispatchEvent(Object.assign(
    new Event("keydown"), { key, code: "Digit1", shiftKey }));
  document.querySelector = (selector) => selector === '[data-scenes-reordering="true"]';
  press("1");
  press("!", true);
  assert.deepEqual(sent, []);
  document.querySelector = () => null;
  press("1");
  assert.equal(sent[0].a, "scene_off");
});

test("global pointer release only ends that finger's Flash, blur ends all", (t) => {
  const { hold, sent } = mountControls(t);
  const { card } = channel(hold);
  const button = find(card, (p) => p.className?.includes("desk-flash-button"));
  button.props.onPointerDown(touch(false));
  hold.startFlash(scenes[1], "flash", 2);
  const release = (type, pointerId) => window.dispatchEvent(Object.assign(new Event(type), { pointerId }));
  button.props.onLostPointerCapture({ pointerId: 2 });
  release("pointerup", 3);
  assert.equal(sent.length, 2);
  release("pointercancel", 2);
  assert.deepEqual(sent.slice(2).map((m) => m.id), ["Blue"]);
  release("pointerup", 1);
  assert.deepEqual(sent.slice(2).map((m) => [m.a, m.id, m.flash_token]), [
    ["scene_flash_stop", "Blue", sent[1].flash_token], ["scene_flash_stop", "Amber", sent[0].flash_token],
  ]);
  hold.startFlash(scenes[0], "temp", 4);
  hold.startFlash(scenes[1]);
  release("pointerup", 3);
  assert.equal(sent.length, 6);
  window.dispatchEvent(new Event("blur"));
  assert.deepEqual(sent.slice(6).map((m) => m.id), ["Amber", "Blue"]);
});
