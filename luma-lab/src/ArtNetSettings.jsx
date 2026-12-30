import React, { createContext, useCallback, useContext, useEffect, useRef, useState } from "react";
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
import ModeSwitcherCard from "./ModeSwitcherCard.jsx";
import { networkDraft } from "./connection/networkDraft.mjs";
import { connectionStatus, protocolName } from "./connection/status.mjs";
import { RuntimeContext } from "./connection/useRuntimeMode.jsx";
import { bridge } from "./client.mjs";
import { ShowCategories, ShowExportItems } from "./ShowTransferOptions.jsx";
import { SHOW_CATEGORIES, showImportUrl, showExportSelection, showDownloadFilename } from "./showTransfer.mjs";
import "./shows/shows.css";

const LOCAL_HOSTNAMES = new Set(["localhost", "127.0.0.1", "[::1]", "::1"]);
const DEFAULT_SHOW_FORMATS = [
  { id: "luma", label: "LUMA (.luma.json)", extensions: [".luma.json", ".json"], can_import: true, can_export: true, export_available: true, export_reason: null },
  { id: "anzhee", label: "Anzhee Eventure (.pro)", extensions: [".pro"], can_import: true, can_export: true, export_available: true, export_reason: null },
];

export const ArtNetGuideContext = createContext(null);
export const OpenShowHubContext = createContext(null);

export { isLoopbackArtNetHost } from "./connection/networkDraft.mjs";

export function OutputSwitch({ state, draft, busy, onChange }) {
  const { t } = useLanguage();
  const { summary, busy: restarting, networkDirty } = useContext(RuntimeContext);
  const net = state.status?.artnet || {};
  const output = summary || connectionStatus(state);
  const canEnable = networkDraft(state, draft, t).canEnable && !output.mismatch && !restarting && !networkDirty;
  const enabled = net.dry_run === false;
  return <>
    <p>{protocolName(net.protocol) || "—"} · {net.host || "—"}</p>
    <Switch label={t(enabled ? "artnet.liveActiveLabel" : "artnet.switchToLive")}
      value={enabled} isDisabled={busy || (!enabled && !canEnable)}
      onChange={value => {
        if (value && (!canEnable || !networkDraft(bridge.state, draft, t).canEnable)) return;
        onChange(value);
      }} />
    {typeof net.dry_run !== "boolean" &&
      <Button variant="secondary" label={t("connection.disable")} isDisabled={busy} onClick={() => onChange(false)} />}
  </>;
}

export function selectArtNetQrUrls(networkInfo) {
  const loopbackOnly = Boolean(networkInfo?.loopback_only);
  if (!networkInfo || loopbackOnly) return { loopbackOnly, urls: [] };

  const urls = Array.isArray(networkInfo.urls) ? networkInfo.urls.filter(Boolean) : [];
  if (!urls.length && networkInfo.primary_url) {
    try {
      const { protocol, hostname } = new URL(networkInfo.primary_url);
      if ((protocol === "http:" || protocol === "https:")
        && !LOCAL_HOSTNAMES.has(hostname) && !hostname.startsWith("127.") && hostname !== "localhost.") {
        urls.push(networkInfo.primary_url);
      }
    } catch {
      // An invalid address cannot be opened from the tablet.
    }
  }
  return { loopbackOnly, urls };
}

async function postJson(url, payload, failure) {
  const res = await fetch(url, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify(payload),
  });
  const data = await res.json().catch(() => ({}));
  if (!res.ok || data.ok === false) throw new Error(data.detail || data.err || failure);
  return data;
}

export function saveArtNetConfig(payload, failure) {
  return postJson("/api/artnet/config", payload, failure);
}

export async function discoverArtNetNodes(failure) {
  const data = await postJson("/api/artnet/discover", { force: true }, failure);
  return Array.isArray(data.nodes) ? data.nodes : [];
}

export function loadArtNetDemoShow(failure) {
  return postJson("/api/artnet/shows/demo", {}, failure);
}

export function openArtNetShowsFolder(failure) {
  return postJson("/api/artnet/shows/open-folder", {}, failure);
}

export async function deleteArtNetShow(name, failure) {
  const res = await fetch(`/api/artnet/shows/${encodeURIComponent(name)}`, { method: "DELETE" });
  const data = await res.json().catch(() => ({}));
  if (!res.ok) throw new Error(data.detail || failure);
  return data;
}

export function ShowsFolderRow({ showsDir, canOpenFolder, busy, onOpen, t }) {
  if (!showsDir && !canOpenFolder) return null;
  return <div className="shows-folder-row">
    {showsDir && <code>{showsDir}</code>}
    {canOpenFolder && <Button size="sm" variant="secondary" label={t("showHub.shows.openFolder")}
      isDisabled={busy} onClick={onOpen} />}
  </div>;
}

export function SavedShowActions({ loadLabel, busy, onLoad, onDelete, t }) {
  const [confirming, setConfirming] = useState(false);
  const deleteButton = useRef(null);
  const cancelButton = useRef(null);
  const restoreFocus = useRef(false);

  useEffect(() => {
    if (confirming) cancelButton.current?.focus();
    else if (restoreFocus.current) {
      deleteButton.current?.focus();
      restoreFocus.current = false;
    }
  }, [confirming]);

  return <div className="saved-show-actions">
    <div data-visible={!confirming}>
      <Button size="sm" variant="secondary" label={loadLabel} isDisabled={busy} onClick={onLoad} />
      <Button ref={deleteButton} size="sm" variant="destructive" label={t("common.delete")}
        isDisabled={busy} onClick={() => setConfirming(true)} />
    </div>
    <div data-visible={confirming}>
      <Button ref={cancelButton} size="sm" variant="secondary" label={t("common.cancel")}
        isDisabled={busy} onClick={() => {
          restoreFocus.current = true;
          setConfirming(false);
        }} />
      <Button size="sm" variant="destructive" label={t("showHub.shows.confirmDelete")}
        isDisabled={busy} onClick={onDelete} />
    </div>
  </div>;
}

export async function importArtNetShow(format = "auto", file, failure, selection) {
  if (typeof format === "object" && format !== null) {
    failure = file;
    file = format;
    format = "auto";
  }
  const res = await fetch(
    showImportUrl(format, file.name, selection),
    { method: "POST", body: file },
  );
  const data = await res.json().catch(() => ({}));
  if (!res.ok || data.ok === false) throw new Error(data.detail || data.err || failure);
  return data;
}

export async function fetchArtNetShowFormats(failure) {
  try {
    const res = await fetch("/api/artnet/shows/formats");
    const data = await res.json();
    if (!res.ok || !Array.isArray(data?.formats)) throw new Error(failure);
    return data.formats;
  } catch {
    return DEFAULT_SHOW_FORMATS;
  }
}

export async function previewArtNetShowExport(format, failure, selection = {}) {
  const res = await fetch(`/api/artnet/shows/export/preview?format=${encodeURIComponent(format)}`, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify(selection),
  });
  const data = await res.json().catch(() => null);
  if (!res.ok || typeof data?.available !== "boolean" || (data.ok === false && data.available)) {
    throw new Error(data?.detail || data?.err || data?.reason || failure);
  }
  return data;
}

export function formatExportSlot(item, t) {
  if (item?.page == null || item.fader == null) return "";
  return t("artnet.showExport.slot", { page: item.page, fader: item.fader });
}

function exportUnavailableMessage(reason, t) {
  return t(reason === "empty_patch" ? "artnet.showExport.emptyPatch" : "artnet.showExport.unavailable");
}

function ShowExportReport({ report, t }) {
  const { updated = [], added = [], skipped = [], warnings = [], target_page: targetPage } = report;
  const placements = [
    { key: "updated", items: updated },
    { key: "added", items: added },
  ];
  return (
    <Card variant="default" padding={3} className="artnet-export-report">
      <h4>{t("artnet.showExport.report")}</h4>
      {placements.map(({ key, items }) => (
        <div key={key}>
          <strong>{t(`artnet.showExport.${key}`, { count: items.length })}</strong>
          {key === "added" && items.length > 0 && targetPage != null && (
            <> · {t("artnet.showExport.page", { page: targetPage })}</>
          )}
          {items.length > 0 && (
            <ul>
              {items.map((item, index) => {
                const slot = formatExportSlot(item, t);
                return (
                  <li key={item.id ?? index}>
                    {slot && <><Badge variant="neutral" label={slot} /> · </>}
                    {item.label || item.id}
                  </li>
                );
              })}
            </ul>
          )}
        </div>
      ))}
      {skipped.length > 0 && (
        <div>
          <strong>{t("artnet.showExport.skipped", { count: skipped.length })}</strong>
          <ul>
            {skipped.map((item, index) => (
              <li key={item.id ?? index}>
                {item.label || item.id}{item.reason && <> · {item.reason}</>}
              </li>
            ))}
          </ul>
        </div>
      )}
      {warnings.length > 0 && (
        <div>
          <strong>{t("artnet.showExport.warnings")}</strong>
          <ul>{warnings.map((warning, index) => <li key={index}>{warning}</li>)}</ul>
        </div>
      )}
    </Card>
  );
}

export function DeskSniffCard({ t: translate } = {}) {
  const { t: defaultTranslate } = useLanguage();
  const t = translate ?? defaultTranslate;
  const [capture, setCapture] = useState(null);
  const [capturing, setCapturing] = useState(false);
  const [captureError, setCaptureError] = useState("");
  const [lastCheck, setLastCheck] = useState(null);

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
      setLastCheck(new Date());
      setCapturing(false);
    }
  }

  const nonzero = Object.values(capture?.universes ?? {}).reduce((total, universe) => total + (universe.nonzero_count ?? 0), 0);

  return (
    <Card variant="default" padding={4} className="prep-card" data-artnet-diagnostics-card="">
      <h3>{t("artnet.diagTitle")}</h3>
      <Button size="sm" variant="secondary" label={t("artnet.sniffButton")} isLoading={capturing} isDisabled={capturing} onClick={sniff} />
      {lastCheck && <time>{lastCheck.toLocaleString()}</time>}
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
    </Card>
  );
}

// NumberInput commits on blur or Enter. Preview plain integer edits as they are typed.
export function useUniverseOffsetDraft(offset) {
  const [draft, setDraft] = useState(null);
  const [entryError, setEntryError] = useState(null);
  const value = draft ?? offset;
  return {
    value,
    invalid: entryError != null || value < -16 || value > 32767,
    readInput(event) {
      const raw = event.target.value.trim().replace(/^−/, "-");
      setDraft(/^[+-]?\d+$/.test(raw) ? Number(raw) : null);
    },
    inputProps: {
      onBlur: () => setDraft(null),
      onEnter: () => setDraft(null),
      onEntryErrorChange: setEntryError,
    },
  };
}

export function UniverseMappingPreview({ mapping, t }) {
  return (
    <div className="muted">
      <ul>{mapping.lines.map((line) => <li key={line}>{line}</li>)}</ul>
      {mapping.outOfRange && <Banner status="warning" title={t("artnet.universeMappingInvalid")} />}
    </div>
  );
}

export default function ArtNetSettings({
  state,
  section = "all",
  onOpenGuide,
  isLocal = LOCAL_HOSTNAMES.has(globalThis.window?.location?.hostname),
  bridgeVersion = "",
}) {
  const { t, language } = useLanguage();
  const guideFromApp = useContext(ArtNetGuideContext);
  const openGuide = onOpenGuide ?? guideFromApp;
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
  const [discoveryEmpty, setDiscoveryEmpty] = useState(false);
  const [savingNet, setSavingNet] = useState(false);
  const [notice, setNotice] = useState("");
  const [err, setErr] = useState("");

  const [networkInfo, setNetworkInfo] = useState(null);

  const [shows, setShows] = useState([]);
  const [showsCurrent, setShowsCurrent] = useState("");
  const [showsDir, setShowsDir] = useState("");
  const [canOpenFolder, setCanOpenFolder] = useState(false);
  const openShowHub = useContext(OpenShowHubContext);
  const activeShow = state.config?.show;
  const importInput = useRef(null);
  const [importMode, setImportMode] = useState("replace");
  const [importInclude, setImportInclude] = useState(SHOW_CATEGORIES);
  const [exportInclude, setExportInclude] = useState(SHOW_CATEGORIES);
  const [excludedIds, setExcludedIds] = useState(() => new Set());
  useEffect(() => setExcludedIds(new Set()), [activeShow]);
  const [formatsVersion, setFormatsVersion] = useState(0);
  const [formatsSnapshot, setFormatsSnapshot] = useState(null);
  const [selectedExportFormat, setSelectedExportFormat] = useState("luma");
  const [exportResult, setExportResult] = useState(null);
  const [newShowName, setNewShowName] = useState("");
  const [saveName, setSaveName] = useState(() => state.config?.show || "");
  const [busyShow, setBusyShow] = useState(false);
  const showNetworkSection = section === "all" || section === "connection";
  const showShowsSection = section === "all" || section === "shows";
  const formatsReady = formatsSnapshot?.show === activeShow && formatsSnapshot?.version === formatsVersion;
  const exportFormats = (formatsReady ? formatsSnapshot.formats : DEFAULT_SHOW_FORMATS).filter((format) => format.can_export);
  const selectedExport = exportFormats.find((format) => format.id === selectedExportFormat) ?? exportFormats[0];
  const currentExportResult = formatsReady && exportResult?.snapshot === formatsSnapshot &&
    exportResult.format === selectedExport?.id ? exportResult : null;
  const showScenes = state.config?.scenes ?? [];
  const exportSelection = showExportSelection(exportInclude, showScenes, excludedIds);
  const exportUnavailable = (selectedExport?.available ?? selectedExport?.export_available) === false
    || currentExportResult?.preview?.available === false;

  const runtime = useContext(RuntimeContext);
  const output = runtime.summary || connectionStatus(state);
  const offsetDraft = useUniverseOffsetDraft(universeOffset);
  const draft = { host, protocol, offset: offsetDraft.value, invalid: offsetDraft.invalid,
    mergeChanged: mergeMode !== (merge.mode || "htp") || mergePort !== (merge.listen_port || 6454)
      || mergeFilter.trim() !== (merge.source_filter || "") };
  const { unsavedNetwork, mapping, invalidMapping, localHost } = networkDraft(state, draft, t);
  const mergeEnabled = merge.enabled === true;
  const setNetworkDirty = runtime.setNetworkDirty;
  useEffect(() => {
    if (!showNetworkSection || !setNetworkDirty) return;
    setNetworkDirty(!!(unsavedNetwork || invalidMapping || savingNet));
    return () => setNetworkDirty(false);
  }, [showNetworkSection, setNetworkDirty, unsavedNetwork, invalidMapping, savingNet]);

  const previousNetwork = useRef({ host: artnet.host || "127.0.0.1", protocol: artnet.protocol || "artnet", offset: artnet.universe_offset ?? 0 });
  useEffect(() => {
    const previous = previousNetwork.current;
    if (artnet.host && host === previous.host) setHost(artnet.host);
    if (artnet.protocol && protocol === previous.protocol) setProtocol(artnet.protocol);
    if (Number.isInteger(artnet.universe_offset) && universeOffset === previous.offset) setUniverseOffset(artnet.universe_offset);
    previousNetwork.current = { host: artnet.host || "127.0.0.1", protocol: artnet.protocol || "artnet", offset: artnet.universe_offset ?? 0 };
  }, [artnet.host, artnet.protocol, artnet.universe_offset]);

  useEffect(() => {
    if (Array.isArray(artnet.nodes) && artnet.nodes.length) setNodes(artnet.nodes);
  }, [artnet.nodes]);

  const previousMerge = useRef({ mode: merge.mode || "htp", port: merge.listen_port || 6454, filter: merge.source_filter || "" });
  useEffect(() => {
    const previous = previousMerge.current;
    if (merge.mode && mergeMode === previous.mode) setMergeMode(merge.mode);
    if (Number.isInteger(merge.listen_port) && mergePort === previous.port) setMergePort(merge.listen_port);
    if (typeof merge.source_filter === "string" && mergeFilter === previous.filter) setMergeFilter(merge.source_filter);
    previousMerge.current = { mode: merge.mode || "htp", port: merge.listen_port || 6454, filter: merge.source_filter || "" };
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
        setShowsCurrent(data.current || "");
        setShowsDir(data.shows_dir || "");
        setCanOpenFolder(data.can_open_folder === true);
      }
    } catch {
      /* ignore */
    }
  }, []);

  useEffect(() => {
    refreshNetwork();
    refreshShows();
  }, [refreshNetwork, refreshShows]);

  useEffect(() => {
    if (!showShowsSection) return;
    let active = true;
    fetchArtNetShowFormats().then((formats) => {
      if (active) setFormatsSnapshot({ show: activeShow, version: formatsVersion, formats });
    });
    return () => { active = false; };
  }, [activeShow, formatsVersion, showShowsSection]);

  function refreshShowFormats() {
    setFormatsVersion((version) => version + 1);
  }

  async function postConfig(payload, successMsg) {
    setSavingNet(true);
    setErr("");
    setNotice("");
    try {
      await saveArtNetConfig(payload, t("artnet.outputError"));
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
    if (invalidMapping) return;
    await postConfig(
      {
        host: host.trim(),
        protocol,
        universe_offset: offsetDraft.value,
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
    setDiscoveryEmpty(false);
    setErr("");
    setNotice("");
    try {
      const found = await discoverArtNetNodes(t("artnet.wizardDiscoverError"));
      setNodes(found);
      setDiscoveryEmpty(found.length === 0);
      if (found.length) setNotice(t("artnet.nodesFound", { count: found.length }));
    } catch (e) {
      setErr(e.message || String(e));
    } finally {
      setDiscovering(false);
    }
  }

  async function loadDemoShow() {
    if (busyShow) return;
    setBusyShow(true);
    setErr("");
    setNotice("");
    try {
      const data = await loadArtNetDemoShow(t("artnet.demoShowError"));
      refreshShowFormats();
      if (Array.isArray(data.shows)) setShows(data.shows);
      else await refreshShows();
      setNotice(t("artnet.demoShowLoaded"));
    } catch (error) {
      setErr(error.message || t("artnet.demoShowError"));
    } finally {
      setBusyShow(false);
    }
  }

  async function uploadShow(event) {
    const file = event.target.files?.[0];
    event.target.value = "";
    if (busyShow || !file) return;
    setBusyShow(true);
    setErr("");
    setNotice("");
    try {
      const data = await importArtNetShow("auto", file, t("artnet.showImportError"), {
        mode: importMode,
        include: importInclude,
      });
      refreshShowFormats();
      setExportResult(null);
      setExcludedIds(new Set());
      if (Array.isArray(data.shows)) setShows(data.shows);
      else await refreshShows();
      const counts = data.imported ?? data.counts ?? data;
      setNotice(t("artnet.showTransfer.imported", {
        name: data.current || file.name,
        fixtures: counts.patch ?? counts.fixtures ?? 0,
        groups: counts.groups ?? 0,
        scenes: counts.scenes ?? 0,
        chasers: counts.chasers ?? 0,
      }));
    } catch (e) {
      setErr(e.message || String(e));
    } finally {
      setBusyShow(false);
    }
  }

  async function exportShow() {
    if (busyShow || !formatsReady || !selectedExport || exportUnavailable || !exportInclude.length) return;
    const format = selectedExport.id;
    const failure = t("artnet.showExport.error");
    setBusyShow(true);
    setExportResult(null);
    try {
      const preview = await previewArtNetShowExport(format, failure, exportSelection);
      setExportResult({ format, snapshot: formatsSnapshot, preview });
      if (preview.available) {
        const response = await fetch(`/api/artnet/shows/export?format=${encodeURIComponent(format)}`, {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify(exportSelection),
        });
        if (!response.ok) {
          const data = await response.json().catch(() => null);
          throw new Error(data?.detail || data?.err || failure);
        }
        const url = URL.createObjectURL(await response.blob());
        const link = document.createElement("a");
        link.href = url;
        link.download = showDownloadFilename(response.headers.get("Content-Disposition"), format);
        document.body.append(link);
        link.click();
        link.remove();
        setTimeout(() => URL.revokeObjectURL(url), 1000);
      }
    } catch (error) {
      setExportResult({ format, snapshot: formatsSnapshot, error: error.message || failure });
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
      const data = await deleteArtNetShow(name, t("showHub.shows.deleteError"));
      setShows(Array.isArray(data.shows) ? data.shows : []);
    } catch (e) {
      setErr(e.message || String(e));
    } finally {
      setBusyShow(false);
    }
  }

  async function openShowsFolder() {
    setBusyShow(true);
    setErr("");
    try {
      await openArtNetShowsFolder(t("showHub.shows.openFolderError"));
    } catch (error) {
      setErr(error.message);
    } finally {
      setBusyShow(false);
    }
  }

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
                <Badge variant={output.tone} label={t(`connection.${output.link}`)} />
              </div>
              <OutputSwitch state={state} draft={draft} busy={savingNet} onChange={toggleLiveMode} />
              {localHost && <Banner status="warning" title={t("artnet.loopbackWarning")} />}
              {!localHost && unsavedNetwork && <Banner status="warning" title={t("artnet.wizardUnsavedNetwork")} />}
            </Card>

            <ModeSwitcherCard onOpen={openGuide} />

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

              {artnet.dry_run === false && unsavedNetwork && <Banner status="warning" title={t("connection.redirect")} />}
              {discoveryEmpty && <Banner status="warning" title={t("artnet.nodesNone")} description={t("artnet.nodesNoneHint")} />}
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
                <div onInput={offsetDraft.readInput}>
                  <NumberInput
                    label={t("artnet.universeOffset")}
                    value={universeOffset}
                    min={-16}
                    max={32767}
                    step={1}
                    isIntegerOnly
                    {...offsetDraft.inputProps}
                    onChange={(v) => { if (typeof v === "number") setUniverseOffset(v); }}
                  />
                </div>
              </div>

              <p className="muted">{t("artnet.universeOffsetHint")}</p>
              <UniverseMappingPreview mapping={mapping} t={t} />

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
                  isDisabled={savingNet || !host.trim() || invalidMapping}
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
                  variant={output.input === "receiving" ? "success" : "neutral"}
                  label={
                    !output.fresh ? t("connection.bridge_disconnected") : !mergeEnabled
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
              <Button
                size="sm"
                variant="ghost"
                label={t("settings.showsRefresh")}
                isDisabled={busyShow}
                onClick={() => {
                  refreshShows();
                  refreshShowFormats();
                }}
              />
            </div>

            <ShowsFolderRow showsDir={showsDir} canOpenFolder={canOpenFolder} busy={busyShow}
              onOpen={openShowsFolder} t={t} />

            <form className="artnet-save-row" onSubmit={createEmptyShow}>
              <TextInput label={t("artnet.newShowName")} value={newShowName} onChange={setNewShowName} isDisabled={busyShow} />
              <Button size="sm" type="submit" label={t("artnet.createShow")} isDisabled={busyShow || !newShowName.trim()} />
            </form>

            <div className="artnet-upload-row">
              <Button size="sm" variant="secondary" label={t("artnet.loadDemoShow")} isDisabled={busyShow} onClick={loadDemoShow} />
              {openShowHub && <Button size="sm" variant="secondary" label={t("showHub.transfer")}
                isDisabled={busyShow} onClick={() => openShowHub("import", refreshShows)} />}
            </div>
            <Collapsible trigger={t("artnet.showImportUniversal")} defaultIsOpen={false}>
              <div className="show-transfer-picker">
                <SegmentedControl size="sm" label={t("artnet.showTransfer.mode")} value={importMode} onChange={setImportMode} isDisabled={busyShow}>
                  <SegmentedControlItem value="replace" label={t("artnet.showTransfer.replace")} />
                  <SegmentedControlItem value="merge" label={t("artnet.showTransfer.merge")} />
                </SegmentedControl>
                <ShowCategories include={importInclude} onChange={setImportInclude} disabled={busyShow} t={t} />
                <Button size="sm" variant="secondary" label={t("artnet.showTransfer.chooseFile")} isDisabled={busyShow || !importInclude.length} onClick={() => importInput.current?.click()} />
              </div>
            </Collapsible>
            <input ref={importInput} type="file" accept=".luma.json,.json,.pro,.tar,.gz" hidden disabled={busyShow} onChange={uploadShow} />

            <ShowCategories include={exportInclude} onChange={(next) => {
              setExportInclude(next);
              setExportResult(null);
            }} disabled={busyShow} t={t} />
            <ShowExportItems scenes={showScenes} include={exportInclude} excludedIds={excludedIds} onChange={(next) => {
              setExcludedIds(next);
              setExportResult(null);
            }} disabled={busyShow} t={t} />
            <div className="artnet-upload-row artnet-export-controls">
              {selectedExport && (
                <div className="artnet-export-format">
                  <SegmentedControl
                    size="sm"
                    layout="fill"
                    label={t("artnet.showExport.format")}
                    value={selectedExport.id}
                    isDisabled={busyShow}
                    onChange={(value) => {
                      setSelectedExportFormat(value);
                      setExportResult(null);
                    }}
                  >
                    {exportFormats.map((format) => (
                      <SegmentedControlItem key={format.id} value={format.id} label={format.label} />
                    ))}
                  </SegmentedControl>
                </div>
              )}
              <Button
                size="sm"
                variant="secondary"
                label={t("artnet.showExport.action")}
                isDisabled={busyShow || !formatsReady || !selectedExport || exportUnavailable || !exportInclude.length}
                onClick={exportShow}
              />
            </div>

            <div aria-live="polite">
              {formatsReady && exportUnavailable && (
                <p className="muted">{exportUnavailableMessage(currentExportResult?.preview?.reason ?? selectedExport?.export_reason ?? selectedExport?.reason, t)}</p>
              )}
              {currentExportResult?.error && <Banner status="error" title={currentExportResult.error} />}
              {currentExportResult?.preview?.available && currentExportResult.preview.report && (
                <ShowExportReport report={currentExportResult.preview.report} t={t} />
              )}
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
                  const isActive = item.name === (activeShow || showsCurrent);
                  return (
                    <div className={`show-row ${isActive ? "is-active" : ""}`} key={item.name}>
                      <div className="show-row-meta">
                        <strong>{item.name}</strong>
                        {isActive && <Badge variant="success" label={t("settings.showsActive")} />}
                        <Badge variant="neutral" label={`${item.fixtures} fix · ${item.scenes} sc`} />
                      </div>
                      {!isActive && <SavedShowActions loadLabel={t("settings.showsLoad")} busy={busyShow} t={t}
                        onLoad={() => switchShow(item.name)} onDelete={() => deleteShow(item.name)} />}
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
