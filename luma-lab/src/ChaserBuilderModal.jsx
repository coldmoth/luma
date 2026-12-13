import { isLocalScene } from "./model.mjs";
import React, { useCallback, useEffect, useId, useRef, useState } from "react";
import { Badge } from "@astryxdesign/core/Badge";
import { Button } from "@astryxdesign/core/Button";
import { Card } from "@astryxdesign/core/Card";
import { InternationalizationProvider } from "@astryxdesign/core/i18n";
import { NumberInput } from "@astryxdesign/core/NumberInput";
import { SegmentedControl, SegmentedControlItem } from "@astryxdesign/core/SegmentedControl";
import { Action, Modal, Range } from "./ui.jsx";
import { Icon } from "./Icons.jsx";
import { bridge } from "./client.mjs";
import { useLanguage } from "./Language.jsx";
import { errorMessage } from "./errors.mjs";

let chaserSlotSeq = 0;

export function useFlashHold(state) {
  const heldRef = useRef(new Map());
  const [localFlashing, setLocalFlashing] = useState([]);

  const syncLocal = useCallback(() => {
    setLocalFlashing([...heldRef.current.keys()]);
  }, []);

  const stopFlash = useCallback(
    (sceneId, pointerId = null) => {
      const entry = heldRef.current.get(sceneId);
      if (!entry || entry.pointerId !== pointerId) return;
      clearInterval(entry.pingTimer);
      heldRef.current.delete(sceneId);
      syncLocal();
      if (bridge.state.connected && !bridge.blockReason("scene_flash_stop")) {
        bridge
          .action({
            a: "scene_flash_stop",
            flash_token: entry.token,
            id: entry.scene.id,
            mode: entry.mode,
            scene_identity: entry.scene.identity,
            config_revision: bridge.state.config?.revision,
          })
          .catch((e) => bridge.report(e));
      }
    },
    [syncLocal],
  );

  const stopAll = useCallback(() => {
    for (const [id, entry] of heldRef.current) {
      stopFlash(id, entry.pointerId);
    }
  }, [stopFlash]);

  const startFlash = useCallback(
    (scene, modeOverride = null, pointerId = null) => {
      if (!scene || heldRef.current.has(scene.id)) return;
      const reason = bridge.blockReason("scene_flash_start");
      if (reason) {
        bridge.report(reason);
        return;
      }
      const mode = modeOverride || scene.flash_mode || "temp";
      const token = bridge.nextFlashToken();
      const pingTimer = setInterval(() => {
        if (!bridge.state.connected || bridge.blockReason("scene_flash_ping")) return;
        bridge.action({ a: "scene_flash_ping", id: scene.id, flash_token: token }).catch(() => {});
      }, 1000);
      heldRef.current.set(scene.id, { scene, mode, pingTimer, token, pointerId });
      syncLocal();
      bridge
        .action({
          a: "scene_flash_start",
          flash_token: token,
          id: scene.id,
          mode,
          scene_identity: scene.identity,
          config_revision: bridge.state.config?.revision,
        })
        .catch((e) => {
          clearInterval(pingTimer);
          if (heldRef.current.get(scene.id)?.token === token) heldRef.current.delete(scene.id);
          syncLocal();
          bridge.report(e);
        });
    },
    [syncLocal],
  );

  useEffect(() => {
    const onBlur = () => stopAll();
    const onVis = () => {
      if (document.hidden) stopAll();
    };
    const onUp = (e) => {
      for (const [id, entry] of heldRef.current) {
        if (entry.pointerId === e.pointerId) stopFlash(id, e.pointerId);
      }
    };
    window.addEventListener("blur", onBlur);
    document.addEventListener("visibilitychange", onVis);
    window.addEventListener("pointerup", onUp);
    window.addEventListener("pointercancel", onUp);
    return () => {
      window.removeEventListener("blur", onBlur);
      document.removeEventListener("visibilitychange", onVis);
      window.removeEventListener("pointerup", onUp);
      window.removeEventListener("pointercancel", onUp);
      stopAll();
    };
  }, [stopAll, stopFlash]);

  useEffect(() => {
    stopAll();
  }, [state.config?.show, stopAll]);

  const serverFlashing = Array.isArray(state.flashing) ? state.flashing : [];
  const isFlashing = useCallback(
    (sceneId) => localFlashing.includes(sceneId) || serverFlashing.includes(sceneId),
    [localFlashing, serverFlashing],
  );

  return { startFlash, stopFlash, stopAll, isFlashing };
}

export function ChaserBuilderModal({ state, onClose }) {
  const { t, language } = useLanguage();
  const nameId = useId();
  const scenes = state.config?.scenes || [];
  const hiddenLocal = scenes.some((sc) => sc.kind !== "chaser" && isLocalScene(sc));
  const sourceCandidates = scenes.filter((sc) => sc.kind !== "chaser" && !isLocalScene(sc));
  const storeExecs = state.status?.safety?.store || [];
  const mode = state.status?.safety?.mode;
  const storePages = [
    ...new Set(
      storeExecs
        .map((ex) => Number(String(ex).split(".")[0]))
        .filter((n) => Number.isInteger(n) && n >= 1 && n <= 999),
    ),
  ].sort((a, b) => a - b);
  const defaultPage = storePages[0] || Number(state.config?.pages?.[0]?.n) || 1;

  const [name, setName] = useState("");
  const [page, setPage] = useState(defaultPage);
  const [speedMaster, setSpeedMaster] = useState(() => state.speedMaster || "3.2");
  const [steps, setSteps] = useState(() =>
    sourceCandidates.slice(0, 2).map((sc) => sc.id),
  );
  const [direction, setDirection] = useState("forward");
  const [stepFade, setStepFade] = useState(20);
  const [requestId, setRequestId] = useState(null);
  const [localError, setLocalError] = useState("");
  const [saving, setSaving] = useState(false);
  const activeRequest = useRef(null);
  const consumed = useRef(false);

  const slot = requestId && state.sceneSlot?.request === requestId ? state.sceneSlot : null;
  const findBlock = bridge.blockReason("scene_slot_find");
  const createBlock = bridge.blockReason("chaser_create");
  const trimmedName = name.trim();
  const hasQuotes = trimmedName.includes('"');
  const pageInt = Number(page);
  const validPage = Number.isInteger(pageInt) && pageInt >= 1 && pageInt <= 999;

  function cancelOffer(req = activeRequest.current) {
    if (!req || consumed.current) return;
    activeRequest.current = null;
    if (bridge.state.connected && !bridge.blockReason("scene_slot_cancel")) {
      bridge.action({ a: "scene_slot_cancel", request: req }).catch(() => {});
    }
  }

  useEffect(() => () => cancelOffer(), []);

  async function findSlot() {
    setLocalError("");
    if (!validPage) {
      setLocalError(t("scenes.recordInvalidPage"));
      return;
    }
    if (findBlock) {
      setLocalError(errorMessage(findBlock, t));
      return;
    }
    cancelOffer();
    const nextReq = `luma-chaser-slot-${Date.now()}-${++chaserSlotSeq}`;
    consumed.current = false;
    activeRequest.current = nextReq;
    setRequestId(nextReq);
    try {
      await bridge.action({ a: "scene_slot_find", request: nextReq, page: pageInt });
    } catch (e) {
      if (activeRequest.current !== nextReq) return;
      activeRequest.current = null;
      setLocalError(errorMessage(e, t) || e.message || String(e));
    }
  }

  const autoPage = useRef(null);
  useEffect(() => {
    if (!validPage) { autoPage.current = null; cancelOffer(); return; }
    if (!findBlock && autoPage.current !== pageInt) { autoPage.current = pageInt; findSlot(); }
  }, [pageInt, validPage, !!findBlock]);
  useEffect(() => () => cancelOffer(), [pageInt]);

  function addStep(sceneId) {
    if (steps.length >= 24) return;
    setSteps((prev) => [...prev, sceneId]);
  }

  function removeStep(idx) {
    setSteps((prev) => prev.filter((_, i) => i !== idx));
  }

  function moveStep(idx, delta) {
    setSteps((prev) => {
      const target = idx + delta;
      if (target < 0 || target >= prev.length) return prev;
      const next = [...prev];
      [next[idx], next[target]] = [next[target], next[idx]];
      return next;
    });
  }

  async function handleSubmit(event) {
    event.preventDefault();
    setLocalError("");
    if (!trimmedName || hasQuotes) {
      setLocalError(t(hasQuotes ? "scenes.recordNoQuotes" : "scenes.recordNameRequired"));
      return;
    }
    if (steps.length < 2 || steps.some((id) => !sourceCandidates.some((sc) => sc.id === id))) {
      setLocalError(t("scenes.chaserNeedTwo"));
      return;
    }
    if (slot?.state !== "ready" || !slot.exec || !slot.token) {
      setLocalError(t("scenes.recordFindFirst"));
      return;
    }
    setSaving(true);
    const offerPage = Number(String(slot.exec).split(".")[0]) || pageInt;
    try {
      await bridge.action({
        a: "chaser_create",
        label: trimmedName,
        page: offerPage,
        exec: slot.exec,
        confirm: slot.exec,
        token: slot.token,
        source_scene_ids: steps,
        direction,
        step_fade: stepFade,
        speed_master: speedMaster,
        ...(state.status?.safety?.allow_show_save === true && localStorage.getItem("luma.autoSaveShow") !== "false" ? { save_show: true } : {}),
      });
      consumed.current = true;
      activeRequest.current = null;
      onClose();
    } catch (e) {
      consumed.current = true;
      if (activeRequest.current !== nextReq) return;
      activeRequest.current = null;
      setRequestId(null);
      setLocalError(e.err || errorMessage(e, t) || e.message || String(e));
    } finally {
      setSaving(false);
    }
  }

  const searching = slot?.state === "searching";
  const readyOffer = slot?.state === "ready" && slot.exec && slot.token;
  const canCreate =
    !saving &&
    !createBlock &&
    Boolean(trimmedName) &&
    !hasQuotes &&
    steps.length >= 2 &&
    Boolean(readyOffer);

  return (
    <Modal
      title={t("scenes.chaserTitle")}
      onClose={() => {
        cancelOffer();
        onClose();
      }}
    >
      <InternationalizationProvider locale={language === "ru" ? "ru-RU" : "en-US"}>
        <form className="record-scene-form chaser-builder-form" onSubmit={handleSubmit}>
          <p className="muted">{t("scenes.chaserIntro")}</p>
          {(findBlock || createBlock) && (
            <div className="record-scene-alert" role="alert">
              {errorMessage(findBlock || createBlock, t)}
            </div>
          )}

          <div className="record-scene-grid">
            <label htmlFor={nameId}>
              <span>{t("scenes.chaserName")}</span>
              <input
                id={nameId}
                type="text"
                maxLength={30}
                autoComplete="off"
                disabled={saving}
                placeholder={t("scenes.chaserNamePlaceholder")}
                value={name}
                onChange={(e) => setName(e.target.value)}
              />
              {hasQuotes && <small className="field-err">{t("scenes.recordNoQuotes")}</small>}
            </label>
            <div className="chaser-page-field">
              <NumberInput
                label={t("scenes.recordPage")}
                value={page}
                min={1}
                max={999}
                step={1}
                isDisabled={saving || searching}
                onChange={(val) => {
                  if (typeof val === "number" && Number.isFinite(val)) {
                    setPage(val);
                    if (activeRequest.current) {
                      cancelOffer();
                      setRequestId(null);
                    }
                  }
                }}
              />
              {mode === "store" && storePages.length > 0 && (
                <small className="muted">
                  {t("scenes.recordAllowedPages", { pages: storePages.join(", ") })}
                </small>
              )}
            </div>
          </div>

          <div className="chaser-steps-picker">
            <span className="chaser-section-label">{t("scenes.chaserPickSteps")}</span>
            {hiddenLocal && <p className="muted">{t("chaser.localHidden")}</p>}
              {sourceCandidates.length === 0 ? (
              <p className="muted">{t("scenes.chaserNoSources")}</p>
            ) : (
              <div className="chaser-source-chips">
                {sourceCandidates.map((sc, idx) => (
                  <button
                    key={sc.id}
                    type="button"
                    className="chaser-source-chip"
                    disabled={saving || steps.length >= 24}
                    onClick={() => addStep(sc.id)}
                  >
                    <Icon name="plus" size={12} />
                    <span>{sc.label || t("scenes.unnamed", { index: idx + 1 })}</span>
                    <small>{sc.exec}</small>
                  </button>
                ))}
              </div>
            )}
          </div>

          <div className="chaser-selected-steps">
            <div className="chaser-steps-head">
              <span className="chaser-section-label">
                {t("scenes.chaserSelectedSteps", { count: steps.length })}
              </span>
              <small className="muted">{t("scenes.chaserStepsHint")}</small>
            </div>
            <div className="chaser-steps-list">
              {steps.map((sceneId, idx) => {
                const sc = scenes.find((item) => item.id === sceneId);
                return (
                  <Card key={`${sceneId}-${idx}`} className="chaser-step-row">
                    <Badge variant="neutral" label={String(idx + 1)} />
                    <span className="chaser-step-name">
                      <b>{sc?.label || sceneId}</b>
                      {sc?.exec && <small>{sc.exec}</small>}
                    </span>
                    <div className="chaser-step-actions">
                      <button
                        type="button"
                        className="chaser-step-btn"
                        disabled={saving || idx === 0}
                        title={t("scenes.moveUp")}
                        aria-label={t("scenes.moveUp")}
                        onClick={() => moveStep(idx, -1)}
                      >
                        <Icon name="chevronUp" size={12} />
                      </button>
                      <button
                        type="button"
                        className="chaser-step-btn"
                        disabled={saving || idx === steps.length - 1}
                        title={t("scenes.moveDown")}
                        aria-label={t("scenes.moveDown")}
                        onClick={() => moveStep(idx, 1)}
                      >
                        <Icon name="chevronDown" size={12} />
                      </button>
                      <button
                        type="button"
                        className="chaser-step-btn danger"
                        disabled={saving}
                        title={t("scenes.removeStep")}
                        aria-label={t("scenes.removeStep")}
                        onClick={() => removeStep(idx)}
                      >
                        <Icon name="close" size={12} />
                      </button>
                    </div>
                  </Card>
                );
              })}
            </div>
          </div>

          <div className="chaser-options-grid">
            <div>
              <span className="chaser-section-label">{t("scenes.chaserDirection")}</span>
              <SegmentedControl value={speedMaster} onChange={setSpeedMaster} label={t("scenes.speedMaster")} size="sm">{["3.1", "3.2", "3.3", "3.4"].map((id) => <SegmentedControlItem key={id} value={id} label={id} />)}</SegmentedControl>
          <SegmentedControl
                value={direction}
                onChange={setDirection}
                label={t("scenes.chaserDirection")}
                layout="fill"
                size="sm"
              >
                <SegmentedControlItem value="forward" label={t("scenes.dirForward")} />
                <SegmentedControlItem value="backward" label={t("scenes.dirBackward")} />
                <SegmentedControlItem value="bounce" label={t("scenes.dirBounce")} />
                <SegmentedControlItem value="random" label={t("scenes.dirRandom")} />
              </SegmentedControl>
            </div>
            <Range
              label={t("scenes.chaserStepFade")}
              value={stepFade}
              min={0}
              max={100}
              step={5}
              suffix="%"
              disabled={saving}
              onCommit={setStepFade}
            />
          </div>

          <div className="record-slot-box" role="status" aria-live="polite">
            <div className="record-slot-row">
              <div>
                <span className="record-slot-label">{t("scenes.recordTargetSlot")}</span>
                {readyOffer ? (
                  <strong className="record-slot-exec">Executor {slot.exec}</strong>
                ) : searching ? (
                  <span className="record-slot-status">
                    {t("scenes.recordSearching", { checked: slot.checked || 0, total: slot.total || 0 })}
                  </span>
                ) : (
                  <span className="record-slot-status">{t("scenes.recordNoSlotYet")}</span>
                )}
              </div>
              <Action
                type="button"
                disabled={saving || searching || !!findBlock || !validPage}
                onClick={findSlot}
              >
                <Icon name="search" size={14} />
                {readyOffer ? t("scenes.recordSearchAgain") : t("scenes.recordFindSlot")}
              </Action>
            </div>
            {readyOffer && <small className="record-slot-safe">{t("scenes.recordNoOverwriteHint")}</small>}
            {slot?.state === "error" && (
              <p className="record-scene-err" role="alert">
                {slot.err || t("error.action_failed")}
              </p>
            )}
          </div>

          {localError && (
            <div className="record-scene-err" role="alert">
              {localError}
            </div>
          )}

          <div className="record-scene-actions">
            <Action
              type="button"
              onClick={() => {
                cancelOffer();
                onClose();
              }}
            >
              {t("common.cancel")}
            </Action>
            <Button
              type="submit"
              variant="primary"
              size="sm"
              label={saving ? t("scenes.chaserCreating") : t("scenes.chaserConfirm")}
              icon={<Icon name="repeat" size={14} />}
              isDisabled={!canCreate}
            />
          </div>
        </form>
      </InternationalizationProvider>
    </Modal>
  );
}
