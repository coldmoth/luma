import { Collapsible } from "@astryxdesign/core/Collapsible";
import { useLanguage } from "./Language.jsx";
import { errorMessage } from "./errors.mjs";
import React, { useEffect, useRef, useState } from "react";
import { Button } from "@astryxdesign/core/Button";
import { ButtonGroup } from "@astryxdesign/core/ButtonGroup";
import { Action, EvidenceDot, Range, useStored } from "./ui.jsx";
import { FixtureGlyph, Icon } from "./Icons.jsx";
import { bridge, isArtNetDriver } from "./client.mjs";
import RgbwSliders from "./RgbwSliders.jsx";
import { allFixturesLocked, lockedFixtureIds } from "./LockedFixturesBanner.jsx";
import {
  supports,
  fixtureKind,
  displayValues,
  commonValue,
  currentDimmer,
  headFollowInfo,
  dimmerSupportCount,
  rgbToHex,
  visibleLitColor,
  hexToRGB,
  hsvToHex,
  hexToHSV,
  clamp,
} from "./model.mjs";

export const SWATCHES = [
  "#fff0d5",
  "#ffbd77",
  "#ff587d",
  "#aa87ff",
  "#568aff",
  "#39d8b5",
  "#ffffff",
];

const RANGE_KEYS = new Set([
  "ArrowLeft",
  "ArrowRight",
  "ArrowUp",
  "ArrowDown",
  "Home",
  "End",
  "PageUp",
  "PageDown",
]);

export function FatDimmerFader({
  label,
  value,
  evidence = "unknown",
  accentColor = "#b49cfa",
  disabled = false,
  onCommit,
  keyboardBasis,
}) {
  const { t } = useLanguage();
  const [draft, setDraft] = useState(null);
  const draftRef = useRef(null);
  const dragging = useRef(false);
  const keyBasis = useRef(null);

  useEffect(() => {
    if (!dragging.current) {
      draftRef.current = null;
      setDraft(null);
    }
  }, [value, disabled]);

  const known = typeof value === "number";
  const n = draft ?? (known ? value : 0);
  const fillPct = draft !== null || known ? clamp(n, 0, 100) : 0;
  const text =
    draft !== null || known
      ? `${t("shell.number", { value: Math.round(n) })}%`
      : value === "mixed"
        ? t("common.mixed")
        : "—";

  const commit = (basis = null) => {
    dragging.current = false;
    const target = draftRef.current;
    draftRef.current = null;
    setDraft(null);
    if (target !== null && !disabled) {
      onCommit(target, basis);
    }
  };

  function pctFromPointer(e) {
    const rect = e.currentTarget.getBoundingClientRect();
    if (!rect.width) return n;
    return Math.round(clamp(((e.clientX - rect.left) / rect.width) * 100, 0, 100));
  }

  return (
    <div
      className={`fat-fader-track ${disabled ? "disabled" : ""} ${!known && draft === null ? "unknown" : ""}`}
      style={{ "--fader-color": accentColor || "#b49cfa" }}
    >
      <div className="fat-fader-fill" style={{ width: `${fillPct}%` }} />
      <div className="fat-fader-content">
        <span className="fat-fader-label">{label}</span>
        <span className="field-value-group">
          <output className="dimmer-readout">{text}</output>
          <EvidenceDot evidence={evidence} />
        </span>
      </div>
      <input
        className="fat-fader-input"
        aria-label={label}
        type="range"
        min={0}
        max={100}
        step={1}
        value={n}
        aria-valuetext={known || draft !== null || value === "mixed" ? text : t("common.unknownValue")}
        data-unknown={!known && draft === null}
        disabled={disabled}
        onPointerDown={(e) => {
          if (disabled) return;
          if (e.pointerType !== "touch" && e.button !== 0) return;
          e.preventDefault();
          e.currentTarget.focus({ preventScroll: true });
          keyBasis.current = null;
          dragging.current = true;
          e.currentTarget.setPointerCapture(e.pointerId);
          const next = pctFromPointer(e);
          draftRef.current = next;
          setDraft(next);
        }}
        onPointerMove={(e) => {
          if (!dragging.current || disabled) return;
          const next = pctFromPointer(e);
          draftRef.current = next;
          setDraft(next);
        }}
        onPointerUp={(e) => {
          if (!dragging.current) return;
          if (e.currentTarget.hasPointerCapture(e.pointerId)) {
            e.currentTarget.releasePointerCapture(e.pointerId);
          }
          commit();
        }}
        onPointerCancel={() => {
          dragging.current = false;
          draftRef.current = null;
          setDraft(null);
        }}
        onChange={(e) => {
          const next = Number(e.target.value);
          draftRef.current = next;
          setDraft(next);
        }}
        onKeyDown={(e) => {
          if (!keyboardBasis || !RANGE_KEYS.has(e.key)) return;
          const basis = keyboardBasis();
          if (!dragging.current && basis !== null && keyBasis.current === null && !e.repeat) {
            keyBasis.current = basis;
          }
          if (dragging.current || basis === null || keyBasis.current !== basis) {
            e.preventDefault();
          }
        }}
        onKeyUp={(e) => {
          if (!RANGE_KEYS.has(e.key) || (keyboardBasis && dragging.current)) return;
          const basis = keyBasis.current;
          keyBasis.current = null;
          if (!keyboardBasis || (basis !== null && keyboardBasis() === basis)) {
            commit(basis);
          } else {
            draftRef.current = null;
            setDraft(null);
          }
        }}
        onBlur={() => {
          dragging.current = false;
          keyBasis.current = null;
          draftRef.current = null;
          setDraft(null);
        }}
      />
    </div>
  );
}

function useDimmerState(state, values, selectionSerial, send, fixtureEditingBlocked) {
  const current = currentDimmer(state);
  const count = dimmerSupportCount(state);
  const total = state.selected.length;
  const disabled = fixtureEditingBlocked || state.selecting || count !== total || !bridge.ready("dim");
  const roundedValues = values.map((v) => (typeof v.dim === "number" ? Math.round(v.dim) : null));
  const knownRounded = roundedValues.filter((v) => v !== null);
  const shownDim =
    current === "mixed"
      ? "mixed"
      : typeof current === "number"
        ? Math.round(current)
        : knownRounded.length === 0
          ? null
          : new Set(knownRounded).size > 1 || knownRounded.length !== values.length
            ? "mixed"
            : knownRounded[0];
  const sliderValue = typeof shownDim === "number" ? shownDim : shownDim === "mixed" ? "mixed" : null;
  const evidence =
    typeof current === "number" || current === "mixed"
      ? "confirmed"
      : values.some((v) => v.quality.dim === "pending")
        ? "pending"
        : values.some((v) => v.quality.dim === "unconfirmed")
          ? "unconfirmed"
          : shownDim !== null
            ? "last"
            : "unknown";

  function apply(value, basis = null) {
    const latest = bridge.state;
    if (
      bridge.selectionSerial !== selectionSerial ||
      latest.selecting ||
      !latest.selected.length ||
      dimmerSupportCount(latest) !== latest.selected.length ||
      !bridge.ready("dim")
    ) {
      return;
    }
    send(
      { a: "dim", v: value },
      basis === null ? undefined : () => currentDimmer(bridge.state) === basis,
    );
  }

  function keyboardBasis() {
    return typeof current === "number" &&
      bridge.selectionSerial === selectionSerial &&
      currentDimmer(bridge.state) === current
      ? current
      : null;
  }

  return { count, total, disabled, shownDim, sliderValue, evidence, apply, keyboardBasis };
}

function DimmerControl({ state, values, selectionSerial, send, accentColor, fixtureEditingBlocked }) {
  const { t } = useLanguage();
  const dim = useDimmerState(state, values, selectionSerial, send, fixtureEditingBlocked);

  return (
    <section
      className="dimmer-control"
      aria-label={t("tool.dim")}
      title={errorMessage(bridge.blockReason("dim"), t)}
    >
      {dim.count !== dim.total && (
        <p className="capability-note">{t("inspector.dimUnavailable", { count: dim.count, total: dim.total })}</p>
      )}
      <FatDimmerFader
        label={t("tool.dim")}
        value={dim.sliderValue}
        evidence={dim.evidence}
        accentColor={accentColor}
        disabled={dim.disabled}
        keyboardBasis={dim.keyboardBasis}
        onCommit={(value, basis) => dim.apply(Math.round(value), basis)}
      />
      <ButtonGroup
        className="dimmer-presets"
        label={t("inspector.dimPresets")}
        size="sm"
        isDisabled={dim.disabled}
      >
        {[0, 25, 50, 75, 100].map((preset) => (
          <Button
            key={preset}
            label={`${preset}%`}
            variant={dim.shownDim === preset ? "primary" : "secondary"}
            size="sm"
            isDisabled={dim.disabled}
            aria-pressed={dim.shownDim === preset}
            onClick={() => dim.apply(preset)}
          />
        ))}
      </ButtonGroup>
    </section>
  );
}

export function TactileCapsule({
  state,
  selected,
  groupLabel,
  isMatchedGroup,
  tools,
  fade,
  selectionEditing,
  onClear,
  onCreateGroup,
  onExpand,
  inert = false,
}) {
  const { t } = useLanguage();
  const values = selected.map((f) => displayValues(state, f.id));
  const editingSelection = useRef(selectionEditing);
  editingSelection.current = selectionEditing;
  const allLocked = allFixturesLocked(state);

  function send(a, validate) {
    if (editingSelection.current || allFixturesLocked(bridge.state)) return Promise.resolve(false);
    return bridge
      .control(a, () => !editingSelection.current && !allFixturesLocked(bridge.state) && (!validate || validate()))
      .then(() => true)
      .catch((e) => {
        bridge.report(e);
        return false;
      });
  }

  const common = (key) =>
    selected.length > 0 &&
    selected.every((f) => supports(f, key, state.config)) &&
    !selected.some((f) => (state.status?.no_attr?.[key] || []).includes(f.type));

  const allowed = (key, action = key) => !allLocked && !state.selecting && common(key) && bridge.ready(action);
  const rgb = commonValue(values, "rgb");
  const hex = Array.isArray(rgb) ? rgbToHex(rgb) : null;
  const primaryColor = hex || "#b49cfa";
  const hasPos = tools.pos !== false && common("pos");
  const dim = useDimmerState(state, values, bridge.selectionSerial, send, allLocked);
  const title =
    selected.length === 1
      ? selected[0].label
      : groupLabel || t("common.selectedCount", { count: selected.length });

  const applyColor = (c) => {
    if (!allowed("color")) return;
    const [r, g, b] = hexToRGB(c);
    send({ a: "color", r, g, b, fade });
  };

  return (
    <div className="tactile-capsule" inert={inert || undefined}>
      <div className="capsule-head">
        <div className="capsule-identity">
          <span
            className="capsule-dot"
            style={{ background: primaryColor, boxShadow: `0 0 10px ${primaryColor}` }}
          />
          <strong className="capsule-title" title={title}>
            {title}
          </strong>
          <span className="capsule-count">{t("inspector.countShort", { count: selected.length })}</span>
        </div>
        <div className="capsule-actions">
          {!isMatchedGroup && onCreateGroup && (
            <button
              type="button"
              className="capsule-btn"
              disabled={!bridge.ready("group_save") || selectionEditing}
              onClick={onCreateGroup}
            >
              {t("hall.addGroupShort")}
            </button>
          )}
          <button
            type="button"
            className="capsule-btn capsule-expand"
            disabled={selectionEditing}
            onClick={onExpand}
          >
            <span>{t(hasPos ? "inspector.morePos" : "inspector.moreColor")}</span>
            <Icon name="chevronUp" size={13} />
          </button>
          <button
            type="button"
            className="unselect capsule-clear"
            aria-label={t("common.clearSelection")}
            title={t("common.clearSelection")}
            disabled={selectionEditing}
            onClick={onClear}
          >
            <Icon name="close" size={15} />
          </button>
        </div>
      </div>

      <section
        className="dimmer-control capsule-dimmer"
        aria-label={t("tool.dim")}
        title={errorMessage(bridge.blockReason("dim"), t)}
      >
        {dim.count !== dim.total && (
          <p className="capability-note compact">
            {t("inspector.dimUnavailable", { count: dim.count, total: dim.total })}
          </p>
        )}
        <FatDimmerFader
          label={t("tool.dim")}
          value={dim.sliderValue}
          evidence={dim.evidence}
          accentColor={primaryColor}
          disabled={dim.disabled}
          keyboardBasis={dim.keyboardBasis}
          onCommit={(value, basis) => dim.apply(Math.round(value), basis)}
        />
      </section>

      <div className="capsule-bottom-row">
        {tools.color !== false && common("color") ? (
          <div className="capsule-swatches" role="group" aria-label={t("tool.color")}>
            {SWATCHES.map((c) => (
              <button
                key={c}
                type="button"
                aria-label={t("common.colorValue", { color: c })}
                disabled={!allowed("color")}
                style={{ "--swatch": c }}
                className={hex === c ? "selected" : ""}
                onClick={() => applyColor(c)}
              />
            ))}
          </div>
        ) : (
          <span className="capsule-color-muted">{t("inspector.colorUnavailable")}</span>
        )}
        <div className="capsule-quick-dim">
          <button
            type="button"
            className={`capsule-dim-btn ${dim.shownDim === 0 ? "active" : ""}`}
            disabled={dim.disabled}
            onClick={() => dim.apply(0)}
          >
            0%
          </button>
          <button
            type="button"
            className={`capsule-dim-btn ${dim.shownDim === 100 ? "active" : ""}`}
            disabled={dim.disabled}
            onClick={() => dim.apply(100)}
          >
            100%
          </button>
        </div>
      </div>
    </div>
  );
}

function ColorControl({
  value,
  rgbValue,
  wPct,
  hasWhite,
  whiteDisabled,
  disabled,
  send,
  fade,
  evidence,
  title,
  showPalette = true,
  showExact = true,
}) {
  const { t } = useLanguage();
  const [draft, setDraft] = useState(value || "#aa87ff");
  const [recent, setRecent] = useStored("recentColors", []);
  const [saved, setSaved] = useStored("savedColors", []);
  const [mode, setMode] = useState("RGB");
  const dragging = useRef(false);
  const fadeTargetRgb = useRef(null);
  const followColorFade = Number(fade) > 0 && Boolean(value);

  useEffect(() => {
    if (value) setDraft(value);
  }, [value]);

  useEffect(() => {
    if (!followColorFade) {
      fadeTargetRgb.current = null;
      return;
    }
    const target = fadeTargetRgb.current;
    if (target && Array.isArray(rgbValue) && target.every((c, i) => Math.abs((rgbValue[i] ?? 0) - c) <= 1)) {
      fadeTargetRgb.current = null;
    }
  }, [followColorFade, rgbValue]);

  const apply = (c) => {
    if (!/^#[0-9a-f]{6}$/i.test(c)) return;
    setDraft(followColorFade ? value : c);
    const [r, g, b] = hexToRGB(c);
    fadeTargetRgb.current = followColorFade ? [r, g, b] : null;
    send({ a: "color", r, g, b, fade });
    setRecent((v) => [c, ...v.filter((x) => x !== c)].slice(0, 7));
  };

  const hsv = hexToHSV(/^#[0-9a-f]{6}$/i.test(draft) ? draft : "#aa87ff");
  const rgb = hexToRGB(/^#[0-9a-f]{6}$/i.test(draft) ? draft : "#aa87ff");

  function wheel(e, commit = false) {
    const r = e.currentTarget.getBoundingClientRect();
    const x = e.clientX - r.left - r.width / 2;
    const y = e.clientY - r.top - r.height / 2;
    const h = ((Math.atan2(y, x) * 180) / Math.PI + 360) % 360;
    const s = clamp((Math.hypot(x, y) / (r.width / 2)) * 100);
    const c = hsvToHex(h, s, 100);
    setDraft(c);
    if (commit) apply(c);
  }

  return (
    <section className="color-control" title={title}>
      <div className="field-top">
        <span>{t("tool.color")}</span>
        <span className="field-value-group">
          <output>{value ? value.toUpperCase() : "—"}</output>
          <EvidenceDot evidence={value ? evidence : "unknown"} />
        </span>
      </div>
      <div className="swatches">
        {SWATCHES.map((c) => (
          <button
            key={c}
            type="button"
            aria-label={t("common.colorValue", { color: c })}
            disabled={disabled}
            style={{ "--swatch": c }}
            className={value === c ? "selected" : ""}
            onClick={() => apply(c)}
          />
        ))}
      </div>
      <div className="color-picker">
        <div
          className={`color-wheel ${disabled ? "disabled" : ""}`}
          role="group"
          aria-label={t("inspector.colorWheel")}
          aria-disabled={disabled}
          onPointerDown={(e) => {
            if (disabled) return;
            dragging.current = true;
            e.currentTarget.setPointerCapture(e.pointerId);
            wheel(e);
          }}
          onPointerMove={(e) => {
            if (dragging.current && !disabled) wheel(e);
          }}
          onPointerUp={(e) => {
            if (dragging.current && !disabled) wheel(e, true);
            dragging.current = false;
          }}
          onPointerCancel={() => (dragging.current = false)}
        >
          <span
            style={{
              left: `calc(50% - 5px + ${Math.cos((hsv[0] * Math.PI) / 180) * hsv[1] * 0.46}%)`,
              top: `calc(50% - 5px + ${Math.sin((hsv[0] * Math.PI) / 180) * hsv[1] * 0.46}%)`,
            }}
          />
        </div>
        {(showExact || showPalette) && (
          <div className="color-entry">
            {showExact && (
              <>
                <span>HEX</span>
                <form
                  onSubmit={(e) => {
                    e.preventDefault();
                    apply(draft);
                  }}
                >
                  <input
                    aria-label={t("inspector.colorHex")}
                    value={draft.toUpperCase()}
                    maxLength={7}
                    disabled={disabled}
                    onChange={(e) => setDraft(e.target.value)}
                  />
                  <button
                    aria-label={t("inspector.applyColor")}
                    disabled={disabled || !/^#[0-9a-f]{6}$/i.test(draft)}
                  >
                    <Icon name="check" size={15} />
                  </button>
                </form>
              </>
            )}
            {showPalette && (
              <button
                type="button"
                className="text-button"
                disabled={disabled || !/^#[0-9a-f]{6}$/i.test(draft)}
                onClick={() => setSaved((v) => [...new Set([...v, draft])].slice(-14))}
              >
                {t("inspector.saveColor")}
              </button>
            )}
          </div>
        )}
      </div>
      {showExact && (
        <>
          <Collapsible
            className="color-advanced"
            data-rgbw-collapsible=""
            trigger={<>{t(hasWhite ? "inspector.rgbw.channelsRgbw" : "inspector.rgbw.channelsRgb")} <span>{hasWhite ? "RGBW %" : "RGB %"}</span></>}
            defaultIsOpen={false}
          >
            <RgbwSliders
              rgb={Array.isArray(rgbValue) ? rgbValue : rgb}
              wPct={wPct}
              hasWhite={hasWhite}
              disabled={disabled}
              whiteDisabled={whiteDisabled}
              onRgbChange={(nextRgb, channelIndex, channelValue) => {
                let target = nextRgb;
                if (followColorFade && Number.isInteger(channelIndex)) {
                  const base = fadeTargetRgb.current || (Array.isArray(rgbValue) ? rgbValue : rgb);
                  target = base.map((component, i) => (i === channelIndex ? channelValue : component));
                  fadeTargetRgb.current = target;
                } else {
                  fadeTargetRgb.current = null;
                  setDraft(rgbToHex(target));
                }
                send({ a: "color", r: target[0], g: target[1], b: target[2], fade });
              }}
              onWhiteChange={(v) => send({ a: "white", v, fade })}
            />
          </Collapsible>
          <Collapsible className="color-advanced" trigger={<>{t("inspector.exactValues")} <span>{mode} / HSV</span></>} defaultIsOpen={false}>
            <div className="segments">
              <button type="button" className={mode === "RGB" ? "active" : ""} onClick={() => setMode("RGB")}>
                RGB
              </button>
              <button type="button" className={mode === "HSV" ? "active" : ""} onClick={() => setMode("HSV")}>
                HSV
              </button>
            </div>
            <div className="color-numbers">
              {(mode === "RGB" ? ["R", "G", "B"] : ["H", "S", "V"]).map((name, i) => (
                <label key={name}>
                  {name}
                  <input
                    aria-label={name}
                    type="number"
                    min="0"
                    max={mode === "HSV" && i === 0 ? 359 : 100}
                    value={(mode === "RGB" ? rgb : hsv)[i]}
                    disabled={disabled || !/^#[0-9a-f]{6}$/i.test(draft)}
                    onChange={(e) => {
                      const v = [...(mode === "RGB" ? rgb : hsv)];
                      v[i] = clamp(Number(e.target.value), 0, mode === "HSV" && i === 0 ? 359 : 100);
                      setDraft(mode === "RGB" ? rgbToHex(v) : hsvToHex(...v));
                    }}
                  />
                </label>
              ))}
            </div>
            <Action disabled={disabled} onClick={() => apply(draft)}>
              {t("common.apply")}
            </Action>
          </Collapsible>
        </>
      )}
      {showPalette && (saved.length > 0 || recent.length > 0) && (
        <Collapsible className="color-advanced" trigger={t("inspector.savedRecentColors")} defaultIsOpen={false}>
          {[
            [t("inspector.savedColors"), saved],
            [t("inspector.recent"), recent],
          ].map(([name, list]) => (
            <div key={name}>
              <small>{name}</small>
              <div className="swatches">
                {list.map((c) => (
                  <button
                    key={c}
                    type="button"
                    style={{ "--swatch": c }}
                    aria-label={`${name}: ${c}`}
                    disabled={disabled}
                    onClick={() => apply(c)}
                  />
                ))}
              </div>
            </div>
          ))}
        </Collapsible>
      )}
    </section>
  );
}

export function Joystick({ disabled, step, send, identity }) {
  const { t } = useLanguage();
  const vector = useRef([0, 0]);
  const timer = useRef(null);
  const pending = useRef(false);
  const [knob, setKnob] = useState([0, 0]);

  function stop() {
    clearInterval(timer.current);
    timer.current = null;
    vector.current = [0, 0];
    setKnob([0, 0]);
  }

  useEffect(() => {
    stop();
    window.addEventListener("blur", stop);
    const vis = () => {
      if (document.hidden) stop();
    };
    document.addEventListener("visibilitychange", vis);
    return () => {
      stop();
      window.removeEventListener("blur", stop);
      document.removeEventListener("visibilitychange", vis);
    };
  }, [identity, disabled]);

  function update(e) {
    const r = e.currentTarget.getBoundingClientRect();
    const x = clamp((e.clientX - r.left - r.width / 2) / (r.width / 2), -1, 1);
    const y = clamp((r.top + r.height / 2 - e.clientY) / (r.height / 2), -1, 1);
    vector.current = [x, y];
    setKnob([x * r.width * 0.32, -y * r.height * 0.32]);
  }

  return (
    <div
      className={`joystick ${disabled ? "disabled" : ""}`}
      aria-label={t("inspector.joystick")}
      aria-disabled={disabled}
      onPointerDown={(e) => {
        if (disabled) return;
        if (timer.current) return;
        update(e);
        e.currentTarget.setPointerCapture(e.pointerId);
        timer.current = setInterval(async () => {
          if (disabled || pending.current) return;
          const [x, y] = vector.current;
          const curve = (n) => (Math.abs(n) < 0.08 ? 0 : Math.sign(n) * n * n);
          if (!curve(x) && !curve(y)) return;
          pending.current = true;
          try {
            const accepted = await send({
              a: "jog",
              pan: curve(x) * step,
              tilt: curve(y) * step,
            });
            if (accepted === false) stop();
          } catch {
            stop();
          } finally {
            pending.current = false;
          }
        }, 100);
      }}
      onPointerMove={(e) => {
        if (timer.current) update(e);
      }}
      onPointerUp={stop}
      onPointerCancel={stop}
      onLostPointerCapture={stop}
    >
      <span className="axis-h" />
      <span className="axis-v" />
      <span className="joystick-label">PAN / TILT</span>
      <span className="joystick-knob" style={{ transform: `translate(${knob[0]}px,${knob[1]}px)` }}>
        <Icon name="move" size={17} />
      </span>
    </div>
  );
}

function FixtureLockControls({ ids, lockedIds, allLocked, disabled, send }) {
  const { t } = useLanguage();
  const tooltip = errorMessage(bridge.blockReason("fixture_lock"), t);
  return (
    <div className="fixture-override-controls">
      <Button size="sm" variant="secondary" className={allLocked ? "is-locked" : undefined}
        label={t(allLocked ? "fixtureLock.unlock" : "fixtureLock.lock")}
        icon={<Icon name={allLocked ? "unlock" : "lock"} size={14} />}
        isDisabled={disabled} tooltip={tooltip} data-fixture-lock-btn=""
        onClick={() => send({ a: "fixture_lock", ids, locked: !allLocked })} />
      {lockedIds.length > 0 && !allLocked && <>
        <Button size="sm" variant="secondary" className="is-locked"
          label={t("fixtureLock.unlockSome", { count: lockedIds.length })}
          icon={<Icon name="unlock" size={14} />} isDisabled={disabled} tooltip={tooltip}
          onClick={() => send({ a: "fixture_lock", ids: lockedIds, locked: false })} />
        <small className="fixture-lock-mixed">{t("fixtureLock.mixed")}</small>
      </>}
    </div>
  );
}

export default function Inspector({
  selectionEditing,
  state,
  selected,
  step,
  setStep,
  tools,
  visuals,
  groupLabel,
  isMatchedGroup = false,
  fade,
  setFade,
  onClear,
  onCreateGroup,
  onStartFollow,
  onSetupFollow,
  followBlockedTitle,
  hideHeader = false,
  showColorPalette = true,
  showExactColor = true,
  showFixtureLock = true,
  showFollowButton = true,
}) {
  const { t } = useLanguage();
  const values = selected.map((f) => displayValues(state, f.id));
  const f = selected[0];
  const common = (key) =>
    selected.length > 0 &&
    selected.every((item) => supports(item, key, state.config)) &&
    !selected.some((item) => (state.status?.no_attr?.[key] || []).includes(item.type));

  const focusHeads = selected.filter((item) => supports(item, "pos", state.config))
    .map((item) => ({ id: item.id, ...headFollowInfo(state.config?.focus_markers, item.id) }));
  const readyHead = focusHeads.find((item) => item.ready);
  const bestHead = focusHeads.reduce((best, item) => !best || item.count > best.count ? item : best, null);

  const editingSelection = useRef(selectionEditing);
  editingSelection.current = selectionEditing;

  function send(a, validate) {
    const canSend = () => !editingSelection.current &&
      (a.a === "fixture_lock" || !allFixturesLocked(bridge.state));
    if (!canSend()) return Promise.resolve(false);
    return bridge
      .control(a, () => canSend() && (!validate || validate()))
      .then(() => true)
      .catch((e) => {
        bridge.report(e);
        return false;
      });
  }

  const val = (key) => commonValue(values, key);
  const isArtNet = isArtNetDriver(state.status);
  const selectedIds = selected.map((fixture) => fixture.id);
  const lockedIds = isArtNet ? lockedFixtureIds(state, selectedIds) : [];
  const allLocked = lockedIds.length > 0 && lockedIds.length === selectedIds.length;
  const fixtureEditingBlocked = allLocked || selectionEditing;
  const canLock = bridge.ready("fixture_lock");
  const whiteFixture = selected.find((fixture) =>
    Array.isArray(fixture.channels) && fixture.channels.some((ch) => ch.role === "white"));
  const whiteValue = state.live?.[whiteFixture?.id]?.w ?? state.shown?.[whiteFixture?.id]?.w;
  const rgb = val("rgb");
  const hex = val("dim") > 0 ? visibleLitColor(rgb) : Array.isArray(rgb) ? rgbToHex(rgb) : null;
  const kind = visuals[f.id] || fixtureKind(f);
  const fresh = values.every((v) => v.source === "readback");
  const headerEvidence = fresh
    ? "confirmed"
    : values.some((v) => v.source === "pending")
      ? "pending"
      : values.some((v) => v.source === "last")
        ? "last"
        : "unknown";
  const source = fresh
    ? t("inspector.sourceFresh")
    : values.some((v) => v.source === "pending")
      ? t("inspector.sourcePending")
      : values.some((v) => v.source === "last")
        ? t("inspector.sourceLast")
        : t("inspector.sourceUnknown");
  const allowed = (key, action = key) => !fixtureEditingBlocked && !state.selecting && common(key) && bridge.ready(action);
  const shownAngle = (key) => {
    const v = val(key);
    const spec = state.config?.attrs?.[key];
    return typeof v === "number" && spec ? spec.min + (v / 100) * (spec.max - spec.min) : v;
  };

  return (
    <aside className="inspector">
      {!hideHeader && (
        <div className="inspect-title">
          <div
            className="inspect-symbol"
            style={{ "--symbol-glow": hex || "#b49cfa" }}
          >
            <FixtureGlyph kind={kind} size={26} color={hex || "#c4b0ff"} />
          </div>
          <div className="inspect-title-text">
            <h2>
              {selected.length === 1
                ? f.label
                : groupLabel || t("shell.fixtureCount", { count: selected.length })}
            </h2>
            <p>
              {selected.length === 1
                ? `ID ${String(f.id).padStart(2, "0")} · ${f.type}`
                : t("inspector.sharedControls", { count: selected.length })}
            </p>
          </div>
          <div className="inspect-header-actions">
            <EvidenceDot evidence={headerEvidence} label={source} className="inspect-status-dot" />
            {!isMatchedGroup && onCreateGroup && (
              <button
                type="button"
                className="inspect-group-btn"
                disabled={!bridge.ready("group_save") || selectionEditing}
                onClick={onCreateGroup}
              >
                {t("hall.addGroupShort")}
              </button>
            )}
            {onClear && (
              <button
                type="button"
                className="unselect inspect-clear-btn"
                aria-label={t("common.clearSelection")}
                title={t("common.clearSelection")}
                disabled={selectionEditing}
                onClick={onClear}
              >
                <Icon name="close" size={15} />
              </button>
            )}
          </div>
        </div>
      )}
      {bridge.blockReason("dim") && (
        <p className="capability-note" role="status">
          {errorMessage(bridge.blockReason("dim"), t)}
        </p>
      )}
      <div className="inspect-controls">
        <DimmerControl
          key={bridge.selectionSerial}
          selectionSerial={bridge.selectionSerial}
          state={state}
          values={values}
          send={send}
          fixtureEditingBlocked={fixtureEditingBlocked}
          accentColor={hex || "#b49cfa"}
        />
        {showFixtureLock && isArtNet && selectedIds.length > 0 && <FixtureLockControls
          ids={selectedIds} lockedIds={lockedIds} allLocked={allLocked}
          disabled={selectionEditing || state.selecting || !canLock} send={send}
        />}
        {allLocked && <div className="fixture-lock-notice">
          <Icon name="lock" size={16} />
          <p role="status">{t("fixtureLock.notice")}</p>
        </div>}
        {tools.color !== false &&
          (common("color") ? (
            <ColorControl
              key={selectedIds.join(",")}
              value={hex}
              rgbValue={rgb}
              wPct={Math.round(whiteValue ?? 0)}
              hasWhite={isArtNet && Boolean(whiteFixture)}
              whiteDisabled={fixtureEditingBlocked || state.selecting || !bridge.ready("white")}
              evidence={
                values.every((v) => v.quality.rgb === "confirmed")
                  ? "confirmed"
                  : values.some((v) => v.quality.rgb === "pending")
                    ? "pending"
                    : "last"
              }
              disabled={!allowed("color")}
              title={errorMessage(bridge.blockReason("color"), t)}
              send={send}
              fade={fade}
              showPalette={showColorPalette}
              showExact={showExactColor}
            />
          ) : (
            <p className="capability-note">{t("inspector.colorUnavailable")}</p>
          ))}
        {tools.pos !== false && bestHead && (
          <section className="movement" title={errorMessage(bridge.blockReason("jog"), t)}>
            <div className="field-top">
              <span>{t("inspector.position")}</span>
              <span className="value-muted">
                {step}
                {t("inspector.degreesPerStep")}
              </span>
            </div>
            {showFollowButton && onStartFollow && (
              <div className="inspector-follow">
                <Button variant="primary" label={t("focus.startFollow")}
                  icon={<Icon name="target" size={16} />}
                  isDisabled={fixtureEditingBlocked || Boolean(readyHead && followBlockedTitle)}
                  tooltip={readyHead ? followBlockedTitle : t("focus.followSetupHint")}
                  onClick={() => readyHead ? onStartFollow() : onSetupFollow(bestHead.id)} />
                {!readyHead && <small>{t("focus.followProgress", { count: Math.min(bestHead.count, 3) })}</small>}
              </div>
            )}
            {common("pos") && <>
            <Joystick
              disabled={!allowed("pos", "jog")}
              step={step}
              send={send}
              identity={`${state.selected.join(",")}:${state.status?.blackout_epoch}:${state.status?.ma2}`}
            />
            <div className="segments precision">
              {[
                [0.15, t("inspector.fine")],
                [0.5, t("inspector.normal")],
                [2, t("inspector.coarse")],
              ].map(([v, label]) => (
                <button type="button" key={v} className={v === step ? "active" : ""} onClick={() => setStep(v)}>
                  {label}
                </button>
              ))}
            </div>
            {["pan", "tilt"].map((key) => {
              const spec = state.config?.attrs?.[key] || { min: -90, max: 90 };
              return (
                <Range
                  key={key}
                  label={key === "pan" ? "Pan" : "Tilt"}
                  value={shownAngle(key)}
                  evidence={
                    values.every((v) => v.quality[key] === "confirmed")
                      ? "confirmed"
                      : values.some((v) => v.quality[key] === "pending")
                        ? "pending"
                        : values.some((v) => v.quality[key] === "unconfirmed")
                          ? "unconfirmed"
                          : val(key) === null
                            ? "unknown"
                            : "last"
                  }
                  min={spec.min}
                  max={spec.max}
                  step={0.1}
                  suffix="°"
                  disabled={!allowed("pos", "aim")}
                  title={errorMessage(bridge.blockReason("aim"), t)}
                  onCommit={(v) => send({ a: "aim", [key]: v })}
                />
              );
            })}
            <Collapsible className="color-advanced" trigger={t("inspector.precision")} defaultIsOpen={false}>
              <label className="inline-field">
                {t("inspector.stepDegrees")}
                <input
                  aria-label={t("inspector.moveStep")}
                  type="number"
                  min="0.01"
                  max="5"
                  step="0.01"
                  value={step}
                  onChange={(e) => setStep(clamp(Number(e.target.value) || 0.15, 0.01, 5))}
                />
              </label>
              <p>{t("inspector.invertHelp")}</p>
              {selected.map((head) => (
                <div className="inversion" key={head.id}>
                  <span>ID {head.id}</span>
                  {["pan", "tilt"].map((axis) => (
                    <button
                      type="button"
                      disabled={!bridge.ready("fixture_flag")}
                      key={axis}
                      aria-pressed={!!head[`flip_${axis}`]}
                      className={head[`flip_${axis}`] ? "active" : ""}
                      onClick={() =>
                        bridge
                          .action({
                            a: "fixture_flag",
                            id: head.id,
                            [`flip_${axis}`]: !head[`flip_${axis}`],
                          })
                          .catch((e) => bridge.report(e))
                      }
                    >
                      {axis === "pan" ? "Pan" : "Tilt"} ↔
                    </button>
                  ))}
                </div>
              ))}
            </Collapsible>
            </>}
          </section>
        )}
        {["zoom", "focus", "strobe"]
          .filter((key) => tools[key] !== false && common(key) && (key === "strobe" || common("pos")))
          .map((key) => (
            <Range
              key={key}
              label={t(`tool.${key}`)}
              value={val(key)}
              evidence={
                values.every((v) => v.quality[key] === "confirmed")
                  ? "confirmed"
                  : values.some((v) => v.quality[key] === "pending")
                    ? "pending"
                    : values.some((v) => v.quality[key] === "unconfirmed")
                      ? "unconfirmed"
                      : val(key) === null
                        ? "unknown"
                        : "last"
              }
              disabled={!allowed(key)}
              title={errorMessage(bridge.blockReason(key), t)}
              onCommit={(v) => send({ a: key, v })}
            />
          ))}
        <Collapsible className="color-advanced" trigger={t("inspector.colorFade")} defaultIsOpen={false}>
          <Range
            label={t("inspector.colorTransition")}
            min={0}
            max={10}
            step={0.1}
            value={fade}
            suffix={` ${t("common.secondsUnit")}`}
            onCommit={setFade}
          />
          <p>{t("inspector.colorFadeHelp")}</p>
        </Collapsible>
      </div>
      {tools.pos !== false && bestHead && (
        <div className="inspect-bottom">
          <kbd>↑ ↓ ← →</kbd>
          <span>{t("inspector.preciseMovement")}</span>
        </div>
      )}
    </aside>
  );
}
