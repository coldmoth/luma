import assert from "node:assert/strict";
import { test } from "node:test";
import { BridgeClient } from "../src/client.mjs";
import {
  ACTION_SPECS, actionBlockReason, createHoldManager, dispatchAction, getActionFeedback,
  getActionSpec, getSharedHoldManager, listActionSpecs,
} from "../src/actions/registry.mjs";

const layer = { id: "layer", kind: "layer", identity: "layer-identity", flash_mode: "flash" };
const cue = { id: "cue", kind: "scene", identity: "cue-identity" };

function mockClient(state = {}) {
  const calls = [];
  let serial = 0;
  const client = {
    state: { connected: true, config: { revision: 12, scenes: [layer, cue] }, ...state },
    blockReason: () => null,
    nextFlashToken: () => `flash-${++serial}`,
    action(payload) {
      calls.push(payload);
      return Promise.resolve({ ok: true });
    },
  };
  return { client, calls };
}

test("action specs publish the canonical fields, phases and driver/MIDI filters", () => {
  assert.deepEqual(ACTION_SPECS.map(({ id }) => id), [
    "scene.toggle", "scene.go", "scene.off", "scene.flash", "scene.level", "blackout.toggle",
    "master.level", "group.master", "group.mute", "group.reset_all", "bpm.tap", "bpm.set",
    "desk.page", "programmer.clear", "bridge.halt", "bridge.resume", "fixture.dim", "fixture.jog", "group.select",
  ]);
  assert.deepEqual(getActionSpec("scene.flash"), {
    id: "scene.flash", kind: "hold", category: "light", phases: ["press", "hold", "release"],
    wsActions: { press: "scene_flash_start", hold: "scene_flash_ping", release: "scene_flash_stop" },
    releaseCategory: "recovery", drivers: ["artnet", "ma2"], targetType: "scene",
    midiBindable: true, valueRange: null,
  });
  assert.deepEqual(getActionSpec("bpm.set").valueRange, [30, 240]);
  assert.deepEqual(getActionSpec("scene.toggle").phases, ["press", "off"]);
  assert.deepEqual(getActionSpec("group.mute").phases, ["press", "off"]);
  assert.deepEqual(listActionSpecs({ midiOnly: true, driver: "artnet" }).map(({ id }) => id), [
    "scene.toggle", "scene.go", "scene.off", "scene.flash", "scene.level", "blackout.toggle",
    "master.level", "group.master", "group.mute", "group.reset_all", "bpm.tap", "bpm.set",
    "programmer.clear", "fixture.dim", "group.select",
  ]);
  assert.ok(listActionSpecs({ driver: "ma2" }).includes(getActionSpec("bridge.halt")));
  assert.ok(!listActionSpecs({ driver: "ma2", midiOnly: true }).includes(getActionSpec("bridge.halt")));
  assert.equal(getActionSpec("missing"), null);
});

test("press, ping and release reuse the same token and stop the timer", (t) => {
  t.mock.timers.enable({ apis: ["setInterval"] });
  const { client, calls } = mockClient();
  const changes = [];
  const hold = createHoldManager({ client, pingIntervalMs: 200, onChange: (ids) => changes.push(ids) });
  hold.press(layer, { mode: "temp", sourceKey: "pointer:1" });
  assert.ok(hold.has("pointer:1"));
  t.mock.timers.tick(200);
  client.state.config.revision = 13;
  hold.release("pointer:1");
  t.mock.timers.tick(2000);
  assert.deepEqual(calls, [
    { a: "scene_flash_start", id: layer.id, flash_token: "flash-1", mode: "temp", scene_identity: layer.identity, config_revision: 12 },
    { a: "scene_flash_ping", id: layer.id, flash_token: "flash-1" },
    { a: "scene_flash_stop", id: layer.id, flash_token: "flash-1", mode: "temp", scene_identity: layer.identity, config_revision: 13 },
  ]);
  assert.deepEqual(changes, [[layer.id], []]);
});

test("multi-source holds release only the matching sources", (t) => {
  t.mock.timers.enable({ apis: ["setInterval"] });
  const { client, calls } = mockClient();
  const hold = createHoldManager({ client });
  hold.press(layer, { sourceKey: "pointer:1" });
  hold.press(layer, { sourceKey: "key:Digit1" });
  hold.press(cue, { sourceKey: "midi:1" });
  hold.press(cue, { sourceKey: "key:Digit1" });
  assert.equal(hold.size(), 3);
  assert.deepEqual(hold.heldSceneIds(), [layer.id, cue.id]);
  hold.releaseScene(cue.id, "pointer:1");
  assert.equal(hold.size(), 3);
  hold.releaseScene(layer.id, "pointer:1");
  assert.ok(!hold.isSceneHeld(layer.id));
  hold.releaseAll("key:");
  assert.ok(!hold.has("key:Digit1"));
  assert.ok(hold.has("midi:1"));
  t.mock.timers.tick(1000);
  hold.press(cue, { sourceKey: "key:Digit2" });
  hold.releaseScene(cue.id);
  assert.equal(hold.size(), 0);
  assert.deepEqual(calls.map(({ a, flash_token }) => [a, flash_token]), [
    ["scene_flash_start", "flash-1"], ["scene_flash_start", "flash-2"],
    ["scene_flash_stop", "flash-1"], ["scene_flash_ping", "flash-2"], ["scene_flash_stop", "flash-2"],
  ]);
});

test("pointer and keyboard share one scene token and ping until the last release", (t) => {
  t.mock.timers.enable({ apis: ["setInterval"] });
  const { client, calls } = mockClient();
  const pointer = getSharedHoldManager(client);
  const keyboard = getSharedHoldManager(client);
  const pointerChanges = [];
  const keyboardChanges = [];
  const unsubscribe = pointer.subscribe((ids) => pointerChanges.push(ids));
  keyboard.subscribe((ids) => keyboardChanges.push(ids));

  pointer.press(layer, { sourceKey: "pointer:1", mode: "temp" });
  keyboard.press(layer, { sourceKey: "key:Digit1", mode: "flash" });
  keyboard.press(layer, { sourceKey: "key:Digit1" });
  assert.deepEqual(calls.map(({ a }) => a), ["scene_flash_start"]);
  unsubscribe();
  keyboard.release("key:Digit1");
  assert.equal(pointer.isSceneHeld(layer.id), true);
  t.mock.timers.tick(1000);
  assert.deepEqual(calls.map(({ a }) => a), ["scene_flash_start", "scene_flash_ping"]);
  pointer.release("pointer:1");
  assert.equal(keyboard.isSceneHeld(layer.id), false);
  t.mock.timers.tick(1000);
  const token = calls[0].flash_token;
  assert.deepEqual(calls.map(({ a, flash_token }) => [a, flash_token]), [
    ["scene_flash_start", token], ["scene_flash_ping", token], ["scene_flash_stop", token],
  ]);
  assert.equal(calls[2].mode, "temp");
  assert.deepEqual(pointerChanges, [[layer.id], [layer.id]]);
  assert.deepEqual(keyboardChanges, [[layer.id], [layer.id], [layer.id], []]);
});

test("a rejected flash start rolls back its hold and cannot remove a newer hold", async (t) => {
  t.mock.timers.enable({ apis: ["setInterval"] });
  const { client, calls } = mockClient();
  const send = client.action.bind(client);
  const errors = [];
  let rejectStart;
  client.action = (payload) => {
    send(payload);
    return payload.a === "scene_flash_start"
      ? new Promise((resolve, reject) => { rejectStart = reject; }) : Promise.resolve();
  };
  const hold = createHoldManager({ client, onReport: (error) => errors.push(error) });
  const additionalErrors = [];
  const removeReporter = hold.addReporter((error) => additionalErrors.push(error));
  hold.press(cue);
  hold.press(cue, { sourceKey: "key:Digit1" });
  const error = new Error("flash rejected");
  rejectStart(error);
  await Promise.resolve();
  assert.equal(hold.size(), 0);
  assert.equal(hold.has("key:Digit1"), false);
  assert.equal(hold.isSceneHeld(cue.id), false);
  assert.deepEqual(additionalErrors, [error]);
  removeReporter();
  t.mock.timers.tick(1000);
  assert.equal(calls.length, 1);

  hold.press(cue);
  const rejectOld = rejectStart;
  hold.release("default");
  hold.press(cue);
  rejectOld(error);
  await Promise.resolve();
  assert.ok(hold.isSceneHeld(cue.id));
  hold.releaseAll();
  assert.deepEqual(errors, [error, error]);
  assert.deepEqual(additionalErrors, [error]);
});

test("recovery admission releases a hold during blackout pending and preserves legacy fallback", (t) => {
  t.mock.timers.enable({ apis: ["setInterval"] });
  const client = new BridgeClient();
  const calls = [];
  client.socket = {
    readyState: 1,
    send(encoded) {
      const payload = JSON.parse(encoded);
      calls.push(payload);
      // The reply clears BridgeClient's request timer without a live socket.
      client.receive({ ok: true, request_id: payload.request_id });
    },
  };
  const light = { scene_flash_start: null, scene_flash_ping: null, scene_flash_stop: null };
  const recovery = { scene_flash_stop: null };
  client.publish({
    connected: true, config: { revision: 12 },
    status: { mock: true, readiness: { actions: { light, recovery } } },
  });
  const hold = createHoldManager({ client });
  hold.press(layer);
  client.publish({ blackoutPending: true });
  assert.deepEqual(actionBlockReason("scene.flash", client), { code: "blackout_pending" });
  assert.equal(actionBlockReason("scene.flash", client, { phase: "release" }), null);
  hold.releaseAll();
  assert.deepEqual(calls.map(({ a }) => a), ["scene_flash_start", "scene_flash_stop"]);
  assert.equal(calls[0].flash_token, calls[1].flash_token);
  client.publish({ status: { mock: true, readiness: { actions: { light } } } });
  assert.deepEqual(actionBlockReason("scene.flash", client, { phase: "release" }), { code: "blackout_pending" });
  client.publish({ blackoutPending: false });
  assert.equal(actionBlockReason("scene.flash", client, { phase: "release" }), null);
});

test("feedback combines running, readback, local flash and action admission", () => {
  const { client } = mockClient({
    panel_running: { [layer.id]: true },
    flashing: [cue.id],
    faders: { [layer.id]: 65 },
    status: { blackout: { phase: "active" } },
    blackoutPending: true,
    master: 40,
    masterEvidence: { value: 30, quality: "pending" },
    groupMasters: { g1: 0 },
    bpm: 132,
  });
  const blocked = { code: "locked" };
  client.blockReason = (action) => action === "scene_off" ? blocked : null;
  const state = client.state;
  assert.deepEqual(getActionFeedback("scene.toggle", state, layer, { client }), {
    active: true, flashing: false, pending: false, value: 65, blocked,
  });
  assert.equal(getActionFeedback("scene.flash", state, cue).active, true);
  assert.equal(getActionFeedback("scene.flash", state, layer, { localFlashing: [layer.id] }).flashing, true);
  assert.deepEqual(getActionFeedback("blackout.toggle", state), {
    active: true, flashing: false, pending: true, value: null, blocked: null,
  });
  assert.deepEqual(getActionFeedback("master.level", state), {
    active: false, flashing: false, pending: true, value: 30, blocked: null,
  });
  assert.equal(getActionFeedback("group.master", state, "g1").value, 0);
  assert.equal(getActionFeedback("group.mute", state, "g1").active, true);
  assert.equal(getActionFeedback("group.master", state, "g2").value, 100);
  assert.equal(getActionFeedback("group.reset_all", state).blocked, null);
  assert.equal(getActionFeedback("bpm.set", state).value, 132);
});

test("dispatch sends scene identity, blackout direction and master/group values", async () => {
  const { client, calls } = mockClient({
    panel_running: { [layer.id]: true, [cue.id]: true },
    groupMasters: { muted: 0, dimmed: 25 },
  });
  async function send(id, options) {
    const result = dispatchAction(id, { client, ...options });
    assert.equal(result.ok, true);
    assert.deepEqual(await result.promise, { ok: true });
  }
  await send("scene.toggle", { target: layer });
  await send("scene.toggle", { target: cue.id });
  await send("scene.toggle", { target: cue, phase: "off" });
  await send("scene.level", { target: layer, value: 35 });
  await send("blackout.toggle", { extra: { release: true } });
  client.state.status = { blackout: { phase: "active" } };
  await send("blackout.toggle");
  await send("master.level", { value: 50 });
  await send("group.master", { target: "dimmed", value: 77 });
  await send("group.mute", { target: "dimmed" });
  await send("group.mute", { target: "muted" });
  await send("group.reset_all");
  assert.deepEqual(calls, [
    { a: "scene_off", id: layer.id, scene_identity: layer.identity, config_revision: 12 },
    { a: "scene_go", id: cue.id, scene_identity: cue.identity, config_revision: 12 },
    { a: "scene_off", id: cue.id, scene_identity: cue.identity, config_revision: 12 },
    { a: "scene_fader", id: layer.id, scene_identity: layer.identity, config_revision: 12, v: 35 },
    { a: "blackout", target: "blackout", release: true },
    { a: "blackout", target: "restore" },
    { a: "master", v: 50 },
    { a: "group_master_set", id: "dimmed", v: 77 },
    { a: "group_master_set", id: "dimmed", v: 0 },
    { a: "group_master_set", id: "muted", v: 100 },
    { a: "group_masters_reset" },
  ]);
});

test("dispatch blocks unknown actions, invalid phases and the resolved toggle command", () => {
  const { client, calls } = mockClient({ panel_running: { [layer.id]: true } });
  const reported = [];
  const onReport = (blocked) => reported.push(blocked);
  client.blockReason = (action) => action === "scene_off" ? { code: "denied" } : null;
  assert.deepEqual(actionBlockReason("missing", client), { code: "unknown_action" });
  assert.deepEqual(actionBlockReason("scene.go", client, { phase: "release" }), { code: "invalid_phase" });
  assert.deepEqual(dispatchAction("scene.toggle", { client, target: layer, onReport }), {
    ok: false, blocked: { code: "denied" }, promise: null,
  });
  assert.deepEqual(reported, [{ code: "denied" }]);
  assert.deepEqual(calls, []);
});

test("dispatch rejects invalid targets and values before sending a packet", async () => {
  const { client, calls } = mockClient();
  const reported = [];
  const cases = [
    ["desk.page", { value: 1 }, "invalid_target"],
    ...[null, "", 0, 1000, 1.5, NaN, true, "1.5", "1e2", "0x10"].map(
      (target) => ["desk.page", { target }, "invalid_target"]),
    ...[null, "", " ", 1, { id: null }].map(
      (target) => ["group.master", { target, value: 50 }, "invalid_target"]),
    ["scene.go", { target: { id: "" } }, "invalid_target"],
    ...[NaN, 101, -1, true, "50", Infinity].map(
      (value) => ["group.master", { target: "g1", value }, "invalid_value"]),
    ...[29, 241].map((value) => ["bpm.set", { value }, "invalid_value"]),
    ["group.mute", { target: "g1", phase: "off", value: 101 }, "invalid_value"],
  ];
  client.blockReason = () => ({ code: "desk_unavailable" });
  for (const [action, options, code] of cases) {
    assert.deepEqual(dispatchAction(action, { client, ...options, onReport: (error) => reported.push(error) }), {
      ok: false, blocked: { code }, promise: null,
    });
  }
  assert.deepEqual(reported, cases.map(([, , code]) => ({ code })));
  assert.deepEqual(calls, []);

  client.blockReason = () => null;
  await dispatchAction("desk.page", { client, target: "1" }).promise;
  await dispatchAction("desk.page", { client, target: 999 }).promise;
  await dispatchAction("bpm.set", { client, value: 30 }).promise;
  await dispatchAction("bpm.set", { client, value: 240 }).promise;
  await dispatchAction("group.mute", { client, target: "g1", phase: "off" }).promise;
  assert.deepEqual(calls, [
    { a: "page_go", n: 1 }, { a: "page_go", n: 999 },
    { a: "bpm_set", bpm: 30 }, { a: "bpm_set", bpm: 240 },
    { a: "group_master_set", id: "g1", v: 100 },
  ]);
});
