import { CueFadeBadge } from "./CueFadeControl.jsx";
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

function Presets({ label, presets, value, format, block, onChange }) {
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
          isDisabled={!!block}
          title={errorMessage(block, t) || undefined}
          onClick={() => onChange(preset, true)}
        />
      ))}
    </div>
  );
}

function LiveRange({ label, value, min = 0, max = 100, step = 1, format = formatPercent, block, onChange, presets, endpoints }) {
  const { t } = useLanguage();
  const id = useId();
  const gesture = useRef(null);
  const [draft, setDraft] = useState(null);
  const current = draft ?? Math.min(max, Math.max(min, value));

  function finishGesture(commit) {
    const pending = gesture.current;
    gesture.current = null;
    setDraft(null);
    if (commit && !block && pending?.value != null) onChange(pending.value, true);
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
        aria-valuetext={format(current)}
        disabled={!!block}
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
      {presets && <Presets {...{ label, presets, format, block, onChange }} value={current} />}
    </div>
  );
}

function ActiveCueCard({ scene, state, isArtNet, send, stop, blocks, index }) {
  const { t } = useLanguage();
  const { id, effect } = scene;
  const name = scene.label || t("scenes.unnamed", { index });
  const flashing = (state.flashing || []).includes(id);
  const kind = flashing || scene.kind === "flash" ? "activeCues.flash"
    : effect?.type === "step_chaser" ? "scenes.kindChaser"
    : effect ? "activeCues.effect"
    : scene.kind === "chaser" ? "scenes.kindChaser" : "scenes.kindScene";
  const showFader = !isLocalScene(scene) || isArtNet || Boolean(state.status?.capabilities?.local_faders);
  const hasMultiplier = MULTIPLIER_TYPES.includes(effect?.type) || (effect?.type === "strobe" && effect.bpm_sync);
  const smoothnessField = effect?.type === "step_chaser" ? "step_fade" : "smoothness";
  const tune = (field) => (value, persist) => send({ a: "effect_tune", id, [field]: value, persist });

  return (
    <Card variant="default" padding={3} className="active-cue-card">
      <div className="active-cue-card-heading">
        <h2>{name}</h2>
        <Badge variant={flashing ? "warning" : "neutral"} label={t(kind)} />
        <CueFadeBadge scene={scene} />
        <Button className="active-cue-off" variant="secondary" label={t("activeCues.off")}
          aria-label={t("scenes.stopName", { name })} isDisabled={!!blocks.off}
          title={errorMessage(blocks.off, t) || undefined} onClick={() => stop(scene)} />
      </div>
      {showFader && (
        <LiveRange label={t("activeCues.level")} value={state.faders?.[id] ?? 100}
          block={blocks.fader} onChange={(v) => send({ a: "scene_fader", id, v })} />
      )}
      {isArtNet && hasMultiplier && (
        <LiveRange label={t("artnet.speedMult")} value={effect.speed_mult ?? 1}
          min={0.125} max={4} step={0.125} format={formatMultiplier} presets={SPEED_PRESETS}
          block={blocks.tune} onChange={tune("speed_mult")} />
      )}
      {isArtNet && effect?.type === "strobe" && !effect.bpm_sync && (
        <LiveRange label={t("artnet.strobeRate")} value={effect.rate_hz ?? 10} min={1} max={20}
          format={(value) => t("activeCues.hertz", { value })} block={blocks.tune} onChange={tune("rate_hz")} />
      )}
      {isArtNet && MULTIPLIER_TYPES.includes(effect?.type) && (
        <LiveRange label={t("activeCues.smoothness")}
          value={smoothnessField === "step_fade" ? effect.step_fade ?? 0 : effectSmoothness(effect)}
          presets={SMOOTHNESS_PRESETS} endpoints={[t("activeCues.sharp"), t("activeCues.smooth")]}
          block={blocks.tune} onChange={tune(smoothnessField)} />
      )}
    </Card>
  );
}

export default function ActiveCuesView({ state, bridge, onNavigate, isArtNet }) {
  const { t } = useLanguage();
  const activeScenes = activeCues(state);
  const blocks = {
    off: bridge.blockReason("scene_off"),
    fader: bridge.blockReason("scene_fader"),
    tune: isArtNet && bridge.blockReason("effect_tune"),
    phase: isArtNet && bridge.blockReason("effect_phase_reset"),
    speed: isArtNet && bridge.blockReason("speed_master_set"),
  };
  const send = (payload) => bridge.action(payload).catch((error) => bridge.report(error));
  const stop = (scene) => send({
    a: "scene_off",
    id: scene.id,
    scene_identity: scene.identity,
    config_revision: state.config?.revision,
  });

  return (
    <section className="active-cues-view">
      <header className="active-cues-heading">
        <div className="active-cues-title">
          <h1>{t("activeCues.title")}</h1>
          <Badge variant={activeScenes.length ? "teal" : "neutral"} label={String(activeScenes.length)} />
        </div>
        <div className="active-cues-actions">
          {isArtNet && (
            <>
              <Button variant="secondary" label={t("artnet.downbeat")} aria-label={t("artnet.syncPhase")}
                title={errorMessage(blocks.phase, t) || t("artnet.syncPhase")} isDisabled={!!blocks.phase}
                onClick={() => send({ a: "effect_phase_reset" })} />
              <div className="active-cues-speed">
                <span>{t("artnet.speedMaster")}</span>
                <Presets label={t("artnet.speedMaster")} presets={SPEED_PRESETS}
                  value={state.speedMasterFactor ?? 1} format={formatMultiplier} block={blocks.speed}
                  onChange={(v) => send({ a: "speed_master_set", v })} />
              </div>
            </>
          )}
          <Button variant="secondary" label={t("activeCues.offAll")}
            title={errorMessage(blocks.off, t) || undefined} isDisabled={!activeScenes.length || !!blocks.off}
            onClick={() => activeScenes.forEach(stop)} />
        </div>
      </header>
      {activeScenes.length === 0 ? (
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
          {activeScenes.map((scene, index) => (
            <ActiveCueCard key={scene.id} {...{ scene, state, isArtNet, send, stop, blocks }} index={index + 1} />
          ))}
        </div>
      )}
    </section>
  );
}
