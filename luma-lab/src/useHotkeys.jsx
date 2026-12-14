import { useEffect, useRef } from "react";
import { bridge, sceneLaunchAction } from "./client.mjs";
import { blackoutKey, supports, sceneRunning } from "./model.mjs";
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
    flashHeld = useRef(new Map()),
    jogPending = useRef(false);
  const { state, enabled = true } = options;
  const allLocked = allFixturesLocked(state);
  const jogBlocked = bridge.blockReason("jog")?.code;
  const blackoutBlocked = bridge.blockReason("blackout")?.code;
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
    const releaseFlash = (code = null) => {
      const entries = code === null ? [...flashHeld.current.entries()] : flashHeld.current.has(code) ? [[code, flashHeld.current.get(code)]] : [];
      for (const [k, held] of entries) {
        clearInterval(held.ping);
        flashHeld.current.delete(k);
        if (bridge.state.connected && !bridge.blockReason("scene_flash_stop")) {
          bridge
            .action({
              a: "scene_flash_stop",
              flash_token: held.token,
              id: held.scene.id,
              mode: held.mode,
              scene_identity: held.scene.identity,
              config_revision: bridge.state.config?.revision,
            })
            .catch(() => {});
        }
      }
    };
    const clear = () => {
      keys.current.clear();
      releaseFlash();
      armed.current = null;
      latest.current.onArm(false);
      clearTimeout(armTimer.current);
    };
    // Keep opening order for non-modal layers, even when their DOM order differs.
    let layers = [];
    const reordering = () => document.querySelector('[data-scenes-reordering="true"]');
    function syncLayers() {
      if (flashHeld.current.size && reordering()) releaseFlash();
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
    const act = (a) => bridge.action(a).catch((e) => bridge.report(e));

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
        const reason = bridge.blockReason("blackout");
        if (reason) {
          bridge.report(reason);
          return;
        }
        const phase = state.status?.blackout?.phase;
        const result = blackoutKey(phase, armed.current, performance.now());
        armed.current = result.armedAt;
        onArm(result.armedAt !== null);
        clearTimeout(armTimer.current);
        if (result.send) act({ a: "blackout", target: phase === "active" ? "restore" : "blackout", release: true });
        else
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
          if (!flashHeld.current.has(e.code)) {
            const reason = bridge.blockReason("scene_flash_start");
            if (reason) {
              bridge.report(reason);
              return;
            }
            const mode = scene.flash_mode || "temp";
            const token = bridge.nextFlashToken();
            const ping = setInterval(() => {
              if (bridge.state.connected && !bridge.blockReason("scene_flash_ping")) {
                bridge.action({ a: "scene_flash_ping", id: scene.id, flash_token: token }).catch(() => {});
              }
            }, 1000);
            flashHeld.current.set(e.code, { scene, mode, ping, token });
            act({
              a: "scene_flash_start",
              flash_token: token,
              id: scene.id,
              mode,
              scene_identity: scene.identity,
              config_revision: state.config.revision,
            });
          }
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
            if (!flashHeld.current.has(e.code)) {
              const reason = bridge.blockReason("scene_flash_start");
              if (reason) {
                bridge.report(reason);
                return;
              }
              const mode = scene.flash_mode || "temp";
              const token = bridge.nextFlashToken();
              const ping = setInterval(() => {
                if (bridge.state.connected && !bridge.blockReason("scene_flash_ping")) {
                  bridge.action({ a: "scene_flash_ping", id: scene.id, flash_token: token }).catch(() => {});
                }
              }, 1000);
              flashHeld.current.set(e.code, { scene, mode, ping, token });
              act({
                a: "scene_flash_start",
                flash_token: token,
                id: scene.id,
                mode,
                scene_identity: scene.identity,
                config_revision: state.config.revision,
              });
            }
          } else {
            act({ a: sceneLaunchAction(scene, sceneRunning(state, scene.id)), id: scene.id, scene_identity: scene.identity, config_revision: state.config.revision });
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
      if (flashHeld.current.has(e.code)) {
        releaseFlash(e.code);
      }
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
      releaseFlash();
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
