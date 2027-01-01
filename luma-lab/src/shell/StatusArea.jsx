import React, { useEffect, useRef, useState } from "react";
import { Button } from "@astryxdesign/core/Button";
import { useLanguage } from "../Language.jsx";

export default function StatusArea({ alerts, notice }) {
  const { t } = useLanguage();
  const [expanded, setExpanded] = useState(false);
  const seen = useRef(new Set());
  const [announcement, setAnnouncement] = useState("");
  useEffect(() => {
    const critical = alerts.filter((item) => item.critical !== false);
    const next = new Set(critical.map((item) => item.key));
    const added = critical.filter((item) => !seen.current.has(item.key));
    if (added.length) setAnnouncement(added.map((item) => item.message).join(". "));
    else if (!critical.length) setAnnouncement("");
    seen.current = next;
  }, [alerts]);
  const current = alerts[0];
  const message = current?.message || notice;
  const renderAction = (item) => item.action && <Button size="sm" variant="secondary" label={item.action.label}
    isDisabled={item.action.disabled} title={item.action.title} onClick={item.action.run} />;
  return <div className="shell-status">
    <span className="shell-announcement" role="alert">{announcement}</span>
    <div className="shell-status-current">
      {message && <span className="shell-status-text" title={message}>{message}</span>}
      {current && renderAction(current)}
      {alerts.length > 1 && <button type="button" className="shell-status-expand" aria-expanded={expanded}
        onClick={() => setExpanded(!expanded)}>{t("shell.statusCount", { count: alerts.length })}</button>}
    </div>
    {(!current || current.critical === false) && <span className="shell-announcement" role="status">{message || ""}</span>}
    {expanded && alerts.length > 1 && <ul className="shell-status-list">{alerts.map((item) =>
      <li key={item.key}><span>{item.message}</span>{renderAction(item)}</li>)}</ul>}
  </div>;
}
