import React, { useId, useRef, useState } from "react";
import { Badge } from "@astryxdesign/core/Badge";
import { Button } from "@astryxdesign/core/Button";
import { Card } from "@astryxdesign/core/Card";
import { EmptyState } from "@astryxdesign/core/EmptyState";
import { useLanguage } from "./Language.jsx";
import { errorMessage } from "./errors.mjs";
import { activeCues, effectSmoothness, isLocalScene } from "./model.mjs";

const SPEED_PRESETS = [0.5, 1, 2];
const SMOOTHNESS_PRESETS = [0, 50, 100];
const MULTIPLIER_TYPES = ["step_chaser", "color_wave", "rainbow", "dimmer_wave", "beat_pulse"];
const formatMultiplier = (value) => `${value}×`;
const formatPercent = (value) => `${Math.round(value)}%`;
const usesSpeedMultiplier = (effect) =>
  MULTIPLIER_TYPES.includes(effect?.type) || (effect?.type === "strobe" && effect.bpm_sync);

function Presets({ label, presets, value, format, block, disabled, onChange }) {
  const { t } = useLanguage();
  return (
    <div className="active-cue-presets" role="group" aria-label={label}>
      {presets.map((preset) => (
        <Button
          key={preset}
          size="sm"
          variant="secondary"
          label={format(preset)}
          aria-pressed={preset === value}
          isDisabled={disabled || !!block}
          title={errorMessage(block, t) || undefined}
          onClick={() => onChange(preset, true)}
        />
      ))}
    </div>
  );
}

function LiveRange({ label, value, min = 0, max = 100, step = 1, format = formatPercent, block, disabled, onChange, presets, endpoints }) {
  const { t } = useLanguage();
  const id = useId();
  const gesture = useRef(null);
  const [draft, setDraft] = useState(null);
  const current = draft ?? Math.min(max, Math.max(min, value));
  const pct = max > min ? Math.max(0, Math.min(100, ((current - min) / (max - min)) * 100)) : 0;

  function finishGesture(commit) {
    const pending = gesture.current;
    gesture.current = null;
    setDraft(null);
    if (commit && !disabled && !block && pending?.value != null) onChange(pending.value, true);
  }

  return (
    <div className="active-cue-control">
      <div className="active-cue-control-heading">
        <label htmlFor={id}>{label}</label>
        <output htmlFor={id}>{format(current)}</output>
      </div>
      <input
        id={id}
        type="range"
        min={min}
        max={max}
        step={step}
        value={current}
        style={{ "--progress": `${pct}%` }}
        aria-valuetext={format(current)}
        disabled={disabled || !!block}
        title={errorMessage(block, t) || undefined}
        onPointerDown={(event) => {
          if (!event.isPrimary || event.button !== 0) return;
          gesture.current = { pointerId: event.pointerId, value: null, lastSentAt: -Infinity };
          event.currentTarget.setPointerCapture(event.pointerId);
        }}
        onPointerUp={(event) => {
          if (gesture.current?.pointerId === event.pointerId) finishGesture(true);
        }}
        onLostPointerCapture={(event) => {
          if (gesture.current?.pointerId === event.pointerId) finishGesture(true);
        }}
        onPointerCancel={(event) => {
          if (gesture.current?.pointerId === event.pointerId) finishGesture(false);
        }}
        onChange={(event) => {
          const next = event.currentTarget.valueAsNumber;
          if (!gesture.current) {
            onChange(next, true);
            return;
          }
          setDraft(next);
          gesture.current.value = next;
          const now = performance.now();
          if (now - gesture.current.lastSentAt >= 60) {
            gesture.current.lastSentAt = now;
            onChange(next, false);
          }
        }}
      />
      {endpoints && <div className="active-cue-endpoints"><span>{endpoints[0]}</span><span>{endpoints[1]}</span></div>}
      {presets && <Presets {...{ label, presets, format, block, disabled, onChange }} value={current} />}
    </div>
  );
}

function ActiveCueCard({ scene, state, isArtNet, send, playback, blocks, index, stopped }) {
  const { t } = useLanguage();
  const [tuning, setTuning] = useState(false);
  const { id, effect } = scene;
  const name = scene.label || t("scenes.unnamed", { index });
  const flashing = (state.flashing || []).includes(id);
  const showFader = !isLocalScene(scene) || isArtNet || Boolean(state.status?.capabilities?.local_faders);
  const hasMultiplier = usesSpeedMultiplier(effect);
  const hasStrobeRate = effect?.type === "strobe" && !effect.bpm_sync;
  const hasSmoothness = MULTIPLIER_TYPES.includes(effect?.type);
  const canTune = isArtNet && (hasMultiplier || hasStrobeRate || hasSmoothness);
  const smoothnessField = effect?.type === "step_chaser" ? "step_fade" : "smoothness";
  const tune = (field) => (value, persist) => send({ a: "effect_tune", id, [field]: value, persist });

  const playbackAction = stopped ? "scene_go" : "scene_off";
  const playbackBlock = stopped ? blocks.go : blocks.off;
  const showPlaybackBtn = !(stopped && scene.kind === "flash");

  return (
    <Card variant="default" padding={3}
      className={stopped ? "active-cue-card is-stopped" : "active-cue-card"}
      data-cue-stopped={stopped ? "true" : undefined}
    >
      <div className="active-cue-card-heading">
        <h2>{name}</h2>
        {(flashing || stopped) && (
          <Badge variant={flashing ? "warning" : "neutral"} label={t(flashing ? "activeCues.flash" : "activeCues.stopped")} />
        )}
        {canTune && (
          <Button size="sm" variant="secondary" label={t("activeCues.tune")}
            aria-expanded={tuning} onClick={() => setTuning(!tuning)} />
        )}
        {showPlaybackBtn && (
          <Button className="active-cue-off" variant="secondary" label={t(stopped ? "activeCues.go" : "activeCues.off")}
            aria-label={stopped ? undefined : t("scenes.stopName", { name })} isDisabled={!!playbackBlock}
            title={errorMessage(playbackBlock, t) || undefined} onClick={() => playback(playbackAction, scene)} />
        )}
      </div>
      {showFader && (
        <LiveRange label={t("activeCues.level")} value={state.faders?.[id] ?? 100}
          disabled={stopped} block={blocks.fader} onChange={(v) => send({ a: "scene_fader", id, v })} />
      )}
      {canTune && tuning && (
        <>
          {hasMultiplier && (
            <LiveRange label={t("artnet.speedMult")} value={effect.speed_mult ?? 1}
              min={0.125} max={4} step={0.125} format={formatMultiplier} presets={SPEED_PRESETS}
              disabled={stopped} block={blocks.tune} onChange={tune("speed_mult")} />
          )}
          {hasStrobeRate && (
            <LiveRange label={t("artnet.strobeRate")} value={effect.rate_hz ?? 10} min={1} max={20}
              format={(value) => t("activeCues.hertz", { value })} disabled={stopped} block={blocks.tune} onChange={tune("rate_hz")} />
          )}
          {hasSmoothness && (
            <LiveRange label={t("activeCues.smoothness")}
              value={smoothnessField === "step_fade" ? effect.step_fade ?? 0 : effectSmoothness(effect)}
              presets={SMOOTHNESS_PRESETS} endpoints={[t("activeCues.sharp"), t("activeCues.smooth")]}
              disabled={stopped} block={blocks.tune} onChange={tune(smoothnessField)} />
          )}
        </>
      )}
    </Card>
  );
}

export default function ActiveCuesView({ state, bridge, onNavigate, isArtNet, embedded = false }) {
  const { t } = useLanguage();
  const activeScenes = activeCues(state);
  const showSpeedMaster = isArtNet && activeScenes.some(({ effect }) => usesSpeedMultiplier(effect));
  const activeIds = new Set(activeScenes.map(({ id }) => id));
  const scenesById = new Map((state.config?.scenes || []).map((scene) => [scene.id, scene]));
  const [retainedIds, setRetainedIds] = useState([]);
  const retained = new Set(retainedIds);
  const newIds = [...activeIds].filter((id) => !retained.has(id));
  const visibleIds = retainedIds.filter((id) => scenesById.has(id)).concat(newIds);
  if (newIds.length || visibleIds.length !== retainedIds.length) setRetainedIds(visibleIds);
  const hasStopped = visibleIds.some((id) => !activeIds.has(id));
  const blocks = {
    go: bridge.blockReason("scene_go"),
    off: bridge.blockReason("scene_off"),
    fader: bridge.blockReason("scene_fader"),
    tune: isArtNet && bridge.blockReason("effect_tune"),
    speed: isArtNet && bridge.blockReason("speed_master_set"),
  };
  const send = (payload) => bridge.action(payload).catch((error) => bridge.report(error));
  const playback = (a, scene) => send({
    a,
    id: scene.id,
    scene_identity: scene.identity,
    config_revision: state.config?.revision,
  });

  return (
    <section className={embedded ? "active-cues-view active-cues-view--embedded" : "active-cues-view"}>
      <header className="active-cues-heading">
        <div className="active-cues-title">
          {embedded ? <h2>{t("activeDrawer.sceneHeading")}</h2> : <h1>{t("activeCues.title")}</h1>}
          <Badge variant={activeScenes.length ? "teal" : "neutral"} label={String(activeScenes.length)} />
        </div>
        <div className="active-cues-actions">
          {showSpeedMaster && (
            <div className="active-cues-speed">
              <span>{t("artnet.speedMaster")}</span>
              <Presets label={t("artnet.speedMaster")} presets={SPEED_PRESETS}
                value={state.speedMasterFactor ?? 1} format={formatMultiplier} block={blocks.speed}
                onChange={(v) => send({ a: "speed_master_set", v })} />
            </div>
          )}
          {hasStopped && (
            <Button variant="secondary" label={t("activeCues.clearStopped")}
              onClick={() => setRetainedIds(visibleIds.filter((id) => activeIds.has(id)))} />
          )}
          <Button variant="secondary" label={t("activeCues.offAll")}
            title={errorMessage(blocks.off, t) || undefined} isDisabled={!activeScenes.length || !!blocks.off}
            onClick={() => activeScenes.forEach((scene) => playback("scene_off", scene))} />
        </div>
      </header>
      {visibleIds.length === 0 ? embedded ? (
        <p className="active-drawer-note">{t("activeDrawer.noScenes")}</p>
      ) : (
        <Card variant="default" padding={3}>
          <EmptyState title={t("activeCues.empty")} actions={
            <>
              <Button variant="secondary" label={t("activeCues.desk")} onClick={() => onNavigate("scenes")} />
              <Button variant="secondary" label={t("activeCues.map")} onClick={() => onNavigate("hall")} />
            </>
          } />
        </Card>
      ) : (
        <div className="active-cue-list">
          {visibleIds.map((id, index) => (
            <ActiveCueCard key={id} scene={scenesById.get(id)} stopped={!activeIds.has(id)}
              {...{ state, isArtNet, send, playback, blocks }} index={index + 1} />
          ))}
        </div>
      )}
    </section>
  );
}
