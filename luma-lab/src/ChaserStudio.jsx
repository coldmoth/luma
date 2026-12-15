import { isLocalScene } from "./model.mjs";
import React, { useCallback, useEffect, useId, useMemo, useRef, useState } from "react";
import { Badge } from "@astryxdesign/core/Badge";
import { Button } from "@astryxdesign/core/Button";
import { Card } from "@astryxdesign/core/Card";
import { CheckboxInput } from "@astryxdesign/core/CheckboxInput";
import { InternationalizationProvider } from "@astryxdesign/core/i18n";
import { NumberInput } from "@astryxdesign/core/NumberInput";
import { SegmentedControl, SegmentedControlItem } from "@astryxdesign/core/SegmentedControl";
import { Action, Range } from "./ui.jsx";
import { Icon } from "./Icons.jsx";
import { bridge, isArtNetDriver } from "./client.mjs";
import ArtNetEffectStudio from "./ArtNetEffectStudio.jsx";
import { useLanguage } from "./Language.jsx";
import { errorMessage } from "./errors.mjs";
import { rgbToHex } from "./model.mjs";
import { beatPeriodMs } from "./bpm.mjs";
import { availableGroupIds, selectionGroups } from "./FixturesWorkspace.jsx";
import {
  DEFAULT_COLOR_SWATCHES,
  autoOrderFixtures,
  buildColorPatternSteps,
  buildColorMatrixPreview,
  hexToPercentRgb,
  moveColorItem,
  buildDimmerPatternSteps,
  buildGroupPatternSteps,
  moveOrderItem,
  reverseOrder,
  stepIndexAtBeat,
  toggleClickOrder,
} from "./chaserPatterns.mjs";

let studioSlotSeq = 0;

function useSlotOffer(state, pageInt, validPage, t, enabled = true) {
  const [requestId, setRequestId] = useState(null);
  const [slotError, setSlotError] = useState("");
  const activeRequest = useRef(null);
  const consumed = useRef(false);

  const slot = requestId && state.sceneSlot?.request === requestId ? state.sceneSlot : null;
  const findBlock = enabled ? bridge.blockReason("scene_slot_find") : null;

  const cancelOffer = useCallback((req = activeRequest.current) => {
    if (!req || consumed.current) return;
    activeRequest.current = null;
    if (bridge.state.connected && !bridge.blockReason("scene_slot_cancel")) {
      bridge.action({ a: "scene_slot_cancel", request: req }).catch(() => {});
    }
  }, []);

  useEffect(() => () => cancelOffer(), [cancelOffer]);

  const resetOffer = useCallback(() => {
    cancelOffer();
    setRequestId(null);
    setSlotError("");
  }, [cancelOffer]);

  const consumeOffer = useCallback(() => {
    consumed.current = true;
    activeRequest.current = null;
  }, []);

  const findSlot = useCallback(async () => {
    setSlotError("");
    if (!validPage) {
      setSlotError(t("scenes.recordInvalidPage"));
      return null;
    }
    if (findBlock) {
      setSlotError(errorMessage(findBlock, t));
      return null;
    }
    cancelOffer();
    const nextReq = `luma-chaser-studio-${Date.now()}-${++studioSlotSeq}`;
    consumed.current = false;
    activeRequest.current = nextReq;
    setRequestId(nextReq);
    try {
      await bridge.action({ a: "scene_slot_find", request: nextReq, page: pageInt });
      return nextReq;
    } catch (e) {
      if (activeRequest.current !== nextReq) return;
      activeRequest.current = null;
      setSlotError(errorMessage(e, t) || e.message || String(e));
      return null;
    }
  }, [validPage, findBlock, cancelOffer, pageInt, t]);

  const autoPage = useRef(null);
  useEffect(() => {
    if (!enabled) return;
    if (!validPage) { autoPage.current = null; cancelOffer(); return; }
    if (!findBlock && autoPage.current !== pageInt) { autoPage.current = pageInt; findSlot(); }
  }, [enabled, pageInt, validPage, !!findBlock]);
  useEffect(() => () => cancelOffer(), [pageInt]);
  const searching = enabled && slot?.state === "searching";
  const readyOffer = enabled && Boolean(slot?.state === "ready" && slot.exec && slot.token);
  return { slot, searching, readyOffer, findBlock, slotError, findSlot, cancelOffer, resetOffer, consumeOffer };
}

export default function ChaserStudio({ state, editScene = null, onClose, onOverlayChange }) {
  const { t, language } = useLanguage();
  const isArtNet = isArtNetDriver(state.status);
  const nameId = useId();
  const config = state.config || {};
  const fixtures = config.fixtures || [];
  const trusses = config.trusses || [];
  const scenes = config.scenes || [];
  const ma2ColorPresets = config.ma2_catalog?.color_presets || [];
  const hallGroups = useMemo(() => selectionGroups(config, t), [config, t]);
  const hiddenLocal = !isArtNet && scenes.some((sc) => sc.kind !== "chaser" && isLocalScene(sc));
  const sourceCandidates = useMemo(
    () => scenes.filter((sc) => sc.kind !== "chaser" && (isArtNet ? !sc.effect : !isLocalScene(sc))),
    [scenes, isArtNet],
  );

  const safetyMode = state.status?.safety?.mode;
  const storeExecs = state.status?.safety?.store || [];
  const allowedFixtureIds = state.status?.safety?.fixtures || [];
  const hallFixtures = useMemo(
    () =>
      fixtures.filter(
        (f) => !f.missing && !f.service && (isArtNet || safetyMode === "full" || allowedFixtureIds.includes(f.id)),
      ),
    [fixtures, isArtNet, safetyMode, allowedFixtureIds],
  );
  const storePages = useMemo(
    () =>
      [
        ...new Set(
          storeExecs
            .map((ex) => Number(String(ex).split(".")[0]))
            .filter((n) => Number.isInteger(n) && n >= 1 && n <= 999),
        ),
      ].sort((a, b) => a - b),
    [storeExecs],
  );
  const defaultPage = storePages[0] || Number(config.pages?.[0]?.n) || 1;

  const activeDraft = state.chaserDraft?.active ? state.chaserDraft : null;
  const [mode, setMode] = useState(() => (editScene && isArtNet ? "effects" : activeDraft ? "live" : isArtNet ? "effects" : "pattern"));

  // Shared save settings
  const [name, setName] = useState("");
  const [page, setPage] = useState(defaultPage);
  const [speedMaster, setSpeedMaster] = useState(() => state.speedMaster || "3.2");
  const [direction, setDirection] = useState("forward");
  const [stepFade, setStepFade] = useState(20);
  const [localError, setLocalError] = useState("");
  const [saving, setSaving] = useState(false);

  // Pattern mode state
  const [patternType, setPatternType] = useState("dimmer"); // dimmer | color | groups
  const [sortMode, setSortMode] = useState("auto");
  const [clickOrderMode, setClickOrderMode] = useState(false);
  const [orderedIds, setOrderedIds] = useState(() => {
    const sel = fixtures.filter((f) => state.selected.includes(f.id) && !f.missing);
    return sel.length >= 2 ? autoOrderFixtures(sel, trusses, "auto") : [];
  });
  const [dimPattern, setDimPattern] = useState("single");
  const [activeLevel, setActiveLevel] = useState(100);
  const [baseLevel, setBaseLevel] = useState(0);
  const [lockColor, setLockColor] = useState(false);
  const [lockedColor, setLockedColor] = useState(DEFAULT_COLOR_SWATCHES[0]);
  const [colorPattern, setColorPattern] = useState("all");
  const [pickedColors, setPickedColors] = useState(() => [
    DEFAULT_COLOR_SWATCHES[0],
    DEFAULT_COLOR_SWATCHES[5],
  ]);
  const [includeDim, setIncludeDim] = useState(true);
  const [customColor, setCustomColor] = useState("#ff44aa");
  const [colorDimLevel, setColorDimLevel] = useState(100);
  const [pickedGroups, setPickedGroups] = useState(() =>
    hallGroups.slice(0, 2).map((g) => g.id),
  );
  const [previewPlaying, setPreviewPlaying] = useState(true);
  const [previewBeat, setPreviewBeat] = useState(0);

  // Live hall probe state ("Проверить в зале")
  const [probeIndex, setProbeIndex] = useState(null);
  const probeKindRef = useRef(null); // "highlight" | "dim" | null
  const probePingRef = useRef(null);

  // Live step-by-step state
  const [liveScope, setLiveScope] = useState(() =>
    state.selected.length > 0 ? "selected" : "all",
  );
  const [liveBusy, setLiveBusy] = useState(false);
  const [showScenePick, setShowScenePick] = useState(false);

  // From-scenes mode state
  const [sceneSteps, setSceneSteps] = useState(() =>
    sourceCandidates.slice(0, 2).map((sc) => sc.id),
  );

  const pageInt = Number(page);
  const validPage = Number.isInteger(pageInt) && pageInt >= 1 && pageInt <= 999;
  const slotOffer = useSlotOffer(state, pageInt, validPage, t, !isArtNet);

  // If a draft becomes active from server, switch to live tab
  useEffect(() => {
    if (activeDraft && mode !== "live") {
      setMode("live");
    }
  }, [activeDraft?.exec]);

  // Auto-populate orderedIds when empty and user selects >=2 fixtures in Hall (unless picking by clicks)
  useEffect(() => {
    if (mode !== "pattern" || patternType === "groups" || clickOrderMode) return;
    if (orderedIds.length === 0 && state.selected.length >= 2) {
      const sel = fixtures.filter((f) => state.selected.includes(f.id) && !f.missing);
      if (sel.length >= 2) {
        setOrderedIds(autoOrderFixtures(sel, trusses, sortMode));
      }
    }
  }, [state.selected, mode, patternType, clickOrderMode, orderedIds.length, fixtures, trusses, sortMode]);

  // Stop live hall probe cleanly
  const stopProbe = useCallback(async () => {
    clearInterval(probePingRef.current);
    probePingRef.current = null;
    const kind = probeKindRef.current;
    probeKindRef.current = null;
    setProbeIndex(null);
    if (!kind || !bridge.state.connected) return;
    try {
      if (kind === "highlight") {
        await bridge.action({ a: "edit_end" });
      } else if (kind === "dim" && !bridge.blockReason("programmer_clear")) {
        await bridge.action({ a: "programmer_clear" });
      }
    } catch {
      // ignore cleanup failures
    }
  }, []);

  const probeFixtureAt = useCallback(
    async (idx) => {
      if (idx == null || idx < 0 || idx >= orderedIds.length) {
        await stopProbe();
        return;
      }
      const fid = orderedIds[idx];
      setLocalError("");
      setPreviewPlaying(false);
      setProbeIndex(idx);

      const canHighlight =
        state.status?.safety?.allow_highlight === true &&
        !bridge.blockReason("highlight") &&
        (state.status?.highlight?.available || []).includes(fid);

      try {
        if (canHighlight) {
          if (probeKindRef.current !== "highlight") {
            await bridge.action({ a: "edit_begin" });
            probeKindRef.current = "highlight";
            clearInterval(probePingRef.current);
            probePingRef.current = setInterval(() => {
              if (bridge.state.connected) {
                bridge.action({ a: "highlight_ping" }).catch(() => {});
              }
            }, 2500);
          }
          await bridge.action({ a: "highlight", id: fid });
        } else if (!bridge.blockReason("dim") && !bridge.blockReason("select_fixtures")) {
          probeKindRef.current = "dim";
          const rest = orderedIds.filter((id) => id !== fid);
          if (rest.length > 0) {
            await bridge.select(rest);
            await bridge.control({ a: "dim", v: 0 });
          }
          await bridge.select([fid]);
          await bridge.control({ a: "dim", v: 100 });
        }
      } catch (e) {
        setLocalError(e.err || errorMessage(e, t) || e.message || String(e));
      }
    },
    [orderedIds, state.status, stopProbe, t],
  );

  // Clean up probe on unmount or tab/order changes
  useEffect(() => () => { stopProbe(); }, [stopProbe]);
  useEffect(() => {
    if (mode !== "pattern" || patternType === "groups") {
      if (probeKindRef.current) stopProbe();
      setClickOrderMode(false);
    }
  }, [mode, patternType, stopProbe]);
  useEffect(() => {
    if (probeIndex != null && probeIndex >= orderedIds.length) {
      stopProbe();
    }
  }, [orderedIds.length, probeIndex, stopProbe]);

  // Build generated pattern steps & preview frames
  const generated = useMemo(() => {
    if (patternType === "dimmer") {
      const res = buildDimmerPatternSteps(orderedIds, {
        pattern: dimPattern,
        activeLevel,
        baseLevel,
        colorRgb: lockColor ? lockedColor?.rgb : null,
        colorPreset: lockColor ? lockedColor?.preset : null,
      });
      return { ...res, scopeIds: orderedIds };
    }
    if (patternType === "color") {
      const res = buildColorPatternSteps(orderedIds, {
        pattern: colorPattern,
        colors: pickedColors,
        includeDim,
        dimLevel: colorDimLevel,
      });
      return { ...res, scopeIds: orderedIds };
    }
    return buildGroupPatternSteps(pickedGroups, hallGroups, fixtures, {
      activeLevel,
      baseLevel,
      colorRgb: lockColor ? lockedColor?.rgb : null,
      colorPreset: lockColor ? lockedColor?.preset : null,
    });
  }, [
    patternType,
    orderedIds,
    dimPattern,
    activeLevel,
    baseLevel,
    lockColor,
    lockedColor,
    colorPattern,
    pickedColors,
    includeDim,
    colorDimLevel,
    pickedGroups,
    hallGroups,
    fixtures,
  ]);

  // Animate pattern preview on Stage map at current BPM
  useEffect(() => {
    if (mode !== "pattern" || !previewPlaying || probeIndex != null || generated.previewFrames.length < 2) {
      return;
    }
    const ms = Math.max(180, Math.min(1800, beatPeriodMs(state.bpm || 120)));
    const timer = setInterval(() => {
      setPreviewBeat((b) => b + 1);
    }, ms);
    return () => clearInterval(timer);
  }, [mode, previewPlaying, probeIndex, generated.previewFrames.length, state.bpm]);

  const handleStageOrderClick = useCallback((fid) => {
    setOrderedIds((prev) => toggleClickOrder(prev, fid));
  }, []);

  // Push overlay state up to Stage.jsx
  const currentPreviewFrame = useMemo(() => {
    if (mode !== "pattern" || !previewPlaying || probeIndex != null) return null;
    if (!generated.previewFrames.length) return null;
    const idx = stepIndexAtBeat(previewBeat, generated.previewFrames.length, direction);
    return generated.previewFrames[idx] || null;
  }, [mode, previewPlaying, probeIndex, generated.previewFrames, previewBeat, direction]);

  useEffect(() => {
    if (!onOverlayChange) return;
    if (mode === "pattern") {
      onOverlayChange({
        orderedIds: patternType === "groups" ? [] : orderedIds,
        scopeIds: patternType === "groups" ? generated.scopeIds : null,
        highlightedId: probeIndex != null ? orderedIds[probeIndex] ?? null : null,
        previewFrame: currentPreviewFrame,
        clickOrderMode: patternType !== "groups" && clickOrderMode,
        onOrderClick: handleStageOrderClick,
      });
    } else if (mode === "live") {
      const scope = activeDraft
        ? activeDraft.scope_ids
        : liveScope === "selected"
          ? state.selected
          : hallFixtures.map((f) => f.id);
      onOverlayChange({
        orderedIds: [],
        scopeIds: scope,
        highlightedId: null,
        previewFrame: null,
        clickOrderMode: false,
        onOrderClick: null,
      });
    } else {
      onOverlayChange(null);
    }
  }, [
    onOverlayChange,
    mode,
    patternType,
    orderedIds,
    generated.scopeIds,
    probeIndex,
    currentPreviewFrame,
    clickOrderMode,
    handleStageOrderClick,
    activeDraft,
    liveScope,
    state.selected,
    hallFixtures,
  ]);

  useEffect(() => () => onOverlayChange?.(null), [onOverlayChange]);

  const trimmedName = name.trim();
  const hasQuotes = trimmedName.includes('"');
  const highlightBusy =
    probeKindRef.current !== "highlight" &&
    state.status?.highlight?.state &&
    state.status.highlight.state !== "idle";
  const genBlock = bridge.blockReason("chaser_generate");
  const createBlock = bridge.blockReason("chaser_create");
  const draftStartBlock = bridge.blockReason("chaser_draft_start");

  // Order manipulation helpers
  function takeSelectedFixtures() {
    const sel = fixtures.filter((f) => state.selected.includes(f.id) && !f.missing);
    if (!sel.length) return;
    setOrderedIds(autoOrderFixtures(sel, trusses, sortMode));
  }

  function applySort(nextSort) {
    setSortMode(nextSort);
    setOrderedIds((prev) => {
      const items = prev.map((id) => fixtures.find((f) => f.id === id)).filter(Boolean);
      return autoOrderFixtures(items, trusses, nextSort);
    });
  }

  // Submit Pattern Chaser
  async function handleGenerateSubmit(event) {
    event.preventDefault();
    setLocalError("");
    if (probeKindRef.current) {
      await stopProbe();
    }
    if (!trimmedName || hasQuotes) {
      setLocalError(t(hasQuotes ? "scenes.recordNoQuotes" : "scenes.recordNameRequired"));
      return;
    }
    if (generated.steps.length < 2) {
      setLocalError(
        t(
          patternType === "groups"
            ? "chaser.needGroups"
            : patternType === "color"
              ? "chaser.needColors"
              : "chaser.needFixtures",
        ),
      );
      return;
    }
    if (!isArtNet && !slotOffer.readyOffer) {
      setLocalError(t("scenes.recordFindFirst"));
      return;
    }
    setSaving(true);
    const offerPage = !isArtNet ? (Number(String(slotOffer.slot.exec).split(".")[0]) || pageInt) : 1;
    try {
      await bridge.action({
        a: "chaser_generate",
        label: trimmedName,
        ...(isArtNet
          ? {}
          : {
              page: offerPage,
              exec: slotOffer.slot.exec,
              confirm: slotOffer.slot.exec,
              token: slotOffer.slot.token,
              speed_master: speedMaster,
              ...(state.status?.safety?.allow_show_save === true && localStorage.getItem("luma.autoSaveShow") !== "false" ? { save_show: true } : {}),
            }),
        steps: generated.steps,
        direction,
        step_fade: stepFade,
      });
      slotOffer.consumeOffer();
      onClose();
    } catch (e) {
      slotOffer.consumeOffer();
      slotOffer.resetOffer();
      setLocalError(e.err || errorMessage(e, t) || e.message || String(e));
    } finally {
      setSaving(false);
    }
  }

  // Live Draft Actions
  async function startLiveDraft() {
    setLocalError("");
    if (!slotOffer.readyOffer) {
      setLocalError(t("scenes.recordFindFirst"));
      return;
    }
    if (liveScope === "selected" && state.selected.length === 0) {
      setLocalError(t("scenes.recordSelectFixtures"));
      return;
    }
    setLiveBusy(true);
    const offerPage = Number(String(slotOffer.slot.exec).split(".")[0]) || pageInt;
    try {
      await bridge.action({
        a: "chaser_draft_start",
        page: offerPage,
        exec: slotOffer.slot.exec,
        confirm: slotOffer.slot.exec,
        token: slotOffer.slot.token,
        scope: liveScope,
        ...(liveScope === "selected" ? { fixture_ids: state.selected } : {}),
      });
      slotOffer.consumeOffer();
    } catch (e) {
      slotOffer.consumeOffer();
      slotOffer.resetOffer();
      setLocalError(e.err || errorMessage(e, t) || e.message || String(e));
    } finally {
      setLiveBusy(false);
    }
  }

  async function captureLiveStep(overwriteCue = null) {
    setLocalError("");
    setLiveBusy(true);
    try {
      await bridge.action({
        a: "chaser_draft_capture",
        ...(overwriteCue != null ? { overwrite_cue: overwriteCue } : {}),
      });
    } catch (e) {
      setLocalError(e.err || errorMessage(e, t) || e.message || String(e));
    } finally {
      setLiveBusy(false);
    }
  }

  async function addSceneToDraft(sceneId) {
    setLocalError("");
    setLiveBusy(true);
    setShowScenePick(false);
    try {
      await bridge.action({ a: "chaser_draft_add_scene", scene_id: sceneId });
    } catch (e) {
      setLocalError(e.err || errorMessage(e, t) || e.message || String(e));
    } finally {
      setLiveBusy(false);
    }
  }

  async function removeDraftStep(cue) {
    setLocalError("");
    setLiveBusy(true);
    try {
      await bridge.action({ a: "chaser_draft_remove_step", cue });
    } catch (e) {
      setLocalError(e.err || errorMessage(e, t) || e.message || String(e));
    } finally {
      setLiveBusy(false);
    }
  }

  async function togglePreviewStep(cue) {
    setLocalError("");
    setLiveBusy(true);
    const nextCue = activeDraft?.preview_cue === cue ? null : cue;
    try {
      await bridge.action({ a: "chaser_draft_preview", cue: nextCue });
    } catch (e) {
      setLocalError(e.err || errorMessage(e, t) || e.message || String(e));
    } finally {
      setLiveBusy(false);
    }
  }

  async function discardDraft(closeAfter = false) {
    setLocalError("");
    setLiveBusy(true);
    try {
      await bridge.action({ a: "chaser_draft_cancel" });
      slotOffer.resetOffer();
      if (closeAfter) onClose();
    } catch (e) {
      setLocalError(e.err || errorMessage(e, t) || e.message || String(e));
    } finally {
      setLiveBusy(false);
    }
  }

  async function commitDraft(event) {
    event.preventDefault();
    setLocalError("");
    if (!trimmedName || hasQuotes) {
      setLocalError(t(hasQuotes ? "scenes.recordNoQuotes" : "scenes.recordNameRequired"));
      return;
    }
    if ((activeDraft?.steps?.length || 0) < 2) {
      setLocalError(t("chaser.needTwoSteps"));
      return;
    }
    setSaving(true);
    try {
      await bridge.action({
        a: "chaser_draft_commit",
        label: trimmedName,
        direction,
        step_fade: stepFade,
        speed_master: speedMaster,
        ...(state.status?.safety?.allow_show_save === true && localStorage.getItem("luma.autoSaveShow") !== "false" ? { save_show: true } : {}),
      });
      onClose();
    } catch (e) {
      setLocalError(e.err || errorMessage(e, t) || e.message || String(e));
    } finally {
      setSaving(false);
    }
  }

  // From-scenes submit
  async function handleScenesSubmit(event) {
    event.preventDefault();
    setLocalError("");
    if (!trimmedName || hasQuotes) {
      setLocalError(t(hasQuotes ? "scenes.recordNoQuotes" : "scenes.recordNameRequired"));
      return;
    }
    if (sceneSteps.length < 2 || sceneSteps.some((id) => !sourceCandidates.some((sc) => sc.id === id))) {
      setLocalError(t("scenes.chaserNeedTwo"));
      return;
    }
    if (!isArtNet && !slotOffer.readyOffer) {
      setLocalError(t("scenes.recordFindFirst"));
      return;
    }
    setSaving(true);
    const offerPage = !isArtNet ? (Number(String(slotOffer.slot.exec).split(".")[0]) || pageInt) : 1;
    try {
      await bridge.action({
        a: "chaser_create",
        label: trimmedName,
        ...(isArtNet
          ? {}
          : {
              page: offerPage,
              exec: slotOffer.slot.exec,
              confirm: slotOffer.slot.exec,
              token: slotOffer.slot.token,
              speed_master: speedMaster,
              ...(state.status?.safety?.allow_show_save === true && localStorage.getItem("luma.autoSaveShow") !== "false" ? { save_show: true } : {}),
            }),
        source_scene_ids: sceneSteps,
        direction,
        step_fade: stepFade,
      });
      slotOffer.consumeOffer();
      onClose();
    } catch (e) {
      slotOffer.consumeOffer();
      slotOffer.resetOffer();
      setLocalError(e.err || errorMessage(e, t) || e.message || String(e));
    } finally {
      setSaving(false);
    }
  }

  async function handleClose() {
    await stopProbe();
    slotOffer.cancelOffer();
    onClose();
  }

  const slotBox = (
    <div className="chaser-slot-inline" role="status" aria-live="polite">
      <div className="chaser-slot-meta">
        <span className="chaser-micro-label">{t("scenes.recordTargetSlot")}</span>
        {slotOffer.readyOffer ? (
          <strong className="record-slot-exec">Exec {slotOffer.slot.exec}</strong>
        ) : slotOffer.searching ? (
          <span className="record-slot-status">
            {t("scenes.recordSearching", { checked: slotOffer.slot.checked || 0, total: slotOffer.slot.total || 0 })}
          </span>
        ) : (
          <span className="record-slot-status">{t("scenes.recordNoSlotYet")}</span>
        )}
      </div>
      <div className="chaser-slot-controls">
        <SegmentedControl value={speedMaster} onChange={setSpeedMaster} label={t("scenes.speedMaster")} size="sm">{["3.1", "3.2", "3.3", "3.4"].map((id) => <SegmentedControlItem key={id} value={id} label={id} />)}</SegmentedControl>
          <NumberInput
          label={t("scenes.recordPage")}
          value={page}
          min={1}
          max={999}
          step={1}
          isDisabled={saving || liveBusy || slotOffer.searching}
          onChange={(val) => {
            if (typeof val === "number" && Number.isFinite(val)) {
              setPage(val);
              slotOffer.resetOffer();
            }
          }}
        />
        <Action
          type="button"
          disabled={saving || liveBusy || slotOffer.searching || !!slotOffer.findBlock || !validPage}
          onClick={slotOffer.findSlot}
        >
          <Icon name="search" size={14} />
          {slotOffer.readyOffer ? t("scenes.recordSearchAgain") : t("scenes.recordFindSlot")}
        </Action>
      </div>
    </div>
  );

  const saveBar = (submitLabel, canSubmit) => (
    <div className="chaser-save-bar">
      <div className="chaser-save-fields">
        <label htmlFor={nameId} className="chaser-name-field">
          <span className="chaser-micro-label">{t("scenes.chaserName")}</span>
          <input
            id={nameId}
            type="text"
            maxLength={30}
            autoComplete="off"
            disabled={saving}
            placeholder={t("scenes.chaserNamePlaceholder")}
            value={name}
            onChange={(e) => setName(e.target.value)}
          />
        </label>
        <div className="chaser-dir-field">
          <span className="chaser-micro-label">{t("scenes.chaserDirection")}</span>
          <SegmentedControl
            value={direction}
            onChange={setDirection}
            label={t("scenes.chaserDirection")}
            layout="fill"
            size="sm"
          >
            <SegmentedControlItem value="forward" label="→" />
            <SegmentedControlItem value="backward" label="←" />
            <SegmentedControlItem value="bounce" label="⇄" />
            <SegmentedControlItem value="random" label="⚡" />
          </SegmentedControl>
        </div>
        <div className="chaser-fade-field">
          <Range
            label={t("scenes.chaserStepFade")}
            value={stepFade}
            min={0}
            max={100}
            step={5}
            suffix="%"
            disabled={saving}
            onCommit={setStepFade}
          />
        </div>
      </div>
      <div className="chaser-save-actions">
        {mode === "live" && activeDraft && (
          <Action type="button" disabled={saving || liveBusy} onClick={() => discardDraft(false)}>
            <Icon name="clearProg" size={13} />
            {t("chaser.cancelDraft")}
          </Action>
        )}
        <Button
          type="submit"
          variant="primary"
          size="sm"
          label={saving ? t("scenes.chaserCreating") : submitLabel}
          icon={<Icon name="repeat" size={14} />}
          isDisabled={!canSubmit}
        />
      </div>
    </div>
  );

  const probeActiveFixture = probeIndex != null ? fixtures.find((f) => f.id === orderedIds[probeIndex]) : null;
  const anyError = localError || slotOffer.slotError || (slotOffer.slot?.state === "error" ? slotOffer.slot.err : "");

  return (
    <section className="chaser-studio" data-chaser-studio aria-label={t("chaser.studioTitle")}>
      <InternationalizationProvider locale={language === "ru" ? "ru-RU" : "en-US"}>
        <div className="chaser-studio-head">
          <div className="chaser-studio-title">
            <Icon name="repeat" size={16} />
            <strong>{t("chaser.studioTitle")}</strong>
            {activeDraft && (
              <Badge
                variant="accent"
                label={t("chaser.draftActive", { exec: activeDraft.exec })}
              />
            )}
          </div>
          <SegmentedControl
            value={mode}
            onChange={(next) => {
              setLocalError("");
              setMode(next);
            }}
            label={t("chaser.studioTitle")}
            size="sm"
            isDisabled={saving || liveBusy}
          >
            {(isArtNet
              ? [
                  { value: "effects", label: t("artnet.modeEffects") },
                  { value: "pattern", label: t("chaser.modePattern") },
                  { value: "scenes", label: t("chaser.modeScenes") },
                ]
              : [
                  { value: "pattern", label: t("chaser.modePattern") },
                  { value: "live", label: t("chaser.modeLive") },
                  { value: "scenes", label: t("chaser.modeScenes") },
                ]
            ).map((item) => (
              <SegmentedControlItem key={item.value} value={item.value} label={item.label} />
            ))}
          </SegmentedControl>
          <button
            type="button"
            className="chaser-studio-close"
            onClick={handleClose}
            aria-label={t("common.close")}
            title={t("common.close")}
          >
            <Icon name="close" size={15} />
          </button>
        </div>

        {(anyError || highlightBusy || (mode === "pattern" && genBlock) || (mode === "scenes" && createBlock) || (mode === "live" && !activeDraft && draftStartBlock)) && (
          <div className="chaser-studio-alert" role="alert">
            {anyError ||
              (highlightBusy ? t("scenes.recordHighlightActive") : "") ||
              errorMessage(
                mode === "pattern" ? genBlock : mode === "live" ? draftStartBlock : createBlock,
                t,
              )}
          </div>
        )}

        {/* TAB 0: ART-NET PROCEDURAL EFFECTS & ROCK ACCENTS */}
        {mode === "effects" && isArtNet && (
          <div className="chaser-studio-body">
            <ArtNetEffectStudio
              state={state}
              editScene={editScene}
              onClose={handleClose}
              onOverlayChange={onOverlayChange}
            />
          </div>
        )}

        {/* TAB 1: PATTERN GENERATOR */}
        {mode === "pattern" && (
          <form className="chaser-studio-body" onSubmit={handleGenerateSubmit}>
            <div className="chaser-pattern-top">
              <SegmentedControl
                value={patternType}
                onChange={setPatternType}
                label={t("chaser.modePattern")}
                size="sm"
              >
                <SegmentedControlItem value="dimmer" label={t("chaser.typeDimmer")} />
                <SegmentedControlItem value="color" label={t("chaser.typeColor")} />
                <SegmentedControlItem value="groups" label={t("chaser.typeGroups")} />
              </SegmentedControl>

              <div className="chaser-pattern-preview-row">
                {generated.steps.length >= 2 && (
                  <Badge
                    variant="neutral"
                    label={t("chaser.generatedSummary", {
                      steps: generated.steps.length,
                      fixtures: generated.scopeIds.length,
                    })}
                  />
                )}
                <Action
                  type="button"
                  disabled={generated.previewFrames.length < 2 || probeIndex != null}
                  onClick={() => setPreviewPlaying((v) => !v)}
                >
                  <Icon name={previewPlaying ? "stop" : "play"} size={12} />
                  {t(previewPlaying ? "chaser.previewStop" : "chaser.previewPlay")}
                </Action>
              </div>
            </div>

            {patternType !== "groups" ? (
              <div className="chaser-order-block">
                <div className="chaser-order-toolbar">
                  <span className="chaser-section-label">
                    {t("chaser.orderSection", { count: orderedIds.length })}
                  </span>
                  <div className="chaser-order-actions">
                    <button
                      type="button"
                      className="chaser-mini-btn"
                      disabled={state.selected.length === 0}
                      onClick={takeSelectedFixtures}
                    >
                      {t("chaser.useSelected")} ({state.selected.length})
                    </button>
                    <button
                      type="button"
                      className={`chaser-mini-btn ${clickOrderMode ? "active" : ""}`}
                      aria-pressed={clickOrderMode}
                      onClick={() => setClickOrderMode((v) => !v)}
                    >
                      <Icon name="target" size={12} />
                      {t(clickOrderMode ? "chaser.clickOrderActive" : "chaser.clickOrder")}
                    </button>
                    <select
                      className="chaser-sort-select"
                      aria-label={t("chaser.sortLabel")}
                      value={sortMode}
                      onChange={(e) => applySort(e.target.value)}
                    >
                      <option value="auto">{t("chaser.sortAuto")}</option>
                      <option value="left-right">{t("chaser.sortLeftRight")}</option>
                      <option value="front-back">{t("chaser.sortFrontBack")}</option>
                      <option value="truss">{t("chaser.sortTruss")}</option>
                      <option value="clockwise">{t("chaser.sortClockwise")}</option>
                      <option value="id">{t("chaser.sortId")}</option>
                    </select>
                    <button
                      type="button"
                      className="chaser-mini-btn"
                      disabled={orderedIds.length < 2}
                      title={t("chaser.reverse")}
                      onClick={() => setOrderedIds((prev) => reverseOrder(prev))}
                    >
                      ⇄ {t("chaser.reverse")}
                    </button>
                    <button
                      type="button"
                      className={`chaser-mini-btn ${probeIndex != null ? "probe-active" : ""}`}
                      disabled={orderedIds.length === 0}
                      onClick={() => (probeIndex != null ? stopProbe() : probeFixtureAt(0))}
                    >
                      <Icon name="sun" size={12} />
                      {t(probeIndex != null ? "chaser.probeStop" : "chaser.probeStart")}
                    </button>
                    {probeIndex != null && (
                      <span className="chaser-probe-stepper">
                        <button
                          type="button"
                          className="chaser-step-btn"
                          aria-label={t("chaser.probePrev")}
                          disabled={probeIndex <= 0}
                          onClick={() => probeFixtureAt(probeIndex - 1)}
                        >
                          ←
                        </button>
                        <Badge
                          variant="warning"
                          label={t("chaser.probeBadge", {
                            num: probeIndex + 1,
                            label: probeActiveFixture?.label || `#${orderedIds[probeIndex]}`,
                          })}
                        />
                        <button
                          type="button"
                          className="chaser-step-btn"
                          aria-label={t("chaser.probeNext")}
                          disabled={probeIndex >= orderedIds.length - 1}
                          onClick={() => probeFixtureAt(probeIndex + 1)}
                        >
                          →
                        </button>
                      </span>
                    )}
                    {orderedIds.length > 0 && (
                      <button
                        type="button"
                        className="chaser-mini-btn danger"
                        onClick={() => {
                          stopProbe();
                          setOrderedIds([]);
                        }}
                      >
                        {t("chaser.clearOrder")}
                      </button>
                    )}
                  </div>
                </div>

                {orderedIds.length === 0 ? (
                  <p className="muted chaser-empty-hint">{t("chaser.orderEmpty")}</p>
                ) : (
                  <div className="chaser-order-chips">
                    {orderedIds.map((fid, idx) => {
                      const f = fixtures.find((item) => item.id === fid);
                      const isProbed = probeIndex === idx;
                      return (
                        <div
                          key={fid}
                          data-order-chip={fid}
                          className={`chaser-order-chip ${isProbed ? "is-probed" : ""}`}
                        >
                          <button
                            type="button"
                            className="chaser-order-chip-main"
                            title={t("chaser.probeStart")}
                            onClick={() => probeFixtureAt(idx)}
                          >
                            <span className="chaser-order-num">{idx + 1}</span>
                            <span className="chaser-order-label">{f?.label || `#${fid}`}</span>
                            <small>#{fid}</small>
                          </button>
                          <button
                            type="button"
                            className="chaser-chip-act"
                            disabled={idx === 0}
                            aria-label={t("scenes.moveUp")}
                            onClick={() => setOrderedIds((prev) => moveOrderItem(prev, idx, -1))}
                          >
                            ←
                          </button>
                          <button
                            type="button"
                            className="chaser-chip-act"
                            disabled={idx === orderedIds.length - 1}
                            aria-label={t("scenes.moveDown")}
                            onClick={() => setOrderedIds((prev) => moveOrderItem(prev, idx, 1))}
                          >
                            →
                          </button>
                          <button
                            type="button"
                            className="chaser-chip-act danger"
                            aria-label={t("scenes.removeStep")}
                            onClick={() => setOrderedIds((prev) => prev.filter((id) => id !== fid))}
                          >
                            ×
                          </button>
                        </div>
                      );
                    })}
                  </div>
                )}
              </div>
            ) : (
              <div className="chaser-order-block">
                <div className="chaser-order-toolbar">
                  <span className="chaser-section-label">
                    {t("chaser.groupsPicked", { count: pickedGroups.length })}
                  </span>
                  <small className="muted">{t("chaser.pickGroupsHint")}</small>
                </div>
                {hallGroups.length === 0 ? (
                  <p className="muted chaser-empty-hint">{t("chaser.noGroups")}</p>
                ) : (
                  <div className="chaser-source-chips">
                    {hallGroups.map((grp) => {
                      const count = availableGroupIds(grp, fixtures).length;
                      return (
                        <button
                          key={grp.id}
                          type="button"
                          className="chaser-source-chip"
                          disabled={count === 0 || pickedGroups.length >= 12}
                          onClick={() => setPickedGroups((prev) => [...prev, grp.id])}
                        >
                          <Icon name="plus" size={12} />
                          <span>{grp.label}</span>
                          <small>{count}</small>
                        </button>
                      );
                    })}
                  </div>
                )}
                {pickedGroups.length > 0 && (
                  <div className="chaser-order-chips">
                    {pickedGroups.map((gid, idx) => {
                      const grp = hallGroups.find((g) => g.id === gid);
                      return (
                        <div key={`${gid}-${idx}`} className="chaser-order-chip">
                          <span className="chaser-order-chip-main">
                            <span className="chaser-order-num">{idx + 1}</span>
                            <span className="chaser-order-label">{grp?.label || gid}</span>
                          </span>
                          <button
                            type="button"
                            className="chaser-chip-act"
                            disabled={idx === 0}
                            onClick={() => setPickedGroups((prev) => moveOrderItem(prev, idx, -1))}
                          >
                            ←
                          </button>
                          <button
                            type="button"
                            className="chaser-chip-act"
                            disabled={idx === pickedGroups.length - 1}
                            onClick={() => setPickedGroups((prev) => moveOrderItem(prev, idx, 1))}
                          >
                            →
                          </button>
                          <button
                            type="button"
                            className="chaser-chip-act danger"
                            onClick={() => setPickedGroups((prev) => prev.filter((_, i) => i !== idx))}
                          >
                            ×
                          </button>
                        </div>
                      );
                    })}
                  </div>
                )}
              </div>
            )}

            {/* Pattern-specific controls */}
            {(patternType === "dimmer" || patternType === "groups") && (
              <div className="chaser-pattern-controls">
                {patternType === "dimmer" && (
                  <div className="chaser-pattern-chips">
                    {[
                      ["single", "chaser.patSingle"],
                      ["tail2", "chaser.patTail2"],
                      ["odd_even", "chaser.patOddEven"],
                      ["edges_in", "chaser.patEdgesIn"],
                      ["center_out", "chaser.patCenterOut"],
                      ["build", "chaser.patBuild"],
                    ].map(([val, key]) => (
                      <button
                        key={val}
                        type="button"
                        className={`chaser-pat-pill ${dimPattern === val ? "active" : ""}`}
                        onClick={() => setDimPattern(val)}
                      >
                        {t(key)}
                      </button>
                    ))}
                  </div>
                )}
                <div className="chaser-levels-row">
                  <Range
                    label={t("chaser.activeLevel")}
                    value={activeLevel}
                    min={10}
                    max={100}
                    step={5}
                    suffix="%"
                    onCommit={setActiveLevel}
                  />
                  <Range
                    label={t("chaser.baseLevel")}
                    value={baseLevel}
                    min={0}
                    max={80}
                    step={5}
                    suffix="%"
                    onCommit={setBaseLevel}
                  />
                  <div className="chaser-color-lock">
                    <CheckboxInput
                      label={t("chaser.lockColor")}
                      value={lockColor}
                      onChange={setLockColor}
                    />
                    {!lockColor ? (
                      <small className="muted">{t("chaser.dimOnlyHint")}</small>
                    ) : (
                      <div className="chaser-swatch-row">
                        {DEFAULT_COLOR_SWATCHES.map((sw) => (
                          <button
                            key={sw.id}
                            type="button"
                            className={`chaser-swatch ${lockedColor?.id === sw.id ? "active" : ""}`}
                            style={{ "--sw": rgbToHex(sw.rgb) }}
                            title={sw.label}
                            aria-label={sw.label}
                            onClick={() => setLockedColor(sw)}
                          />
                        ))}
                      </div>
                    )}
                  </div>
                </div>
              </div>
            )}

            {patternType === "color" && (
              <div className="chaser-pattern-controls">
                <div className="chaser-pattern-chips">
                  {[
                    ["all", "chaser.patColorAll"],
                    ["odd_even", "chaser.patColorOddEven"],
                    ["wave", "chaser.patColorWave"],
                    ["shift", "chaser.patColorShift"],
                  ].map(([val, key]) => (
                    <button
                      key={val}
                      type="button"
                      className={`chaser-pat-pill ${colorPattern === val ? "active" : ""}`}
                      onClick={() => setColorPattern(val)}
                    >
                      {t(key)}
                    </button>
                  ))}
                </div>
                <p className="chaser-color-help">{t(({ all: "chaser.patColorAllDesc", odd_even: "chaser.patColorOddEvenDesc", wave: "chaser.patColorWaveDesc", shift: "chaser.patColorShiftDesc" })[colorPattern])}</p>
                {pickedColors.length < 2 ? <small>{t("chaser.needColors")}</small> : (() => {
                  const count = state.selected.length ? Math.min(8, state.selected.length) : 6;
                  const matrix = buildColorMatrixPreview(colorPattern, pickedColors, count);
                  const active = stepIndexAtBeat(previewBeat, generated.previewFrames.length || matrix.length, direction);
                  return <div className="chaser-color-matrix" data-chaser-color-matrix="">
                    <div className="chaser-matrix-row"><span />{Array.from({ length: count }, (_, i) => <span key={i}>{i + 1}</span>)}</div>
                    {matrix.map((row, i) => <div key={i} className={`chaser-matrix-row ${previewPlaying && i === active ? "active" : ""}`}><span>#{i + 1}</span>{row.map((rgb, j) => <i key={j} style={{ background: rgbToHex(rgb) }} />)}</div>)}
                  </div>;
                })()}
                <div className="chaser-color-builder">
                  <div data-chaser-color-queue="">
                    <div className="chaser-queue-heading"><strong>{t("chaser.colorQueue", { count: pickedColors.length })}</strong><button type="button" className="chaser-mini-btn" disabled={!pickedColors.length} onClick={() => setPickedColors([])}>{t("chaser.clearQueue")}</button></div>
                    <small>{t("chaser.colorQueueHint")}</small>
                    <div className="chaser-order-chips">{pickedColors.map((c, idx) => <div key={`${c.id}-${idx}`} className="chaser-order-chip">
                      <span className="chaser-order-chip-main"><span className="chaser-order-num">{idx + 1}</span><i className="chaser-color-dot" style={{ background: rgbToHex(c.rgb || [100, 100, 100]) }} /><span className="chaser-order-label">{!c.preset && !c.custom && DEFAULT_COLOR_SWATCHES.some(sw => sw.id === c.id) ? t(`chaser.swatch.${c.id}`) : c.label}</span></span>
                      <button type="button" className="chaser-chip-act" aria-label={t("chaser.moveColorLeft")} disabled={idx === 0} onClick={() => setPickedColors(prev => moveColorItem(prev, idx, -1))}>←</button>
                      <button type="button" className="chaser-chip-act" aria-label={t("chaser.moveColorRight")} disabled={idx === pickedColors.length - 1} onClick={() => setPickedColors(prev => moveColorItem(prev, idx, 1))}>→</button>
                      <button type="button" className="chaser-chip-act danger" aria-label={t("chaser.removeColor")} onClick={() => setPickedColors(prev => prev.filter((_, i) => i !== idx))}>×</button>
                    </div>)}</div>
                  </div>
                  <div><strong>{t("chaser.addColor")}</strong><div className="chaser-color-options">{DEFAULT_COLOR_SWATCHES.map(sw => <button key={sw.id} type="button" className="chaser-mini-btn chaser-color-option" disabled={pickedColors.length >= 8} onClick={() => setPickedColors(prev => [...prev, sw])}><i style={{ background: rgbToHex(sw.rgb) }} />+ {t(`chaser.swatch.${sw.id}`)}</button>)}</div>
                    <div className="chaser-custom-color"><label>{t("chaser.customColor")} <input type="color" value={customColor} onChange={e => setCustomColor(e.target.value)} /></label><Button size="sm" variant="secondary" label={t("chaser.addCustom")} isDisabled={pickedColors.length >= 8} onClick={() => setPickedColors(prev => [...prev, { id: `custom-${Date.now()}`, label: customColor.toUpperCase(), rgb: hexToPercentRgb(customColor), custom: true }])} /></div>
                    {ma2ColorPresets.length > 0 && <><small>{t("chaser.ma2Presets")}</small><div className="chaser-color-options">{ma2ColorPresets.map(pr => <button key={pr.n} type="button" className="chaser-mini-btn" disabled={pickedColors.length >= 8} onClick={() => setPickedColors(prev => [...prev, { id: `p-${pr.n}`, label: pr.name || `4.${pr.n}`, preset: `4.${pr.n}`, rgb: [100, 100, 100] }])}>+ {pr.name || `4.${pr.n}`}</button>)}</div></>}
                  </div>
                  <div className="chaser-color-dim-opt"><SegmentedControl size="sm" layout="fill" label={t("chaser.includeDim")} value={includeDim ? "color_dim" : "color_only"} onChange={v => setIncludeDim(v === "color_dim")}><SegmentedControlItem value="color_only" label={t("chaser.colorOnlyMode")} /><SegmentedControlItem value="color_dim" label={t("chaser.colorDimMode")} /></SegmentedControl>
                    <small>{t(includeDim ? "chaser.colorDimHint" : "chaser.colorOnlyHint")}</small>
                    {includeDim && <Range label={t("chaser.activeLevel")} value={colorDimLevel} min={10} max={100} step={5} suffix="%" onCommit={setColorDimLevel} />}
                  </div>
                </div>
              </div>
            )}

            {!isArtNet && slotBox}
            {saveBar(
              t("scenes.chaserConfirm"),
              !saving &&
                !genBlock &&
                !highlightBusy &&
                Boolean(trimmedName) &&
                !hasQuotes &&
                generated.steps.length >= 2 &&
                (isArtNet || Boolean(slotOffer.readyOffer)),
            )}
          </form>
        )}

        {/* TAB 2: LIVE STEP-BY-STEP RECORDER */}
        {mode === "live" && (
          <div className="chaser-studio-body">
            {!activeDraft ? (
              <div className="chaser-live-setup">
                <p className="muted chaser-live-intro">{t("chaser.liveIntro")}</p>
                <div className="chaser-live-scope-row">
                  <span className="chaser-section-label">{t("chaser.scopeLabel")}</span>
                  <SegmentedControl
                    value={liveScope}
                    onChange={setLiveScope}
                    label={t("chaser.scopeLabel")}
                    size="sm"
                  >
                    <SegmentedControlItem
                      value="selected"
                      label={t("chaser.scopeSelected", { count: state.selected.length })}
                    />
                    <SegmentedControlItem
                      value="all"
                      label={t("chaser.scopeAll", { count: hallFixtures.length })}
                    />
                  </SegmentedControl>
                </div>
                {slotBox}
                <div className="chaser-live-start-row">
                  <Button
                    type="button"
                    variant="primary"
                    size="sm"
                    label={liveBusy ? t("chaser.startingDraft") : t("chaser.startDraft")}
                    icon={<Icon name="play" size={14} />}
                    isDisabled={
                      liveBusy ||
                      !!draftStartBlock ||
                      highlightBusy ||
                      !slotOffer.readyOffer ||
                      (liveScope === "selected" ? state.selected.length === 0 : hallFixtures.length === 0)
                    }
                    onClick={startLiveDraft}
                  />
                </div>
              </div>
            ) : (
              <form className="chaser-live-active" onSubmit={commitDraft}>
                <div className="chaser-live-bar">
                  <div className="chaser-live-capture-actions">
                    <Button
                      type="button"
                      variant="primary"
                      size="sm"
                      label={liveBusy ? t("chaser.capturing") : t("chaser.captureStep")}
                      icon={<Icon name="plus" size={14} />}
                      isDisabled={liveBusy || saving || highlightBusy || (activeDraft.steps?.length || 0) >= 24}
                      onClick={() => captureLiveStep(null)}
                    />
                    {sourceCandidates.length > 0 && (
                      <Action
                        type="button"
                        disabled={liveBusy || saving || (activeDraft.steps?.length || 0) >= 24}
                        onClick={() => setShowScenePick((v) => !v)}
                      >
                        <Icon name="scenes" size={13} />
                        {t("chaser.addFromScene")}
                      </Action>
                    )}
                    <Badge
                      variant="neutral"
                      label={t("chaser.draftScopeCount", { count: activeDraft.scope_ids?.length || 0 })}
                    />
                  </div>
                </div>

                {hiddenLocal && <p className="muted">{t("chaser.localHidden")}</p>}
              {showScenePick && (
                  <div className="chaser-source-chips">
                    {sourceCandidates.map((sc, idx) => (
                      <button
                        key={sc.id}
                        type="button"
                        className="chaser-source-chip"
                        disabled={liveBusy}
                        onClick={() => addSceneToDraft(sc.id)}
                      >
                        <Icon name="plus" size={12} />
                        <span>{sc.label || t("scenes.unnamed", { index: idx + 1 })}</span>
                        <small>{sc.exec}</small>
                      </button>
                    ))}
                  </div>
                )}

                {(!activeDraft.steps || activeDraft.steps.length === 0) ? (
                  <p className="muted chaser-empty-hint">{t("chaser.liveEmpty")}</p>
                ) : (
                  <div className="chaser-step-strip">
                    {activeDraft.steps.map((st, idx) => {
                      const isPreviewing = activeDraft.preview_cue === st.cue;
                      return (
                        <Card
                          key={st.cue}
                          data-draft-step={st.cue}
                          className={`chaser-live-step-card ${isPreviewing ? "is-preview" : ""}`}
                        >
                          <div className="chaser-live-step-top">
                            <span className="chaser-order-num">{idx + 1}</span>
                            <strong className="chaser-live-step-title">
                              {st.label || t("chaser.stepLabel", { num: idx + 1 })}
                            </strong>
                            <small className="muted">{t("chaser.draftCueLabel", { num: st.cue })}</small>
                          </div>
                          {Array.isArray(st.preview) && st.preview.length > 0 && (
                            <div className="chaser-step-dots" aria-hidden="true">
                              {st.preview.slice(0, 12).map((dot) => {
                                const lit = typeof dot.dim === "number" && dot.dim > 2;
                                const bg = lit ? rgbToHex(dot.rgb || [100, 95, 85]) : "rgba(255,255,255,0.1)";
                                return (
                                  <i
                                    key={dot.id}
                                    className="chaser-step-dot"
                                    style={{
                                      background: bg,
                                      opacity: lit ? Math.max(0.35, dot.dim / 100) : 0.35,
                                    }}
                                    title={`#${dot.id}${dot.dim != null ? ` · ${Math.round(dot.dim)}%` : ""}`}
                                  />
                                );
                              })}
                            </div>
                          )}
                          <div className="chaser-live-step-btns">
                            <button
                              type="button"
                              className={`chaser-step-btn ${isPreviewing ? "active" : ""}`}
                              disabled={liveBusy || saving}
                              title={t(isPreviewing ? "chaser.stepPreviewStop" : "chaser.stepPreview")}
                              aria-label={t(isPreviewing ? "chaser.stepPreviewStop" : "chaser.stepPreview")}
                              onClick={() => togglePreviewStep(st.cue)}
                            >
                              <Icon name={isPreviewing ? "stop" : "play"} size={11} />
                            </button>
                            <button
                              type="button"
                              className="chaser-step-btn"
                              disabled={liveBusy || saving || highlightBusy}
                              title={t("chaser.stepOverwrite")}
                              aria-label={t("chaser.stepOverwrite")}
                              onClick={() => captureLiveStep(st.cue)}
                            >
                              <Icon name="reset" size={11} />
                            </button>
                            <button
                              type="button"
                              className="chaser-step-btn danger"
                              disabled={liveBusy || saving}
                              title={t("chaser.stepDelete")}
                              aria-label={t("chaser.stepDelete")}
                              onClick={() => removeDraftStep(st.cue)}
                            >
                              <Icon name="close" size={11} />
                            </button>
                          </div>
                        </Card>
                      );
                    })}
                  </div>
                )}

                {saveBar(
                  t("chaser.saveDraft"),
                  !saving &&
                    !liveBusy &&
                    Boolean(trimmedName) &&
                    !hasQuotes &&
                    (activeDraft.steps?.length || 0) >= 2,
                )}
              </form>
            )}
          </div>
        )}

        {/* TAB 3: FROM EXISTING SCENES */}
        {mode === "scenes" && (
          <form className="chaser-studio-body" onSubmit={handleScenesSubmit}>
            <div className="chaser-order-block">
              <div className="chaser-order-toolbar">
                <span className="chaser-section-label">{t("scenes.chaserPickSteps")}</span>
                <small className="muted">{t("scenes.chaserStepsHint")}</small>
              </div>
              {hiddenLocal && <p className="muted">{t("chaser.localHidden")}</p>}
              {sourceCandidates.length === 0 ? (
                <p className="muted chaser-empty-hint">{t("scenes.chaserNoSources")}</p>
              ) : (
                <div className="chaser-source-chips">
                  {sourceCandidates.map((sc, idx) => (
                    <button
                      key={sc.id}
                      type="button"
                      className="chaser-source-chip"
                      disabled={saving || sceneSteps.length >= 24}
                      onClick={() => setSceneSteps((prev) => [...prev, sc.id])}
                    >
                      <Icon name="plus" size={12} />
                      <span>{sc.label || t("scenes.unnamed", { index: idx + 1 })}</span>
                      <small>{sc.exec}</small>
                    </button>
                  ))}
                </div>
              )}
              {sceneSteps.length > 0 && (
                <div className="chaser-order-chips">
                  {sceneSteps.map((sid, idx) => {
                    const sc = scenes.find((item) => item.id === sid);
                    return (
                      <div key={`${sid}-${idx}`} className="chaser-order-chip">
                        <span className="chaser-order-chip-main">
                          <span className="chaser-order-num">{idx + 1}</span>
                          <span className="chaser-order-label">{sc?.label || sid}</span>
                          {sc?.exec && <small>{sc.exec}</small>}
                        </span>
                        <button
                          type="button"
                          className="chaser-chip-act"
                          disabled={saving || idx === 0}
                          onClick={() => setSceneSteps((prev) => moveOrderItem(prev, idx, -1))}
                        >
                          ←
                        </button>
                        <button
                          type="button"
                          className="chaser-chip-act"
                          disabled={saving || idx === sceneSteps.length - 1}
                          onClick={() => setSceneSteps((prev) => moveOrderItem(prev, idx, 1))}
                        >
                          →
                        </button>
                        <button
                          type="button"
                          className="chaser-chip-act danger"
                          disabled={saving}
                          onClick={() => setSceneSteps((prev) => prev.filter((_, i) => i !== idx))}
                        >
                          ×
                        </button>
                      </div>
                    );
                  })}
                </div>
              )}
            </div>
            {!isArtNet && slotBox}
            {saveBar(
              t("scenes.chaserConfirm"),
              !saving &&
                !createBlock &&
                Boolean(trimmedName) &&
                !hasQuotes &&
                sceneSteps.length >= 2 &&
                (isArtNet || Boolean(slotOffer.readyOffer)),
            )}
          </form>
        )}
      </InternationalizationProvider>
    </section>
  );
}
