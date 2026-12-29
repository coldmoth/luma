export const SETTINGS_SECTIONS = Object.freeze([
  { id: "system", label: "settings.system", icon: "link" },
  { id: "preparation", label: "settings.preparationSection", icon: "layout" },
  { id: "permissions", label: "settings.permissionsSection", icon: "power" },
  { id: "tablet", label: "settings.tabletSection", icon: "link" },
  { id: "interface", label: "settings.interface", icon: "layers" },
  { id: "diagnostics", label: "common.diagnostics", icon: "info" },
  { id: "updates", label: "settings.updatesSection", icon: "settings" },
]);
export const SETTINGS_SECTION_IDS = SETTINGS_SECTIONS.map(({ id }) => id);
export function settingsSection(value) {
  return SETTINGS_SECTION_IDS.includes(value) ? value : "system";
}
