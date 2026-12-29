import React, { useCallback, useEffect, useState } from "react";
import { Badge } from "@astryxdesign/core/Badge";
import { Button } from "@astryxdesign/core/Button";
import { Card } from "@astryxdesign/core/Card";
import { Collapsible } from "@astryxdesign/core/Collapsible";
import { ErrorDetails } from "../ui.jsx";
import { useLanguage } from "../Language.jsx";
import { isArtNetDriver } from "../client.mjs";
import { DeskSniffCard, discoverArtNetNodes } from "../ArtNetSettings.jsx";

export default function DiagnosticsPanel({ state, isLocal, DiagnosticsUploadCard, ClassicFallbackTools }) {
  const { t } = useLanguage();
  const [diag, setDiag] = useState(null);
  const [logEntries, setLogEntries] = useState([]);
  const [loading, setLoading] = useState(true);
  const [loadError, setLoadError] = useState("");
  const [linkTesting, setLinkTesting] = useState(false);
  const [linkTestResult, setLinkTestResult] = useState(null);
  const [lastCheck, setLastCheck] = useState(null);
  const [discovering, setDiscovering] = useState(false);

  const refresh = useCallback(async () => {
    setLoading(true);
    setLoadError("");
    try {
      const [diagRes, logRes] = await Promise.all([
        fetch("/api/diag", { cache: "no-store" }),
        fetch("/api/log", { cache: "no-store" }),
      ]);
      if (!diagRes.ok) throw new Error(`HTTP ${diagRes.status}`);
      const diagJson = await diagRes.json();
      setDiag(diagJson);
      if (logRes.ok) {
        const logJson = await logRes.json();
        setLogEntries(Array.isArray(logJson) ? logJson.slice(0, 30) : []);
      }
    } catch (e) {
      setLoadError(e.message || String(e));
    } finally {
      setLoading(false);
    }
  }, []);

  useEffect(() => {
    refresh();
  }, [refresh]);

  async function runLinkTest() {
    if (!isLocal) return;
    setLinkTesting(true);
    try {
      const res = await fetch("/api/diag/link_test", { method: "POST" });
      if (res.status === 403) {
        throw new Error(t("settings.loopbackOnlyAction"));
      }
      const data = await res.json().catch(() => ({}));
      if (!res.ok || !data.ok) throw new Error(data.err || `HTTP ${res.status}`);
      setLinkTestResult(data);
      setLastCheck({ at: new Date(), result: t("settings.testLink") + ": OK" });
      refresh();
    } catch (e) {
      setLoadError(e.message || String(e));
      setLastCheck({ at: new Date(), result: e.message || String(e) });
    } finally {
      setLinkTesting(false);
    }
  }

  async function discover() {
    setDiscovering(true);
    try {
      const nodes = await discoverArtNetNodes(t("artnet.wizardDiscoverError"));
      setLastCheck({ at: new Date(), result: nodes.length ? t("artnet.nodesFound", { count: nodes.length }) : t("artnet.nodesNone") });
    } catch (e) {
      setLastCheck({ at: new Date(), result: e.message || String(e) });
    } finally { setDiscovering(false); }
  }

  const entries = [...(Array.isArray(diag?.errors) ? diag.errors.map(entry => ({ entry, error: true })) : []), ...logEntries.map(entry => ({ entry, error: entry.ok === false }))].sort((a, b) => String(b.entry?.t || "").localeCompare(String(a.entry?.t || ""))).slice(0, 18);
  const version = [diag?.version, state.status?.version].find(
    (value) => typeof value === "string" && !["", "unknown", "неизвестно"].includes(value.trim().toLowerCase()),
  ) || "—";
  return <>
    <div className="section-heading"><div><h2>{t("common.diagnostics")}</h2><p>{t("settings.nativeDiagnosticsHint")}</p></div><div className="diag-header-meta"><Badge variant="neutral" label={`${version} · ${diag?.ma2 || "—"}`} /></div></div>
    {lastCheck && <p role="status">{lastCheck.at.toLocaleString()} · {lastCheck.result}</p>}
    <ErrorDetails error={state.error} />{loadError && <div role="alert">{loadError}</div>}
    {isArtNetDriver(state.status) && <><DeskSniffCard /><Button size="sm" variant="secondary" label={t("artnet.discoverBtn")} isLoading={discovering} isDisabled={discovering} onClick={discover} /></>}
    <DiagnosticsUploadCard isMock={state.status?.mock === true} isLocal={isLocal} />
    <Card variant="default" padding={4} className="prep-card"><div className="prep-card-head"><h3>{t("settings.recentEvents")}</h3><Button size="sm" variant="secondary" label={t("settings.diagRefresh")} isLoading={loading} onClick={refresh} /></div>
      <ul className="diag-log-list">{entries.map(({ entry, error }, idx) => <li key={idx} className={`diag-log-item ${error ? "err" : "ok"}`}><time>{entry?.t || "—"}</time><span>{typeof entry === "string" ? entry : [entry.a, entry.msg || entry.err || (typeof entry.what === "string" ? entry.what : entry.what ? JSON.stringify(entry.what) : "")].filter(Boolean).join(" · ")}</span></li>)}</ul>
    </Card>
    <div className="settings-tools"><Collapsible trigger={t("settings.emergencyTools")} defaultIsOpen={false}>{!isArtNetDriver(state.status) && !state.status?.mock && <Button size="sm" variant="secondary" label={t("settings.testLink")} isLoading={linkTesting} isDisabled={!isLocal} onClick={runLinkTest} />}{linkTestResult && <pre>{JSON.stringify(linkTestResult, null, 2)}</pre>}<ClassicFallbackTools /></Collapsible></div>
  </>;
}

