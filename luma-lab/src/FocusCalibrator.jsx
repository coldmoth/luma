import React, { useEffect, useMemo, useRef, useState } from "react";
import { Badge } from "@astryxdesign/core/Badge";
import { Banner } from "@astryxdesign/core/Banner";
import { Button } from "@astryxdesign/core/Button";
import { Dialog, DialogHeader } from "@astryxdesign/core/Dialog";
import { InternationalizationProvider } from "@astryxdesign/core/i18n";
import { SegmentedControl, SegmentedControlItem } from "@astryxdesign/core/SegmentedControl";
import { Switch } from "@astryxdesign/core/Switch";
import { bridge, deskOnline } from "./client.mjs";
import { errorMessage } from "./errors.mjs";
import { Icon } from "./Icons.jsx";
import { Joystick } from "./Inspector.jsx";
import { useLanguage } from "./Language.jsx";
import {
  clamp,
  displayValues,
  hasNonCollinearPoints,
  headFollowInfo,
  markerPointsForFixture,
  supports,
} from "./model.mjs";
import { Range } from "./ui.jsx";

const STEP_OPTIONS = [
  { value: "0.15", step: 0.15, labelKey: "inspector.fine" },
  { value: "0.5", step: 0.5, labelKey: "inspector.normal" },
  { value: "2", step: 2, labelKey: "inspector.coarse" },
];

function headCurrentValues(state, fixture) {
  if (!fixture) return {};
  if (
    state.status?.mock === true &&
    state.simulation?.[fixture.id] &&
    deskOnline(state.status) &&
    state.status.readiness?.show?.state === "matched"
  ) {
    return { ...state.simulation[fixture.id], quality: {}, source: "simulation" };
  }
  return displayValues(state, fixture.id);
}

function pctToDeg(pct, spec) {
  if (typeof pct !== "number" || !spec) return null;
  return Math.round((spec.min + (pct / 100) * (spec.max - spec.min)) * 100) / 100;
}

export default function FocusCalibrator({ state, markerId, onClose, initialFixtureId = null }) {
  const { t, language } = useLanguage();
  const config = state.config || {};
  const fixtures = config.fixtures || [];
  const markers = config.focus_markers || [];
  const marker = markers.find((m) => m.id === markerId) || null;
  const heads = useMemo(
    () => fixtures.filter((f) => !f.missing && supports(f, "pos", config)),
    [fixtures, config],
  );

  const [activeId, setActiveId] = useState(() => {
    if (initialFixtureId && heads.some((h) => h.id === initialFixtureId)) return initialFixtureId;
    return heads[0]?.id ?? null;
  });
  const [step, setStep] = useState(0.5);
  const [includeBeam, setIncludeBeam] = useState(true);
  const [busy, setBusy] = useState(false);
  const [notice, setNotice] = useState("");
  const [captureWarning, setCaptureWarning] = useState(false);
  const [err, setErr] = useState("");
  const mounted = useRef(true);

  useEffect(() => {
    mounted.current = true;
    return () => {
      mounted.current = false;
    };
  }, []);

  useEffect(() => {
    if (activeId != null && !heads.some((h) => h.id === activeId)) {
      setActiveId(heads[0]?.id ?? null);
    } else if (activeId == null && heads.length > 0) {
      setActiveId(heads[0].id);
    }
  }, [heads, activeId]);

  const head = heads.find((h) => h.id === activeId) || null;

  // Keep bridge selection synced to the active head inside the calibrator so aim/jog/zoom/focus/dim target only it.
  async function ensureSelected(fid) {
    if (!fid) return false;
    const cur = bridge.state.selected;
    if (cur.length !== 1 || cur[0] !== fid || bridge.needsSelectionSync) {
      await bridge.select([fid]);
    }
    return true;
  }

  async function sendHead(action) {
    if (!head) return false;
    setErr("");
    try {
      await ensureSelected(head.id);
      await bridge.control(action);
      return true;
    } catch (e) {
      if (mounted.current) setErr(e?.err || errorMessage(e, t) || e?.message || String(e));
      return false;
    }
  }

  if (!marker) {
    return null;
  }

  const savedCal = head ? marker.calibrations?.[String(head.id)] || null : null;
  const currentVals = headCurrentValues(state, head);
  const panSpec = config.attrs?.pan || { min: -270, max: 270 };
  const tiltSpec = config.attrs?.tilt || { min: -135, max: 135 };
  const curPanDeg = pctToDeg(currentVals.pan, panSpec) ?? (savedCal ? savedCal.pan : null);
  const curTiltDeg = pctToDeg(currentVals.tilt, tiltSpec) ?? (savedCal ? savedCal.tilt : null);
  const curZoom = typeof currentVals.zoom === "number" ? currentVals.zoom : savedCal?.zoom ?? null;
  const curFocus = typeof currentVals.focus === "number" ? currentVals.focus : savedCal?.focus ?? null;
  const isLit = typeof currentVals.dim === "number" && currentVals.dim > 1;

  const hasZoom = Boolean(
    head &&
      supports(head, "zoom", config) &&
      !(state.status?.no_attr?.zoom || []).includes(head.type),
  );
  const hasFocus = Boolean(
    head &&
      supports(head, "focus", config) &&
      !(state.status?.no_attr?.focus || []).includes(head.type),
  );
  const hasBeamAttrs = hasZoom || hasFocus;

  const otherPoints = head
    ? markerPointsForFixture(markers, head.id, { excludeMarkerId: marker.id })
    : [];
  const canPredict = Boolean(head && hasNonCollinearPoints(otherPoints));
  const headInfo = head ? headFollowInfo(markers, head.id) : { count: 0, ready: false, panWrapWarning: false };

  const canMove = Boolean(head && bridge.ready("aim") && bridge.ready("jog"));
  const canDim = Boolean(head && bridge.ready("dim"));
  const canCalibrate = Boolean(head && bridge.ready("focus_marker_calibrate"));
  const canGo = Boolean(head && savedCal && bridge.ready("focus_marker_go"));

  async function onToggleLight() {
    if (!head || !canDim || busy) return;
    setBusy(true);
    setNotice("");
    setCaptureWarning(false);
    setErr("");
    try {
      await ensureSelected(head.id);
      await bridge.control({ a: "dim", v: isLit ? 0 : 100 });
    } catch (e) {
      if (mounted.current) setErr(e?.err || errorMessage(e, t) || e?.message || String(e));
    } finally {
      if (mounted.current) setBusy(false);
    }
  }

  async function onCapture() {
    if (!head || !canCalibrate || busy) return;
    setBusy(true);
    setNotice("");
    setCaptureWarning(false);
    setErr("");
    try {
      const res = await bridge.action({
        a: "focus_marker_calibrate",
        marker_id: marker.id,
        fixture_id: head.id,
        mode: "capture",
        include_beam: hasBeamAttrs ? includeBeam : false,
      });
      if (mounted.current) {
        const srcKey = `focus.source.${res?.calibration?.source || "panel"}`;
        setCaptureWarning(res?.dmx_fallback === true);
        setNotice(res?.dmx_fallback === true ? t("focus.captureFallback") : t("focus.savedBanner", { source: t(srcKey) }));
      }
    } catch (e) {
      if (mounted.current) setErr(e?.err || errorMessage(e, t) || e?.message || String(e));
    } finally {
      if (mounted.current) setBusy(false);
    }
  }

  async function onTestAim() {
    if (!head || !canGo || busy) return;
    setBusy(true);
    setNotice("");
    setCaptureWarning(false);
    setErr("");
    try {
      await bridge.action({
        a: "focus_marker_go",
        id: marker.id,
        ids: [head.id],
        include_beam: hasBeamAttrs ? includeBeam : false,
      });
      if (mounted.current) setNotice(t("focus.testedBanner"));
    } catch (e) {
      if (mounted.current) setErr(e?.err || errorMessage(e, t) || e?.message || String(e));
    } finally {
      if (mounted.current) setBusy(false);
    }
  }

  async function onPredict() {
    if (!head || !canPredict || !canMove || busy) return;
    setBusy(true);
    setNotice("");
    setCaptureWarning(false);
    setErr("");
    try {
      const res = await bridge.action({
        a: "focus_marker_predict",
        x: marker.x,
        y: marker.y,
        fixture_id: head.id,
        exclude_marker_id: marker.id,
        include_beam: hasBeamAttrs ? includeBeam : false,
      });
      const pred = res?.prediction;
      if (pred) {
        await ensureSelected(head.id);
        await bridge.control({ a: "aim", pan: pred.pan, tilt: pred.tilt });
        if (includeBeam && hasZoom && typeof pred.zoom === "number" && bridge.ready("zoom")) {
          await bridge.control({ a: "zoom", v: clamp(pred.zoom, 0, 100) });
        }
        if (includeBeam && hasFocus && typeof pred.focus === "number" && bridge.ready("focus")) {
          await bridge.control({ a: "focus", v: clamp(pred.focus, 0, 100) });
        }
        if (mounted.current) setNotice(t("focus.predictedBanner"));
      }
    } catch (e) {
      if (mounted.current) setErr(e?.err || errorMessage(e, t) || e?.message || String(e));
    } finally {
      if (mounted.current) setBusy(false);
    }
  }

  async function onClear() {
    if (!head || !savedCal || !canCalibrate || busy) return;
    setBusy(true);
    setNotice("");
    setCaptureWarning(false);
    setErr("");
    try {
      await bridge.action({
        a: "focus_marker_calibrate",
        marker_id: marker.id,
        fixture_id: head.id,
        mode: "clear",
      });
      if (mounted.current) setNotice(t("focus.clearedBanner"));
    } catch (e) {
      if (mounted.current) setErr(e?.err || errorMessage(e, t) || e?.message || String(e));
    } finally {
      if (mounted.current) setBusy(false);
    }
  }

  const savedSummaryParts = savedCal
    ? [
        `Pan ${savedCal.pan.toFixed(2)}°`,
        `Tilt ${savedCal.tilt.toFixed(2)}°`,
        ...(typeof savedCal.zoom === "number" ? [`Zoom ${savedCal.zoom}%`] : []),
        ...(typeof savedCal.focus === "number" ? [`Focus ${savedCal.focus}%`] : []),
      ]
    : [];

  return (
    <InternationalizationProvider
      locale={language}
      overrides={{ "@astryx.dialog.close": t("common.close") }}
    >
      <Dialog
        isOpen
        onOpenChange={(open) => {
          if (!open) onClose();
        }}
        width={760}
        purpose="form"
        className="focus-calibrator-dialog"
      >
        <DialogHeader
          title={t("focus.calibratorTitle", { label: marker.label })}
          subtitle={t("focus.calibratorSubtitle")}
          onOpenChange={(open) => {
            if (!open) onClose();
          }}
          hasDivider
        />

        <div className="focus-cal-body" data-focus-calibrator={marker.id}>
          {notice && <Banner status={captureWarning ? "warning" : "success"} title={notice} />}
          {err && <Banner status="error" title={err} />}

          {heads.length === 0 ? (
            <p className="focus-cal-empty">{t("focus.noHeadsInPlan")}</p>
          ) : (
            <div className="focus-cal-grid">
              <div className="focus-cal-heads" role="listbox" aria-label={t("focus.calibratedHeads")}>
                {heads.map((h) => {
                  const cal = marker.calibrations?.[String(h.id)];
                  const info = headFollowInfo(markers, h.id);
                  const active = h.id === head?.id;
                  return (
                    <button
                      key={h.id}
                      type="button"
                      role="option"
                      aria-selected={active}
                      data-cal-head={h.id}
                      className={`focus-cal-head-row ${active ? "active" : ""}`}
                      onClick={() => {
                        setActiveId(h.id);
                        setNotice("");
                        setCaptureWarning(false);
                        setErr("");
                      }}
                    >
                      <div className="focus-cal-head-title">
                        <strong>#{h.id}</strong>
                        <span>{h.label || h.name || `#${h.id}`}</span>
                      </div>
                      <div className="focus-cal-head-badges">
                        {info.panWrapWarning && (
                          <Badge variant="warning" label={t("focus.panWrapShort")} />
                        )}
                        <Badge
                          variant={cal ? "success" : "neutral"}
                          label={t(cal ? "focus.statusCalibrated" : "focus.statusUncalibrated")}
                        />
                      </div>
                    </button>
                  );
                })}
              </div>

              {head && (
                <div className="focus-cal-controls">
                  <div className="focus-cal-head-bar">
                    <div>
                      <strong>
                        #{head.id} · {head.label || head.name}
                      </strong>
                      <small>{head.type}</small>
                    </div>
                    <Button
                      label={t(isLit ? "focus.lightOff" : "focus.lightOn")}
                      variant={isLit ? "primary" : "secondary"}
                      size="sm"
                      icon={<Icon name="sun" size={14} />}
                      isDisabled={!canDim || busy}
                      onClick={onToggleLight}
                    />
                  </div>

                  <Switch size="sm" label={t("focus.invertPan")} value={Boolean(head.dmx_invert_pan)}
                    isDisabled={busy || !!bridge.blockReason("fixture_flag")}
                    onChange={() => bridge.action({ a: "fixture_flag", id: head.id, dmx_invert_pan: !head.dmx_invert_pan }).catch((e) => bridge.report(e))} />
                  <small>{t("focus.invertPanHint")}</small>

                  {headInfo.panWrapWarning && (
                    <Banner status="warning" title={t("focus.panWrapHeadWarn")} />
                  )}

                  <div className="focus-cal-joystick-wrap">
                    <Joystick
                      disabled={!canMove || busy}
                      step={step}
                      send={sendHead}
                      identity={`cal:${marker.id}:${head.id}:${state.status?.blackout_epoch}:${state.status?.ma2}`}
                    />
                    <SegmentedControl
                      label={t("inspector.precision")}
                      value={String(step)}
                      onChange={(val) => setStep(Number(val))}
                      layout="fill"
                      size="sm"
                    >
                      {STEP_OPTIONS.map((opt) => (
                        <SegmentedControlItem
                          key={opt.value}
                          value={opt.value}
                          label={t(opt.labelKey)}
                        />
                      ))}
                    </SegmentedControl>
                  </div>

                  <div className="focus-cal-sliders">
                    <Range
                      label="Pan"
                      value={curPanDeg}
                      min={panSpec.min}
                      max={panSpec.max}
                      step={0.1}
                      suffix="°"
                      disabled={!canMove || busy}
                      onCommit={(v) => sendHead({ a: "aim", pan: v })}
                    />
                    <Range
                      label="Tilt"
                      value={curTiltDeg}
                      min={tiltSpec.min}
                      max={tiltSpec.max}
                      step={0.1}
                      suffix="°"
                      disabled={!canMove || busy}
                      onCommit={(v) => sendHead({ a: "aim", tilt: v })}
                    />
                    {hasZoom && (
                      <Range
                        label={t("tool.zoom")}
                        value={curZoom}
                        min={0}
                        max={100}
                        step={0.5}
                        suffix="%"
                        disabled={!bridge.ready("zoom") || busy}
                        onCommit={(v) => sendHead({ a: "zoom", v })}
                      />
                    )}
                    {hasFocus && (
                      <Range
                        label={t("tool.focus")}
                        value={curFocus}
                        min={0}
                        max={100}
                        step={0.5}
                        suffix="%"
                        disabled={!bridge.ready("focus") || busy}
                        onCommit={(v) => sendHead({ a: "focus", v })}
                      />
                    )}
                  </div>

                  {hasBeamAttrs && (
                    <Switch
                      label={t("focus.rememberBeam")}
                      labelPosition="start"
                      labelSpacing="spread"
                      size="sm"
                      width="100%"
                      value={includeBeam}
                      onChange={setIncludeBeam}
                    />
                  )}

                  <div className="focus-cal-saved" data-cal-saved>
                    <div className="focus-cal-saved-head">
                      <span>{t("focus.savedValues")}</span>
                      {savedCal?.source && (
                        <Badge
                          variant={savedCal.source === "dmx16" ? "success" : "accent"}
                          label={t(`focus.source.${savedCal.source}`)}
                        />
                      )}
                    </div>
                    <p className="focus-cal-saved-values">
                      {savedCal ? savedSummaryParts.join(" · ") : t("focus.notSavedYet")}
                    </p>
                  </div>

                  <div className="focus-cal-actions">
                    <Button
                      label={t("focus.capturePosition")}
                      variant="primary"
                      size="md"
                      isDisabled={!canCalibrate || busy}
                      isLoading={busy}
                      onClick={onCapture}
                    />
                    <Button
                      label={t("focus.testAim")}
                      variant="secondary"
                      size="md"
                      isDisabled={!canGo || busy}
                      onClick={onTestAim}
                    />
                    {canPredict && (
                      <Button
                        label={t("focus.predictPosition")}
                        variant="secondary"
                        size="md"
                        isDisabled={!canMove || busy}
                        onClick={onPredict}
                      />
                    )}
                    <Button
                      label={t("focus.clearCalibration")}
                      variant="ghost"
                      size="md"
                      isDisabled={!savedCal || !canCalibrate || busy}
                      onClick={onClear}
                    />
                  </div>
                </div>
              )}
            </div>
          )}
        </div>
      </Dialog>
    </InternationalizationProvider>
  );
}
