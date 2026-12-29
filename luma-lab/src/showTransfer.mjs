export const SHOW_CATEGORIES = ["patch", "layout", "groups", "scenes", "chasers"];

export function showImportUrl(format, name, selection) {
  const query = `format=${encodeURIComponent(format)}&name=${encodeURIComponent(name)}`;
  if (!selection) return `/api/artnet/shows/import?${query}`;
  return `/api/artnet/shows/import?${query}&mode=${encodeURIComponent(selection.mode)}&include=${selection.include.join(",")}`;
}

export function showSceneCategory(scene) {
  return scene.kind !== "scene" || scene.effect || scene.effects?.length ? "chasers" : "scenes";
}

export function showExportSelection(include, scenes, excludedIds) {
  const eligible = scenes.filter((scene) => include.includes(showSceneCategory(scene)));
  const selected = eligible.filter(({ id }) => !excludedIds.has(id));
  return selected.length === eligible.length
    ? { include }
    : { include, scene_ids: selected.map(({ id }) => id) };
}

export function showDownloadFilename(disposition, format) {
  const extended = /(?:^|;)\s*filename\*=UTF-8'[^']*'([^;]+)/i.exec(disposition ?? "");
  if (extended) {
    try {
      return decodeURIComponent(extended[1].trim());
    } catch {
      // Use the ordinary filename when the extended parameter is malformed.
    }
  }
  const ordinary = /(?:^|;)\s*filename=(?:"([^"]+)"|([^;]+))/i.exec(disposition ?? "");
  return (ordinary?.[1] ?? ordinary?.[2])?.trim() || (format === "anzhee" ? "show.pro" : "show.luma.json");
}
