import React, { useEffect, useRef, useState } from "react";
import { Badge } from "@astryxdesign/core/Badge";
import { Button } from "@astryxdesign/core/Button";
import { SegmentedControl, SegmentedControlItem } from "@astryxdesign/core/SegmentedControl";
import { SelectableCard } from "@astryxdesign/core/SelectableCard";
import { Switch } from "@astryxdesign/core/Switch";
import { Icon } from "./Icons.jsx";
import { useLanguage } from "./Language.jsx";
import { Action } from "./ui.jsx";
import {
  DEFAULT_UI_PREFS,
  INSPECTOR_TOOL_KEYS,
  SCENE_TILE_COL_OPTIONS,
  UI_PRESETS,
  matchUiPreset,
} from "./uiPrefs.mjs";

function ToggleRow({ title, hint, value, onChange, testId }) {
  return (
    <div className="settings-row" data-interface-setting={testId}>
      <div>
        <b>{title}</b>
        {hint && <small>{hint}</small>}
      </div>
      <Switch value={value} onChange={onChange} label={title} isLabelHidden />
    </div>
  );
}

export default function InterfaceSettings({
  languagePicker,
  top,
  setTop,
  beams,
  setBeams,
  ids,
  setIds,
  tools,
  setTools,
  uiPrefs = DEFAULT_UI_PREFS,
  onUpdateUiPrefs,
  onResetUiPrefs,
  onShortcuts,
  mode,
  bridgeVersion,
  initialSubTab = "general",
}) {
  const { t } = useLanguage();
  const [subTab, setSubTab] = useState(initialSubTab);
  const [resetDone, setResetDone] = useState(false);
  const resetTimer = useRef(null);

  useEffect(() => () => clearTimeout(resetTimer.current), []);

  const activePreset = matchUiPreset({ uiPrefs, top, beams, ids, tools });

  function update(patch) {
    setResetDone(false);
    onUpdateUiPrefs?.(patch);
  }

  function applyPreset(preset) {
    setResetDone(false);
    setTop(preset.hall.top);
    setBeams(preset.hall.beams);
    setIds(preset.hall.ids);
    setTools({ ...preset.tools });
    onUpdateUiPrefs?.({ ...preset.uiPrefs });
  }

  function handleReset() {
    onResetUiPrefs?.();
    setResetDone(true);
    clearTimeout(resetTimer.current);
    resetTimer.current = setTimeout(() => setResetDone(false), 3000);
  }

  const presetBadgeLabel =
    activePreset === "custom"
      ? t("settings.interfacePresetCustom")
      : t(`settings.interfacePreset.${activePreset}.title`);

  return (
    <>
      <div className="section-heading">
        <div>
          <h2>{t("settings.interface")}</h2>
        </div>
        {languagePicker}
      </div>

      <div className="interface-subtabs" data-interface-subtabs="">
        <SegmentedControl
          value={subTab}
          onChange={setSubTab}
          label={t("settings.interface")}
          size="sm"
        >
          <SegmentedControlItem value="general" label={t("settings.interfaceTabGeneral")} />
          <SegmentedControlItem value="view" label={t("settings.interfaceTabView")} />
        </SegmentedControl>
      </div>

      {subTab === "general" ? (
        <>
          <section className="settings-section hall-view-settings" data-interface-section="presets">
            <div className="settings-section-title interface-presets-head">
              <Icon name="scenes" />
              <div className="interface-presets-head-copy">
                <h3>{t("settings.interfacePresetsTitle")}</h3>
                <p>{t("settings.interfacePresetsHint")}</p>
              </div>
              <Badge
                variant={activePreset === "custom" ? "warning" : "info"}
                label={presetBadgeLabel}
                data-interface-preset-badge={activePreset}
              />
            </div>
            <div
              className="interface-presets-grid"
              role="radiogroup"
              aria-label={t("settings.interfacePresetsTitle")}
            >
              {UI_PRESETS.map((preset) => {
                const selected = activePreset === preset.id;
                const title = t(`settings.interfacePreset.${preset.id}.title`);
                return (
                  <SelectableCard
                    key={preset.id}
                    label={title}
                    isSelected={selected}
                    padding={3}
                    className="interface-preset-card"
                    data-ui-preset={preset.id}
                    onChange={(isSelected) => {
                      if (isSelected) applyPreset(preset);
                    }}
                  >
                    <div className="interface-preset-card-body">
                      <b>{title}</b>
                      <small>{t(`settings.interfacePreset.${preset.id}.desc`)}</small>
                    </div>
                  </SelectableCard>
                );
              })}
            </div>
          </section>

          <section className="settings-section hall-view-settings" data-interface-section="console">
            <div className="settings-section-title">
              <Icon name="settings" />
              <div>
                <h3>{t("settings.consoleSection")}</h3>
                <p>{t("settings.consoleSectionHint")}</p>
              </div>
            </div>
            <div className="settings-row interface-segmented-row" data-interface-setting="ui-density">
              <div>
                <b>{t("settings.uiDensity")}</b>
                <small>{t("settings.uiDensityHint")}</small>
              </div>
              <SegmentedControl
                value={uiPrefs.uiDensity}
                onChange={(value) => update({ uiDensity: value })}
                label={t("settings.uiDensity")}
                size="sm"
              >
                <SegmentedControlItem value="desktop" label={t("settings.densityDesktop")} />
                <SegmentedControlItem value="tablet" label={t("settings.densityTablet")} />
              </SegmentedControl>
            </div>
            <ToggleRow
              testId="confirm-blackout"
              title={t("settings.confirmBlackout")}
              hint={t("settings.confirmBlackoutHint")}
              value={uiPrefs.confirmBlackout}
              onChange={(v) => update({ confirmBlackout: v })}
            />
            <div className="settings-row interface-reset-row">
              <div>
                <b>{t("settings.resetInterfaceTitle")}</b>
                <small>{t("settings.resetInterfaceHint")}</small>
              </div>
              <Button
                size="sm"
                variant="secondary"
                label={t("settings.resetInterfaceBtn")}
                data-reset-ui-prefs=""
                onClick={handleReset}
              />
            </div>
            <p className="interface-reset-status" role="status" aria-live="polite">
              {resetDone ? t("settings.resetInterfaceDone") : "\u00a0"}
            </p>
          </section>

          <section className="settings-section hall-view-settings shortcut-setting">
            <div className="settings-section-title">
              <Icon name="keyboard" />
              <div>
                <h3>{t("common.shortcuts")}</h3>
                <p>{t("settings.hotkeyHint")}</p>
              </div>
            </div>
            <Action onClick={onShortcuts}>
              {t("settings.configure")}
              <Icon name="arrow" size={15} />
            </Action>
          </section>

          <div className="settings-status">
            <span className="status-led" />
            <div className="settings-status-copy">
              <b>{mode === "mock" ? t("settings.isolatedLab") : "grandMA2"}</b>
              <p>LUMA · ma2-panel v{bridgeVersion || __LUMA_HALL_VERSION__ || "3.4.0"}</p>
            </div>
            <div className="settings-status-right">
              {mode === "mock" && <span className="settings-mode-badge">MOCK</span>}
            </div>
          </div>
        </>
      ) : (
        <>
          <section className="settings-section hall-view-settings" data-interface-section="hall">
            <div className="settings-section-title">
              <Icon name="hall" />
              <div>
                <h3>{t("hall.plan")}</h3>
                <p>{t("settings.viewsHint")}</p>
              </div>
            </div>
            <ToggleRow
              testId="hall-perspective"
              title={t("settings.defaultPerspective")}
              hint={t("settings.perspectiveHint")}
              value={!top}
              onChange={(v) => setTop(!v)}
            />
            <ToggleRow
              testId="hall-beams"
              title={t("settings.lightBeams")}
              hint={t("settings.beamsHint")}
              value={beams}
              onChange={setBeams}
            />
            <ToggleRow
              testId="hall-ids"
              title={t("settings.fixtureNumbers")}
              hint={t("settings.idsHint")}
              value={ids}
              onChange={setIds}
            />
            <ToggleRow
              testId="hall-multi-select"
              title={t("settings.hallMultiSelect")}
              hint={t("settings.hallMultiSelectHint")}
              value={uiPrefs.hallShowMultiSelect}
              onChange={(v) => update({ hallShowMultiSelect: v })}
            />
            <ToggleRow
              testId="hall-follow"
              title={t("settings.hallFollow")}
              hint={t("settings.hallFollowHint")}
              value={uiPrefs.hallShowFollow}
              onChange={(v) => update({ hallShowFollow: v })}
            />
            <ToggleRow
              testId="hall-status-badges"
              title={t("settings.hallStatusBadges")}
              hint={t("settings.hallStatusBadgesHint")}
              value={uiPrefs.hallShowStatusBadges}
              onChange={(v) => update({ hallShowStatusBadges: v })}
            />
          </section>

          <section className="settings-section hall-view-settings" data-interface-section="inspector">
            <div className="settings-section-title">
              <Icon name="sun" />
              <div>
                <h3>{t("settings.inspectorSection")}</h3>
                <p>{t("settings.controlsHint")}</p>
              </div>
            </div>
            <div className="tool-settings">
              {INSPECTOR_TOOL_KEYS.map((key) => (
                <div className="settings-row" key={key} data-interface-setting={`tool-${key}`}>
                  <b>{t(`tool.${key}`)}</b>
                  <Switch
                    value={tools[key] !== false}
                    label={t(`tool.${key}`)}
                    isLabelHidden
                    onChange={(v) => setTools({ ...tools, [key]: v })}
                  />
                </div>
              ))}
            </div>
            <ToggleRow
              testId="inspector-color-palette"
              title={t("settings.inspectorColorPalette")}
              hint={t("settings.inspectorColorPaletteHint")}
              value={uiPrefs.inspectorColorPalette}
              onChange={(v) => update({ inspectorColorPalette: v })}
            />
            <ToggleRow
              testId="inspector-exact-color"
              title={t("settings.inspectorExactColor")}
              hint={t("settings.inspectorExactColorHint")}
              value={uiPrefs.inspectorExactColor}
              onChange={(v) => update({ inspectorExactColor: v })}
            />
            <ToggleRow
              testId="inspector-scenes-tab"
              title={t("settings.inspectorScenesTab")}
              hint={t("settings.inspectorScenesTabHint")}
              value={uiPrefs.inspectorScenesTab}
              onChange={(v) => update({ inspectorScenesTab: v })}
            />
            <ToggleRow
              testId="inspector-fixture-lock"
              title={t("settings.inspectorFixtureLock")}
              hint={t("settings.inspectorFixtureLockHint")}
              value={uiPrefs.inspectorFixtureLock}
              onChange={(v) => update({ inspectorFixtureLock: v })}
            />
          </section>

          <section className="settings-section hall-view-settings" data-interface-section="scenes">
            <div className="settings-section-title">
              <Icon name="scenes" />
              <div>
                <h3>{t("nav.scenes")}</h3>
                <p>{t("settings.scenesSectionHint")}</p>
              </div>
            </div>
            <div className="settings-row interface-segmented-row" data-interface-setting="scenes-default-view">
              <div>
                <b>{t("settings.scenesDefaultView")}</b>
                <small>{t("settings.scenesDefaultViewHint")}</small>
              </div>
              <SegmentedControl
                value={uiPrefs.scenesDefaultView}
                onChange={(value) => update({ scenesDefaultView: value })}
                label={t("settings.scenesDefaultView")}
                size="sm"
              >
                <SegmentedControlItem value="cards" label={t("scenes.viewCards")} />
                <SegmentedControlItem value="desk" label={t("scenes.viewDesk")} />
              </SegmentedControl>
            </div>
            <div className="settings-row interface-segmented-row" data-interface-setting="scenes-tile-cols">
              <div>
                <b>{t("settings.scenesTileCols")}</b>
                <small>{t("settings.scenesTileColsHint")}</small>
              </div>
              <SegmentedControl
                value={String(uiPrefs.scenesTileCols)}
                onChange={(value) => update({ scenesTileCols: Number(value) })}
                label={t("settings.scenesTileCols")}
                size="sm"
              >
                {SCENE_TILE_COL_OPTIONS.map((cols) => (
                  <SegmentedControlItem key={cols} value={String(cols)} label={String(cols)} />
                ))}
              </SegmentedControl>
            </div>
            <ToggleRow
              testId="scenes-active-bar"
              title={t("settings.scenesActiveBar")}
              hint={t("settings.scenesActiveBarHint")}
              value={uiPrefs.scenesShowActiveBar}
              onChange={(v) => update({ scenesShowActiveBar: v })}
            />
            <ToggleRow
              testId="scenes-fade-badge"
              title={t("settings.scenesFadeBadge")}
              hint={t("settings.scenesFadeBadgeHint")}
              value={uiPrefs.scenesShowFadeBadge}
              onChange={(v) => update({ scenesShowFadeBadge: v })}
            />
            <ToggleRow
              testId="scenes-group-by-kind"
              title={t("settings.scenesGroupByKind")}
              hint={t("settings.scenesGroupByKindHint")}
              value={uiPrefs.scenesGroupByKind}
              onChange={(v) => update({ scenesGroupByKind: v })}
            />
          </section>
        </>
      )}
    </>
  );
}
