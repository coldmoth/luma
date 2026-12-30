import React from "react";
import { SegmentedControl, SegmentedControlItem } from "@astryxdesign/core";

export default function ScenesToolbar({ t, viewMode, setViewMode, activeCueCount, activeLabel, filter, setFilter }) {
  return (
      <div className="scenes-toolbar-row">
        <SegmentedControl value={viewMode} onChange={setViewMode} label={t("scenes.viewLabel")} size="sm">
          <SegmentedControlItem value="cards" label={t("scenes.viewCards")} />
          <SegmentedControlItem value="desk" label={t("scenes.viewDesk")} />
          <SegmentedControlItem value="active" label={activeCueCount > 0 ? `${activeLabel} (${activeCueCount})` : activeLabel} />
        </SegmentedControl>
        {viewMode !== "active" && (
          <SegmentedControl value={filter} onChange={setFilter} label={t("scenes.library")} size="sm">
            <SegmentedControlItem value="all" label={t("scenes.filterAll")} />
            <SegmentedControlItem value="scene" label={t("scenes.filterScenes")} />
            <SegmentedControlItem value="layer" label={t("scenes.filterLayers")} />
            <SegmentedControlItem value="chaser" label={t("scenes.filterChasers")} />
            <SegmentedControlItem value="flash" label={t("scenes.filterFlash")} />
          </SegmentedControl>
        )}
      </div>
  );
}
