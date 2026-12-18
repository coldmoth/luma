import { useEffect, useRef } from "react";
import { bridge } from "./client.mjs";
import { actionBlockReason, dispatchAction, getSharedHoldManager } from "./actions/registry.mjs";
import { blackoutKey, supports } from "./model.mjs";
import { allFixturesLocked } from "./LockedFixturesBanner.jsx";
const modalSelector = 'dialog[open], [role="dialog"][aria-modal="true"], [role="alertdialog"][aria-modal="true"]';
const layerSelector = `${modalSelector}, details[data-shortcut-layer][open], [data-shortcut-layer]:not(details)`;
const editingSelector = 'input, textarea, select, iframe, details[open], [role="textbox"], [role="combobox"], [role="listbox"], [role="slider"], [role="spinbutton"], [role="separator"]';
const ownsFocus = target => target?.isContentEditable || target?.closest?.(editingSelector);

export default function useHotkeys(options) {
  const latest = useRef(options);
  latest.current = options;
  const armed = useRef(null),
    armTimer = useRef(null),
    keys = useRef(new Set()),
    jogPending = useRef(false);
  const { state, enabled = true } = options;
  const show = state.config?.show;
  const previousShow = useRef(show);
  useEffect(() => {
    if (previousShow.current !== show) {
      previousShow.current = show;
      getSharedHoldManager(bridge).releaseAll();
    }
  }, [show]);
  const allLocked = allFixturesLocked(state);
  const jogBlocked = bridge.blockReason("jog")?.code;
  const blackoutBlocked = actionBlockReason("blackout.toggle", bridge)?.code;
  useEffect(() => {
    armed.current = null;
    latest.current.onArm(false);
    clearTimeout(armTimer.current);
    keys.current.clear();
  }, [
    state.status?.blackout_epoch,
    state.status?.ma2,
    state.status?.readiness?.show?.name,
    state.selected.join(","),
    jogBlocked,
    blackoutBlocked,
    allLocked,
    enabled,
  ]);
  useEffect(() => {
    const report = (error) => bridge.report(error);
    const flash = getSharedHoldManager(bridge);
    const clear = () => {
      keys.current.clear();
      flash.releaseAll("key:");
      armed.current = null;
      latest.current.onArm(false);
      clearTimeout(armTimer.current);
    };
    // Keep opening order for non-modal layers, even when their DOM order differs.
    let layers = [];
    const reordering = () => document.querySelector('[data-scenes-reordering="true"]');
    function syncLayers() {
      if (flash.size() && reordering()) flash.releaseAll("key:");
      const visible = [...document.querySelectorAll(layerSelector)];
      const opened = visible.filter(layer => !layers.includes(layer));
      layers = [...layers.filter(layer => visible.includes(layer)), ...opened];
      if (opened.length) clear();
      // Native dialogs and precise fixture selection take precedence over the scene shelf.
      return layers.findLast(layer => layer.matches(modalSelector)) ||
        layers.findLast(layer => layer.dataset.shortcutLayer === "local-area") ||
        layers.at(-1);
    }
    const observer = new MutationObserver(syncLayers);
    observer.observe(document.body, {
      subtree: true,
      childList: true,
      attributes: true,
      attributeFilter: ["open", "data-shortcut-layer", "data-scenes-reordering"],
    });
    const unavailable = () => !latest.current.enabled || document.hidden || !document.hasFocus();

    function down(e) {
      const layer = syncLayers();
      if (e.defaultPrevented || document.hidden || !document.hasFocus()) return;
      if (e.isComposing || e.ctrlKey || e.metaKey || e.altKey) return;
      if (e.repeat) {
        if ((e.key === "Escape" && (layer || latest.current.enabled)) || keys.current.has(e.key)) {
          e.preventDefault();
        }
        return;
      }
      if (layer) {
        if (e.key === "Escape" && !layer.matches(modalSelector)) {
          e.preventDefault();
          clear();
          if (layer.matches("details")) {
            layer.open = false;
            layer.querySelector("summary")?.focus();
          } else {
            const dismiss = layer.querySelector("[data-shortcut-dismiss]");
            dismiss?.focus();
            dismiss?.click();
          }
        }
        return;
      }
      if (unavailable() || ownsFocus(e.target)) return;
      const { state, onArm, onHelp, slots, invalidSlots } = latest.current;
      if (e.key === "Escape") {
        e.preventDefault();
        clear();
        bridge.select([]).catch((e) => bridge.report(e));
        return;
      }
      if (e.key === "?" || (e.code === "Slash" && e.shiftKey)) {
        e.preventDefault();
        onHelp();
        return;
      }
      if (e.code === "KeyB") {
        e.preventDefault();
        const reason = actionBlockReason("blackout.toggle", bridge);
        if (reason) {
          bridge.report(reason);
          return;
        }
        const phase = state.status?.blackout?.phase;
        const result = blackoutKey(phase, armed.current, performance.now());
        armed.current = result.armedAt;
        onArm(result.armedAt !== null);
        clearTimeout(armTimer.current);
        if (result.send) {
          dispatchAction("blackout.toggle", { client: bridge, state, extra: { release: true }, onReport: report });
        } else
          armTimer.current = setTimeout(() => {
            armed.current = null;
            latest.current.onArm(false);
          }, 600);
      }
      if (e.code === "KeyT" && !e.shiftKey) {
        if (latest.current.onTapTempo) {
          e.preventDefault();
          latest.current.onTapTempo();
        }
        return;
      }
      if ((/^[1-9]$/.test(e.key) || /^Digit[1-9]$/.test(e.code)) && reordering()) {
        e.preventDefault();
        return;
      }
      if (e.shiftKey && /^Digit[1-9]$/.test(e.code)) {
        const index = Number(e.code.slice(5)) - 1;
        const scene = slots[index];
        if (scene) {
          e.preventDefault();
          flash.press(scene, { sourceKey: `key:${e.code}` });
        } else if (invalidSlots[index]) {
          e.preventDefault();
          bridge.report({ code: "scene_shortcut_unverified" });
        }
        return;
      }
      if (/^[1-9]$/.test(e.key)) {
        const index = Number(e.key) - 1;
        const scene = slots[index];
        if (scene) {
          e.preventDefault();
          if (scene.kind === "flash") {
            flash.press(scene, { sourceKey: `key:${e.code}` });
          } else {
            dispatchAction("scene.toggle", { client: bridge, state, target: scene, onReport: report });
          }
        } else if (invalidSlots[index]) {
          e.preventDefault();
          bridge.report({ code: "scene_shortcut_unverified" });
        }
      }
      if (["ArrowLeft", "ArrowRight", "ArrowUp", "ArrowDown"].includes(e.key)) {
        e.preventDefault();
        if (allFixturesLocked(state)) return;
        const reason = bridge.blockReason("jog");
        if (reason) {
          bridge.report(reason);
          return;
        }
        keys.current.add(e.key);
      }
    }
    function up(e) {
      keys.current.delete(e.key);
      flash.release(`key:${e.code}`);
    }
    function focusChanged(e) {
      if (ownsFocus(e.target)) clear();
    }
    const interval = setInterval(async () => {
      const { state, step, movementEnabled } = latest.current;
      if (
        !movementEnabled ||
        !keys.current.size ||
        unavailable() ||
        syncLayers() ||
        ownsFocus(document.activeElement) ||
        !bridge.ready("jog") ||
        state.selecting ||
        allFixturesLocked(state) ||
        jogPending.current
      )
        return;
      const fixtures =
        state.config?.fixtures?.filter((f) => state.selected.includes(f.id)) ||
        [];
      if (
        !fixtures.length ||
        !fixtures.every((f) => supports(f, "pos", state.config))
      )
        return;
      const pan =
          (Number(keys.current.has("ArrowRight")) -
            Number(keys.current.has("ArrowLeft"))) *
          step,
        tilt =
          (Number(keys.current.has("ArrowUp")) -
            Number(keys.current.has("ArrowDown"))) *
          step;
      if (!pan && !tilt) return;
      jogPending.current = true;
      try {
        await bridge.control({ a: "jog", pan, tilt }, () => !allFixturesLocked(bridge.state));
      } catch (e) {
        bridge.report(e);
        keys.current.clear();
      } finally {
        jogPending.current = false;
      }
    }, 100);
    window.addEventListener("keydown", down);
    window.addEventListener("keyup", up, true);
    document.addEventListener("focusin", focusChanged);
    window.addEventListener("blur", clear);
    document.addEventListener("visibilitychange", clear);
    return () => {
      observer.disconnect();
      clearInterval(interval);
      clearTimeout(armTimer.current);
      flash.releaseAll("key:");
      keys.current.clear();
      window.removeEventListener("keydown", down);
      window.removeEventListener("keyup", up, true);
      document.removeEventListener("focusin", focusChanged);
      window.removeEventListener("blur", clear);
      document.removeEventListener("visibilitychange", clear);
    };
  }, []);
  const disarm = () => {
    armed.current = null;
    clearTimeout(armTimer.current);
    latest.current.onArm(false);
  };
  return { disarm };
}
