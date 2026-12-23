import React, { useEffect, useMemo, useRef, useState, useSyncExternalStore } from "react";
import { AlertDialog } from "@astryxdesign/core/AlertDialog";
import { Badge } from "@astryxdesign/core/Badge";
import { Button } from "@astryxdesign/core/Button";
import { IconButton } from "@astryxdesign/core/IconButton";
import { bridge, isArtNetDriver } from "./client.mjs";
import { Icon } from "./Icons.jsx";
import { Action, Range, Modal, ErrorDetails, useStored } from "./ui.jsx";
import FixturesWorkspace, {
  GroupEditor,
  groupColor,
  groupIcon,
  isLocal,
  selectionGroups,
  availableGroupIds,
} from "./FixturesWorkspace.jsx";
import Stage from "./Stage.jsx";
import LayoutWorkspace from "./LayoutWorkspace.jsx";
import FocusCalibrator from "./FocusCalibrator.jsx";
import Inspector, { TactileCapsule } from "./Inspector.jsx";
import InspectorDock, { useInspectorSize } from "./InspectorDock.jsx";
import Scenes, { HallScenesPanel, RecordSceneModal } from "./Scenes.jsx";
import LiveTopBar from "./desk/LiveTopBar.jsx";
import ActiveOutputDrawer, { ActiveDrawerTrigger, getActiveOutputSummary } from "./ActiveOutputDrawer.jsx";
import ChaserStudio from "./ChaserStudio.jsx";
import BpmControl from "./BpmControl.jsx";
import { recordTap } from "./bpm.mjs";
import Settings, { LegacyFrame } from "./Settings.jsx";
import OnboardingWizard from "./OnboardingWizard.jsx";
import ArtNetWizard from "./ArtNetWizard.jsx";
import { ArtNetGuideContext } from "./ArtNetSettings.jsx";
import useHotkeys from "./useHotkeys.jsx";
import { fixtureLockSet, isFixtureLocked } from "./LockedFixturesBanner.jsx";
import { commonValue, displayValues, rgbToHex, resolveFollowTargets, parseNavState, formatNavHash } from "./model.mjs";
import { useLanguage } from "./Language.jsx";
import { errorMessage } from "./errors.mjs";
import { DEFAULT_UI_PREFS, normalizeUiPrefs } from "./uiPrefs.mjs";

const NAV = ["hall", "fixtures", "scenes", "layout", "settings"];
const PAGE_SUBTITLE = {
  fixtures: "shell.subtitleFixtures",
  layout: "shell.subtitleLayout",
};

function sameIds(a, b) {
  if (a.length !== b.length) return false;
  const setA = new Set(a);
  return b.every((id) => setA.has(id));
}

export default function App() {
  const { t } = useLanguage();
  const inspectorSize = useInspectorSize();
  const compactArtNetPill = inspectorSize.viewport >= 960 && inspectorSize.viewport <= 1480;
  const state = useSyncExternalStore(bridge.subscribe, bridge.getSnapshot);
  const output = useMemo(() => getActiveOutputSummary(state), [state]);
  const activeCueCount = output.activeScenes.length;
  const activeOutputTone = activeCueCount ? "teal" : output.badgeCount ? "warning" : "neutral";
  const [activeDrawerOpen, setActiveDrawerOpen] = useState(false);
  const toggleActiveDrawer = () => setActiveDrawerOpen((open) => !open);
  const initialNav = useRef(null);
  if (!initialNav.current) {
    let storedPage, storedTab;
    try { storedPage = sessionStorage.getItem("luma.page"); storedTab = sessionStorage.getItem("luma.settingsTab"); } catch {}
    initialNav.current = parseNavState(window.location.hash, storedPage, storedTab);
  }
  const [liveMode, setLiveMode] = useStored("liveMode", false);
  const [deskPageId, setDeskPageId] = useState(null);
  const [requestedPage, setPage] = useState(() => initialNav.current.page);
  const page = liveMode && requestedPage !== "hall" ? "scenes" : requestedPage;
  const [settingsTab, setSettingsTab] = useState(() => initialNav.current.settingsTab);
  useEffect(() => {
    try { sessionStorage.setItem("luma.page", page); sessionStorage.setItem("luma.settingsTab", settingsTab); } catch {}
    window.history.replaceState(null, "", formatNavHash(page, settingsTab));
  }, [page, settingsTab]);
  useEffect(() => {
    const sync = () => { const nav = parseNavState(window.location.hash, page, settingsTab); setPage(nav.page); setSettingsTab(nav.settingsTab); };
    window.addEventListener("hashchange", sync);
    return () => window.removeEventListener("hashchange", sync);
  }, [page, settingsTab]);
  const [top, setTop] = useStored("topView", false);
  const [ids, setIds] = useStored("showIds", true);
  const [beams, setBeams] = useStored("showBeams", true);
  const [showMarkers, setShowMarkers] = useStored("showMarkers", true);
  const [showTrusses, setShowTrusses] = useStored("showTrusses", true);
  const [compactIcons, setCompactIcons] = useStored("compactIcons", false);
  const [tools, setTools] = useStored("tools", {});
  const [rawUiPrefs, setRawUiPrefs] = useStored("uiPrefs", DEFAULT_UI_PREFS);
  const uiPrefs = useMemo(() => normalizeUiPrefs(rawUiPrefs), [rawUiPrefs]);
  const [scenesViewMode, setScenesViewMode] = useStored("scenesViewMode", uiPrefs.scenesDefaultView);
  const [step, setStep] = useStored("moveStep", 0.15);
  const [fade, setFade] = useStored("colorFade", 0);
  const [visualSettings, setVisualSettings] = useStored("visualOverrides", {});
  const [shortcutSettings, setShortcutSettings] = useStored("sceneShortcuts", {});
  const [modal, setModal] = useState(null);
  const [armed, setArmed] = useState(false);
  const [clickArmed, setClickArmed] = useState(false);
  const blackoutArmTimer = useRef(null);
  const [groupLabel, setGroupLabel] = useState("");
  const [groupEditor, setGroupEditor] = useState(null);
  const [editorPlan, setEditorPlan] = useState(null);
  const [planNotice, setPlanNotice] = useState(null);
  const [markerNotice, setMarkerNotice] = useState(null);
  const calibratingHead = useRef(null);
  const [calibratingMarkerId, setCalibratingMarkerId] = useState(null);
  const [chaserStudioOpen, setChaserStudioOpen] = useState(false);
  const [editingEffectScene, setEditingEffectScene] = useState(null);
  const [chaserOverlay, setChaserOverlay] = useState(null);
  const [followActive, setFollowActive] = useState(false);
  const [followTarget, setFollowTarget] = useState(null);
  const [marqueeActive, setMarqueeActive] = useState(false);
  const [hallDraft, setHallDraft] = useState(null);
  const [undoing, setUndoing] = useState(false);
  const [clearingManual, setClearingManual] = useState(false);
  const [releasingHighlight, setReleasingHighlight] = useState(false);
  const [clearingBlackout, setClearingBlackout] = useState(false);
  const [tapFlash, setTapFlash] = useState(false);
  const tapTimesRef = useRef([]);
  const tapFlashTimer = useRef(null);
  const [wizardOpen, setWizardOpen] = useState(() => {
    try {
      return new URLSearchParams(window.location.search).get("setup") === "1";
    } catch {
      return false;
    }
  });
  const [wizardDismissed, setWizardDismissed] = useState(false);
  const [guideStep, setGuideStep] = useState(0);
  const artNetMode = isArtNetDriver(state.status);

  const selectedGroup = useRef(null);
  const announcedPlan = useRef(null);
  const autoWizardChecked = useRef(false);
  const followInFlight = useRef(false);
  const followQueued = useRef(null);

  useEffect(() => {
    bridge.connect();
    return () => bridge.disconnect();
  }, []);

  function updateUiPrefs(patch) {
    setRawUiPrefs((prev) => normalizeUiPrefs({ ...prev, ...patch }));
    if (patch && "scenesDefaultView" in patch) {
      setScenesViewMode(patch.scenesDefaultView);
    }
  }

  function resetUiPrefs() {
    setRawUiPrefs({ ...DEFAULT_UI_PREFS });
    setTop(false);
    setBeams(true);
    setIds(true);
    setTools({});
    setScenesViewMode(DEFAULT_UI_PREFS.scenesDefaultView);
  }

  useEffect(() => {
    if (!uiPrefs.hallShowFollow && followActive) {
      setFollowActive(false);
      setFollowTarget(null);
      followQueued.current = null;
    }
  }, [uiPrefs.hallShowFollow, followActive]);

  useEffect(() => () => clearTimeout(blackoutArmTimer.current), []);

  function openSettings(tab = "interface") {
    setSettingsTab(tab);
    setPage("settings");
  }

  function openGuide(step = 0) {
    setGuideStep(step);
    setWizardOpen(true);
  }

  function closeWizard() {
    setWizardOpen(false);
    setWizardDismissed(true);
  }

  function navigateFromGuide(target) {
    closeWizard();
    if (target === "shows") openSettings("preparation");
    else setPage(target);
  }

  useEffect(() => {
    if (liveMode || wizardOpen || wizardDismissed || autoWizardChecked.current) return;
    if (!state.status || isArtNetDriver(state.status)) return;
    if (state.status.mock === true) {
      autoWizardChecked.current = true;
      return;
    }
    const isLocalHost = ["localhost", "127.0.0.1", "[::1]", "::1"].includes(window.location.hostname);
    if (!isLocalHost) {
      autoWizardChecked.current = true;
      return;
    }
    autoWizardChecked.current = true;
    fetch("/api/settings", { cache: "no-store" })
      .then((res) => (res.ok ? res.json() : null))
      .then((data) => {
        const host = String(data?.settings?.ma2?.host ?? "").trim();
        if (!isArtNetDriver(bridge.state.status) && (!host || host === "ma2-unconfigured.invalid")) {
          setWizardOpen(true);
        }
      })
      .catch(() => {});
  }, [state.status, liveMode, wizardOpen, wizardDismissed]);

  const config = state.config;
  const fixtures = config?.fixtures || [];
  const focusMarkers = config?.focus_markers || [];
  const availableFixtureIds = fixtures.filter((f) => !f.missing).map((f) => f.id);
  const show = config?.show || "unknown";
  const visuals = visualSettings[show] || {};
  const scenes = config?.scenes || [];
  const followInfo = resolveFollowTargets(state.selected, focusMarkers, fixtures, config || {});
  const followBlock = bridge.blockReason("focus_follow");
  const assignments = Array.isArray(shortcutSettings?.[show]) ? shortcutSettings[show] : [];
  const slots = assignments.map(
    (saved) =>
      saved &&
      scenes.find(
        (scene) =>
          scene.identity &&
          scene.identity === saved.identity &&
          scene.id === saved.id &&
          scene.exec === saved.exec,
      ),
  );
  const invalidSlots = assignments.map((saved, i) => Boolean(saved && !slots[i]));
  const slotIds = slots.map((scene) => scene?.id);
  const selectionBlock = bridge.blockReason("select_fixtures");
  const ready = !selectionBlock;
  const hallGroups = selectionGroups(config, t);
  const draft = hallDraft?.context === bridge.context ? hallDraft : null;
  const draftIds = draft?.ids.filter((id) => fixtures.some((f) => f.id === id && !f.missing));

  useEffect(() => {
    if (hallDraft && !draft) setHallDraft(null);
  }, [hallDraft, draft]);

  const editorReady = editorPlan === show;
  useEffect(() => {
    selectedGroup.current = null;
    setGroupLabel("");
    setGroupEditor(null);
    setEditorPlan(null);
    setCalibratingMarkerId(null);
    setChaserStudioOpen(false);
    setEditingEffectScene(null);
    setChaserOverlay(null);
    setFollowActive(false);
    setFollowTarget(null);
    setMarqueeActive(false);
    setModal((value) => (["recordScene", "sceneEditor", "preparation"].includes(value) ? null : value));
  }, [show]);

  useEffect(() => {
    if (page !== "hall") {
      setFollowActive(false);
      setFollowTarget(null);
      setMarqueeActive(false);
    }
  }, [page]);

  useEffect(() => {
    if (followActive && followInfo.ids.length === 0) {
      setFollowActive(false);
      setFollowTarget(null);
    }
  }, [followActive, followInfo.ids.length]);

  useEffect(() => {
    if (!markerNotice) return;
    const timer = setTimeout(() => setMarkerNotice(null), 4500);
    return () => clearTimeout(timer);
  }, [markerNotice]);

  const [savingShow, setSavingShow] = useState(false);
  const showDirty = state.status?.show_dirty === true;
  const saveProtected = state.status?.safety?.protect_desk || state.status?.safety?.allow_show_save === false;
  const showSaveBlock = bridge.blockReason("show_save");
  const saveShowQuick = async () => {
    if (savingShow || saveProtected || showSaveBlock) return;
    setSavingShow(true);
    try {
      await bridge.action({ a: "show_save" });
    } catch (e) {
      bridge.report(e);
    } finally {
      setSavingShow(false);
    }
  };
  const protectPlan = !liveMode && (page === "layout" || !!groupEditor);
  const liveLuma = state.status?.live_luma === true || state.status?.hall_trial === true;
  const canProtect = state.connected && (state.status?.mock === true || liveLuma) && !!config;

  useEffect(() => {
    if (!protectPlan) {
      setEditorPlan(null);
      return;
    }
    if (!canProtect) return;
    let current = true;
    bridge
      .action({ a: "plan_editing", active: true })
      .then(() => {
        if (current) setEditorPlan(show);
      })
      .catch((error) => {
        if (current) bridge.report(error);
      });
    return () => {
      current = false;
      if (bridge.state.connected) {
        bridge.action({ a: "plan_editing", active: false }).catch((error) => bridge.report(error));
      }
    };
  }, [protectPlan, canProtect, show]);

  const planSelection = state.status?.plan_selection;
  useEffect(() => {
    if (
      planSelection?.state !== "loaded" ||
      planSelection.name !== config?.show ||
      planSelection.revision === announcedPlan.current
    )
      return;
    announcedPlan.current = planSelection.revision;
    setPlanNotice({ name: planSelection.name, revision: planSelection.revision });
  }, [planSelection, config?.show]);

  useEffect(() => {
    if (!planNotice) return;
    const timer = setTimeout(() => setPlanNotice(null), 4500);
    return () => clearTimeout(timer);
  }, [planNotice]);

  useEffect(() => {
    const chosen = selectedGroup.current;
    if (!chosen || !config) return;
    const group = hallGroups.find((g) => g.id === chosen.id);
    if (
      !group ||
      JSON.stringify(group.fixtures || []) !== chosen.members ||
      String(availableGroupIds(group, fixtures)) !== String(chosen.ids)
    ) {
      selectedGroup.current = null;
      setGroupLabel("");
      if (String(bridge.state.selected) === String(chosen.ids) && !bridge.state.selecting) {
        bridge.forgetSelection();
      }
    } else {
      setGroupLabel(group.label);
    }
  }, [config]);

  function setBpmValue(bpm) {
    return bridge.action({ a: "bpm_set", bpm }).catch((e) => bridge.report(e));
  }

  function handleTapTempo() {
    const blocked = bridge.blockReason("bpm_set");
    if (blocked) {
      bridge.report(blocked);
      return;
    }
    setTapFlash(true);
    clearTimeout(tapFlashTimer.current);
    tapFlashTimer.current = setTimeout(() => setTapFlash(false), 160);
    const result = recordTap(tapTimesRef.current, performance.now());
    tapTimesRef.current = result.taps;
    if (result.taps.length === 1 && isArtNetDriver(state.status) && !draft && !bridge.blockReason("effect_phase_reset")) {
      action({ a: "effect_phase_reset" });
    }
    if (result.bpm !== null) {
      setBpmValue(result.bpm);
    }
  }

  const { disarm: disarmHotkeyBlackout } = useHotkeys({
    state,
    step,
    slots,
    invalidSlots,
    onArm: setArmed,
    onHelp: () => setModal("shortcuts"),
    onTapTempo: handleTapTempo,
    enabled: !wizardOpen && !calibratingMarkerId && page !== "settings" && page !== "layout",
    movementEnabled: tools.pos !== false,
  });

  function action(a) {
    return bridge.action(a).catch((e) => bridge.report(e));
  }

  async function aimMarker(marker, targetIds = null) {
    if (!marker) return;
    const payload = { a: "focus_marker_go", id: marker.id };
    if (Array.isArray(targetIds) && targetIds.length > 0) payload.ids = targetIds;
    try {
      const res = await bridge.action(payload);
      const moved = res?.moved || [];
      const uncal = res?.uncalibrated || [];
      if (uncal.length > 0) {
        setMarkerNotice(
          t("focus.uncalibratedNotice", {
            label: marker.label,
            moved: moved.length,
            ids: uncal.map((id) => `#${id}`).join(", "),
          }),
        );
      } else {
        setMarkerNotice(t("focus.aimedNotice", { label: marker.label, count: moved.length }));
      }
    } catch (e) {
      bridge.report(e);
    }
  }

  function setupFollow(headId) {
    setShowMarkers(true);
    const marker = focusMarkers.find((m) => !m.calibrations?.[headId]) || focusMarkers[0];
    if (marker) {
      setPage("hall");
      setMarkerNotice(t("focus.followSetupHint"));
      calibratingHead.current = headId;
      setCalibratingMarkerId(marker.id);
    } else {
      setPage("layout");
      setMarkerNotice(t("focus.addFirst"));
    }
  }

  function flushFollow() {
    if (followInFlight.current || !followQueued.current) return;
    const next = followQueued.current;
    followQueued.current = null;
    const latest = bridge.state;
    const lockedSet = fixtureLockSet(latest);
    const targetIds = next.ids.filter((id) => !isFixtureLocked(latest, id, lockedSet));
    if (!targetIds.length || bridge.blockReason("focus_follow")) return;
    followInFlight.current = true;
    bridge
      .action({ a: "focus_follow", x: next.x, y: next.y, ids: targetIds })
      .catch((e) => bridge.report(e))
      .finally(() => {
        followInFlight.current = false;
        if (followQueued.current) flushFollow();
      });
  }

  function handleFollowMove(x, y) {
    const nx = Math.max(0, Math.min(1, Number(x.toFixed(4))));
    const ny = Math.max(0, Math.min(1, Number(y.toFixed(4))));
    setFollowTarget([nx, ny]);
    const targetIds = followInfo.ids;
    if (!targetIds.length) return;
    followQueued.current = { x: nx, y: ny, ids: targetIds };
    flushFollow();
  }

  function clearSelection() {
    selectedGroup.current = null;
    setGroupLabel("");
    bridge.select([]).catch((e) => bridge.report(e));
  }

  function select(id, shift) {
    selectedGroup.current = null;
    setGroupLabel("");
    const next = shift
      ? state.selected.includes(id)
        ? state.selected.filter((i) => i !== id)
        : [...state.selected, id]
      : [id];
    bridge.select(next).catch((e) => bridge.report(e));
  }

  function selectGroup(group) {
    if (page !== "hall" && page !== "fixtures") setPage("hall");
    return applySelection(availableGroupIds(group, fixtures), group);
  }

  async function applySelection(nextIds, group, { confirm = false } = {}) {
    const context = bridge.context;
    try {
      await bridge.select(nextIds, { confirm });
      if (bridge.context !== context || String(bridge.state.selected) !== String(nextIds)) return false;
      const current = group && selectionGroups(bridge.state.config, t).find((g) => g.id === group.id);
      const members = JSON.stringify(group?.fixtures || []);
      if (
        group &&
        (!current ||
          JSON.stringify(current.fixtures || []) !== members ||
          String(availableGroupIds(current, bridge.state.config.fixtures)) !== String(nextIds))
      ) {
        selectedGroup.current = null;
        setGroupLabel("");
        bridge.forgetSelection();
        return false;
      }
      selectedGroup.current = current ? { id: current.id, members, ids: nextIds } : null;
      setGroupLabel(current?.label || "");
      return true;
    } catch (error) {
      bridge.report(error);
      return false;
    }
  }

  function toggleHallFixture(id, shift) {
    if (!draft) return select(id, shift);
    if (bridge.state.selecting || !fixtures.some((f) => f.id === id && !f.missing)) return;
    setHallDraft(
      (current) =>
        current && {
          ...current,
          ids: current.ids.includes(id) ? current.ids.filter((i) => i !== id) : [...current.ids, id],
        },
    );
  }

  function selectManyHall(nextIds) {
    const valid = [...new Set((nextIds || []).filter((id) => fixtures.some((f) => f.id === id && !f.missing)))];
    if (draft) {
      setHallDraft((current) => current && { ...current, ids: valid });
      return;
    }
    selectedGroup.current = null;
    setGroupLabel("");
    bridge.select(valid).catch((e) => bridge.report(e));
  }

  const phase = state.status?.blackout?.phase;
  const blackoutUnknown = phase && !["idle", "active"].includes(phase);
  const blackoutActive = phase === "active";
  const blackoutBlock = bridge.blockReason("blackout");
  const blackoutClearBlock = bridge.blockReason("blackout_clear");
  const blackoutArmed = armed || clickArmed;

  useEffect(() => {
    if (blackoutActive || blackoutBlock || !uiPrefs.confirmBlackout) {
      clearTimeout(blackoutArmTimer.current);
      setClickArmed(false);
    }
  }, [blackoutActive, blackoutBlock, uiPrefs.confirmBlackout]);

  function handleBlackoutClick() {
    if (blackoutActive) {
      clearTimeout(blackoutArmTimer.current);
      setClickArmed(false);
      disarmHotkeyBlackout();
      action({ a: "blackout", target: "restore", release: true });
      return;
    }
    if (uiPrefs.confirmBlackout && !blackoutArmed) {
      setClickArmed(true);
      clearTimeout(blackoutArmTimer.current);
      blackoutArmTimer.current = setTimeout(() => setClickArmed(false), 3000);
      return;
    }
    clearTimeout(blackoutArmTimer.current);
    setClickArmed(false);
    disarmHotkeyBlackout();
    action({ a: "blackout", target: "blackout", release: true });
  }
  const masterBlock = bridge.blockReason("master");
  const deskBlackout = blackoutBlock ? undefined : handleBlackoutClick;
  const bpmBlock = bridge.blockReason("bpm_set");
  const phaseBlock = bridge.blockReason("effect_phase_reset");
  const undoBlock = bridge.blockReason("undo");
  const programmerClearBlock = bridge.blockReason("programmer_clear");
  const highlightOffBlock = bridge.blockReason("highlight_off");
  const hl = state.status?.highlight || {
    state: "idle",
    target: null,
    reason: "",
    zone: [],
    release_token: null,
  };
  const hlState = hl.state || "idle";
  const hlFixture = hl.target != null ? fixtures.find((f) => f.id === hl.target) : null;

  async function turnOffHighlight(releaseToken = undefined) {
    if (releasingHighlight || highlightOffBlock) return;
    setReleasingHighlight(true);
    try {
      const payload = releaseToken ? { a: "highlight_off", release_token: releaseToken } : { a: "highlight_off" };
      await bridge.action(payload);
      if (releaseToken) setModal((m) => (m === "releaseHighlight" ? null : m));
    } catch (e) {
      bridge.report(e);
    } finally {
      setReleasingHighlight(false);
    }
  }

  async function clearUnknownBlackout() {
    if (clearingBlackout || blackoutClearBlock) return;
    setClearingBlackout(true);
    try {
      await bridge.action({ a: "blackout_clear", confirm: true });
      setModal((m) => (m === "clearBlackout" ? null : m));
    } catch (e) {
      bridge.report(e);
    } finally {
      setClearingBlackout(false);
    }
  }

  const actionHistory = Array.isArray(state.actionHistory) ? state.actionHistory : [];
  const latestUndo =
    [...actionHistory]
      .reverse()
      .find((entry) => entry && entry.undo && !entry.done && entry.undo_state !== "in_progress") || null;
  const lastHistoryEntry = actionHistory.length ? actionHistory[actionHistory.length - 1] : null;
  const undoDisabled = undoing || !!undoBlock || !latestUndo || !!draft;
  const undoTitle = undoBlock
    ? errorMessage(undoBlock, t)
    : latestUndo
      ? t("shell.undoAction", { action: latestUndo.what || latestUndo.a })
      : lastHistoryEntry?.reason
        ? t("shell.undoUnavailableReason", { reason: lastHistoryEntry.reason })
        : t("shell.undoEmpty");

  async function runUndo() {
    if (undoDisabled || !latestUndo) return;
    setUndoing(true);
    try {
      await bridge.action({ a: "undo", n: latestUndo.n });
    } catch (e) {
      bridge.report(e);
    } finally {
      setUndoing(false);
    }
  }

  const programmerClearDisabled = clearingManual || !!programmerClearBlock || !!draft;
  const programmerClearTitle = programmerClearBlock
    ? errorMessage(programmerClearBlock, t)
    : t("shell.clearManualTitle");

  async function runProgrammerClear() {
    if (programmerClearDisabled) return;
    setClearingManual(true);
    try {
      await bridge.action({ a: "programmer_clear" });
      selectedGroup.current = null;
      setGroupLabel("");
      bridge.forgetSelection();
    } catch (e) {
      bridge.report(e);
    } finally {
      setClearingManual(false);
    }
  }

  const planIssue = ["show_mismatch", "show_unbound"].includes(selectionBlock?.code);
  const deskShow = state.status?.readiness?.show?.name;
  const showMatched = Boolean(deskShow && config?.show && deskShow === config.show);
  const showLabel = t(deskShow ? "shell.show" : "shell.showPending", {
    deskShow,
    planShow: config?.show || "—",
  });
  const headerShowText = showMatched ? config.show : showLabel;
  const planDecision = planSelection?.state === "operator" ? planSelection : null;
  const planMessage = errorMessage(planDecision || selectionBlock, t);
  const canCreatePlan = planDecision?.code === "plan_missing" && !protectPlan && !bridge.blockReason("show_open_plan");

  const inspectorWorkspace = page === "hall" || page === "fixtures";
  const inspected = fixtures.filter((f) => state.selected.includes(f.id));
  const matchedGroup =
    state.selected.length > 0
      ? hallGroups.find((g) => {
          const gIds = availableGroupIds(g, fixtures);
          return gIds.length > 0 && sameIds(gIds, state.selected);
        }) || null
      : null;
  const allSelected = availableFixtureIds.length > 0 && sameIds(availableFixtureIds, state.selected);
  const inspectorGroup =
    groupLabel === null
      ? t("shell.allFixtures")
      : groupLabel?.kind
        ? t(`kind.${groupLabel.kind}`)
        : groupLabel || matchedGroup?.label || "";
  const masterEvidence = state.masterEvidence || { quality: "unknown" };

  const inspectedValues = inspected.map((f) => displayValues(state, f.id));
  const commonRgb = commonValue(inspectedValues, "rgb");
  const primaryColor = Array.isArray(commonRgb) ? rgbToHex(commonRgb) : "#b49cfa";

  const openCreateGroupFromSelection = () => {
    setGroupEditor({ mode: "create", ids: [...state.selected] });
  };

  function enterLive() {
    setPage("scenes");
    setGroupEditor(null);
    setCalibratingMarkerId(null);
    setChaserStudioOpen(false);
    setEditingEffectScene(null);
    setChaserOverlay(null);
    setLiveMode(true);
  }

  return (
    <div
      ref={inspectorSize.shell}
      className={liveMode ? "shell app-shell--live" : "shell"}
      data-live-mode={liveMode ? "true" : undefined}
      data-ui-density={uiPrefs.uiDensity}
    >
      {/* Unified Studio Top Bar (56px, full-width, centered navigation on >= 960px) */}
      {liveMode ? <LiveTopBar state={state} page={page} onNavigate={setPage}
        activeOutputCount={output.badgeCount} activeOutputTone={activeOutputTone}
        activeDrawerOpen={activeDrawerOpen} onOpenActiveDrawer={toggleActiveDrawer}
        deskPageId={deskPageId} onDeskPageChange={setDeskPageId}
        onBlackout={deskBlackout} onBlackoutClear={deskBlackout} navigationLocked={!!draft}
        onExitLive={() => { setPage(page); setLiveMode(false); }} /> : <header className="global-bar">
        <div className="global-left">
          <div className="top-brand" aria-hidden="true">
            <div className="brand-mark">
              <svg width="18" height="18" viewBox="0 0 24 24" fill="none">
                <path
                  d="M5 4v16h14 M10 4v11h9 M15 4v6h4"
                  stroke="currentColor"
                  strokeWidth="2.4"
                  strokeLinecap="round"
                  strokeLinejoin="round"
                />
              </svg>
            </div>
            <strong className="top-brand-name">LUMA</strong>
          </div>
          {(!ready || state.connectionStale) ? (
            <div className="connection-pill" role="status">
              <span className="status-led" />
              <span>{state.connectionStale ? t("connection.stalledAge", { sec: state.staleAgeSec }) : t(bridge.connectionKey())}</span>
            </div>
          ) : (
            <span
              className="status-led online global-live-dot"
              title={t(liveLuma ? "shell.liveReady" : "shell.selectionReady")}
            />
          )}
          <span
            className={`show-name ${showMatched ? "matched" : ""}`}
            title={showMatched ? `${showLabel} · ${t("shell.showMatched")}` : showLabel}
          >
            {headerShowText}
          </span>
          {state.status?.safety?.protect_desk && (
            <span className="show-dirty-pill readonly" title={t("settings.flagDesc.protect_desk")}>
              <span>{t("shell.protectDeskBadge")}</span>
            </span>
          )}
          {liveLuma && state.status?.manual && (
            <Action onClick={() => action({ a: "link_connect" })}>{t("shell.connectMa2")}</Action>
          )}
          {ready && showDirty && (
            showSaveBlock && !saveProtected ? (
              <span
                className="show-dirty-pill readonly"
                role="status"
                title={t("shell.showDirtyBlockedTitle")}
              >
                <span className="show-dirty-dot" aria-hidden="true" />
                <span>{t("shell.showDirtyUnsaved")}</span>
              </span>
            ) : (
              <button
                type="button"
                className="show-dirty-pill"
                disabled={savingShow || saveProtected}
                title={t(saveProtected ? "shell.saveProtected" : "shell.showDirtyTitle")}
                onClick={saveShowQuick}
              >
                <span className="show-dirty-dot" aria-hidden="true" />
                <span>{savingShow ? t("shell.showDirtySaving") : t("shell.showDirtySave")}</span>
              </button>
            )
          )}
        </div>

        {/* Desktop Centered Navigation Capsule (>= 960px, hidden on < 960px) */}
        {inspectorSize.viewport >= 960 && <nav className="top-nav main-nav" aria-label={t("nav.main")} inert={!!draft}>
          {NAV.map((id) => {
            const label = t(`nav.${id}`);
            const count = id === "scenes" ? activeCueCount : 0;
            return (
              <button
                key={id}
                type="button"
                aria-label={count ? `${label} (${count})` : label}
                title={label}
                aria-current={page === id ? "page" : undefined}
                className={page === id ? "active" : ""}
                onClick={() => setPage(id)}
              >
                <Icon name={id} size={16} />
                <span>{label}</span>
                {count > 0 && <Badge className="nav-count-badge" variant="teal" label={String(count)} />}
              </button>
            );
          })}
        </nav>}

        <div className="global-actions">
          {hlState !== "idle" && (
            <div
              className={`highlight-pill ${hlState}`}
              role="status"
              title={
                hlState === "stuck"
                  ? hl.reason || t("layout.highlightStuckDefault")
                  : t("shell.highlightActiveTitle", {
                      target: hlFixture ? `#${hlFixture.id} ${hlFixture.label}` : `#${hl.target ?? "?"}`,
                    })
              }
            >
              <Icon name="sun" size={14} />
              <span>
                {hlState === "stuck"
                  ? t("shell.highlightStuckBadge")
                  : t("shell.highlightActiveBadge", { id: hl.target ?? "?" })}
              </span>
              <button
                type="button"
                disabled={releasingHighlight || !!highlightOffBlock}
                title={errorMessage(highlightOffBlock, t)}
                onClick={() => (hlState === "stuck" ? setModal("releaseHighlight") : turnOffHighlight())}
              >
                {hlState === "stuck" ? t("shell.highlightRelease") : t("shell.highlightOff")}
              </button>
            </div>
          )}
          <button
            type="button"
            className="undo-btn"
            disabled={undoDisabled}
            title={undoTitle}
            aria-label={
              latestUndo ? t("shell.undoAction", { action: latestUndo.what || latestUndo.a }) : t("shell.undo")
            }
            onClick={runUndo}
          >
            <Icon name="reset" size={14} />
            <span>{undoing ? t("shell.undoing") : t("shell.undo")}</span>
          </button>
          <span className="clear-manual-wrap" title={programmerClearTitle}>
            {inspectorSize.viewport <= 1480 ? (
              <IconButton
                data-programmer-clear=""
                className="clear-manual-btn"
                label={clearingManual ? t("shell.clearingManual") : t("shell.clearManual")}
                tooltip={programmerClearTitle}
                variant="secondary"
                size="sm"
                icon={<Icon name="clearProg" size={14} />}
                isDisabled={programmerClearDisabled}
                onClick={runProgrammerClear}
              />
            ) : (
              <Button
                data-programmer-clear=""
                className="clear-manual-btn"
                label={clearingManual ? t("shell.clearingManual") : t("shell.clearManual")}
                variant="secondary"
                size="sm"
                icon={<Icon name="clearProg" size={14} />}
                isDisabled={programmerClearDisabled}
                onClick={runProgrammerClear}
              />
            )}
          </span>
          <ActiveDrawerTrigger count={output.badgeCount} tone={activeOutputTone}
            isOpen={activeDrawerOpen} onClick={toggleActiveDrawer} />
          {isArtNetDriver(state.status) && (
            <button
              type="button"
              className={`artnet-topbar-pill ${state.status?.artnet?.error ? "is-error" : !state.connected || state.connectionStale ? "is-disconnected" : state.status?.artnet?.dry_run ? "is-offline" : "is-live"}`}
              data-artnet-mode-pill=""
              onClick={() => {
                setSettingsTab("system");
                setPage("settings");
              }}
              title={[
                state.status?.artnet?.error || t("artnet.outputModeHint"),
                state.status?.artnet?.merge_in?.enabled && t(state.status.artnet.merge_in.active
                  ? "artnet.mergeShortOn" : "artnet.mergeShortWait"),
              ].filter(Boolean).join(" · ")}
            >
              <span className="artnet-pill-dot" aria-hidden="true" />
              <span>
                {state.status?.artnet?.error ? t("artnet.outputError") : !state.connected || state.connectionStale ? t("artnet.outputDisconnected") : state.status?.artnet?.dry_run
                  ? t(compactArtNetPill ? "artnet.badgeOfflineShort" : "artnet.badgeOffline")
                  : t(compactArtNetPill ? "artnet.badgeLiveShort" : "artnet.badgeLive")}
              </span>
              {state.status?.artnet?.merge_in?.enabled && (
                <span className="artnet-pill-merge">
                  · {state.status.artnet.merge_in.active ? t("artnet.mergeShortOn") : t("artnet.mergeShortWait")}
                </span>
              )}
            </button>
          )}
          <BpmControl
            bpm={state.bpm}
            speedMaster={state.speedMaster || "3.1"}
            speedFactor={isArtNetDriver(state.status) ? (state.speedMasterFactor ?? 1) : null}
            onSetSpeedFactor={isArtNetDriver(state.status) ? (v) => action({ a: "speed_master_set", v }) : null}
            onSyncPhase={isArtNetDriver(state.status) ? () => action({ a: "effect_phase_reset" }) : null}
            syncPhaseDisabled={!!phaseBlock || !!draft}
            syncPhaseBlockReason={phaseBlock}
            disabled={!!bpmBlock || !!draft}
            blockReason={bpmBlock}
            tapFlash={tapFlash}
            onTap={handleTapTempo}
            onSetBpm={setBpmValue}
          />
          <div className="grandmaster" title={errorMessage(masterBlock, t)}>
            <Icon name="sun" size={15} />
            <Range
              label={t("tool.master")}
              value={masterEvidence.value ?? null}
              evidence={masterEvidence.quality}
              disabled={!!masterBlock || blackoutActive || !!draft}
              live={120}
              onCommit={(v) => action({ a: "master", v })}
            />
          </div>
          <button
            className={`blackout ${blackoutActive ? "active" : ""} ${blackoutArmed ? "armed" : ""}`}
            disabled={!!blackoutBlock}
            title={errorMessage(blackoutBlock, t)}
            onClick={handleBlackoutClick}
          >
            <Icon name="power" size={16} />
            <span>
              {blackoutUnknown
                ? t("shell.checkMa2")
                : blackoutActive
                  ? t("shell.restore")
                  : armed
                    ? t("shell.pressBAgain")
                    : clickArmed
                      ? t("shell.clickBlackoutAgain")
                      : "Blackout"}
            </span>
            <kbd>B</kbd>
          </button>
          <Button className="prep-live-entry" size="sm" variant="primary" label={t("desk.live")}
            title={t("desk.enterLive")} isDisabled={!!draft} onClick={enterLive} />
          <IconButton
            className="header-help-btn"
            variant="ghost"
            size="sm"
            label={t("common.shortcuts")}
            tooltip={t("common.shortcuts")}
            icon={<span className="help-qmark" aria-hidden="true">?</span>}
            onClick={() => setModal("shortcuts")}
          />
        </div>
      </header>}
      {(state.status?.artnet?.error || (blackoutActive && state.status?.artnet?.merge_in?.active)) && (
        <div className="artnet-warnings" role="alert">
          {state.status?.artnet?.error && <div>{t("artnet.outputError")}: {String(state.status.artnet.error)}</div>}
          {blackoutActive && state.status?.artnet?.merge_in?.active && <div>{t("artnet.blackoutMergeWarning")}</div>}
        </div>
      )}

      <div
        className={`workspace ${inspectorWorkspace ? "inspector-workspace" : ""} ${inspectorSize.side ? "has-side-dock" : "is-portrait"}`}
        style={{ "--inspector-width": `${inspectorSize.width}px` }}
      >
        <main className={`main page-${page}`}>
          {!liveMode && page !== "hall" && (
            <div className="page-heading">
              <div>
                <h1>{t(`nav.${page}`)}</h1>
                {PAGE_SUBTITLE[page] && <p>{t(PAGE_SUBTITLE[page])}</p>}
              </div>
              {page === "layout" && (
                <Action onClick={() => openSettings("preparation")}>
                  {t("common.preparation")}
                  <Icon name="arrow" size={15} />
                </Action>
              )}
            </div>
          )}

          <div className="floating-banners">
          {planNotice && planNotice.name === config?.show && (
            <div className="inline-notice" role="status">
              {t("shell.planLoaded", { deskShow: planNotice.name })}
            </div>
          )}

          {markerNotice && (
            <div className="inline-notice" role="status" data-focus-notice>
              {markerNotice}
            </div>
          )}

          {hlState === "stuck" && (
            <div className="error-banner highlight-stuck-banner" role="alert">
              <Icon name="sun" />
              <span>
                {t("shell.highlightStuckBanner", {
                  reason: hl.reason || t("layout.highlightStuckDefault"),
                })}
              </span>
              <button
                type="button"
                disabled={releasingHighlight || !!highlightOffBlock}
                onClick={() => setModal("releaseHighlight")}
              >
                {t("shell.highlightRelease")}
              </button>
            </div>
          )}

          {state.skippedOff?.length > 0 && (
            <div className="error-banner" role="alert">
              {t("scenes.skippedOff", {
                executors: state.skippedOff.map((item) => item.executor).join(", "),
              })}
            </div>
          )}

          {(state.error || planMessage || blackoutUnknown) && (
            <div className="error-banner" role="alert">
              <Icon name="info" />
              <span>{errorMessage(state.error, t) || planMessage || errorMessage(blackoutBlock, t)}</span>
              {blackoutUnknown && (
                <button
                  type="button"
                  disabled={clearingBlackout || !!blackoutClearBlock}
                  title={errorMessage(blackoutClearBlock, t)}
                  onClick={() => setModal("clearBlackout")}
                >
                  {t("shell.blackoutClearBtn")}
                </button>
              )}
              {!liveMode && !state.error && canCreatePlan && (
                <button onClick={() => setModal({ createPlanFor: deskShow })}>{t("shell.createPlan")}</button>
              )}
              {!state.error && planDecision && !bridge.blockReason("show_identify") && (
                <button onClick={() => action({ a: "show_identify" })}>{t("common.checkAgain")}</button>
              )}
              {!liveMode && (state.status?.mock === true || liveLuma || state.error) && (
                <button
                  onClick={() =>
                    openSettings((planDecision || planIssue) && !state.error ? "preparation" : "diagnostics")
                  }
                >
                  {t((planDecision || planIssue) && !state.error ? "common.preparation" : "common.diagnostics")}
                </button>
              )}
              {state.error && (
                <button aria-label={t("common.dismiss")} onClick={() => bridge.publish({ error: null })}>
                  <Icon name="close" size={14} />
                </button>
              )}
            </div>
          )}

          {blackoutArmed && (
            <div className="arm-banner" role="status">
              {armed ? t("shell.blackoutArmed") : t("shell.blackoutClickArmed")}
            </div>
          )}
          </div>

          {page === "hall" && (
            <>
              {/* Custom User Groups Strip directly above Stage */}
              <div
                className="hall-groups-strip no-scrollbar"
                role="region"
                aria-label={t("hall.groups")}
                inert={!!draft}
              >
                <button
                  type="button"
                  data-hall-group="all"
                  className={`group-chip ${allSelected ? "active" : ""}`}
                  aria-pressed={allSelected}
                  disabled={!availableFixtureIds.length || state.selecting}
                  onClick={() => {
                    if (allSelected) {
                      clearSelection();
                    } else {
                      selectedGroup.current = null;
                      setGroupLabel(null);
                      bridge.select(availableFixtureIds).catch((e) => bridge.report(e));
                    }
                  }}
                >
                  {t("hall.allCount", { count: availableFixtureIds.length })}
                </button>

                {hallGroups.map((group) => {
                  const gIds = availableGroupIds(group, fixtures);
                  const active = gIds.length > 0 && sameIds(gIds, state.selected);
                  const total = group.fixtures?.length || 0;
                  return (
                    <button
                      key={group.id}
                      type="button"
                      data-hall-group={group.id}
                      className={`group-chip ${active ? "active" : ""}`}
                      aria-pressed={active}
                      disabled={!gIds.length || state.selecting}
                      title={`${group.label || group.name || group.id} · ${t(isLocal(group) ? "fixtures.localGroup" : "fixtures.consoleGroup")} · ${t("shell.fixtureCount", { count: total })}`}
                      onClick={() => {
                        if (active) {
                          clearSelection();
                        } else {
                          selectGroup(group);
                        }
                      }}
                    >
                      {group.icon ? (
                        <span className="group-chip-icon" style={{ color: active ? "currentColor" : groupColor(group) }}>
                          <Icon name={groupIcon(group)} size={13} />
                        </span>
                      ) : (
                        <span
                          className="group-chip-dot"
                          style={{ background: active ? "currentColor" : groupColor(group) }}
                        />
                      )}
                      <span>{group.label || group.name || group.id}</span>
                    </button>
                  );
                })}

                {!liveMode && <button
                  type="button"
                  className="group-chip group-chip-add"
                  disabled={!bridge.ready("group_save") || state.selecting}
                  onClick={openCreateGroupFromSelection}
                >
                  {t("hall.newGroupChip")}
                </button>}
              </div>

              <Stage
                key={show}
                liveMode={liveMode}
                {...{
                  state,
                  top,
                  setTop,
                  ids,
                  setIds,
                  beams,
                  setBeams,
                  showMarkers,
                  setShowMarkers,
                  showTrusses,
                  setShowTrusses,
                  compactIcons,
                  setCompactIcons,
                  visuals,
                }}
                selection={draftIds ?? state.selected}
                onSelect={toggleHallFixture}
                onSelectMany={selectManyHall}
                onOpenFixtures={liveMode ? undefined : () => setPage("fixtures")}
                onOpenConnection={liveMode ? undefined : () => openSettings("system")}
                onOpenGuide={() => openGuide()}
                selectionReady={ready}
                clearReady={bridge.ready("clear")}
                draftIds={draftIds}
                onStartDraft={() => {
                  setFollowActive(false);
                  setMarqueeActive(false);
                  setHallDraft({ context: bridge.context, ids: bridge.state.selected });
                }}
                onCancelDraft={() => setHallDraft(null)}
                onApplyDraft={async () => {
                  if (!draft || bridge.state.selecting || bridge.context !== draft.context) return false;
                  if (!(await applySelection(draftIds, null, { confirm: true }))) return false;
                  setHallDraft(null);
                  return true;
                }}
                onAimMarker={aimMarker}
                onSelectMarkerHeads={(headIds) => {
                  selectedGroup.current = null;
                  setGroupLabel("");
                  bridge.select(headIds).catch((e) => bridge.report(e));
                }}
                onCalibrateMarker={liveMode ? undefined : (mid) => { calibratingHead.current = null; setCalibratingMarkerId(mid); }}
                marqueeActive={marqueeActive}
                setMarqueeActive={(next) => {
                  setMarqueeActive((prev) => {
                    const active = typeof next === "function" ? next(prev) : next;
                    if (active) {
                      setFollowActive(false);
                      setFollowTarget(null);
                      followQueued.current = null;
                    }
                    return active;
                  });
                }}
                followActive={followActive}
                setFollowActive={(next) => {
                  setFollowActive((prev) => {
                    const active = typeof next === "function" ? next(prev) : next;
                    if (active) {
                      setMarqueeActive(false);
                    } else {
                      setFollowTarget(null);
                      followQueued.current = null;
                    }
                    return active;
                  });
                }}
                followTarget={followTarget}
                followHeadIds={followInfo.ids}
                onFollowMove={handleFollowMove}
                onSetupFollow={liveMode ? undefined : () => setupFollow(state.selected[0])}
                followReadyCount={followInfo.allReadyIds.length}
                followPanWrapIds={followInfo.panWrapIds}
                followDisabled={Boolean(followBlock)}
                followDisabledTitle={errorMessage(followBlock, t) || ""}
                showMultiSelect={uiPrefs.hallShowMultiSelect}
                showFollowButton={uiPrefs.hallShowFollow}
                showStatusBadges={uiPrefs.hallShowStatusBadges}
                chaserOverlay={chaserStudioOpen ? chaserOverlay : null}
              />
              {chaserStudioOpen && (
                <ChaserStudio
                  key={`${show}:${editingEffectScene?.id || "new"}`}
                  state={state}
                  editScene={editingEffectScene}
                  onClose={() => {
                    setChaserStudioOpen(false);
                    setEditingEffectScene(null);
                    setChaserOverlay(null);
                  }}
                  onOverlayChange={setChaserOverlay}
                />
              )}
            </>
          )}

          {page === "fixtures" && (
            <FixturesWorkspace
              key={show}
              {...{ state, visuals }}
              artnetMode={isArtNetDriver(state.status) && state.status?.artnet?.fixture_crud !== false}
              onSelect={select}
              onSelectGroup={selectGroup}
              onEditor={setGroupEditor}
              onSelectAll={(nextIds) => {
                selectedGroup.current = null;
                setGroupLabel("");
                bridge.select(nextIds).catch((e) => bridge.report(e));
              }}
              onDeleted={() => {}}
            />
          )}

          {page === "scenes" && (
            <Scenes
              key={show}
              state={state}
              slots={slotIds}
              onNavigate={setPage}
              onRecord={() => setModal("recordScene")}
              onCreateChaser={() => {
                setEditingEffectScene(null);
                setPage("hall");
                setChaserStudioOpen(true);
              }}
              onEditEffect={(scene) => {
                setEditingEffectScene(scene);
                setPage("hall");
                setChaserStudioOpen(true);
              }}
              onClassicEditor={state.status?.mock === true ? () => setModal("sceneEditor") : undefined}
              onShortcuts={() => setModal("shortcuts")}
              viewMode={scenesViewMode}
              onViewModeChange={setScenesViewMode}
              liveMode={liveMode}
              deskPageId={deskPageId}
              onDeskPageChange={setDeskPageId}
              onBlackout={deskBlackout}
              onBlackoutClear={deskBlackout}
              tileCols={uiPrefs.scenesTileCols}
              showActiveBar={uiPrefs.scenesShowActiveBar}
              showFadeBadge={uiPrefs.scenesShowFadeBadge}
              groupByKind={uiPrefs.scenesGroupByKind}
            />
          )}

          {page === "layout" && editorReady && (
            <LayoutWorkspace
              key={show}
              {...{ state, visuals }}
              onVisualSaved={(id) => {
                if (visuals[id]) {
                  setVisualSettings((old) => ({ ...old, [show]: { ...old[show], [id]: undefined } }));
                }
              }}
            />
          )}

          {page === "settings" && (
            <ArtNetGuideContext.Provider value={artNetMode ? () => openGuide(2) : null}>
              <Settings
                {...{
                  state,
                  tools,
                  setTools,
                  top,
                  setTop,
                  beams,
                  setBeams,
                  ids,
                  setIds,
                }}
                section={settingsTab}
                onSectionChange={setSettingsTab}
                uiPrefs={uiPrefs}
                onUpdateUiPrefs={updateUiPrefs}
                onResetUiPrefs={resetUiPrefs}
                onShortcuts={() => setModal("shortcuts")}
                onOpenWizard={() => openGuide()}
              />
            </ArtNetGuideContext.Provider>
          )}
        </main>

        {inspectorWorkspace && (
          <InspectorDock
            size={inspectorSize}
            page={page}
            selected={inspected}
            show={show}
            groupLabel={inspectorGroup}
            primaryColor={primaryColor}
            selectionEditing={!!draft}
            showScenesTab={uiPrefs.inspectorScenesTab}
            scenesPanel={
              <HallScenesPanel
                state={state}
                slots={slotIds}
                compact={false}
                inert={!!draft}
                showFadeBadge={uiPrefs.scenesShowFadeBadge}
                onRecord={liveMode ? undefined : () => setModal("recordScene")}
                onCreateChaser={liveMode ? undefined : () => {
                  setPage("hall");
                  setChaserStudioOpen(true);
                }}
                onShortcuts={() => setModal("shortcuts")}
                onAllScenes={() => setPage("scenes")}
              />
            }
            compactScenesPanel={
              <HallScenesPanel
                state={state}
                slots={slotIds}
                compact
                inert={!!draft}
                showFadeBadge={uiPrefs.scenesShowFadeBadge}
                onAllScenes={() => setPage("scenes")}
              />
            }
            renderCapsule={({ onExpand, inert }) => (
              <TactileCapsule
                key={`cap:${show}:${state.selected.join(",")}`}
                state={state}
                selected={inspected}
                groupLabel={inspectorGroup}
                isMatchedGroup={!!matchedGroup}
                tools={tools}
                fade={fade}
                selectionEditing={!!draft}
                onClear={clearSelection}
                onCreateGroup={liveMode ? undefined : openCreateGroupFromSelection}
                onExpand={onExpand}
                inert={inert}
              />
            )}
            renderInspector={({ hideHeader }) => (
              <Inspector
                key={`${show}:${state.selected.join(",")}`}
                {...{ state, step, setStep, tools, visuals, fade, setFade }}
                selected={inspected}
                onSetupFollow={liveMode ? undefined : setupFollow}
                followBlockedTitle={errorMessage(followBlock, t)}
                onStartFollow={() => {
                  if (draft || followBlock) return;
                  setPage("hall");
                  setMarqueeActive(false);
                  setFollowActive(true);
                }}
                groupLabel={inspectorGroup}
                isMatchedGroup={!!matchedGroup}
                selectionEditing={!!draft}
                onClear={clearSelection}
                onCreateGroup={liveMode ? undefined : openCreateGroupFromSelection}
                hideHeader={hideHeader}
                showColorPalette={uiPrefs.inspectorColorPalette}
                showExactColor={uiPrefs.inspectorExactColor}
                showFixtureLock={uiPrefs.inspectorFixtureLock}
                showFollowButton={uiPrefs.hallShowFollow}
              />
            )}
          />
        )}
      </div>

      {/* Bottom Bar on Tablet / Narrow (< 960px, hidden on >= 960px) */}
      {!liveMode && inspectorSize.viewport < 960 && <nav className="bottom-nav" aria-label={t("nav.main")} inert={!!draft}>
        {NAV.map((id) => {
          const label = t(`nav.${id}`);
          const count = id === "scenes" ? activeCueCount : 0;
          return (
            <button
              key={id}
              type="button"
              aria-label={count ? `${label} (${count})` : label}
              aria-current={page === id ? "page" : undefined}
              className={page === id ? "active" : ""}
              onClick={() => setPage(id)}
            >
              <span className="nav-tab-icon">
                <Icon name={id} size={20} />
                {count > 0 && <Badge className="nav-count-badge" variant="teal" label={String(count)} />}
              </span>
              <span>{label}</span>
            </button>
          );
        })}
      </nav>}

      <ActiveOutputDrawer isOpen={activeDrawerOpen} onOpenChange={setActiveDrawerOpen}
        state={state} summary={output} bridge={bridge} isArtNet={artNetMode} onNavigate={setPage}
        onSelectFixture={(id) => applySelection([id], null, { confirm: true })}
        onClearManual={runProgrammerClear} clearManualDisabled={programmerClearDisabled} />

      {calibratingMarkerId && page === "hall" && (
        <FocusCalibrator
          state={state}
          markerId={calibratingMarkerId}
          initialFixtureId={calibratingHead.current}
          onClose={() => setCalibratingMarkerId(null)}
        />
      )}

      {modal?.createPlanFor && (
        <Modal title={t("shell.confirmCreatePlan", { deskShow: modal.createPlanFor })} onClose={() => setModal(null)}>
          <Action onClick={() => setModal(null)}>{t("common.cancel")}</Action>
          <Action
            variant="primary"
            disabled={!canCreatePlan || deskShow !== modal.createPlanFor}
            onClick={() => {
              setModal(null);
              action({ a: "show_open_plan", name: modal.createPlanFor, create_only: true });
            }}
          >
            {t("common.confirm")}
          </Action>
        </Modal>
      )}

      {modal === "shortcuts" && (
        <Modal title={t("common.shortcuts")} onClose={() => setModal(null)}>
          <div className="shortcut-list">
            {[
              [t("shortcuts.shiftClick"), t("shortcuts.extendSelection")],
              ["Esc", t("common.clearSelection")],
              ["↑ ↓ ← →", t("shortcuts.nudge")],
              ["B, B", t("shortcuts.blackout")],
              [t("shortcuts.duringBlackout"), t("shortcuts.restore")],
              ["T", t("shortcuts.tapTempo")],
              ["Shift + 1–9", t("shortcuts.flashSlot")],
            ].map(([key, text]) => (
              <div key={key}>
                <kbd>{key}</kbd>
                <span>{text}</span>
              </div>
            ))}
          </div>
          <h3>{t("scenes.quick")}</h3>
          <p className="muted">{t("shortcuts.slotHelp")}</p>
          <div className="shortcut-slots">
            {Array.from({ length: 9 }, (_, i) => (
              <label key={i}>
                <kbd>{i + 1}</kbd>
                <select
                  aria-label={t("shortcuts.sceneSlot", { slot: i + 1 })}
                  value={slots[i]?.id || ""}
                  onChange={(e) => {
                    const scene = scenes.find((row) => row.id === e.target.value && row.identity);
                    setShortcutSettings((previous) => {
                      const next = [...(Array.isArray(previous?.[show]) ? previous[show] : [])];
                      next[i] = scene ? { id: scene.id, identity: scene.identity, exec: scene.exec } : null;
                      return { ...previous, [show]: next };
                    });
                  }}
                >
                  <option value="">{t(invalidSlots[i] ? "shortcuts.invalidSlot" : "shortcuts.unassigned")}</option>
                  {scenes
                    .filter((s) => s.identity)
                    .map((s) => (
                      <option key={s.id} value={s.id}>
                        {s.label}
                      </option>
                    ))}
                </select>
              </label>
            ))}
          </div>
          <p className="muted">{t("shortcuts.disabledHelp")}</p>
        </Modal>
      )}

      {modal === "clearBlackout" && <AlertDialog
        isOpen={modal === "clearBlackout"}
        onOpenChange={(open) => {
          if (!open && !clearingBlackout) setModal((m) => (m === "clearBlackout" ? null : m));
        }}
        title={t("shell.blackoutClearTitle")}
        description={t("shell.blackoutClearDesc")}
        cancelLabel={t("common.cancel")}
        actionLabel={t("shell.blackoutClearConfirm")}
        actionVariant="primary"
        isActionLoading={clearingBlackout}
        onAction={clearUnknownBlackout}
      />}

      {modal === "releaseHighlight" && (
        <Modal title={t("shell.highlightReleaseTitle")} onClose={() => setModal(null)}>
          <p className="muted">{t("shell.highlightReleaseWarn", { count: hl.zone?.length || 0 })}</p>
          {hl.reason && (
            <p className="record-scene-alert" role="status">
              {hl.reason}
            </p>
          )}
          <div className="record-scene-actions">
            <Action type="button" onClick={() => setModal(null)}>
              {t("common.cancel")}
            </Action>
            <Action
              type="button"
              variant="primary"
              disabled={releasingHighlight || !!highlightOffBlock || hlState !== "stuck" || !hl.release_token}
              onClick={() => turnOffHighlight(hl.release_token)}
            >
              {releasingHighlight ? t("common.saving") : t("shell.highlightReleaseConfirm")}
            </Action>
          </div>
        </Modal>
      )}

      {modal === "recordScene" && (
        <RecordSceneModal key={show} state={state} onClose={() => setModal(null)} />
      )}

      {groupEditor && editorReady && (
        <GroupEditor key={show} {...{ state, visuals }} initial={groupEditor} onClose={() => setGroupEditor(null)} />
      )}

      {state.status?.mock === true && modal === "sceneEditor" && (
        <Modal title={t("scenes.classicEditor")} onClose={() => setModal(null)}>
          <ErrorDetails error={state.error || selectionBlock} />
          <p className="muted">
            {t("settings.legacy")} · {t("settings.legacyScope")}
          </p>
          <LegacyFrame page="index.html" title={t("settings.legacy")} className="modal-frame" />
        </Modal>
      )}

      {!liveMode && artNetMode && (
        <ArtNetWizard isOpen={wizardOpen} state={state} initialStep={guideStep}
          onClose={closeWizard} onNavigate={navigateFromGuide} />
      )}
      {!liveMode && wizardOpen && state.status && !artNetMode && (
        <OnboardingWizard
          state={state}
          onClose={closeWizard}
          onOpenHall={() => {
            setWizardOpen(false);
            setWizardDismissed(true);
            setPage("hall");
          }}
          onOpenLayout={() => {
            setWizardOpen(false);
            setWizardDismissed(true);
            setPage("layout");
          }}
        />
      )}
    </div>
  );
}
