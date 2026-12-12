import { Selector } from "@astryxdesign/core/Selector";
import React, { useCallback, useEffect, useState } from "react";
import { Badge } from "@astryxdesign/core/Badge";
import { Banner } from "@astryxdesign/core/Banner";
import { Button } from "@astryxdesign/core/Button";
import { Card } from "@astryxdesign/core/Card";
import { CheckboxInput } from "@astryxdesign/core/CheckboxInput";
import { Collapsible } from "@astryxdesign/core/Collapsible";
import { InternationalizationProvider } from "@astryxdesign/core/i18n";
import { Dialog, DialogHeader } from "@astryxdesign/core/Dialog";
import { SegmentedControl, SegmentedControlItem } from "@astryxdesign/core/SegmentedControl";
import { TextInput } from "@astryxdesign/core/TextInput";
import { Icon } from "./Icons.jsx";
import { useLanguage } from "./Language.jsx";
import { bridge } from "./client.mjs";
import { errorMessage } from "./errors.mjs";

export default function ShowsSettings({ state, isMock, isLocal }) {
  const { t, language } = useLanguage();
  const [showsData, setShowsData] = useState({});
  const [notice, setNotice] = useState("");
  const [err, setErr] = useState("");
  const [busy, setBusy] = useState(false);
  const [newDialogOpen, setNewDialogOpen] = useState(false);
  const [saveAsOpen, setSaveAsOpen] = useState(false);
  const [saveAsName, setSaveAsName] = useState("");
  const [deleteTarget, setDeleteTarget] = useState("");
  const [deleteDisk, setDeleteDisk] = useState(false);
  const [switchName, setSwitchName] = useState("");
  const [mode, setMode] = useState("ma2");
  const [name, setName] = useState("");
  const [copySource, setCopySource] = useState("");
  const [ack, setAck] = useState(false);
  const [saved, setSaved] = useState(false);
  const [op, setOp] = useState(null);
  const [fileAck, setFileAck] = useState(false);
  const deskShow = state.status?.readiness?.show?.name;
  const plan = state.config?.show;
  const deskNames = showsData.names || [];
  const planNames = showsData.plan_names || [];
  const diskNames = showsData.local_names || [];
  const canDeleteDisk = Boolean(showsData.can_delete_disk);
  const rows = [...new Set([...deskNames, ...planNames, ...diskNames, deskShow, plan].filter(Boolean))].sort((a, b) => a.localeCompare(b));
  const reason = (action) => bridge.blockReason(action);
  const describe = (e) => errorMessage(e, t) || e?.err || e?.message || String(e);
  const refresh = useCallback(async () => {
    try { setShowsData(await bridge.action({ a: "shows_list" })); }
    catch (e) { setErr(errorMessage(e, t) || e?.err || e?.message || String(e)); }
  }, [t]);
  useEffect(() => { refresh(); }, [refresh, state.status?.ma2]);
  useEffect(() => {
    if (!op || !["queued", "running"].includes(op.state)) return undefined;
    let cancelled = false;
    const timer = setTimeout(async () => {
      try {
        const response = await fetch(`/api/show-files/${encodeURIComponent(op.id)}`);
        const data = await response.json();
        if (!response.ok) throw new Error(data.err || data.detail || response.statusText);
        if (!cancelled) setOp(data);
      } catch (e) { if (!cancelled) { setErr(describe(e)); setOp((prev) => prev ? { ...prev, state: "unknown" } : prev); } }
    }, 500);
    return () => { cancelled = true; clearTimeout(timer); };
  }, [op]);
  const run = async (payload, after) => {
    if (busy) return false;
    setBusy(true); setErr(""); setNotice("");
    try {
      const result = await bridge.action(payload);
      if (result?.ok === false) throw result;
      if (after) await after(result);
      setNotice(t("settings.showsSuccess"));
      return true;
    } catch (e) { setErr(describe(e)); return false; }
    finally { setBusy(false); }
  };
  const fileRequest = async (url, options) => {
    if (busy) return;
    setBusy(true); setErr(""); setNotice("");
    try {
      const response = await fetch(url, options);
      const data = await response.json();
      if (!response.ok || data.ok === false) throw new Error(data.err || data.detail || response.statusText);
      setOp(data); setFileAck(false);
    } catch (e) { setErr(describe(e)); }
    finally { setBusy(false); }
  };
  const prepare = (kind) => fileRequest("/api/show-files/prepare", { method: "POST", headers: { "Content-Type": "application/json", "X-Show-Files": "1" }, body: JSON.stringify({ kind }) });
  const confirmFile = () => fileRequest(`/api/show-files/${encodeURIComponent(op.id)}/confirm`, { method: "POST", headers: { "Content-Type": "application/json", "X-Show-Files": "1" }, body: JSON.stringify({ confirm_name: op.name, ...(op.kind === "save" ? { ack_overwrite: true } : {}), ...(op.kind === "load" ? { ack_unsaved: true } : {}) }) });
  const resetDialog = () => { setAck(false); setSaved(false); };
  const saveFirst = () => run({ a: "show_save" }, () => setSaved(true));
  const blockBanner = (key) => reason(key) && <Banner status="warning" title={describe(reason(key))} />;
  const actionButton = (key, label, variant = "secondary", payload = {}) => <Button variant={variant} isDisabled={busy || !!reason(key)} tooltip={reason(key) ? describe(reason(key)) : undefined} onClick={() => run({ a: key, ...payload })} size="sm" label={t(label)} />;
  const validName = name.trim() && !/["/\\]/.test(name.trim());
  const validSaveAs = saveAsName.trim() && !/["/\\]/.test(saveAsName.trim());
  const saveBlock = reason("show_save");
  const canDeleteTargetDisk = Boolean(deleteTarget && canDeleteDisk && diskNames.includes(deleteTarget) && deleteTarget !== deskShow && !reason("show_save"));
  return <section className="shows-settings">
    <header className="section-heading"><h2>{t("common.preparation")}</h2><p>{t("settings.showsHint")}</p>{notice && <Banner status="success" title={notice} />}{err && <Banner status="error" title={err} />}</header>
    <Card variant="default" padding={4} className="prep-card">
      <h3><Icon name="check" size={16} /> {t("settings.showsCurrent")}</h3>
      <p>{t("settings.showsDesk")}: <strong>{deskShow || "—"}</strong> · {t("settings.showsPlan")}: <strong>{plan || "—"}</strong> <Badge variant={deskShow && deskShow === plan ? "success" : "neutral"} label={t(deskShow && deskShow === plan ? "settings.showsMatch" : "settings.showsMismatch")} /></p>
      <p>{t("settings.showsFixtures")}: {(state.config?.fixtures || []).length} · {t("settings.showsScenes")}: {(state.config?.scenes || []).length}</p>
      <div className="shows-actions-row">
        {actionButton("show_save", "settings.showsSave", "primary")}
        <Button variant="secondary" isDisabled={busy || !!saveBlock} tooltip={saveBlock ? describe(saveBlock) : undefined} onClick={() => { setSaveAsName(deskShow ? `${deskShow}_copy` : ""); setSaveAsOpen(true); }} size="sm" label={t("settings.showsSaveAs")} />
        {actionButton("show_identify", "settings.showsCheck")}
        {deskShow && deskShow !== plan && actionButton("show_bind", "settings.showsBind", "secondary", { name: deskShow })}
        {actionButton("fixtures_fetch", "settings.showsFetchFixtures")}
        {actionButton("scenes_import", "settings.showsImportScenes")}
      </div>
    </Card>
    <Card variant="default" padding={4} className="prep-card">
      <div className="shows-card-head">
        <h3>{t("settings.showsChoose")}</h3>
        <div className="shows-actions-row">
          <Button variant="secondary" isDisabled={busy} onClick={refresh} size="sm" label={t("settings.showsRefresh")} />
          <Button variant="primary" isDisabled={busy || !!saveBlock} tooltip={saveBlock ? describe(saveBlock) : undefined} onClick={() => { setSaveAsName(deskShow ? `${deskShow}_v2` : ""); setSaveAsOpen(true); }} size="sm" label={t("settings.showsSaveAs")} />
          <Button variant="ghost" isDisabled={busy} onClick={() => { resetDialog(); setName(""); setNewDialogOpen(true); }} size="sm" label={t("settings.showsNewEmpty")} />
        </div>
      </div>
      {rows.length === 0 && <p>{t("settings.showsEmpty")}</p>}
      <div className="shows-list">{rows.map((row) => {
        const isDesk = deskNames.includes(row);
        const isPlan = planNames.includes(row);
        const isActive = row === deskShow;
        return <div className={`show-row ${isActive ? "is-active" : ""}`} key={row}>
          <div className="show-row-meta">
            <strong>{row}</strong>
            {isActive && <Badge variant="success" label={t("settings.showsActive")} />}
            {isDesk && <Badge variant="neutral" label={t("settings.showsMa2")} />}
            {isPlan && <Badge variant="neutral" label={t("settings.showsPlan")} />}
          </div>
          <div className="show-row-actions">
            {isDesk && !isActive && <Button variant="secondary" isDisabled={busy || !!reason("show_load")} tooltip={reason("show_load") ? describe(reason("show_load")) : undefined} onClick={() => { resetDialog(); setSwitchName(row); }} size="sm" label={t("settings.showsLoad")} />}
            {isActive && row !== plan && actionButton("show_open_plan", "settings.showsOpenPlan", "secondary", { name: row })}
            <Button variant="secondary" isDisabled={busy || !!saveBlock} tooltip={saveBlock ? describe(saveBlock) : undefined} onClick={() => run({ a: "show_save", name: row }, refresh)} size="sm" label={t("settings.showsStoreHere")} />
            {(!isActive && row !== plan && (isPlan || (canDeleteDisk && diskNames.includes(row)))) && <Button variant="destructive" isDisabled={busy} onClick={() => { setDeleteTarget(row); setDeleteDisk(false); }} size="sm" label={t("common.delete")} />}
          </div>
        </div>;
      })}</div>
    </Card>
    <Card variant="default" padding={4} className="prep-card"><Collapsible trigger={t("settings.showFilesTitle")} defaultIsOpen={false}>
      {!isLocal || isMock ? <Banner status="info" title={t("settings.showFilesLocalOnly")} /> : <>
        <Button variant="secondary" isDisabled={busy} onClick={() => prepare("download")} size="sm" label={t("settings.showFilesDownload")} />
        <Button variant="secondary" isDisabled={busy || !(state.status?.safety?.allow_show_save === true || !reason("show_save"))} onClick={() => prepare("save")} size="sm" label={t("settings.showFilesSaveDownload")} />
        <label className="show-upload-label">{t("settings.showFilesUpload")} <input type="file" accept=".show.gz,.gz" disabled={busy} onChange={(e) => { const file = e.target.files?.[0]; if (file) fileRequest(`/api/show-files/upload?name=${encodeURIComponent(file.name)}`, { method: "POST", headers: { "X-Show-Files": "1" }, body: file }); e.target.value = ""; }} /></label>
        {op && <div><p>{op.name} · {op.size} {t("settings.showFilesBytes")}</p>{op.state === "confirm" && <>{op.kind === "load" && <CheckboxInput label={t("settings.showsAckUnsaved")} value={fileAck} onChange={setFileAck} />}<Button variant="primary" isDisabled={busy || (op.kind === "load" && !fileAck)} onClick={confirmFile} size="sm" label={t("settings.showFilesConfirm")} /></>}{op.state === "ready" && <a href={`/api/show-files/${encodeURIComponent(op.id)}/download`}>{t("settings.showFilesDownload")}</a>}{op.state !== "confirm" && <Banner status={["failed", "unknown"].includes(op.state) ? "error" : "info"} title={`${t("settings.showFilesStatus")}: ${op.state}${op.error ? ` — ${op.error}` : ""}`} />}</div>}
      </>}
    </Collapsible></Card>
    <InternationalizationProvider locale={language}>
      {saveAsOpen && <Dialog isOpen={saveAsOpen} onOpenChange={setSaveAsOpen} width={520} purpose="form">
        <DialogHeader title={t("settings.showsSaveAsTitle")} onOpenChange={setSaveAsOpen} hasDivider />
        <div className="show-dialog-body">
          <p>{t("settings.showsSaveAsHint")}</p>
          {blockBanner("show_save")}
          <TextInput label={t("settings.showsName")} value={saveAsName} onChange={setSaveAsName} />
          {!validSaveAs && <Banner status="warning" title={t("settings.showsInvalidName")} />}
          <Button variant="primary" isDisabled={busy || !validSaveAs || !!saveBlock} onClick={() => run({ a: "show_save", name: saveAsName.trim() }, async () => { setSaveAsOpen(false); await refresh(); })} size="sm" label={t("settings.showsSaveAsConfirm")} />
        </div>
      </Dialog>}
      {!!deleteTarget && deleteTarget !== deskShow && deleteTarget !== plan && <Dialog isOpen={!!deleteTarget} onOpenChange={(open) => { if (!open) setDeleteTarget(""); }} width={520} purpose="form">
        <DialogHeader title={t("settings.showsDeleteTitle")} onOpenChange={(open) => { if (!open) setDeleteTarget(""); }} hasDivider />
        <div className="show-dialog-body">
          <p>{t("settings.showsDeleteHint", { name: deleteTarget })}</p>
          {canDeleteTargetDisk && <CheckboxInput label={t("settings.showsDeleteDisk")} value={deleteDisk} onChange={setDeleteDisk} />}
          <Button variant="destructive" isDisabled={busy} onClick={() => run({ a: "show_delete", name: deleteTarget, delete_disk_file: deleteDisk }, async () => { setDeleteTarget(""); await refresh(); })} size="sm" label={t("common.delete")} />
        </div>
      </Dialog>}
      {!!switchName && <Dialog isOpen={!!switchName} onOpenChange={(open) => { if (!open) setSwitchName(""); }} width={600} purpose="form"><DialogHeader title={t("settings.showsSwitchTitle")} onOpenChange={(open) => { if (!open) setSwitchName(""); }} hasDivider /><div className="show-dialog-body"><p>{t("settings.showsSwitchWarning")} {switchName}</p>{blockBanner("show_load")}{!reason("show_save") && <Button variant="secondary" isDisabled={busy || saved} onClick={saveFirst} size="sm" label={t(saved ? "settings.showsSaved" : "settings.showsSaveFirst")} />}<CheckboxInput label={t("settings.showsAckUnsaved")} value={ack} onChange={setAck} /><Button variant="primary" isDisabled={busy || !ack || !!reason("show_load")} onClick={() => run({ a: "show_load", name: switchName, confirm_name: switchName, ack_unsaved: true }, async () => { if (planNames.includes(switchName)) await bridge.action({ a: "show_open_plan", name: switchName }); setSwitchName(""); await refresh(); })} size="sm" label={t("settings.showsLoad")} /></div></Dialog>}
      {newDialogOpen && <Dialog isOpen={newDialogOpen} onOpenChange={setNewDialogOpen} width={600} purpose="form"><DialogHeader title={t("settings.showsNewEmpty")} onOpenChange={setNewDialogOpen} hasDivider /><div className="show-dialog-body"><SegmentedControl label={t("settings.showsMode")} value={mode} onChange={setMode}><SegmentedControlItem value="ma2" label={t("settings.showsModeMa2")} /><SegmentedControlItem value="plan" label={t("settings.showsModePlan")} /></SegmentedControl><TextInput label={t("settings.showsName")} value={name} onChange={setName} />{!validName && <Banner status="warning" title={t("settings.showsInvalidName")} />}{mode === "ma2" ? <><Banner status="warning" title={t("settings.showsNewEmptyWarn")} />{blockBanner("show_new")}{!reason("show_save") && <Button variant="secondary" isDisabled={busy || saved} onClick={saveFirst} size="sm" label={t(saved ? "settings.showsSaved" : "settings.showsSaveFirst")} />}<CheckboxInput label={t("settings.showsAckUnsaved")} value={ack} onChange={setAck} /><Button variant="primary" isDisabled={busy || !validName || !ack || !!reason("show_new")} onClick={() => run({ a: "show_new", name: name.trim(), confirm_name: name.trim(), ack_unsaved: true }, async () => { setNewDialogOpen(false); await refresh(); })} size="sm" label={t("settings.showsCreate")} /></> : <>{blockBanner("show_open_plan")}<Button variant="primary" isDisabled={busy || !validName || !!reason("show_open_plan")} onClick={() => run({ a: "show_open_plan", name: name.trim(), create_only: true }, async () => { setNewDialogOpen(false); await refresh(); })} size="sm" label={t("settings.showsCreatePlan")} />{planNames.length > 0 && plan && <div><Selector label={t("settings.showsCopySource")} value={copySource} onChange={setCopySource} options={[{ value: "", label: "—" }, ...planNames.map((p) => ({ value: p, label: p }))]} /><Button variant="secondary" isDisabled={busy || !copySource || !!reason("plan_copy")} onClick={() => run({ a: "plan_copy", from: copySource }, () => setNewDialogOpen(false))} size="sm" label={t("settings.showsCopyPlan")} /></div>}</>}</div></Dialog>}
    </InternationalizationProvider>
  </section>;
}
