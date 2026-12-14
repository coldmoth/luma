import React from "react";
import { Button } from "@astryxdesign/core/Button";
import { bridge, isArtNetDriver } from "./client.mjs";
import { Icon } from "./Icons.jsx";
import { useLanguage } from "./Language.jsx";
import { errorMessage } from "./errors.mjs";

export function fixtureLockSet(state) {
  return new Set((state.status?.artnet?.locked_fixtures || []).map(String));
}

export function isFixtureLocked(state, id, lockedSet) {
  return Boolean(state.live?.[String(id)]?.locked || lockedSet.has(String(id)));
}

export function lockedFixtureIds(state, ids) {
  const lockedSet = fixtureLockSet(state);
  return ids.filter((id) => isFixtureLocked(state, id, lockedSet));
}

export function allFixturesLocked(state, ids = state.selected) {
  return isArtNetDriver(state.status) && ids.length > 0 && lockedFixtureIds(state, ids).length === ids.length;
}

export default function LockedFixturesBanner({ state, selectionEditing, onSelect }) {
  const { t } = useLanguage();
  const lockedSet = fixtureLockSet(state);
  if (!lockedSet.size) return null;
  const lockedIds = [...lockedSet];
  const fixtures = new Map((state.config?.fixtures || []).map((fixture) => [String(fixture.id), fixture]));
  const labels = lockedIds.slice(0, 3).map((id) => fixtures.get(id)?.label || `#${id}`).join(", ");
  const selectableIds = lockedIds.map((id) => fixtures.get(id)).filter((fixture) => fixture && !fixture.missing)
    .map((fixture) => fixture.id);
  const lockReason = bridge.blockReason("fixture_lock");
  return (
    <div className="locked-fixtures-banner">
      <Icon name="lock" size={16} />
      <div className="locked-fixtures-summary" role="status">
        <strong>{t("fixtureLock.count", { count: lockedIds.length })}</strong>
        <span title={labels}>{labels}</span>
      </div>
      <Button size="sm" variant="secondary" label={t("fixtureLock.select")}
        isDisabled={selectionEditing || !selectableIds.length}
        onClick={() => onSelect(selectableIds)} />
      <Button size="sm" variant="secondary" label={t("fixtureLock.unlockAll")}
        isDisabled={Boolean(lockReason)} tooltip={errorMessage(lockReason, t)}
        onClick={() => bridge.action({ a: "fixture_lock", ids: lockedIds, locked: false }).catch((e) => bridge.report(e))} />
    </div>
  );
}
