import React, { useContext, useRef, useState } from "react";
import { Badge } from "@astryxdesign/core/Badge";
import { Banner } from "@astryxdesign/core/Banner";
import { Button } from "@astryxdesign/core/Button";
import { Card } from "@astryxdesign/core/Card";
import { importArtNetShow, loadArtNetDemoShow, OpenShowHubContext } from "./ArtNetSettings.jsx";
import { isArtNetDriver } from "./client.mjs";
import { useLanguage } from "./Language.jsx";

export { OpenShowHubContext } from "./ArtNetSettings.jsx";

export function showArtNetEmptyHall(state, fixtures, editing, draftIds) {
  return isArtNetDriver(state.status) && Boolean(state.config)
    && fixtures.length === 0 && !editing && draftIds === undefined;
}

export default function ArtNetEmptyHall({ onOpenConnection, onOpenGuide, onOpenShowHub }) {
  const { t } = useLanguage();
  const openFromApp = useContext(OpenShowHubContext);
  const openShowHub = onOpenShowHub ?? openFromApp;
  const connect = onOpenGuide || onOpenConnection;
  const fileInput = useRef(null);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState("");

  if (!connect && !openShowHub) {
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

  function handleImport(event) {
    const file = event.target.files?.[0];
    event.target.value = "";
    if (!file) return;
    const failure = t("artnet.showImportError");
    runShowAction(() => importArtNetShow("auto", file, failure), failure);
  }

  return (
    <div className="artnet-empty-hall" data-artnet-empty-hall="">
      <Card variant="default" padding={4} className="artnet-empty-hall-card">
        <div className="artnet-empty-hall-heading">
          <h2>{t("artnet.emptyHallTitle")}</h2>
          <Badge variant="neutral" label="Art-Net / sACN" />
        </div>
        <p>{t("artnet.emptyHallIntro")}</p>
        <div className="artnet-empty-hall-actions">
          <Button variant="primary" label={t("artnet.emptyHallConnect")} isDisabled={busy || !connect} onClick={connect} />
          <Button
            variant="secondary"
            label={t("artnet.emptyHallDemo")}
            isDisabled={busy}
            onClick={() => {
              const failure = t("artnet.demoShowError");
              runShowAction(() => loadArtNetDemoShow(failure), failure);
            }}
          />
        </div>
        <div className="artnet-empty-hall-actions">
          <Button variant="ghost" label={t("showHub.import.emptyHall")} isDisabled={busy}
            onClick={() => openShowHub ? openShowHub("import") : fileInput.current?.click()} />
        </div>
        {!openShowHub && <input ref={fileInput} type="file" accept=".pro,.tar,.gz,.json,.luma.json"
          hidden disabled={busy} onChange={handleImport} />}
        {error && <Banner status="error" title={error} />}
      </Card>
    </div>
  );
}
