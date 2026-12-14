import React, { useEffect, useLayoutEffect, useRef, useState } from "react";
import { BottomSheet } from "@astryxdesign/core/BottomSheet";
import { IconButton } from "@astryxdesign/core/IconButton";
import { Button } from "@astryxdesign/core/Button";
import { InternationalizationProvider } from "@astryxdesign/core/i18n";
import { SegmentedControl, SegmentedControlItem } from "@astryxdesign/core/SegmentedControl";
import { Icon } from "./Icons.jsx";
import { useLanguage } from "./Language.jsx";
import { clamp, inspectorLimits } from "./model.mjs";
import { useStored } from "./ui.jsx";

export function useInspectorSize() {
  const shell = useRef(null);
  const [preferred, setPreferred] = useStored("inspectorWidth", 380);
  const [geometry, setGeometry] = useState({
    side: true,
    viewport: typeof window === "undefined" ? 1440 : window.innerWidth,
    limits: { min: 280, max: 640 },
  });

  useLayoutEffect(() => {
    const element = shell.current;
    if (!element) return undefined;
    const update = () => {
      const vw = element.clientWidth;
      const limits = inspectorLimits(vw, 0);
      const side = vw >= 840 && limits.max >= 280;
      setGeometry({ side, viewport: vw, limits });
    };
    const observer = new ResizeObserver(update);
    observer.observe(element);
    update();
    return () => {
      observer.disconnect();
    };
  }, []);

  const { side, viewport, limits } = geometry;
  const fallback = viewport < 1200 ? 360 : 380;
  const width = clamp(Number.isFinite(preferred) ? preferred : fallback, limits.min, limits.max);
  return {
    shell,
    side,
    viewport,
    width,
    limits,
    setWidth: (value) => setPreferred(clamp(value, limits.min, limits.max)),
  };
}

function InspectorResizer({ size }) {
  const { t } = useLanguage();
  const drag = useRef(null);
  const [resizing, setResizing] = useState(false);

  const finish = () => {
    drag.current = null;
    setResizing(false);
  };

  return (
    <div
      className={`inspector-resizer ${resizing ? "resizing" : ""}`}
      role="separator"
      tabIndex={0}
      aria-label={t("inspector.width")}
      aria-orientation="vertical"
      aria-valuemin={Math.round(size.limits.min)}
      aria-valuemax={Math.round(size.limits.max)}
      aria-valuenow={Math.round(size.width)}
      onPointerDown={(e) => {
        if (e.button !== 0) return;
        e.preventDefault();
        e.currentTarget.focus();
        drag.current = { x: e.clientX, width: size.width };
        setResizing(true);
        e.currentTarget.setPointerCapture(e.pointerId);
      }}
      onPointerMove={(e) => {
        if (drag.current) size.setWidth(drag.current.width + drag.current.x - e.clientX);
      }}
      onPointerUp={finish}
      onPointerCancel={finish}
      onLostPointerCapture={finish}
      onKeyDown={(e) => {
        const value = {
          ArrowLeft: size.width + 20,
          ArrowRight: size.width - 20,
          Home: size.limits.min,
          End: size.limits.max,
        }[e.key];
        if (value == null) return;
        e.preventDefault();
        e.stopPropagation();
        size.setWidth(value);
      }}
    />
  );
}

export default function InspectorDock({
  size,
  page,
  selected,
  show,
  groupLabel,
  primaryColor = "#b49cfa",
  selectionEditing,
  scenesPanel,
  compactScenesPanel,
  showScenesTab = true,
  renderCapsule,
  renderInspector,
}) {
  const { t, language } = useLanguage();
  const [sheetOpen, setSheetOpen] = useState(false);
  const count = selected.length;
  const hasSelection = count > 0;
  const selectionKey = selected.map((f) => f.id).join(",");
  const [dockPinned, setDockPinned] = useStored("dockTabPinned", false);
  const [sideTab, setSideTab] = useState(hasSelection ? "control" : "scenes");
  const activeTab = showScenesTab ? sideTab : "control";
  const prevSelectionKey = useRef(selectionKey);

  useEffect(() => {
    if (selectionKey !== prevSelectionKey.current) {
      prevSelectionKey.current = selectionKey;
      if (!dockPinned) setSideTab(hasSelection ? "control" : "scenes");
    }
  }, [selectionKey, hasSelection, dockPinned]);

  useEffect(() => {
    prevSelectionKey.current = selectionKey;
    setSideTab(hasSelection ? "control" : "scenes");
  }, [show]);

  useEffect(() => {
    if (!hasSelection || size.side) setSheetOpen(false);
  }, [hasSelection, size.side, show]);

  if (size.side) {
    return (
      <div
        className="inspector-dock side"
        data-mode={activeTab === "control" && hasSelection ? "inspector" : activeTab}
      >
        <InspectorResizer size={size} />
        {showScenesTab && (
          <div className="dock-switcher-bar" inert={selectionEditing || undefined}>
            <div className="dock-switcher-row">
            <SegmentedControl
              value={sideTab}
              onChange={setSideTab}
              label={t("inspector.panelMode")}
              size="sm"
              layout="fill"
              className="dock-segmented"
            >
              <SegmentedControlItem
                value="control"
                label={t("inspector.tabControl")}
                icon={<Icon name="sun" size={14} />}
              />
              <SegmentedControlItem
                value="scenes"
                label={t("nav.scenes")}
                icon={<Icon name="scenes" size={14} />}
              />
            </SegmentedControl>
            <IconButton className="dock-pin-btn" variant={dockPinned ? "secondary" : "ghost"} size="sm" aria-pressed={dockPinned} label={t(dockPinned ? "inspector.unpinTab" : "inspector.pinTab")} tooltip={t(dockPinned ? "inspector.unpinTab" : "inspector.pinTab")} icon={<Icon name="pin" size={15} />} onClick={() => setDockPinned(!dockPinned)} />
            </div>
            {sideTab === "scenes" && hasSelection && (
              <button
                type="button"
                className="dock-selection-pill"
                onClick={() => setSideTab("control")}
              >
                <span
                  className="capsule-dot"
                  style={{ background: primaryColor, boxShadow: `0 0 8px ${primaryColor}` }}
                />
                <span>{t("inspector.backToControl", { count })}</span>
                <Icon name="arrow" size={13} />
              </button>
            )}
          </div>
        )}
        <div
          className="inspector-body"
          id="fixture-inspector"
          inert={selectionEditing || undefined}
        >
          {activeTab === "scenes" ? (
            scenesPanel
          ) : hasSelection ? (
            renderInspector({ hideHeader: false })
          ) : (
            <div className="dock-empty-control">
              <div className="dock-empty-icon">
                <Icon name="hall" size={24} />
              </div>
              <strong>{t("inspector.selectFixtures")}</strong>
              <p>{t("inspector.emptySelectionHint")}</p>
            </div>
          )}
        </div>
      </div>
    );
  }

  // Portrait tablet / narrow viewport (< 840px): NEVER crushes Stage!
  if (!hasSelection) {
    if (page !== "hall" || !showScenesTab) return null;
    return (
      <div className="portrait-deck is-scenes" id="fixture-inspector">
        {compactScenesPanel}
      </div>
    );
  }

  const sheetTitle =
    count === 1 ? selected[0].label : groupLabel || t("common.selectedCount", { count });
  const sheetSub =
    count === 1
      ? `ID ${String(selected[0].id).padStart(2, "0")} · ${selected[0].type}`
      : t("inspector.sharedControls", { count });

  return (
    <>
      <div
        className="portrait-deck is-capsule"
        id="fixture-inspector"
        aria-hidden={sheetOpen || undefined}
      >
        {renderCapsule({ onExpand: () => setSheetOpen(true), inert: sheetOpen || selectionEditing })}
      </div>
      <InternationalizationProvider
        locale={language}
        overrides={{ "@astryx.dialog.close": t("common.close") }}
      >
        <BottomSheet
          isOpen={sheetOpen}
          onOpenChange={setSheetOpen}
          label={sheetTitle}
          purpose="info"
          hasScrim
          height="capped"
          padding={0}
          className="luma-inspector-sheet"
        >
          <div className="sheet-header">
            <div className="sheet-header-info">
              <span
                className="capsule-dot"
                style={{ background: primaryColor, boxShadow: `0 0 10px ${primaryColor}` }}
              />
              <div>
                <strong>{sheetTitle}</strong>
                <small>{sheetSub}</small>
              </div>
            </div>
            <Button
              label={t("common.done")}
              variant="secondary"
              size="sm"
              onClick={() => setSheetOpen(false)}
            />
          </div>
          <div className="sheet-body">{sheetOpen && renderInspector({ hideHeader: true })}</div>
        </BottomSheet>
      </InternationalizationProvider>
    </>
  );
}
