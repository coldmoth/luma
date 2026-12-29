import React, { useRef, useState } from "react";
import { Badge } from "@astryxdesign/core/Badge";
import { Banner } from "@astryxdesign/core/Banner";
import { Button } from "@astryxdesign/core/Button";
import { Card } from "@astryxdesign/core/Card";
import { importArtNetShow, loadArtNetDemoShow } from "./ArtNetSettings.jsx";
import { isArtNetDriver } from "./client.mjs";
import { useLanguage } from "./Language.jsx";

export function showArtNetEmptyHall(state, fixtures, editing, draftIds) {
  return isArtNetDriver(state.status) && Boolean(state.config)
    && fixtures.length === 0 && !editing && draftIds === undefined;
}

export default function ArtNetEmptyHall({ onOpenFixtures, onOpenConnection, onOpenGuide }) {
  const { t } = useLanguage();
  const anzheeInput = useRef(null);
  const lumaInput = useRef(null);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState("");

  if (!onOpenGuide && !onOpenConnection && !onOpenFixtures) {
    return <div className="artnet-empty-hall" data-artnet-empty-hall="">
      <Card variant="default" padding={4} className="artnet-empty-hall-card">
        <h2>{t("artnet.emptyHallTitle")}</h2>
        <p>{t("desk.holdToExitLive")}</p>
      </Card>
    </div>;
  }

  async function runShowAction(action, failure) {
    if (busy) return;
    setBusy(true);
    setError("");
    try {
      await action();
    } catch (error) {
      setError(error.message || failure);
    } finally {
      setBusy(false);
    }
  }

  function handleImport(event, format) {
    const file = event.target.files?.[0];
    event.target.value = "";
    if (!file) return;
    const failure = t("artnet.showImportError");
    runShowAction(() => importArtNetShow(format, file, failure), failure);
  }

  return (
    <div className="artnet-empty-hall" data-artnet-empty-hall="">
      <Card variant="default" padding={4} className="artnet-empty-hall-card">
        <div className="artnet-empty-hall-heading">
          <h2>{t("artnet.emptyHallTitle")}</h2>
          <Badge variant="neutral" label="Art-Net / sACN" />
        </div>
        <p>{t("artnet.emptyHallIntro")}</p>
        <p>{t("artnet.emptyHallRoute")}</p>
        <div className="artnet-empty-hall-actions">
          {onOpenGuide && (
            <Button variant="primary" label={t("artnet.wizardTitle")} isDisabled={busy} onClick={onOpenGuide} />
          )}
          <Button
            variant={onOpenGuide ? "secondary" : "primary"}
            label={t("artnet.loadDemoShow")}
            isDisabled={busy}
            onClick={() => {
              const failure = t("artnet.demoShowError");
              runShowAction(() => loadArtNetDemoShow(failure), failure);
            }}
          />
          <Button variant="secondary" label={t("artnet.importAnzheeBtn")} isDisabled={busy} onClick={() => anzheeInput.current?.click()} />
          <Button variant="secondary" label={t("artnet.importLumaBtn")} isDisabled={busy} onClick={() => lumaInput.current?.click()} />
        </div>
        <div className="artnet-empty-hall-actions">
          <Button variant="ghost" label={t("artnet.emptyHallAddFixtures")} isDisabled={busy} onClick={onOpenFixtures} />
          <Button variant="ghost" label={t("artnet.emptyHallConnection")} isDisabled={busy} onClick={onOpenConnection} />
        </div>
        <input ref={anzheeInput} type="file" accept=".pro,.tar,.gz" hidden disabled={busy} onChange={(event) => handleImport(event, "anzhee")} />
        <input ref={lumaInput} type="file" accept=".json,.luma.json" hidden disabled={busy} onChange={(event) => handleImport(event, "luma")} />
        {error && <Banner status="error" title={error} />}
      </Card>
    </div>
  );
}
