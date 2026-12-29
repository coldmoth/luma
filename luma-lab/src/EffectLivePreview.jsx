import React, { useEffect, useMemo, useRef, useState } from "react";
import { Button } from "@astryxdesign/core/Button";
import { Card } from "@astryxdesign/core/Card";
import { useLanguage } from "./Language.jsx";
import { beatPeriodMs } from "./bpm.mjs";
import { evaluateEffectPreview, previewFixtureIds } from "./effectPreview.mjs";
import { rgbToHex } from "./model.mjs";

export default function EffectLivePreview({
  effect, frames, fixtures, bpm, onOverlayChange, overlay, blocked = false, onStepChange,
}) {
  const { t } = useLanguage();
  const [playing, setPlaying] = useState(true);
  const position = useRef({ beat: 0, elapsed: 0 });
  const [sample, setSample] = useState(null);
  const { fixture_ids: orderedIds } = effect;
  const ids = useMemo(() => {
    if (!frames) return orderedIds ?? [];
    return frames.length ? (orderedIds ?? previewFixtureIds(frames)) : [];
  }, [frames, orderedIds]);
  const active = playing && !blocked && ids.length > 0;
  const draft = useRef(null);
  draft.current = { effect, frames, ids, bpm, overlay, onStepChange };

  useEffect(() => {
    if (!active) return;
    let previousTime;
    let lastPaint = -Infinity;
    let lastStep;
    let request;
    function tick(now) {
      const current = draft.current;
      const delta = previousTime === undefined ? 0 : now - previousTime;
      previousTime = now;
      position.current = {
        beat: position.current.beat + delta / beatPeriodMs(current.bpm ?? 120),
        elapsed: position.current.elapsed + delta / 1000,
      };
      if (now - lastPaint >= 1000 / 30 - 2) {
        lastPaint = now;
        const result = evaluateEffectPreview(current.effect, { ...position.current, frames: current.frames, ids: current.ids });
        setSample(result);
        const { frame, step } = result;
        if (step !== lastStep) {
          lastStep = step;
          current.onStepChange?.(step);
        }
        onOverlayChange?.({ ...current.overlay, previewFrame: frame });
      }
      request = requestAnimationFrame(tick);
    }
    request = requestAnimationFrame(tick);
    return () => cancelAnimationFrame(request);
  }, [active, onOverlayChange]);
  useEffect(() => {
    if (!active) onOverlayChange?.(overlay ?? null);
    if (blocked) setPlaying(false);
  }, [active, blocked, overlay, onOverlayChange]);

  useEffect(() => () => onOverlayChange?.(null), [onOverlayChange]);

  const { frame, step } = (active && sample) || evaluateEffectPreview(effect, { ...position.current, frames, ids });
  const fixtureLabels = useMemo(() => new Map(fixtures.map((fixture) => [String(fixture.id), fixture.label])), [fixtures]);
  return (
    <Card variant="default" padding={3} className="effect-live-preview">
      <div className="effect-preview-header">
        <strong>{t("artnet.livePreview.title")}</strong>
        <span className="effect-preview-step">
          {step != null && t("artnet.livePreview.step", { step: step + 1, total: frames.length })}
        </span>
        <Button
          type="button"
          size="sm"
          variant="secondary"
          label={t(playing ? "artnet.livePreview.pause" : "artnet.livePreview.play")}
          isDisabled={blocked || !ids.length}
          onClick={() => setPlaying((value) => !value)}
        />
      </div>
      <div className="effect-preview-fixtures">
        {!ids.length && <span className="muted">{t("artnet.livePreview.empty")}</span>}
        {ids.map((id) => {
          const { dim, rgb } = frame[id] || {};
          const color = rgbToHex(rgb ?? [100, 100, 100]);
          const label = fixtureLabels.get(String(id)) || String(id);
          return (
            <span className="effect-preview-fixture" key={id} title={label}>
              <i aria-hidden="true" style={{ "--preview-color": color, opacity: (dim ?? 100) / 100 }} />
              <span>{id}</span>
            </span>
          );
        })}
      </div>
    </Card>
  );
}
