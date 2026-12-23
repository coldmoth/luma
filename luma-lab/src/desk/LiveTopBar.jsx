import React, { useEffect, useRef, useState } from "react";
import { ActiveDrawerTrigger } from "../ActiveOutputDrawer.jsx";
import { Button } from "@astryxdesign/core/Button";
import { bridge, isArtNetDriver } from "../client.mjs";
import { useLanguage } from "../Language.jsx";
import { LIVE_DESK_ID, PageBar, StopAllScenes } from "./DeskWorkspace.jsx";
import { deskSlotCount, resolveDeskPages, selectedDeskPage } from "./deskModel.mjs";

const HOLD_MS = 1200;

function LiveExitButton({ onExitLive, t }) {
  const hold = useRef(null);
  const hintTimer = useRef(null);
  const [holding, setHolding] = useState(false);
  const [hint, setHint] = useState(false);

  function finish(source) {
    if (!hold.current || (source != null && hold.current.source !== source)) return;
    clearTimeout(hold.current.timer);
    hold.current = null;
    setHolding(false);
  }

  useEffect(() => {
    const cancel = () => finish();
    window.addEventListener("blur", cancel);
    return () => {
      window.removeEventListener("blur", cancel);
      clearTimeout(hold.current?.timer);
      clearTimeout(hintTimer.current);
    };
  }, []);

  function start(source) {
    if (hold.current) return;
    clearTimeout(hintTimer.current);
    setHint(false);
    setHolding(true);
    hold.current = { source, timer: setTimeout(() => {
      finish(source);
      onExitLive();
    }, HOLD_MS) };
  }

  function showHint() {
    clearTimeout(hintTimer.current);
    setHint(true);
    hintTimer.current = setTimeout(() => setHint(false), 2400);
  }

  const message = t("desk.holdToExitLive");
  return <div className="live-exit" style={{ "--live-hold-time": `${HOLD_MS}ms` }} data-holding={holding}>
    <Button className="live-exit__button" size="sm" variant="destructive" label={t("desk.live")} title={message}
      onClick={showHint}
      onPointerDown={(event) => {
        if (event.button !== 0 || !event.isPrimary || hold.current) return;
        event.currentTarget.setPointerCapture(event.pointerId);
        start(event.pointerId);
      }}
      onPointerUp={(event) => finish(event.pointerId)}
      onPointerCancel={(event) => finish(event.pointerId)}
      onLostPointerCapture={(event) => finish(event.pointerId)}
      onKeyDown={(event) => {
        if (event.key !== " " && event.key !== "Enter") return;
        event.preventDefault();
        event.stopPropagation();
        if (!event.repeat) start(event.key);
      }}
      onKeyUp={(event) => {
        if (hold.current?.source !== event.key) return;
        event.preventDefault();
        event.stopPropagation();
        finish(event.key);
        showHint();
      }}
      onBlur={() => finish()} />
    <span className="live-exit__progress" aria-hidden="true" />
    <span className="live-exit__hint" role="status">{hint ? message : ""}</span>
  </div>;
}

export default function LiveTopBar({
  state, page, onNavigate, deskPageId, onDeskPageChange, onExitLive,
  onBlackout, onBlackoutClear, navigationLocked = false,
  activeOutputCount, activeOutputTone, activeDrawerOpen, onOpenActiveDrawer,
}) {
  const { t } = useLanguage();
  const deskPages = state.deskPages ?? [];
  const pages = resolveDeskPages(deskPages, state.config?.scenes, deskSlotCount(state));
  const selected = selectedDeskPage(pages, deskPageId);
  const blackoutActive = state.status?.blackout?.phase === "active";
  const toggleBlackout = blackoutActive ? onBlackoutClear : onBlackout;
  const artNet = isArtNetDriver(state.status);
  const connection = bridge.connectionKey();
  const online = state.connected && !state.connectionStale &&
    (artNet ? !state.status?.artnet?.error : connection === "connection.authenticated");
  const connectionLabel = state.connectionStale ? t("connection.stalledAge", { sec: state.staleAgeSec })
    : artNet ? t(online ? "artnet.outputModeHint" : "artnet.outputDisconnected") : t(connection);
  const show = state.config?.show || state.status?.readiness?.show?.name || "—";

  return <header className="live-top-bar">
    <div className="live-top-bar__left">
      <span className="live-top-bar__dot" data-status={online ? (artNet ? "artnet" : "online") : "offline"}
        role="img" aria-label={connectionLabel} title={connectionLabel} />
      <span className="live-top-bar__show" title={show}>{show}</span>
      <nav className="live-top-bar__views" aria-label={t("nav.main")}>
        {["scenes", "hall"].map((id) => <Button key={id} size="sm"
          variant={page === id ? "primary" : "secondary"}
          label={t(id === "scenes" ? "scenes.viewDesk" : "nav.hall")}
          aria-current={page === id ? "page" : undefined} isDisabled={navigationLocked && page !== id}
          onClick={() => onNavigate(id)} />)}
      </nav>
    </div>
    {page === "scenes" && <PageBar id={LIVE_DESK_ID} pages={pages} selected={selected.id}
      onSelect={onDeskPageChange} t={t} automatic={!deskPages.length} />}
    <div className="live-top-bar__right">
      <StopAllScenes state={state} t={t} />
      {page === "hall" && <Button className="live-top-bar__blackout" size="sm"
        variant={blackoutActive ? "primary" : "destructive"}
        label={blackoutActive ? t("desk.clearBlackout") : "BLACKOUT"}
        isDisabled={!toggleBlackout} onClick={toggleBlackout} />}
      <ActiveDrawerTrigger count={activeOutputCount} tone={activeOutputTone}
        isOpen={activeDrawerOpen} onClick={onOpenActiveDrawer} />
      <LiveExitButton onExitLive={onExitLive} t={t} />
    </div>
  </header>;
}
