import React, { useEffect, useRef, useState } from "react";
import { Badge } from "@astryxdesign/core/Badge";
import { Banner } from "@astryxdesign/core/Banner";
import { Button } from "@astryxdesign/core/Button";
import { Card } from "@astryxdesign/core/Card";
import { Collapsible } from "@astryxdesign/core/Collapsible";
import { Dialog, DialogHeader } from "@astryxdesign/core/Dialog";
import { InternationalizationProvider } from "@astryxdesign/core/i18n";
import { SegmentedControl, SegmentedControlItem } from "@astryxdesign/core/SegmentedControl";
import { SelectableCard } from "@astryxdesign/core/SelectableCard";
import { TextInput } from "@astryxdesign/core/TextInput";
import { useLanguage } from "../Language.jsx";
import { deleteArtNetShow, openArtNetShowsFolder, SavedShowActions, ShowsFolderRow } from "../ArtNetSettings.jsx";
import { ShowCategories, ShowExportItems } from "../ShowTransferOptions.jsx";
import { showDownloadFilename, showExportSelection, showImportUrl, showSceneCategory } from "../showTransfer.mjs";
import { EXPORT_PRESETS, IMPORT_PRESETS, formatImportSummary, resolveImportSelection } from "./presets.mjs";

const SHOWS_API = "/api/artnet/shows";
const TABS = ["import", "export", "shows"];
const NO_EXCLUSIONS = new Set();

async function readJson(response, failure) {
  const data = await response.json().catch(() => null);
  if (!response.ok || !data || data.ok === false) {
    throw new Error(data?.detail || data?.reason || failure);
  }
  return data;
}

function jsonPost(body, signal) {
  return { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify(body), signal };
}

function filePost(body, signal) {
  return { method: "POST", headers: { "Content-Type": "application/octet-stream" }, body, signal };
}

function useShowData(url, failure) {
  const [result, setResult] = useState(null);
  const [attempt, setAttempt] = useState(0);
  useEffect(() => {
    const controller = new AbortController();
    fetch(url, { signal: controller.signal })
      .then(response => readJson(response, failure))
      .then(data => { if (!controller.signal.aborted) setResult({ attempt, url, data }); })
      .catch(error => { if (!controller.signal.aborted) setResult({ attempt, url, error: error.message }); });
    return () => controller.abort();
  }, [url, failure, attempt]);
  return {
    ...(result?.attempt === attempt && result?.url === url ? result : null),
    retry: () => setAttempt(value => value + 1),
  };
}

function Loading({ t }) {
  return <p role="status">{t("showHub.loading")}</p>;
}

function LoadError({ error, retry, t }) {
  return <>
    <Banner status="error" title={error} />
    <Button variant="secondary" label={t("showHub.retry")} onClick={retry} />
  </>;
}

function Choice({ label, description, selected, disabled, onSelect }) {
  return <SelectableCard label={label} isSelected={selected} isDisabled={disabled}
    onChange={checked => { if (checked) onSelect(); }}>
    <strong>{label}</strong>
    {description && <p>{description}</p>}
  </SelectableCard>;
}

function ImportPanel({ initialFile, hasFixtures, current, busy, run, t }) {
  const input = useRef(null);
  const [file, setFile] = useState(initialFile ?? null);
  const [result, setResult] = useState(null);
  const [dragging, setDragging] = useState(false);
  const [preset, setPreset] = useState("venue_only");
  const [manualInclude, setManualInclude] = useState(null);
  const [manualMode, setManualMode] = useState(null);
  const [name, setName] = useState("");
  const preview = result?.file === file ? result.preview : null;
  const previewError = result?.file === file ? result.error : null;
  const selection = resolveImportSelection(preset, manualInclude, manualMode);
  const manual = manualInclude !== null || manualMode !== null;

  useEffect(() => {
    if (!file) return;
    const controller = new AbortController();
    const url = `${SHOWS_API}/import/preview?format=auto&name=${encodeURIComponent(file.name)}`;
    fetch(url, filePost(file, controller.signal))
      .then(response => readJson(response, t("showHub.import.previewError")))
      .then(preview => {
        if (controller.signal.aborted) return;
        if (!preview.format) throw new Error(t("showHub.import.previewError"));
        setName(preview.show_name || file.name.replace(/\.(?:luma\.json|json|pro|tar|gz)$/i, ""));
        setResult({ file, preview });
      })
      .catch(error => { if (!controller.signal.aborted) setResult({ file, error: error.message }); });
    return () => controller.abort();
  }, [file, t]);

  function selectPreset(id) {
    setPreset(id);
    setManualInclude(null);
    setManualMode(null);
  }

  function chooseFile(next) {
    if (busy || (next && next === file)) return;
    setResult(null);
    setFile(next);
    selectPreset("venue_only");
  }

  async function importShow() {
    const url = showImportUrl(preview.format, name.trim(), selection);
    const data = await readJson(await fetch(url, filePost(file)), t("artnet.showImportError"));
    setFile(null);
    setResult(null);
    return t("showHub.import.done", { name: data.current || name.trim() });
  }

  if (!preview) return <>
    <div className="show-hub-drop" data-dragging={dragging}
      onDragOver={event => {
        if (!Array.from(event.dataTransfer.types).includes("Files")) return;
        event.preventDefault();
        event.dataTransfer.dropEffect = "copy";
        setDragging(true);
      }}
      onDragLeave={event => {
        if (!event.currentTarget.contains(event.relatedTarget)) setDragging(false);
      }}
      onDrop={event => {
        event.preventDefault();
        setDragging(false);
        if (event.dataTransfer.files[0]) chooseFile(event.dataTransfer.files[0]);
      }}>
      <p>{t("showHub.import.drop")}</p>
      <Button variant="primary" label={t("showHub.import.choose")} isDisabled={busy} onClick={() => input.current?.click()} />
      <input ref={input} type="file" accept=".pro,.tar,.gz,.json,.luma.json" hidden
        onChange={event => {
          const picked = event.target.files[0];
          event.target.value = "";
          if (picked) chooseFile(picked);
        }} />
    </div>
    {previewError ? <Banner status="error" title={previewError} /> : file && <Loading t={t} />}
  </>;

  return <>
    <Card variant="default" padding={3}>
      <div className="show-hub-file">
        <strong>{file.name}</strong>
        <Badge variant="neutral" label={preview.format_label || preview.format} />
      </div>
      <p>{formatImportSummary(preview, t)}</p>
    </Card>
    <div className="show-hub-grid" role="group" aria-label={t("showHub.import.contents")}>
      {Object.keys(IMPORT_PRESETS).map(id => (
        <Choice key={id} label={t(`showHub.import.${id}`)} description={t(`showHub.import.${id}Hint`)}
          selected={!manual && preset === id} disabled={busy || (id === "merge_scenes" && !hasFixtures)}
          onSelect={() => selectPreset(id)} />
      ))}
    </div>
    <TextInput label={t("showHub.name")} value={name} onChange={setName} isDisabled={busy} />
    <Collapsible trigger={t("showHub.manual")}>
      <div className="show-hub-panel">
        <ShowCategories include={selection.include} onChange={setManualInclude} disabled={busy} t={t} />
        <SegmentedControl label={t("showHub.import.mode")} value={selection.mode} onChange={setManualMode} isDisabled={busy}>
          <SegmentedControlItem value="replace" label={t("artnet.showTransfer.replace")} />
          <SegmentedControlItem value="merge" label={t("artnet.showTransfer.merge")} />
        </SegmentedControl>
      </div>
    </Collapsible>
    {selection.mode === "merge"
      ? <p>{t("showHub.import.mergeNote", { name: current })}</p>
      : current && <p>{t("showHub.import.replaceNote", { name: current })}</p>}
    <div className="show-hub-actions">
      <Button variant="primary" label={t("showHub.import.apply")} onClick={() => run(importShow)}
        isDisabled={busy || !name.trim() || !selection.include.length} />
      <Button variant="secondary" label={t("showHub.import.another")} isDisabled={busy} onClick={() => chooseFile(null)} />
    </div>
  </>;
}

function ExportPanel({ active, config, busy, run, t }) {
  const formats = useShowData(`${SHOWS_API}/formats`, t("showHub.export.formatsError"));
  const adapters = (formats.data?.formats ?? []).filter(adapter => adapter.can_export);
  const [formatId, setFormatId] = useState("anzhee");
  const [preset, setPreset] = useState("full");
  const [manualInclude, setManualInclude] = useState(null);
  const [excludedIds, setExcludedIds] = useState(NO_EXCLUSIONS);
  const [result, setResult] = useState(null);
  const [attempt, setAttempt] = useState(0);
  const format = adapters.find(adapter => adapter.id === formatId) ?? adapters[0];
  const isPro = format?.extensions?.includes(".pro");
  const custom = EXPORT_PRESETS[preset].itemSelection;
  const include = (custom && manualInclude) || EXPORT_PRESETS[preset].include;
  const scenes = config?.scenes ?? [];
  const selection = showExportSelection(include, scenes, custom ? excludedIds : NO_EXCLUSIONS);
  const payload = JSON.stringify(selection);
  const query = format ? `format=${encodeURIComponent(format.id)}` : "";
  const failure = t("artnet.showExport.error");
  const previewKey = active && query && include.length
    ? JSON.stringify([query, payload, config?.show, config?.revision, attempt]) : null;
  const report = result?.key === previewKey ? result : null;

  useEffect(() => {
    setResult(null);
    if (!previewKey) return;
    const controller = new AbortController();
    fetch(`${SHOWS_API}/export/preview?${query}`, {
      method: "POST", headers: { "Content-Type": "application/json" }, body: payload, signal: controller.signal,
    }).then(response => readJson(response, failure))
      .then(data => {
        if (controller.signal.aborted) return;
        if (data.available !== true) throw new Error(data.reason || failure);
        setResult({ key: previewKey, data });
      })
      .catch(error => {
        if (!controller.signal.aborted) {
          setResult({ key: previewKey, error: error.message === "empty_patch"
            ? t("artnet.showExport.emptyPatch") : error.message });
        }
      });
    return () => controller.abort();
  }, [previewKey, query, payload, failure, t]);

  if (formats.error) return <LoadError error={formats.error} retry={formats.retry} t={t} />;
  if (!formats.data) return <Loading t={t} />;
  if (!format) return <Banner status="warning" title={t("artnet.showExport.unavailable")} />;

  const counts = { fixtures: include.includes("patch") ? config?.fixtures?.length ?? 0 : 0, scenes: 0, chasers: 0 };
  for (const scene of scenes) {
    const category = showSceneCategory(scene);
    if (include.includes(category) && (!custom || !excludedIds.has(scene.id))) counts[category] += 1;
  }
  const warnings = report?.data?.report?.warnings ?? [];
  const extension = format.extensions?.[0] ?? "";
  const label = isPro ? t("showHub.export.downloadPro") : extension ? t("showHub.export.download", { extension }) : t("showHub.export.downloadGeneric");

  async function download() {
    const response = await fetch(`${SHOWS_API}/export?${query}`, jsonPost(selection));
    if (!response.ok) await readJson(response, failure);
    const url = URL.createObjectURL(await response.blob());
    const link = document.createElement("a");
    link.href = url;
    link.download = showDownloadFilename(response.headers.get("Content-Disposition"), format.id);
    document.body.append(link);
    link.click();
    link.remove();
    setTimeout(() => URL.revokeObjectURL(url), 1000);
  }

  return <>
    <div className="show-hub-grid" role="group" aria-label={t("showHub.export.format")}>
      {adapters.map(adapter => <Choice key={adapter.id} label={adapter.label}
        description={adapter.id === "luma" || adapter.id === "anzhee" ? t(`showHub.export.${adapter.id}`) : null}
        selected={format.id === adapter.id} disabled={busy} onSelect={() => setFormatId(adapter.id)} />)}
    </div>
    <SegmentedControl label={t("showHub.export.contents")} value={preset} onChange={setPreset} isDisabled={busy}>
      {Object.keys(EXPORT_PRESETS).map(id => <SegmentedControlItem key={id} value={id} label={t(`showHub.export.${id}`)} />)}
    </SegmentedControl>
    {custom && <>
      <ShowExportItems scenes={scenes} include={include} excludedIds={excludedIds} onChange={setExcludedIds} disabled={busy} t={t} />
      <Collapsible trigger={t("showHub.manual")}>
        <ShowCategories include={include} onChange={setManualInclude} disabled={busy} t={t} />
      </Collapsible>
    </>}
    {report?.error ? <LoadError error={report.error} retry={() => setAttempt(value => value + 1)} t={t} /> :
      report?.data ? <Card variant="default" padding={3}>
        <strong>{t("showHub.export.preview")}</strong>
        <p>{formatImportSummary({ counts: report.data.counts ?? counts }, t)}</p>
        {!!warnings.length && <Banner status="warning" title={t("showHub.export.compatibility")}
          description={<ul>{warnings.map((warning, index) => <li key={index}>{warning}</li>)}</ul>} />}
      </Card> : previewKey && <Loading t={t} />}
    {isPro && <p>{t("showHub.export.consoleNote")}</p>}
    <div className="show-hub-actions">
      <Button variant="primary" label={label} onClick={() => run(download)} isDisabled={busy || !report?.data} />
    </div>
  </>;
}

function LibraryPanel({ current, busy, run, t }) {
  const library = useShowData(SHOWS_API, t("showHub.shows.listError"));
  const [updated, setUpdated] = useState(null);
  const [name, setName] = useState("");
  const listing = library.data || updated ? { ...library.data, ...updated } : null;
  const active = listing?.current || current;

  async function changeShow(action, nextName) {
    const failure = t(`showHub.shows.${action}Error`);
    const options = jsonPost({ name: nextName });
    let response = await fetch(`${SHOWS_API}/${action}`, options);
    if (action === "load") {
      const missingRoute = response.status === 405 || (response.status === 404
        && (await response.clone().json().catch(() => null))?.detail === "Not Found");
      if (missingRoute) response = await fetch(`${SHOWS_API}/switch`, options);
    }
    const data = await readJson(response, failure);
    const show = data.current || data.name || nextName;
    setUpdated({ current: show, shows: data.shows ?? listing?.shows ?? [] });
    if (action === "new") setName("");
    return t(`showHub.shows.${action}Done`, { name: show });
  }

  async function deleteShow(showName) {
    const data = await deleteArtNetShow(showName, t("showHub.shows.deleteError"));
    setUpdated(previous => ({ ...previous, shows: data.shows }));
    return t("showHub.shows.deleteDone", { name: showName });
  }

  return <>
    <ShowsFolderRow showsDir={listing?.shows_dir} canOpenFolder={listing?.can_open_folder} busy={busy}
      onOpen={() => run(async () => {
        await openArtNetShowsFolder(t("showHub.shows.openFolderError"));
      })} t={t} />
    <div className="show-hub-actions">
      <Button variant="secondary" label={t("showHub.shows.save")} isDisabled={busy || !active}
        onClick={() => run(() => changeShow("save", active))} />
    </div>
    <form className="show-hub-actions show-hub-new" onSubmit={event => {
      event.preventDefault();
      if (name.trim()) run(() => changeShow("new", name.trim()));
    }}>
      <TextInput label={t("showHub.name")} value={name} onChange={setName} isDisabled={busy} />
      <Button type="submit" variant="secondary" label={t("showHub.shows.new")} isDisabled={busy || !name.trim()} />
    </form>
    {listing ? (
      listing.shows?.length ? <ul className="show-hub-library">
        {listing.shows.map(show => (
          <li key={show.name}>
            <div>
              <strong>{show.show_name || show.name}</strong>
              <p>{t("showHub.count.fixtures", { count: show.fixtures ?? 0 })}</p>
            </div>
            {show.name === active ? <Badge variant="neutral" label={t("showHub.shows.current")} />
              : <SavedShowActions loadLabel={t("showHub.shows.load")} busy={busy} t={t}
                onLoad={() => run(() => changeShow("load", show.name))}
                onDelete={() => run(() => deleteShow(show.name))} />}
          </li>
        ))}
      </ul> : <p>{t("showHub.shows.empty")}</p>
    ) : library.error ? <LoadError error={library.error} retry={library.retry} t={t} /> : <Loading t={t} />}
  </>;
}

function ShowHub({ onClose, initialTab, initialFile, state, t }) {
  const language = useLanguage()?.language ?? "en";
  const [tab, setTab] = useState(initialFile ? "import" : initialTab);
  const [feedback, setFeedback] = useState(null);
  const [busy, setBusy] = useState(false);
  const operation = useRef(false);
  const config = state.config;
  const current = config?.show;

  async function run(action) {
    if (operation.current) return;
    operation.current = true;
    setBusy(true);
    setFeedback(null);
    try {
      const message = await action();
      if (message) setFeedback({ status: "success", message });
    } catch (error) {
      setFeedback({ status: "error", message: error.message });
    } finally {
      operation.current = false;
      setBusy(false);
    }
  }

  function changeOpen(next) {
    if (!next && !operation.current) onClose();
  }

  return <InternationalizationProvider locale={language} overrides={{ "@astryx.dialog.close": t("common.close") }}>
    <Dialog isOpen onOpenChange={changeOpen} maxHeight="90dvh" width={720} purpose="form">
      <DialogHeader title={t("showHub.title")} onOpenChange={changeOpen} hasDivider />
      <div className="show-hub">
        <SegmentedControl label={t("showHub.title")} value={tab} isDisabled={busy} onChange={next => {
          setTab(next);
          setFeedback(null);
        }}>
          {TABS.map(id => <SegmentedControlItem key={id} value={id} label={t(`showHub.tab.${id}`)} />)}
        </SegmentedControl>
        {feedback && <Banner status={feedback.status} title={feedback.message} />}
        {busy && <Loading t={t} />}
        <div className="show-hub-panel" hidden={tab !== "import"}>
          <ImportPanel initialFile={initialFile} hasFixtures={Boolean(config?.fixtures?.length)} current={current}
            busy={busy} run={run} t={t} />
        </div>
        <div className="show-hub-panel" hidden={tab !== "export"}>
          <ExportPanel active={tab === "export"} config={config} busy={busy} run={run} t={t} />
        </div>
        {tab === "shows" && <div className="show-hub-panel">
          <LibraryPanel current={current} busy={busy} run={run} t={t} />
        </div>}
      </div>
    </Dialog>
  </InternationalizationProvider>;
}

export default function ShowHubDialog({ open, initialTab = "import", ...props }) {
  return open ? <ShowHub initialTab={initialTab} {...props} /> : null;
}
