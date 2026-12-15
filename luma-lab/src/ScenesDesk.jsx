import { CueFadeBadge } from "./CueFadeControl.jsx";
import React, { useEffect, useId, useRef, useState } from "react";
import { Button } from "@astryxdesign/core/Button";
import { Badge } from "@astryxdesign/core/Badge";
import { Card } from "@astryxdesign/core/Card";
import { useLanguage } from "./Language.jsx";
import { errorMessage } from "./errors.mjs";
import { Icon } from "./Icons.jsx";
import { LiveSceneBar, FlashBlockStatus, SceneCardSettings, SceneKindSwitcher } from "./Scenes.jsx";
import { useFlashHold } from "./ChaserBuilderModal.jsx";
import { bridge, isArtNetDriver, supportsLocalFlash, deskBankCount, sliceDeskBank, reorderSceneIds } from "./client.mjs";
import { isLocalScene, sceneRunning } from "./model.mjs";
import { effectTypeLabel } from "./ArtNetEffectStudio.jsx";

function isCardControlTarget(target) {
  return Boolean(
    target?.closest?.('button, a, input, select, textarea, [role="menu"], [role="dialog"]'),
  );
}

function DeskFader({ scene, label, kind, isOn, value, blocked, goBlock, offBlock, configRevision, toggleRef, localFader = false, t }) {
  const isFlash = kind === "flash";
  const displayValue = isFlash ? value : isOn ? (value > 0 ? value : 100) : 0;

  const [draft, setDraft] = useState(null);
  const dragging = useRef(false);
  const dragRect = useRef(null);
  const activePointerId = useRef(null);
  const settleTimer = useRef(null);
  const activeInGesture = useRef(isOn);
  const latestSeq = useRef(0);
  const lastSentAt = useRef(0);
  const lastSentVal = useRef(displayValue);
  const currentVal = useRef(displayValue);

  useEffect(() => () => clearTimeout(settleTimer.current), []);

  useEffect(() => {
    if (blocked) {
      dragging.current = false;
      dragRect.current = null;
      activePointerId.current = null;
      clearTimeout(settleTimer.current);
      settleTimer.current = null;
    }
    if (!dragging.current && !settleTimer.current) {
      setDraft(null);
      activeInGesture.current = isOn;
      currentVal.current = displayValue;
      lastSentVal.current = displayValue;
    }
  }, [blocked, displayValue, isOn]);

  useEffect(() => {
    const invalidate = () => {
      if (dragging.current) dragRect.current = null;
    };
    window.addEventListener("resize", invalidate);
    window.addEventListener("scroll", invalidate, true);
    return () => {
      window.removeEventListener("resize", invalidate);
      window.removeEventListener("scroll", invalidate, true);
    };
  }, []);

  function holdDraftUntilSettled(ms = 1200) {
    clearTimeout(settleTimer.current);
    settleTimer.current = setTimeout(() => {
      settleTimer.current = null;
      if (!dragging.current) setDraft(null);
    }, ms);
  }

  function scenePayload(a) {
    return {
      a,
      id: scene.id,
      scene_identity: scene.identity,
      config_revision: configRevision,
    };
  }

  function reportIfReal(error, seq) {
    if (seq !== latestSeq.current) return;
    bridge.report(error);
  }

  function commitValue(v, { force = false } = {}) {
    if (blocked) return;
    const seq = ++latestSeq.current;
    const now = Date.now();
    const shouldThrottle = !force && now - lastSentAt.current < 70;

    if (!isFlash) {
      // Auto-Stop when lowered to 0%
      if (v === 0) {
        if (activeInGesture.current || isOn) {
          activeInGesture.current = false;
          lastSentAt.current = now;
          lastSentVal.current = 0;
          if (localFader) {
            bridge.action({ a: "scene_fader", id: scene.id, v: 0 }).catch((e) => reportIfReal(e, seq));
          } else if (!offBlock) {
            bridge.action(scenePayload("scene_off")).catch((e) => reportIfReal(e, seq));
          }
        }
        return;
      }

      // Auto-Start when raised above 0%
      if (!activeInGesture.current && !isOn) {
        activeInGesture.current = true;
        lastSentAt.current = now;
        lastSentVal.current = v;
        bridge
          .action({ a: "scene_fader", id: scene.id, v })
          .catch((e) => reportIfReal(e, seq));
        if (!localFader && !goBlock) {
          bridge.action(scenePayload("scene_go")).catch((e) => reportIfReal(e, seq));
        }
        return;
      }
    }

    if (shouldThrottle || (!force && v === lastSentVal.current)) return;
    lastSentAt.current = now;
    lastSentVal.current = v;
    bridge
      .action({ a: "scene_fader", id: scene.id, v })
      .catch((e) => reportIfReal(e, seq));
  }

  function updateFromPointer(e, final = false) {
    const rect = dragRect.current || (dragRect.current = e.currentTarget.getBoundingClientRect());
    const raw = rect.height > 0 ? ((rect.bottom - e.clientY) / rect.height) * 100 : 0;
    const v = Math.max(0, Math.min(100, Math.round(raw)));
    currentVal.current = v;
    setDraft(v);
    commitValue(v, { force: final });
  }

  function onKeyDown(e) {
    if (blocked) return;
    let v = draft ?? displayValue;
    const deltas = { ArrowUp: 1, ArrowRight: 1, ArrowDown: -1, ArrowLeft: -1, PageUp: 10, PageDown: -10 };
    if (e.key === "Home") v = 0;
    else if (e.key === "End") v = 100;
    else if (deltas[e.key] != null) v += deltas[e.key];
    else return;
    e.preventDefault();
    v = Math.max(0, Math.min(100, v));
    currentVal.current = v;
    setDraft(v);
    commitValue(v, { force: true });
    holdDraftUntilSettled();
  }

  function toggleFull() {
    if (blocked || isFlash || dragging.current) return;
    const next = (draft ?? displayValue) > 0 ? 0 : 100;
    currentVal.current = next;
    setDraft(next);
    commitValue(next, { force: true });
    holdDraftUntilSettled();
  }

  if (toggleRef) toggleRef.current = toggleFull;

  const v = draft ?? displayValue;
  return (
    <div className="desk-fader-wrap">
      <span className="desk-fader-value">{v}%</span>
      <div className="desk-scale" aria-hidden="true">
        <span>100</span>
        <span>75</span>
        <span>50</span>
        <span>25</span>
        <span>0</span>
      </div>
      <div
        className={`desk-fader ${blocked ? "is-disabled" : ""}`}
        data-desk-fader={scene.id}
        role="slider"
        tabIndex={blocked ? -1 : 0}
        aria-disabled={!!blocked}
        aria-orientation="vertical"
        aria-valuemin={0}
        aria-valuemax={100}
        aria-valuenow={v}
        aria-label={`${t("scenes.faderLabel")}: ${label}`}
        title={blocked === true ? undefined : errorMessage(blocked, t) || undefined}
        onKeyDown={onKeyDown}
        onWheel={(e) => { if (blocked) return; e.preventDefault(); const next = Math.max(0, Math.min(100, currentVal.current + (e.deltaY < 0 ? 1 : -1) * (e.shiftKey ? 1 : 5))); currentVal.current = next; setDraft(next); commitValue(next, { force: true }); holdDraftUntilSettled(); }}
        onPointerDown={(e) => {
          if (blocked || activePointerId.current !== null || (e.button !== 0 && e.pointerType === "mouse")) return;
          e.preventDefault();
          clearTimeout(settleTimer.current);
          settleTimer.current = null;
          dragging.current = true;
          dragRect.current = e.currentTarget.getBoundingClientRect();
          activePointerId.current = e.pointerId;
          activeInGesture.current = isOn;
          e.currentTarget.setPointerCapture?.(e.pointerId);
          updateFromPointer(e);
        }}
        onPointerMove={(e) => {
          if (dragging.current && activePointerId.current === e.pointerId) updateFromPointer(e);
        }}
        onPointerUp={(e) => {
          if (dragging.current && activePointerId.current === e.pointerId) {
            activePointerId.current = null;
            updateFromPointer(e, true);
            dragging.current = false;
            dragRect.current = null;
            holdDraftUntilSettled();
          }
        }}
        onPointerCancel={(e) => {
          if (dragging.current && activePointerId.current === e.pointerId) {
            activePointerId.current = null;
            commitValue(currentVal.current, { force: true });
            dragging.current = false;
            dragRect.current = null;
            holdDraftUntilSettled();
          }
        }}
      >
        <div className="desk-fader-track"><div className="desk-fader-fill" style={{ height: `${v}%` }} />
        <div className="desk-fader-handle" style={{ bottom: `${v}%` }} /></div>
      </div>
    </div>
  );
}

function DeskChannel({
  status,
  scene,
  num,
  label,
  kind,
  flashMode,
  on,
  flashing,
  faderValue,
  faderBlock,
  goBlock,
  offBlock,
  flashBlock,
  flashReasonId,
  configRevision,
  startFlash,
  stopFlash,
  onEditEffect,
  showFadeBadge = true,
  t, reordering, move, canLeft, canRight, onDragStart, onDrop,
}) {
  const toggleRef = useRef(null);
  const local = isLocalScene(scene);
  const showFader = !local || isArtNetDriver(status) || status?.capabilities?.local_faders;
  const showFlash = !local || supportsLocalFlash(status);
  const localBlocked = on ? offBlock : goBlock;
  const canToggleCard = !reordering && kind !== "flash" && !(local ? localBlocked : faderBlock);
  const meta = local ? (scene.effect ? effectTypeLabel(scene.effect.type, t) : t("scenes.localBadge")) : scene.exec;

  function toggle() {
    if (!canToggleCard) return;
    if (!local) return toggleRef.current?.();
    bridge.action({ a: on ? "scene_off" : "scene_go", id: scene.id,
      scene_identity: scene.identity, config_revision: configRevision }).catch((e) => bridge.report(e));
  }

  return (
    <div
      className={`desk-channel desk-${kind} ${on ? "is-active" : ""} ${flashing ? "is-flashing" : ""}`}
      style={scene.color ? { "--desk-accent": scene.color } : undefined}
      draggable={reordering}
      onDragStart={onDragStart}
      onDragOver={(e) => { if (reordering) e.preventDefault(); }}
      onDrop={onDrop}
      data-desk-channel={scene.id}
      data-scene-kind={kind}
      data-has-color={scene.color ? "true" : undefined}
    >
      <div className="desk-channel-card" data-toggleable={canToggleCard}
        onClick={(event) => {
          if (event.currentTarget.contains(event.target) && !isCardControlTarget(event.target)) toggle();
        }}
      >
        <div className="desk-channel-top">
          <span className="desk-ch-num">{num}</span>
          <SceneKindSwitcher scene={scene} />
          <SceneCardSettings scene={scene} disabled={reordering} isArtNet={isArtNetDriver(status)} />
          {reordering && <div className="desk-reorder-arrows">
            <button type="button" aria-label={t("scenes.moveLeft")} disabled={!canLeft} onClick={() => move(-1)}>←</button>
            <button type="button" aria-label={t("scenes.moveRight")} disabled={!canRight} onClick={() => move(1)}>→</button>
          </div>}
        </div>

        {canToggleCard ? (
          <button type="button" className="desk-ch-title" title={label} aria-pressed={on} onClick={toggle}>
            <strong>{label}</strong>
          </button>
        ) : <strong className="desk-ch-title" title={label}>{label}</strong>}
        <small className="desk-ch-meta">
          <span title={meta}>{meta}</span>
          {(flashing || on || kind === "flash") && (
            <span className="desk-live-tag">{flashing || kind === "flash" ? t("scenes.flashActionUpper") : "ON AIR"}</span>
          )}
        </small>

        {showFadeBadge && <CueFadeBadge scene={scene} />}
        {scene.effect && onEditEffect && (
          <Button size="sm" variant="secondary" className="desk-edit-effect"
            label={t("artnet.editEffect")} isDisabled={reordering} onClick={() => onEditEffect(scene)} />
        )}
      </div>
      {(showFader || showFlash) && <div className="desk-channel-fader">
        {showFader && <DeskFader
          scene={scene}
          label={label}
          kind={kind}
          isOn={on}
          value={faderValue}
          blocked={reordering || faderBlock}
          goBlock={goBlock}
          offBlock={offBlock}
          configRevision={configRevision}
          toggleRef={toggleRef}
          localFader={local && isArtNetDriver(status)}
          t={t}
        />}

        {showFlash && <div className="desk-buttons">
          <button
            type="button"
            className={`desk-flash-button is-primary ${flashing ? "active" : ""}`}
            disabled={reordering || !!flashBlock}
            aria-describedby={flashReasonId}
            title={errorMessage(flashBlock, t) || t("activeCues.flash")}
            onPointerDown={(e) => {
              if (reordering || flashBlock) return;
              if (e.button !== 0 && e.pointerType === "mouse") return;
              e.preventDefault();
              e.currentTarget.setPointerCapture?.(e.pointerId);
              startFlash(scene, flashMode, e.pointerId);
            }}
            onPointerUp={(e) => stopFlash(scene.id, e.pointerId)}
            onPointerCancel={(e) => stopFlash(scene.id, e.pointerId)}
            onLostPointerCapture={(e) => stopFlash(scene.id, e.pointerId)}
          >
            {kind === "flash" ? t("scenes.flashActionUpper") : <><Icon name="zap" size={12} /> <span>{t("scenes.flashActionUpper")}</span></>}
          </button>
        </div>}
      </div>}
    </div>
  );
}

export default function ScenesDesk({ state, filter, onEditEffect = null, showActiveBar = true, showFadeBadge = true }) {
  const { t } = useLanguage();
  const [bank, setBank] = useState(0);
  const [reordering, setReordering] = useState(false);
  const dragged = useRef(null);
  const { startFlash, stopFlash, stopAll, isFlashing } = useFlashHold(state);

  const all = state.config?.scenes || [];
  const scenes = all.filter((s) => filter === "all" || (s.kind || "scene") === filter);
  const visibleIds = scenes.map((s) => s.id);
  const reorderBlock = bridge.blockReason("scene_reorder");
  function moveScene(id, delta) { const ids = reorderSceneIds(all, visibleIds, id, delta); if (ids && !reorderBlock) bridge.action({ a: "scene_reorder", ids }).catch((e) => bridge.report(e)); }
  const count = deskBankCount(scenes.length);
  const index = Math.min(bank, count - 1);

  useEffect(() => {
    if (reordering) stopAll();
  }, [reordering, stopAll]);
  useEffect(() => setBank(0), [filter]);
  useEffect(() => setBank((b) => Math.min(b, count - 1)), [count]);

  const bankScenes = sliceDeskBank(scenes, index);
  const active = all.filter((s) => sceneRunning(state, s.id) === true);
  const offBlock = bridge.blockReason("scene_off");
  const goBlock = bridge.blockReason("scene_go");
  const faderBlock = bridge.blockReason("scene_fader");
  const flashBlock = bridge.blockReason("scene_flash_start");

  const statusId = useId();
  const flashReasonId = !reordering && flashBlock && bankScenes.some((s) => s && (!isLocalScene(s) || supportsLocalFlash(state.status))) ? statusId : undefined;

  function stopOne(scene) {
    bridge
      .action({
        a: "scene_off",
        id: scene.id,
        scene_identity: scene.identity,
        config_revision: state.config?.revision,
      })
      .catch((e) => bridge.report(e));
  }

  return (
    <div className="scenes-desk" data-scenes-desk="" data-scenes-reordering={reordering}>
      {showActiveBar && <LiveSceneBar state={state} persistent />}
      <div className="desk-banks">
        <div className="desk-banks-group">
          <Button size="sm" variant="secondary" className="desk-reorder-toggle" label={t(reordering ? "common.done" : "scenes.reorder")} isDisabled={!reordering && (!!reorderBlock || all.length < 2)} onClick={() => setReordering(!reordering)} />
          {count > 1 ? (
            <>
              <Button size="sm" variant="secondary" label="‹" isDisabled={index === 0} onClick={() => setBank(index - 1)} />
              {Array.from({ length: count }, (_, i) => (
                <Button
                  key={i}
                  size="sm"
                  variant={i === index ? "primary" : "secondary"}
                  label={`${t("scenes.bank")} ${i + 1} (${i * 8 + 1}–${i * 8 + 8})`}
                  onClick={() => setBank(i)}
                />
              ))}
              <Button size="sm" variant="secondary" label="›" isDisabled={index === count - 1} onClick={() => setBank(index + 1)} />
            </>
          ) : (
            <Badge variant="neutral" label={`${t("scenes.bank")} 1 · 1–8`} />
          )}
        </div>
        <div className="desk-stop-slot">
          <Badge variant={active.length > 0 ? "info" : "neutral"} label={String(active.length)} />
          <Button
            size="sm"
            variant={active.length > 0 ? "destructive" : "secondary"}
            label={t("scenes.stopAll")}
            isDisabled={!active.length || !!offBlock}
            title={errorMessage(offBlock, t) || undefined}
            onClick={() => active.forEach((s) => stopOne(s))}
          />
        </div>
      </div>

      {flashReasonId && <FlashBlockStatus id={flashReasonId} reason={flashBlock} />}
      <div className="desk-grid">
        {bankScenes.map((scene, i) => {
          const num = String(index * 8 + i + 1).padStart(2, "0");
          if (!scene) {
            return (
              <Card key={`empty-${num}`} className="desk-channel desk-empty">
                <div className="desk-channel-top">
                  <span className="desk-ch-num">{num}</span>
                </div>
                <span className="desk-empty-label">{t("scenes.emptyChannel")}</span>
              </Card>
            );
          }

          const kind = scene.kind || "scene";
          const flashMode = scene.flash_mode || "temp";
          const on = sceneRunning(state, scene.id) === true;
          const flashing = isFlashing(scene.id);
          const label = scene.label || t("scenes.unnamed", { index: all.indexOf(scene) + 1 });

          return (
            <DeskChannel
              status={state.status}
              key={scene.id}
              scene={scene}
              num={num}
              label={label}
              kind={kind}
              flashMode={flashMode}
              on={on}
              flashing={flashing}
              faderValue={state.faders?.[scene.id] ?? 100}
              faderBlock={faderBlock}
              goBlock={goBlock}
              offBlock={offBlock}
              flashBlock={flashBlock}
              flashReasonId={flashReasonId}
              configRevision={state.config?.revision}
              startFlash={startFlash}
              stopFlash={stopFlash}
              onEditEffect={onEditEffect}
              showFadeBadge={showFadeBadge}
              t={t}
              reordering={reordering}
              canLeft={!reorderBlock && visibleIds.indexOf(scene.id) > 0}
              canRight={!reorderBlock && visibleIds.indexOf(scene.id) < visibleIds.length - 1}
              move={(delta) => moveScene(scene.id, delta)}
              onDragStart={(e) => { dragged.current = scene.id; e.dataTransfer.effectAllowed = "move"; }}
              onDrop={(e) => { e.preventDefault(); const from = visibleIds.indexOf(dragged.current); const to = visibleIds.indexOf(scene.id); if (from >= 0 && to >= 0) moveScene(dragged.current, to - from); dragged.current = null; }}
            />
          );
        })}
      </div>
    </div>
  );
}
