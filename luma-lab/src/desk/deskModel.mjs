import { clamp } from "../model.mjs";

export const MAX_DESK_PAGES = 8;
export const MAX_DESK_PAGE_NAME = 32;

export function deskSlotCount(state) {
  return state.groupMastersSupported && state.config?.groups?.some(({ id }) => !String(id).startsWith("ma2:")) ? 6 : 8;
}

export function selectedDeskPage(pages, pageId) {
  return pages.find(({ id }) => id === pageId) ?? pages[0];
}

export function resolveDeskPages(deskPages = [], scenes = [], slotsPerPage = 6) {
  if (deskPages.length) {
    const pages = deskPages.map(({ id, name }) => ({ id, name, scenes: [] }));
    const byId = new Map(pages.map((page) => [page.id, page]));
    for (const scene of scenes) {
      (byId.get(scene.page_id) ?? pages[0]).scenes.push(scene);
    }
    return pages;
  }

  return Array.from({ length: Math.max(1, Math.ceil(scenes.length / slotsPerPage)) }, (_, index) => {
    const offset = index * slotsPerPage;
    const number = index + 1;
    return { id: `auto-${number}`, name: String(number), scenes: scenes.slice(offset, offset + slotsPerPage) };
  });
}

export function slicePageSlots(pageScenes, bankIndex, slotsPerPage = 6) {
  const bankCount = Math.max(1, Math.ceil(pageScenes.length / slotsPerPage));
  const bank = clamp(Number.isFinite(bankIndex) ? Math.trunc(bankIndex) : 0, 0, bankCount - 1);
  const slots = Array.from({ length: slotsPerPage }, (_, index) => pageScenes[bank * slotsPerPage + index] ?? null);
  return { slots, bankCount };
}

export function resolveGroupMasters(groups = [], groupMasters, supported) {
  if (!supported) return [];
  return groups.filter(({ id }) => !String(id).startsWith("ma2:")).map((group) => {
    const { id, label = group.name ?? String(id), color = null } = group;
    const stored = Object.hasOwn(groupMasters ?? {}, id) ? groupMasters[id] : undefined;
    const level = Number.isFinite(stored) ? clamp(stored) : 100;
    return { id, label, color, fixtureCount: (group.fixtures ?? group.ids ?? []).length, level, muted: level === 0 };
  });
}

export function hasReducedGroupMasters(items) {
  return items.some((group) => group.level < 100);
}

export function createDeskPageDraft(existingPages, name, reservedIds = []) {
  const trimmed = typeof name === "string" ? name.trim() : "";
  if (!trimmed || [...trimmed].length > MAX_DESK_PAGE_NAME || existingPages.length >= MAX_DESK_PAGES)
    return null;
  const ids = new Set([...reservedIds, ...existingPages.map((page) => page.id)]);
  let index = 1;
  while (ids.has(`p${index}`)) index++;
  return { id: `p${index}`, name: trimmed };
}
