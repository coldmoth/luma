import React from "react";
import "./stage-tools.css";

// Keep gesture handlers and coordinate transforms in Stage; this is only their stable container.
export default function StageTools({ children }) {
  return <div className="stage-floating-top stage-tool-strip">{children}</div>;
}
