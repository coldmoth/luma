import React, { useCallback, useEffect, useState } from "react";
import { Badge } from "@astryxdesign/core/Badge";
import { Banner } from "@astryxdesign/core/Banner";
import { Button } from "@astryxdesign/core/Button";
import { Card } from "@astryxdesign/core/Card";
import { Collapsible } from "@astryxdesign/core/Collapsible";
import { InternationalizationProvider } from "@astryxdesign/core/i18n";
import { NumberInput } from "@astryxdesign/core/NumberInput";
import { SegmentedControl, SegmentedControlItem } from "@astryxdesign/core/SegmentedControl";
import { Switch } from "@astryxdesign/core/Switch";
import { TextInput } from "@astryxdesign/core/TextInput";
import { Icon } from "./Icons.jsx";
import { useLanguage } from "./Language.jsx";
import { qrSvgPath } from "./qr.mjs";

async function postJson(url, payload, failure, headers = {}) {
  const res = await fetch(url, {
    method: "POST",
    headers: { "Content-Type": "application/json", ...headers },
    body: JSON.stringify(payload),
  });
  const data = await res.json().catch(() => ({}));
  if (!res.ok || data.ok === false) throw new Error(data.detail || data.err || failure);
  return data;
}

function reportId() {
  if (globalThis.crypto?.randomUUID) return globalThis.crypto.randomUUID();
  // Browsers on HTTP LAN addresses expose getRandomValues but not randomUUID.
  const bytes = globalThis.crypto.getRandomValues(new Uint8Array(16));
  bytes[6] = (bytes[6] & 0x0f) | 0x40;
  bytes[8] = (bytes[8] & 0x3f) | 0x80;
  const hex = Array.from(bytes, (byte) => byte.toString(16).padStart(2, "0")).join("");
  return [hex.slice(0, 8), hex.slice(8, 12), hex.slice(12, 16), hex.slice(16, 20), hex.slice(20)].join("-");
}

function uploadPending(upload) {
  return ["queued", "pending", "accepted", "prepared"].includes(upload?.state);
}

function DeskDiagnostics({ t }) {
  const [capture, setCapture] = useState(null);
  const [capturing, setCapturing] = useState(false);
  const [captureError, setCaptureError] = useState("");
  const [note, setNote] = useState("");
  const [upload, setUpload] = useState(null);
  const [uploadError, setUploadError] = useState("");
  const [sending, setSending] = useState(false);

  useEffect(() => {
    if (sending) return;
    const controller = new AbortController();
    async function refreshUpload() {
      try {
        const res = await fetch("/api/diag/upload", { cache: "no-store", signal: controller.signal });
        const data = await res.json();
        if (controller.signal.aborted) return;
        if (!res.ok || data.ok === false) throw new Error();
        setUpload(data);
      } catch {
        if (!controller.signal.aborted) setUploadError((error) => error || t("artnet.diagStatusError"));
      }
    }
    // Let the POST receipt render before re-reading the server after a submission.
    const timer = uploadPending(upload) ? setTimeout(refreshUpload, 2500) : undefined;
    if (!upload) refreshUpload();
    return () => {
      controller.abort();
      clearTimeout(timer);
    };
  }, [sending, t, upload]);

  async function sniff() {
    setCapturing(true);
    setCapture(null);
    setCaptureError("");
    try {
      const data = await postJson("/api/artnet/sniff", { seconds: 4 }, t("artnet.sniffError"));
      setCapture(data.sniff ?? data);
    } catch (error) {
      setCaptureError(error.message || t("artnet.sniffError"));
    } finally {
      setCapturing(false);
    }
  }

  async function sendReport(event) {
    event.preventDefault();
    if (sending) return;
    setSending(true);
    setUploadError("");
    try {
      const data = await postJson("/api/diag/queue", {
        report_id: reportId(), description: note.trim(),
      }, t("artnet.diagSendError"), { "X-Diag-Upload": "1" });
      setUpload(data);
    } catch (error) {
      setUploadError(error.message || t("artnet.diagSendError"));
    } finally {
      setSending(false);
    }
  }

  const nonzero = Object.values(capture?.universes ?? {}).reduce((total, universe) => total + (universe.nonzero_count ?? 0), 0);
  const rejected = upload?.state === "rejected" || upload?.state === "error";
  const status = uploadError ||
    (rejected && t("artnet.diagRejected", { error: upload.err || upload.error || t("artnet.diagSendError") })) ||
    (upload?.state === "sent" && t("artnet.diagSent", { number: upload.number })) ||
    (uploadPending(upload) && t("artnet.diagQueued"));

  return (
    <Card variant="default" padding={4} className="prep-card" data-artnet-diagnostics-card="">
      <h3>{t("artnet.diagTitle")}</h3>
      <Button size="sm" label={t("artnet.sniffButton")} isLoading={capturing} isDisabled={capturing} onClick={sniff} />
      {captureError && <Banner status="error" title={captureError} />}
      {capture?.errors?.length > 0 && <Banner status="warning" title={t("artnet.sniffInputError", { error: capture.errors.join(", ") })} />}
      {capture && (
        <div aria-live="polite">
          <p>{capture.packets || capture.errors?.length
            ? t("artnet.sniffResult", { packets: capture.packets, channels: nonzero })
            : t("artnet.sniffEmpty")}</p>
          {capture.sources?.length > 0 && <ul className="artnet-sniff-sources">
            {capture.sources.map(({ ip, protocol, universes }) => (
              <li key={JSON.stringify([ip, protocol])}>
                {t("artnet.sniffSource", { ip, protocol, universes: universes.join(", ") })}
              </li>
            ))}
          </ul>}
        </div>
      )}
      <form className="artnet-save-row" onSubmit={sendReport}>
        <TextInput label={t("artnet.diagNote")} value={note} onChange={setNote} isDisabled={sending} />
        <Button size="sm" type="submit" label={t("artnet.diagSend")} isLoading={sending} isDisabled={sending} />
      </form>
      {status && <Banner status={uploadError || rejected ? "error" : upload?.state === "sent" ? "success" : "info"} title={status} />}
    </Card>
  );
}

export default function ArtNetSettings({ state, section = "all" }) {
  const { t, language } = useLanguage();
  const artnet = state.status?.artnet || {};
  const merge = artnet.merge_in || {};

  const [host, setHost] = useState(() => artnet.host || "127.0.0.1");
  const [protocol, setProtocol] = useState(() => artnet.protocol || "artnet");
  const [universeOffset, setUniverseOffset] = useState(() => Number(artnet.universe_offset || 0));
  const [mergeMode, setMergeMode] = useState(() => merge.mode || "htp");
  const [mergePort, setMergePort] = useState(() => Number(merge.listen_port || 6454));
  const [mergeFilter, setMergeFilter] = useState(() => merge.source_filter || "");

  const [nodes, setNodes] = useState(() => artnet.nodes || []);
  const [discovering, setDiscovering] = useState(false);
  const [savingNet, setSavingNet] = useState(false);
  const [notice, setNotice] = useState("");
  const [err, setErr] = useState("");

  const [networkInfo, setNetworkInfo] = useState(null);
  const [selectedUrlIdx, setSelectedUrlIdx] = useState(0);
  const [copied, setCopied] = useState(false);

  const [shows, setShows] = useState([]);
  const [newShowName, setNewShowName] = useState("");
  const [saveName, setSaveName] = useState(() => state.config?.show || "");
  const [busyShow, setBusyShow] = useState(false);

  const isOffline = artnet.dry_run === true;
  const mergeEnabled = merge.enabled === true;

  useEffect(() => {
    if (artnet.host) setHost(artnet.host);
    if (artnet.protocol) setProtocol(artnet.protocol);
    if (Number.isInteger(artnet.universe_offset)) setUniverseOffset(artnet.universe_offset);
    if (Array.isArray(artnet.nodes) && artnet.nodes.length) setNodes(artnet.nodes);
  }, [artnet.host, artnet.protocol, artnet.universe_offset, artnet.nodes]);

  useEffect(() => {
    if (merge.mode) setMergeMode(merge.mode);
    if (Number.isInteger(merge.listen_port)) setMergePort(merge.listen_port);
    if (typeof merge.source_filter === "string") setMergeFilter(merge.source_filter);
  }, [merge.mode, merge.listen_port, merge.source_filter]);

  useEffect(() => {
    if (state.config?.show) setSaveName(state.config.show);
  }, [state.config?.show]);

  const refreshNetwork = useCallback(async () => {
    try {
      const res = await fetch("/api/artnet/network");
      if (res.ok) setNetworkInfo(await res.json());
    } catch {
      /* ignore */
    }
  }, []);

  const refreshShows = useCallback(async () => {
    try {
      const res = await fetch("/api/artnet/shows");
      if (res.ok) {
        const data = await res.json();
        setShows(Array.isArray(data.shows) ? data.shows : []);
      }
    } catch {
      /* ignore */
    }
  }, []);

  useEffect(() => {
    refreshNetwork();
    refreshShows();
  }, [refreshNetwork, refreshShows]);

  async function postConfig(payload, successMsg) {
    setSavingNet(true);
    setErr("");
    setNotice("");
    try {
      const res = await fetch("/api/artnet/config", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify(payload),
      });
      const data = await res.json().catch(() => ({}));
      if (!res.ok) throw new Error(data.detail || data.err || res.statusText);
      if (successMsg) setNotice(successMsg);
    } catch (e) {
      setErr(e.message || String(e));
    } finally {
      setSavingNet(false);
    }
  }

  async function toggleLiveMode(liveEnabled) {
    await postConfig(
      { dry_run: !liveEnabled },
      liveEnabled ? t("artnet.switchedLive") : t("artnet.switchedOffline"),
    );
  }

  async function saveNetworkConfig() {
    await postConfig(
      {
        host: host.trim(),
        protocol,
        universe_offset: Number(universeOffset) || 0,
      },
      t("artnet.configSaved"),
    );
  }

  async function toggleMerge(enabled) {
    await postConfig(
      {
        merge_in: {
          enabled,
          mode: mergeMode,
          listen_port: Number(mergePort) || 6454,
          source_filter: mergeFilter.trim(),
        },
      },
      enabled ? t("artnet.mergeEnabledNotice") : t("artnet.mergeDisabledNotice"),
    );
  }

  async function saveMergeConfig() {
    await postConfig(
      {
        merge_in: {
          enabled: mergeEnabled,
          mode: mergeMode,
          listen_port: Number(mergePort) || 6454,
          source_filter: mergeFilter.trim(),
        },
      },
      t("artnet.mergeSaved"),
    );
  }

  async function runDiscover() {
    setDiscovering(true);
    setErr("");
    setNotice("");
    try {
      const res = await fetch("/api/artnet/discover?force=1", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ force: true }),
      });
      const data = await res.json().catch(() => ({}));
      if (!res.ok) throw new Error(data.detail || res.statusText);
      const found = Array.isArray(data.nodes) ? data.nodes : [];
      setNodes(found);
      setNotice(
        found.length
          ? t("artnet.nodesFound", { count: found.length })
          : t("artnet.nodesNone"),
      );
    } catch (e) {
      setErr(e.message || String(e));
    } finally {
      setDiscovering(false);
    }
  }

  async function uploadAnzheePro(file) {
    if (!file) return;
    setBusyShow(true);
    setErr("");
    setNotice("");
    try {
      const res = await fetch(
        `/api/artnet/shows/import-anzhee?name=${encodeURIComponent(file.name)}`,
        { method: "POST", body: file },
      );
      const data = await res.json().catch(() => ({}));
      if (!res.ok) throw new Error(data.detail || res.statusText);
      setShows(Array.isArray(data.shows) ? data.shows : []);
      setNotice(
        t("artnet.importSuccess", {
          name: data.current,
          fixtures: data.fixtures,
          scenes: data.scenes,
        }),
      );
    } catch (e) {
      setErr(e.message || String(e));
    } finally {
      setBusyShow(false);
    }
  }

  async function uploadLumaJson(file) {
    if (!file) return;
    setBusyShow(true);
    setErr("");
    setNotice("");
    try {
      const res = await fetch(
        `/api/artnet/shows/import-luma?name=${encodeURIComponent(file.name)}`,
        { method: "POST", body: file },
      );
      const data = await res.json().catch(() => ({}));
      if (!res.ok) throw new Error(data.detail || res.statusText);
      setShows(Array.isArray(data.shows) ? data.shows : []);
      setNotice(
        t("artnet.importSuccess", {
          name: data.current,
          fixtures: data.fixtures,
          scenes: data.scenes,
        }),
      );
    } catch (e) {
      setErr(e.message || String(e));
    } finally {
      setBusyShow(false);
    }
  }

  async function createEmptyShow(event) {
    event.preventDefault();
    const name = newShowName.trim();
    if (busyShow || !name) return;
    setErr("");
    setNotice("");
    const libraryName = name.replace(/\.(?:luma\.json|json|pro)$/, "").trim().toLowerCase();
    if (shows.some((show) => show.name.toLowerCase() === libraryName)) {
      setErr(t("artnet.showNameTaken", { name }));
      return;
    }
    setBusyShow(true);
    try {
      const data = await postJson("/api/artnet/shows/new", { name }, t("artnet.showCreateError"));
      if (Array.isArray(data.shows)) setShows(data.shows);
      else await refreshShows();
      setNewShowName("");
      setNotice(t("artnet.showCreated", { name: data.current || data.name || name }));
    } catch (error) {
      setErr(error.message || t("artnet.showCreateError"));
    } finally {
      setBusyShow(false);
    }
  }

  async function saveShowToLibrary() {
    setBusyShow(true);
    setErr("");
    setNotice("");
    try {
      const res = await fetch("/api/artnet/shows/save", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ name: saveName.trim() || state.config?.show }),
      });
      const data = await res.json().catch(() => ({}));
      if (!res.ok) throw new Error(data.detail || res.statusText);
      setShows(Array.isArray(data.shows) ? data.shows : []);
      setNotice(t("artnet.showSaved", { name: data.name }));
    } catch (e) {
      setErr(e.message || String(e));
    } finally {
      setBusyShow(false);
    }
  }

  async function switchShow(name) {
    setBusyShow(true);
    setErr("");
    setNotice("");
    try {
      const res = await fetch("/api/artnet/shows/switch", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ name }),
      });
      const data = await res.json().catch(() => ({}));
      if (!res.ok) throw new Error(data.detail || res.statusText);
      setShows(Array.isArray(data.shows) ? data.shows : []);
      setNotice(t("artnet.showLoaded", { name: data.current }));
    } catch (e) {
      setErr(e.message || String(e));
    } finally {
      setBusyShow(false);
    }
  }

  async function deleteShow(name) {
    setBusyShow(true);
    setErr("");
    setNotice("");
    try {
      const res = await fetch(`/api/artnet/shows/${encodeURIComponent(name)}`, {
        method: "DELETE",
      });
      const data = await res.json().catch(() => ({}));
      if (!res.ok) throw new Error(data.detail || res.statusText);
      setShows(Array.isArray(data.shows) ? data.shows : []);
    } catch (e) {
      setErr(e.message || String(e));
    } finally {
      setBusyShow(false);
    }
  }

  const urls = networkInfo?.urls?.length ? networkInfo.urls : (networkInfo?.primary_url ? [networkInfo.primary_url] : [globalThis.window?.location.href]);
  const qrUrl = urls[selectedUrlIdx] || urls[0];
  let qr = null;
  try {
    if (qrUrl) qr = qrSvgPath(qrUrl);
  } catch {
    qr = null;
  }

  const showNetworkSection = section === "all" || section === "connection";
  const showShowsSection = section === "all" || section === "shows";

  return (
    <InternationalizationProvider locale={language === "ru" ? "ru-RU" : "en-US"}>
      <section className="artnet-settings" data-artnet-settings="">
        {notice && <Banner status="success" title={notice} />}
        {err && <Banner status="error" title={err} />}
        {artnet.error && <Banner status="error" title={`${t("artnet.outputError")}: ${artnet.error}`} />}

        {showNetworkSection && (
          <>
            <Card variant="default" padding={4} className="prep-card" data-artnet-mode-card="">
              <div className="artnet-card-head">
                <div>
                  <h3>{t("artnet.outputModeTitle")}</h3>
                  <p className="muted">{t("artnet.outputModeHint")}</p>
                </div>
                <Badge
                  variant={isOffline ? "warning" : "success"}
                  label={isOffline ? t("artnet.badgeOffline") : t("artnet.badgeLive")}
                />
              </div>
              <Switch
                label={isOffline ? t("artnet.switchToLive") : t("artnet.liveActiveLabel")}
                value={!isOffline}
                isDisabled={savingNet}
                onChange={toggleLiveMode}
              />
              <Banner
                status={isOffline ? "info" : "warning"}
                title={
                  isOffline
                    ? t("artnet.offlineBanner")
                    : t("artnet.liveBanner", { host: artnet.host || host, protocol: String(artnet.protocol || protocol).toUpperCase() })
                }
              />
            </Card>

            <Card variant="default" padding={4} className="prep-card" data-artnet-network-card="">
              <div className="artnet-card-head">
                <h3>{t("artnet.networkTitle")}</h3>
                <Button
                  size="sm"
                  variant="secondary"
                  label={discovering ? t("artnet.discovering") : t("artnet.discoverBtn")}
                  isDisabled={discovering}
                  onClick={runDiscover}
                />
              </div>

              {nodes.length > 0 && (
                <div className="artnet-nodes-list" data-artnet-nodes="">
                  {nodes.map((node) => (
                    <button
                      key={`${node.ip}-${node.bind_index}`}
                      type="button"
                      className={`artnet-node-item ${host === node.ip ? "active" : ""}`}
                      onClick={() => setHost(node.ip)}
                    >
                      <strong>{node.short_name || node.long_name || "Art-Net Node"}</strong>
                      <code>{node.ip}</code>
                      {node.long_name && node.long_name !== node.short_name && <small>{node.long_name}</small>}
                    </button>
                  ))}
                </div>
              )}

              <div className="artnet-form-grid">
                <TextInput
                  label={t("artnet.targetHost")}
                  value={host}
                  placeholder="192.168.1.255"
                  onChange={setHost}
                />
                <NumberInput
                  label={t("artnet.universeOffset")}
                  value={universeOffset}
                  min={-16}
                  max={32767}
                  step={1}
                  onChange={(v) => { if (typeof v === "number") setUniverseOffset(v); }}
                />
              </div>

              <SegmentedControl label={t("artnet.protocolLabel")} value={protocol} onChange={setProtocol}>
                <SegmentedControlItem value="artnet" label="Art-Net" />
                <SegmentedControlItem value="sacn" label="sACN" />
                <SegmentedControlItem value="both" label={t("artnet.protocolBoth")} />
              </SegmentedControl>

              <div className="shows-actions-row">
                <Button
                  size="sm"
                  variant="primary"
                  label={t("artnet.applyNetwork")}
                  isDisabled={savingNet || !host.trim()}
                  onClick={saveNetworkConfig}
                />
              </div>
            </Card>

            <Card variant="default" padding={4} className="prep-card" data-artnet-merge-card="">
              <div className="artnet-card-head">
                <div>
                  <h3>{t("artnet.mergeTitle")}</h3>
                  <p className="muted">{t("artnet.mergeHint")}</p>
                </div>
                <Badge
                  variant={mergeEnabled ? (merge.active ? "success" : "info") : "neutral"}
                  label={
                    !mergeEnabled
                      ? t("artnet.mergeOff")
                      : merge.active
                        ? t("artnet.mergeReceiving", { count: merge.sources?.length || 1 })
                        : t("artnet.mergeWaiting")
                  }
                />
              </div>

              <Switch
                label={t("artnet.mergeToggle")}
                value={mergeEnabled}
                isDisabled={savingNet}
                onChange={toggleMerge}
              />

              {merge.error && <Banner status="error" title={merge.error} />}

              <SegmentedControl label={t("artnet.mergeModeLabel")} value={mergeMode} onChange={setMergeMode}>
                <SegmentedControlItem value="htp" label={t("artnet.mergeHtp")} />
                <SegmentedControlItem value="ltp_luma" label={t("artnet.mergeLtpLuma")} />
                <SegmentedControlItem value="ltp_external" label={t("artnet.mergeLtpAnzhee")} />
              </SegmentedControl>

              <Collapsible trigger={t("artnet.mergeAdvanced")} defaultIsOpen={false}>
                <div className="artnet-form-grid">
                  <NumberInput
                    label={t("artnet.mergePort")}
                    value={mergePort}
                    min={1024}
                    max={65535}
                    step={1}
                    onChange={(v) => { if (typeof v === "number") setMergePort(v); }}
                  />
                  <TextInput
                    label={t("artnet.mergeSourceFilter")}
                    value={mergeFilter}
                    placeholder="192.168.1.10"
                    onChange={setMergeFilter}
                  />
                </div>
              </Collapsible>

              {mergeEnabled && (
                <p className="muted">
                  {t("artnet.mergeStats", {
                    packets: merge.packets_received || 0,
                    sources: (merge.sources || []).join(", ") || "—",
                  })}
                </p>
              )}

              <div className="shows-actions-row">
                <Button
                  size="sm"
                  variant="secondary"
                  label={t("artnet.applyMerge")}
                  isDisabled={savingNet}
                  onClick={saveMergeConfig}
                />
              </div>
            </Card>

            <Card variant="default" padding={4} className="prep-card" data-artnet-qr-card="">
              <h3>{t("settings.qrTitle")}</h3>
              <p className="muted">{t("artnet.qrHint")}</p>
              {qrUrl && (
                <div className="qr-access-grid">
                  {qr && (
                    <svg
                      className="qr-plate"
                      viewBox={`${-4} ${-4} ${qr.size + 8} ${qr.size + 8}`}
                      shapeRendering="crispEdges"
                      aria-label={t("settings.qrTitle")}
                    >
                      <rect x="-4" y="-4" width={qr.size + 8} height={qr.size + 8} fill="white" />
                      <path d={qr.d} fill="black" />
                    </svg>
                  )}
                  <div>
                    <div className="qr-url-row">
                      <code>{qrUrl}</code>
                      <Button
                        size="sm"
                        variant="secondary"
                        label={copied ? t("settings.qrCopied") : t("settings.qrCopy")}
                        onClick={async () => {
                          try {
                            await navigator.clipboard.writeText(qrUrl);
                            setCopied(true);
                          } catch {
                            setCopied(false);
                          }
                        }}
                      />
                    </div>
                    {urls.length > 1 && (
                      <div className="qr-url-pills">
                        {urls.map((item, idx) => (
                          <button
                            key={item}
                            type="button"
                            aria-pressed={idx === selectedUrlIdx}
                            onClick={() => { setSelectedUrlIdx(idx); setCopied(false); }}
                          >
                            {item}
                          </button>
                        ))}
                      </div>
                    )}
                  </div>
                </div>
              )}
            </Card>
            <DeskDiagnostics t={t} />
          </>
        )}

        {showShowsSection && (
          <Card variant="default" padding={4} className="prep-card" data-artnet-shows-card="">
            <div className="artnet-card-head">
              <div>
                <h3><Icon name="check" size={16} /> {t("artnet.showsTitle")}</h3>
                <p className="muted">
                  {t("artnet.showsSummary", {
                    show: state.config?.show || "—",
                    fixtures: (state.config?.fixtures || []).length,
                    scenes: (state.config?.scenes || []).length,
                  })}
                </p>
              </div>
              <Button size="sm" variant="ghost" label={t("settings.showsRefresh")} onClick={refreshShows} />
            </div>

            <form className="artnet-save-row" onSubmit={createEmptyShow}>
              <TextInput label={t("artnet.newShowName")} value={newShowName} onChange={setNewShowName} isDisabled={busyShow} />
              <Button size="sm" type="submit" label={t("artnet.createShow")} isDisabled={busyShow || !newShowName.trim()} />
            </form>

            <div className="artnet-upload-row">
              <label className="show-upload-label artnet-file-btn">
                <span>{t("artnet.importAnzheeBtn")}</span>
                <input
                  type="file"
                  accept=".pro,.tar,.gz"
                  disabled={busyShow}
                  onChange={(e) => {
                    const file = e.target.files?.[0];
                    if (file) uploadAnzheePro(file);
                    e.target.value = "";
                  }}
                />
              </label>

              <label className="show-upload-label artnet-file-btn">
                <span>{t("artnet.importLumaBtn")}</span>
                <input
                  type="file"
                  accept=".json,.luma.json"
                  disabled={busyShow}
                  onChange={(e) => {
                    const file = e.target.files?.[0];
                    if (file) uploadLumaJson(file);
                    e.target.value = "";
                  }}
                />
              </label>

              <a
                className="artnet-export-link"
                href="/api/artnet/shows/export"
                download={`${state.config?.show || "show"}.luma.json`}
              >
                {t("artnet.exportLumaBtn")}
              </a>
            </div>

            <div className="artnet-save-row">
              <TextInput
                label={t("artnet.saveShowName")}
                value={saveName}
                onChange={setSaveName}
              />
              <Button
                size="sm"
                variant="primary"
                label={t("artnet.saveShowBtn")}
                isDisabled={busyShow || !saveName.trim()}
                onClick={saveShowToLibrary}
              />
            </div>

            <div className="shows-list">
              {shows.length === 0 ? (
                <p className="muted">{t("artnet.showsEmpty")}</p>
              ) : (
                shows.map((item) => {
                  const isActive = item.name === state.config?.show;
                  return (
                    <div className={`show-row ${isActive ? "is-active" : ""}`} key={item.name}>
                      <div className="show-row-meta">
                        <strong>{item.name}</strong>
                        {isActive && <Badge variant="success" label={t("settings.showsActive")} />}
                        <Badge variant="neutral" label={`${item.fixtures} fix · ${item.scenes} sc`} />
                      </div>
                      <div className="show-row-actions">
                        {!isActive && (
                          <Button
                            size="sm"
                            variant="secondary"
                            label={t("settings.showsLoad")}
                            isDisabled={busyShow}
                            onClick={() => switchShow(item.name)}
                          />
                        )}
                        {!isActive && (
                          <Button
                            size="sm"
                            variant="destructive"
                            label={t("common.delete")}
                            isDisabled={busyShow}
                            onClick={() => deleteShow(item.name)}
                          />
                        )}
                      </div>
                    </div>
                  );
                })
              )}
            </div>
          </Card>
        )}
      </section>
    </InternationalizationProvider>
  );
}
