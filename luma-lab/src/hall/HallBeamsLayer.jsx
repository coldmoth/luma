import React from "react";
import { visibleLitColor } from "../model.mjs";

export function HallBeamDefs({ positioned, baseValuesById, beamModels }) {
  return (
    <defs>
      <filter id="beamBlur" x="-60%" y="-60%" width="220%" height="220%">
        <feGaussianBlur stdDeviation="3.2" />
      </filter>
      <filter id="washBlur" x="-70%" y="-70%" width="240%" height="240%">
        <feGaussianBlur stdDeviation="4.4" />
      </filter>
      <filter id="barWashBlur" x="-50%" y="-50%" width="200%" height="200%">
        <feGaussianBlur stdDeviation="2.6" />
      </filter>
      <filter id="barSoftBlur" x="-50%" y="-50%" width="200%" height="200%">
        <feGaussianBlur stdDeviation="3.2" />
      </filter>
      {positioned.map((f) => {
        const c = visibleLitColor(baseValuesById[f.id]?.rgb);
        return (
          <React.Fragment key={f.id}>
            <linearGradient id={`bar-wash-${f.id}`} x1="0" y1="0" x2="0" y2="1">
              <stop offset="0%" data-live-grad-stop={f.id} stopColor={c} stopOpacity="0.68" />
              <stop offset="38%" data-live-grad-stop={f.id} stopColor={c} stopOpacity="0.26" />
              <stop offset="76%" data-live-grad-stop={f.id} stopColor={c} stopOpacity="0.06" />
              <stop offset="100%" data-live-grad-stop={f.id} stopColor={c} stopOpacity="0" />
            </linearGradient>
            <radialGradient id={`spot-${f.id}`} cx="50%" cy="50%" r="50%">
              <stop offset="0%" data-live-grad-stop={f.id} stopColor={c} stopOpacity="0.52" />
              <stop offset="48%" data-live-grad-stop={f.id} stopColor={c} stopOpacity="0.18" />
              <stop offset="100%" data-live-grad-stop={f.id} stopColor={c} stopOpacity="0" />
            </radialGradient>
          </React.Fragment>
        );
      })}
      {beamModels.map((item) => {
        if (!item.geom && item.mode !== "head") return null;
        const isWash = item.mode === "wash";
        return (
          <React.Fragment key={`beam-defs-${item.id}`}>
            {item.mode === "head" && (
              <filter id={`head-blur-${item.id}`} x="-90%" y="-90%" width="280%" height="280%">
                <feGaussianBlur stdDeviation={item.blur ?? 3.2} />
              </filter>
            )}
            {item.geom && (
              <linearGradient
                id={`beam-${item.id}`}
                gradientUnits="userSpaceOnUse"
                x1={item.geom.grad.x1}
                y1={item.geom.grad.y1}
                x2={item.geom.grad.x2}
                y2={item.geom.grad.y2}
              >
                <stop offset="0%" data-live-grad-stop={item.id} stopColor={item.color} stopOpacity={isWash ? "0.42" : "0.68"} />
                <stop offset="44%" data-live-grad-stop={item.id} stopColor={item.color} stopOpacity={isWash ? "0.15" : "0.26"} />
                <stop offset="80%" data-live-grad-stop={item.id} stopColor={item.color} stopOpacity={isWash ? "0.04" : "0.08"} />
                <stop offset="100%" data-live-grad-stop={item.id} stopColor={item.color} stopOpacity="0" />
              </linearGradient>
            )}
          </React.Fragment>
        );
      })}
    </defs>
  );
}

export function HallBeamsLayer({ beamModels, top }) {
  return (
    <g className="hall-beams" pointerEvents="none">
      {beamModels.map((item) => {
        if (item.mode === "bar") {
          return (
            <g
              data-bar-glow={item.id}
              data-live-bar={item.id}
              key={item.id}
              transform={`translate(${item.sx} ${item.sy}) rotate(${item.washAngle})`}
              opacity={item.opacity}
            >
              <path
                d={`M -17 2 L 17 2 L ${30 * item.washScale} 56 Q 0 64 ${-30 * item.washScale} 56 Z`}
                fill={`url(#bar-wash-${item.id})`}
                filter="url(#barWashBlur)"
              />
              <rect
                x="-16"
                y="-2.5"
                width="32"
                height="5"
                rx="2.5"
                data-live-bar-fill={item.id}
                fill={item.color}
                opacity="0.55"
                filter="url(#barSoftBlur)"
              />
            </g>
          );
        }

        if (item.mode === "head" || item.mode === "profile") {
          const baseR = item.spotRadius ?? item.geom?.r1 ?? 16;
          const spotRx = Math.round(baseR * (top ? 1.08 : 1.24));
          const spotRy = Math.round(baseR * (top ? 1.08 : 0.74));
          const blurFilter = item.mode === "head" ? `url(#head-blur-${item.id})` : "url(#beamBlur)";
          const floorSpot = item.mode === "head" ? (item.floorSpotOpacity ?? 1) : 1;
          return (
            <g key={item.id} data-live-beam={item.id} opacity={item.opacity}>
              <circle cx={item.sx} cy={item.sy} r="12" fill={`url(#spot-${item.id})`} opacity="0.65" />
              {item.geom ? (
                <path
                  data-beam={item.id}
                  d={item.geom.d}
                  fill={`url(#beam-${item.id})`}
                  filter={blurFilter}
                />
              ) : (
                <ellipse
                  data-beam={item.id}
                  cx={item.sx}
                  cy={item.sy}
                  rx={Math.round(spotRx * 1.15)}
                  ry={Math.round(spotRy * 1.15)}
                  fill={`url(#spot-${item.id})`}
                  filter={blurFilter}
                />
              )}
              {floorSpot > 0 && (
                <ellipse
                  cx={item.tx}
                  cy={item.ty}
                  rx={spotRx}
                  ry={spotRy}
                  fill={`url(#spot-${item.id})`}
                  opacity={floorSpot}
                />
              )}
            </g>
          );
        }

        return (
          <g key={item.id} data-beam={item.id} data-live-beam={item.id} opacity={item.opacity}>
            <ellipse
              cx={item.cx}
              cy={item.cy}
              rx={item.haloRx}
              ry={item.haloRy}
              fill={`url(#spot-${item.id})`}
            />
            {item.geom && (
              <path
                d={item.geom.d}
                fill={`url(#beam-${item.id})`}
                filter="url(#washBlur)"
                opacity="0.72"
              />
            )}
          </g>
        );
      })}
    </g>
  );
}
