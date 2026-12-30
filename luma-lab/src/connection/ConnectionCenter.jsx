import React, { useContext, useState } from "react";
import { Badge } from "@astryxdesign/core/Badge";
import { Banner } from "@astryxdesign/core/Banner";
import { Button } from "@astryxdesign/core/Button";
import { Card } from "@astryxdesign/core/Card";
import { Dialog, DialogHeader } from "@astryxdesign/core/Dialog";
import { InternationalizationProvider } from "@astryxdesign/core/i18n";
import ArtNetWizard from "../ArtNetWizard.jsx";
import OnboardingWizard from "../OnboardingWizard.jsx";
import ModeSwitcherCard from "../ModeSwitcherCard.jsx";
import { useLanguage } from "../Language.jsx";
import { errorMessage } from "../errors.mjs";
import { RuntimeContext } from "./useRuntimeMode.jsx";
import { modeName } from "./ConnectionButton.jsx";
import "./connection.css";

export default function ConnectionCenter({ state, initial, live, onClose, onNavigate }) {
  const { t, language } = useLanguage();
  const { info, summary, busy, loading, isLocal, problem, feedback, refresh, resume, selectMode } = useContext(RuntimeContext);
  const needsChoice = !summary.selectedMode || summary.selectedMode !== summary.mode;
  const [route, setRoute] = useState(() => (initial === "summary" && needsChoice && !live ? "choose" : initial));
  const { mode, configured, mismatch, link, tone, block, writeBlock, next } = summary;
  const waiting = loading || !mode || mismatch || !state.status;
  const canChoose = !live && !waiting && isLocal && !!summary.availableModes.length;
  const resumed = route === "resume" && resume === mode && !waiting;
  const page = live ? "summary" : resumed ? "guide" : route;
  const back = () => setRoute("summary");
  const change = open => { if (!open) onClose(); };
  const show = state.status?.readiness?.show;
  const branch = () => {
    if (next === "refresh") { refresh(); return; }
    if (mode && needsChoice) selectMode(mode);
    if (next === "hall" || mode === "mock") onNavigate("hall");
    else setRoute("guide");
  };

  // Each branch owns the only open dialog and its own exit guard.
  if (!live && !mismatch && (page === "guide" || page === "network")) {
    if (mode === "artnet") return <ArtNetWizard isOpen state={state} onClose={onClose} onBack={back}
      initialStep={page === "network" || next === "network" ? 2 : next === "output" ? 3 : 0} onNavigate={onNavigate} />;
    if (mode === "ma2") return <OnboardingWizard state={state} onClose={onClose} onBack={back}
      initialStep={next === "plan" ? 2 : 1}
      onOpenHall={() => onNavigate("hall")} onOpenLayout={() => onNavigate("layout")} />;
  }
  const choosing = canChoose && page === "choose";
  return <InternationalizationProvider locale={language} overrides={{ "@astryx.dialog.close": t("common.close") }}>
    <Dialog className="connection-dialog" isOpen onOpenChange={change} maxHeight="90dvh" width={680} purpose="form">
      <DialogHeader title={t("connection.title")} onOpenChange={change} hasDivider />
      <div className="connection-center" data-connection-center="">
        <div className="connection-row">
          <strong>{modeName(summary, t)}</strong>
          <Badge variant={waiting ? "neutral" : tone} label={t(waiting ? "connection.checking" : `connection.${link}`)} />
        </div>
        {configured && configured !== mode && <Banner status="warning" title={t("connection.configured", { mode: t(`settings.runtimeMode.${configured}`) })} />}
        {problem && <Banner status="warning" title={t(problem)} />}
        {feedback && <Banner status={busy ? "info" : "warning"} title={t(feedback)} />}
        {route === "resume" && !waiting && !resumed && <Banner status="warning" title={t("connection.unexpected")} />}
        {!waiting && !choosing && <Card padding={4} className="connection-details">
          {mode === "mock" && <p>{t("connection.demoHelp")}</p>}
          {mode === "ma2" && <p>{t("wizard.step2.deskShow")} · {show?.name || "—"}</p>}
          <p>{t("wizard.step2.localPlan")} · {state.config?.show || "—"}</p>
          {mode === "artnet" && <>
            <p>{summary.protocol || "—"} · {state.status.artnet?.host || "—"}</p>
            {summary.input && <p>{t(`connection.${summary.input}`)}</p>}
            {state.status.artnet?.error && <p>{String(state.status.artnet.error)}</p>}
          </>}
          {summary.planPending && <Banner status="warning" title={t("connection.planPending")} />}
          {block && <Banner status="warning" title={errorMessage(block, t)} />}
          {writeBlock && writeBlock.code !== block?.code && <Banner status="warning" title={t("connection.recordBlocked")} description={errorMessage(writeBlock, t)} />}
        </Card>}
        {live ? <Banner status="info" title={t("desk.holdToExitLive")} /> : <>
          {!isLocal && <Banner status="info" title={t("settings.runtimeModeLocalOnly")} />}
          {choosing && <ModeSwitcherCard choose onContinue={() => { selectMode(mode); setRoute("guide"); }} />}
          <div className="connection-row">
            {!choosing && !waiting && <Button variant="primary" isDisabled={busy} label={t(`connection.next.${next}`)} onClick={branch} />}
            {canChoose && <Button variant="secondary" isDisabled={busy}
              label={t(choosing ? "connection.summary" : "connection.change")} onClick={choosing ? back : () => setRoute("choose")} />}
            {(problem || feedback || waiting) && (next !== "refresh" || waiting || choosing) &&
              <Button variant="secondary" isDisabled={loading || busy} label={t("connection.next.refresh")} onClick={refresh} />}
          </div>
          {!choosing && !waiting && mode === "ma2" && next === "hall" &&
            <Button variant="ghost" label={t("connection.next.login")} onClick={() => setRoute("guide")} />}
        </>}
      </div>
    </Dialog>
  </InternationalizationProvider>;
}
