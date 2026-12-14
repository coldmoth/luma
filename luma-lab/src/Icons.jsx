import { DesignGlyph } from "./DesignGlyphs.jsx";
import React from "react";
const paths = {
  more: "M5 11h.01 M12 11h.01 M19 11h.01 M5 13h.01 M12 13h.01 M19 13h.01",
  hall: "M3 5h18v14H3z M3 9h18 M7 5v14 M17 5v14",
  fixtures: "M5 8h14v9H5z M8 4v4 M16 4v4 M8 17v3 M16 17v3 M9 11h6v3H9z",
  scenes: "m9 5 11 7-11 7z M4 5v14",
  layout: "M3 3h7v7H3z M14 3h7v7h-7z M3 14h7v7H3z M14 14h7v7h-7z",
  settings:
    "M12 15a3 3 0 1 0 0-6 3 3 0 0 0 0 6Z M19.4 15a1.65 1.65 0 0 0 .33 1.82l.06.06a2 2 0 1 1-2.83 2.83l-.06-.06a1.65 1.65 0 0 0-1.82-.33 1.65 1.65 0 0 0-1 1.51V21a2 2 0 1 1-4 0v-.09a1.65 1.65 0 0 0-1-1.51 1.65 1.65 0 0 0-1.82.33l-.06.06a2 2 0 1 1-2.83-2.83l.06-.06a1.65 1.65 0 0 0 .33-1.82 1.65 1.65 0 0 0-1.51-1H3a2 2 0 1 1 0-4h.09a1.65 1.65 0 0 0 1.51-1 1.65 1.65 0 0 0-.33-1.82l-.06-.06a2 2 0 1 1 2.83-2.83l.06.06a1.65 1.65 0 0 0 1.82.33h.08a1.65 1.65 0 0 0 1-1.51V3a2 2 0 1 1 4 0v.09a1.65 1.65 0 0 0 1 1.51h.08a1.65 1.65 0 0 0 1.82-.33l.06-.06a2 2 0 1 1 2.83 2.83l-.06.06a1.65 1.65 0 0 0-.33 1.82v.08a1.65 1.65 0 0 0 1.51 1H21a2 2 0 1 1 0 4h-.09a1.65 1.65 0 0 0-1.51 1Z",
  collapse: "m14 6-6 6 6 6",
  expand: "m10 6 6 6-6 6",
  power: "M12 2.5v9.5 M6.34 5.64a8.5 8.5 0 1 0 11.32 0",
  sun: "M12 3v2.2 M12 18.8V21 M3 12h2.2 M18.8 12H21 M5.64 5.64l1.56 1.56 M16.8 16.8l1.56 1.56 M5.64 18.36l1.56-1.56 M16.8 7.2l1.56-1.56 M16 12a4 4 0 1 1-8 0 4 4 0 0 1 8 0",
  keyboard: "M2 6h20v12H2z M5 9h1 M9 9h1 M13 9h1 M17 9h2 M6 14h12",
  plus: "M12 5v14 M5 12h14",
  minus: "M5 12h14",
  reset: "M3 10a9 9 0 1 1 2 8 M3 3v7h7",
  search: "M16 16l5 5 M18 10a8 8 0 1 1-16 0 8 8 0 0 1 16 0",
  check: "m5 12 4 4 10-10",
  close: "m6 6 12 12 M6 18 18 6",
  lock: "M5 10h14v11H5z M8 10V7a4 4 0 0 1 8 0v3 M12 14v3",
  unlock: "M5 10h14v11H5z M8 10V7a4 4 0 0 1 7.5-2 M12 14v3",
  arrow: "M5 12h14 m-5-5 5 5-5 5",
  link: "M10 13a5 5 0 0 0 7 0l4-4a4 4 0 0 0-6-6l-2 2 M14 11a5 5 0 0 0-7 0l-4 4a4 4 0 0 0 6 6l2-2",
  pin: "M16 3 21 8l-3 1-3 5v3l-2 2-3-3-6 6 6-6-3-3 2-2h3l5-3z",
  layers: "m12 3 10 6-10 6L2 9z M2 13l10 6 10-6 M2 17l10 6 10-6",
  info: "M12 10v7 M12 6v1 M22 12a10 10 0 1 1-20 0 10 10 0 0 1 20 0",
  move: "M12 3v18 M3 12h18 M9 6l3-3 3 3 M9 18l3 3 3-3 M6 9l-3 3 3 3 M18 9l3 3-3 3",
  stop: "M6.5 6.5h11v11h-11z",
  play: "M8 5.5v13l10.5-6.5z",
  chevronUp: "m6 15 6-6 6 6",
  chevronDown: "m6 9 6 6 6-6",
  undo: "M4 9h10a5 5 0 1 1 0 10H10 M8 5 4 9l4 4",
  redo: "M20 9H10a5 5 0 1 0 0 10h4 M16 5l4 4-4 4",
  download: "M12 3v12 M7 10l5 5 5-5 M4 19h16",
  target: "M12 2v4 M12 18v4 M2 12h4 M18 12h4 M12 16a4 4 0 1 0 0-8 4 4 0 0 0 0 8Z M12 20a8 8 0 1 0 0-16 8 8 0 0 0 0 16Z",
  piano: "M3 5h18v14H3z M7 5v8 M11 5v8 M15 5v8 M19 5v8 M5 13h14",
  mic: "M12 3a3 3 0 0 1 3 3v6a3 3 0 0 1-6 0V6a3 3 0 0 1 3-3Z M19 10v2a7 7 0 0 1-14 0v-2 M12 19v3 M8 22h8",
  person: "M12 11a4 4 0 1 0 0-8 4 4 0 0 0 0 8Z M5 21v-2a5 5 0 0 1 5-5h4a5 5 0 0 1 5 5v2",
  podium: "M6 8h12l-1 4H7z M9 12v8 M15 12v8 M6 20h12 M12 4v4 M10 5h4",
  truss: "M2 8h20 M2 16h20 M4 8l4 8 4-8 4 8 4-8",
  marquee: "M4 7V4h3 M17 4h3v3 M20 17v3h-3 M7 20H4v-3 M10 4h4 M10 20h4 M4 10v4 M20 10v4",
  magnet: "M6 3v7a6 6 0 0 0 12 0V3 M6 7h4 M14 7h4 M10 3v7a2 2 0 0 0 4 0V3",
  clearProg: "M3 6h18 M8 6V4h8v2 M6 6l1 14h10l1-14 M10 11v5 M14 11v5",
  alignH: "M3 12h18 M7 7h3v10H7z M14 9h3v6h-3z",
  alignV: "M12 3v18 M7 7h10v3H7z M9 14h6v3H9z",
  distributeH: "M4 4v16 M20 4v16 M10 7h4v10h-4z",
  distributeV: "M4 4h16 M4 20h16 M7 10h10v4H7z",
  lineUp: "M4 19L20 5 M6 17a1.5 1.5 0 1 0 0 .01 M12 12a1.5 1.5 0 1 0 0 .01 M18 7a1.5 1.5 0 1 0 0 .01",
  orbit: "M12 2a10 10 0 1 0 10 10 M2 12h20 M12 2a15.3 15.3 0 0 1 4 10 15.3 15.3 0 0 1-4 10 15.3 15.3 0 0 1-4-10 15.3 15.3 0 0 1 4-10z",
  unlink: "M18.84 12.25 20.56 10.53a4 4 0 0 0-5.66-5.66l-1.72 1.72 M5.16 11.75 3.44 13.47a4 4 0 0 0 5.66 5.66l1.72-1.72 M8 2v3 M2 8h3 M16 19v3 M19 16h3",
  zap: "M13 2 4 14h7l-1 8 10-12h-7l0-8z",
  repeat: "M17 2l4 4-4 4 M3 11v-1a4 4 0 0 1 4-4h14 M7 22l-4-4 4-4 M21 13v1a4 4 0 0 1-4 4H3",
  tempo: "M12 3 5 20h14L12 3z M12 15l5-7",
};
const FILLED_ICONS = new Set(["stop", "play", "zap"]);
export function Icon({ name, size = 18, ...props }) {
  const filled = FILLED_ICONS.has(name);
  return (
    <svg
      width={size}
      height={size}
      viewBox="0 0 24 24"
      fill={filled ? "currentColor" : "none"}
      stroke="currentColor"
      strokeWidth={filled ? "1.2" : "1.65"}
      strokeLinecap="round"
      strokeLinejoin="round"
      aria-hidden="true"
      {...props}
    >
      <path d={paths[name] || paths.info} />
    </svg>
  );
}
export function FixtureGlyph({kind="head",size=32,color="currentColor",lit=true,dim=85}) {
  const compact = kind === "par" ? size * 0.82 : size;
  const barW = Math.round(size * 1.35);
  const barH = Math.max(8, Math.round(size * 0.32));
  return <DesignGlyph kind={kind} variant="B" context="catalog" lit={lit} dim={dim} width={kind === "bar" ? barW : compact} height={kind === "bar" ? barH : compact} style={{color,"--dl-solid":"#181b28","--dl-surface":"#121520","--optic":color}} />;
}
