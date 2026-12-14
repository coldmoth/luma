import React, { useEffect, useState } from "react";
import { Badge } from "@astryxdesign/core/Badge";
import { Button } from "@astryxdesign/core/Button";
import { InternationalizationProvider } from "@astryxdesign/core/i18n";
import { NumberInput } from "@astryxdesign/core/NumberInput";
import { useLanguage } from "./Language.jsx";

const channels = ["r", "g", "b"];

export default function RgbwSliders({ rgb, wPct, hasWhite, disabled, whiteDisabled, onRgbChange, onWhiteChange }) {
  const { t, language } = useLanguage();
  const [red, green, blue] = rgb;
  const [draftRgb, setDraftRgb] = useState(rgb);
  const [draftWhite, setDraftWhite] = useState(wPct);

  useEffect(() => setDraftRgb([red, green, blue]), [red, green, blue]);
  useEffect(() => setDraftWhite(wPct), [wPct]);

  function changeWhite(value) {
    setDraftWhite(value);
    onWhiteChange(value);
  }

  return (
    <InternationalizationProvider locale={language === "ru" ? "ru-RU" : "en-US"}>
      <div className="rgbw-sliders" data-rgbw-sliders="">
        {[...channels, ...(hasWhite ? ["w"] : [])].map((channel, index) => {
          const white = channel === "w";
          const value = white ? draftWhite : draftRgb[index];
          const isDisabled = white ? whiteDisabled : disabled;
          const label = t(`inspector.rgbw.${channel}`);
          const step = white ? 1 : 0.1;
          const change = (next) => {
            if (white) {
              changeWhite(next);
              return;
            }
            const rgb = draftRgb.map((component, i) => i === index ? next : component);
            setDraftRgb(rgb);
            onRgbChange(rgb);
          };
          return (
            <div className="rgbw-row" key={channel}>
              <label>
                <span>{label}</span>
                <input
                  type="range"
                  min={0}
                  max={100}
                  step={step}
                  value={value}
                  style={{ "--progress": `${Math.max(0, Math.min(100, Number(value) || 0))}%` }}
                  aria-valuetext={t("inspector.rgbw.percent", { value })}
                  disabled={isDisabled}
                  data-rgbw-channel={channel}
                  onChange={(event) => change(Number(event.target.value))}
                />
              </label>
              <NumberInput
                label={t("inspector.rgbw.entry", { channel: label })}
                isLabelHidden
                value={value}
                min={0}
                max={100}
                step={step}
                size="sm"
                width={76}
                units="%"
                hasNumberSteppers={false}
                isDisabled={isDisabled}
                onChange={change}
              />
              {white && <Button type="button" size="sm" variant="ghost"
                label={t("inspector.rgbw.percent", { value: 0 })}
                aria-label={t("inspector.rgbw.whiteZero")}
                isDisabled={whiteDisabled} data-rgbw-white-zero="" onClick={() => changeWhite(0)} />}
            </div>
          );
        })}
      </div>
    </InternationalizationProvider>
  );
}

export function FixtureOverrideControls({ state, ids, disabled, canMute, canRelease, send }) {
  const { t } = useLanguage();
  const live = ids.map((id) => state.live?.[id] ?? state.shown?.[id]);
  const allMuted = live.every((fixture) => fixture?.muted);
  const anyMuted = live.some((fixture) => fixture?.muted);
  const anyManual = live.some((fixture) => fixture?.manual && !fixture.muted);
  return (
    <div className="fixture-override-controls">
      {anyMuted && <Badge variant="warning" label={t("inspector.fixtureMuted")} />}
      {anyManual && <Badge variant="info" label={t("inspector.fixtureManual")} />}
      <Button size="sm" variant="secondary" label={t(allMuted ? "inspector.fixtureUnmute" : "inspector.fixtureMute")}
        isDisabled={disabled || !canMute} data-fixture-mute-btn=""
        onClick={() => send({ a: "fixture_mute", ids, muted: !allMuted })} />
      <Button size="sm" variant="secondary" label={t("inspector.fixtureRelease")}
        isDisabled={disabled || !canRelease || !(anyManual || anyMuted)} data-fixture-release-btn=""
        onClick={() => send({ a: "fixture_release", ids })} />
    </div>
  );
}
