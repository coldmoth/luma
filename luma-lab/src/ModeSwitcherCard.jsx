import React, { useContext, useState } from "react";
import { Banner } from "@astryxdesign/core/Banner";
import { Button } from "@astryxdesign/core/Button";
import { Card } from "@astryxdesign/core/Card";
import { SelectableCard } from "@astryxdesign/core/SelectableCard";
import { useLanguage } from "./Language.jsx";
import { RuntimeContext } from "./connection/useRuntimeMode.jsx";

export { resolveRestartComplete, resolveRuntimeModes } from "./connection/status.mjs";

export default function ModeSwitcherCard({ choose = false, onContinue, onOpen }) {
  const { t } = useLanguage();
  const { info, busy, loading, isLocal, restart, summary, openCenter } = useContext(RuntimeContext);
  const [draft, setDraft] = useState(null);
  const modes = summary?.availableModes || [];
  const selected = modes.includes(draft) ? draft : summary?.mode;
  const change = selected !== summary?.mode;
  return <Card variant="default" padding={4} className="prep-card" data-runtime-mode-card="">
    {!choose ? <Button variant="primary" label={t("connection.title")} onClick={onOpen || openCenter} /> : <>
      <h3>{t("connection.choose")}</h3>
      <div className="connection-options">
        {modes.map(mode => <SelectableCard key={mode} label={t(`settings.runtimeMode.${mode}`)}
          isSelected={selected === mode} isDisabled={!isLocal || busy || loading}
          onChange={checked => { if (checked) setDraft(mode); }}>
          <strong>{t(`settings.runtimeMode.${mode}`)}</strong>
          <p>{t(`connection.about.${mode}`)}</p>
        </SelectableCard>)}
      </div>
      {change && <Banner status="warning" title={t("connection.interruption", {
        current: t(`settings.runtimeMode.${summary.mode}`), target: t(`settings.runtimeMode.${selected}`),
      })} />}
      <Button variant="primary" isDisabled={busy || loading || !modes.includes(selected) || (change && (!isLocal || !info?.instance))}
        label={t(change ? info?.can_restart === false ? "connection.saveMode" : "settings.runtimeModeSwitch" : "connection.continue")}
        onClick={() => change ? restart({ target: selected }) : onContinue()} />
    </>}
  </Card>;
}
