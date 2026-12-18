import React, { useEffect, useRef, useState } from "react";
import { Button } from "@astryxdesign/core/Button";
import { clamp } from "../model.mjs";

const KEY_DELTA = { ArrowUp: 1, ArrowDown: -1, PageUp: 10, PageDown: -10 };
const UPDATE_INTERVAL = 75;

export default function FaderStrip({
  variant, label, value, color, status, active = false, disabled = false, empty = false,
  onChange, action, actionSlot,
}) {
  const [draft, setDraft] = useState(null);
  const positioner = useRef(null);
  const gesture = useRef(null);
  const updateId = useRef(0);
  const locked = disabled || !onChange;
  const level = Number.isFinite(value) ? Math.round(clamp(value)) : null;
  const shown = draft ?? level;

  useEffect(() => {
    if (!locked) return;
    gesture.current = null;
    updateId.current++;
    setDraft(null);
  }, [locked]);

  function send(next, final) {
    const id = ++updateId.current;
    setDraft(next);
    Promise.resolve().then(() => onChange(next)).then(settle, settle);
    function settle() {
      if (final && id === updateId.current && !gesture.current) setDraft(null);
    }
  }

  function move(event, final = false) {
    const drag = gesture.current;
    if (locked || drag?.pointerId !== event.pointerId) return;
    const rect = positioner.current.getBoundingClientRect();
    const next = Math.round(clamp((rect.bottom - event.clientY + drag.offset) / rect.height * 100));
    setDraft(next);
    if (final) {
      gesture.current = null;
      send(next, true);
    } else if (next !== drag.sent && performance.now() - drag.sentAt >= UPDATE_INTERVAL) {
      drag.sent = next;
      drag.sentAt = performance.now();
      send(next, false);
    }
  }

  function start(event) {
    if (locked || gesture.current || event.button !== 0) return;
    event.preventDefault();
    event.currentTarget.focus({ preventScroll: true });
    event.currentTarget.setPointerCapture(event.pointerId);
    const handle = event.target.closest(".desk-fader__handle");
    const handleRect = handle?.getBoundingClientRect();
    gesture.current = {
      pointerId: event.pointerId,
      offset: handleRect ? event.clientY - (handleRect.top + handleRect.height / 2) : 0,
      sent: handleRect ? shown : null,
      sentAt: -Infinity,
    };
    move(event);
  }

  function cancel(event) {
    if (gesture.current?.pointerId !== event.pointerId) return;
    gesture.current = null;
    updateId.current++;
    setDraft(null);
  }

  function keyDown(event) {
    const { key } = event;
    if (!Object.hasOwn(KEY_DELTA, key) && key !== "Home" && key !== "End") return;
    event.preventDefault();
    event.stopPropagation();
    if (locked || gesture.current || (shown == null && key !== "Home" && key !== "End")) return;
    const next = key === "Home" ? 0 : key === "End" ? 100 : clamp(shown + KEY_DELTA[key]);
    if (next !== shown) send(next, true);
  }

  return <div className="desk-fader" data-variant={variant} data-active={active} data-empty={empty}
    style={{ "--desk-strip-color": color || undefined }}>
    <div className="desk-fader__heading">
      <span className="desk-fader__dot" title={status} aria-hidden="true" />
      <span className="desk-fader__label" title={label}>{label}</span>
    </div>
    <div className="desk-fader__readout" aria-hidden="true">{shown == null ? "—" : `${shown}%`}</div>
    <div className="desk-fader__control" role={empty ? undefined : "slider"}
      data-unknown={shown == null} tabIndex={empty || locked ? undefined : 0}
      aria-label={empty ? undefined : label} aria-description={status} aria-orientation={empty ? undefined : "vertical"}
      aria-disabled={empty ? undefined : locked} aria-valuemin={empty ? undefined : 0}
      aria-valuemax={empty ? undefined : 100} aria-valuenow={shown ?? undefined}
      aria-valuetext={empty ? undefined : (shown == null ? "—" : `${shown}%`)}
      onPointerDown={start} onPointerMove={move} onPointerUp={(event) => move(event, true)}
      onPointerCancel={cancel} onLostPointerCapture={cancel} onKeyDown={keyDown}>
      <div className="desk-fader__positioner" ref={positioner} style={{ "--desk-level": `${shown ?? 0}%` }}>
        <div className="desk-fader__track" />
        <div className="desk-fader__fill" />
        <div className="desk-fader__handle" />
      </div>
    </div>
    <div className="desk-fader__action">
      {actionSlot ?? (action && <Button size="sm" label={action.label} variant={action.variant ?? "secondary"}
        isDisabled={action.disabled} onClick={action.onClick} />)}
    </div>
  </div>;
}
