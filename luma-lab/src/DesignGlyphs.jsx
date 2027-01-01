import React, { useId } from "react";

export const TYPES = [
  ["head", "24 × 24"],
  ["bar", "34 × 8"],
  ["fresnel", "22 × 22"],
  ["profile", "24 × 24"],
  ["par", "18 × 18"],
  ["washer", "24 × 20"],
  ["generic", "20 × 20"],
];

const planSizes = {
  head: [24, 24],
  bar: [34, 8],
  fresnel: [22, 22],
  profile: [24, 24],
  par: [18, 18],
  washer: [24, 20],
  generic: [20, 20],
};

const viewBoxes = {
  head: "0 0 24 24",
  bar: "0 0 34 8",
  fresnel: "0 0 22 22",
  profile: "0 0 24 24",
  par: "0 0 18 18",
  washer: "0 0 24 20",
  generic: "0 0 20 20",
};

const BAR_CELLS = [2.5, 7.5, 12.5, 17.5, 22.5, 27.5];

// Variant A · Precision Studio (CAD-Minimal)
function Precision({ kind, lit = true, dim = 85 }) {
  const level = lit ? Math.min(1, Math.max(0.18, dim / 100)) : 0;
  const body = { fill: "#202735", stroke: "#adb9cc", strokeWidth: 1.15 };
  const optic = {
    fill: lit ? "currentColor" : "#556178",
    fillOpacity: lit ? 0.55 + level * 0.45 : 0.72,
    stroke: "none",
  };
  switch (kind) {
    case "head":
      return (
        <>
          <path d="M2 10v5q0 7 7 7h6q7 0 7-7v-5" fill="none" stroke="#c4cee1" strokeWidth="1.9" />
          <rect x="5.5" y="1" width="13" height="16" rx="4" {...body} />
          <circle cx="12" cy="7.5" r="4.2" {...optic} />
        </>
      );
    case "par":
      return (
        <>
          <circle cx="9" cy="9" r="8" {...body} />
          <circle cx="9" cy="9" r="5.25" {...optic} />
        </>
      );
    case "bar":
      return (
        <>
          <rect x="0.7" y="0.7" width="32.6" height="6.6" rx="1.4" {...body} />
          {BAR_CELLS.map((x) => (
            <rect key={x} x={x} y="2.45" width="4" height="3.1" rx="0.6" {...optic} />
          ))}
        </>
      );
    case "fresnel":
      return (
        <>
          <path d="M5 1H17L15 5H7ZM5 21H17L15 17H7ZM1 5V17L5 15V7ZM21 5V17L17 15V7Z" {...body} />
          <rect x="4.5" y="4.5" width="13" height="13" rx="2" {...body} />
          <circle cx="11" cy="11" r="4.35" {...optic} />
        </>
      );
    case "profile":
      return (
        <>
          <path d="M7 2H17V10L19 14V21L17 23H7L5 21V14L7 10Z" {...body} />
          <path d="M4 11H20" fill="none" stroke="#c4cee1" strokeWidth="1.6" />
          <rect x="8.5" y="1" width="7" height="4" rx="0.6" {...optic} />
        </>
      );
    case "washer":
      return (
        <>
          <rect x="7" y="15" width="10" height="4" rx="1.4" {...body} />
          <rect x="1" y="1" width="22" height="15" rx="2" {...body} />
          <circle cx="7.4" cy="8.5" r="3.7" {...optic} />
          <circle cx="16.6" cy="8.5" r="3.7" {...optic} />
        </>
      );
    default:
      return (
        <>
          <rect x="3.5" y="3.5" width="13" height="13" rx="1" transform="rotate(45 10 10)" {...body} />
          <circle cx="10" cy="10" r="3.7" {...optic} />
        </>
      );
  }
}

// Variant B · Tactile Precision (hybrid of A's crisp silhouette + B's metallic housing, dark bezel & luminous core)
function TactilePrecision({ kind, lit = true, dim = 85, metalId }) {
  const level = lit ? Math.min(1, Math.max(0.18, dim / 100)) : 0;
  const body = {
    fill: `url(#${metalId})`,
    stroke: "#9aa8bf",
    strokeWidth: 0.9,
  };
  const bezel = {
    fill: "#10141e",
    stroke: "#10141e",
    strokeWidth: 2.2,
  };
  const optic = {
    fill: lit ? "currentColor" : "#4b566d",
    fillOpacity: lit ? 0.56 + level * 0.44 : 0.72,
    stroke: "none",
  };
  const core = lit && dim > 0
    ? {
        fill: "#ffffff",
        fillOpacity: Math.min(0.88, 0.24 + level * 0.64),
        stroke: "none",
      }
    : null;

  switch (kind) {
    case "head":
      return (
        <>
          <path d="M1 9H4V14Q4 19 9 19H15Q20 19 20 14V9H23V15Q23 23 15 23H9Q1 23 1 15Z" {...body} />
          <rect x="5.5" y="1" width="13" height="16" rx="5.2" {...body} />
          <circle cx="12" cy="7.5" r="4.2" {...bezel} />
          <circle cx="12" cy="7.5" r="4.2" {...optic} />
          {core && <circle cx="12" cy="7.5" r="1.8" {...core} />}
        </>
      );
    case "par":
      return (
        <>
          <circle cx="9" cy="9" r="8" {...body} />
          <circle cx="9" cy="9" r="5.25" {...bezel} />
          <circle cx="9" cy="9" r="5.25" {...optic} />
          {core && <circle cx="9" cy="9" r="2.2" {...core} />}
        </>
      );
    case "bar":
      return (
        <>
          <rect x="0.7" y="0.7" width="32.6" height="6.6" rx="2.2" {...body} />
          {BAR_CELLS.map((x) => (
            <rect key={`b-${x}`} x={x} y="2.45" width="4" height="3.1" rx="1.05" fill="#10141e" stroke="#10141e" strokeWidth="1.6" />
          ))}
          {BAR_CELLS.map((x) => (
            <rect key={`o-${x}`} x={x} y="2.45" width="4" height="3.1" rx="1.05" {...optic} />
          ))}
          {core && BAR_CELLS.map((x) => (
            <rect key={`c-${x}`} x={x + 1.1} y="3.35" width="1.8" height="1.3" rx="0.6" {...core} />
          ))}
        </>
      );
    case "fresnel":
      return (
        <>
          <path d="M5 1H17L15 5H7ZM5 21H17L15 17H7ZM1 5V17L5 15V7ZM21 5V17L17 15V7Z" {...body} />
          <circle cx="11" cy="11" r="6.5" {...body} />
          <circle cx="11" cy="11" r="4.35" {...bezel} />
          <circle cx="11" cy="11" r="4.35" {...optic} />
          {core && <circle cx="11" cy="11" r="1.85" {...core} />}
        </>
      );
    case "profile":
      return (
        <>
          <path d="M7 2H17V10L19 14V21L17 23H7L5 21V14L7 10Z" {...body} />
          <path d="M4 11H20" fill="none" stroke="#c4cee1" strokeWidth="1.6" />
          <rect x="8" y="14" width="8" height="6" rx="1.8" fill="#1b2230" stroke="none" />
          <rect x="8.5" y="1" width="7" height="4" rx="1.1" {...bezel} />
          <rect x="8.5" y="1" width="7" height="4" rx="1.1" {...optic} />
          {core && <rect x="10" y="2.05" width="4" height="1.9" rx="0.7" {...core} />}
        </>
      );
    case "washer":
      return (
        <>
          <rect x="7" y="15" width="10" height="4" rx="1.4" {...body} />
          <rect x="1" y="1" width="22" height="15" rx="3.2" {...body} />
          <circle cx="7.4" cy="8.5" r="3.7" {...bezel} />
          <circle cx="16.6" cy="8.5" r="3.7" {...bezel} />
          <circle cx="7.4" cy="8.5" r="3.7" {...optic} />
          <circle cx="16.6" cy="8.5" r="3.7" {...optic} />
          {core && (
            <>
              <circle cx="7.4" cy="8.5" r="1.55" {...core} />
              <circle cx="16.6" cy="8.5" r="1.55" {...core} />
            </>
          )}
        </>
      );
    default:
      return (
        <>
          <rect x="3.5" y="3.5" width="13" height="13" rx="2.2" transform="rotate(45 10 10)" {...body} />
          <circle cx="10" cy="10" r="3.7" {...bezel} />
          <circle cx="10" cy="10" r="3.7" {...optic} />
          {core && <circle cx="10" cy="10" r="1.55" {...core} />}
        </>
      );
  }
}

// Variant C · Plot (kept for /design-lab comparison)
function Plot({ kind, detailed }) {
  switch (kind) {
    case "head":
      return <><path d="M5 11v12l7 4h8l7-4V11M12 27v3h8v-3" /><path d="m10 5 12-2 3 15-12 2Z" fill="var(--dl-solid)" /><path d="m11 7 11-2" className="dl-optic" strokeWidth="3" />{detailed && <path d="m14 15 6-1M8 30h16" />}</>;
    case "fresnel":
      return <><path d="M9 8h14v16H9ZM9 8 5 4v8M23 8l4-4v8M9 24l-4 4v-8M23 24l4 4v-8" /><circle cx="16" cy="16" r="4" className="dl-optic" />{detailed && <circle cx="16" cy="16" r="6" />}</>;
    case "profile":
      return <><path d="M3 9h10l8 5h10v9H21l-8 5H3ZM10 9v19M25 14v9M7 28v3h10" fill="var(--dl-solid)" />{detailed && <path d="M4 5h8v4M17 16v6" />}<path d="M29 16v5" className="dl-optic" /></>;
    case "par":
      return <><path d="m8 12 3 14h10l3-14M5 16v9l11 5 11-5v-9" /><ellipse cx="16" cy="10" rx="8" ry="5" className="dl-optic" />{detailed && <ellipse cx="16" cy="10" rx="4" ry="2" />}</>;
    case "washer":
      return <><path d="m2 8 28 0-4 16H6ZM10 24v5h12v-5" fill="var(--dl-solid)" /><path d="M6 12h20" className="dl-optic" strokeWidth="2" />{detailed && <path d="M10 16v4M16 16v4M22 16v4" />}</>;
    case "bar":
      return <><path d="M1 1v6M35 1v6M1 4h34" /><path d="M4 4h7m2 0h10m2 0h7" className="dl-optic" strokeWidth="2" /></>;
    default:
      return <><path d="m16 3 13 13-13 13L3 16Z" /><path d="M12 12a4 4 0 0 1 8 0c0 3-4 3-4 6M16 23h.01" /></>;
  }
}

export function DesignGlyph({
  kind = "head",
  variant = "B",
  context = "plan",
  lit = true,
  dim = 85,
  ...props
}) {
  const metalId = useId();
  const detailed = context !== "plan";
  const safeKind = planSizes[kind] ? kind : "generic";
  const [w, h] = safeKind === "bar"
    ? (detailed ? [44, 10] : [34, 8])
    : detailed
      ? [context === "inspector" ? 36 : 32, context === "inspector" ? 36 : 32]
      : planSizes[safeKind];
  const viewBox = variant === "C"
    ? (safeKind === "bar" ? "0 0 36 8" : "0 0 32 32")
    : viewBoxes[safeKind];

  return (
    <svg
      width={w}
      height={h}
      viewBox={viewBox}
      fill="none"
      stroke="currentColor"
      strokeWidth={variant === "C" ? 1.6 : 1.15}
      strokeLinejoin="round"
      strokeLinecap="round"
      aria-hidden="true"
      {...props}
    >
      {variant === "B" && (
        <defs>
          <linearGradient id={metalId} x1="0" y1="0" x2="0" y2="1">
            <stop offset="0%" stopColor="#72809a" />
            <stop offset="38%" stopColor="#3f4a5f" />
            <stop offset="100%" stopColor="#232a39" />
          </linearGradient>
        </defs>
      )}
      {variant === "A" ? (
        <Precision kind={safeKind} lit={lit} dim={dim} />
      ) : variant === "B" ? (
        <TactilePrecision kind={safeKind} lit={lit} dim={dim} metalId={metalId} />
      ) : (
        <Plot kind={safeKind} detailed={detailed} />
      )}
    </svg>
  );
}
