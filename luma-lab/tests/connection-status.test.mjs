import test from "node:test";
import assert from "node:assert/strict";
import { connectionStatus, resolveRuntimeModes } from "../src/connection/status.mjs";
import { networkDraft } from "../src/connection/networkDraft.mjs";

const config = { show: "A", fixtures: [{ id: 1, universe: 1 }] };
const state = status => ({ connected: true, config, status });
const net = { host: "2.0.0.2", protocol: "artnet", dry_run: true };
const art = patch => state({ driver: "artnet", ma2: "logged_in", mock: false, artnet: { ...net, ...patch } });
test("current, configured and available modes are independent", () => {
  const info = { mode: "ma2", configured_mode: "mock", available_modes: ["ma2", "artnet"] };
  const result = connectionStatus(art(), info);
  assert.deepEqual([result.mode, result.configured, result.link, result.next], ["ma2", "mock", "checking", "refresh"]);
  assert.deepEqual(result.availableModes, ["ma2", "artnet"]);
  assert.equal(connectionStatus(art(), { mode: "artnet", mock: true }).mismatch, true);
  assert.equal(connectionStatus(art(), { mode: "artnet", driver: "ma2" }).mismatch, true);
  assert.deepEqual(resolveRuntimeModes(null, { mock: true }), { activeMode: "mock", availableModes: [] });
  assert.equal(connectionStatus(state(null)).link, "checking");
  assert.equal(connectionStatus(state({ mock: true, driver: "ma2" })).link, "demo");
});
test("output requires explicit dry_run, protocol and fresh error-free data", () => {
  for (const protocol of ["artnet", "sacn", "both"]) {
    for (const [dry_run, link] of [[true, "preview"], [false, "sending"], [undefined, "unknown"], [0, "unknown"], [null, "unknown"]]) {
      const result = connectionStatus(art({ protocol, dry_run }));
      assert.equal(result.link, link);
      assert.equal(result.tone === "success", dry_run === false);
    }
  }
  assert.equal(connectionStatus(art({ dry_run: false, protocol: undefined })).link, "unknown");
  const broken = art({ error: "network", dry_run: false });
  assert.equal(connectionStatus(broken).link, "outputError");
  for (const flags of [{ connected: false }, { connectionStale: true }]) {
    assert.equal(connectionStatus({ ...broken, ...flags }).link, "outputLost");
  }
  for (const active of [true, false]) assert.equal(connectionStatus(art({ merge_in: { enabled: true, active } })).input, active ? "receiving" : "waiting");
  assert.equal(connectionStatus({ ...art(), config: {} }).next, "show");
});
test("MA2 login, plan and per-action locks stay independent", () => {
  const readiness = { connection: "authenticated", show: { state: "matched", name: "A" } };
  for (const [ma2, link] of Object.entries({ tcp: "login_check", login_failed: "login_failed", login_unknown: "login_unconfirmed",
    manual_off: "manual", down: "disconnected", logged_in: "authenticated" })) {
    assert.equal(connectionStatus(state({ ma2, readiness })).link, link);
  }
  const ok = state({ ma2: "logged_in", readiness });
  assert.equal(connectionStatus(ok).next, "hall");
  assert.equal(connectionStatus({ ...ok, connectionStale: true }).link, "bridge_disconnected");
  const reason = { code: "plan_sync" };
  const blocked = connectionStatus(ok, null, reason, { code: "permission_denied" });
  assert.deepEqual([blocked.link, blocked.next, blocked.block, blocked.writeBlock.code], ["authenticated", "plan", reason, "permission_denied"]);
  assert.equal(connectionStatus({ ...ok, config: { ...config, show: "B" } }).planPending, true);
});
test("enable checks current address, snapshot, draft, mapping, driver and error", () => {
  const check = (s, patch) => networkDraft(s, { ...net, offset: 0, ...patch }, () => "").canEnable;
  assert.equal(check(art()), true);
  for (const host of ["127.1", "localhost.", "[::1]", "0.0.0.0", ""]) assert.equal(check(art({ host }), { host }), false);
  for (const patch of [{ offset: -1 }, { host: "2.0.0.1" }, { invalid: true }, { mergeChanged: true }, { protocol: "both" }]) assert.equal(check(art(), patch), false);
  for (const s of [art({ dry_run: undefined }), art({ error: "error" }), state({ driver: "ma2", artnet: net }),
    { ...art(), connectionStale: true }, { ...art(), connected: false }, { ...art(), config: { fixtures: [{ universe: 32769 }] } }]) assert.equal(check(s), false);
});
