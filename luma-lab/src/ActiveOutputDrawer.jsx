import React, { useRef, useState } from "react";
import { Badge } from "@astryxdesign/core/Badge";
import { Button } from "@astryxdesign/core/Button";
import { Drawer, DrawerHeader, SegmentedControl, SegmentedControlItem } from "@astryxdesign/core";
import ActiveCuesView from "./ActiveCuesView.jsx";
import { Icon } from "./Icons.jsx";
import { useLanguage } from "./Language.jsx";
import { errorMessage } from "./errors.mjs";
import { activeCues, clamp, displayValues, rgbToHex, supports } from "./model.mjs";
import "./active-drawer.css";

export function getActiveOutputSummary(state) {
  const activeScenes = activeCues(state);
  const litFixtures = [];
  const manualFixtures = [];
  const fresh = state.values_meta?.live?.freshness === "fresh";
  for (const fixture of state.config?.fixtures || []) {
    if (fixture.missing) continue;
    const id = String(fixture.id);
    const live = state.live?.[id];
    const shown = state.shown?.[id];
    const display = displayValues(state, id);
    const level = (fresh ? live?.dim : undefined) ?? display.dim ?? shown?.dim;
    const rgb = (fresh ? live?.rgb : undefined) ?? display.rgb ?? shown?.rgb;
    const white = (fresh ? live?.w : undefined) ?? display.w ?? shown?.w ?? 0;
    const hasDim = supports(fixture, "dim", state.config) && Number.isFinite(level);
    const dim = clamp(hasDim ? level : Math.max(0, white, ...(rgb || [])));
    const manual = Boolean(live?.manual);
    const muted = Boolean(live?.muted);
    const locked = Boolean(live?.locked);
    const isLit = !muted && dim > 0;
    const isManual = manual || muted;
    const entry = { ...fixture, dim, rgb, manual, muted, locked, isLit, isManual };
    if (isLit) litFixtures.push(entry);
    if (isManual) manualFixtures.push(entry);
  }
  const manualAvailable = state.status?.driver === "artnet" || Object.values(state.live || {}).some((value) =>
    value && (typeof value.manual === "boolean" || typeof value.muted === "boolean"));
  return { activeScenes, litFixtures, manualFixtures, manualAvailable, badgeCount: activeScenes.length + manualFixtures.length };
}

export function ActiveDrawerTrigger({ count, scenes, manual, tone, isOpen, onClick }) {
  const { t } = useLanguage();
  const label = t("activeDrawer.button");
  const counts = scenes == null ? String(count ?? 0) : t("activeDrawer.counts", { scenes, manual: manual ?? t("activeDrawer.noData") });
  return (
    <button type="button" className="active-drawer-trigger" data-active-drawer-trigger=""
      aria-label={`${label}: ${counts}`} title={`${label}: ${counts}`} aria-haspopup="dialog" aria-expanded={isOpen} onClick={onClick}>
      <Icon name="layers" size={16} />
      <span className="active-drawer-trigger-label">{label}</span>
      <Badge variant={tone} label={counts} />
    </button>
  );
}

export default function ActiveOutputDrawer({
  isOpen, onOpenChange, state, summary, bridge, isArtNet, onNavigate, onSelectFixture,
  onClearManual, clearManualDisabled,
}) {
  const { t } = useLanguage();
  const [section, setSection] = useState("all");
  const [filter, setFilter] = useState("lit");
  const [busy, setBusy] = useState(false);
  const pending = useRef(false);
  const { activeScenes, litFixtures, manualFixtures, manualAvailable } = summary;
  const fixtures = filter === "lit" ? litFixtures : manualFixtures;
  const selectBlock = bridge.blockReason("select_fixtures");
  const dimBlock = bridge.blockReason("dim");
  const clearBlock = bridge.blockReason("programmer_clear");
  const noManualReadback = filter === "manual" && !manualAvailable;

  async function run(operation, actions) {
    if (pending.current || actions.some((a) => bridge.blockReason(a))) return;
    pending.current = true;
    setBusy(true);
    try {
      await operation();
    } catch (error) {
      bridge.report(error);
    } finally {
      pending.current = false;
      setBusy(false);
    }
  }

  function send(payload) {
    return run(() => bridge.action(payload), [payload.a]);
  }

  function navigate(page) {
    onNavigate(page);
    onOpenChange(false);
  }

  function fixtureAction(label, payload, locked = false) {
    const block = bridge.blockReason(payload.a);
    const reason = errorMessage(block, t) || (locked ? t("activeDrawer.locked") : undefined);
    return <Button size="sm" variant="secondary" label={t(label)} isDisabled={busy || locked || !!block}
      title={reason} onClick={() => send(payload)} />;
  }

  return (
    <Drawer isOpen={isOpen} onOpenChange={onOpenChange} side="end" width={460} label={t("activeDrawer.title")}>
      <DrawerHeader title={t("activeDrawer.title")}
        subtitle={t("activeDrawer.summary", { scenes: activeScenes.length, manual: manualAvailable ? manualFixtures.length : t("activeDrawer.noData"), lit: litFixtures.length })}
        onOpenChange={onOpenChange} />
      {isOpen && <div className="active-drawer-content" data-shortcut-layer="active-drawer">
        <SegmentedControl size="sm" layout="fill" label={t("activeDrawer.title")} value={section} onChange={setSection}>
          <SegmentedControlItem value="all" label={t("activeDrawer.all")} />
          <SegmentedControlItem value="scenes" label={t("activeDrawer.scenes", { count: activeScenes.length })} />
          <SegmentedControlItem value="fixtures" label={t("activeDrawer.fixtures", { count: litFixtures.length })} />
        </SegmentedControl>

        {section !== "fixtures" && <ActiveCuesView embedded state={state} bridge={bridge}
          isArtNet={isArtNet} onNavigate={navigate} />}

        {section !== "scenes" && <section className="active-drawer-fixtures" aria-label={t("activeDrawer.fixtureHeading")}>
          <h2>{t("activeDrawer.fixtureHeading")}</h2>
          <SegmentedControl size="sm" layout="fill" label={t("activeDrawer.fixtureHeading")} value={filter} onChange={setFilter}>
            <SegmentedControlItem value="lit" label={t("activeDrawer.lit", { count: litFixtures.length })} />
            <SegmentedControlItem value="manual" label={t("activeDrawer.manualFilter", { count: manualAvailable ? manualFixtures.length : t("activeDrawer.noData") })} />
          </SegmentedControl>
          {noManualReadback && <p className="active-drawer-note">{t("activeDrawer.ma2Hint")}</p>}
          {(manualFixtures.length > 0 || (!isArtNet && (!clearBlock || noManualReadback))) && (
            <div>
              <Button size="sm" variant="secondary"
                label={t(noManualReadback ? "activeDrawer.clearAllMA2" : "activeDrawer.clearAll")}
                title={errorMessage(clearBlock, t) || undefined} isDisabled={busy || clearManualDisabled || !!clearBlock}
                onClick={() => run(onClearManual, ["programmer_clear"])} />
            </div>
          )}
          {!fixtures.length && !noManualReadback && (
            <p className="active-drawer-note">{t(filter === "lit" ? "activeDrawer.noLit" : "activeDrawer.noManual")}</p>
          )}
          {fixtures.length > 0 && <ul className="active-drawer-fixture-list">
            {fixtures.map((f) => {
              const ids = [f.id];
              const offBlock = selectBlock || dimBlock;
              return <li key={f.id}>
                <button type="button" className="active-drawer-fixture-select"
                  disabled={busy || !!selectBlock} title={errorMessage(selectBlock, t) || undefined}
                  onClick={() => run(async () => {
                    if (await onSelectFixture(f.id)) navigate("hall");
                  }, ["select_fixtures"])}>
                  <span className="active-drawer-swatch" aria-hidden="true"
                    style={{ backgroundColor: f.rgb?.some((value) => value > 0) ? rgbToHex(f.rgb.slice(0, 3)) : "white" }} />
                  <span className="active-drawer-fixture-label">{f.label || `#${f.id}`}</span>
                  <span className="active-drawer-fixture-meta">#{f.id} · {Math.round(f.dim)}%</span>
                </button>
                <div className="active-drawer-fixture-status">
                  {f.manual && <Badge variant="warning" label={t("activeDrawer.manual")} />}
                  {f.muted && <Badge variant="neutral" label={t("activeDrawer.muted")} />}
                  {f.locked && <Badge variant="neutral" label={t("activeDrawer.locked")} />}
                  {f.isLit && !f.isManual && <Badge variant="teal" label={t("activeDrawer.scene")} />}
                </div>
                <div className="active-drawer-fixture-actions">
                  {isArtNet && f.manual && fixtureAction("activeDrawer.release", { a: "fixture_release", ids }, f.locked)}
                  {isArtNet && (f.muted || f.isLit) && fixtureAction(
                    f.muted ? "activeDrawer.unmute" : "activeDrawer.off", { a: "fixture_mute", ids, muted: !f.muted }, f.locked,
                  )}
                  {!isArtNet && f.isLit && <Button size="sm" variant="secondary" label={t("activeDrawer.off")}
                    title={errorMessage(offBlock, t) || undefined} isDisabled={busy || !!offBlock}
                    onClick={() => run(async () => {
                      const context = bridge.context;
                      const revision = bridge.getSnapshot().config?.revision;
                      if (!await onSelectFixture(f.id)) return;
                      await bridge.control({ a: "dim", v: 0 }, () => {
                        const { config, selected } = bridge.getSnapshot();
                        return bridge.context === context && config?.revision === revision &&
                          selected.length === 1 && selected[0] === f.id;
                      });
                    }, ["select_fixtures", "dim"])} />}
                </div>
              </li>;
            })}
          </ul>}
        </section>}
      </div>}
    </Drawer>
  );
}
