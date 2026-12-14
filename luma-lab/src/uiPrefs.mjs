export const SCENE_TILE_COL_OPTIONS = Object.freeze([4, 6, 8]);
export const UI_DENSITY_OPTIONS = Object.freeze(["desktop", "tablet"]);
export const SCENES_DEFAULT_VIEW_OPTIONS = Object.freeze(["cards", "desk"]);
export const INSPECTOR_TOOL_KEYS = Object.freeze(["color", "pos", "zoom", "focus", "strobe"]);

export const DEFAULT_UI_PREFS = Object.freeze({
  // Карта зала (плюс отдельные ключи topView=false, showBeams=true, showIds=true)
  hallShowMultiSelect: true,
  hallShowFollow: true,
  hallShowStatusBadges: true,
  // Инспектор (плюс отдельный ключ tools={})
  inspectorColorPalette: true,
  inspectorExactColor: true,
  inspectorScenesTab: true,
  inspectorFixtureLock: true,
  // Сцены
  scenesDefaultView: "cards",
  scenesTileCols: 8,
  scenesShowActiveBar: true,
  scenesShowFadeBadge: true,
  scenesGroupByKind: true,
  // Удобство пульта
  uiDensity: "desktop",
  confirmBlackout: true,
});

const PRESET_PREF_KEYS = Object.freeze([
  "hallShowMultiSelect",
  "hallShowFollow",
  "hallShowStatusBadges",
  "inspectorColorPalette",
  "inspectorExactColor",
  "inspectorScenesTab",
  "inspectorFixtureLock",
  "scenesDefaultView",
  "scenesTileCols",
  "scenesShowActiveBar",
  "scenesShowFadeBadge",
  "scenesGroupByKind",
  "confirmBlackout",
]);

export const UI_PRESETS = Object.freeze([
  Object.freeze({
    id: "live",
    hall: Object.freeze({ top: false, beams: true, ids: false }),
    tools: Object.freeze({ color: true, pos: true, zoom: false, focus: false, strobe: false }),
    uiPrefs: Object.freeze({
      hallShowMultiSelect: false,
      hallShowFollow: false,
      hallShowStatusBadges: false,
      inspectorColorPalette: true,
      inspectorExactColor: false,
      inspectorScenesTab: true,
      inspectorFixtureLock: false,
      scenesDefaultView: "desk",
      scenesTileCols: 6,
      scenesShowActiveBar: true,
      scenesShowFadeBadge: false,
      scenesGroupByKind: false,
      confirmBlackout: true,
    }),
  }),
  Object.freeze({
    id: "standard",
    hall: Object.freeze({ top: false, beams: true, ids: true }),
    tools: Object.freeze({ color: true, pos: true, zoom: true, focus: true, strobe: true }),
    uiPrefs: Object.freeze({
      hallShowMultiSelect: true,
      hallShowFollow: false,
      hallShowStatusBadges: true,
      inspectorColorPalette: true,
      inspectorExactColor: false,
      inspectorScenesTab: true,
      inspectorFixtureLock: true,
      scenesDefaultView: "cards",
      scenesTileCols: 6,
      scenesShowActiveBar: true,
      scenesShowFadeBadge: true,
      scenesGroupByKind: true,
      confirmBlackout: true,
    }),
  }),
  Object.freeze({
    id: "full",
    hall: Object.freeze({ top: false, beams: true, ids: true }),
    tools: Object.freeze({ color: true, pos: true, zoom: true, focus: true, strobe: true }),
    uiPrefs: Object.freeze({
      hallShowMultiSelect: true,
      hallShowFollow: true,
      hallShowStatusBadges: true,
      inspectorColorPalette: true,
      inspectorExactColor: true,
      inspectorScenesTab: true,
      inspectorFixtureLock: true,
      scenesDefaultView: "cards",
      scenesTileCols: 8,
      scenesShowActiveBar: true,
      scenesShowFadeBadge: true,
      scenesGroupByKind: true,
      confirmBlackout: true,
    }),
  }),
]);

export function getUiPreset(id) {
  return UI_PRESETS.find((preset) => preset.id === id) || null;
}

export function matchUiPreset({ uiPrefs = DEFAULT_UI_PREFS, top = false, beams = true, ids = true, tools = {} } = {}) {
  const norm = normalizeUiPrefs(uiPrefs);
  for (const preset of UI_PRESETS) {
    if (
      Boolean(top) !== preset.hall.top ||
      Boolean(beams) !== preset.hall.beams ||
      Boolean(ids) !== preset.hall.ids
    ) {
      continue;
    }
    const toolsMatch = INSPECTOR_TOOL_KEYS.every((k) => (tools?.[k] !== false) === preset.tools[k]);
    if (!toolsMatch) continue;
    const prefsMatch = PRESET_PREF_KEYS.every((k) => norm[k] === preset.uiPrefs[k]);
    if (prefsMatch) return preset.id;
  }
  return "custom";
}

function boolPref(raw, key) {
  return typeof raw?.[key] === "boolean" ? raw[key] : DEFAULT_UI_PREFS[key];
}

export function normalizeUiPrefs(raw) {
  const src = raw && typeof raw === "object" ? raw : {};
  const scenesTileCols = SCENE_TILE_COL_OPTIONS.includes(Number(src.scenesTileCols))
    ? Number(src.scenesTileCols)
    : DEFAULT_UI_PREFS.scenesTileCols;
  const scenesDefaultView = SCENES_DEFAULT_VIEW_OPTIONS.includes(src.scenesDefaultView)
    ? src.scenesDefaultView
    : DEFAULT_UI_PREFS.scenesDefaultView;
  const uiDensity = UI_DENSITY_OPTIONS.includes(src.uiDensity)
    ? src.uiDensity
    : DEFAULT_UI_PREFS.uiDensity;

  return {
    hallShowMultiSelect: boolPref(src, "hallShowMultiSelect"),
    hallShowFollow: boolPref(src, "hallShowFollow"),
    hallShowStatusBadges: boolPref(src, "hallShowStatusBadges"),
    inspectorColorPalette: boolPref(src, "inspectorColorPalette"),
    inspectorExactColor: boolPref(src, "inspectorExactColor"),
    inspectorScenesTab: boolPref(src, "inspectorScenesTab"),
    inspectorFixtureLock: boolPref(src, "inspectorFixtureLock"),
    scenesDefaultView,
    scenesTileCols,
    scenesShowActiveBar: boolPref(src, "scenesShowActiveBar"),
    scenesShowFadeBadge: boolPref(src, "scenesShowFadeBadge"),
    scenesGroupByKind: boolPref(src, "scenesGroupByKind"),
    uiDensity,
    confirmBlackout: boolPref(src, "confirmBlackout"),
  };
}
