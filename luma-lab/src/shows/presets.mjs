import { driverMode, protocolName } from "../connection/status.mjs";
import { SHOW_CATEGORIES } from "../showTransfer.mjs";

export const IMPORT_PRESETS = {
  venue_only: { mode: "replace", include: ["patch", "layout", "groups"] },
  full_show: { mode: "replace", include: [...SHOW_CATEGORIES] },
  merge_scenes: { mode: "merge", include: ["scenes", "chasers"] },
};

export const EXPORT_PRESETS = {
  full: { include: [...SHOW_CATEGORIES], itemSelection: false },
  custom: { include: [...SHOW_CATEGORIES], itemSelection: true },
};

export function isOfflinePrepMode(status, config) {
  const net = status?.artnet;
  return driverMode(status) === "artnet" && Boolean(config && net)
    && !net.error && !status.halted && !status.recovering
    && (net.dry_run === true || (net.dry_run === false && !protocolName(net.protocol)));
}

export function resolveImportSelection(presetId, manualInclude, manualMode) {
  const preset = Object.hasOwn(IMPORT_PRESETS, presetId) ? IMPORT_PRESETS[presetId] : IMPORT_PRESETS.venue_only;
  return {
    include: SHOW_CATEGORIES.filter(category => (manualInclude ?? preset.include).includes(category)),
    mode: manualMode === "replace" || manualMode === "merge" ? manualMode : preset.mode,
  };
}

export function formatImportSummary(preview, t) {
  const counts = preview?.counts ?? {};
  const parts = [t("showHub.count.fixtures", { count: counts.fixtures ?? counts.patch ?? 0 })];
  if (preview?.has_layout) parts.push(t("showHub.count.layout"));
  for (const key of ["groups", "scenes", "chasers"]) {
    if (counts[key] != null) parts.push(t(`showHub.count.${key}`, { count: counts[key] }));
  }
  return parts.join(" · ");
}
