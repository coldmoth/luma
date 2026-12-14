import React, { useEffect, useState } from "react";
import { Badge } from "@astryxdesign/core/Badge";
import { Button } from "@astryxdesign/core/Button";
import { InternationalizationProvider } from "@astryxdesign/core/i18n";
import { NumberInput } from "@astryxdesign/core/NumberInput";
import { bridge } from "./client.mjs";
import { errorMessage } from "./errors.mjs";
import { Icon } from "./Icons.jsx";
import { useLanguage } from "./Language.jsx";
import { lockedFixtureIds } from "./LockedFixturesBanner.jsx";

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
            onRgbChange(rgb, index, next);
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

export function FixtureOverrideControls({ state, ids, disabled, canMute, canRelease, canLock, send }) {
  const { t } = useLanguage();
  const live = ids.map((id) => state.live?.[id] ?? state.shown?.[id]);
  const lockedIds = lockedFixtureIds(state, ids);
  const allLocked = ids.length > 0 && lockedIds.length === ids.length;
  const someLocked = lockedIds.length > 0 && !allLocked;
  const editableIds = ids.filter((id) => !lockedIds.includes(id));
  const editableLive = live.filter((_, index) => editableIds.includes(ids[index]));
  const allMuted = editableLive.length > 0 && editableLive.every((fixture) => fixture?.muted);
  const anyMuted = live.some((fixture) => fixture?.muted);
  const anyManual = live.some((fixture) => fixture?.manual && !fixture.muted);
  const canReleaseOverride = editableLive.some((fixture) => fixture?.manual || fixture?.muted);
  const lockedTitle = allLocked ? t("fixtureLock.notice") : undefined;
  const lockTooltip = errorMessage(bridge.blockReason("fixture_lock"), t);
  return (
    <div className="fixture-override-controls">
      {anyMuted && <Badge variant="warning" label={t("inspector.fixtureMuted")} />}
      {anyManual && <Badge variant="info" label={t("inspector.fixtureManual")} />}
      <Button size="sm" variant="secondary" label={t(allMuted ? "inspector.fixtureUnmute" : "inspector.fixtureMute")}
        isDisabled={disabled || allLocked || !canMute} data-fixture-mute-btn="" title={lockedTitle ?? t("inspector.fixtureMuteHint")}
        onClick={() => send({ a: "fixture_mute", ids: editableIds, muted: !allMuted })} />
      <Button size="sm" variant="secondary" label={t("inspector.fixtureRelease")}
        isDisabled={disabled || allLocked || !canRelease || !canReleaseOverride}
        data-fixture-release-btn="" title={lockedTitle}
        onClick={() => send({ a: "fixture_release", ids: editableIds })} />
      <Button size="sm" variant="secondary" className={allLocked ? "is-locked" : undefined}
        label={t(allLocked ? "fixtureLock.unlock" : "fixtureLock.lock")}
        icon={<Icon name={allLocked ? "unlock" : "lock"} size={14} />}
        isDisabled={disabled || !canLock} tooltip={lockTooltip} data-fixture-lock-btn=""
        onClick={() => send({ a: "fixture_lock", ids, locked: !allLocked })} />
      {someLocked && <>
        <Button size="sm" variant="secondary" className="is-locked"
          label={t("fixtureLock.unlockSome", { count: lockedIds.length })}
          icon={<Icon name="unlock" size={14} />} isDisabled={disabled || !canLock} tooltip={lockTooltip}
          onClick={() => send({ a: "fixture_lock", ids: lockedIds, locked: false })} />
        <small className="fixture-lock-mixed">{t("fixtureLock.mixed")}</small>
      </>}
    </div>
  );
}
