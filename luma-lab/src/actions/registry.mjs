import { sceneLaunchAction } from "../client.mjs";
import { sceneRunning } from "../model.mjs";

const BOTH = Object.freeze(["artnet", "ma2"]);
const MA2 = Object.freeze(["ma2"]);
const ARTNET = Object.freeze(["artnet"]);
const PERCENT = Object.freeze([0, 100]);

function spec(id, kind, category, wsActions, {
  releaseCategory = null, drivers = BOTH, targetType = "none", midiBindable = true, valueRange = null,
} = {}) {
  const actions = typeof wsActions === "string" ? { press: wsActions } : wsActions;
  return Object.freeze({
    id, kind, category, phases: Object.freeze(Object.keys(actions)),
    wsActions: Object.freeze(actions), releaseCategory, drivers, targetType, midiBindable, valueRange,
  });
}

export const ACTION_SPECS = Object.freeze([
  spec("scene.toggle", "toggle", "light", { press: "scene_go", off: "scene_off" }, { targetType: "scene" }),
  spec("scene.go", "trigger", "light", "scene_go", { targetType: "scene" }),
  spec("scene.off", "trigger", "light", "scene_off", { targetType: "scene" }),
  spec("scene.flash", "hold", "light", {
    press: "scene_flash_start", hold: "scene_flash_ping", release: "scene_flash_stop",
  }, { releaseCategory: "recovery", targetType: "scene" }),
  spec("scene.level", "fader", "light", "scene_fader", { targetType: "scene", valueRange: PERCENT }),
  spec("blackout.toggle", "toggle", "general", "blackout"),
  spec("master.level", "fader", "general", "master", { valueRange: PERCENT }),
  spec("group.master", "fader", "light", "group_master_set", { drivers: ARTNET, targetType: "group", valueRange: PERCENT }),
  spec("group.mute", "toggle", "light", { press: "group_master_set", off: "group_master_set" },
    { drivers: ARTNET, targetType: "group" }),
  spec("group.reset_all", "trigger", "light", "group_masters_reset", { drivers: ARTNET }),
  spec("bpm.tap", "trigger", "light", "bpm_tap", { drivers: ARTNET }),
  spec("bpm.set", "fader", "general", "bpm_set", { valueRange: Object.freeze([30, 240]) }),
  spec("desk.page", "trigger", "general", "page_go", { drivers: MA2, targetType: "page" }),
  spec("programmer.clear", "trigger", "general", "programmer_clear"),
  spec("bridge.halt", "trigger", "recovery", "halt", { drivers: MA2, midiBindable: false }),
  spec("bridge.resume", "trigger", "recovery", "resume", { drivers: MA2, midiBindable: false }),
  spec("fixture.dim", "fader", "light", "dim", { valueRange: PERCENT }),
  spec("fixture.jog", "trigger", "light", "jog", { drivers: MA2, midiBindable: false }),
  spec("group.select", "trigger", "light", "select_group", { targetType: "group" }),
]);

const specsById = new Map(ACTION_SPECS.map((action) => [action.id, action]));

export function getActionSpec(id) {
  return specsById.get(id) ?? null;
}

export function listActionSpecs({ driver, midiOnly } = {}) {
  return ACTION_SPECS.filter((action) =>
    (!driver || action.drivers.includes(driver)) && (!midiOnly || action.midiBindable));
}

function blockReason(action, phase, client, wsAction = action?.wsActions[phase]) {
  if (!action) return { code: "unknown_action" };
  if (!action.phases.includes(phase)) return { code: "invalid_phase" };
  return client?.blockReason(wsAction) ?? null;
}

export function actionBlockReason(actionId, client, { phase = "press" } = {}) {
  return blockReason(getActionSpec(actionId), phase, client);
}

const targetId = (target) => target?.id ?? target;
const validId = (id) => typeof id === "string" && id.trim().length > 0;
const parsePage = (page) => typeof page === "string" && /^[+-]?\d+$/.test(page.trim())
  ? Number(page) : page;
const groupLevel = (state, id) => {
  const levels = state.groupMasters ?? {};
  const level = Object.hasOwn(levels, id) ? levels[id] : undefined;
  return Number.isFinite(level) ? Math.min(100, Math.max(0, level)) : 100;
};
const sceneCommands = new Set(["scene_go", "scene_off", "scene_fader", "scene_flash_start", "scene_flash_stop"]);
const sceneTarget = (state, target) => typeof target === "object" && target !== null
  ? target : state.config?.scenes?.find((scene) => scene.id === target);
const flashIncludes = (flashing, id) => flashing?.has?.(id) ?? flashing?.includes?.(id) ?? false;

export function getActionFeedback(actionId, state, target = null, { client = null, localFlashing = null } = {}) {
  const action = getActionSpec(actionId);
  const id = targetId(target);
  let active = false;
  let flashing = false;
  let pending = false;
  let value = null;
  let wsAction = action?.wsActions.press;
  if (action?.targetType === "scene") {
    flashing = flashIncludes(state.flashing, id) || flashIncludes(localFlashing, id);
    active = actionId === "scene.flash" ? flashing : sceneRunning(state, id) === true;
    value = state.faders?.[id] ?? null;
    if (actionId === "scene.toggle") {
      const scene = sceneTarget(state, target);
      if (scene) wsAction = sceneLaunchAction(scene, active);
    }
  } else if (actionId === "blackout.toggle") {
    active = state.status?.blackout?.phase === "active";
    pending = Boolean(state.blackoutPending);
  } else if (actionId === "master.level") {
    value = state.masterEvidence?.value ?? state.master ?? null;
    pending = state.masterEvidence?.quality === "pending";
  } else if (actionId === "group.master" || actionId === "group.mute") {
    value = groupLevel(state, id);
    active = actionId === "group.mute" ? value === 0 : value > 0;
  } else if (actionId === "bpm.tap" || actionId === "bpm.set") {
    value = state.bpm ?? null;
  }
  return { active, flashing, pending, value, blocked: blockReason(action, "press", client, wsAction) };
}

export function dispatchAction(actionId, {
  client, state = client?.state ?? {}, target = null, value = null, phase = "press", extra = {}, onReport = null,
} = {}) {
  const action = getActionSpec(actionId);
  const id = targetId(target);
  const page = action?.targetType === "page" ? parsePage(id) : null;
  const restoresMute = actionId === "group.mute" && phase === "off" && value != null;
  const range = action?.valueRange ?? (restoresMute ? PERCENT : null);
  const scene = action?.targetType === "scene" ? sceneTarget(state, target) : null;
  let wsAction = action?.wsActions[phase];
  if (phase === "press" && actionId === "scene.toggle" && scene) {
    wsAction = sceneLaunchAction(scene, sceneRunning(state, id));
  }

  let blocked;
  if (action?.phases.includes(phase)) {
    if (((action.targetType === "scene" || action.targetType === "group") && !validId(id)) ||
        (action.targetType === "page" && (!Number.isInteger(page) || page < 1 || page > 999))) {
      blocked = { code: "invalid_target" };
    } else if (range && (!Number.isFinite(value) || value < range[0] || value > range[1])) {
      blocked = { code: "invalid_value" };
    }
  }
  blocked ??= blockReason(action, phase, client, wsAction);
  if (blocked) {
    onReport?.(blocked);
    return { ok: false, blocked, promise: null };
  }

  const payload = { ...extra, a: wsAction };
  if (action.targetType === "scene") {
    payload.id = id;
    if (sceneCommands.has(wsAction)) {
      payload.scene_identity = scene?.identity;
      payload.config_revision = state.config?.revision;
    }
  } else if (action.targetType === "group") {
    payload.id = id;
  }
  if (actionId === "scene.flash" && phase !== "hold") {
    payload.mode = extra.mode || scene?.flash_mode || "temp";
  } else if (actionId === "group.mute") {
    const muted = groupLevel(state, id) === 0;
    payload.v = phase === "off" ? (value ?? 100) : (muted ? 100 : 0);
  } else if (actionId === "bpm.set") {
    payload.bpm = value;
  } else if (actionId === "blackout.toggle") {
    payload.target = extra.target ?? (state.status?.blackout?.phase === "active" ? "restore" : "blackout");
  } else if (actionId === "desk.page") {
    payload.n = page;
  } else if (actionId === "fixture.jog" && value != null) {
    Object.assign(payload, { pan: value.pan, tilt: value.tilt });
  } else if (action.valueRange) {
    payload.v = value;
  }

  const promise = client.action(payload);
  if (onReport) promise.catch(onReport);
  return { ok: true, blocked: null, promise };
}

export function createHoldManager({ client, pingIntervalMs = 1000, onReport, onChange }) {
  const held = new Map();
  const sourceToScene = new Map();
  const listeners = new Set(onChange ? [onChange] : []);
  const reporters = new Set(onReport ? [onReport] : []);
  const heldSceneIds = () => [...held.keys()];
  const changed = () => {
    const ids = heldSceneIds();
    for (const listener of listeners) listener(ids);
  };
  const report = (error) => {
    for (const reporter of reporters) reporter(error);
  };
  const actionId = "scene.flash";

  function removeScene(sceneId, entry) {
    clearInterval(entry.timer);
    for (const key of entry.sources) sourceToScene.delete(key);
    held.delete(sceneId);
  }

  function press(scene, { sourceKey = "default", mode = null } = {}) {
    if (!scene) return;
    const sceneId = scene.id;
    if (!validId(sceneId)) {
      report({ code: "invalid_target" });
      return;
    }
    if (sourceToScene.get(sourceKey) === sceneId) return;
    release(sourceKey);
    const existing = held.get(sceneId);
    if (existing) {
      existing.sources.add(sourceKey);
      sourceToScene.set(sourceKey, sceneId);
      changed();
      return;
    }
    const blocked = actionBlockReason(actionId, client);
    if (blocked) {
      report(blocked);
      return;
    }
    const extra = { flash_token: client.nextFlashToken(), mode: mode || scene.flash_mode || "temp" };
    const timer = setInterval(() => {
      if (!client.state.connected) return;
      dispatchAction(actionId, {
        client, target: scene, phase: "hold", extra: { flash_token: extra.flash_token },
      }).promise?.catch(() => {});
    }, pingIntervalMs);
    const entry = { scene, extra, timer, sources: new Set([sourceKey]) };
    held.set(sceneId, entry);
    sourceToScene.set(sourceKey, sceneId);
    const reject = (error) => {
      if (held.get(sceneId) === entry) {
        removeScene(sceneId, entry);
        changed();
      }
      report(error);
    };
    const { blocked: rejected, promise } = dispatchAction(actionId, { client, target: scene, extra });
    if (!promise) {
      reject(rejected);
      return;
    }
    promise.catch(reject);
    changed();
  }

  function stopScene(sceneId, entry) {
    removeScene(sceneId, entry);
    if (client.state.connected) {
      const { scene, extra } = entry;
      dispatchAction(actionId, { client, target: scene, phase: "release", extra, onReport: report });
    }
    changed();
  }

  function release(sourceKey) {
    const sceneId = sourceToScene.get(sourceKey);
    const entry = held.get(sceneId);
    if (!entry) return;
    entry.sources.delete(sourceKey);
    sourceToScene.delete(sourceKey);
    if (entry.sources.size === 0) stopScene(sceneId, entry);
    else changed();
  }

  function releaseScene(sceneId, sourceKey = null) {
    const entry = held.get(sceneId);
    if (!entry) return;
    if (sourceKey === null) {
      stopScene(sceneId, entry);
    } else if (entry.sources.has(sourceKey)) {
      release(sourceKey);
    }
  }

  function releaseAll(sourcePrefix = null) {
    for (const key of sourceToScene.keys()) {
      if (sourcePrefix === null || key.startsWith(sourcePrefix)) release(key);
    }
  }

  return {
    press, release, releaseScene, releaseAll, heldSceneIds,
    subscribe(listener) {
      listeners.add(listener);
      return () => listeners.delete(listener);
    },
    addReporter(reporter) {
      reporters.add(reporter);
      return () => reporters.delete(reporter);
    },
    has: (sourceKey) => sourceToScene.has(sourceKey),
    isSceneHeld: (sceneId) => held.has(sceneId),
    size: () => sourceToScene.size,
  };
}

const sharedHoldManagers = new WeakMap();

export function getSharedHoldManager(client) {
  let manager = sharedHoldManagers.get(client);
  if (!manager) {
    manager = createHoldManager({ client, onReport: (error) => client.report?.(error) });
    sharedHoldManagers.set(client, manager);
  }
  return manager;
}
