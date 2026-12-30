import React from "react";

// Keep gesture handlers and coordinate transforms in Stage; this is only their stable container.
export default function StageTools({ children }) {
  return <div className="stage-floating-top">{children}</div>;
}
