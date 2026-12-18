import React, { useId, useState } from "react";
import { Button } from "@astryxdesign/core/Button";
import { Dialog, DialogHeader } from "@astryxdesign/core/Dialog";
import { TextInput } from "@astryxdesign/core/TextInput";
import { bridge, supportsLocalFlash } from "../client.mjs";
import { errorMessage } from "../errors.mjs";
import { useLanguage } from "../Language.jsx";
import { isLocalScene, sceneRunning } from "../model.mjs";
import { actionBlockReason, dispatchAction, getActionFeedback } from "../actions/registry.mjs";
import { useFlashHold } from "../ChaserBuilderModal.jsx";
import FaderStrip from "./FaderStrip.jsx";
import GroupMastersRack from "./GroupMastersRack.jsx";
import MasterRail from "./MasterRail.jsx";
import {
  createDeskPageDraft, MAX_DESK_PAGES, MAX_DESK_PAGE_NAME,
  deskSlotCount, resolveDeskPages, resolveGroupMasters, selectedDeskPage, slicePageSlots,
} from "./deskModel.mjs";
import "./desk.css";

const EMPTY = [];

function report(error) {
  bridge.report(error);
}

export const LIVE_DESK_ID = "live-desk";

export function StopAllScenes({ state, t }) {
  const active = (state.config?.scenes ?? EMPTY).filter((scene) => getActionFeedback("scene.off", state, scene).active);
  const blocked = actionBlockReason("scene.off", bridge);
  return <Button className="desk-stop-all" size="sm" variant="destructive"
    label={t("desk.stopAllCount", { count: active.length })} isDisabled={!active.length || !!blocked}
    title={errorMessage(blocked, t) || undefined}
    onClick={() => {
      for (const scene of active) {
        dispatchAction("scene.off", { client: bridge, state, target: scene, onReport: report });
      }
    }} />;
}

export function PageBar({ pages, selected, onSelect, actions, id, t, automatic }) {
  function navigate(event, index) {
    const { key } = event;
    if (!["ArrowLeft", "ArrowRight", "Home", "End"].includes(key)) return;
    event.preventDefault();
    event.stopPropagation();
    const next = key === "Home" ? 0 : key === "End" ? pages.length - 1
      : (index + (key === "ArrowRight" ? 1 : -1) + pages.length) % pages.length;
    onSelect(pages[next].id);
    event.currentTarget.parentElement.children[next].focus();
  }

  return <div className="desk-page-bar">
    <div className="desk-tabs" role="tablist" aria-label={t("desk.pages")}>
      {pages.map((page, index) => <button key={page.id} type="button" className="desk-tab" role="tab"
        id={`${id}-tab-${index}`} aria-controls={`${id}-page`} aria-selected={page.id === selected}
        tabIndex={page.id === selected ? 0 : -1} onClick={() => onSelect(page.id)}
        onKeyDown={(event) => navigate(event, index)}>
        {automatic ? t("desk.autoPage", { number: index + 1 }) : page.name}
      </button>)}
    </div>
    {actions}
  </div>;
}

function PageEditor({ pages, revision, onClose, t }) {
  const [draft, setDraft] = useState(pages);
  const [pending, setPending] = useState(false);
  const [error, setError] = useState(null);
  const valid = draft.every(({ name }) => name.trim() && [...name.trim()].length <= MAX_DESK_PAGE_NAME);
  const changed = JSON.stringify(draft) !== JSON.stringify(pages);
  const blocked = bridge.blockReason("desk_pages_save");

  function add() {
    const page = createDeskPageDraft(draft, t("desk.autoPage", { number: draft.length + 1 }),
      pages.map(({ id }) => id));
    if (page) setDraft([...draft, page]);
  }

  async function save(event) {
    event.preventDefault();
    if (!valid || !changed || pending || blocked) return;
    setPending(true);
    setError(null);
    try {
      await bridge.saveDeskPages(draft.map(({ id, name }) => ({ id, name: name.trim() })), revision);
      onClose();
    } catch (reason) {
      setError(reason);
    } finally {
      setPending(false);
    }
  }

  function changeOpen(open) {
    if (!open && !pending) onClose();
  }

  return <Dialog isOpen onOpenChange={changeOpen} width={480} purpose="form">
    <DialogHeader title={t("desk.editPages")} onOpenChange={changeOpen} hasDivider />
    <form className="desk-editor" onSubmit={save}>
      {draft.map((page, index) => <div className="desk-editor__row" key={page.id}>
        <TextInput label={t("desk.pageName", { number: index + 1 })} value={page.name} isDisabled={pending}
          onChange={(name) => setDraft((items) => items.map((item) => item.id === page.id ? { ...item, name } : item))} />
        <Button size="sm" variant="secondary" label={t("common.delete")} isDisabled={pending}
          onClick={() => setDraft((items) => items.filter((item) => item.id !== page.id))} />
      </div>)}
      {!valid && <p role="status">{t("desk.invalidPageName")}</p>}
      {(error || blocked) && <p role="status">{errorMessage(error || blocked, t)}</p>}
      <div className="desk-editor__actions">
        <Button size="sm" variant="secondary" label={t("desk.addPage")} onClick={add}
          isDisabled={pending || draft.length >= MAX_DESK_PAGES} />
        <Button size="sm" variant="primary" label={t("common.save")} type="submit"
          isDisabled={pending || !valid || !changed || Boolean(blocked)} />
      </div>
    </form>
  </Dialog>;
}

function FlashButton({ scene, flash, t, disabled }) {
  function keyDown(event) {
    if (event.key !== " " && event.key !== "Enter") return;
    event.preventDefault();
    event.stopPropagation();
    if (!event.repeat) flash.startFlash(scene);
  }

  function keyUp(event) {
    if (event.key !== " " && event.key !== "Enter") return;
    event.preventDefault();
    event.stopPropagation();
    flash.stopFlash(scene.id);
  }

  return <Button size="sm" variant="secondary" label={t("scenes.flashActionUpper")} isDisabled={disabled}
    onKeyDown={keyDown} onKeyUp={keyUp} onBlur={() => flash.stopFlash(scene.id)}
    onPointerDown={(event) => {
      if (event.button !== 0 || disabled) return;
      event.currentTarget.setPointerCapture(event.pointerId);
      flash.startFlash(scene, null, event.pointerId);
    }}
    onLostPointerCapture={(event) => flash.stopFlash(scene.id, event.pointerId)} />;
}

function SceneStrip({ scene, state, flash, t }) {
  if (!scene) return <FaderStrip variant="scene" empty label={t("scenes.emptyChannel")} />;
  const isFlash = scene.kind === "flash";
  const feedback = getActionFeedback("scene.level", state, scene, { client: bridge });
  const running = isFlash ? flash.isFlashing(scene.id) : feedback.active;
  const knownOff = isFlash ? !running : sceneRunning(state, scene.id) === false;
  const level = Number.isFinite(feedback.value) ? feedback.value : knownOff ? 0 : null;
  const command = running ? "scene.off" : "scene.go";
  const canFade = !feedback.blocked &&
    (!isLocalScene(scene) || state.status?.capabilities?.local_faders === true);
  const dispatch = (id, value) => dispatchAction(id, { client: bridge, state, target: scene, value, onReport: report });
  return <FaderStrip variant="scene" label={scene.label || String(scene.id)} color={scene.color}
    value={level} active={running === true} status={running ? t("desk.running") : undefined}
    onChange={canFade ? (v) => dispatch("scene.level", v) : undefined}
    actionSlot={isFlash ? <FlashButton scene={scene} flash={flash} t={t}
      disabled={!supportsLocalFlash(state.status) || !!actionBlockReason("scene.flash", bridge)} /> : undefined}
    action={{
      label: t(running ? "desk.stop" : "desk.go"),
      variant: running ? "secondary" : "primary",
      disabled: !!actionBlockReason(command, bridge),
      onClick: () => dispatch(command),
    }} />;
}

function SceneBank({ scenes, size, state, t }) {
  const [requestedBank, setBank] = useState(0);
  const { slots, bankCount } = slicePageSlots(scenes, requestedBank, size);
  const bank = Math.min(requestedBank, bankCount - 1);
  const flash = useFlashHold(state);
  function changeBank(next) {
    flash.stopAll();
    setBank(next);
  }
  return <section className="desk-scenes" aria-label={t("desk.scenes")}>
    <div className="desk-section-header">
      <h3>{t("desk.scenes")}</h3>
      {bankCount > 1 && <div className="desk-banks" aria-label={t("scenes.bank")}>
        <Button size="sm" variant="secondary" label="‹" aria-label={t("desk.previousBank")}
          isDisabled={bank === 0} onClick={() => changeBank(bank - 1)} />
        <span aria-live="polite">{bank + 1}/{bankCount}</span>
        <Button size="sm" variant="secondary" label="›" aria-label={t("desk.nextBank")}
          isDisabled={bank === bankCount - 1} onClick={() => changeBank(bank + 1)} />
      </div>}
    </div>
    <div className="desk-scene-grid" data-size={size} style={{ "--desk-slots": size }}>
      {slots.map((scene, index) => <SceneStrip key={scene ? `scene:${scene.id}` : `slot:${index}`}
        scene={scene} state={state} flash={flash} t={t} />)}
    </div>
  </section>;
}

export default function DeskWorkspace({
  state, scenes = state.config?.scenes ?? EMPTY, liveMode = false, hidePageBar = false,
  pageId, onPageChange, onBlackout, onBlackoutClear,
}) {
  const { t } = useLanguage();
  const localId = useId();
  const id = hidePageBar && liveMode ? LIVE_DESK_ID : localId;
  const [selected, setSelected] = useState(null);
  const [editing, setEditing] = useState(null);
  const deskPages = state.deskPages ?? EMPTY;
  const groups = resolveGroupMasters(state.config?.groups ?? EMPTY, state.groupMasters, state.groupMastersSupported);
  const hasGroups = groups.length > 0;
  const size = deskSlotCount(state);
  const pages = resolveDeskPages(deskPages, scenes, size);
  const page = selectedDeskPage(pages, onPageChange ? pageId : selected);
  const blackoutActive = state.status?.blackout?.phase === "active";
  const show = state.config?.show;

  function select(next) {
    setSelected(next);
    onPageChange?.(next);
  }

  return <div className="desk-workspace">
    {!hidePageBar && <PageBar id={id} pages={pages} selected={page.id} onSelect={select} t={t}
      automatic={!deskPages.length}
      actions={!liveMode && <div className="desk-page-actions">
        <StopAllScenes state={state} t={t} />
        <Button size="sm" variant="secondary" label={t("desk.editPages")}
          onClick={() => setEditing({ show, pages: deskPages, revision: state.config?.revision })} />
      </div>} />}
    <div className="desk-workspace__grid" data-groups={hasGroups} id={`${id}-page`}
      role={!hidePageBar || liveMode ? "tabpanel" : undefined}
      aria-labelledby={!hidePageBar || liveMode ? `${id}-tab-${pages.indexOf(page)}` : undefined}>
      <SceneBank key={JSON.stringify([show, page.id, size])} scenes={page.scenes} size={size} state={state} t={t} />
      {hasGroups && <GroupMastersRack key={show} items={groups} t={t}
        onSet={!getActionFeedback("group.master", state, null, { client: bridge }).blocked
          ? (target, value) => dispatchAction("group.master", { client: bridge, state, target, value, onReport: report }) : undefined}
        onReset={!actionBlockReason("group.reset_all", bridge)
          ? () => dispatchAction("group.reset_all", { client: bridge, state, onReport: report }) : undefined} />}
      <MasterRail key={show} value={state.masterEvidence?.value ?? state.master} blackoutActive={blackoutActive} t={t}
        onSet={bridge.ready("master") ? (v) => bridge.action({ a: "master", v }).catch(report) : undefined}
        onBlackout={onBlackout} onBlackoutClear={onBlackoutClear} />
    </div>
    {editing && editing.show === show && !liveMode && !hidePageBar && <PageEditor
      pages={editing.pages} revision={editing.revision} onClose={() => setEditing(null)} t={t} />}
  </div>;
}
