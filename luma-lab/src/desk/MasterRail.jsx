import React from "react";
import { Button } from "@astryxdesign/core/Button";
import FaderStrip from "./FaderStrip.jsx";

export default function MasterRail({ value, blackoutActive, onSet, onBlackout, onBlackoutClear, actionSlot, t }) {
  const onToggle = blackoutActive ? onBlackoutClear : onBlackout;
  const label = t(blackoutActive ? "desk.clearBlackout" : "desk.blackout");
  return <aside className="desk-master" aria-label={t("desk.master")} data-blackout={blackoutActive}>
    <div className="desk-section-header" aria-hidden="true" />
    <FaderStrip variant="master" label={t("desk.master")} value={value}
      active={blackoutActive} status={blackoutActive ? t("desk.blackoutActive") : undefined}
      onChange={onSet} disabled={blackoutActive}
      actionSlot={actionSlot ?? <Button size="sm" variant={blackoutActive ? "primary" : "destructive"}
        label={label} isDisabled={!onToggle} onClick={onToggle} />} />
  </aside>;
}
