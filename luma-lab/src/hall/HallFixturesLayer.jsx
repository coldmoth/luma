import React from "react";
import { DesignGlyph } from "../DesignGlyphs.jsx";
import { Icon } from "../Icons.jsx";
import { isFixtureLocked } from "../LockedFixturesBanner.jsx";
import { clamp, fixtureAngle, fixtureKind, visibleLitColor } from "../model.mjs";

export const sizes = {
  head: [24, 24],
  par: [18, 18],
  bar: [34, 8],
  fresnel: [22, 22],
  profile: [24, 24],
  washer: [24, 20],
  generic: [20, 20],
};

const glyphStyle = { "--dl-solid": "var(--elev)", "--dl-surface": "var(--panel)" };

export default function HallFixturesLayer({
  positioned, state, selection, editing, is3D, camera, p, p3, effectiveFixture, fixtureZOf,
  visuals, baseValuesById, fixtureScreenAngle, hall, editorScale, visualScale, touchTarget,
  locked, lockedFixtures, selectable, busy, pickingMany, candidate, choose, begin, rotateWithKey,
  showStatusBadges, chaserOverlay, blackoutActive, beams, ids, glyph, t,
}) {
  const fixtures = positioned
    .map((f) => {
      const shownF = effectiveFixture(f);
      const fz = fixtureZOf(shownF);
      const [sx, sy, depth] = p3(shownF.x, shownF.y, is3D ? fz : 0);
      const [floorX, floorY] = is3D ? p(shownF.x, shownF.y, 0) : [sx, sy];
      const kind = visuals[f.id] || fixtureKind(f);
      const [w, h] = sizes[kind];
      const v = baseValuesById[f.id];
      const angle = fixtureScreenAngle(shownF, kind, v);
      const on = selection.includes(f.id);
      const locked = !editing && isFixtureLocked(state, f.id, lockedFixtures);
      return { f, shownF, fz, sx, sy, floorX, floorY, depth, kind, w, h, v, angle, on, locked };
    })
    .sort((a, b) => {
      if (editing && a.on !== b.on) return Number(a.on) - Number(b.on);
      return b.depth - a.depth || a.f.id - b.f.id;
    });

  return (
    <>
      {!editing && chaserOverlay?.orderedIds?.length >= 2 && (() => {
        const pts = chaserOverlay.orderedIds
          .map((id) => {
            const fix = positioned.find((item) => item.id === id);
            if (!fix) return null;
            const shown = effectiveFixture(fix);
            const [x, y] = p(shown.x, shown.y, is3D ? fixtureZOf(shown) : 0);
            return { id, x, y };
          })
          .filter(Boolean);
        if (pts.length < 2) return null;
        const poly = pts.map((pt) => `${pt.x.toFixed(1)},${pt.y.toFixed(1)}`).join(" ");
        return (
          <g className="chaser-order-route" data-chaser-route="true" pointerEvents="none">
            <polyline
              points={poly}
              fill="none"
              stroke="#38d6c4"
              strokeWidth="2"
              strokeOpacity="0.72"
              strokeDasharray="6 4"
              strokeLinecap="round"
              strokeLinejoin="round"
            />
            {pts.slice(0, -1).map((a, idx) => {
              const b = pts[idx + 1];
              const dx = b.x - a.x;
              const dy = b.y - a.y;
              if (Math.hypot(dx, dy) < 18) return null;
              const mx = (a.x + b.x) / 2;
              const my = (a.y + b.y) / 2;
              const deg = (Math.atan2(dy, dx) * 180) / Math.PI;
              return (
                <polygon
                  key={`${a.id}-${b.id}`}
                  points="-4,-3 4,0 -4,3"
                  fill="#38d6c4"
                  fillOpacity="0.9"
                  transform={`translate(${mx.toFixed(1)} ${my.toFixed(1)}) rotate(${deg.toFixed(1)})`}
                />
              );
            })}
          </g>
        );
      })()}
      {fixtures
        .map(({ f, shownF, fz, sx, sy, floorX, floorY, on, kind, w, h, v, angle, locked }) => {
          const hasZ = Number.isFinite(shownF.z);
          const rawHit = (touchTarget ? 22 : kind === "par" ? 13 : 16) / editorScale;
          const hit = editing ? rawHit : Math.min(22, rawHit);
          const isLit = !editing && !f.missing && !v.muted && !blackoutActive && typeof v.dim === "number" && v.dim > 0;
          const glowColor = visibleLitColor(v.rgb);
          const hitW = editing || touchTarget ? hit * 2 : kind === "bar" ? 46 : 34;
          const hitH = editing || touchTarget ? hit * 2 : kind === "bar" ? 22 : 38;
          const selW = w + 8;
          const selH = h + 8;
          const isCandidate = candidate === f.id;
          const barRad = (angle * Math.PI) / 180;
          const idY =
            kind === "bar"
              ? Math.round(Math.abs(Math.sin(barRad)) * (w / 2) + Math.abs(Math.cos(barRad)) * (h / 2) + 12)
              : 24;
          const liftPx = is3D && fz > 0.05 ? Math.max(0, Math.round(floorY - sy)) : 0;
          const chaserOrderIdx = !editing && Array.isArray(chaserOverlay?.orderedIds)
            ? chaserOverlay.orderedIds.indexOf(f.id)
            : -1;
          const chaserInScope = !editing && Array.isArray(chaserOverlay?.scopeIds) && chaserOverlay.scopeIds.includes(f.id);
          const chaserProbed = !editing && chaserOverlay?.highlightedId === f.id;
          return (
            <React.Fragment key={f.id}>
              {is3D && fz > 0.05 && (editing || on) && (
                <g data-fixture-drop={f.id} pointerEvents="none">
                  <line
                    x1={floorX}
                    y1={floorY}
                    x2={sx}
                    y2={sy}
                    stroke={on ? "var(--accent-strong)" : "#7dd3fc"}
                    strokeOpacity={on ? "0.65" : "0.3"}
                    strokeWidth="1"
                    strokeDasharray="3 3"
                  />
                  <circle
                    cx={floorX}
                    cy={floorY}
                    r="2.2"
                    fill={on ? "var(--accent-strong)" : "#7dd3fc"}
                    fillOpacity={on ? "0.8" : "0.42"}
                  />
                </g>
              )}
              <g
                data-fixture={f.id}
                data-kind={kind}
                data-visual-scale={visualScale}
                data-z-lift={liftPx}
                data-truss-id={shownF.truss_id || undefined}
                data-missing={!editing && f.missing ? "" : undefined}
                role="button"
                tabIndex={!editing && f.missing ? -1 : 0}
                aria-disabled={!editing && (busy || f.missing || !selectable)}
                aria-label={`${f.label || f.id}, ID ${f.id}${locked ? `, ${t("fixtureLock.locked")}` : ""}`}
                aria-pressed={on}
                className={`stage-fixture ${on ? "selected" : ""}${locked ? " is-fixture-locked" : ""}`}
                transform={`translate(${sx} ${sy})`}
                onClick={(e) => {
                  if (!editing || e.detail === 0) choose(f, e);
                }}
                onKeyDown={(e) => {
                  if (["Enter", " "].includes(e.key)) {
                    e.preventDefault();
                    choose(f, e);
                  }
                }}
                onPointerDown={(e) => {
                  if (editing) begin(e, "move", f);
                }}
              >
                <title>
                  {f.label}
                  {hasZ ? ` · Z ${shownF.z}m` : ""} ·{" "}
                  {v.source === "simulation"
                    ? t("hall.mockModel")
                    : v.source === "readback"
                      ? t("hall.readback")
                      : v.source === "last"
                        ? t("hall.lastKnown")
                        : t("evidence.unconfirmed")}
                </title>
                <g data-fixture-visual transform={visualScale !== 1 ? `scale(${visualScale})` : undefined}>
                  <rect
                    data-hall-hit={!editing && !f.missing ? "" : undefined}
                    x={-hitW / 2}
                    y={-hitH / 2}
                    width={hitW}
                    height={hitH}
                    rx="8"
                    transform={kind === "bar" ? `rotate(${angle})` : undefined}
                    fill="transparent"
                    stroke="none"
                  />
                  {!editing && !f.missing && !beams && (
                    <circle
                      cx="0"
                      cy="0"
                      r={kind === "bar" ? 14 : 15}
                      fill={`url(#spot-${f.id})`}
                      data-live-halo={f.id}
                      opacity={isLit ? clamp(v.dim / 100, 0.18, 0.85) : 0}
                      pointerEvents="none"
                    />
                  )}
                  <g transform={`rotate(${angle}) translate(${-w / 2} ${-h / 2})`}>
                    {editing || f.missing ? glyph(f) : (
                      <>
                        <DesignGlyph kind={kind} width={w} height={h} lit={false}
                          color="var(--muted)" style={glyphStyle} data-live-unlit={f.id}
                          visibility={isLit ? "hidden" : "visible"} />
                        <DesignGlyph kind={kind} width={w} height={h} dim={isLit ? clamp(v.dim) : 100}
                          color={glowColor} style={glyphStyle} data-live-body={f.id}
                          visibility={isLit ? "visible" : "hidden"} />
                      </>
                    )}
                  </g>
                  {(on || isCandidate) && (
                    <rect
                      data-hall-selection=""
                      x={-selW / 2}
                      y={-selH / 2}
                      width={selW}
                      height={selH}
                      rx={kind === "bar" ? 5 : 7}
                      transform={kind === "bar" ? `rotate(${angle})` : undefined}
                      fill="none"
                      stroke={isCandidate ? "#f7de9e" : "#c1a5ff"}
                      strokeWidth={isCandidate || pickingMany ? 2 : 1.5}
                      pointerEvents="none"
                    />
                  )}
                  {ids && (
                    <text
                      x="0"
                      y={idY}
                      data-live-label={!editing && !on && !f.missing ? f.id : undefined}
                      textAnchor="middle"
                      fontSize="10"
                      fontWeight={on ? "700" : "600"}
                      fill={on ? "var(--text)" : isLit ? glowColor : "var(--sub)"}
                      fillOpacity={on ? 1 : isLit ? 0.92 : 0.88}
                    >
                      {f.id}
                    </text>
                  )}
                  {chaserInScope && chaserOrderIdx < 0 && (
                    <circle
                      cx="0"
                      cy="0"
                      r={kind === "bar" ? 20 : 17}
                      fill="none"
                      stroke="#38d6c4"
                      strokeOpacity="0.6"
                      strokeWidth="1.4"
                      strokeDasharray="3 3"
                      pointerEvents="none"
                    />
                  )}
                  {chaserProbed && (
                    <circle
                      cx="0"
                      cy="0"
                      r={kind === "bar" ? 24 : 20}
                      fill="rgba(255, 184, 77, 0.14)"
                      stroke="#ffb84d"
                      strokeWidth="2.4"
                      data-chaser-probe-ring={f.id}
                      pointerEvents="none"
                    />
                  )}
                  {chaserOrderIdx >= 0 && (
                    <g
                      transform="translate(14 -14)"
                      data-chaser-order={chaserOrderIdx + 1}
                      pointerEvents="none"
                    >
                      <circle
                        cx="0"
                        cy="0"
                        r="9.5"
                        fill={chaserProbed ? "#ffb84d" : "#38d6c4"}
                        stroke="#0b1018"
                        strokeWidth="1.8"
                      />
                      <text
                        x="0"
                        y="3.5"
                        textAnchor="middle"
                        fontSize="10"
                        fontWeight="800"
                        fill="#081018"
                      >
                        {chaserOrderIdx + 1}
                      </text>
                    </g>
                  )}
                </g>
              </g>
            </React.Fragment>
          );
        })}
      {showStatusBadges && (
        <g className="stage-fixture-markers" pointerEvents="none">
          {fixtures.map(({ f, sx, sy, kind, w, h, angle, locked }) => {
            const liveVal = state.live?.[f.id] ?? state.shown?.[f.id];
            if (!locked && !liveVal?.muted && !liveVal?.manual) return null;
            const radians = kind === "bar" ? angle * Math.PI / 180 : 0;
            const cos = Math.cos(radians);
            const sin = Math.sin(radians);
            const corner = (x) => `translate(${x * cos + h / 2 * sin} ${x * sin - h / 2 * cos})`;
            return (
              <g key={f.id} data-fixture-marker-for={f.id} transform={`translate(${sx} ${sy}) scale(${visualScale})`}>
                {locked && (
                  <g className="fixture-lock-marker" role="img" aria-label={t("fixtureLock.locked")}
                    transform={corner(-w / 2)}>
                    <title>{t("fixtureLock.locked")}</title>
                    <circle r="6" />
                    <Icon name="lock" size={9} x={-4.5} y={-4.5} />
                  </g>
                )}
                {liveVal?.muted ? (
                  <g className="fixture-override-marker" data-fixture-muted="1" transform={corner(w / 2)}>
                    <title>{t("inspector.fixtureMuted")}</title>
                    <circle r="5" />
                    <path d="M-2 -2 L2 2 M2 -2 L-2 2" />
                  </g>
                ) : liveVal?.manual && (
                  <circle className="fixture-override-marker" data-fixture-manual="1" transform={corner(w / 2)} r="2.8">
                    <title>{t("inspector.fixtureManual")}</title>
                  </circle>
                )}
              </g>
            );
          })}
        </g>
      )}
      {editing &&
        selection.length === 1 &&
        positioned
          .filter((f) => selection.includes(f.id))
          .map((f) => {
            const shown = effectiveFixture(f);
            const [x, y] = p(shown.x, shown.y, is3D ? fixtureZOf(shown) : 0);
            const angle = fixtureAngle(shown, visuals[f.id] || fixtureKind(f), hall);
            const screenAngle = angle + (is3D ? camera.yaw : 0);
            const scale = editorScale;
            const radius = 42 / scale;
            const r = (screenAngle * Math.PI) / 180;
            const hx = x + Math.sin(r) * radius;
            const hy = y - Math.cos(r) * radius;
            return (
              <g key={f.id} data-rotation={f.id} className="rotation-control">
                <path d={`M${x},${y}L${hx},${hy}`} stroke="var(--accent-strong)" strokeWidth={1 / scale} pointerEvents="none" />
                <g
                  transform={`translate(${hx} ${hy})`}
                  role="slider"
                  tabIndex={locked ? -1 : 0}
                  aria-label={t("hall.rotateFixture")}
                  aria-description={t("hall.rotateKeys")}
                  aria-valuemin={0}
                  aria-valuemax={360}
                  aria-valuenow={angle}
                  aria-disabled={locked}
                  onPointerDown={(e) => begin(e, "rotate", f)}
                  onKeyDown={(e) => rotateWithKey(e, f, angle)}
                >
                  <circle r={22 / scale} fill="transparent" />
                  <circle r={8 / scale} fill="var(--accent-strong)" stroke="var(--bg)" strokeWidth={2 / scale} pointerEvents="none" />
                  <text x={13 / scale} y={-10 / scale} fontSize={11 / scale} fill="var(--text)" pointerEvents="none">
                    {angle.toFixed(1)}°
                  </text>
                </g>
              </g>
            );
          })}
    </>
  );
}
