import React, { useEffect, useRef, useState } from "react";
import { Button } from "@astryxdesign/core/Button";
import { Icon } from "../Icons.jsx";
import { useLanguage } from "../Language.jsx";
import { SETTINGS_SECTIONS, settingsSection } from "./sections.mjs";
import "./settings.css";

export default function SettingsShell({ section, onSectionChange, children, hasUnsavedChanges = false }) {
  const { t } = useLanguage();
  const [list, setList] = useState(false);
  const heading = useRef(null);
  const current = settingsSection(section);
  const select = id => { onSectionChange(id); setList(false); requestAnimationFrame(() => heading.current?.focus()); };
  useEffect(() => { if (section !== current) onSectionChange(current); }, [section, current, onSectionChange]);
  return <div className={`settings-layout settings-shell ${list ? "settings-shell-list" : ""}`}>
    <nav className="settings-nav" aria-label={t("settings.categories")}>
      {SETTINGS_SECTIONS.map(item => <button key={item.id} type="button" className={current === item.id ? "active" : ""} aria-current={current === item.id ? "page" : undefined} onClick={() => select(item.id)}><Icon name={item.icon} />{t(item.label)}</button>)}
    </nav>
    <div className="settings-content">
      <div className="settings-mobile-back"><Button size="sm" variant="secondary" label={t("settings.sectionBack")} onClick={() => setList(true)} /></div>
      <h2 className="settings-active-title" tabIndex={-1} ref={heading}>{t(SETTINGS_SECTIONS.find(item => item.id === current).label)} {hasUnsavedChanges && <small role="status"> · {t("settings.changedSections")}</small>}</h2>
      {children}
    </div>
  </div>;
}
