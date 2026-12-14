import React, { useEffect, useMemo, useState } from "react";
import { Badge } from "@astryxdesign/core/Badge";
import { Banner } from "@astryxdesign/core/Banner";
import { Button } from "@astryxdesign/core/Button";
import { Card } from "@astryxdesign/core/Card";
import { NumberInput } from "@astryxdesign/core/NumberInput";
import { SegmentedControl, SegmentedControlItem } from "@astryxdesign/core/SegmentedControl";
import { Switch } from "@astryxdesign/core/Switch";
import { TextInput } from "@astryxdesign/core/TextInput";
import { Range } from "./ui.jsx";
import { bridge } from "./client.mjs";
import { useLanguage } from "./Language.jsx";
import { errorMessage } from "./errors.mjs";
import { effectSmoothness, rgbToHex } from "./model.mjs";
import { DEFAULT_COLOR_SWATCHES, autoOrderFixtures, reverseOrder } from "./chaserPatterns.mjs";

const SMOOTHNESS_TYPES = ["color_wave", "rainbow", "dimmer_wave", "beat_pulse"];
const SMOOTHNESS_PRESETS = [0, 50, 100];
const SPEED_MULTS = [0.25, 0.5, 1, 2, 4];

const EFFECT_META = [
  { type: "rainbow", key: "artnet.effectRainbow", defaultKind: "chaser", defaultLabel: "Радуга" },
  { type: "color_wave", key: "artnet.effectColorWave", defaultKind: "chaser", defaultLabel: "Перелив цветов" },
  { type: "dimmer_wave", key: "artnet.effectDimmerWave", defaultKind: "layer", defaultLabel: "Волна яркости" },
  { type: "beat_pulse", key: "artnet.effectBeatPulse", defaultKind: "layer", defaultLabel: "Пульс под бит" },
  { type: "strobe", key: "artnet.effectStrobe", defaultKind: "flash", defaultLabel: "Строб" },
  { type: "blinder", key: "artnet.effectBlinder", defaultKind: "flash", defaultLabel: "Блайндер" },
];

export function effectTypeLabel(type, t) {
  if (type === "step_chaser") return t("artnet.effectStepChaser");
  const found = EFFECT_META.find((m) => m.type === type);
  return found ? t(found.key) : String(type || "");
}

export default function ArtNetEffectStudio({ state, editScene = null, onClose, onOverlayChange }) {
  const { t } = useLanguage();
  const config = state.config || {};
  const fixtures = useMemo(
    () => (config.fixtures || []).filter((f) => f && !f.missing && !f.service),
    [config.fixtures],
  );
  const trusses = config.trusses || [];
  const groups = config.groups || [];
  const editingEffect = editScene?.effect || null;
  const isEditingStepChaser = editingEffect?.type === "step_chaser";

  const initialIds = useMemo(() => {
    if (Array.isArray(editingEffect?.fixture_ids) && editingEffect.fixture_ids.length) {
      return editingEffect.fixture_ids;
    }
    const sel = fixtures.filter((f) => (state.selected || []).includes(f.id));
    if (sel.length) return autoOrderFixtures(sel, trusses, "auto");
    return autoOrderFixtures(fixtures, trusses, "auto");
  }, [editingEffect, fixtures, state.selected, trusses]);

  const [effectType, setEffectType] = useState(() => editingEffect?.type || "rainbow");
  const [label, setLabel] = useState(() => editScene?.label || "");
  const [kind, setKind] = useState(() => editScene?.kind || "chaser");
  const [fixtureIds, setFixtureIds] = useState(initialIds);
  const [direction, setDirection] = useState(() => editingEffect?.direction || "forward");
  const [speedMult, setSpeedMult] = useState(() => editingEffect?.speed_mult ?? (editingEffect?.type === "strobe" ? 4 : editingEffect?.type === "rainbow" || !editingEffect ? 0.25 : 1));
  const [spread, setSpread] = useState(() => editingEffect?.spread ?? 1.0);
  const [saturation, setSaturation] = useState(() => editingEffect?.saturation ?? 100);
  const [includeDim, setIncludeDim] = useState(() => editingEffect ? editingEffect.dim !== null && editingEffect.dim !== undefined : true);
  const [dimLevel, setDimLevel] = useState(() => editingEffect?.dim ?? 100);
  const [minDim, setMinDim] = useState(() => editingEffect?.min_dim ?? 0);
  const [maxDim, setMaxDim] = useState(() => editingEffect?.max_dim ?? 100);
  const [shape, setShape] = useState(() => editingEffect?.waveform ?? editingEffect?.shape ?? "sine");
  const [smoothnessDraft, setSmoothness] = useState(() => editingEffect?.smoothness ?? null);
  const smoothness = effectSmoothness({ type: effectType, shape, smoothness: smoothnessDraft });
  const [decay, setDecay] = useState(() => editingEffect?.decay ?? 3.5);
  const [stepFade, setStepFade] = useState(() => editingEffect?.step_fade ?? 20);
  const [palette, setPalette] = useState(() =>
    Array.isArray(editingEffect?.colors) && editingEffect.colors.length >= 2
      ? editingEffect.colors
      : [[100, 8, 12], [100, 52, 0], [12, 32, 100]],
  );
  const [useAccentColor, setUseAccentColor] = useState(() => Array.isArray(editingEffect?.rgb));
  const [accentRgb, setAccentRgb] = useState(() =>
    Array.isArray(editingEffect?.rgb)
      ? editingEffect.rgb
      : editingEffect?.type === "blinder"
        ? [100, 86, 62]
        : [100, 100, 100],
  );
  const [strobeMode, setStrobeMode] = useState(() => editingEffect?.mode || "auto");
  const [rateHz, setRateHz] = useState(() => editingEffect?.rate_hz ?? 10);
  const [bpmSync, setBpmSync] = useState(() => Boolean(editingEffect?.bpm_sync));
  const [duty, setDuty] = useState(() => Math.round((editingEffect?.duty ?? 0.4) * 100));
  const [overrideDim, setOverrideDim] = useState(() => editingEffect?.override_dim ?? true);
  const [blinderWhite, setBlinderWhite] = useState(() => editingEffect?.w ?? 100);
  const [attackS, setAttackS] = useState(() => editingEffect?.attack_s ?? 0.05);
  const [releaseS, setReleaseS] = useState(() => editingEffect?.release_s ?? 0.35);

  const [saving, setSaving] = useState(false);
  const [err, setErr] = useState("");

  useEffect(() => {
    if (!onOverlayChange || isEditingStepChaser) return undefined;
    onOverlayChange({
      orderedIds: fixtureIds,
      scopeIds: fixtureIds,
      clickOrderMode: false,
      onToggleFixture: null,
      previewFrame: null,
      highlightedId: null,
    });
    return () => onOverlayChange(null);
  }, [fixtureIds, isEditingStepChaser, onOverlayChange]);

  function selectEffectType(nextType) {
    setEffectType(nextType);
    const meta = EFFECT_META.find((m) => m.type === nextType);
    if (!editScene && meta) {
      setKind(meta.defaultKind);
    }
    if (nextType === "rainbow" || nextType === "color_wave") setSpeedMult(0.25);
    else if (nextType === "dimmer_wave") setSpeedMult(0.5);
    else if (nextType === "beat_pulse") { setSpeedMult(1); setMinDim(5); }
    else if (nextType === "strobe") { setSpeedMult(4); setAccentRgb([100, 100, 100]); }
    else if (nextType === "blinder") { setAccentRgb([100, 86, 62]); setBlinderWhite(100); }
  }

  function applyFixtures(ids, sort = "auto") {
    const picked = fixtures.filter((f) => ids.includes(f.id));
    setFixtureIds(autoOrderFixtures(picked, trusses, sort));
  }

  function buildEffectPayload() {
    if (isEditingStepChaser) {
      return {
        ...editingEffect,
        direction,
        step_fade: stepFade,
        speed_mult: speedMult,
      };
    }
    if (effectType === "rainbow") {
      return {
        type: "rainbow",
        fixture_ids: fixtureIds,
        spread,
        saturation,
        dim: includeDim ? dimLevel : null,
        direction,
        speed_mult: speedMult,
        smoothness,
      };
    }
    if (effectType === "color_wave") {
      return {
        type: "color_wave",
        fixture_ids: fixtureIds,
        colors: palette,
        spread,
        dim: includeDim ? dimLevel : null,
        direction,
        speed_mult: speedMult,
        smoothness,
      };
    }
    if (effectType === "dimmer_wave") {
      return {
        type: "dimmer_wave",
        fixture_ids: fixtureIds,
        shape,
        min_dim: minDim,
        max_dim: maxDim,
        spread,
        rgb: useAccentColor ? accentRgb : null,
        direction,
        speed_mult: speedMult,
        smoothness,
      };
    }
    if (effectType === "beat_pulse") {
      return {
        type: "beat_pulse",
        fixture_ids: fixtureIds,
        min_dim: minDim,
        max_dim: maxDim,
        decay,
        spread,
        rgb: useAccentColor ? accentRgb : null,
        speed_mult: speedMult,
        smoothness,
      };
    }
    if (effectType === "strobe") {
      return {
        type: "strobe",
        fixture_ids: fixtureIds,
        mode: strobeMode,
        rate_hz: rateHz,
        bpm_sync: bpmSync,
        speed_mult: speedMult,
        duty: duty / 100,
        rgb: useAccentColor ? accentRgb : null,
        override_dim: overrideDim,
      };
    }
    return {
      type: "blinder",
      fixture_ids: fixtureIds,
      dim: dimLevel,
      rgb: accentRgb,
      w: blinderWhite,
      attack_s: attackS,
      release_s: releaseS,
    };
  }

  const meta = EFFECT_META.find((m) => m.type === effectType);
  const resolvedLabel = label.trim() || (meta ? t(meta.key) : effectTypeLabel(effectType, t));
  const canSave = !saving && (isEditingStepChaser || fixtureIds.length > 0) && (effectType !== "color_wave" || palette.length >= 2);

  async function handleSubmit(e) {
    e.preventDefault();
    setErr("");
    if (!canSave) return;
    setSaving(true);
    try {
      const effect = buildEffectPayload();
      if (editScene) {
        await bridge.action({
          a: "effect_update",
          id: editScene.id,
          scene_identity: editScene.identity,
          label: resolvedLabel,
          kind,
          effect,
        });
      } else {
        await bridge.action({
          a: "effect_create",
          label: resolvedLabel,
          kind,
          effect,
        });
      }
      onClose?.();
    } catch (error) {
      setErr(error?.err || errorMessage(error, t) || error?.message || String(error));
    } finally {
      setSaving(false);
    }
  }

  return (
    <form className="artnet-effect-studio" onSubmit={handleSubmit} data-artnet-effect-studio="">
      {err && <Banner status="error" title={err} />}

      {!isEditingStepChaser && (
        <div className="artnet-effect-types" role="radiogroup" aria-label={t("artnet.effectType")}>
          {EFFECT_META.map((item) => (
            <button
              key={item.type}
              type="button"
              className={`artnet-effect-chip ${effectType === item.type ? "active" : ""}`}
              aria-pressed={effectType === item.type}
              data-effect-type={item.type}
              onClick={() => selectEffectType(item.type)}
            >
              {t(item.key)}
            </button>
          ))}
        </div>
      )}

      <div className="artnet-effect-row">
        <TextInput
          label={t("artnet.effectName")}
          value={label}
          placeholder={meta ? t(meta.key) : ""}
          onChange={setLabel}
        />
        <SegmentedControl label={t("artnet.deskKind")} value={kind} onChange={setKind}>
          <SegmentedControlItem value="chaser" label={t("scenes.kindChaser")} />
          <SegmentedControlItem value="layer" label={t("scenes.kindLayer")} />
          <SegmentedControlItem value="flash" label={t("scenes.kindFlash")} />
        </SegmentedControl>
      </div>

      {!isEditingStepChaser && (
        <Card variant="default" padding={3} className="artnet-effect-card">
          <div className="artnet-effect-head">
            <strong>{t("artnet.effectFixtures")}</strong>
            <Badge variant={fixtureIds.length ? "success" : "warning"} label={`${fixtureIds.length}`} />
          </div>
          <div className="artnet-chip-row">
            <Button
              size="sm"
              variant="secondary"
              label={t("chaser.useSelected")}
              isDisabled={!(state.selected || []).length}
              onClick={() => applyFixtures(state.selected || [])}
            />
            <Button
              size="sm"
              variant="secondary"
              label={t("artnet.allFixtures")}
              isDisabled={!fixtures.length}
              onClick={() => applyFixtures(fixtures.map((f) => f.id))}
            />
            <Button
              size="sm"
              variant="ghost"
              label={t("chaser.reverse")}
              isDisabled={fixtureIds.length < 2}
              onClick={() => setFixtureIds((prev) => reverseOrder(prev))}
            />
            {groups.map((g) => (
              <Button
                key={g.id}
                size="sm"
                variant="ghost"
                label={g.label}
                onClick={() => applyFixtures(g.fixtures || [])}
              />
            ))}
          </div>
          {!fixtures.length && <Banner status="warning" title={t("artnet.noFixturesYet")} />}
        </Card>
      )}

      {isEditingStepChaser && (
        <Card variant="default" padding={3} className="artnet-effect-card">
          <SegmentedControl label={t("scenes.chaserDirection")} value={direction} onChange={setDirection}>
            <SegmentedControlItem value="forward" label={t("scenes.dirForward")} />
            <SegmentedControlItem value="backward" label={t("scenes.dirBackward")} />
            <SegmentedControlItem value="bounce" label={t("scenes.dirBounce")} />
            <SegmentedControlItem value="random" label={t("scenes.dirRandom")} />
          </SegmentedControl>
          <Range label={t("scenes.chaserStepFade")} value={stepFade} min={0} max={100} step={5} suffix="%" onCommit={setStepFade} />
        </Card>
      )}

      {(effectType === "rainbow" || effectType === "color_wave" || effectType === "dimmer_wave") && (
        <Card variant="default" padding={3} className="artnet-effect-card">
          <SegmentedControl label={t("scenes.chaserDirection")} value={direction} onChange={setDirection}>
            <SegmentedControlItem value="forward" label={t("scenes.dirForward")} />
            <SegmentedControlItem value="backward" label={t("scenes.dirBackward")} />
            <SegmentedControlItem value="bounce" label={t("scenes.dirBounce")} />
          </SegmentedControl>
          <Range
            label={`${t("artnet.spread")} (${spread.toFixed(1)})`}
            value={Math.round(spread * 10)}
            min={0}
            max={30}
            step={1}
            suffix=""
            onCommit={(v) => setSpread(v / 10)}
          />
        </Card>
      )}

      {effectType !== "blinder" && (
        <Card variant="default" padding={3} className="artnet-effect-card">
          <div className="artnet-effect-head">
            <strong>{t("artnet.speedMult")}</strong>
            <Badge variant="neutral" label={`×${speedMult}`} />
          </div>
          <div className="artnet-chip-row">
            {SPEED_MULTS.map((mult) => (
              <Button
                key={mult}
                size="sm"
                variant={speedMult === mult ? "primary" : "secondary"}
                label={`×${mult}`}
                onClick={() => setSpeedMult(mult)}
              />
            ))}
          </div>
        </Card>
      )}

      {effectType === "rainbow" && (
        <Card variant="default" padding={3} className="artnet-effect-card">
          <Range label={t("artnet.saturation")} value={saturation} min={10} max={100} step={5} suffix="%" onCommit={setSaturation} />
          <Switch label={t("artnet.includeDimmer")} value={includeDim} onChange={setIncludeDim} />
          {includeDim && <Range label="Dimmer" value={dimLevel} min={0} max={100} step={5} suffix="%" onCommit={setDimLevel} />}
        </Card>
      )}

      {effectType === "color_wave" && (
        <Card variant="default" padding={3} className="artnet-effect-card">
          <div className="artnet-effect-head">
            <strong>{t("artnet.colorPalette")}</strong>
            <Badge variant="neutral" label={`${palette.length}`} />
          </div>
          <div className="artnet-palette-list">
            {palette.map((rgb, idx) => (
              <button
                key={`${idx}-${rgb.join(",")}`}
                type="button"
                className="artnet-swatch-pill"
                style={{ backgroundColor: rgbToHex(rgb) }}
                title={t("common.delete")}
                disabled={palette.length <= 2}
                onClick={() => setPalette((prev) => prev.filter((_, i) => i !== idx))}
              >
                {idx + 1}
              </button>
            ))}
          </div>
          <div className="artnet-swatch-picker">
            {DEFAULT_COLOR_SWATCHES.map((sw) => (
              <button
                key={sw.id}
                type="button"
                className="artnet-swatch-dot"
                style={{ backgroundColor: rgbToHex(sw.rgb) }}
                title={sw.label}
                onClick={() => setPalette((prev) => (prev.length < 12 ? [...prev, sw.rgb] : prev))}
              />
            ))}
          </div>
          <Switch label={t("artnet.includeDimmer")} value={includeDim} onChange={setIncludeDim} />
          {includeDim && <Range label="Dimmer" value={dimLevel} min={0} max={100} step={5} suffix="%" onCommit={setDimLevel} />}
        </Card>
      )}

      {SMOOTHNESS_TYPES.includes(effectType) && (
        <Card variant="default" padding={3} className="artnet-effect-card">
          <Range label={t("artnet.smoothnessPercent")} value={smoothness} step={5} onCommit={setSmoothness} />
          <div className="active-cue-presets" role="group" aria-label={t("artnet.smoothnessPercent")}>
            {SMOOTHNESS_PRESETS.map((value) => (
              <Button key={value} size="sm" variant="secondary" label={value === 50 ? "50%" : t(value === 0 ? "activeCues.sharp" : "activeCues.smooth")}
                aria-pressed={smoothness === value} onClick={() => setSmoothness(value)} />
            ))}
          </div>
        </Card>
      )}

      {(effectType === "dimmer_wave" || effectType === "beat_pulse") && (
        <Card variant="default" padding={3} className="artnet-effect-card">
          {effectType === "dimmer_wave" && (
            <SegmentedControl label={t("artnet.waveShape")} value={shape} onChange={setShape}>
              <SegmentedControlItem value="sine" label={t("artnet.shapeSine")} />
              <SegmentedControlItem value="triangle" label={t("artnet.shapeTriangle")} />
              <SegmentedControlItem value="pulse" label={t("artnet.shapePulse")} />
            </SegmentedControl>
          )}
          {effectType === "beat_pulse" && (
            <>
              <Range label={`${t("artnet.pulseDecay")} (${decay.toFixed(1)})`} value={Math.round(decay * 10)} min={5} max={100} step={5} suffix="" onCommit={(v) => setDecay(v / 10)} />
              <Range label={`${t("artnet.spread")} (${spread.toFixed(1)})`} value={Math.round(spread * 10)} min={0} max={20} step={1} suffix="" onCommit={(v) => setSpread(v / 10)} />
            </>
          )}
          <Range label={t("artnet.minDim")} value={minDim} min={0} max={100} step={5} suffix="%" onCommit={setMinDim} />
          <Range label={t("artnet.maxDim")} value={maxDim} min={0} max={100} step={5} suffix="%" onCommit={setMaxDim} />
          <Switch label={t("artnet.tintColor")} value={useAccentColor} onChange={setUseAccentColor} />
          {useAccentColor && (
            <div className="artnet-swatch-picker">
              {DEFAULT_COLOR_SWATCHES.map((sw) => (
                <button
                  key={sw.id}
                  type="button"
                  className={`artnet-swatch-dot ${accentRgb.join(",") === sw.rgb.join(",") ? "active" : ""}`}
                  style={{ backgroundColor: rgbToHex(sw.rgb) }}
                  title={sw.label}
                  onClick={() => setAccentRgb(sw.rgb)}
                />
              ))}
            </div>
          )}
        </Card>
      )}

      {effectType === "strobe" && (
        <Card variant="default" padding={3} className="artnet-effect-card">
          <SegmentedControl label={t("artnet.strobeMode")} value={strobeMode} onChange={setStrobeMode}>
            <SegmentedControlItem value="auto" label={t("artnet.strobeAuto")} />
            <SegmentedControlItem value="hardware" label={t("artnet.strobeHw")} />
            <SegmentedControlItem value="software" label={t("artnet.strobeSw")} />
          </SegmentedControl>
          <Switch label={t("artnet.strobeBpmSync")} value={bpmSync} onChange={setBpmSync} />
          {!bpmSync && (
            <Range label={t("artnet.strobeRate")} value={rateHz} min={1} max={25} step={1} suffix=" Hz" onCommit={setRateHz} />
          )}
          <Range label={t("artnet.strobeDuty")} value={duty} min={10} max={90} step={5} suffix="%" onCommit={setDuty} />
          <Switch label={t("artnet.strobeOverrideDim")} value={overrideDim} onChange={setOverrideDim} />
          <Switch label={t("artnet.tintColor")} value={useAccentColor} onChange={setUseAccentColor} />
          {useAccentColor && (
            <div className="artnet-swatch-picker">
              {DEFAULT_COLOR_SWATCHES.map((sw) => (
                <button
                  key={sw.id}
                  type="button"
                  className={`artnet-swatch-dot ${accentRgb.join(",") === sw.rgb.join(",") ? "active" : ""}`}
                  style={{ backgroundColor: rgbToHex(sw.rgb) }}
                  title={sw.label}
                  onClick={() => setAccentRgb(sw.rgb)}
                />
              ))}
            </div>
          )}
        </Card>
      )}

      {effectType === "blinder" && (
        <Card variant="default" padding={3} className="artnet-effect-card">
          <Range label="Dimmer" value={dimLevel} min={10} max={100} step={5} suffix="%" onCommit={setDimLevel} />
          <Range label="White" value={blinderWhite} min={0} max={100} step={5} suffix="%" onCommit={setBlinderWhite} />
          <div className="artnet-swatch-picker">
            {[{ id: "warm_blinder", label: "Warm Blinder", rgb: [100, 86, 62] }, ...DEFAULT_COLOR_SWATCHES].map((sw) => (
              <button
                key={sw.id}
                type="button"
                className={`artnet-swatch-dot ${accentRgb.join(",") === sw.rgb.join(",") ? "active" : ""}`}
                style={{ backgroundColor: rgbToHex(sw.rgb) }}
                title={sw.label}
                onClick={() => setAccentRgb(sw.rgb)}
              />
            ))}
          </div>
          <div className="artnet-effect-row">
            <NumberInput label={t("artnet.blinderAttack")} value={attackS} min={0} max={5} step={0.05} onChange={(v) => { if (typeof v === "number") setAttackS(v); }} />
            <NumberInput label={t("artnet.blinderRelease")} value={releaseS} min={0} max={5} step={0.05} onChange={(v) => { if (typeof v === "number") setReleaseS(v); }} />
          </div>
        </Card>
      )}

      <div className="artnet-effect-footer">
        <Button variant="secondary" label={t("common.cancel")} onClick={onClose} />
        <Button
          type="submit"
          variant="primary"
          label={editScene ? t("common.save") : t("artnet.effectCreate")}
          isDisabled={!canSave}
        />
      </div>
    </form>
  );
}
