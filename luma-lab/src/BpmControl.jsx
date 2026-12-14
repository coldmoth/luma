import React, { useEffect, useRef, useState } from "react";
import { Badge } from "@astryxdesign/core/Badge";
import { Button } from "@astryxdesign/core/Button";
import { ButtonGroup } from "@astryxdesign/core/ButtonGroup";
import { InternationalizationProvider } from "@astryxdesign/core/i18n";
import { NumberInput } from "@astryxdesign/core/NumberInput";
import { Popover } from "@astryxdesign/core/Popover";
import { useLanguage } from "./Language.jsx";
import { errorMessage } from "./errors.mjs";
import { BPM_MAX, BPM_MIN, beatPeriodMs, clampBpm, formatBpm, scaleBpm } from "./bpm.mjs";

const BPM_PRESETS = [80, 100, 110, 120, 128, 140, 160];
const SPEED_FACTORS = [0.25, 0.5, 1, 2, 4];

export default function BpmControl({
  bpm,
  speedMaster = "3.1",
  speedFactor = null,
  onSetSpeedFactor = null,
  onSyncPhase = null,
  syncPhaseDisabled = null,
  syncPhaseBlockReason = null,
  disabled = false,
  blockReason = null,
  tapFlash = false,
  onTap,
  onSetBpm,
}) {
  const { t, language } = useLanguage();
  const [downbeatFlash, setDownbeatFlash] = useState(false);
  const flashTimer = useRef(null);
  useEffect(() => () => clearTimeout(flashTimer.current), []);

  function syncDownbeat() {
    clearTimeout(flashTimer.current);
    setDownbeatFlash(true);
    flashTimer.current = setTimeout(() => setDownbeatFlash(false), 180);
    onSyncPhase();
  }

  const [open, setOpen] = useState(false);
  const [draft, setDraft] = useState(typeof bpm === "number" ? bpm : 120);

  useEffect(() => {
    if (typeof bpm === "number" && Number.isFinite(bpm)) {
      setDraft(bpm);
    }
  }, [bpm]);

  const effectiveBpm = typeof bpm === "number" && Number.isFinite(bpm) ? bpm : null;
  const periodMs = beatPeriodMs(effectiveBpm ?? 120);
  const blockTitle = errorMessage(blockReason, t);
  const phaseDisabled = syncPhaseDisabled ?? disabled;
  const phaseBlockTitle = errorMessage(syncPhaseBlockReason ?? blockReason, t);

  function commitBpm(value) {
    if (disabled) return;
    const next = clampBpm(value);
    setDraft(next);
    onSetBpm(next);
  }

  return (
    <div
      className={`bpm-control ${disabled ? "disabled" : ""} ${tapFlash ? "is-tapping" : ""}`.trim()}
      data-bpm-control=""
      style={{ "--beat-ms": `${periodMs}ms` }}
      title={blockTitle || t("bpm.tooltip", { speedMaster })}
    >
      <button
        type="button"
        className={`bpm-tap-btn ${tapFlash ? "flash" : ""}`.trim()}
        data-bpm-tap=""
        disabled={disabled}
        aria-label={t("bpm.tapAria")}
        title={blockTitle || t("bpm.tapHint")}
        onClick={onTap}
      >
        <i
          className={`bpm-beat-dot ${effectiveBpm !== null ? "is-live" : ""}`.trim()}
          aria-hidden="true"
        />
        <span>{t("bpm.tap")}</span>
      </button>

      <Popover
        isOpen={open}
        onOpenChange={setOpen}
        placement="below"
        alignment="end"
        presentation="popover"
        padding={3}
        width={260}
        label={t("bpm.popoverTitle")}
        className="bpm-popover"
        content={
          open ? (
            <InternationalizationProvider locale={language === "ru" ? "ru-RU" : "en-US"}>
              <div className="bpm-menu" data-bpm-popover="">
                <div className="bpm-menu-head">
                  <strong>{t("bpm.popoverTitle")}</strong>
                  <Badge variant="neutral" label={`SM ${speedMaster}`} />
                </div>
                <div className="bpm-menu-input">
                  <NumberInput
                    label={t("bpm.label")}
                    value={draft}
                    min={BPM_MIN}
                    max={BPM_MAX}
                    step={1}
                    isDisabled={disabled}
                    onChange={(val) => {
                      if (typeof val === "number" && Number.isFinite(val)) {
                        setDraft(val);
                      }
                    }}
                    onBlur={() => commitBpm(draft)}
                    onKeyDown={(e) => {
                      if (e.key === "Enter") {
                        e.preventDefault();
                        commitBpm(draft);
                      }
                    }}
                  />
                  <Button
                    label={t("common.apply")}
                    variant="primary"
                    size="sm"
                    isDisabled={disabled}
                    onClick={() => commitBpm(draft)}
                  />
                </div>
                <div className="bpm-menu-scale">
                  <ButtonGroup label={t("bpm.scaleGroup")} size="sm">
                    <Button
                      label="÷2"
                      variant="secondary"
                      size="sm"
                      isDisabled={disabled}
                      onClick={() => commitBpm(scaleBpm(effectiveBpm ?? draft, 0.5))}
                    />
                    <Button
                      label="-1"
                      variant="secondary"
                      size="sm"
                      isDisabled={disabled}
                      onClick={() => commitBpm((effectiveBpm ?? draft) - 1)}
                    />
                    <Button
                      label="+1"
                      variant="secondary"
                      size="sm"
                      isDisabled={disabled}
                      onClick={() => commitBpm((effectiveBpm ?? draft) + 1)}
                    />
                    <Button
                      label="×2"
                      variant="secondary"
                      size="sm"
                      isDisabled={disabled}
                      onClick={() => commitBpm(scaleBpm(effectiveBpm ?? draft, 2))}
                    />
                  </ButtonGroup>
                </div>
                <div className="bpm-presets" role="group" aria-label={t("bpm.presets")}>
                  {BPM_PRESETS.map((preset) => (
                    <button
                      key={preset}
                      type="button"
                      className={`bpm-preset-chip ${effectiveBpm !== null && Math.abs(effectiveBpm - preset) < 0.5 ? "active" : ""}`}
                      disabled={disabled}
                      onClick={() => commitBpm(preset)}
                    >
                      {preset}
                    </button>
                  ))}
                </div>
                {onSetSpeedFactor && (
                  <div className="artnet-bpm-extra">
                    <div className="artnet-effect-head">
                      <small>{t("artnet.speedMaster")}</small>
                      <Badge variant="neutral" label={`×${speedFactor ?? 1}`} />
                    </div>
                    <div className="bpm-presets" role="group" aria-label={t("artnet.speedMaster")}>
                      {SPEED_FACTORS.map((f) => (
                        <button
                          key={f}
                          type="button"
                          className={`bpm-preset-chip ${Math.abs((speedFactor ?? 1) - f) < 0.01 ? "active" : ""}`}
                          disabled={disabled}
                          onClick={() => onSetSpeedFactor(f)}
                        >
                          ×{f}
                        </button>
                      ))}
                    </div>
                  </div>
                )}
                {onSyncPhase && (
                  <Button
                    className={`bpm-downbeat-btn ${downbeatFlash ? "flash" : ""}`.trim()}
                    data-bpm-downbeat=""
                    size="sm"
                    variant="secondary"
                    label={t("artnet.downbeat")}
                    aria-label={t("artnet.syncPhase")}
                    title={phaseBlockTitle || t("artnet.syncPhase")}
                    isDisabled={phaseDisabled}
                    disabled={phaseDisabled}
                    onClick={syncDownbeat}
                  />
                )}
                <p className="bpm-menu-hint">{t("bpm.hint")}</p>
              </div>
            </InternationalizationProvider>
          ) : null
        }
      >
        <button
          type="button"
          className="bpm-readout-btn"
          data-bpm-readout=""
          disabled={disabled}
          aria-expanded={open}
          aria-label={t("bpm.readoutAria", { bpm: formatBpm(effectiveBpm) })}
          title={blockTitle || t("bpm.readoutHint")}
        >
          <output data-bpm-value="">{formatBpm(effectiveBpm)}</output>
          <small>BPM</small>
        </button>
      </Popover>

      <div className="bpm-quick-scale">
        <button
          type="button"
          className="bpm-scale-btn"
          data-bpm-half=""
          disabled={disabled}
          title={t("bpm.half")}
          aria-label={t("bpm.half")}
          onClick={() => commitBpm(scaleBpm(effectiveBpm ?? 120, 0.5))}
        >
          ÷2
        </button>
        <button
          type="button"
          className="bpm-scale-btn"
          data-bpm-double=""
          disabled={disabled}
          title={t("bpm.double")}
          aria-label={t("bpm.double")}
          onClick={() => commitBpm(scaleBpm(effectiveBpm ?? 120, 2))}
        >
          ×2
        </button>
      </div>
    </div>
  );
}
