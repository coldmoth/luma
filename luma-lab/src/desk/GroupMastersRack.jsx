import React, { useEffect, useId, useRef } from "react";
import { Button } from "@astryxdesign/core/Button";
import FaderStrip from "./FaderStrip.jsx";
import { hasReducedGroupMasters } from "./deskModel.mjs";

function GroupStrip({ group, onSet, t }) {
  const lastNonzero = useRef(100);
  useEffect(() => {
    if (group.level > 0) lastNonzero.current = group.level;
  }, [group.level]);

  return <FaderStrip variant="group" label={group.label} color={group.color}
    value={group.level} status={group.muted ? t("desk.muted") : t("desk.fixtureCount", { count: group.fixtureCount })}
    active={!group.muted} onChange={onSet && ((level) => onSet(group.id, level))}
    action={{
      label: t(group.muted ? "desk.full" : "desk.mute"),
      disabled: !onSet,
      onClick: () => onSet(group.id, group.muted ? lastNonzero.current : 0),
    }} />;
}

export default function GroupMastersRack({ items, onSet, onReset, t }) {
  const titleId = useId();
  const indicator = useRef(null);
  const overflow = items.length > 4;

  function updateIndicator(event) {
    const { scrollLeft, scrollWidth } = event.currentTarget;
    indicator.current?.style.setProperty("--desk-scroll-offset", `${scrollLeft / scrollWidth * 100}%`);
  }

  return <section className="desk-rack" aria-labelledby={titleId}>
    <div className="desk-section-header">
      <h3 id={titleId}>{t("desk.groupMasters")}</h3>
      <Button size="sm" variant="secondary" label={t("desk.full")} aria-label={t("desk.resetGroups")}
        isDisabled={!onReset || !hasReducedGroupMasters(items)} onClick={onReset} />
    </div>
    <div className="desk-rack__body">
      <div className="desk-rack__scroll" role={overflow ? "group" : undefined}
        aria-label={overflow ? t("desk.scrollGroups") : undefined} tabIndex={overflow ? 0 : undefined}
        onScroll={overflow ? updateIndicator : undefined}>
        {items.map((group) => <GroupStrip key={group.id} group={group} onSet={onSet} t={t} />)}
      </div>
      {overflow && <div className="desk-rack__indicator" aria-hidden="true">
        <span ref={indicator} style={{ inlineSize: `${400 / items.length}%` }} />
      </div>}
    </div>
  </section>;
}
