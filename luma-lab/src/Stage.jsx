import StageTools from "./hall/StageTools.jsx";
import { fitHallViewBox, hallViewportBounds } from "./hall/viewport.mjs";
import { visibleHallBeamTarget } from "./beam3d.mjs";
import { strobeFlashFactor, strobePercentToHz } from "./strobe.mjs";
import { useLanguage } from "./Language.jsx";
import React, { useEffect, useId, useLayoutEffect, useMemo, useRef, useState } from "react";
import { Badge } from "@astryxdesign/core/Badge";
import { Button } from "@astryxdesign/core/Button";
import { ButtonGroup } from "@astryxdesign/core/ButtonGroup";
import { CheckboxInput } from "@astryxdesign/core/CheckboxInput";
import { Popover } from "@astryxdesign/core/Popover";
import { Switch } from "@astryxdesign/core/Switch";
import ArtNetEmptyHall, { showArtNetEmptyHall } from "./ArtNetEmptyHall.jsx";
import { deskOnline } from "./client.mjs";
import { DesignGlyph } from "./DesignGlyphs.jsx";
import { availableGroupIds, isLocal } from "./FixturesWorkspace.jsx";
import { Icon } from "./Icons.jsx";
import LockedFixturesCornerButton, { fixtureLockSet, isFixtureLocked } from "./LockedFixturesBanner.jsx";
import {
  DEFAULT_CAMERA_3D,
  TOP_CAMERA,
  project3D,
  unproject3D,
  cameraDirection3D,
  fixtureKind,
  fixtureAngle,
  stageGeometry,
  computeSnap,
  rgbToHex,
  visibleLitColor,
  displayValues,
  clamp,
  headBeamGeometry,
  calibratedHeadIds,
  DEFAULT_HALL,
  isOrbitModifier,
  orbitModifierLabel,
} from "./model.mjs";

const sizes = {
  head: [24, 24],
  par: [18, 18],
  bar: [34, 8],
  fresnel: [22, 22],
  profile: [24, 24],
  washer: [24, 20],
  generic: [20, 20],
};

const ZOOM_MIN = 0.5;
const ZOOM_MAX = 4;
const PIVOT_X = 470;
const PIVOT_Y = 280;

export default function Stage({
  state,
  top,
  setTop,
  ids,
  setIds,
  beams,
  setBeams,
  onSelect,
  onSelectMany,
  onOpenFixtures,
  onOpenConnection,
  onOpenGuide,
  editing: planEditing = false,
  liveMode = false,
  onPlace,
  onPlaceMany,
  onPreview,
  onPreviewMany,
  onClear,
  locked = false,
  visuals = {},
  groupOptions,
  groupsStrip,
  onSelectGroup,
  selectionReady,
  clearReady,
  draftIds,
  onStartDraft,
  onCancelDraft,
  onApplyDraft,
  selection = state.selected,
  showMarkers = true,
  setShowMarkers,
  showTrusses = true,
  setShowTrusses,
  compactIcons = false,
  setCompactIcons,
  snapEnabled = true,
  marqueeActive = false,
  setMarqueeActive,
  selectedMarkerId = null,
  onSelectMarker,
  onPlaceMarker,
  onPreviewMarker,
  onCalibrateMarker,
  onAimMarker,
  onSelectMarkerHeads,
  selectedTrussId = null,
  onSelectTruss,
  onPlaceTruss,
  onPreviewTruss,
  followActive = false,
  setFollowActive,
  followTarget = null,
  followHeadIds = [],
  onFollowMove,
  onSetupFollow,
  followReadyCount = 0,
  followPanWrapIds = [],
  followDisabled = false,
  followDisabledTitle = "",
  showMultiSelect = true,
  showFollowButton = true,
  showStatusBadges = true,
  chaserOverlay = null,
}) {
  const { t, language } = useLanguage();
  const editing = planEditing && !liveMode;
  const lockedFixtures = fixtureLockSet(state);
  const [showFollowHelp, setShowFollowHelp] = useState(false);
  const [zoom, setZoom] = useState(1);
  const [offset, setOffset] = useState([0, 0]);
  const [camera3D, setCamera3D] = useState(DEFAULT_CAMERA_3D);
  const [orbitActive, setOrbitActive] = useState(false);
  const [ghost, setGhost] = useState(null);
  const [groupGhost, setGroupGhost] = useState(null);
  const [markerGhost, setMarkerGhost] = useState(null);
  const [trussGhost, setTrussGhost] = useState(null);
  const [guides, setGuides] = useState([]);
  const [marqueeRect, setMarqueeRect] = useState(null);
  const [openMarkerId, setOpenMarkerId] = useState(null);
  const [detail, setDetail] = useState(null);
  const [groupsOpen, setGroupsOpen] = useState(false);
  const [viewOpen, setViewOpen] = useState(false);
  const [candidate, setCandidate] = useState(null);
  const [viewportSize, setViewportSize] = useState([0, 0]);
  const [strobeNowMs, setStrobeNowMs] = useState(0);

  const groupPopupId = useId();
  const groupToggle = useRef(null);
  const groupPopup = useRef(null);
  const multiToggle = useRef(null);
  const viewToggle = useRef(null);
  const draftControls = useRef(null);
  const detailsPanel = useRef(null);
  const wasPicking = useRef(false);

  const drag = useRef(null);
  const pointers = useRef(new Map());
  const pinch = useRef(null);
  const pinchEndedAt = useRef(-Infinity);
  const orbitEndedAt = useRef(-Infinity);
  const orbitKeyLabel = orbitModifierLabel();
  const zoomRef = useRef(zoom);
  const offsetRef = useRef(offset);
  const camera3DRef = useRef(camera3D);
  zoomRef.current = zoom;
  offsetRef.current = offset;
  camera3DRef.current = camera3D;

  const svg = useRef(null);
  const viewport = useRef(null);
  const geometry = useRef(null);
  const detailOpener = useRef(null);
  const gestureCallbacks = useRef({ onPreview, onPreviewMany, onPreviewMarker, onPreviewTruss, onFollowMove });
  gestureCallbacks.current = { onPreview, onPreviewMany, onPreviewMarker, onPreviewTruss, onFollowMove };

  const hall = state.config?.hall ?? DEFAULT_HALL;
  const fixtures = state.config?.fixtures || [];
  const focusMarkers = state.config?.focus_markers || [];
  const trusses = state.config?.trusses || [];
  const positioned = fixtures.filter((f) => Number.isFinite(f.x) && Number.isFinite(f.y));
  const blackoutActive = state.status?.blackout?.phase === "active";
  const openMarker = !editing && showMarkers ? focusMarkers.find((m) => m.id === openMarkerId) || null : null;

  const is3D = !top;
  const camera = top ? TOP_CAMERA : camera3D;
  const cameraRef = useRef(camera);
  cameraRef.current = camera;

  useEffect(() => {
    if (top && orbitActive) setOrbitActive(false);
  }, [top, orbitActive]);

  useEffect(() => {
    if ((marqueeActive || followActive) && orbitActive) setOrbitActive(false);
  }, [marqueeActive, followActive, orbitActive]);

  const z = zoom;
  const off = offset;
  const [showOutliers, setShowOutliers] = useState(false);
  const { bounds, outliers } = useMemo(
    () => hallViewportBounds(hall, fixtures, top, showOutliers),
    [hall, fixtures, top, showOutliers],
  );
  const [viewportWidth, viewportHeight] = viewportSize;
  const box = fitHallViewBox(drag.current?.bounds ?? bounds, viewportWidth, viewportHeight);
  const boxRef = useRef(box);
  boxRef.current = box;
  const editorScale = viewportWidth && viewportHeight
    ? Math.min(viewportWidth / box[2], viewportHeight / box[3]) * z
    : 1;
  const touchTarget = matchMedia("(any-pointer: coarse)").matches;
  const iconCounterScale = z > 1 ? 1 / Math.sqrt(z) : 1;
  const visualScale = Number((iconCounterScale * (compactIcons ? 0.72 : 1)).toFixed(4));

  const stageGeom = stageGeometry(hall);
  const ceilH = stageGeom.ceilingHeight;
  const stageH = stageGeom.stageHeight;
  const defaultTrussZ = Math.max(2, Number((ceilH - 0.5).toFixed(1)));
  const trussZOf = (tr) => (Number.isFinite(tr?.z) ? tr.z : defaultTrussZ);
  const fixtureZOf = (f) => (Number.isFinite(f?.z) ? f.z : 0);

  const p3 = (x, y, zVal = 0) => project3D(x, y, zVal, camera, hall);
  const p = (x, y, zVal = 0) => {
    const [sx, sy] = project3D(x, y, zVal, camera, hall);
    return [sx, sy];
  };
  const u3 = (sx, sy, zVal = 0) => unproject3D(sx, sy, zVal, cameraRef.current, hall);
  const camDir = cameraDirection3D(camera);
  const poly3D = (pts, zVal = 0) =>
    pts
      .map(([x, y], i) => {
        const [px, py] = p(x, y, zVal);
        return `${i === 0 ? "M" : "L"}${px.toFixed(2)},${py.toFixed(2)}`;
      })
      .join(" ") + " Z";
  const polygon = (x, y, w, h, zVal = 0) =>
    [p(x, y, zVal), p(x + w, y, zVal), p(x + w, y + h, zVal), p(x, y + h, zVal)].map((v) => v.join(",")).join(" ");
  const label = p(stageGeom.center[0], stageGeom.center[1], is3D ? stageH : 0);

  function effectiveFixture(f) {
    if (groupGhost?.[f.id]) return { ...f, ...groupGhost[f.id] };
    if (ghost?.id === f.id) return { ...f, ...ghost };
    if (trussGhost && f.truss_id === trussGhost.id) {
      const t = clamp(Number.isFinite(f.truss_t) ? f.truss_t : 0.5, 0, 1);
      return {
        ...f,
        x: Number(clamp(trussGhost.x1 + (trussGhost.x2 - trussGhost.x1) * t, 0, 1).toFixed(5)),
        y: Number(clamp(trussGhost.y1 + (trussGhost.y2 - trussGhost.y1) * t, 0, 1).toFixed(5)),
        ...(Number.isFinite(trussGhost.z) ? { z: trussGhost.z } : {}),
      };
    }
    return f;
  }

  useLayoutEffect(() => {
    const element = viewport.current;
    function measure() {
      const { width, height } = element.getBoundingClientRect();
      setViewportSize((previous) => (
        previous[0] === width && previous[1] === height ? previous : [width, height]
      ));
    }
    measure();
    const observer = new ResizeObserver(measure);
    observer.observe(element);
    return () => observer.disconnect();
  }, []);

  function clientToSvgPoint(clientX, clientY) {
    if (!svg.current) return { x: PIVOT_X, y: PIVOT_Y };
    const ctm = svg.current.getScreenCTM();
    if (!ctm) return { x: PIVOT_X, y: PIVOT_Y };
    const pt = svg.current.createSVGPoint();
    pt.x = clientX;
    pt.y = clientY;
    return pt.matrixTransform(ctm.inverse());
  }

  function point(e) {
    return clientToSvgPoint(e.clientX, e.clientY);
  }

  function localPoint(e) {
    const pt = svg.current.createSVGPoint();
    pt.x = e.clientX;
    pt.y = e.clientY;
    return pt.matrixTransform(geometry.current.getScreenCTM().inverse());
  }

  function clampOffset(nextOff, nextZ) {
    const [maxX, maxY] = [boxRef.current[2] * 0.55 * nextZ, boxRef.current[3] * 0.55 * nextZ];
    return [clamp(nextOff[0], -maxX, maxX), clamp(nextOff[1], -maxY, maxY)];
  }

  function zoomAround(nextZoom, anchorX = PIVOT_X, anchorY = PIVOT_Y) {
    const prevZ = zoomRef.current;
    const prevOff = offsetRef.current;
    const clampedZ = clamp(nextZoom, ZOOM_MIN, ZOOM_MAX);
    const ratio = clampedZ / prevZ;
    const nextOff = clampOffset([
      anchorX - PIVOT_X - (anchorX - PIVOT_X - prevOff[0]) * ratio,
      anchorY - PIVOT_Y - (anchorY - PIVOT_Y - prevOff[1]) * ratio,
    ], clampedZ);
    zoomRef.current = clampedZ;
    offsetRef.current = nextOff;
    setZoom(clampedZ);
    setOffset(nextOff);
  }

  function resetView() {
    zoomRef.current = 1;
    offsetRef.current = [0, 0];
    camera3DRef.current = DEFAULT_CAMERA_3D;
    setZoom(1);
    setOffset([0, 0]);
    setCamera3D(DEFAULT_CAMERA_3D);
  }

  useEffect(() => {
    const el = svg.current;
    if (!el) return;
    function onWheel(e) {
      if (drag.current || pinch.current) return;
      e.preventDefault();
      const speed = e.ctrlKey || e.metaKey ? 0.009 : 0.0016;
      const factor = Math.exp(-e.deltaY * speed);
      const anchor = clientToSvgPoint(e.clientX, e.clientY);
      zoomAround(zoomRef.current * factor, anchor.x, anchor.y);
    }
    el.addEventListener("wheel", onWheel, { passive: false });
    return () => el.removeEventListener("wheel", onWheel);
  }, []);

  function values(f) {
    const base =
      state.status?.mock === true &&
      state.simulation?.[f.id] &&
      deskOnline(state.status) &&
      state.status.readiness?.show?.state === "matched"
        ? {
            ...state.simulation[f.id],
            source: "simulation",
          }
        : displayValues(state, f.id);
    base.dim ??= state.live?.[f.id]?.dim ?? state.shown?.[f.id]?.dim;
    const preview = !editing ? chaserOverlay?.previewFrame?.[f.id] : null;
    if (preview) {
      return {
        ...base,
        ...(typeof preview.dim === "number" ? { dim: preview.dim } : {}),
        ...(Array.isArray(preview.rgb) ? { rgb: preview.rgb } : {}),
        source: "preview",
      };
    }
    return base;
  }

  const strobeFactors = new Map();
  if (!blackoutActive) {
    for (const f of positioned) {
      const live = state.live?.[f.id];
      const shown = state.shown?.[f.id];
      if (f.missing || (live?.muted ?? shown?.muted)) continue;
      const v = values(f);
      if (!(v.dim > 0)) continue;
      const hz = strobePercentToHz(live?.strobe ?? shown?.strobe ?? v.strobe);
      if (hz > 0) strobeFactors.set(f.id, strobeFlashFactor(hz, strobeNowMs));
    }
  }
  const hasActiveStrobe = strobeFactors.size > 0;
  useEffect(() => {
    if (!hasActiveStrobe) return;
    let frame;
    const tick = (nowMs) => {
      setStrobeNowMs(nowMs);
      frame = requestAnimationFrame(tick);
    };
    frame = requestAnimationFrame(tick);
    return () => cancelAnimationFrame(frame);
  }, [hasActiveStrobe]);

  function cancelGesture() {
    const d = drag.current;
    drag.current = null;
    pinch.current = null;
    pointers.current.clear();
    setGhost(null);
    setGroupGhost(null);
    setMarkerGhost(null);
    setTrussGhost(null);
    setGuides([]);
    setMarqueeRect(null);
    gestureCallbacks.current.onPreview?.(null);
    gestureCallbacks.current.onPreviewMany?.(null);
    gestureCallbacks.current.onPreviewMarker?.(null);
    gestureCallbacks.current.onPreviewTruss?.(null);
    if (d?.kind === "pan") setOffset(d.offset);
    if (d && svg.current?.hasPointerCapture(d.pointerId)) {
      svg.current.releasePointerCapture(d.pointerId);
    }
  }

  useEffect(() => {
    const escape = (e) => {
      if (e.key !== "Escape") return;
      if (drag.current) {
        e.preventDefault();
        cancelGesture();
      } else if (followActive) {
        e.preventDefault();
        setFollowActive?.(false);
      } else if (marqueeActive) {
        e.preventDefault();
        setMarqueeActive?.(false);
      } else if (openMarkerId) {
        setOpenMarkerId(null);
      }
    };
    document.addEventListener("keydown", escape);
    return () => {
      document.removeEventListener("keydown", escape);
      gestureCallbacks.current.onPreview?.(null);
      gestureCallbacks.current.onPreviewMany?.(null);
      gestureCallbacks.current.onPreviewMarker?.(null);
      gestureCallbacks.current.onPreviewTruss?.(null);
    };
  }, [followActive, marqueeActive, openMarkerId, setFollowActive, setMarqueeActive]);

  useEffect(() => {
    if (followActive || editing || !showMarkers) {
      setOpenMarkerId(null);
    }
  }, [followActive, editing, showMarkers]);

  function snapTolerances() {
    const p00 = p(0, 0);
    const p10 = p(1, 0);
    const p01 = p(0, 1);
    const roomW = Math.max(80, Math.hypot(p10[0] - p00[0], p10[1] - p00[1]));
    const roomH = Math.max(80, Math.hypot(p01[0] - p00[0], p01[1] - p00[1]));
    const svgPx = 9 / Math.max(0.25, editorScale);
    return {
      tolX: clamp(svgPx / roomW, 0.004, 0.045),
      tolY: clamp(svgPx / roomH, 0.004, 0.045),
    };
  }

  function begin(e, kind, f) {
    if (pinch.current || drag.current || !e.isPrimary) return;
    if (e.pointerType !== "touch" && (e.button !== 0 || isOrbitModifier(e))) return;
    if (!top && orbitActive && kind !== "pan") return;
    if (kind !== "pan" && kind !== "marquee" && (!editing || locked)) return;
    if ((kind === "pan" || kind === "marquee") && editing && locked) return;
    e.preventDefault();
    e.stopPropagation();
    const q = localPoint(e);
    if (kind === "marquee") {
      drag.current = {
        kind,
        pointerId: e.pointerId,
        start: point(e),
        local: q,
        client: [e.clientX, e.clientY],
        offset: offsetRef.current,
      };
      setMarqueeRect({ x1: q.x, y1: q.y, x2: q.x, y2: q.y });
      svg.current?.setPointerCapture(e.pointerId);
      return;
    }
    if (kind === "move-marker") {
      const mSvg = p(f.x, f.y, 0);
      drag.current = {
        kind,
        marker: f,
        grabOffset: [q.x - mSvg[0], q.y - mSvg[1]],
        pointerId: e.pointerId,
        start: point(e),
        local: q,
        client: [e.clientX, e.clientY],
        offset: offsetRef.current,
      };
      svg.current?.setPointerCapture(e.pointerId);
      return;
    }
    if (kind === "move-truss" || kind === "move-truss-a" || kind === "move-truss-b") {
      const tz = trussZOf(f);
      const pA = p(f.x1, f.y1, tz);
      const pB = p(f.x2, f.y2, tz);
      const grabWorld = u3(q.x, q.y, tz);
      drag.current = {
        kind,
        truss: f,
        bounds,
        tz,
        grabWorld,
        grabOffsetA: [q.x - pA[0], q.y - pA[1]],
        grabOffsetB: [q.x - pB[0], q.y - pB[1]],
        pointerId: e.pointerId,
        start: point(e),
        local: q,
        client: [e.clientX, e.clientY],
        offset: offsetRef.current,
      };
      svg.current?.setPointerCapture(e.pointerId);
      return;
    }
    const fz = f ? fixtureZOf(f) : 0;
    const center = f && p(f.x, f.y, fz);
    const movingGroup =
      kind === "move" && f && selection.includes(f.id) && selection.length >= 2
        ? positioned.filter((item) => selection.includes(item.id))
        : null;
    drag.current = {
      kind,
      f,
      fz,
      // The editor previews placement through state.config; keep its fit stable until drop.
      bounds,
      grabOffset: center ? [q.x - center[0], q.y - center[1]] : [0, 0],
      movingGroup,
      pointerId: e.pointerId,
      start: point(e),
      local: q,
      client: [e.clientX, e.clientY],
      offset: offsetRef.current,
      angle: f && fixtureAngle(f, visuals[f.id] || fixtureKind(f), hall),
      bearing: center && Math.atan2(q.y - center[1], q.x - center[0]),
    };
    svg.current?.setPointerCapture(e.pointerId);
  }

  function startPinchFromPointers() {
    const pts = [...pointers.current.values()];
    if (pts.length < 2) return;
    // Cancel any active single-finger drag cleanly before starting pinch.
    const d = drag.current;
    if (d) {
      drag.current = null;
      setGhost(null);
      setGroupGhost(null);
      setTrussGhost(null);
      setGuides([]);
      setMarqueeRect(null);
      gestureCallbacks.current.onPreview?.(null);
      gestureCallbacks.current.onPreviewMany?.(null);
      gestureCallbacks.current.onPreviewTruss?.(null);
    }
    const dist = Math.hypot(pts[1].x - pts[0].x, pts[1].y - pts[0].y);
    const mid = clientToSvgPoint((pts[0].x + pts[1].x) / 2, (pts[0].y + pts[1].y) / 2);
    pinch.current = {
      dist: Math.max(10, dist),
      mid,
      zoom: zoomRef.current,
      offset: offsetRef.current,
    };
  }

  function handleSvgPointerDown(e) {
    if (e.pointerType === "touch") {
      pointers.current.set(e.pointerId, { x: e.clientX, y: e.clientY });
      if (pointers.current.size === 2) {
        e.preventDefault();
        startPinchFromPointers();
        return;
      }
      if (pointers.current.size > 2) return;
    }
    const isModOrbit = e.pointerType !== "touch" && e.button === 0 && isOrbitModifier(e);
    const isOrbitTool = !top && orbitActive && e.isPrimary && (e.pointerType === "touch" || e.button === 0);
    if ((isModOrbit || isOrbitTool) && !pinch.current && !drag.current) {
      e.preventDefault();
      e.stopPropagation();
      const startCam = top ? { yaw: 0, pitch: 88 } : { ...camera3DRef.current };
      if (top) {
        camera3DRef.current = startCam;
        setCamera3D(startCam);
        setTop?.(false);
      }
      drag.current = {
        kind: "orbit",
        pointerId: e.pointerId,
        client: [e.clientX, e.clientY],
        startCam,
      };
      svg.current?.setPointerCapture(e.pointerId);
      return;
    }
    if (!editing && followActive && e.isPrimary && (e.pointerType === "touch" || e.button === 0)) {
      e.preventDefault();
      e.stopPropagation();
      drag.current = { kind: "follow", pointerId: e.pointerId, client: [e.clientX, e.clientY] };
      svg.current?.setPointerCapture(e.pointerId);
      const q = localPoint(e);
      const [fx, fy] = u3(q.x, q.y, 0);
      gestureCallbacks.current.onFollowMove?.(fx, fy);
      return;
    }
    if (e.target.closest("[data-fixture], [data-rotation], [data-focus-marker], [data-truss], [data-truss-handle]")) return;
    const canMarquee = editing ? !locked : !busy && selectable;
    if (!followActive && canMarquee && (marqueeActive || e.shiftKey)) {
      begin(e, "marquee");
      return;
    }
    begin(e, "pan");
  }

  function move(e) {
    if (pointers.current.has(e.pointerId)) {
      pointers.current.set(e.pointerId, { x: e.clientX, y: e.clientY });
      if (pinch.current && pointers.current.size >= 2) {
        const pts = [...pointers.current.values()];
        const dist = Math.max(10, Math.hypot(pts[1].x - pts[0].x, pts[1].y - pts[0].y));
        const mid = clientToSvgPoint((pts[0].x + pts[1].x) / 2, (pts[0].y + pts[1].y) / 2);
        const nextZ = clamp(pinch.current.zoom * (dist / pinch.current.dist), ZOOM_MIN, ZOOM_MAX);
        const gx = (pinch.current.mid.x - PIVOT_X - pinch.current.offset[0]) / pinch.current.zoom;
        const gy = (pinch.current.mid.y - PIVOT_Y - pinch.current.offset[1]) / pinch.current.zoom;
        const nextOff = clampOffset([
          mid.x - PIVOT_X - gx * nextZ,
          mid.y - PIVOT_Y - gy * nextZ,
        ], nextZ);
        zoomRef.current = nextZ;
        offsetRef.current = nextOff;
        setZoom(nextZ);
        setOffset(nextOff);
        return;
      }
    }
    const d = drag.current;
    if (!d || d.pointerId !== e.pointerId) return;
    if (d.kind === "orbit") {
      const dx = e.clientX - d.client[0];
      const dy = e.clientY - d.client[1];
      if (Math.hypot(dx, dy) < 2 && !d.moved) return;
      d.moved = true;
      const nextYaw = ((((d.startCam.yaw - dx * 0.45) % 360) + 540) % 360) - 180;
      const nextPitch = clamp(d.startCam.pitch + dy * 0.35, 8, 88);
      const nextCam = { yaw: Number(nextYaw.toFixed(1)), pitch: Number(nextPitch.toFixed(1)) };
      camera3DRef.current = nextCam;
      setCamera3D(nextCam);
      return;
    }
    if (d.kind === "follow") {
      const q = localPoint(e);
      const [fx, fy] = u3(q.x, q.y, 0);
      gestureCallbacks.current.onFollowMove?.(fx, fy);
      return;
    }
    if (Math.hypot(e.clientX - d.client[0], e.clientY - d.client[1]) < 5 && !d.moved) return;
    d.moved = true;
    if (d.kind === "pan") {
      const q = point(e);
      const nextOff = clampOffset([d.offset[0] + q.x - d.start.x, d.offset[1] + q.y - d.start.y], zoomRef.current);
      offsetRef.current = nextOff;
      setOffset(nextOff);
      return;
    }
    const q = localPoint(e);
    if (d.kind === "marquee") {
      const boxRect = { x1: d.local.x, y1: d.local.y, x2: q.x, y2: q.y };
      d.marqueeBox = boxRect;
      setMarqueeRect(boxRect);
      return;
    }
    if (d.kind === "move-marker") {
      const [x, y] = u3(q.x - d.grabOffset[0], q.y - d.grabOffset[1], 0);
      d.markerPos = { id: d.marker.id, x, y };
      setMarkerGhost(d.markerPos);
      onPreviewMarker?.(d.markerPos);
      return;
    }
    if (d.kind === "move-truss" || d.kind === "move-truss-a" || d.kind === "move-truss-b") {
      const tr = d.truss;
      const tz = d.tz ?? trussZOf(tr);
      let x1 = tr.x1, y1 = tr.y1, x2 = tr.x2, y2 = tr.y2;
      if (d.kind === "move-truss-a") {
        [x1, y1] = u3(q.x - d.grabOffsetA[0], q.y - d.grabOffsetA[1], tz);
      } else if (d.kind === "move-truss-b") {
        [x2, y2] = u3(q.x - d.grabOffsetB[0], q.y - d.grabOffsetB[1], tz);
      } else {
        const currWorld = u3(q.x, q.y, tz);
        let dxW = currWorld[0] - d.grabWorld[0];
        let dyW = currWorld[1] - d.grabWorld[1];
        const minDx = Math.max(-tr.x1, -tr.x2);
        const maxDx = Math.min(1 - tr.x1, 1 - tr.x2);
        const minDy = Math.max(-tr.y1, -tr.y2);
        const maxDy = Math.min(1 - tr.y1, 1 - tr.y2);
        dxW = clamp(dxW, minDx, maxDx);
        dyW = clamp(dyW, minDy, maxDy);
        x1 = tr.x1 + dxW;
        y1 = tr.y1 + dyW;
        x2 = tr.x2 + dxW;
        y2 = tr.y2 + dyW;
      }
      d.trussPos = {
        id: tr.id,
        label: tr.label,
        x1: Number(clamp(x1, 0, 1).toFixed(4)),
        y1: Number(clamp(y1, 0, 1).toFixed(4)),
        x2: Number(clamp(x2, 0, 1).toFixed(4)),
        y2: Number(clamp(y2, 0, 1).toFixed(4)),
        z: tr.z ?? null,
      };
      setTrussGhost(d.trussPos);
      onPreviewTruss?.(d.trussPos);
      return;
    }
    const fz = d.fz ?? fixtureZOf(d.f);
    const center = p(d.f.x, d.f.y, fz);
    if (d.kind === "rotate") {
      let angle = d.angle + ((Math.atan2(q.y - center[1], q.x - center[0]) - d.bearing) * 180) / Math.PI;
      angle = ((angle % 360) + 360) % 360;
      const rot = e.shiftKey ? (Math.round(angle * 10) / 10) % 360 : (Math.round(angle / 15) * 15) % 360;
      d.pos = { id: d.f.id, x: d.f.x, y: d.f.y, rot };
      setGhost(d.pos);
      onPreview?.(d.pos);
      return;
    }
    const [rawX, rawY] = u3(q.x - d.grabOffset[0], q.y - d.grabOffset[1], fz);
    let targetX = rawX;
    let targetY = rawY;
    let snappedTruss = null;
    if (snapEnabled && !e.altKey) {
      const { tolX, tolY } = snapTolerances();
      const movingIds = d.movingGroup ? d.movingGroup.map((item) => item.id) : [d.f.id];
      const snapped = computeSnap({
        x: rawX,
        y: rawY,
        movingIds,
        fixtures,
        trusses,
        hall,
        tolX,
        tolY,
      });
      targetX = snapped.x;
      targetY = snapped.y;
      snappedTruss = snapped.snappedTruss || null;
      setGuides(snapped.guides);
    } else {
      setGuides([]);
    }
    if (d.movingGroup && d.movingGroup.length >= 2) {
      let dx = targetX - d.f.x;
      let dy = targetY - d.f.y;
      const minDx = Math.max(...d.movingGroup.map((item) => -item.x));
      const maxDx = Math.min(...d.movingGroup.map((item) => 1 - item.x));
      const minDy = Math.max(...d.movingGroup.map((item) => -item.y));
      const maxDy = Math.min(...d.movingGroup.map((item) => 1 - item.y));
      dx = clamp(dx, minDx, maxDx);
      dy = clamp(dy, minDy, maxDy);
      const patches = d.movingGroup.map((item) => ({
        id: item.id,
        x: Number(clamp(item.x + dx, 0, 1).toFixed(5)),
        y: Number(clamp(item.y + dy, 0, 1).toFixed(5)),
        rot: item.rot ?? null,
        icon: item.icon ?? null,
        z: item.z ?? null,
        truss_id: null,
        truss_t: null,
      }));
      d.groupPatches = patches;
      const byId = Object.fromEntries(patches.map((pt) => [pt.id, pt]));
      setGroupGhost(byId);
      onPreviewMany?.(patches);
      return;
    }
    d.snappedTruss = snappedTruss;
    d.pos = {
      id: d.f.id,
      x: targetX,
      y: targetY,
      ...(snappedTruss
        ? {
            truss_id: snappedTruss.id,
            truss_t: snappedTruss.t,
            ...(snappedTruss.z != null ? { z: snappedTruss.z } : {}),
          }
        : d.f.truss_id
          ? { truss_id: null, truss_t: null }
          : {}),
    };
    setGhost(d.pos);
    onPreview?.(d.pos);
  }

  function finish(e) {
    if (pointers.current.has(e.pointerId)) {
      pointers.current.delete(e.pointerId);
      if (pinch.current && pointers.current.size < 2) {
        pinch.current = null;
        pinchEndedAt.current = performance.now();
        if (svg.current?.hasPointerCapture(e.pointerId)) {
          svg.current.releasePointerCapture(e.pointerId);
        }
        return;
      }
    }
    const d = drag.current;
    if (!d || d.pointerId !== e.pointerId) return;
    drag.current = null;
    setGuides([]);
    if (d.kind === "orbit" || d.kind === "follow") {
      if (d.kind === "orbit" && d.moved) orbitEndedAt.current = performance.now();
      if (svg.current?.hasPointerCapture(e.pointerId)) {
        svg.current.releasePointerCapture(e.pointerId);
      }
      return;
    }
    if (d.kind === "marquee") {
      setMarqueeRect(null);
      if (d.marqueeBox && d.moved) {
        const minX = Math.min(d.marqueeBox.x1, d.marqueeBox.x2);
        const maxX = Math.max(d.marqueeBox.x1, d.marqueeBox.x2);
        const minY = Math.min(d.marqueeBox.y1, d.marqueeBox.y2);
        const maxY = Math.max(d.marqueeBox.y1, d.marqueeBox.y2);
        const hitIds = positioned
          .filter((f) => {
            if (!editing && f.missing) return false;
            const [fx, fy] = p(f.x, f.y, fixtureZOf(f));
            return fx >= minX && fx <= maxX && fy >= minY && fy <= maxY;
          })
          .map((f) => f.id);
        setDetail(null);
        setOpenMarkerId(null);
        if (onSelectMany) {
          onSelectMany(hitIds);
        } else if (hitIds.length === 1) {
          onSelect?.(hitIds[0], false);
        }
        if (hitIds.length > 0 && marqueeActive) {
          setMarqueeActive?.(false);
        }
      } else if (!d.moved) {
        if (editing) onClear?.();
        setDetail(null);
        setOpenMarkerId(null);
      }
      if (svg.current?.hasPointerCapture(e.pointerId)) {
        svg.current.releasePointerCapture(e.pointerId);
      }
      return;
    }
    if (d.kind === "move-marker") {
      if (d.markerPos) {
        onPlaceMarker?.(d.markerPos);
      }
      onSelectMarker?.(d.marker);
      setMarkerGhost(null);
      onPreviewMarker?.(null);
      if (svg.current?.hasPointerCapture(e.pointerId)) {
        svg.current.releasePointerCapture(e.pointerId);
      }
      return;
    }
    if (d.kind === "move-truss" || d.kind === "move-truss-a" || d.kind === "move-truss-b") {
      if (d.trussPos) {
        onPlaceTruss?.(d.trussPos);
      }
      onSelectTruss?.(d.truss);
      setTrussGhost(null);
      onPreviewTruss?.(null);
      if (svg.current?.hasPointerCapture(e.pointerId)) {
        svg.current.releasePointerCapture(e.pointerId);
      }
      return;
    }
    if (d.groupPatches) {
      onPlaceMany?.(d.groupPatches);
    } else if (d.pos) {
      onPlace?.({
        id: d.f.id,
        x: d.f.x,
        y: d.f.y,
        rot: d.f.rot ?? null,
        icon: d.f.icon ?? null,
        z: d.f.z ?? null,
        truss_id: d.f.truss_id ?? null,
        truss_t: d.f.truss_t ?? null,
        ...d.pos,
      });
      if (!selection.includes(d.f.id)) onSelect(d.f.id, false);
    } else if (d.kind === "move") {
      choose(d.f, e);
    } else if (d.kind === "pan" && !d.moved) {
      if (editing) onClear?.();
      setDetail(null);
      setOpenMarkerId(null);
    }
    setGhost(null);
    setGroupGhost(null);
    onPreview?.(null);
    onPreviewMany?.(null);
    if (svg.current?.hasPointerCapture(e.pointerId)) {
      svg.current.releasePointerCapture(e.pointerId);
    }
  }

  function headDirection(f, v) {
    const spec = state.config?.attrs?.pan;
    if (v.pan == null || !spec) return null;
    const base = ((fixtureAngle(f, "head", hall) - 90) * Math.PI) / 180;
    return base + (((v.pan - (f.beam?.home ?? 50)) / 100) * (spec.max - spec.min) * Math.PI) / 180 * (f.beam?.invert ? -1 : 1);
  }

  function nearby(f, e) {
    const m = geometry.current?.getScreenCTM();
    const radius = editing && m ? 30 / Math.hypot(m.a, m.b) : 38;
    const q = editing && Number.isFinite(e?.clientX) && e.clientX !== 0 ? localPoint(e) : null;
    const fp = p(f.x, f.y, fixtureZOf(f));
    const anchor = q ? [q.x, q.y] : fp;
    return positioned.filter((g) => {
      const gp = p(g.x, g.y, fixtureZOf(g));
      return Math.hypot(gp[0] - anchor[0], gp[1] - anchor[1]) < radius;
    });
  }

  const pickingMany = draftIds !== undefined;
  const selectable = positioned.length > 0;
  const busy = state.selecting;
  const candidates = detail && fixtures.filter((f) => detail.includes(f.id) && (editing || !f.missing));

  useEffect(() => {
    if (groupsOpen) groupPopup.current?.focus();
  }, [groupsOpen]);

  useEffect(() => {
    if (!groupsOpen) return;
    function closeOutside(event) {
      if (!groupPopup.current?.contains(event.target) && !groupToggle.current?.contains(event.target)) {
        setGroupsOpen(false);
      }
    }
    document.addEventListener("pointerdown", closeOutside, true);
    document.addEventListener("focusin", closeOutside, true);
    return () => {
      document.removeEventListener("pointerdown", closeOutside, true);
      document.removeEventListener("focusin", closeOutside, true);
    };
  }, [groupsOpen]);

  useLayoutEffect(() => {
    if (pickingMany) {
      const first = svg.current?.querySelector('.stage-fixture[aria-disabled="false"]');
      (first || draftControls.current)?.focus();
    } else if (wasPicking.current) {
      setDetail(null);
      setCandidate(null);
      multiToggle.current?.focus();
    }
    wasPicking.current = pickingMany;
  }, [pickingMany]);

  useEffect(() => {
    if (detail && !editing) detailsPanel.current?.querySelector(".detail-fixtures button")?.focus();
  }, [detail, editing]);

  function closeDetail(restoreFocus = true) {
    setDetail(null);
    setCandidate(null);
    if (restoreFocus) detailOpener.current?.focus();
  }

  function choose(f, e) {
    if (performance.now() - pinchEndedAt.current < 260) return;
    if (performance.now() - orbitEndedAt.current < 260 || isOrbitModifier(e)) return;
    if (!editing) {
      if (chaserOverlay?.clickOrderMode && chaserOverlay?.onOrderClick) {
        if (f.missing) return;
        chaserOverlay.onOrderClick(f.id);
        return;
      }
      if (busy || f.missing || !selectable) return;
      // Keyboard activation names a single fixture. For pointer input, test the actual hit areas.
      const choices =
        e.detail > 0
          ? [...svg.current.querySelectorAll("[data-hall-hit]")]
              .flatMap((hit) => {
                const { left, top: hitTop, right, bottom } = hit.getBoundingClientRect();
                if (e.clientX < left || e.clientX > right || e.clientY < hitTop || e.clientY > bottom) return [];
                return [
                  {
                    id: Number(hit.closest("[data-fixture]")?.dataset.fixture),
                    distance: Math.hypot(e.clientX - (left + right) / 2, e.clientY - (hitTop + bottom) / 2),
                  },
                ];
              })
              .sort((a, b) => a.distance - b.distance)
          : [];
      const nearest = choices[0];
      const ambiguous = choices.filter((choice) => choice.distance - nearest.distance < 8);
      if (ambiguous.length > 1) {
        detailOpener.current = e.currentTarget;
        setCandidate(null);
        setDetail(ambiguous.map((choice) => choice.id));
        return;
      }
      closeDetail(false);
      onSelect(nearest?.id ?? f.id, e.shiftKey);
      return;
    }

    const close = nearby(f, e);
    if (Number.isFinite(e.clientX) && e.clientX !== 0 && close.length) {
      const q = localPoint(e);
      const distance = (g) => Math.hypot(p(g.x, g.y)[0] - q.x, p(g.x, g.y)[1] - q.y);
      f = close.reduce((best, g) => (distance(g) < distance(best) ? g : best), f);
    }
    onSelect(f.id, e.shiftKey);
    if (close.length > 1) {
      detailOpener.current = svg.current.querySelector(`[data-fixture="${f.id}"]`);
      setDetail(close.map((g) => g.id));
    } else closeDetail(false);
  }

  function glyph(f, context = "plan") {
    const kind = visuals[f.id] || fixtureKind(f);
    const [w, h] = sizes[kind];
    const v = values(f);
    const rawDim = typeof v.dim === "number" ? clamp(v.dim, 0, 100) : null;
    const isLit = editing ? !f.missing : !f.missing && !blackoutActive && rawDim !== null && rawDim > 0;
    const activeColor = visibleLitColor(v.rgb);
    const strokeColor = f.missing
      ? "var(--muted)"
      : editing
        ? v.rgb
          ? rgbToHex(v.rgb)
          : "var(--accent)"
        : isLit
          ? activeColor
          : "var(--muted)";
    return (
      <DesignGlyph
        kind={kind}
        context={context}
        variant="B"
        lit={context === "catalog" ? !f.missing : isLit}
        dim={editing || context === "catalog" ? 85 : rawDim ?? 0}
        width={context === "plan" ? w : kind === "bar" ? 48 : kind === "par" ? 28 : 36}
        height={context === "plan" ? h : kind === "bar" ? 11 : kind === "par" ? 28 : 36}
        style={{
          color: strokeColor,
          "--dl-solid": "var(--elev)",
          "--dl-surface": "var(--panel)",
        }}
      />
    );
  }

  const stageCenter = p(stageGeom.center[0], stageGeom.center[1], 0);
  const beamModels =
    beams && !blackoutActive
      ? positioned
          .map((f) => {
            const v = values(f);
            const kind = visuals[f.id] || fixtureKind(f);
            if (typeof v.dim !== "number" || v.dim <= 0 || f.missing) return null;
            const shownF = effectiveFixture(f);
            const fz = fixtureZOf(shownF);
            const [floorX, floorY] = p(shownF.x, shownF.y, 0);
            const [sx, sy] = is3D ? p(shownF.x, shownF.y, fz) : [floorX, floorY];
            const color = visibleLitColor(v.rgb);
            const level = clamp(v.dim / 100, 0, 1) * (strobeFactors.get(f.id) ?? 1);
            const staleFactor = v.source === "last" ? 0.34 : 1;

            if (kind === "bar") {
              const baseAngle = fixtureAngle(shownF, kind, hall);
              const washAngle =
                (Number.isFinite(shownF.rot)
                  ? baseAngle
                  : baseAngle === 90 && shownF.x < 0.5
                    ? -90
                    : baseAngle === 0 && shownF.y > 0.5
                      ? 180
                      : baseAngle) + (is3D ? camera.yaw : 0);
              return {
                id: f.id,
                mode: "bar",
                sx,
                sy,
                color,
                opacity: level * 0.8 * staleFactor,
                washAngle,
              };
            }

            if (kind === "head") {
              if (v.pan == null || v.tilt == null) return null;
              const direction = headDirection(shownF, v);
              if (direction == null) return null;
              const tiltSpec = state.config?.attrs?.tilt || { min: -135, max: 135 };
              const tiltSpan = (tiltSpec.max ?? 135) - (tiltSpec.min ?? -135);
              const tiltDeg =
                tiltSpan !== 0
                  ? (tiltSpec.min ?? -135) + (clamp(v.tilt, 0, 100) / 100) * tiltSpan
                  : ((clamp(v.tilt, 0, 100) - 50) / 50) * 135;
              const absDeg = Math.abs(tiltDeg);
              const hit = visibleHallBeamTarget({ origin: { x: shownF.x, y: shownF.y, z: fz }, directionRad: direction, tiltDeg, hall });
              if (!hit) return null;
              const [tx, ty] = p(hit.x, hit.y, hit.z);
              const floorSpotOpacity = 1;
              const zoomNorm = typeof v.zoom === "number" ? clamp(v.zoom, 0, 100) / 100 : 0.35;
              const dist = Math.hypot(tx - sx, ty - sy);
              const startHalf = 2.8 + zoomNorm * 5.2;
              const endHalf = clamp(9 + zoomNorm * 34 + dist * (0.05 + zoomNorm * 0.14), 9, 50);
              const blur = Number((1.6 + zoomNorm * 8.4).toFixed(2));
              const zoomDiffusion = 1 - zoomNorm * 0.24;
              const upwardFade = absDeg > 90 ? 1 - clamp((absDeg - 90) / 60, 0, 0.32) : 1;
              const geom = headBeamGeometry(sx, sy, tx, ty, { startHalf, endHalf });
              const spotRadius = Math.round(geom ? geom.r1 : 10 + zoomNorm * 22);
              return {
                id: f.id,
                mode: "head",
                sx,
                sy,
                tx,
                ty,
                spotRadius,
                floorSpotOpacity,
                blur,
                color,
                opacity: level * 0.84 * zoomDiffusion * upwardFade * staleFactor,
                geom,
              };
            }

            // Static fixtures: PAR, Fresnel, Washer, Profile, Generic
            const wDir = Number.isFinite(shownF.rot)
              ? ((shownF.rot - 90) * Math.PI) / 180
              : Math.atan2(
                  (stageGeom.center[1] - shownF.y) * (hall?.d || 24),
                  (stageGeom.center[0] - shownF.x) * (hall?.w || 18),
                );
            const dir = Number.isFinite(shownF.rot)
              ? ((shownF.rot - 90) * Math.PI) / 180
              : Math.atan2(stageCenter[1] - sy, stageCenter[0] - sx);
            const ux = Math.cos(dir);
            const uy = Math.sin(dir);
            if (kind === "profile") {
              let tx, ty;
              if (is3D) {
                [tx, ty] = p(
                  clamp(shownF.x + (Math.cos(wDir) * 3.5) / (hall?.w || 18), 0.01, 0.99),
                  clamp(shownF.y + (Math.sin(wDir) * 3.5) / (hall?.d || 24), 0.01, 0.99),
                  0,
                );
              } else {
                tx = sx + ux * 76;
                ty = sy + uy * 76;
              }
              const geom = headBeamGeometry(sx, sy, tx, ty, { startHalf: 4.5, endHalf: 19 });
              if (!geom) return null;
              return {
                id: f.id,
                mode: "profile",
                sx,
                sy,
                tx,
                ty,
                color,
                opacity: level * 0.68 * staleFactor,
                geom,
              };
            }

            const haloRadius = kind === "washer" ? 44 : kind === "fresnel" ? 40 : 35;
            const puffDist = kind === "washer" ? 50 : kind === "fresnel" ? 54 : 46;
            let tx, ty, cx, cy;
            if (is3D) {
              const throwM = kind === "washer" ? 2.4 : kind === "fresnel" ? 2.6 : 2.1;
              [tx, ty] = p(
                clamp(shownF.x + (Math.cos(wDir) * throwM) / (hall?.w || 18), 0.01, 0.99),
                clamp(shownF.y + (Math.sin(wDir) * throwM) / (hall?.d || 24), 0.01, 0.99),
                0,
              );
              cx = tx;
              cy = ty;
            } else {
              tx = sx + ux * puffDist;
              ty = sy + uy * puffDist;
              cx = sx + ux * 12;
              cy = sy + uy * 12;
            }
            const geom = headBeamGeometry(sx, sy, tx, ty, {
              startHalf: kind === "washer" ? 10 : 7,
              endHalf: kind === "washer" ? 28 : 23,
            });
            return {
              id: f.id,
              mode: "wash",
              sx,
              sy,
              cx,
              cy,
              haloRx: haloRadius,
              haloRy: top ? haloRadius : Math.round(haloRadius * 0.72),
              color,
              opacity: level * 0.74 * staleFactor,
              geom,
            };
          })
          .filter(Boolean)
      : [];

  return (
    <section
      className={`stage-card ${editing ? "stage-editing" : "stage-hall"} ${followActive ? "stage-follow-active" : ""} ${marqueeActive ? "stage-marquee-active" : ""} ${orbitActive ? "stage-orbit-active" : ""}`}
      aria-label={t("hall.plan")}
    >
      {editing && (
        <div className="stage-heading">
          <div className="stage-label">
            <i />
            <b>{t("hall.fixtureLayout")}</b>
            <span>{t("hall.dimensions", { width: hall?.w || "—", depth: hall?.d || "—" })}</span>
          </div>
          <div className="stage-tools">
            {is3D && (
              <button
                type="button"
                data-orbit-toggle=""
                className={`stage-orbit-btn ${orbitActive ? "active" : ""}`}
                aria-pressed={orbitActive}
                title={t("hall.orbit3dTitle", { key: orbitKeyLabel })}
                onClick={() => {
                  if (marqueeActive) setMarqueeActive?.(false);
                  setOrbitActive((v) => !v);
                }}
              >
                <Icon name="orbit" size={13} />
                <span>{t("hall.orbit3d")}</span>
              </button>
            )}
            <div className="segments">
              <button className={!top ? "active" : ""} aria-pressed={!top} onClick={() => setTop(false)}>
                {t("hall.view3d")}
              </button>
              <button className={top ? "active" : ""} aria-pressed={top} onClick={() => setTop(true)}>
                {t("hall.view2d")}
              </button>
            </div>
          </div>
        </div>
      )}
      {!editing && (
        <StageTools>
          {groupsStrip}
          <div className="stage-tool-actions stage-tools">
            {is3D && (
              <button
                type="button"
                data-orbit-toggle=""
                className={`stage-pill ${orbitActive ? "active" : ""}`}
                aria-pressed={orbitActive}
                title={t("hall.orbit3dTitle", { key: orbitKeyLabel })}
                onClick={() => {
                  closeDetail(false);
                  setGroupsOpen(false);
                  setViewOpen(false);
                  setOpenMarkerId(null);
                  if (followActive) setFollowActive?.(false);
                  if (marqueeActive) setMarqueeActive?.(false);
                  setOrbitActive((v) => !v);
                }}
              >
                <Icon name="orbit" size={13} />
                <span>{t("hall.orbit3d")}</span>
              </button>
            )}
            {showFollowButton && setFollowActive && (
              <button
                type="button"
                data-follow-toggle
                className={`stage-pill stage-pill-follow ${followActive ? "active" : ""}`}
                aria-pressed={followActive}
                disabled={editing || pickingMany}
                title={
                  followReadyCount === 0
                    ? t("focus.followNeed3")
                    : followDisabledTitle || t("focus.followBtn")
                }
                onClick={() => {
                  closeDetail(false);
                  setGroupsOpen(false);
                  setViewOpen(false);
                  setOpenMarkerId(null);
                  if (!followActive && (followReadyCount === 0 || followDisabled)) {
                    setShowFollowHelp(true);
                    return;
                  }
                  setShowFollowHelp(false);
                  setFollowActive((v) => !v);
                }}
              >
                <Icon name="target" size={13} />
                <span>{t("focus.followBtn")}</span>
              </button>
            )}
            {setMarqueeActive && (
              <button
                type="button"
                data-marquee-toggle
                className={`stage-pill ${marqueeActive ? "active" : ""}`}
                aria-pressed={marqueeActive}
                title={t("layout.marqueeTitle")}
                disabled={busy || !selectable}
                onClick={() => {
                  closeDetail(false);
                  setGroupsOpen(false);
                  setViewOpen(false);
                  setOpenMarkerId(null);
                  setMarqueeActive((v) => !v);
                }}
              >
                <Icon name="marquee" size={13} />
                <span>{t("layout.marquee")}</span>
              </button>
            )}
            {showMultiSelect && onStartDraft && (
              <button
                ref={multiToggle}
                type="button"
                className={`stage-pill ${pickingMany ? "active" : ""}`}
                aria-pressed={pickingMany}
                title={t("hall.multiSelect")}
                disabled={pickingMany || busy || !selectable || followActive}
                onClick={() => {
                  closeDetail(false);
                  setGroupsOpen(false);
                  setViewOpen(false);
                  setOpenMarkerId(null);
                  onStartDraft();
                }}
              >
                {t("hall.multiShort")}
              </button>
            )}
            {viewOpen && (
              <span
                data-shortcut-layer="hall-view"
                style={{
                  position: "fixed",
                  width: 0,
                  height: 0,
                  overflow: "hidden",
                  pointerEvents: "none",
                }}
              >
                <button
                  type="button"
                  data-shortcut-dismiss
                  tabIndex={-1}
                  aria-label={t("common.close")}
                  onClick={() => {
                    setViewOpen(false);
                    viewToggle.current?.focus();
                  }}
                />
              </span>
            )}
            <Popover
              key={viewOpen ? "view-open" : "view-closed"}
              isOpen={viewOpen}
              onOpenChange={setViewOpen}
              placement="below"
              alignment="end"
              presentation="popover"
              padding={3}
              width={272}
              label={t("hall.viewOptions")}
              className="stage-view-popover"
              content={
                viewOpen ? (
                  <div className="stage-view-menu">
                    <div className="stage-view-section">
                      <span className="stage-view-label">{t("hall.projection")}</span>
                      <ButtonGroup label={t("hall.projection")} size="sm" className="stage-view-segments">
                        <Button
                          label={t("hall.view3d")}
                          variant={!top ? "primary" : "secondary"}
                          size="sm"
                          aria-pressed={!top}
                          onClick={() => setTop(false)}
                        />
                        <Button
                          label={t("hall.view2d")}
                          variant={top ? "primary" : "secondary"}
                          size="sm"
                          aria-pressed={top}
                          onClick={() => setTop(true)}
                        />
                      </ButtonGroup>
                    </div>
                    {setCompactIcons && (
                      <div className="stage-view-section">
                        <span className="stage-view-label">{t("hall.iconSize")}</span>
                        <ButtonGroup label={t("hall.iconSize")} size="sm" className="stage-view-segments">
                          <Button
                            data-icon-size="normal"
                            label={t("hall.iconsNormal")}
                            variant={!compactIcons ? "primary" : "secondary"}
                            size="sm"
                            aria-pressed={!compactIcons}
                            onClick={() => setCompactIcons(false)}
                          />
                          <Button
                            data-icon-size="compact"
                            label={t("hall.iconsCompact")}
                            variant={compactIcons ? "primary" : "secondary"}
                            size="sm"
                            aria-pressed={compactIcons}
                            onClick={() => setCompactIcons(true)}
                          />
                        </ButtonGroup>
                      </div>
                    )}
                    <div className="stage-view-switches">
                      <Switch
                        label={t("hall.showIdsLabel")}
                        labelPosition="start"
                        labelSpacing="spread"
                        size="sm"
                        width="100%"
                        value={ids}
                        onChange={setIds}
                      />
                      <Switch
                        label={t("hall.showBeamsLabel")}
                        labelPosition="start"
                        labelSpacing="spread"
                        size="sm"
                        width="100%"
                        value={beams}
                        onChange={setBeams}
                      />
                      {setShowMarkers && (
                        <Switch
                          label={t("focus.showMarkersLabel")}
                          labelPosition="start"
                          labelSpacing="spread"
                          size="sm"
                          width="100%"
                          value={showMarkers}
                          onChange={setShowMarkers}
                        />
                      )}
                      {setShowTrusses && (
                        <Switch
                          label={t("truss.showLabel")}
                          labelPosition="start"
                          labelSpacing="spread"
                          size="sm"
                          width="100%"
                          value={showTrusses}
                          onChange={setShowTrusses}
                        />
                      )}
                    </div>
                    <small className="stage-view-footnote">
                      {state.status?.mock ? t("hall.mockLightingHint") : t("hall.liveLightingHint")}
                    </small>
                  </div>
                ) : null
              }
            >
              {(triggerProps) => (
                <button
                  {...triggerProps}
                  ref={(node) => {
                    viewToggle.current = node;
                    if (typeof triggerProps.ref === "function") triggerProps.ref(node);
                    else if (triggerProps.ref) triggerProps.ref.current = node;
                  }}
                  type="button"
                  className={`stage-pill ${viewOpen ? "active" : ""}`}
                >
                  <span>{t("hall.view")}</span>
                  <Icon name="chevronDown" size={13} />
                </button>
              )}
            </Popover>
            {top && outliers.length > 0 && (
              <button
                type="button"
                className={`stage-pill ${showOutliers ? "active" : ""}`}
                aria-pressed={showOutliers}
                title={
                  language === "ru"
                    ? `Приборы за пределами зала (${outliers.length}): показать все или вернуться к залу`
                    : `Fixtures outside hall bounds (${outliers.length}): show all or return to hall`
                }
                onClick={() => setShowOutliers((prev) => !prev)}
              >
                <span>
                  {language === "ru"
                    ? showOutliers ? "Только зал" : `За залом: ${outliers.length}`
                    : showOutliers ? "Hall only" : `Outside: ${outliers.length}`}
                </span>
              </button>
            )}
          </div>
        </StageTools>
      )}
      <div ref={viewport} className="stage-viewport">
        <svg
          ref={svg}
          viewBox={box.join(" ")}
          preserveAspectRatio="xMidYMid meet"
          aria-label={t("hall.interactivePlan")}
          data-camera-yaw={Math.round(camera.yaw)}
          data-camera-pitch={Math.round(camera.pitch)}
          onPointerDown={handleSvgPointerDown}
          onPointerMove={move}
          onPointerUp={finish}
          onPointerCancel={cancelGesture}
          onLostPointerCapture={() => {
            if (drag.current) cancelGesture();
          }}
        >
          <defs>
            <linearGradient id="floor" x2=".12" y2="1">
              <stop stopColor="var(--elev)" />
              <stop offset="1" stopColor="var(--panel)" />
            </linearGradient>
            <filter id="beamBlur" x="-60%" y="-60%" width="220%" height="220%">
              <feGaussianBlur stdDeviation="3.2" />
            </filter>
            <filter id="washBlur" x="-70%" y="-70%" width="240%" height="240%">
              <feGaussianBlur stdDeviation="4.4" />
            </filter>
            <filter id="barWashBlur" x="-50%" y="-50%" width="200%" height="200%">
              <feGaussianBlur stdDeviation="2.6" />
            </filter>
            <filter id="barSoftBlur" x="-50%" y="-50%" width="200%" height="200%">
              <feGaussianBlur stdDeviation="3.2" />
            </filter>
            {positioned.map((f) => {
              const rgb = values(f).rgb;
              const c = rgb ? rgbToHex(rgb) : "var(--text)";
              return (
                <React.Fragment key={f.id}>
                  <linearGradient id={`bar-wash-${f.id}`} x1="0" y1="0" x2="0" y2="1">
                    <stop offset="0%" stopColor={c} stopOpacity="0.68" />
                    <stop offset="38%" stopColor={c} stopOpacity="0.26" />
                    <stop offset="76%" stopColor={c} stopOpacity="0.06" />
                    <stop offset="100%" stopColor={c} stopOpacity="0" />
                  </linearGradient>
                  <radialGradient id={`spot-${f.id}`} cx="50%" cy="50%" r="50%">
                    <stop offset="0%" stopColor={c} stopOpacity="0.52" />
                    <stop offset="48%" stopColor={c} stopOpacity="0.18" />
                    <stop offset="100%" stopColor={c} stopOpacity="0" />
                  </radialGradient>
                </React.Fragment>
              );
            })}
            {beamModels.map((item) => {
              if (!item.geom && item.mode !== "head") return null;
              const isWash = item.mode === "wash";
              return (
                <React.Fragment key={`beam-defs-${item.id}`}>
                  {item.mode === "head" && (
                    <filter id={`head-blur-${item.id}`} x="-90%" y="-90%" width="280%" height="280%">
                      <feGaussianBlur stdDeviation={item.blur ?? 3.2} />
                    </filter>
                  )}
                  {item.geom && (
                    <linearGradient
                      id={`beam-${item.id}`}
                      gradientUnits="userSpaceOnUse"
                      x1={item.geom.grad.x1}
                      y1={item.geom.grad.y1}
                      x2={item.geom.grad.x2}
                      y2={item.geom.grad.y2}
                    >
                      <stop offset="0%" stopColor={item.color} stopOpacity={isWash ? "0.42" : "0.68"} />
                      <stop offset="44%" stopColor={item.color} stopOpacity={isWash ? "0.15" : "0.26"} />
                      <stop offset="80%" stopColor={item.color} stopOpacity={isWash ? "0.04" : "0.08"} />
                      <stop offset="100%" stopColor={item.color} stopOpacity="0" />
                    </linearGradient>
                  )}
                </React.Fragment>
              );
            })}
          </defs>
          <g
            ref={geometry}
            data-hall-geometry
            transform={`translate(${off[0]} ${off[1]}) translate(${PIVOT_X} ${PIVOT_Y}) scale(${z}) translate(${-PIVOT_X} ${-PIVOT_Y})`}
          >
            {is3D && (
              <g data-room-walls pointerEvents="none">
                {[
                  { id: "back", nx: 0, ny: 1, a: [0, 0], b: [1, 0], fill: "var(--panel)" },
                  { id: "front", nx: 0, ny: -1, a: [1, 1], b: [0, 1], fill: "var(--panel)" },
                  { id: "left", nx: 1, ny: 0, a: [0, 1], b: [0, 0], fill: "var(--side)" },
                  { id: "right", nx: -1, ny: 0, a: [1, 0], b: [1, 1], fill: "var(--side)" },
                ]
                  .filter((w) => w.nx * camDir[0] + w.ny * camDir[1] > 0.01)
                  .map((w) => {
                    const p0 = p(w.a[0], w.a[1], 0);
                    const p1 = p(w.b[0], w.b[1], 0);
                    const p2 = p(w.b[0], w.b[1], ceilH);
                    const p3Pt = p(w.a[0], w.a[1], ceilH);
                    return (
                      <polygon
                        key={w.id}
                        data-wall={w.id}
                        points={`${p0[0]},${p0[1]} ${p1[0]},${p1[1]} ${p2[0]},${p2[1]} ${p3Pt[0]},${p3Pt[1]}`}
                        fill={w.fill}
                        stroke="var(--line-strong)"
                        strokeWidth="1.15"
                      />
                    );
                  })}
              </g>
            )}
            <polygon data-room points={polygon(0, 0, 1, 1, 0)} fill="url(#floor)" stroke="var(--line-strong)" strokeWidth="1.5" />
            {is3D && (
              <g stroke="var(--line-strong)" strokeOpacity=".72" pointerEvents="none">
                {Array.from({ length: 9 }, (_, i) => (
                  <React.Fragment key={i}>
                    <path d={`M${p(i / 8, 0, 0)}L${p(i / 8, 1, 0)}`} />
                    <path d={`M${p(0, i / 8, 0)}L${p(1, i / 8, 0)}`} />
                  </React.Fragment>
                ))}
              </g>
            )}
            {is3D && (
              <g pointerEvents="none">
                {[
                  [0, 0],
                  [1, 0],
                  [1, 1],
                  [0, 1],
                ].map(([cx, cy], idx) => {
                  const bot = p(cx, cy, 0);
                  const topPt = p(cx, cy, ceilH);
                  return (
                    <line
                      key={idx}
                      x1={bot[0]}
                      y1={bot[1]}
                      x2={topPt[0]}
                      y2={topPt[1]}
                      stroke="var(--line-strong)"
                      strokeOpacity="0.6"
                      strokeWidth="1"
                    />
                  );
                })}
                <polygon
                  data-ceiling-frame
                  points={polygon(0, 0, 1, 1, ceilH)}
                  fill="none"
                  stroke="var(--line-strong)"
                  strokeOpacity="0.8"
                  strokeWidth="1"
                  strokeDasharray="4 4"
                />
              </g>
            )}
            {/* Stage area (2D or 3D podium volume) */}
            {is3D && stageH > 0 && (
              <g pointerEvents="none" data-stage-volume>
                <path d={poly3D(stageGeom.polygon, 0)} fill="var(--bg)" fillOpacity="0.48" />
                {stageGeom.polygon
                  .map((e1, idx) => {
                    const e2 = stageGeom.polygon[(idx + 1) % stageGeom.polygon.length];
                    const midDepth =
                      (p3(e1[0], e1[1], stageH * 0.5)[2] + p3(e2[0], e2[1], stageH * 0.5)[2]) / 2;
                    return { e1, e2, idx, midDepth };
                  })
                  .sort((a, b) => b.midDepth - a.midDepth)
                  .map(({ e1, e2, idx }) => {
                    const b1 = p(e1[0], e1[1], 0);
                    const b2 = p(e2[0], e2[1], 0);
                    const t2 = p(e2[0], e2[1], stageH);
                    const t1 = p(e1[0], e1[1], stageH);
                    return (
                      <polygon
                        key={idx}
                        points={`${b1[0]},${b1[1]} ${b2[0]},${b2[1]} ${t2[0]},${t2[1]} ${t1[0]},${t1[1]}`}
                        fill="var(--side)"
                        fillOpacity="0.82"
                        stroke="var(--muted)"
                        strokeOpacity="0.45"
                        strokeWidth="0.9"
                      />
                    );
                  })}
              </g>
            )}
            <path
              data-stage-area
              data-stage-shape={stageGeom.shape}
              data-stage-pos={stageGeom.stage}
              d={poly3D(stageGeom.polygon, is3D ? stageH : 0)}
              fill="var(--elev-hover)"
              fillOpacity={is3D && stageH > 0 ? ".96" : ".55"}
              stroke="var(--muted)"
              strokeOpacity="0.8"
              strokeDasharray={is3D && stageH > 0 ? undefined : "5 5"}
            />
            <text
              x={label[0]}
              y={label[1]}
              textAnchor="middle"
              fill="var(--sub)"
              fillOpacity="0.8"
              fontSize="11"
              fontWeight="600"
              letterSpacing="5"
              pointerEvents="none"
            >
              {t("hall.stageLabel")}
            </text>
            {/* Trusses / rigging lines layer (subtle under fixtures) */}
            {(editing || showTrusses) && trusses.length > 0 && (
              <g data-trusses-layer>
                {trusses.map((tr) => {
                  const shownTr = trussGhost?.id === tr.id ? { ...tr, ...trussGhost } : tr;
                  const tz = is3D ? trussZOf(shownTr) : 0;
                  const [tx1, ty1] = p(shownTr.x1, shownTr.y1, tz);
                  const [tx2, ty2] = p(shownTr.x2, shownTr.y2, tz);
                  const [fx1, fy1] = is3D ? p(shownTr.x1, shownTr.y1, 0) : [tx1, ty1];
                  const [fx2, fy2] = is3D ? p(shownTr.x2, shownTr.y2, 0) : [tx2, ty2];
                  const [cx1, cy1] = is3D ? p(shownTr.x1, shownTr.y1, ceilH) : [tx1, ty1];
                  const [cx2, cy2] = is3D ? p(shownTr.x2, shownTr.y2, ceilH) : [tx2, ty2];
                  const dx = tx2 - tx1, dy = ty2 - ty1;
                  const len = Math.hypot(dx, dy);
                  const nx = len > 1 ? (-dy / len) * (editing ? 3.5 : 2.2) : 0;
                  const ny = len > 1 ? (dx / len) * (editing ? 3.5 : 2.2) : 0;
                  const isSel = editing && selectedTrussId === tr.id;
                  const strokeCol = isSel ? "#38bdf8" : editing ? "#8a96bd" : "#6c7699";
                  const strokeOp = isSel ? 0.95 : editing ? 0.68 : 0.34;
                  const midX = (tx1 + tx2) / 2;
                  const midY = (ty1 + ty2) / 2;
                  const steps = Math.max(2, Math.min(28, Math.round(len / 14)));
                  let braceD = "";
                  if (len > 10) {
                    const pts = [];
                    for (let i = 0; i <= steps; i++) {
                      const u = i / steps;
                      const sgn = i % 2 === 0 ? 1 : -1;
                      pts.push(`${(tx1 + dx * u + nx * sgn).toFixed(1)},${(ty1 + dy * u + ny * sgn).toFixed(1)}`);
                    }
                    braceD = "M" + pts.join("L");
                  }
                  const handleScale = Math.max(0.4, editorScale);
                  return (
                    <g
                      key={tr.id}
                      data-truss={tr.id}
                      className={`stage-truss ${isSel ? "selected" : ""}`}
                      style={{ cursor: editing && !locked ? "grab" : "default" }}
                      pointerEvents={editing ? "auto" : "none"}
                      onPointerDown={(e) => {
                        if (editing) begin(e, "move-truss", tr);
                      }}
                      onClick={(e) => {
                        if (performance.now() - orbitEndedAt.current < 260 || isOrbitModifier(e)) return;
                        if (editing) {
                          e.stopPropagation();
                          onSelectTruss?.(tr);
                        }
                      }}
                    >
                      {is3D && tz < ceilH - 0.05 && (
                        <g stroke={strokeCol} strokeOpacity="0.22" strokeWidth="1" pointerEvents="none">
                          <line x1={tx1} y1={ty1} x2={cx1} y2={cy1} />
                          <line x1={tx2} y1={ty2} x2={cx2} y2={cy2} />
                        </g>
                      )}
                      {is3D && isSel && tz > 0.05 && (
                        <g stroke={strokeCol} strokeOpacity="0.22" strokeDasharray="3 3" strokeWidth="1" pointerEvents="none">
                          <line x1={fx1} y1={fy1} x2={tx1} y2={ty1} />
                          <line x1={fx2} y1={fy2} x2={tx2} y2={ty2} />
                        </g>
                      )}
                      {editing && (
                        <line
                          x1={tx1}
                          y1={ty1}
                          x2={tx2}
                          y2={ty2}
                          stroke="transparent"
                          strokeWidth={16 / handleScale}
                        />
                      )}
                      <line
                        x1={tx1 + nx}
                        y1={ty1 + ny}
                        x2={tx2 + nx}
                        y2={ty2 + ny}
                        stroke={strokeCol}
                        strokeOpacity={strokeOp}
                        strokeWidth={isSel ? "1.8" : "1.2"}
                      />
                      <line
                        x1={tx1 - nx}
                        y1={ty1 - ny}
                        x2={tx2 - nx}
                        y2={ty2 - ny}
                        stroke={strokeCol}
                        strokeOpacity={strokeOp}
                        strokeWidth={isSel ? "1.8" : "1.2"}
                      />
                      {braceD && (
                        <path
                          d={braceD}
                          fill="none"
                          stroke={strokeCol}
                          strokeOpacity={strokeOp * 0.72}
                          strokeWidth="0.9"
                          pointerEvents="none"
                        />
                      )}
                      {editing && (
                        <text
                          x={midX}
                          y={midY - 8}
                          textAnchor="middle"
                          fontSize="9.5"
                          fontWeight={isSel ? "700" : "500"}
                          fill={isSel ? "#bae6fd" : "#9aa5c9"}
                          stroke="#10131f"
                          strokeWidth="2.5"
                          paintOrder="stroke"
                          pointerEvents="none"
                        >
                          {shownTr.label}
                        </text>
                      )}
                    </g>
                  );
                })}
              </g>
            )}
            <g pointerEvents="none">
              {beamModels.map((item) => {
                if (item.mode === "bar") {
                  return (
                    <g
                      data-bar-glow={item.id}
                      key={item.id}
                      transform={`translate(${item.sx} ${item.sy}) rotate(${item.washAngle})`}
                      opacity={item.opacity}
                    >
                      <path
                        d="M -17 2 L 17 2 L 30 56 Q 0 64 -30 56 Z"
                        fill={`url(#bar-wash-${item.id})`}
                        filter="url(#barWashBlur)"
                      />
                      <rect
                        x="-16"
                        y="-2.5"
                        width="32"
                        height="5"
                        rx="2.5"
                        fill={item.color}
                        opacity="0.55"
                        filter="url(#barSoftBlur)"
                      />
                    </g>
                  );
                }

                if (item.mode === "head" || item.mode === "profile") {
                  const baseR = item.spotRadius ?? item.geom?.r1 ?? 16;
                  const spotRx = Math.round(baseR * (top ? 1.08 : 1.24));
                  const spotRy = Math.round(baseR * (top ? 1.08 : 0.74));
                  const blurFilter = item.mode === "head" ? `url(#head-blur-${item.id})` : "url(#beamBlur)";
                  const floorSpot = item.mode === "head" ? (item.floorSpotOpacity ?? 1) : 1;
                  return (
                    <g key={item.id} opacity={item.opacity}>
                      <circle cx={item.sx} cy={item.sy} r="12" fill={`url(#spot-${item.id})`} opacity="0.65" />
                      {item.geom ? (
                        <path
                          data-beam={item.id}
                          d={item.geom.d}
                          fill={`url(#beam-${item.id})`}
                          filter={blurFilter}
                        />
                      ) : (
                        <ellipse
                          data-beam={item.id}
                          cx={item.sx}
                          cy={item.sy}
                          rx={Math.round(spotRx * 1.15)}
                          ry={Math.round(spotRy * 1.15)}
                          fill={`url(#spot-${item.id})`}
                          filter={blurFilter}
                        />
                      )}
                      {floorSpot > 0 && (
                        <ellipse
                          cx={item.tx}
                          cy={item.ty}
                          rx={spotRx}
                          ry={spotRy}
                          fill={`url(#spot-${item.id})`}
                          opacity={floorSpot}
                        />
                      )}
                    </g>
                  );
                }

                return (
                  <g key={item.id} data-beam={item.id} opacity={item.opacity}>
                    <ellipse
                      cx={item.cx}
                      cy={item.cy}
                      rx={item.haloRx}
                      ry={item.haloRy}
                      fill={`url(#spot-${item.id})`}
                    />
                    {item.geom && (
                      <path
                        d={item.geom.d}
                        fill={`url(#beam-${item.id})`}
                        filter="url(#washBlur)"
                        opacity="0.72"
                      />
                    )}
                  </g>
                );
              })}
            </g>
            {!editing && chaserOverlay?.orderedIds?.length >= 2 && (() => {
              const pts = chaserOverlay.orderedIds
                .map((id) => {
                  const fix = positioned.find((item) => item.id === id);
                  if (!fix) return null;
                  const shown = effectiveFixture(fix);
                  const [x, y] = p(shown.x, shown.y, is3D ? fixtureZOf(shown) : 0);
                  return { id, x, y };
                })
                .filter(Boolean);
              if (pts.length < 2) return null;
              const poly = pts.map((pt) => `${pt.x.toFixed(1)},${pt.y.toFixed(1)}`).join(" ");
              return (
                <g className="chaser-order-route" data-chaser-route="true" pointerEvents="none">
                  <polyline
                    points={poly}
                    fill="none"
                    stroke="#38d6c4"
                    strokeWidth="2"
                    strokeOpacity="0.72"
                    strokeDasharray="6 4"
                    strokeLinecap="round"
                    strokeLinejoin="round"
                  />
                  {pts.slice(0, -1).map((a, idx) => {
                    const b = pts[idx + 1];
                    const dx = b.x - a.x;
                    const dy = b.y - a.y;
                    if (Math.hypot(dx, dy) < 18) return null;
                    const mx = (a.x + b.x) / 2;
                    const my = (a.y + b.y) / 2;
                    const deg = (Math.atan2(dy, dx) * 180) / Math.PI;
                    return (
                      <polygon
                        key={`${a.id}-${b.id}`}
                        points="-4,-3 4,0 -4,3"
                        fill="#38d6c4"
                        fillOpacity="0.9"
                        transform={`translate(${mx.toFixed(1)} ${my.toFixed(1)}) rotate(${deg.toFixed(1)})`}
                      />
                    );
                  })}
                </g>
              );
            })()}
            {positioned
              .map((f) => {
                const shownF = effectiveFixture(f);
                const fz = fixtureZOf(shownF);
                const [sx, sy, depth] = p3(shownF.x, shownF.y, is3D ? fz : 0);
                const [floorX, floorY] = is3D ? p(shownF.x, shownF.y, 0) : [sx, sy];
                return { f, shownF, fz, sx, sy, floorX, floorY, depth, on: selection.includes(f.id) };
              })
              .sort((a, b) => {
                if (editing && a.on !== b.on) return Number(a.on) - Number(b.on);
                return b.depth - a.depth || a.f.id - b.f.id;
              })
              .map(({ f, shownF, fz, sx, sy, floorX, floorY, on }) => {
                const kind = visuals[f.id] || fixtureKind(f);
                const [w, h] = sizes[kind];
                const liveVal = state.live?.[f.id] ?? state.shown?.[f.id];
                const locked = !editing && isFixtureLocked(state, f.id, lockedFixtures);
                const v = values(f);
                const flashFactor = strobeFactors.get(f.id);
                const hasZ = Number.isFinite(shownF.z);
                const rawHit = (touchTarget ? 22 : kind === "par" ? 13 : 16) / editorScale;
                const hit = editing ? rawHit : Math.min(22, rawHit);
                const headDir = !editing && kind === "head" ? headDirection(shownF, v) : null;
                const angle = (headDir != null ? (headDir * 180) / Math.PI + 90 : fixtureAngle(shownF, kind, hall)) + (is3D ? camera.yaw : 0);
                const isLit = !editing && !f.missing && !blackoutActive && typeof v.dim === "number" && v.dim > 0;
                const glowColor = visibleLitColor(v.rgb);
                const hitW = editing || touchTarget ? hit * 2 : kind === "bar" ? 46 : 34;
                const hitH = editing || touchTarget ? hit * 2 : kind === "bar" ? 22 : 38;
                const barRad = (angle * Math.PI) / 180;
                const idY =
                  kind === "bar"
                    ? Math.round(Math.abs(Math.sin(barRad)) * (w / 2) + Math.abs(Math.cos(barRad)) * (h / 2) + 12)
                    : 24;
                const liftPx = is3D && fz > 0.05 ? Math.max(0, Math.round(floorY - sy)) : 0;
                const chaserOrderIdx = !editing && Array.isArray(chaserOverlay?.orderedIds)
                  ? chaserOverlay.orderedIds.indexOf(f.id)
                  : -1;
                const chaserInScope = !editing && Array.isArray(chaserOverlay?.scopeIds) && chaserOverlay.scopeIds.includes(f.id);
                const chaserProbed = !editing && chaserOverlay?.highlightedId === f.id;
                return (
                  <React.Fragment key={f.id}>
                    {is3D && fz > 0.05 && (editing || on) && (
                      <g data-fixture-drop={f.id} pointerEvents="none">
                        <line
                          x1={floorX}
                          y1={floorY}
                          x2={sx}
                          y2={sy}
                          stroke={on ? "var(--accent-strong)" : "#7dd3fc"}
                          strokeOpacity={on ? "0.65" : "0.3"}
                          strokeWidth="1"
                          strokeDasharray="3 3"
                        />
                        <circle
                          cx={floorX}
                          cy={floorY}
                          r="2.2"
                          fill={on ? "var(--accent-strong)" : "#7dd3fc"}
                          fillOpacity={on ? "0.8" : "0.42"}
                        />
                      </g>
                    )}
                    <g
                      data-fixture={f.id}
                      data-kind={kind}
                      data-visual-scale={visualScale}
                      data-z-lift={liftPx}
                      data-truss-id={shownF.truss_id || undefined}
                      data-missing={!editing && f.missing ? "" : undefined}
                      role="button"
                      tabIndex={!editing && f.missing ? -1 : 0}
                      aria-disabled={!editing && (busy || f.missing || !selectable)}
                      aria-label={`${f.label || f.id}, ID ${f.id}${locked ? `, ${t("fixtureLock.locked")}` : ""}`}
                      aria-pressed={on}
                      className={`stage-fixture ${on ? "selected" : ""}${locked ? " is-fixture-locked" : ""}`}
                      transform={`translate(${sx} ${sy})`}
                      onClick={(e) => {
                        if (!editing || e.detail === 0) choose(f, e);
                      }}
                      onKeyDown={(e) => {
                        if (["Enter", " "].includes(e.key)) {
                          e.preventDefault();
                          choose(f, e);
                        }
                      }}
                      onPointerDown={(e) => {
                        if (editing) begin(e, "move", f);
                      }}
                    >
                      <title>
                        {f.label}
                        {hasZ ? ` · Z ${shownF.z}m` : ""} ·{" "}
                        {v.source === "simulation"
                          ? t("hall.mockModel")
                          : v.source === "readback"
                            ? t("hall.readback")
                            : v.source === "last"
                              ? t("hall.lastKnown")
                              : t("evidence.unconfirmed")}
                      </title>
                      <g data-fixture-visual transform={visualScale !== 1 ? `scale(${visualScale})` : undefined}>
                        <rect
                          data-hall-hit={!editing && !f.missing ? "" : undefined}
                          x={-hitW / 2}
                          y={-hitH / 2}
                          width={hitW}
                          height={hitH}
                          rx="8"
                          transform={kind === "bar" ? `rotate(${angle})` : undefined}
                          fill={on ? "var(--accent-dim)" : "transparent"}
                          stroke={candidate === f.id ? "#f7de9e" : on ? "var(--accent-strong)" : "none"}
                          strokeWidth={candidate === f.id || (on && pickingMany) ? 2 : 1.5}
                        />
                        {isLit && !beams && (
                          <circle
                            cx="0"
                            cy="0"
                            r={kind === "bar" ? 14 : 15}
                            fill={`url(#spot-${f.id})`}
                            opacity={clamp(v.dim / 100, 0.18, 0.85) * (flashFactor ?? 1)}
                            pointerEvents="none"
                          />
                        )}
                        <g transform={`rotate(${angle}) translate(${-w / 2} ${-h / 2})`} opacity={flashFactor}>{glyph(f)}</g>
                        {showStatusBadges && locked && (
                          <g className="fixture-lock-marker" role="img" aria-label={t("fixtureLock.locked")}
                            transform={`translate(${-w / 2} ${-h / 2})`}>
                            <title>{t("fixtureLock.locked")}</title>
                            <circle r="6" />
                            <Icon name="lock" size={9} x={-4.5} y={-4.5} />
                          </g>
                        )}
                        {showStatusBadges && (liveVal?.muted ? (
                          <g className="fixture-override-marker" data-fixture-muted="1" transform={`translate(${w / 2} ${-h / 2})`}>
                            <title>{t("inspector.fixtureMuted")}</title>
                            <circle r="5" />
                            <path d="M-2 -2 L2 2 M2 -2 L-2 2" />
                          </g>
                        ) : liveVal?.manual && (
                          <circle className="fixture-override-marker" data-fixture-manual="1" cx={w / 2} cy={-h / 2} r="4">
                            <title>{t("inspector.fixtureManual")}</title>
                          </circle>
                        ))}
                        {ids && (
                          <text
                            x="0"
                            y={idY}
                            textAnchor="middle"
                            fontSize="10"
                            fontWeight={on ? "700" : "600"}
                            fill={on ? "var(--text)" : isLit ? glowColor : "var(--sub)"}
                            fillOpacity={on ? 1 : isLit ? 0.92 : 0.88}
                          >
                            {f.id}
                          </text>
                        )}
                        {chaserInScope && chaserOrderIdx < 0 && (
                          <circle
                            cx="0"
                            cy="0"
                            r={kind === "bar" ? 20 : 17}
                            fill="none"
                            stroke="#38d6c4"
                            strokeOpacity="0.6"
                            strokeWidth="1.4"
                            strokeDasharray="3 3"
                            pointerEvents="none"
                          />
                        )}
                        {chaserProbed && (
                          <circle
                            cx="0"
                            cy="0"
                            r={kind === "bar" ? 24 : 20}
                            fill="rgba(255, 184, 77, 0.14)"
                            stroke="#ffb84d"
                            strokeWidth="2.4"
                            data-chaser-probe-ring={f.id}
                            pointerEvents="none"
                          />
                        )}
                        {chaserOrderIdx >= 0 && (
                          <g
                            transform="translate(14 -14)"
                            data-chaser-order={chaserOrderIdx + 1}
                            pointerEvents="none"
                          >
                            <circle
                              cx="0"
                              cy="0"
                              r="9.5"
                              fill={chaserProbed ? "#ffb84d" : "#38d6c4"}
                              stroke="#0b1018"
                              strokeWidth="1.8"
                            />
                            <text
                              x="0"
                              y="3.5"
                              textAnchor="middle"
                              fontSize="10"
                              fontWeight="800"
                              fill="#081018"
                            >
                              {chaserOrderIdx + 1}
                            </text>
                          </g>
                        )}
                      </g>
                    </g>
                  </React.Fragment>
                );
              })}
            {editing &&
              selection.length === 1 &&
              positioned
                .filter((f) => selection.includes(f.id))
                .map((f) => {
                  const shown = effectiveFixture(f);
                  const [x, y] = p(shown.x, shown.y, is3D ? fixtureZOf(shown) : 0);
                  const angle = fixtureAngle(shown, visuals[f.id] || fixtureKind(f), hall);
                  const screenAngle = angle + (is3D ? camera.yaw : 0);
                  const scale = editorScale;
                  const radius = 42 / scale;
                  const r = (screenAngle * Math.PI) / 180;
                  const hx = x + Math.sin(r) * radius;
                  const hy = y - Math.cos(r) * radius;
                  return (
                    <g key={f.id} data-rotation={f.id} className="rotation-control">
                      <path d={`M${x},${y}L${hx},${hy}`} stroke="var(--accent-strong)" strokeWidth={1 / scale} pointerEvents="none" />
                      <g
                        transform={`translate(${hx} ${hy})`}
                        role="slider"
                        tabIndex={locked ? -1 : 0}
                        aria-label={t("hall.rotateFixture")}
                        aria-description={t("hall.rotateKeys")}
                        aria-valuemin={0}
                        aria-valuemax={360}
                        aria-valuenow={angle}
                        aria-disabled={locked}
                        onPointerDown={(e) => begin(e, "rotate", f)}
                        onKeyDown={(e) => {
                          if (!locked && ["ArrowLeft", "ArrowDown", "ArrowRight", "ArrowUp"].includes(e.key)) {
                            e.preventDefault();
                            e.stopPropagation();
                            const delta = (e.key === "ArrowLeft" || e.key === "ArrowDown" ? -1 : 1) * (e.shiftKey ? 0.1 : 15);
                            onPlace?.({ id: f.id, x: f.x, y: f.y, rot: Math.round(((angle + delta + 360) % 360) * 10) / 10 });
                          }
                        }}
                      >
                        <circle r={22 / scale} fill="transparent" />
                        <circle r={8 / scale} fill="var(--accent-strong)" stroke="var(--bg)" strokeWidth={2 / scale} pointerEvents="none" />
                        <text x={13 / scale} y={-10 / scale} fontSize={11 / scale} fill="var(--text)" pointerEvents="none">
                          {angle.toFixed(1)}°
                        </text>
                      </g>
                    </g>
                  );
                })}
            {/* Selected truss A/B handles rendered above fixtures so bound fixtures never occlude them */}
            {editing &&
              selectedTrussId &&
              trusses
                .filter((tr) => tr.id === selectedTrussId)
                .map((tr) => {
                  const shownTr = trussGhost?.id === tr.id ? { ...tr, ...trussGhost } : tr;
                  const tz = is3D ? trussZOf(shownTr) : 0;
                  const [tx1, ty1] = p(shownTr.x1, shownTr.y1, tz);
                  const [tx2, ty2] = p(shownTr.x2, shownTr.y2, tz);
                  const handleScale = Math.max(0.4, editorScale);
                  return (
                    <g key={`truss-handles-${tr.id}`} data-truss-handles={tr.id}>
                      {[
                        ["a", tx1, ty1, "A"],
                        ["b", tx2, ty2, "B"],
                      ].map(([endKey, hx, hy, tag]) => (
                        <g
                          key={endKey}
                          data-truss-handle={endKey}
                          transform={`translate(${hx} ${hy})`}
                          style={{ cursor: locked ? "default" : "grab" }}
                          onPointerDown={(e) => begin(e, `move-truss-${endKey}`, tr)}
                          onClick={(e) => e.stopPropagation()}
                        >
                          <circle r={16 / handleScale} fill="transparent" />
                          <circle
                            r={6.5 / handleScale}
                            fill="#38bdf8"
                            stroke="#0f172a"
                            strokeWidth={1.8 / handleScale}
                          />
                          <text
                            x="0"
                            y={-10 / handleScale}
                            textAnchor="middle"
                            fontSize={9.5 / handleScale}
                            fontWeight="700"
                            fill="#e0f2fe"
                            stroke="#0f172a"
                            strokeWidth={2.2 / handleScale}
                            paintOrder="stroke"
                            pointerEvents="none"
                          >
                            {tag}
                          </text>
                        </g>
                      ))}
                    </g>
                  );
                })}
            {/* Focus markers layer */}
            {(editing || showMarkers) &&
              focusMarkers.map((m) => {
                const shownM = markerGhost?.id === m.id ? { ...m, ...markerGhost } : m;
                const [mx, my] = p(shownM.x, shownM.y);
                const calIds = calibratedHeadIds(m, fixtures, state.config);
                const color = m.color || "#f59e0b";
                const isSelected = editing ? selectedMarkerId === m.id : openMarkerId === m.id;
                return (
                  <g
                    key={m.id}
                    data-focus-marker={m.id}
                    role="button"
                    tabIndex={0}
                    aria-label={`${m.label} (${t("focus.calibratedCount", { count: calIds.length })})`}
                    aria-pressed={isSelected}
                    className={`stage-focus-marker ${isSelected ? "selected" : ""}`}
                    transform={`translate(${mx} ${my})`}
                    style={{ cursor: followActive ? "crosshair" : editing ? "grab" : "pointer" }}
                    onPointerDown={(e) => {
                      if (editing) begin(e, "move-marker", m);
                    }}
                    onClick={(e) => {
                      if (performance.now() - orbitEndedAt.current < 260 || isOrbitModifier(e)) return;
                      if (editing) {
                        if (e.detail === 0) onSelectMarker?.(m);
                        return;
                      }
                      e.stopPropagation();
                      if (followActive || pickingMany) return;
                      if (selection.length > 0) {
                        setOpenMarkerId(null);
                        onAimMarker?.(m, selection);
                      } else {
                        setOpenMarkerId((prev) => (prev === m.id ? null : m.id));
                      }
                    }}
                    onKeyDown={(e) => {
                      if (["Enter", " "].includes(e.key)) {
                        e.preventDefault();
                        e.stopPropagation();
                        if (editing) {
                          onSelectMarker?.(m);
                        } else if (!followActive && !pickingMany) {
                          if (selection.length > 0) {
                            setOpenMarkerId(null);
                            onAimMarker?.(m, selection);
                          } else {
                            setOpenMarkerId((prev) => (prev === m.id ? null : m.id));
                          }
                        }
                      }
                    }}
                  >
                    <circle r="16" fill="transparent" />
                    <g data-focus-marker-visual transform={visualScale !== 1 ? `scale(${visualScale})` : undefined}>
                    {/* Subtle crosshair ticks */}
                    <path
                      d="M 0 -12 L 0 -8 M 0 8 L 0 12 M -12 0 L -8 0 M 8 0 L 12 0"
                      stroke={color}
                      strokeWidth={isSelected ? "1.6" : "1.1"}
                      strokeOpacity={isSelected ? "0.95" : "0.6"}
                      pointerEvents="none"
                    />
                    {/* Diamond body */}
                    <polygon
                      points="0,-8.5 8.5,0 0,8.5 -8.5,0"
                      fill="#141826"
                      fillOpacity="0.92"
                      stroke={color}
                      strokeWidth={isSelected ? "2" : "1.4"}
                    />
                    {isSelected && (
                      <polygon
                        points="0,-11.5 11.5,0 0,11.5 -11.5,0"
                        fill="none"
                        stroke={color}
                        strokeWidth="1.2"
                        strokeOpacity="0.45"
                        pointerEvents="none"
                      />
                    )}
                    <g transform="translate(-4.25 -4.25)" color={color} pointerEvents="none">
                      <Icon name={m.icon || "target"} size={8.5} />
                    </g>
                    {/* Calibrated count pill */}
                    <g transform="translate(8.5 -8.5)" pointerEvents="none">
                      <circle
                        r="5.5"
                        fill={calIds.length > 0 ? color : "#262b40"}
                        stroke="#10131f"
                        strokeWidth="1.2"
                      />
                      <text
                        x="0"
                        y="2.5"
                        textAnchor="middle"
                        fontSize="7"
                        fontWeight="700"
                        fill={calIds.length > 0 ? "#10131f" : "#9aa1bd"}
                      >
                        {calIds.length}
                      </text>
                    </g>
                    {/* Marker label */}
                    <text
                      x="0"
                      y="17"
                      textAnchor="middle"
                      fontSize="8.5"
                      fontWeight={isSelected ? "700" : "600"}
                      fill={isSelected ? "#ffffff" : "#e5e8f7"}
                      stroke="#10131f"
                      strokeWidth="2.4"
                      paintOrder="stroke"
                      pointerEvents="none"
                    >
                      {m.label}
                    </text>
                    </g>
                  </g>
                );
              })}
            {/* Followspot active overlay (sightlines, head rings, live reticle) */}
            {!editing && followActive && (
              <g className="stage-follow-layer" pointerEvents="none">
                {followHeadIds.map((fid) => {
                  const hf = positioned.find((x) => x.id === fid);
                  if (!hf) return null;
                  const [hx, hy] = p(hf.x, hf.y, is3D ? fixtureZOf(hf) : 0);
                  const [tx, ty] = followTarget ? p(followTarget[0], followTarget[1], 0) : [hx, hy];
                  return (
                    <React.Fragment key={`flw-${fid}`}>
                      <circle
                        cx={hx}
                        cy={hy}
                        r="19"
                        fill="none"
                        stroke="#f59e0b"
                        strokeWidth="1.8"
                        strokeDasharray="4 3"
                        opacity="0.85"
                      />
                      {followTarget && (
                        <line
                          x1={hx}
                          y1={hy}
                          x2={tx}
                          y2={ty}
                          stroke="#f59e0b"
                          strokeWidth="1.4"
                          strokeDasharray="5 4"
                          strokeOpacity="0.65"
                        />
                      )}
                    </React.Fragment>
                  );
                })}
                {followTarget &&
                  (() => {
                    const [tx, ty] = p(followTarget[0], followTarget[1]);
                    return (
                      <g transform={`translate(${tx} ${ty})`} data-follow-reticle>
                        <circle r="18" fill="rgba(245, 158, 11, 0.14)" stroke="#f59e0b" strokeWidth="1.8" />
                        <circle r="4" fill="#f59e0b" />
                        <path
                          d="M 0 -26 L 0 -10 M 0 10 L 0 26 M -26 0 L -10 0 M 10 0 L 26 0"
                          stroke="#f59e0b"
                          strokeWidth="1.6"
                        />
                      </g>
                    );
                  })()}
              </g>
            )}
            {/* Smart Guides overlay (Layout mode) */}
            {editing && guides.length > 0 && (
              <g data-smart-guides pointerEvents="none">
                {guides.map((g, idx) => {
                  const [x1, y1] = p(g.x1, g.y1);
                  const [x2, y2] = p(g.x2, g.y2);
                  const stroke =
                    g.source === "truss"
                      ? "#38bdf8"
                      : g.source === "spacing"
                        ? "#34d399"
                        : g.source === "stage"
                          ? "#f59e0b"
                          : "#f472b6";
                  const sw = Math.max(0.8, 1.35 / Math.max(0.4, editorScale));
                  return (
                    <React.Fragment key={idx}>
                      <line
                        x1={x1}
                        y1={y1}
                        x2={x2}
                        y2={y2}
                        stroke={stroke}
                        strokeWidth={sw}
                        strokeDasharray={g.kind === "spacing" ? `${4 / Math.max(0.4, editorScale)} ${3 / Math.max(0.4, editorScale)}` : `${5 / Math.max(0.4, editorScale)} ${3 / Math.max(0.4, editorScale)}`}
                        strokeOpacity="0.92"
                      />
                      {g.kind === "spacing" && Number.isFinite(g.midX) && Number.isFinite(g.midY) && (() => {
                        const [mx, my] = p(g.midX, g.midY);
                        const tick = 5 / Math.max(0.4, editorScale);
                        return (
                          <g stroke={stroke} strokeWidth={sw}>
                            <circle cx={x1} cy={y1} r={tick * 0.5} fill={stroke} />
                            <circle cx={mx} cy={my} r={tick * 0.5} fill={stroke} />
                            <circle cx={x2} cy={y2} r={tick * 0.5} fill={stroke} />
                          </g>
                        );
                      })()}
                    </React.Fragment>
                  );
                })}
              </g>
            )}
            {/* Marquee selection rectangle */}
            {marqueeRect && (
              <rect
                data-marquee-box
                x={Math.min(marqueeRect.x1, marqueeRect.x2)}
                y={Math.min(marqueeRect.y1, marqueeRect.y2)}
                width={Math.abs(marqueeRect.x2 - marqueeRect.x1)}
                height={Math.abs(marqueeRect.y2 - marqueeRect.y1)}
                fill="var(--accent-dim)"
                stroke="var(--accent-strong)"
                strokeWidth={Math.max(0.9, 1.5 / Math.max(0.4, editorScale))}
                strokeDasharray={`${5 / Math.max(0.4, editorScale)} ${3 / Math.max(0.4, editorScale)}`}
                pointerEvents="none"
              />
            )}
          </g>
        </svg>

        {!state.config && (
          <div className="stage-empty">{t(state.status?.mock ? "hall.connectingMock" : "hall.connectingDesk")}</div>
        )}
        {showArtNetEmptyHall(state, fixtures, editing, draftIds) && (
          <ArtNetEmptyHall onOpenFixtures={onOpenFixtures} onOpenConnection={onOpenConnection} onOpenGuide={onOpenGuide} />
        )}

        {/* Marker Popover (Hall mode, when no fixtures selected) */}
        {openMarker && (() => {
          const calIds = calibratedHeadIds(openMarker, fixtures, state.config);
          let left = "50%", topPx = "40%";
          if (svg.current && geometry.current && viewport.current) {
            const ctm = geometry.current.getScreenCTM();
            const vp = viewport.current.getBoundingClientRect();
            if (ctm) {
              const [mx, my] = p(openMarker.x, openMarker.y);
              const pt = svg.current.createSVGPoint();
              pt.x = mx;
              pt.y = my;
              const screen = pt.matrixTransform(ctm);
              left = `${Math.round(screen.x - vp.left)}px`;
              topPx = `${Math.round(screen.y - vp.top)}px`;
            }
          }
          return (
            <Popover
              isOpen
              onOpenChange={(open) => {
                if (!open) setOpenMarkerId(null);
              }}
              placement="below"
              alignment="center"
              presentation="popover"
              padding={3}
              width={248}
              label={openMarker.label}
              className="focus-marker-popover"
              content={
                <div className="focus-marker-pop-body" data-marker-popover={openMarker.id}>
                  <div className="focus-marker-pop-head">
                    <span className="focus-marker-pop-title">
                      <span style={{ color: openMarker.color || "#f59e0b", display: "inline-flex" }}>
                        <Icon name={openMarker.icon || "target"} size={15} />
                      </span>
                      <strong>{openMarker.label}</strong>
                    </span>
                    <Badge
                      variant={calIds.length > 0 ? "success" : "neutral"}
                      label={t("focus.calibratedCount", { count: calIds.length })}
                    />
                  </div>
                  <div className="focus-marker-pop-actions">
                    <Button
                      label={t("focus.aimAll", { count: calIds.length })}
                      variant="primary"
                      size="sm"
                      width="100%"
                      isDisabled={calIds.length === 0 || !onAimMarker}
                      onClick={() => {
                        setOpenMarkerId(null);
                        onAimMarker?.(openMarker);
                      }}
                    />
                    <Button
                      label={t("focus.selectCalibrated")}
                      variant="secondary"
                      size="sm"
                      width="100%"
                      isDisabled={calIds.length === 0 || !onSelectMarkerHeads}
                      onClick={() => {
                        setOpenMarkerId(null);
                        onSelectMarkerHeads?.(calIds);
                      }}
                    />
                    <Button
                      label={t("focus.calibrateShort")}
                      variant="ghost"
                      size="sm"
                      width="100%"
                      isDisabled={!onCalibrateMarker}
                      onClick={() => {
                        setOpenMarkerId(null);
                        onCalibrateMarker?.(openMarker.id);
                      }}
                    />
                  </div>
                </div>
              }
            >
              {(triggerProps) => (
                <span
                  {...triggerProps}
                  className="focus-marker-pop-anchor"
                  style={{ left, top: topPx }}
                />
              )}
            </Popover>
          );
        })()}

        {showFollowHelp && !editing && !pickingMany && (
          <div role="status" className="stage-follow-help">
            <span>{followReadyCount === 0 ? t("focus.followSetupHint") : followDisabledTitle}</span>
            {followReadyCount === 0 && <Button size="sm" label={t("focus.setupFollow")}
              onClick={() => { setShowFollowHelp(false); onSetupFollow?.(); }} />}
            <Button size="sm" variant="ghost" label={t("common.close")} onClick={() => setShowFollowHelp(false)} />
          </div>
        )}

        {/* Followspot or Marquee active status bar (Top-Left, Hall mode) */}
        {!editing && followActive && (
          <div className="stage-follow-status" role="status" data-follow-status>
            <Badge variant="accent" label={t("focus.followActiveBadge", { count: followHeadIds.length })} />
            {followPanWrapIds.length > 0 && (
              <Badge
                variant="warning"
                label={t("focus.panWrapWarning", {
                  ids: followPanWrapIds.map((id) => `#${id}`).join(", "),
                })}
              />
            )}
            <span className="stage-follow-hint">{t("focus.followHint")}</span>
          </div>
        )}
        {!editing && !followActive && marqueeActive && (
          <div className="stage-follow-status" role="status" data-marquee-status>
            <Badge variant="accent" label={t("layout.marquee")} />
            <span className="stage-follow-hint">{t("layout.marqueeFooterHint")}</span>
          </div>
        )}
        {!editing && !followActive && !marqueeActive && chaserOverlay?.clickOrderMode && (
          <div className="stage-follow-status" role="status" data-chaser-click-status>
            <Badge variant="accent" label={t("chaser.clickOrderBadge", { count: chaserOverlay.orderedIds?.length || 0 })} />
            <span className="stage-follow-hint">{t("chaser.clickOrderHint")}</span>
          </div>
        )}

        {/* Cluster 2 (Bottom-Right): Compact Zoom Controls (− 100% +) in BOTH Hall & Layout */}
        <div className="zoom-controls" aria-label={t("hall.plan")}>
          {!editing && <LockedFixturesCornerButton state={state} selectionEditing={pickingMany} onSelect={onSelectMany} />}
          <button
            type="button"
            aria-label={t("hall.zoomOut")}
            onClick={() => zoomAround(zoomRef.current / 1.2)}
          >
            <Icon name="minus" size={14} />
          </button>
          <button
            type="button"
            className="zoom-reset-btn"
            aria-label={t("common.resetView")}
            title={t("common.resetView")}
            onClick={resetView}
          >
            {Math.round(z * 100)}%
          </button>
          <button
            type="button"
            aria-label={t("hall.zoomIn")}
            onClick={() => zoomAround(zoomRef.current * 1.2)}
          >
            <Icon name="plus" size={14} />
          </button>
        </div>

        {groupsOpen && groupOptions && (
          <div
            ref={groupPopup}
            id={groupPopupId}
            tabIndex={-1}
            role="region"
            className="local-detail hall-popup hall-groups"
            data-shortcut-layer="hall-groups"
            aria-label={t("hall.groups")}
          >
            <div>
              <b>{t("hall.groups")}</b>
              <button
                data-shortcut-dismiss
                aria-label={t("common.close")}
                onClick={() => {
                  setGroupsOpen(false);
                  groupToggle.current?.focus();
                }}
              >
                <Icon name="close" size={16} />
              </button>
            </div>
            <div className="hall-group-list">
              {groupOptions.map((group) => {
                const available = availableGroupIds(group, fixtures).length;
                const total = group.fixtures?.length || 0;
                return (
                  <button
                    key={group.id}
                    data-hall-group={group.id}
                    disabled={!selectable || busy || available === 0}
                    onClick={async () => {
                      setGroupsOpen(false);
                      await onSelectGroup(group);
                      if (document.activeElement === document.body) groupToggle.current?.focus();
                    }}
                  >
                    <strong>{group.label || group.name || group.id}</strong>
                    <small>
                      {t(isLocal(group) ? "fixtures.localGroup" : "fixtures.consoleGroup")} ·{" "}
                      {t("shell.fixtureCount", { count: total })}
                    </small>
                    {available !== total && <small>{t("hall.availableCount", { count: available })}</small>}
                  </button>
                );
              })}
            </div>
            {!groupOptions.length && <small>{t("hall.noGroups")}</small>}
          </div>
        )}

        {candidates?.length > 0 && (
          <div
            ref={detailsPanel}
            className={`local-detail ${editing ? "" : "hall-popup hall-candidates"}`}
            data-shortcut-layer="local-area"
            data-cluster-popup=""
            role="region"
            aria-label={t(editing ? "hall.zoomedArea" : "hall.chooseFixture")}
          >
            <div>
              <b>{t(editing ? "hall.preciseSelection" : "hall.chooseFixture")}</b>
              <button data-shortcut-dismiss aria-label={t("hall.closeArea")} onClick={() => closeDetail()}>
                <Icon name="close" size={16} />
              </button>
            </div>
            <div className="detail-fixtures">
              {candidates.map((f) => {
                const checked = selection.includes(f.id);
                if (!editing) {
                  return (
                    <div
                      key={f.id}
                      className={`cluster-row ${checked ? "selected" : ""}`}
                      data-cluster-fixture={f.id}
                      onPointerEnter={() => setCandidate(f.id)}
                      onPointerLeave={() => setCandidate((prev) => (prev === f.id ? null : prev))}
                      onFocus={() => setCandidate(f.id)}
                      onBlur={() => setCandidate((prev) => (prev === f.id ? null : prev))}
                    >
                      <CheckboxInput
                        label={`${f.label || f.id} · ID ${f.id}`}
                        isLabelHidden
                        value={checked}
                        isDisabled={busy || !selectable}
                        onChange={(nextChecked) => {
                          const nextIds = nextChecked
                            ? [...new Set([...selection, f.id])]
                            : selection.filter((id) => id !== f.id);
                          if (onSelectMany) onSelectMany(nextIds);
                          else onSelect(f.id, true);
                        }}
                      />
                      <button
                        type="button"
                        className="cluster-row-btn"
                        aria-label={`${f.label || f.id}, ID ${f.id}`}
                        aria-pressed={checked}
                        disabled={busy || !selectable}
                        onClick={() => {
                          const nextIds = checked
                            ? selection.filter((id) => id !== f.id)
                            : [...new Set([...selection, f.id])];
                          if (onSelectMany) onSelectMany(nextIds);
                          else onSelect(f.id, true);
                          closeDetail();
                        }}
                      >
                        {glyph(f, "catalog")}
                        <span>
                          <strong>{f.label || f.id}</strong>ID {f.id}
                        </span>
                      </button>
                    </div>
                  );
                }
                return (
                  <button
                    key={f.id}
                    aria-label={t("hall.pickFixtureId", { id: f.id })}
                    aria-pressed={checked}
                    onClick={(e) => {
                      onSelect(f.id, e.shiftKey);
                    }}
                  >
                    {glyph(f, "catalog")}
                    <span>ID {f.id}</span>
                  </button>
                );
              })}
            </div>
            {!editing && (
              <div className="cluster-actions">
                <Button
                  data-cluster-select-all=""
                  label={t("hall.selectAllCluster", { count: candidates.length })}
                  variant="primary"
                  size="sm"
                  isDisabled={busy || !selectable}
                  onClick={() => {
                    const clusterIds = candidates.map((c) => c.id);
                    if (onSelectMany) onSelectMany(clusterIds);
                    else clusterIds.forEach((id, i) => onSelect(id, i > 0));
                  }}
                />
                <Button
                  label={t("hall.clusterApply")}
                  variant="secondary"
                  size="sm"
                  onClick={() => closeDetail()}
                />
              </div>
            )}
            {editing && <small>{t("hall.areaHint")}</small>}
          </div>
        )}
      </div>

      {pickingMany && (
        <div className="hall-draft" data-shortcut-layer="hall-draft" ref={draftControls} tabIndex={-1}>
          <output aria-live="polite">{t("hall.draftCount", { count: draftIds.length })}</output>
          <div className="hall-draft-actions">
            <button className="hall-tool" data-shortcut-dismiss disabled={busy} onClick={onCancelDraft}>
              {t("common.cancel")}
            </button>
            <button
              className="hall-tool hall-apply"
              disabled={busy}
              onClick={async () => {
                if (!(await onApplyDraft())) draftControls.current?.focus();
              }}
            >
              {t(busy ? "inspector.confirmingSelection" : "hall.applySelection")}
            </button>
          </div>
        </div>
      )}

      {editing && (
        <div className="stage-footer">
          {marqueeActive ? (
            <span className="stage-footer-marquee" data-marquee-hint="">
              {t("layout.marqueeFooterHint")}
            </span>
          ) : (
            <span>
              <kbd>Shift</kbd> {t("hall.gestureHint")} · {t("hall.orbitHint", { key: orbitKeyLabel })}
            </span>
          )}
          <div>
            <button aria-pressed={ids} className={ids ? "on" : ""} onClick={() => setIds(!ids)}>
              ID
            </button>
            <button aria-pressed={beams} className={beams ? "on" : ""} onClick={() => setBeams(!beams)}>
              {t("hall.beams")}
            </button>
          </div>
        </div>
      )}
    </section>
  );
}
