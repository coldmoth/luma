import { useCallback, useEffect, useId, useRef, useState } from "react";
import { bridge } from "../client.mjs";
import { getSharedHoldManager } from "./registry.mjs";

export function useActionHold(state, { client = bridge } = {}) {
  const instancePrefix = `hold:${useId()}:`;
  const manager = getSharedHoldManager(client);
  const [localFlashing, setLocalFlashing] = useState(manager.heldSceneIds);
  const sourceKey = useCallback((pointerId, sceneId) => pointerId == null
    ? `${instancePrefix}default:${sceneId}` : `${instancePrefix}pointer:${pointerId}`, [instancePrefix]);
  const startFlash = useCallback((scene, modeOverride = null, pointerId = null) => {
    manager.press(scene, { sourceKey: sourceKey(pointerId, scene?.id), mode: modeOverride });
  }, [manager, sourceKey]);
  const stopFlash = useCallback((sceneId, pointerId = null) => {
    manager.releaseScene(sceneId, sourceKey(pointerId, sceneId));
  }, [manager, sourceKey]);
  const stopAll = useCallback(() => manager.releaseAll(instancePrefix), [manager, instancePrefix]);

  useEffect(() => {
    const unsubscribe = manager.subscribe(setLocalFlashing);
    setLocalFlashing(manager.heldSceneIds());
    const releaseAll = () => manager.releaseAll();
    const onPointerEnd = (event) => manager.release(sourceKey(event.pointerId));
    window.addEventListener("blur", releaseAll);
    document.addEventListener("visibilitychange", releaseAll);
    window.addEventListener("pointerup", onPointerEnd);
    window.addEventListener("pointercancel", onPointerEnd);
    return () => {
      window.removeEventListener("blur", releaseAll);
      document.removeEventListener("visibilitychange", releaseAll);
      window.removeEventListener("pointerup", onPointerEnd);
      window.removeEventListener("pointercancel", onPointerEnd);
      unsubscribe();
      stopAll();
    };
  }, [manager, sourceKey, stopAll]);

  const show = state.config?.show;
  const previousShow = useRef(show);
  useEffect(() => {
    if (previousShow.current !== show) {
      previousShow.current = show;
      manager.releaseAll();
    }
  }, [manager, show]);

  const serverFlashing = Array.isArray(state.flashing) ? state.flashing : [];
  const isFlashing = useCallback(
    (sceneId) => localFlashing.includes(sceneId) || serverFlashing.includes(sceneId),
    [localFlashing, serverFlashing],
  );

  return { startFlash, stopFlash, stopAll, isFlashing };
}
