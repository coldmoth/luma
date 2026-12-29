import { formatExecRange, formatFixtureRange } from "../allowlist.mjs";
export const MA2_FLAGS = ["protect_desk", "allow_master", "allow_page_change", "allow_fixture_read", "allow_highlight", "allow_group_store", "allow_layout_import", "allow_show_load", "allow_show_save", "allow_patch", "allow_rdm"];
export function makeMa2Draft(data) {
  const ma2 = { ...(data?.defaults?.ma2 || {}), ...(data?.settings?.ma2 || {}) };
  const safety = { ...(data?.defaults?.safety || {}), ...(data?.settings?.safety || {}) };
  return { host: ma2.host ?? "127.0.0.1", port: ma2.port ?? 30000, user: ma2.user ?? "Remote", auto_launch: ma2.auto_launch !== false, mode: safety.mode ?? "test", flags: Object.fromEntries(MA2_FLAGS.map(k => [k, Boolean(safety[k])])), allowed_fixtures_text: formatFixtureRange(safety.allowed_fixtures || []), allowed_scenes_text: formatExecRange(safety.allowed_scenes || []), store_execs_text: formatExecRange(safety.store_execs || []) };
}
export function changedMa2Sections(draft, baseline, passwordTouched = false, clearPassword = false) {
  if (!draft || !baseline) return [];
  const system = ["host", "port", "user", "auto_launch"].some(key => String(draft[key]) !== String(baseline[key])) || passwordTouched || clearPassword;
  const permissions = ["mode", "flags", "allowed_fixtures_text", "allowed_scenes_text", "store_execs_text"].some(key => JSON.stringify(draft[key]) !== JSON.stringify(baseline[key]));
  return [...(system ? ["system"] : []), ...(permissions ? ["permissions"] : [])];
}

export function matchingMa2Preset(draft, presets) {
  return presets.find(p => p.id === draft?.mode && MA2_FLAGS.every(k => Boolean(draft.flags?.[k]) === Boolean(p.flags[k])))?.id ?? null;
}
export function ma2Diff(draft, baseline, passwordTouched = false, clearPassword = false) {
  if (!draft || !baseline) return [];
  const fields = ["host", "port", "user", "auto_launch", "mode", "allowed_fixtures_text", "allowed_scenes_text", "store_execs_text"];
  const changes = fields.filter(k => String(draft[k]) !== String(baseline[k])).map(key => ({ key, before: baseline[key], after: draft[key] }));
  for (const key of MA2_FLAGS) if (Boolean(draft.flags[key]) !== Boolean(baseline.flags[key])) changes.push({ key, before: Boolean(baseline.flags[key]), after: Boolean(draft.flags[key]) });
  if (passwordTouched || clearPassword) changes.push({ key: "password" });
  return changes;
}
