import React from "react";
import { Button } from "@astryxdesign/core/Button";
import { StatusDot } from "@astryxdesign/core/StatusDot";
import { useLanguage } from "../Language.jsx";

export function modeName(summary, t) {
  return summary.protocol || (summary.mode ? t(`settings.runtimeMode.${summary.mode}`) : "LUMA");
}

export default function ConnectionButton({ summary, onOpen }) {
  const { t } = useLanguage();
  const mode = modeName(summary, t);
  const link = t(`connection.${summary.link}`);
  const title = [mode, link, summary.input && t(`connection.${summary.input}`)].filter(Boolean).join(" · ");
  return <Button className="connection-button" size="sm" variant="secondary" onClick={onOpen}
    label={title} aria-haspopup="dialog" title={title}
    icon={<StatusDot variant={summary.tone} label={link} />}>
    <span className="connection-label"><strong>{mode}</strong><span>{t(`connection.short.${summary.link}`)}</span></span>
  </Button>;
}
