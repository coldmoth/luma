import { useLanguage } from "./Language.jsx";
import { errorMessage } from "./errors.mjs";
import React, {useEffect, useRef, useState} from 'react';
import { Badge } from "@astryxdesign/core/Badge";
import { Banner } from "@astryxdesign/core/Banner";
import { Button } from "@astryxdesign/core/Button";
import { Card } from "@astryxdesign/core/Card";
import { CheckboxInput } from "@astryxdesign/core/CheckboxInput";
import { Collapsible } from "@astryxdesign/core/Collapsible";
import { Dialog, DialogHeader } from "@astryxdesign/core/Dialog";
import { InternationalizationProvider } from "@astryxdesign/core/i18n";
import { NumberInput } from "@astryxdesign/core/NumberInput";
import { SegmentedControl, SegmentedControlItem } from "@astryxdesign/core/SegmentedControl";
import { Selector } from "@astryxdesign/core/Selector";
import { TextInput } from "@astryxdesign/core/TextInput";
import { Icon } from "./Icons.jsx";
import { DesignGlyph } from "./DesignGlyphs.jsx";
import FocusCalibrator from "./FocusCalibrator.jsx";
import Stage from './Stage.jsx';
import {bridge} from './client.mjs';
import {
  fixtureAngle,
  fixtureKind,
  stageRect,
  stageGeometry,
  isCornerStage,
  calibratedHeadIds,
  alignFixtures,
  distributeFixtures,
  lineUpFixtures,
  placeFixturesOnTruss,
  bindFixtureToTruss,
  applyTrussToFixtures,
  FOCUS_MARKER_ICONS,
  FOCUS_MARKER_COLORS,
  DEFAULT_HALL,
} from './model.mjs';
import './layout.css';

const ICON_GRID_ORDER = ["bar", "head", "par", "fresnel", "profile", "washer", "generic"];

const visualState = f => ({
  id: f.id,
  x: f.x ?? null,
  y: f.y ?? null,
  rot: f.rot ?? null,
  icon: f.icon ?? null,
  z: f.z ?? null,
  truss_id: f.truss_id ?? null,
  truss_t: f.truss_t ?? null,
});
const copy = v => JSON.parse(JSON.stringify(v));
const metres = (v,size) => Number(((v ?? .5)*size).toFixed(2));

export default function LayoutWorkspace({state,visuals,onVisualSaved}) {
  const { t } = useLanguage();
  const ready = bridge.ready("layout_save");
  const hallReady = bridge.ready("hall_save");
  const markerReady = bridge.ready("focus_marker_save");
  const trussReady = bridge.ready("truss_save");
  const [top,setTop]=useState(true),[ids,setIds]=useState(true),[beams,setBeams]=useState(false);
  const [snapEnabled,setSnapEnabled]=useState(true),[marqueeActive,setMarqueeActive]=useState(false);
  const [selection,setSelection]=useState([]), [selectedMarkerId,setSelectedMarkerId]=useState(null),
    [selectedTrussId,setSelectedTrussId]=useState(null),
    [preview,setPreview]=useState(null), [multiPreview,setMultiPreview]=useState(null),
    [markerPreview,setMarkerPreview]=useState(null), [trussPreview,setTrussPreview]=useState(null),
    [calibratingMarkerId,setCalibratingMarkerId]=useState(null),
    [pending,setPending]=useState(null), [status,setStatus]=useState('idle'),
    [error,setError]=useState(''), [geometryDirty,setGeometryDirty]=useState(false), [fixtureDirty,setFixtureDirty]=useState(false), [history,setHistory]=useState({past:[],future:[]});
  const saving=useRef(false), current=useRef(state.config);
  const hlPing=useRef(null), hlEditing=useRef(false), hlOwned=useRef(false);
  const [hlBusy,setHlBusy]=useState(false), [hlError,setHlError]=useState('');
  const [xmlModalOpen, setXmlModalOpen] = useState(false);
  current.current=state.config;
  const fixtures=state.config?.fixtures || [], hall=state.config?.hall ?? DEFAULT_HALL,
    focusMarkers=state.config?.focus_markers || [],
    trusses=state.config?.trusses || [],
    selectedMarker=focusMarkers.find(m=>m.id===selectedMarkerId) || null,
    selectedTruss=selectedMarker ? null : trusses.find(tr=>tr.id===selectedTrussId) || null,
    selectedFixtures=selectedMarker || selectedTruss ? [] : fixtures.filter(f=>selection.includes(f.id)),
    fixture=selectedMarker || selectedTruss || selection.length !== 1 ? null : fixtures.find(f=>f.id===selection[0]),
    busy=status==='saving';
  const hl = state.status?.highlight || { state: "idle", available: [], zone: [], target: null, reason: "" };
  const hlState = hl.state || "idle";
  const allowHighlight = state.status?.safety?.allow_highlight === true;
  const highlightBlock = bridge.blockReason("highlight");
  const highlightOffBlock = bridge.blockReason("highlight_off");

  function clearHighlightTimer() {
    if (hlPing.current) {
      clearInterval(hlPing.current);
      hlPing.current = null;
    }
  }

  useEffect(() => {
    if (hlState !== "active") {
      clearHighlightTimer();
      hlOwned.current = false;
    }
  }, [hlState]);

  useEffect(() => {
    return () => {
      clearHighlightTimer();
      const wasOwned = hlOwned.current;
      const wasEditing = hlEditing.current;
      hlOwned.current = false;
      hlEditing.current = false;
      if (bridge.state.connected) {
        if (wasOwned && !bridge.blockReason("highlight_off")) {
          bridge.action({ a: "highlight_off" }).catch(() => {});
        }
        if (wasEditing && !bridge.blockReason("edit_end")) {
          bridge.action({ a: "edit_end" }).catch(() => {});
        }
      }
    };
  }, []);

  async function startHighlight(fid) {
    if (hlBusy || !fid) return;
    setHlBusy(true);
    setHlError('');
    try {
      await bridge.action({ a: "edit_begin" });
      hlEditing.current = true;
      await bridge.action({ a: "highlight", id: fid });
      hlOwned.current = true;
      clearHighlightTimer();
      hlPing.current = setInterval(() => {
        if (bridge.state.connected && !bridge.blockReason("highlight_ping")) {
          bridge.action({ a: "highlight_ping" }).catch(() => {});
        }
      }, 3000);
    } catch (e) {
      if (hlEditing.current && !hlOwned.current && bridge.state.connected && !bridge.blockReason("edit_end")) {
        hlEditing.current = false;
        bridge.action({ a: "edit_end" }).catch(() => {});
      }
      setHlError(e.err || errorMessage(e, t) || e.message || String(e));
    } finally {
      setHlBusy(false);
    }
  }

  async function stopHighlight() {
    if (hlBusy) return;
    setHlBusy(true);
    setHlError('');
    try {
      clearHighlightTimer();
      await bridge.action({ a: "highlight_off" });
      hlOwned.current = false;
      if (hlEditing.current && bridge.state.connected && !bridge.blockReason("edit_end")) {
        await bridge.action({ a: "edit_end" }).catch(() => {});
        hlEditing.current = false;
      }
    } catch (e) {
      setHlError(e.err || errorMessage(e, t) || e.message || String(e));
    } finally {
      setHlBusy(false);
    }
  }
  async function write(change, mode='edit') {
    const action =
      change.kind === "hall"
        ? "hall_save"
        : change.kind === "marker"
          ? "focus_marker_save"
          : change.kind === "truss"
            ? "truss_save"
            : "layout_save";
    if (saving.current || !bridge.ready(action)) return false;
    saving.current=true;setStatus('saving');setError('');
    setPending(change.kind === 'fixtures' ? change.after : null);
    setPreview(null);setMultiPreview(null);setMarkerPreview(null);setTrussPreview(null);
    try {
      const payload =
        change.kind === 'hall'
          ? { a: 'hall_save', hall: change.after }
          : change.kind === 'marker'
            ? { a: 'focus_marker_save', ...change.after }
            : change.kind === 'truss'
              ? { a: 'truss_save', ...change.after }
              : { a: 'layout_save', pos: change.after };
      await bridge.action(payload);
      setHistory(h=>mode==='undo' ? {past:h.past.slice(0,-1),future:[...h.future,change.original]}
        : mode==='redo' ? {past:[...h.past,change.original],future:h.future.slice(0,-1)}
        : {past:[...h.past,change].slice(-100),future:[]});
      if(change.kind==='fixtures')for(const f of change.after)onVisualSaved?.(f.id);
      setStatus('saved');return true;
    } catch(e) {setError(e);setStatus('error');return false;}
    finally {saving.current=false;setPending(null);}
  }
  function saveFixture(patch) {
    const f=current.current.fixtures.find(f=>f.id===patch.id);
    if (!f) return Promise.resolve(false);
    const before=visualState(f), after={...before,...patch};
    if (JSON.stringify(before)===JSON.stringify(after)) {setPreview(null);setStatus('saved');setError('');return Promise.resolve(true);}
    return write({kind:'fixtures',before:[before],after:[after]});
  }
  function saveFixtures(patches) {
    if (!Array.isArray(patches) || !patches.length) return Promise.resolve(false);
    const before = [], after = [];
    for (const patch of patches) {
      const f = current.current.fixtures.find(item => item.id === patch.id);
      if (!f) continue;
      const b = visualState(f);
      const a = { ...b, ...patch };
      if (JSON.stringify(b) !== JSON.stringify(a)) {
        before.push(b);
        after.push(a);
      }
    }
    if (!after.length) {setMultiPreview(null);setStatus('saved');setError('');return Promise.resolve(true);}
    return write({kind:'fixtures',before,after});
  }
  function saveTruss(patch) {
    const tr = (current.current?.trusses || []).find(item => item.id === patch.id);
    if (!tr) return Promise.resolve(false);
    const pick = item => ({id:item.id,label:item.label,x1:item.x1,y1:item.y1,x2:item.x2,y2:item.y2,z:item.z ?? null});
    const before = pick(tr), after = { ...before, ...patch };
    if (JSON.stringify(before) === JSON.stringify(after)) {setTrussPreview(null);setStatus('saved');setError('');return Promise.resolve(true);}
    return write({kind:'truss',before,after});
  }
  async function addTruss() {
    if (saving.current || !bridge.ready("truss_save")) return;
    saving.current=true;setStatus('saving');setError('');
    try {
      const count = (current.current?.trusses || []).length;
      const geom = stageGeometry(hall);
      let x1 = 0.15, y1 = 0.28, x2 = 0.85, y2 = 0.28;
      if (geom.isCorner && geom.edges.length > 0) {
        const [[ex1, ey1], [ex2, ey2]] = geom.edges[0];
        const shiftX = geom.stage.endsWith("right") ? -0.06 : 0.06;
        const shiftY = geom.stage.startsWith("bottom") ? -0.06 : 0.06;
        x1 = Math.max(0.05, Math.min(0.95, Number((ex1 + shiftX * (count % 3 + 1)).toFixed(3))));
        y1 = Math.max(0.05, Math.min(0.95, Number((ey1 + shiftY * (count % 3 + 1)).toFixed(3))));
        x2 = Math.max(0.05, Math.min(0.95, Number((ex2 + shiftX * (count % 3 + 1)).toFixed(3))));
        y2 = Math.max(0.05, Math.min(0.95, Number((ey2 + shiftY * (count % 3 + 1)).toFixed(3))));
      } else {
        const stepOffset = (count % 4) * 0.14;
        if (hall.stage === "left" || hall.stage === "right") {
          const xBase = hall.stage === "right" ? 0.72 - stepOffset : 0.28 + stepOffset;
          x1 = x2 = Math.max(0.08, Math.min(0.92, Number(xBase.toFixed(3))));
          y1 = 0.15; y2 = 0.85;
        } else {
          const yBase = hall.stage === "bottom" ? 0.72 - stepOffset : 0.28 + stepOffset;
          x1 = 0.15; x2 = 0.85;
          y1 = y2 = Math.max(0.08, Math.min(0.92, Number(yBase.toFixed(3))));
        }
      }
      const defaultZ = Math.max(2, Math.min(30, Number(((hall.ceilingHeight ?? 6) - 0.5).toFixed(1))));
      const res = await bridge.action({
        a: "truss_save",
        label: t("truss.defaultName", { n: count + 1 }),
        x1, y1, x2, y2,
        z: defaultZ,
      });
      if (res?.truss?.id) {
        setSelection([]);
        setSelectedMarkerId(null);
        setSelectedTrussId(res.truss.id);
      }
      setStatus('saved');
    } catch (e) {
      setError(e);setStatus('error');
    } finally {
      saving.current=false;
    }
  }
  async function deleteTruss(trussId) {
    if (saving.current || !bridge.ready("truss_delete")) return;
    saving.current=true;setStatus('saving');setError('');
    try {
      await bridge.action({ a: "truss_delete", id: trussId });
      if (selectedTrussId === trussId) setSelectedTrussId(null);
      setStatus('saved');
    } catch (e) {
      setError(e);setStatus('error');
    } finally {
      saving.current=false;
    }
  }
  function saveMarker(patch) {
    const m=(current.current?.focus_markers || []).find(item=>item.id===patch.id);
    if (!m) return Promise.resolve(false);
    const pick = item => ({id:item.id,label:item.label,icon:item.icon || 'target',color:item.color || '#f59e0b',x:item.x,y:item.y});
    const before=pick(m), after={...before,...patch};
    if (JSON.stringify(before)===JSON.stringify(after)) {setMarkerPreview(null);setStatus('saved');setError('');return Promise.resolve(true);}
    return write({kind:'marker',before,after});
  }
  async function addFocusMarker() {
    if (saving.current || !bridge.ready("focus_marker_save")) return;
    saving.current=true;setStatus('saving');setError('');
    try {
      const geom = stageGeometry(hall);
      const count = (current.current?.focus_markers || []).length;
      const offset = (count % 5) * 0.04 - 0.08;
      const x = Math.max(0.05, Math.min(0.95, Number((geom.center[0] + offset).toFixed(3))));
      const y = Math.max(0.05, Math.min(0.95, Number((geom.center[1]).toFixed(3))));
      const res = await bridge.action({
        a: "focus_marker_save",
        label: t("focus.markerDefaultName", { n: count + 1 }),
        icon: "target",
        color: FOCUS_MARKER_COLORS[count % FOCUS_MARKER_COLORS.length],
        x,
        y,
      });
      if (res?.marker?.id) {
        setSelection([]);
        setSelectedTrussId(null);
        setSelectedMarkerId(res.marker.id);
      }
      setStatus('saved');
    } catch (e) {
      setError(e);setStatus('error');
    } finally {
      saving.current=false;
    }
  }
  async function deleteFocusMarker(markerId) {
    if (saving.current || !bridge.ready("focus_marker_delete")) return;
    saving.current=true;setStatus('saving');setError('');
    try {
      await bridge.action({ a: "focus_marker_delete", id: markerId });
      if (selectedMarkerId === markerId) setSelectedMarkerId(null);
      if (calibratingMarkerId === markerId) setCalibratingMarkerId(null);
      setStatus('saved');
    } catch (e) {
      setError(e);setStatus('error');
    } finally {
      saving.current=false;
    }
  }
  function undo() {
    const entry=history.past.at(-1);
    if(entry && !preview && !multiPreview && !trussPreview && !geometryDirty && !fixtureDirty) write({...entry,after:entry.before,original:entry},'undo');
  }
  function redo() {
    const entry=history.future.at(-1);
    if(entry && !preview && !multiPreview && !trussPreview && !geometryDirty && !fixtureDirty) write({...entry,original:entry},'redo');
  }
  useEffect(()=>{
    const key=e=>{
      if(document.querySelector('dialog[open]'))return;
      if(e.target?.closest?.('input,textarea,select,[contenteditable="true"],[contenteditable=""]'))return;
      if((e.ctrlKey || e.metaKey) && ['KeyZ','KeyY'].includes(e.code)){
        e.preventDefault();if(e.code==='KeyY' || e.shiftKey)redo();else undo();
      }
    };
    document.addEventListener('keydown',key);return()=>document.removeEventListener('keydown',key);
  },[history,preview,multiPreview,trussPreview,geometryDirty,fixtureDirty,hallReady,ready,trussReady]);
  const patchList = Array.isArray(pending) ? pending : Array.isArray(multiPreview) ? multiPreview : preview ? [preview] : [];
  const patchById = Object.fromEntries(patchList.map((item) => [item.id, item]));
  const previewedTrusses = trusses.map((tr) =>
    trussPreview?.id === tr.id
      ? { ...tr, ...trussPreview, z: trussPreview.z === null ? undefined : trussPreview.z ?? tr.z }
      : tr,
  );
  const activeTrussPreview = trussPreview
    ? previewedTrusses.find((tr) => tr.id === trussPreview.id) || null
    : null;
  const baseFixtures = activeTrussPreview
    ? applyTrussToFixtures(fixtures, activeTrussPreview)
    : fixtures;
  const rendered={
      ...state,
      config:{
        ...state.config,
        fixtures:baseFixtures.map(f=>{
          const pt = patchById[f.id];
          if (!pt) return f;
          return {
            ...f,
            ...pt,
            rot: pt.rot === null ? undefined : pt.rot ?? f.rot,
            z: pt.z === null ? undefined : pt.z ?? f.z,
            truss_id: pt.truss_id === null ? undefined : pt.truss_id ?? f.truss_id,
            truss_t: pt.truss_t === null ? undefined : pt.truss_t ?? f.truss_t,
          };
        }),
        focus_markers:focusMarkers.map(m=>markerPreview?.id===m.id ? {...m,...markerPreview} : m),
        trusses:previewedTrusses,
      },
    };
  function select(id,shift) {
    if(saving.current)return;
    setPreview(null);
    setMultiPreview(null);
    setMarkerPreview(null);
    setTrussPreview(null);
    setSelectedMarkerId(null);
    setSelectedTrussId(null);
    setSelection(old=>shift ? old.includes(id)?old.filter(i=>i!==id):[...old,id] : [id]);
  }
  function selectMany(idsList) {
    if(saving.current)return;
    setPreview(null);
    setMultiPreview(null);
    setMarkerPreview(null);
    setTrussPreview(null);
    setSelectedMarkerId(null);
    setSelectedTrussId(null);
    setSelection([...new Set(idsList || [])]);
  }
  function selectMarker(m) {
    if(saving.current)return;
    setPreview(null);
    setMultiPreview(null);
    setMarkerPreview(null);
    setTrussPreview(null);
    setSelection([]);
    setSelectedTrussId(null);
    setSelectedMarkerId(m?.id ?? null);
  }
  function selectTruss(tr) {
    if(saving.current)return;
    setPreview(null);
    setMultiPreview(null);
    setMarkerPreview(null);
    setTrussPreview(null);
    setSelection([]);
    setSelectedMarkerId(null);
    setSelectedTrussId(tr?.id ?? null);
  }
  const hasPreview = Boolean(preview || multiPreview || markerPreview || trussPreview);
  const message=busy?t("common.saving"):error?t("layout.saveFailed"):hasPreview || geometryDirty || fixtureDirty?t("layout.unsaved"):status==='saved'?t("common.saved"):t("layout.localPlan");
  const patchedVisuals = { ...visuals };
  for (const pt of patchList) {
    if (pt.icon) patchedVisuals[pt.id] = pt.icon;
  }
  return <div className="layout-workspace">
    <div className="layout-toolbar">
      <div className="layout-history">
        <button type="button" className="layout-history-btn" aria-label={t("layout.undo")} disabled={!ready || busy || hasPreview || geometryDirty || fixtureDirty || !history.past.length} onClick={undo} title="Ctrl/⌘+Z">
          <Icon name="undo" size={14} />
          <span>{t("layout.undo")}</span>
        </button>
        <button type="button" className="layout-history-btn" aria-label={t("layout.redo")} disabled={!ready || busy || hasPreview || geometryDirty || fixtureDirty || !history.future.length} onClick={redo} title="Ctrl/⌘+Shift+Z">
          <Icon name="redo" size={14} />
          <span>{t("layout.redo")}</span>
        </button>
        <span title={t("layout.snapTitle")}>
          <Button
            data-snap-toggle=""
            label={t("layout.snap")}
            variant={snapEnabled ? "primary" : "secondary"}
            size="sm"
            icon={<Icon name="magnet" size={14} />}
            aria-pressed={snapEnabled}
            onClick={() => setSnapEnabled((v) => !v)}
          />
        </span>
        <span title={t("layout.marqueeTitle")}>
          <Button
            data-layout-marquee=""
            label={t("layout.marquee")}
            variant={marqueeActive ? "primary" : "secondary"}
            size="sm"
            icon={<Icon name="marquee" size={14} />}
            aria-pressed={marqueeActive}
            onClick={() => setMarqueeActive((v) => !v)}
          />
        </span>
      </div>
      <div className="layout-toolbar-right">
        <span className={`layout-status ${error?'error':''}`} role="status" aria-live="polite">{message}</span>
        <Button
          data-add-truss=""
          label={`+ ${t("truss.add")}`}
          variant="secondary"
          size="sm"
          icon={<Icon name="truss" size={14} />}
          isDisabled={!trussReady || busy}
          onClick={addTruss}
        />
        <Button
          label={`+ ${t("focus.addMarker")}`}
          variant="primary"
          size="sm"
          icon={<Icon name="target" size={14} />}
          isDisabled={!markerReady || busy}
          onClick={addFocusMarker}
        />
        <Button
          label={t("layout.ma2Xml")}
          variant="secondary"
          size="sm"
          icon={<Icon name="layout" size={14} />}
          isDisabled={busy}
          onClick={() => setXmlModalOpen(true)}
        />
      </div>
    </div>
    {error && <div className="layout-error" role="alert">{t("layout.saveFailedHint", { error: errorMessage(error, t) })}</div>}
    <div className="layout-canvas">
      <Stage
        {...{top,setTop,ids,setIds,beams,setBeams,snapEnabled,marqueeActive,setMarqueeActive}}
        visuals={patchedVisuals}
        state={rendered}
        selection={selection}
        selectedMarkerId={selectedMarkerId}
        selectedTrussId={selectedTrussId}
        onSelect={select}
        onSelectMany={selectMany}
        onSelectMarker={selectMarker}
        onPlaceMarker={saveMarker}
        onPreviewMarker={setMarkerPreview}
        onSelectTruss={selectTruss}
        onPlaceTruss={saveTruss}
        onPreviewTruss={setTrussPreview}
        onClear={()=>{setSelection([]);setSelectedMarkerId(null);setSelectedTrussId(null);setPreview(null);setMultiPreview(null);setMarkerPreview(null);setTrussPreview(null);}}
        editing
        locked={!ready || busy}
        onPlace={saveFixture}
        onPlaceMany={saveFixtures}
        onPreview={setPreview}
        onPreviewMany={setMultiPreview}
      />
    </div>
    <aside className="layout-inspector" aria-label={t("layout.properties")}>
      <div className="layout-inspector-title">
        <b>
          {selectedTruss
            ? t("truss.properties")
            : selectedMarker
              ? t("focus.markerProperties")
              : selection.length >= 2
                ? t("layout.alignTitle")
                : t("layout.fixtureProperties")}
        </b>
        <span>
          {selectedTruss
            ? selectedTruss.label
            : selectedMarker
              ? selectedMarker.label
              : selection.length
                ? t("common.selectedCount", { count: selection.length })
                : t("common.noSelection")}
        </span>
      </div>
      <details className="layout-geometry"><summary>{t("layout.geometry")} <span>{t("layout.roomStage")}</span></summary>
        <HallGeometry hall={hall} ready={hallReady&&!busy} onDirty={setGeometryDirty} onSave={after=>write({kind:'hall',before:copy(hall),after})}/>
      </details>
      {selectedTruss ? (
        <TrussFields
          key={selectedTruss.id}
          truss={selectedTruss}
          fixtures={fixtures}
          hall={hall}
          ready={trussReady && !busy}
          gesture={trussPreview}
          onPreview={setTrussPreview}
          onDirty={setFixtureDirty}
          onSave={saveTruss}
          onDetachAll={(boundList) =>
            saveFixtures(
              boundList.map((item) => ({
                id: item.id,
                truss_id: null,
                truss_t: null,
              })),
            )
          }
          onDelete={() => deleteTruss(selectedTruss.id)}
        />
      ) : selectedMarker ? (
        <MarkerFields
          key={selectedMarker.id}
          marker={selectedMarker}
          fixtures={fixtures}
          config={state.config}
          hall={hall}
          ready={markerReady && !busy}
          gesture={markerPreview}
          onPreview={setMarkerPreview}
          onDirty={setFixtureDirty}
          onSave={saveMarker}
          onCalibrate={() => setCalibratingMarkerId(selectedMarker.id)}
          onDelete={() => deleteFocusMarker(selectedMarker.id)}
        />
      ) : selection.length >= 2 ? (
        <AlignPanel
          fixtures={selectedFixtures}
          trusses={trusses}
          hall={hall}
          ready={ready && !busy}
          onApply={saveFixtures}
        />
      ) : (
        <>
          {fixture && (
            <HighlightPanel
              fixture={fixture}
              hl={hl}
              allowHighlight={allowHighlight}
              highlightBlock={highlightBlock}
              highlightOffBlock={highlightOffBlock}
              hlBusy={hlBusy}
              hlError={hlError}
              onStart={() => startHighlight(fixture.id)}
              onStop={stopHighlight}
            />
          )}
          {fixture ? <LayoutFields key={fixture.id} fixture={fixture} hall={hall} trusses={trusses} ready={ready&&!busy} visual={visuals[fixture.id]} gesture={preview}
            onPreview={setPreview} onDirty={setFixtureDirty} onSave={saveFixture}/> : <p className="layout-hint">{t("layout.selectHint")}</p>}
        </>
      )}
      {trusses.length > 0 && (
        <details className="layout-fixture-list" open={Boolean(selectedTruss)}>
          <summary>{t("truss.list")} · {t("shell.number", { value: trusses.length })}</summary>
          <div>
            {trusses.map((tr) => (
              <button
                key={tr.id}
                type="button"
                data-truss-list-item={tr.id}
                aria-pressed={selectedTrussId === tr.id}
                onClick={() => selectTruss(tr)}
              >
                <span style={{ color: "#38bdf8", display: "inline-flex" }}>
                  <Icon name="truss" size={13} />
                </span>
                <span>{tr.label}</span>
                {Number.isFinite(tr.z) && <small>{tr.z}m</small>}
              </button>
            ))}
          </div>
        </details>
      )}
      {focusMarkers.length > 0 && (
        <details className="layout-fixture-list" open={Boolean(selectedMarker)}>
          <summary>{t("focus.markers")} · {t("shell.number", { value: focusMarkers.length })}</summary>
          <div>
            {focusMarkers.map((m) => {
              const calCount = calibratedHeadIds(m, fixtures, state.config).length;
              return (
                <button
                  key={m.id}
                  type="button"
                  data-marker-list-item={m.id}
                  aria-pressed={selectedMarkerId === m.id}
                  onClick={() => selectMarker(m)}
                >
                  <span style={{ color: m.color || "#f59e0b", display: "inline-flex" }}>
                    <Icon name={m.icon || "target"} size={13} />
                  </span>
                  <span>{m.label}</span>
                  <small>{calCount}</small>
                </button>
              );
            })}
          </div>
        </details>
      )}
      <details className="layout-fixture-list"><summary>{t("shell.allFixtures")} · {t("shell.number", { value: fixtures.length })}</summary><div>{fixtures.map(f=><button key={f.id} aria-pressed={selection.includes(f.id)} onClick={e=>select(f.id,e.shiftKey)}>#{f.id} <span>{f.label}</span></button>)}</div></details>
      <p className="layout-hint">{t("layout.rotationHint")}</p>
    </aside>
    {xmlModalOpen && (
      <Ma2LayoutXmlModal
        state={state}
        disabled={busy}
        onClose={() => setXmlModalOpen(false)}
      />
    )}
    {calibratingMarkerId && (
      <FocusCalibrator
        state={state}
        markerId={calibratingMarkerId}
        onClose={() => setCalibratingMarkerId(null)}
      />
    )}
  </div>;
}

function HighlightPanel({ fixture, hl, allowHighlight, highlightBlock, highlightOffBlock, hlBusy, hlError, onStart, onStop }) {
  const { t } = useLanguage();
  const hlState = hl.state || "idle";
  const isTarget = hlState === "active" && hl.target === fixture.id;
  const zoneList = hlState === "active" && Array.isArray(hl.zone) && hl.zone.length ? hl.zone : (hl.available || []);
  const inZone = zoneList.includes(fixture.id);
  const blockText = !allowHighlight
    ? t("layout.highlightBlockedFlag")
    : hlState === "stuck"
      ? t("layout.highlightStuckNote", { reason: hl.reason || t("layout.highlightStuckDefault") })
      : highlightBlock
        ? errorMessage(highlightBlock, t)
        : !inZone
          ? t("layout.highlightOutsideZone")
          : "";
  const canHighlight = !hlBusy && !blockText;
  return (
    <section className={`layout-highlight ${hlState !== "idle" ? hlState : ""}`} aria-label={t("layout.highlightTitle")}>
      <div className="layout-highlight-head">
        <b>{t("layout.highlightTitle")}</b>
        <span className={`layout-highlight-state ${hlState}`}>
          {t(hlState === "active" ? "layout.highlightActive" : hlState === "stuck" ? "layout.highlightStuck" : "layout.highlightIdle")}
        </span>
      </div>
      <small>
        {isTarget
          ? t("layout.highlightCurrentFixture", { id: fixture.id, count: zoneList.length })
          : t("layout.highlightZoneInfo", { id: fixture.id, count: zoneList.length })}
      </small>
      {blockText && <small className="layout-highlight-note">{blockText}</small>}
      {hlError && <div className="layout-ma2-err" role="alert">{hlError}</div>}
      <div className="layout-highlight-actions">
        {isTarget ? (
          <button
            type="button"
            className="layout-highlight-stop"
            disabled={hlBusy || !!highlightOffBlock}
            title={errorMessage(highlightOffBlock, t)}
            onClick={onStop}
          >
            {hlBusy ? t("common.saving") : t("layout.highlightTurnOff")}
          </button>
        ) : (
          <button
            type="button"
            className="layout-highlight-btn"
            disabled={!canHighlight}
            title={blockText || undefined}
            onClick={onStart}
          >
            {hlBusy ? t("common.saving") : t("layout.highlightBtn")}
          </button>
        )}
      </div>
    </section>
  );
}

function LayoutFields({fixture:f,hall,trusses=[],ready,visual,gesture,onPreview,onSave,onDirty}) {
  const { t } = useLanguage();
  const [draft,setDraft]=useState(null), [dirty,setDirty]=useState(false), form=useRef(null);
  const [attachTrussId, setAttachTrussId] = useState(trusses[0]?.id || "");
  useEffect(()=>{onDirty(dirty);},[dirty]);
  useEffect(()=>()=>onDirty(false),[]);
  useEffect(() => {
    if (trusses.length && !trusses.some((tr) => tr.id === attachTrussId)) {
      setAttachTrussId(trusses[0].id);
    }
  }, [trusses, attachTrussId]);
  const reset=()=>{setDraft({x:metres(f.x,hall.w),y:metres(f.y,hall.d),z:f.z ?? '',rot:f.rot ?? '',icon:f.icon ?? visual ?? fixtureKind(f)});setDirty(false);};
  useEffect(reset,[f.id,f.x,f.y,f.z,f.rot,f.icon,f.truss_id,f.truss_t,hall.w,hall.d]);
  useEffect(()=>{
    if(gesture?.id===f.id && !dirty)setDraft(d=>({...d,x:metres(gesture.x,hall.w),y:metres(gesture.y,hall.d),z:gesture.z ?? f.z ?? '',rot:gesture.rot ?? f.rot ?? ''}));
    else if(!gesture && !dirty)reset();
  },[gesture]);
  if(!draft)return null;
  function data(d) {
    const nextX = Number(d.x)===metres(f.x,hall.w) && f.x!=null ? f.x : Number(d.x)/hall.w;
    const nextY = Number(d.y)===metres(f.y,hall.d) && f.y!=null ? f.y : Number(d.y)/hall.d;
    const posChanged = Math.abs(nextX - (f.x ?? 0)) > 1e-6 || Math.abs(nextY - (f.y ?? 0)) > 1e-6;
    return {
      id: f.id,
      x: nextX,
      y: nextY,
      z: d.z === '' ? null : Number(d.z),
      rot: d.rot===''?null:Number(d.rot),
      icon: d.icon,
      ...(posChanged && f.truss_id
        ? { truss_id: null, truss_t: null }
        : { truss_id: f.truss_id ?? null, truss_t: f.truss_t ?? null }),
    };
  }
  function isValid(d) {
    return (
      d.x !== '' && d.y !== '' &&
      Number.isFinite(Number(d.x)) && Number.isFinite(Number(d.y)) &&
      Number(d.x) >= 0 && Number(d.x) <= hall.w &&
      Number(d.y) >= 0 && Number(d.y) <= hall.d &&
      (d.z === '' || (Number.isFinite(Number(d.z)) && Number(d.z) >= 0 && Number(d.z) <= 30)) &&
      (d.rot === '' || (Number.isFinite(Number(d.rot)) && Math.abs(Number(d.rot)) <= 360))
    );
  }
  function change(key,value) {
    const next={...draft,[key]:value};setDraft(next);setDirty(true);
    if(isValid(next))onPreview(data(next));
  }
  async function save(d=draft) {
    if(!isValid(d)){form.current.reportValidity();return;}
    if(await onSave(data(d))){setDirty(false);onPreview(null);}
  }
  function pickIcon(iconKey) {
    if (!ready || draft.icon === iconKey) return;
    const next = { ...draft, icon: iconKey };
    setDraft(next);
    if (!dirty && isValid(next)) {
      onPreview(data(next));
      save(next);
    } else {
      setDirty(true);
      if (isValid(next)) onPreview(data(next));
    }
  }
  const ceilingZ = Number((hall?.ceilingHeight ?? 6).toFixed(2));
  const stageZ = Number((hall?.stageHeight ?? 0.8).toFixed(2));
  const firstTrussZ = trusses.find((tr) => Number.isFinite(tr.z))?.z;
  const trussZ = Number((firstTrussZ ?? Math.max(2, ceilingZ - 0.5)).toFixed(2));
  const boundTruss = f.truss_id ? trusses.find((tr) => tr.id === f.truss_id) || null : null;
  const attachTruss = trusses.find((tr) => tr.id === attachTrussId) || trusses[0] || null;
  const attachOptions = trusses.map((tr) => ({
    value: tr.id,
    label: Number.isFinite(tr.z) ? `${tr.label} (${tr.z}m)` : tr.label,
  }));
  const shownAngle=fixtureAngle({...f,rot:draft.rot===''?undefined:Number(draft.rot)},draft.icon,hall);
  return <form ref={form} className="layout-fields" onSubmit={e=>{e.preventDefault();save();}} onKeyDown={e=>{if(e.key==='Escape'){e.preventDefault();reset();onPreview(null);}}}>
    <div className="layout-fixture-name"><b>{f.label}</b><small>ID {f.id} · {f.type}</small></div>
    {boundTruss ? (
      <div className="layout-truss-bind-row" data-fixture-bound-truss={boundTruss.id}>
        <span className="layout-truss-bind-label">
          <Icon name="truss" size={13} />
          <span>{t("truss.boundTo", { label: boundTruss.label })}</span>
        </span>
        <Button
          data-fixture-detach-truss=""
          label={t("truss.detach")}
          variant="secondary"
          size="sm"
          icon={<Icon name="unlink" size={13} />}
          isDisabled={!ready}
          onClick={() => onSave({ ...data(draft), truss_id: null, truss_t: null })}
        />
      </div>
    ) : trusses.length > 0 ? (
      <div className="layout-truss-attach-row" data-fixture-attach-row="">
        <Selector
          label={t("layout.chooseTruss")}
          isLabelHidden
          options={attachOptions}
          value={attachTruss?.id || ""}
          onChange={setAttachTrussId}
          isDisabled={!ready}
          size="sm"
        />
        <Button
          data-fixture-attach-truss=""
          label={t("truss.attach")}
          variant="secondary"
          size="sm"
          icon={<Icon name="truss" size={13} />}
          isDisabled={!ready || !attachTruss}
          onClick={() => {
            const patch = bindFixtureToTruss(f, attachTruss);
            if (patch) onSave({ ...data(draft), ...patch });
          }}
        />
      </div>
    ) : null}
    <fieldset disabled={!ready} className="layout-icon-fieldset"><legend>{t("layout.fixtureIcon")}</legend>
      <div className="layout-icon-grid" role="radiogroup" aria-label={t("layout.fixtureIcon")}>
        {ICON_GRID_ORDER.map((k) => {
          const active = draft.icon === k;
          return (
            <button
              key={k}
              type="button"
              role="radio"
              aria-checked={active}
              data-icon-option={k}
              className={`layout-icon-card ${active ? "selected" : ""}`}
              disabled={!ready}
              onClick={() => pickIcon(k)}
            >
              <span className="layout-icon-preview">
                <DesignGlyph
                  kind={k}
                  variant="B"
                  context="catalog"
                  lit
                  dim={active ? 95 : 75}
                  width={k === "bar" ? 44 : 28}
                  height={k === "bar" ? 10 : 28}
                  style={{
                    color: active ? "#c9b7ff" : "#9ba2bd",
                    "--dl-solid": "#171a26",
                    "--dl-surface": "#111420",
                  }}
                />
              </span>
              <span className="layout-icon-name">{t(`layout.iconLabel.${k}`)}</span>
              <small className="layout-icon-desc">{t(`layout.iconDesc.${k}`)}</small>
            </button>
          );
        })}
      </div>
    </fieldset>
    <fieldset disabled={!ready}><legend>{t("layout.positionMetres")}</legend>
      <div className="layout-xyz">
        {[['x','X',hall.w],['y','Y',hall.d]].map(([key,label,max])=><label key={key}>{t("layout.axisMetres", { axis: label })}<input aria-label={t("layout.axisMetres", { axis: label })} type="number" min="0" max={max} step=".01" required value={draft[key]} onChange={e=>change(key,e.target.value)}/></label>)}
        <label>{t("layout.heightZ")}<input aria-label={t("layout.heightZ")} data-fixture-z="" type="number" min="0" max="30" step=".1" value={draft.z} placeholder={t("layout.heightAuto")} onChange={e=>change('z',e.target.value)}/></label>
      </div>
      <div className="layout-presets">
        {[
          ["floor", t("layout.zPresetFloor"), 0],
          ["stage", t("layout.zPresetStage"), stageZ],
          ["truss", t("layout.zPresetTruss"), trussZ],
          ["ceiling", t("layout.zPresetCeiling"), ceilingZ],
        ].map(([presetKey, presetLabel, val]) => {
          const isActive = draft.z !== "" && Number.isFinite(Number(draft.z)) && Math.abs(Number(draft.z) - val) < 0.01;
          return (
            <button
              type="button"
              key={presetKey}
              data-z-preset={presetKey}
              className={isActive ? "active" : ""}
              aria-pressed={isActive}
              title={`${val} m`}
              onClick={() => {
                const d = { ...draft, z: val };
                setDraft(d);
                save(d);
              }}
            >
              {presetLabel}
            </button>
          );
        })}
      </div>
      <small>{t("layout.origin")}</small>
    </fieldset>
    <fieldset disabled={!ready}><legend>{t("layout.planRotation")}</legend>
      <label>{t("layout.mode")}<select aria-label={t("layout.orientationMode")} value={draft.rot===''?'auto':'manual'} onChange={e=>{const d={...draft,rot:e.target.value==='auto'?'':shownAngle};setDraft(d);save(d);}}><option value="auto">{t("layout.autoOrient")}</option><option value="manual">{t("layout.manual")}</option></select></label>
      <label>{t("layout.angle")}<input aria-label={t("layout.rotation")} type="number" min="-360" max="360" step=".1" value={draft.rot} placeholder={t("layout.autoAngle", { angle: shownAngle })} onChange={e=>change('rot',e.target.value)}/></label>
      <div className="layout-presets">{[0,45,90,180].map(rot=><button type="button" key={rot} onClick={()=>{const d={...draft,rot};setDraft(d);save(d);}}>{rot}°</button>)}</div>
      <button type="button" className="layout-align" onClick={()=>{const d={...draft,rot:fixtureAngle({...f,x:Number(draft.x)/hall.w,y:Number(draft.y)/hall.d,rot:undefined},'bar',hall)};setDraft(d);save(d);}}>{t("layout.alignWall")}</button>
      <small>{t("layout.rotationKeys")}</small>
    </fieldset>
    <div className="layout-form-actions"><button type="submit" disabled={!ready || !dirty}>{t("common.save")}</button><button type="button" disabled={!dirty} onClick={()=>{reset();onPreview(null);}}>{t("common.reset")}</button></div>
  </form>;
}

function HallGeometry({hall,ready,onSave,onDirty}) {
  const { t } = useLanguage();
  const [draft,setDraft]=useState(hall),[dirty,setDirty]=useState(false);
  useEffect(()=>{setDraft(hall);setDirty(false);},[hall]);
  useEffect(()=>onDirty(dirty),[dirty]);
  if(!draft)return null;
  const corner = isCornerStage(draft.stage);
  const verticalWall = ['left','right'].includes(draft.stage);
  const span = verticalWall ? Number(draft.d) : Number(draft.w);
  const depth = verticalWall ? Number(draft.w) : Number(draft.d);
  const shape = draft.stageShape || (corner ? 'diagonal' : 'rect');
  function change(key,value){setDraft(d=>({...d,[key]:value}));setDirty(true);}
  return <form className="layout-geometry-form" onSubmit={async e=>{
    e.preventDefault();
    const after = {
      w: Number(draft.w ?? 18),
      d: Number(draft.d ?? 24),
      stage: draft.stage,
      stageWidth: Number(draft.stageWidth ?? (corner ? Math.min(Number(draft.stageDepth ?? 4), span) : span)),
      stageDepth: Number(draft.stageDepth ?? 4),
      stageShape: draft.stageShape || (corner ? 'diagonal' : 'rect'),
      ceilingHeight: Number(draft.ceilingHeight ?? 6),
      stageHeight: Number(draft.stageHeight ?? 0.8),
    };
    if (!corner) {
      after.stageOffset = Number(draft.stageOffset ?? 0.5);
    }
    if(await onSave(after))setDirty(false);
  }} onKeyDown={e=>{if(e.key==='Escape'){setDraft(hall);setDirty(false);}}}>
    <fieldset disabled={!ready}><legend>{t("layout.dimensions")}</legend>
      <div className="layout-xy">
        <label>{t("layout.roomWidth")}<input aria-label={t("layout.roomWidth")} type="number" required min={2} max={80} step=".1" value={draft.w ?? 18} onChange={e=>change('w',e.target.value)}/></label>
        <label>{t("layout.roomLength")}<input aria-label={t("layout.roomLength")} type="number" required min={2} max={80} step=".1" value={draft.d ?? 24} onChange={e=>change('d',e.target.value)}/></label>
      </div>
      <div className="layout-xy">
        <label>{t("layout.stageWidth")}<input aria-label={t("layout.stageWidth")} type="number" required min={.1} max={span} step=".1" value={draft.stageWidth ?? span} onChange={e=>change('stageWidth',e.target.value)}/></label>
        <label>{t("layout.stageDepth")}<input aria-label={t("layout.stageDepth")} type="number" required min={2} max={depth-.1} step=".1" value={draft.stageDepth ?? 4} onChange={e=>change('stageDepth',e.target.value)}/></label>
      </div>
      <div className="layout-xy">
        <label>{t("layout.ceilingHeight")}<input aria-label={t("layout.ceilingHeight")} type="number" required min="2" max="30" step=".1" value={draft.ceilingHeight ?? 6} onChange={e=>change('ceilingHeight',e.target.value)}/></label>
        <label>{t("layout.stageHeight")}<input aria-label={t("layout.stageHeight")} type="number" required min="0" max="3" step=".1" value={draft.stageHeight ?? 0.8} onChange={e=>change('stageHeight',e.target.value)}/></label>
      </div>
      <div className="layout-xy">
        <label>{t("layout.stageWall")}
          <select
            aria-label={t("layout.stageWall")}
            data-stage-select=""
            value={draft.stage}
            onChange={e=>{
              const stage = e.target.value;
              const nextCorner = isCornerStage(stage);
              const nextVertical = ['left','right'].includes(stage);
              const nextSpan = nextVertical ? Number(draft.d) : Number(draft.w);
              const nextDepth = nextVertical ? Number(draft.w) : Number(draft.d);
              const nextShape = nextCorner
                ? (draft.stageShape && isCornerStage(draft.stage) ? draft.stageShape : 'diagonal')
                : (draft.stageShape && !isCornerStage(draft.stage) ? draft.stageShape : 'rect');
              setDraft({
                ...draft,
                stage,
                stageShape: nextShape,
                stageWidth: Math.min(Number(draft.stageWidth) || (nextCorner ? Math.min(6, nextSpan) : nextSpan), nextSpan),
                stageDepth: Math.min(Number(draft.stageDepth) || 4, nextDepth - 0.1),
              });
              setDirty(true);
            }}
          >
            {[
              ['top', t("layout.backWall")],
              ['bottom', t("layout.frontWall")],
              ['left', t("layout.leftWall")],
              ['right', t("layout.rightWall")],
              ['top-left', t("layout.cornerTopLeft")],
              ['top-right', t("layout.cornerTopRight")],
              ['bottom-left', t("layout.cornerBottomLeft")],
              ['bottom-right', t("layout.cornerBottomRight")],
            ].map(([k,n])=><option value={k} key={k}>{n}</option>)}
          </select>
        </label>
        <label>{t("layout.stageShape")}
          <select
            aria-label={t("layout.stageShape")}
            data-stage-shape-select=""
            value={shape}
            onChange={e=>change('stageShape',e.target.value)}
          >
            <option value="rect">{t("layout.shapeRect")}</option>
            <option value="diagonal">{t("layout.shapeDiagonal")}</option>
            <option value="arc">{t("layout.shapeArc")}</option>
          </select>
        </label>
      </div>
      {!corner && (
        <label>{t("layout.stageOffset")}<input aria-label={t("layout.stageOffset")} type="number" required min="0" max="100" step=".1" value={Number(((draft.stageOffset ?? .5)*100).toFixed(1))} onChange={e=>change('stageOffset',Number(e.target.value)/100)}/></label>
      )}
    </fieldset>
    <small>{t("layout.resizeHint")}</small>
    <div className="layout-form-actions"><button type="submit" disabled={!ready || !dirty}>{t("layout.saveGeometry")}</button><button type="button" disabled={!dirty} onClick={()=>{setDraft(hall);setDirty(false);}}>{t("layout.resetGeometry")}</button></div>
  </form>;
}

function Ma2LayoutXmlModal({ state, disabled, onClose }) {
  const { t, language } = useLanguage();
  const current = state.config?.ma2_layout || null;
  const fileInputRef = useRef(null);
  const [tab, setTab] = useState("import");
  const [files, setFiles] = useState([]);
  const [selectedFile, setSelectedFile] = useState("");
  const [hasTemplate, setHasTemplate] = useState(Boolean(current?.template_file));
  const [previewData, setPreviewData] = useState(null);
  const [fileName, setFileName] = useState(current?.name || state.config?.show || "luma_layout");
  const [slot, setSlot] = useState(99);
  const [confirmImport, setConfirmImport] = useState(false);
  const [working, setWorking] = useState(false);
  const [localOnly, setLocalOnly] = useState(false);
  const [notice, setNotice] = useState("");
  const [err, setErr] = useState("");

  useEffect(() => {
    setHasTemplate(Boolean(current?.template_file));
    if (!fileName && (current?.name || state.config?.show)) {
      setFileName(current?.name || state.config?.show || "luma_layout");
    }
  }, [current?.template_file, current?.name, state.config?.show]);

  async function refreshFiles() {
    try {
      const res = await fetch("/api/layout/ma2/files");
      if (res.status === 403) {
        setLocalOnly(true);
        return;
      }
      const data = await res.json().catch(() => ({}));
      if (!res.ok || !data.ok) {
        return;
      }
      setLocalOnly(false);
      const list = data.files || [];
      setFiles(list);
      setHasTemplate(Boolean(data.has_template));
      if (list.length && !selectedFile) {
        setSelectedFile(`${list[0].folder_index}:${list[0].name}`);
      }
    } catch {}
  }

  useEffect(() => {
    refreshFiles();
  }, []);

  async function runPreview(payload) {
    setWorking(true);
    setErr("");
    setNotice("");
    try {
      const res = await fetch("/api/layout/ma2/preview", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify(payload),
      });
      if (res.status === 403) {
        setLocalOnly(true);
        setPreviewData(null);
        return;
      }
      const data = await res.json().catch(() => ({}));
      if (!res.ok || !data.ok) throw new Error(data.err || `HTTP ${res.status}`);
      setPreviewData(data);
    } catch (e) {
      setErr(e.message || String(e));
      setPreviewData(null);
    } finally {
      setWorking(false);
    }
  }

  async function onUpload(e) {
    const file = e.target.files?.[0];
    e.target.value = "";
    if (!file) return;
    const xml = await file.text();
    await runPreview({ xml, filename: file.name });
  }

  async function onPreviewFolderFile() {
    if (!selectedFile) return;
    const sep = selectedFile.indexOf(":");
    const folder_index = Number(selectedFile.slice(0, sep));
    const file = selectedFile.slice(sep + 1);
    await runPreview({ file, folder_index });
  }

  async function onApply() {
    if (!previewData?.preview_token) return;
    setWorking(true);
    setErr("");
    setNotice("");
    try {
      const res = await fetch("/api/layout/ma2/apply", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ preview_token: previewData.preview_token }),
      });
      if (res.status === 403) {
        setLocalOnly(true);
        return;
      }
      const data = await res.json().catch(() => ({}));
      if (!res.ok || !data.ok) throw new Error(data.err || `HTTP ${res.status}`);
      setNotice(t("layout.ma2Applied", { count: data.applied }));
      setPreviewData(null);
      setHasTemplate(true);
      if (data.layout?.name) setFileName(data.layout.name);
    } catch (e) {
      setErr(e.message || String(e));
    } finally {
      setWorking(false);
    }
  }

  async function onExport(mode) {
    setWorking(true);
    setErr("");
    setNotice("");
    try {
      const body = { mode, filename: fileName.trim() || undefined };
      if (mode === "import_to_ma2") {
        body.slot = Number(slot);
        body.confirm_import = confirmImport;
      }
      const res = await fetch("/api/layout/ma2/export", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify(body),
      });
      if (res.status === 403) {
        setLocalOnly(true);
        return;
      }
      if (mode === "download") {
        if (!res.ok) {
          const fail = await res.json().catch(() => ({}));
          throw new Error(fail.err || `HTTP ${res.status}`);
        }
        const blob = await res.blob();
        const disp = res.headers.get("content-disposition") || "";
        const match = disp.match(/filename="([^"]+)"/);
        const dlName = match ? match[1] : `${fileName.trim() || "luma_layout"}.xml`;
        const url = URL.createObjectURL(blob);
        const a = document.createElement("a");
        a.href = url;
        a.download = dlName;
        document.body.appendChild(a);
        a.click();
        a.remove();
        URL.revokeObjectURL(url);
        const modeLabel = res.headers.get("x-luma-layout-mode") === "patch" ? t("layout.ma2ModePatch") : t("layout.ma2ModeNew");
        const updated = res.headers.get("x-luma-layout-updated") || "0";
        setNotice(t("layout.ma2Downloaded", { filename: dlName, mode: modeLabel, updated }));
        return;
      }
      const data = await res.json().catch(() => ({}));
      if (!res.ok || !data.ok) throw new Error(data.err || `HTTP ${res.status}`);
      const modeLabel = data.summary?.mode === "patch" ? t("layout.ma2ModePatch") : t("layout.ma2ModeNew");
      const updated = String(data.summary?.updated_ids?.length ?? 0);
      if (mode === "save_importexport") {
        setNotice(t("layout.ma2SavedFile", { filename: data.filename, mode: modeLabel, updated }));
        refreshFiles();
      } else {
        setNotice(t("layout.ma2Imported", { slot: data.slot, filename: data.filename }));
        setConfirmImport(false);
        refreshFiles();
      }
    } catch (e) {
      setErr(e.message || String(e));
    } finally {
      setWorking(false);
    }
  }

  const allowImport = state.status?.safety?.allow_layout_import === true;
  const ma2Ready = state.status?.ma2 === "logged_in" && !state.status?.halted;
  const importBlockReason = !allowImport
    ? t("layout.ma2BlockedFlag")
    : !ma2Ready
      ? t("layout.ma2BlockedLink")
      : "";
  const fileOptions = files.map((f) => ({
    value: `${f.folder_index}:${f.name}`,
    label: f.name,
  }));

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
          width={520}
          purpose="form"
          className="ma2-xml-dialog"
        >
          <DialogHeader
            title={t("layout.ma2Xml")}
            subtitle={t("layout.ma2ModalSubtitle")}
            onOpenChange={(open) => {
              if (!open) onClose();
            }}
            hasDivider
          />
          <div className="ma2-xml-modal-body">
            <SegmentedControl
              value={tab}
              onChange={(next) => {
                setTab(next);
                setErr("");
                setNotice("");
              }}
              label={t("layout.ma2Xml")}
              layout="fill"
              size="md"
            >
              <SegmentedControlItem value="import" label={t("layout.ma2TabImport")} />
              <SegmentedControlItem value="export" label={t("layout.ma2TabExport")} />
            </SegmentedControl>

            {localOnly && <Banner status="warning" title={t("layout.ma2LocalOnly")} />}
            {notice && <Banner status="success" title={notice} />}
            {err && <Banner status="error" title={err} />}

            {tab === "import" ? (
              <div className="ma2-xml-pane">
                <p className="ma2-xml-intro">{t("layout.ma2ImportIntro")}</p>
                <input
                  ref={fileInputRef}
                  type="file"
                  accept=".xml,application/xml,text/xml"
                  hidden
                  disabled={disabled || working || localOnly}
                  onChange={onUpload}
                />
                <Button
                  label={t("layout.ma2ChooseFile")}
                  variant="primary"
                  size="md"
                  width="100%"
                  isDisabled={disabled || working || localOnly}
                  isLoading={working && !previewData}
                  onClick={() => fileInputRef.current?.click()}
                />

                {files.length > 0 && (
                  <Card variant="muted" padding={3} className="ma2-xml-folder-card">
                    <div className="ma2-xml-folder-head">
                      <span>{t("layout.ma2FromFolder")}</span>
                      <Button
                        label={t("layout.ma2RefreshFiles")}
                        variant="ghost"
                        size="sm"
                        isDisabled={disabled || working}
                        onClick={refreshFiles}
                      />
                    </div>
                    <div className="ma2-xml-folder-row">
                      <Selector
                        label={t("layout.ma2FromFolder")}
                        isLabelHidden
                        options={fileOptions}
                        value={selectedFile}
                        onChange={setSelectedFile}
                        isDisabled={disabled || working}
                        size="sm"
                      />
                      <Button
                        label={t("layout.ma2PreviewFile")}
                        variant="secondary"
                        size="sm"
                        isDisabled={disabled || working || !selectedFile}
                        onClick={onPreviewFolderFile}
                      />
                    </div>
                  </Card>
                )}

                {previewData && (
                  <Card variant="default" padding={4} className="ma2-xml-preview-card">
                    <div className="ma2-xml-preview-head">
                      <strong>{previewData.layout_name || previewData.source_name || "Layout XML"}</strong>
                      <Badge
                        variant={previewData.matched_count > 0 ? "success" : "warning"}
                        label={t("layout.ma2MatchedBadge", { matched: previewData.matched_count })}
                      />
                    </div>
                    <p className="ma2-xml-preview-summary">
                      {t("layout.ma2PreviewSummary", {
                        found: previewData.xml_fixture_count,
                        matched: previewData.matched_count,
                      })}
                    </p>
                    {previewData.unmatched_xml_ids?.length > 0 && (
                      <small className="ma2-xml-preview-meta">
                        {t("layout.ma2UnmatchedIds", {
                          ids: previewData.unmatched_xml_ids.slice(0, 10).map((id) => `#${id}`).join(", "),
                        })}
                      </small>
                    )}
                    <div className="ma2-xml-preview-actions">
                      <Button
                        label={t("layout.ma2Apply")}
                        variant="primary"
                        size="md"
                        isDisabled={disabled || working || !previewData.matched_count}
                        isLoading={working}
                        onClick={onApply}
                      />
                      <Button
                        label={t("common.cancel")}
                        variant="ghost"
                        size="md"
                        isDisabled={working}
                        onClick={() => setPreviewData(null)}
                      />
                    </div>
                  </Card>
                )}
              </div>
            ) : (
              <div className="ma2-xml-pane">
                <p className="ma2-xml-intro">
                  {hasTemplate ? t("layout.ma2ExportPatchSimple") : t("layout.ma2ExportNewSimple")}
                </p>
                <TextInput
                  label={t("layout.ma2FileName")}
                  value={fileName}
                  onChange={setFileName}
                  placeholder="luma_layout"
                  isDisabled={disabled || working}
                  size="md"
                />
                <Button
                  label={t("layout.ma2DownloadForMa2")}
                  variant="primary"
                  size="md"
                  width="100%"
                  isDisabled={disabled || working || localOnly}
                  isLoading={working}
                  onClick={() => onExport("download")}
                />

                <Collapsible
                  trigger={t("layout.ma2DirectSendTitle")}
                  defaultIsOpen={false}
                  className="ma2-xml-collapsible"
                >
                  <div className="ma2-xml-direct">
                    <Button
                      label={t("layout.ma2SaveImportExport")}
                      variant="secondary"
                      size="sm"
                      width="100%"
                      isDisabled={disabled || working || localOnly}
                      onClick={() => onExport("save_importexport")}
                    />
                    <NumberInput
                      label={t("layout.ma2Slot")}
                      value={slot}
                      min={1}
                      max={999}
                      step={1}
                      isIntegerOnly
                      size="sm"
                      isDisabled={disabled || working || localOnly}
                      onChange={(value) => setSlot(Math.max(1, Math.min(999, Math.round(value || 99))))}
                    />
                    <CheckboxInput
                      label={t("layout.ma2ConfirmImport", { slot })}
                      value={confirmImport}
                      isDisabled={disabled || working || localOnly || Boolean(importBlockReason)}
                      onChange={setConfirmImport}
                    />
                    {importBlockReason && <Banner status="warning" title={importBlockReason} />}
                    <Button
                      label={t("layout.ma2ImportBtn")}
                      variant="secondary"
                      size="sm"
                      width="100%"
                      isDisabled={disabled || working || localOnly || Boolean(importBlockReason) || !confirmImport}
                      onClick={() => onExport("import_to_ma2")}
                    />
                  </div>
                </Collapsible>
              </div>
            )}
          </div>
        </Dialog>
      </InternationalizationProvider>
  );
}

function MarkerFields({
  marker: m,
  fixtures,
  config,
  hall,
  ready,
  gesture,
  onPreview,
  onSave,
  onDirty,
  onCalibrate,
  onDelete,
}) {
  const { t } = useLanguage();
  const [draft, setDraft] = useState(null);
  const [dirty, setDirty] = useState(false);
  const form = useRef(null);

  useEffect(() => {
    onDirty(dirty);
  }, [dirty]);
  useEffect(() => () => onDirty(false), []);

  const reset = () => {
    setDraft({
      label: m.label || "",
      icon: m.icon || "target",
      color: m.color || "#f59e0b",
      x: metres(m.x, hall.w),
      y: metres(m.y, hall.d),
    });
    setDirty(false);
  };
  useEffect(reset, [m.id, m.label, m.icon, m.color, m.x, m.y, hall.w, hall.d]);
  useEffect(() => {
    if (gesture?.id === m.id && !dirty) {
      setDraft((d) =>
        d ? { ...d, x: metres(gesture.x, hall.w), y: metres(gesture.y, hall.d) } : d,
      );
    } else if (!gesture && !dirty) {
      reset();
    }
  }, [gesture]);

  if (!draft) return null;

  const calIds = calibratedHeadIds(m, fixtures, config);

  function toPayload(d) {
    return {
      id: m.id,
      label: d.label.trim(),
      icon: d.icon,
      color: d.color,
      x: Number(d.x) === metres(m.x, hall.w) && m.x != null ? m.x : Number(d.x) / hall.w,
      y: Number(d.y) === metres(m.y, hall.d) && m.y != null ? m.y : Number(d.y) / hall.d,
    };
  }

  function isValid(d) {
    return (
      d.label.trim().length >= 1 &&
      d.label.trim().length <= 30 &&
      d.x !== "" &&
      d.y !== "" &&
      Number.isFinite(Number(d.x)) &&
      Number.isFinite(Number(d.y)) &&
      Number(d.x) >= 0 &&
      Number(d.x) <= hall.w &&
      Number(d.y) >= 0 &&
      Number(d.y) <= hall.d
    );
  }

  function change(key, value) {
    const next = { ...draft, [key]: value };
    setDraft(next);
    setDirty(true);
    if (isValid(next)) onPreview(toPayload(next));
  }

  async function save(d = draft) {
    if (!isValid(d)) {
      form.current?.reportValidity();
      return;
    }
    if (await onSave(toPayload(d))) {
      setDirty(false);
      onPreview(null);
    }
  }

  function pickInstant(key, value) {
    if (!ready || draft[key] === value) return;
    const next = { ...draft, [key]: value };
    setDraft(next);
    if (!dirty && isValid(next)) {
      onPreview(toPayload(next));
      save(next);
    } else {
      setDirty(true);
      if (isValid(next)) onPreview(toPayload(next));
    }
  }

  return (
    <form
      ref={form}
      className="layout-fields focus-marker-fields"
      data-marker-editor={m.id}
      onSubmit={(e) => {
        e.preventDefault();
        save();
      }}
      onKeyDown={(e) => {
        if (e.key === "Escape") {
          e.preventDefault();
          reset();
          onPreview(null);
        }
      }}
    >
      <TextInput
        label={t("focus.markerName")}
        value={draft.label}
        onChange={(value) => change("label", value)}
        isDisabled={!ready}
        size="sm"
      />

      <fieldset disabled={!ready} className="layout-icon-fieldset">
        <legend>{t("focus.markerIcon")}</legend>
        <div className="focus-icon-grid" role="radiogroup" aria-label={t("focus.markerIcon")}>
          {FOCUS_MARKER_ICONS.map((iconKey) => {
            const active = draft.icon === iconKey;
            return (
              <button
                key={iconKey}
                type="button"
                role="radio"
                aria-checked={active}
                data-marker-icon={iconKey}
                className={`focus-icon-chip ${active ? "selected" : ""}`}
                disabled={!ready}
                onClick={() => pickInstant("icon", iconKey)}
              >
                <Icon name={iconKey} size={15} />
                <span>{t(`focus.icon.${iconKey}`)}</span>
              </button>
            );
          })}
        </div>
      </fieldset>

      <fieldset disabled={!ready}>
        <legend>{t("focus.markerColor")}</legend>
        <div className="focus-color-row">
          {FOCUS_MARKER_COLORS.map((hex) => (
            <button
              key={hex}
              type="button"
              aria-label={hex}
              aria-pressed={draft.color.toLowerCase() === hex.toLowerCase()}
              className={`focus-color-dot ${draft.color.toLowerCase() === hex.toLowerCase() ? "selected" : ""}`}
              style={{ background: hex }}
              disabled={!ready}
              onClick={() => pickInstant("color", hex)}
            />
          ))}
        </div>
      </fieldset>

      <fieldset disabled={!ready}>
        <legend>{t("layout.positionMetres")}</legend>
        <div className="layout-xy">
          {[
            ["x", "X", hall.w],
            ["y", "Y", hall.d],
          ].map(([key, axisLabel, max]) => (
            <label key={key}>
              {t("layout.axisMetres", { axis: axisLabel })}
              <input
                aria-label={t("layout.axisMetres", { axis: axisLabel })}
                type="number"
                min="0"
                max={max}
                step=".01"
                required
                value={draft[key]}
                onChange={(e) => change(key, e.target.value)}
              />
            </label>
          ))}
        </div>
      </fieldset>

      <div className="layout-form-actions">
        <button type="submit" disabled={!ready || !dirty}>
          {t("common.save")}
        </button>
        <button
          type="button"
          disabled={!dirty}
          onClick={() => {
            reset();
            onPreview(null);
          }}
        >
          {t("common.reset")}
        </button>
      </div>

      <Card variant="muted" padding={3} className="focus-cal-summary-card">
        <div className="focus-cal-summary-head">
          <strong>{t("focus.calibratedHeads")}</strong>
          <Badge
            variant={calIds.length > 0 ? "success" : "neutral"}
            label={t("focus.calibratedCount", { count: calIds.length })}
          />
        </div>
        {calIds.length === 0 ? (
          <small className="focus-cal-summary-empty">{t("focus.noCalibratedHeads")}</small>
        ) : (
          <ul className="focus-cal-summary-list">
            {calIds.map((fid) => {
              const f = fixtures.find((item) => item.id === fid);
              const cal = m.calibrations?.[String(fid)];
              return (
                <li key={fid}>
                  <span>
                    #{fid} {f?.label || ""}
                  </span>
                  <small>
                    {cal ? `${cal.pan.toFixed(1)}° / ${cal.tilt.toFixed(1)}°` : ""}
                  </small>
                </li>
              );
            })}
          </ul>
        )}
        <div className="focus-marker-card-actions">
          <Button
            label={t("focus.calibrateHeadsBtn")}
            variant="primary"
            size="sm"
            width="100%"
            icon={<Icon name="target" size={14} />}
            onClick={onCalibrate}
          />
          <Button
            label={t("focus.deleteMarker")}
            variant="ghost"
            size="sm"
            width="100%"
            isDisabled={!ready}
            onClick={onDelete}
          />
        </div>
      </Card>
    </form>
  );
}

export function AlignPanel({ fixtures, trusses, hall, ready, onApply }) {
  const { t } = useLanguage();
  const placed = fixtures.filter((f) => Number.isFinite(f.x) && Number.isFinite(f.y));
  const [trussId, setTrussId] = useState(trusses[0]?.id || "");
  const [applyTrussZ, setApplyTrussZ] = useState(true);
  const [applyAngle, setApplyAngle] = useState(false);

  useEffect(() => {
    if (trusses.length && !trusses.some((tr) => tr.id === trussId)) {
      setTrussId(trusses[0].id);
    }
  }, [trusses, trussId]);

  const toPatches = (nextItems) =>
    nextItems.map((f) => ({
      id: f.id,
      x: f.x,
      y: f.y,
      rot: f.rot ?? null,
      icon: f.icon ?? null,
      z: f.z ?? null,
      truss_id: f.truss_id ?? null,
      truss_t: f.truss_t ?? null,
    }));

  const trussOptions = trusses.map((tr) => ({
    value: tr.id,
    label: Number.isFinite(tr.z) ? `${tr.label} (${tr.z}m)` : tr.label,
  }));
  const chosenTruss = trusses.find((tr) => tr.id === trussId) || trusses[0] || null;
  const stageZ = Number((hall?.stageHeight ?? 0.8).toFixed(2));
  const ceilingZ = Number((hall?.ceilingHeight ?? 6).toFixed(2));
  const firstTrussZ = trusses.find((tr) => Number.isFinite(Number(tr.z)))?.z;
  const trussZ = Number(Number(firstTrussZ ?? Math.max(2, ceilingZ - 0.5)).toFixed(2));
  const zDisabled = !ready || placed.length === 0;
  const firstZ = placed[0]?.z;
  const commonZ = Number.isFinite(firstZ) && placed.every((f) => f.z === firstZ) ? firstZ : "";
  const zSelectionKey = JSON.stringify(placed.map(({ id, z }) => [id, z]));

  function applyZ(nextZ) {
    if (zDisabled || !Number.isFinite(nextZ) || nextZ < 0 || nextZ > 30) return;
    const z = Number(nextZ.toFixed(2));
    onApply(toPatches(placed.map((f) => ({ ...f, z }))));
  }

  return (
    <div className="layout-align-panel" data-align-panel="">
      <small>{t("layout.groupSelectionHint", { count: placed.length })}</small>
      <div className="layout-align-grid">
        <Button
          data-align-action="alignH"
          label={t("layout.alignH")}
          variant="secondary"
          size="sm"
          icon={<Icon name="alignH" size={14} />}
          isDisabled={!ready || placed.length < 2}
          onClick={() => onApply(toPatches(alignFixtures(placed, "horizontal")))}
        />
        <Button
          data-align-action="alignV"
          label={t("layout.alignV")}
          variant="secondary"
          size="sm"
          icon={<Icon name="alignV" size={14} />}
          isDisabled={!ready || placed.length < 2}
          onClick={() => onApply(toPatches(alignFixtures(placed, "vertical")))}
        />
        <Button
          data-align-action="distH"
          label={t("layout.distributeH")}
          variant="secondary"
          size="sm"
          icon={<Icon name="distributeH" size={14} />}
          isDisabled={!ready || placed.length < 3}
          onClick={() => onApply(toPatches(distributeFixtures(placed, "horizontal")))}
        />
        <Button
          data-align-action="distV"
          label={t("layout.distributeV")}
          variant="secondary"
          size="sm"
          icon={<Icon name="distributeV" size={14} />}
          isDisabled={!ready || placed.length < 3}
          onClick={() => onApply(toPatches(distributeFixtures(placed, "vertical")))}
        />
      </div>
      <Button
        data-align-action="lineUp"
        label={t("layout.lineUp")}
        variant="primary"
        size="sm"
        width="100%"
        icon={<Icon name="lineUp" size={14} />}
        isDisabled={!ready || placed.length < 2}
        onClick={() => onApply(toPatches(lineUpFixtures(placed, hall)))}
      />
      <Card variant="muted" padding={3} className="layout-align-truss-card" data-align-z-panel="">
        <strong>{t("layout.heightZ")}</strong>
        <div className="layout-presets">
          {[
            ["floor", t("layout.zPresetFloor"), 0],
            ["stage", t("layout.zPresetStage"), stageZ],
            ["truss", t("layout.zPresetTruss"), trussZ],
            ["ceiling", t("layout.zPresetCeiling"), ceilingZ],
          ].map(([presetKey, label, val]) => (
            <button
              type="button"
              key={presetKey}
              data-align-z-preset={presetKey}
              title={`${val} m`}
              aria-pressed={placed.length > 0 && placed.every((f) => Number.isFinite(f.z) && Math.abs(f.z - val) < 0.01)}
              disabled={zDisabled}
              onClick={() => applyZ(val)}
            >
              {label}
            </button>
          ))}
        </div>
        <form
          key={zSelectionKey}
          className="layout-align-grid"
          noValidate
          onSubmit={(event) => {
            event.preventDefault();
            applyZ(event.currentTarget.elements.namedItem("z").valueAsNumber);
          }}
        >
          <input
            name="z"
            type="number"
            min="0"
            max="30"
            step=".1"
            data-align-z-input=""
            aria-label={t("layout.heightZ")}
            defaultValue={commonZ}
            placeholder="—"
            disabled={zDisabled}
          />
          <Button type="submit" size="sm" variant="secondary" label={t("common.save")} isDisabled={zDisabled} />
        </form>
      </Card>
      {trusses.length > 0 && (
        <Card variant="muted" padding={3} className="layout-align-truss-card">
          <strong>{t("layout.placeOnTruss")}</strong>
          <Selector
            label={t("layout.chooseTruss")}
            isLabelHidden
            options={trussOptions}
            value={chosenTruss?.id || ""}
            onChange={setTrussId}
            isDisabled={!ready}
            size="sm"
          />
          <CheckboxInput
            label={t("layout.trussApplyZ")}
            value={applyTrussZ}
            isDisabled={!ready || !Number.isFinite(chosenTruss?.z)}
            onChange={setApplyTrussZ}
          />
          <CheckboxInput
            label={t("layout.trussApplyAngle")}
            value={applyAngle}
            isDisabled={!ready}
            onChange={setApplyAngle}
          />
          <Button
            data-align-action="onTruss"
            label={t("layout.applyTrussBtn")}
            variant="primary"
            size="sm"
            width="100%"
            icon={<Icon name="truss" size={14} />}
            isDisabled={!ready || !chosenTruss || placed.length < 2}
            onClick={() =>
              onApply(
                toPatches(
                  placeFixturesOnTruss(placed, chosenTruss, {
                    applyZ: applyTrussZ,
                    applyAngle,
                    hall,
                  }),
                ),
              )
            }
          />
        </Card>
      )}
    </div>
  );
}

function TrussFields({ truss: tr, fixtures = [], hall, ready, gesture, onPreview, onSave, onDirty, onDetachAll, onDelete }) {
  const { t } = useLanguage();
  const [draft, setDraft] = useState(null);
  const [dirty, setDirty] = useState(false);
  const form = useRef(null);
  const boundFixtures = fixtures.filter((f) => f.truss_id === tr.id);

  useEffect(() => {
    onDirty(dirty);
  }, [dirty]);
  useEffect(() => () => onDirty(false), []);

  const reset = () => {
    setDraft({
      label: tr.label || "",
      z: tr.z ?? "",
      x1: metres(tr.x1, hall.w),
      y1: metres(tr.y1, hall.d),
      x2: metres(tr.x2, hall.w),
      y2: metres(tr.y2, hall.d),
    });
    setDirty(false);
  };
  useEffect(reset, [tr.id, tr.label, tr.z, tr.x1, tr.y1, tr.x2, tr.y2, hall.w, hall.d]);
  useEffect(() => {
    if (gesture?.id === tr.id && !dirty) {
      setDraft((d) =>
        d
          ? {
              ...d,
              x1: metres(gesture.x1, hall.w),
              y1: metres(gesture.y1, hall.d),
              x2: metres(gesture.x2, hall.w),
              y2: metres(gesture.y2, hall.d),
            }
          : d,
      );
    } else if (!gesture && !dirty) {
      reset();
    }
  }, [gesture]);

  if (!draft) return null;

  function toPayload(d) {
    return {
      id: tr.id,
      label: d.label.trim(),
      z: d.z === "" ? null : Number(d.z),
      x1: Number(d.x1) === metres(tr.x1, hall.w) ? tr.x1 : Number(d.x1) / hall.w,
      y1: Number(d.y1) === metres(tr.y1, hall.d) ? tr.y1 : Number(d.y1) / hall.d,
      x2: Number(d.x2) === metres(tr.x2, hall.w) ? tr.x2 : Number(d.x2) / hall.w,
      y2: Number(d.y2) === metres(tr.y2, hall.d) ? tr.y2 : Number(d.y2) / hall.d,
    };
  }

  function isValid(d) {
    const nums = [d.x1, d.y1, d.x2, d.y2];
    if (nums.some((v) => v === "" || !Number.isFinite(Number(v)))) return false;
    if (Number(d.x1) < 0 || Number(d.x1) > hall.w || Number(d.x2) < 0 || Number(d.x2) > hall.w) return false;
    if (Number(d.y1) < 0 || Number(d.y1) > hall.d || Number(d.y2) < 0 || Number(d.y2) > hall.d) return false;
    if (d.z !== "" && (!Number.isFinite(Number(d.z)) || Number(d.z) < 0 || Number(d.z) > 30)) return false;
    return d.label.trim().length >= 1 && d.label.trim().length <= 30;
  }

  function change(key, value) {
    const next = { ...draft, [key]: value };
    setDraft(next);
    setDirty(true);
    if (isValid(next)) onPreview(toPayload(next));
  }

  async function save(d = draft) {
    if (!isValid(d)) {
      form.current?.reportValidity();
      return;
    }
    if (await onSave(toPayload(d))) {
      setDirty(false);
      onPreview(null);
    }
  }

  return (
    <form
      ref={form}
      className="layout-fields truss-fields"
      data-truss-editor={tr.id}
      onSubmit={(e) => {
        e.preventDefault();
        save();
      }}
      onKeyDown={(e) => {
        if (e.key === "Escape") {
          e.preventDefault();
          reset();
          onPreview(null);
        }
      }}
    >
      <TextInput
        label={t("truss.name")}
        value={draft.label}
        onChange={(value) => change("label", value)}
        isDisabled={!ready}
        size="sm"
      />
      <label>
        {t("truss.height")}
        <input
          aria-label={t("truss.height")}
          type="number"
          min="0"
          max="30"
          step=".1"
          value={draft.z}
          placeholder={t("layout.heightAuto")}
          onChange={(e) => change("z", e.target.value)}
        />
      </label>
      <fieldset disabled={!ready}>
        <legend>{t("truss.pointA")}</legend>
        <div className="layout-xy">
          <label>
            {t("layout.axisMetres", { axis: "X" })}
            <input type="number" min="0" max={hall.w} step=".01" required value={draft.x1} onChange={(e) => change("x1", e.target.value)} />
          </label>
          <label>
            {t("layout.axisMetres", { axis: "Y" })}
            <input type="number" min="0" max={hall.d} step=".01" required value={draft.y1} onChange={(e) => change("y1", e.target.value)} />
          </label>
        </div>
      </fieldset>
      <fieldset disabled={!ready}>
        <legend>{t("truss.pointB")}</legend>
        <div className="layout-xy">
          <label>
            {t("layout.axisMetres", { axis: "X" })}
            <input type="number" min="0" max={hall.w} step=".01" required value={draft.x2} onChange={(e) => change("x2", e.target.value)} />
          </label>
          <label>
            {t("layout.axisMetres", { axis: "Y" })}
            <input type="number" min="0" max={hall.d} step=".01" required value={draft.y2} onChange={(e) => change("y2", e.target.value)} />
          </label>
        </div>
      </fieldset>
      <div className="layout-truss-bind-row" data-truss-bound-info="">
        <span className="layout-truss-bind-label">
          <Icon name="truss" size={13} />
          <span>{t("truss.attachedCount", { count: boundFixtures.length })}</span>
        </span>
        {boundFixtures.length > 0 && (
          <Button
            data-truss-detach-all=""
            label={t("truss.detachAll")}
            variant="secondary"
            size="sm"
            icon={<Icon name="unlink" size={13} />}
            isDisabled={!ready}
            onClick={() => onDetachAll?.(boundFixtures)}
          />
        )}
      </div>
      <div className="layout-form-actions">
        <button type="submit" disabled={!ready || !dirty}>
          {t("common.save")}
        </button>
        <button
          type="button"
          disabled={!dirty}
          onClick={() => {
            reset();
            onPreview(null);
          }}
        >
          {t("common.reset")}
        </button>
      </div>
      <Button
        data-truss-delete=""
        label={t("truss.delete")}
        variant="ghost"
        size="sm"
        width="100%"
        isDisabled={!ready}
        onClick={onDelete}
      />
    </form>
  );
}
