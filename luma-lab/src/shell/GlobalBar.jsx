import React, { useEffect, useRef } from "react";
import "./shell.css";

export default function GlobalBar({ context, navigation, entry, controls }) {
  const bar = useRef(null);
  useEffect(() => {
    const node = bar.current;
    const shell = node.parentElement;
    const update = () => shell.style.setProperty("--global-bar-height", `${node.offsetHeight}px`);
    const observer = new ResizeObserver(update);
    observer.observe(node);
    update();
    return () => { observer.disconnect(); shell.style.removeProperty("--global-bar-height"); };
  }, []);
  return <header ref={bar} className="global-bar shell-global-bar">
    <div className="shell-context-row">{context}{navigation}{entry}</div>
    <div className="shell-control-row">{controls}</div>
  </header>;
}
