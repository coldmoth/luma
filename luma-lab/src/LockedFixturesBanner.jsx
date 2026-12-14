import React, { useEffect, useState } from "react";
import { Button } from "@astryxdesign/core/Button";
import { Popover } from "@astryxdesign/core/Popover";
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

export default function LockedFixturesCornerButton({ state, selectionEditing, onSelect }) {
  const { t } = useLanguage();
  const [open, setOpen] = useState(false);
  const lockedSet = fixtureLockSet(state);
  useEffect(() => {
    if (!lockedSet.size) setOpen(false);
  }, [lockedSet.size]);
  if (!lockedSet.size) return null;
  const lockedIds = [...lockedSet];
  const fixtures = new Map((state.config?.fixtures || []).map((fixture) => [String(fixture.id), fixture]));
  const selectableIds = lockedIds.map((id) => fixtures.get(id)).filter((fixture) => fixture && !fixture.missing)
    .map((fixture) => fixture.id);
  const lockReason = bridge.blockReason("fixture_lock");
  const countLabel = t("fixtureLock.count", { count: lockedIds.length });

  return (
    <Popover isOpen={open} onOpenChange={setOpen} placement="above" alignment="end"
      presentation="popover" padding={3} width={280} label={countLabel}
      content={open && (
        <div className="locked-fixtures-popover" data-shortcut-layer="locked-fixtures">
          <strong>{countLabel}</strong>
          <ul>
            {lockedIds.map((id) => <li key={id}>{fixtures.get(id)?.label || `#${id}`}</li>)}
          </ul>
          <div className="locked-fixtures-actions">
            <Button size="sm" variant="secondary" label={t("fixtureLock.select")}
              isDisabled={selectionEditing || state.selecting || !onSelect || !selectableIds.length}
              onClick={() => onSelect(selectableIds)} />
            <Button size="sm" variant="secondary" label={t("fixtureLock.unlockAll")}
              isDisabled={Boolean(lockReason)} tooltip={errorMessage(lockReason, t)}
              onClick={() => bridge.action({ a: "fixture_lock", ids: lockedIds, locked: false }).catch((e) => bridge.report(e))} />
          </div>
        </div>
      )}
    >
      <Button size="sm" variant="secondary" className="locked-fixtures-trigger"
        label={String(lockedIds.length)} aria-label={countLabel} icon={<Icon name="lock" size={14} />} />
    </Popover>
  );
}
