import React from "react";
import "./shell.css";

export default function GlobalBar({ context, navigation, controls }) {
  return <header className="global-bar shell-global-bar">
    <div className="shell-context-row">{context}{navigation}</div>
    <div className="shell-control-row">{controls}</div>
  </header>;
}
