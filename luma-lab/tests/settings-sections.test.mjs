import { test } from "node:test";
import assert from "node:assert/strict";
import { SETTINGS_SECTION_IDS, settingsSection } from "../src/settings/sections.mjs";
import { makeMa2Draft, changedMa2Sections } from "../src/settings/ma2Draft.mjs";
import { parseNavState } from "../src/model.mjs";

test("registry preserves old links, saved tabs and defaults safely", () => {
  assert.deepEqual(SETTINGS_SECTION_IDS, ["system", "preparation", "permissions", "tablet", "interface", "diagnostics", "updates"]);
  for (const id of SETTINGS_SECTION_IDS) assert.deepEqual(parseNavState(`#settings/${id}`, "hall", "system"), { page: "settings", settingsTab: id });
  assert.equal(parseNavState("", "settings", "interface").settingsTab, "interface");
  assert.equal(parseNavState("#settings/unknown", "settings", "interface").settingsTab, "system");
  assert.equal(settingsSection(null), "system");
});
test("MA2 draft detects changes in the right sections without mutating settings", () => {
  const data = { settings: { ma2: { host: "desk", unknown: 42 }, safety: { mode: "test", extra: "keep" }, other: { keep: true } } };
  const original = structuredClone(data);
  const initial = makeMa2Draft(data);
  assert.deepEqual(changedMa2Sections({ ...initial, host: "new", flags: { ...initial.flags, allow_rdm: true } }, initial), ["system", "permissions"]);
  assert.deepEqual(changedMa2Sections(initial, initial, true), ["system"]);
  assert.deepEqual(data, original);
});

test("manual presets and permission diffs identify changed flags and ranges", async () => {
  const { matchingMa2Preset, ma2Diff, MA2_FLAGS } = await import("../src/settings/ma2Draft.mjs");
  const flags = Object.fromEntries(MA2_FLAGS.map(key => [key, false]));
  const baseline = { mode: "test", flags, allowed_fixtures_text: "1", allowed_scenes_text: "", store_execs_text: "", host: "host", port: 1, user: "user", auto_launch: true };
  const presets = [{ id: "test", flags }];
  assert.equal(matchingMa2Preset(baseline, presets), "test");
  const draft = { ...baseline, flags: { ...flags, protect_desk: true }, allowed_fixtures_text: "2" };
  assert.equal(matchingMa2Preset(draft, presets), null);
  assert.deepEqual(ma2Diff(draft, baseline).map(x => x.key), ["allowed_fixtures_text", "protect_desk"]);
  assert.deepEqual(ma2Diff(baseline, baseline, true).map(x => x.key), ["password"]);
});
