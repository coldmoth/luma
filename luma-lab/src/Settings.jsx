import { SegmentedControl, SegmentedControlItem } from "@astryxdesign/core/SegmentedControl";
import React, { useCallback, useContext, useEffect, useId, useRef, useState } from "react";
import { Badge } from "@astryxdesign/core/Badge";
import { Banner } from "@astryxdesign/core/Banner";
import { Button } from "@astryxdesign/core/Button";
import { Card } from "@astryxdesign/core/Card";
import { Dialog, DialogHeader } from "@astryxdesign/core/Dialog";
import { Collapsible } from "@astryxdesign/core/Collapsible";
import { NumberInput } from "@astryxdesign/core/NumberInput";
import { SelectableCard } from "@astryxdesign/core/SelectableCard";
import { Switch } from "@astryxdesign/core/Switch";
import { TextArea } from "@astryxdesign/core/TextArea";
import { TextInput } from "@astryxdesign/core/TextInput";
import { Action, ErrorDetails } from "./ui.jsx";
import { Icon } from "./Icons.jsx";
import { useLanguage } from "./Language.jsx";
import { bridge, isArtNetDriver } from "./client.mjs";
import ShowsSettings from "./ShowsSettings.jsx";
import InterfaceSettings from "./InterfaceSettings.jsx";
import ArtNetSettings, { DeskSniffCard } from "./ArtNetSettings.jsx";
import { RuntimeContext } from "./connection/useRuntimeMode.jsx";
import { connectionStatus } from "./connection/status.mjs";
import ModeSwitcherCard from "./ModeSwitcherCard.jsx";
import { ProgramUpdateCard } from "./ProgramUpdateCard.jsx";
import TabletAccess from "./settings/TabletAccess.jsx";
import SettingsShell from "./settings/SettingsShell.jsx";
import DiagnosticsPanel from "./settings/DiagnosticsPanel.jsx";
import { makeMa2Draft, changedMa2Sections, matchingMa2Preset, ma2Diff } from "./settings/ma2Draft.mjs";
import { errorMessage } from "./errors.mjs";
import {
  formatExecRange,
  formatFixtureRange,
  parseExecRange,
  parseFixtureRange,
} from "./allowlist.mjs";

const LOCAL_HOSTNAMES = new Set(["localhost", "127.0.0.1", "[::1]", "::1"]);

export { ProgramUpdateCard };

export function formatRawReply(row) {
  if (typeof row === "string") return row;
  if (!row || typeof row !== "object") return String(row ?? "");
  if ("cmd" in row || "reply" in row || "status" in row) {
    const timePart = row.t ? `[${row.t}]` : "[--:--:--]";
    const statusPart = row.status ? `[${row.status}]` : "";
    const cmdPart = row.cmd ? String(row.cmd) : "";
    const cleanReply =
      row.reply != null && String(row.reply).trim() !== ""
        ? ` → ${String(row.reply).replace(/\r?\n+/g, " ⏎ ").trim()}`
        : "";
    return `${[timePart, statusPart, cmdPart].filter(Boolean).join(" ")}${cleanReply}`;
  }
  const timePart = row.t ? `[${row.t}]` : "";
  const dirPart = row.dir ? `[${row.dir}]` : "";
  const textPart = row.text || row.line || JSON.stringify(row);
  return [timePart, dirPart, textPart].filter(Boolean).join(" ");
}

const FRAME_TOKENS = [
  "--color-background-body",
  "--color-background-surface",
  "--color-background-muted",
  "--color-border",
  "--color-border-emphasized",
  "--color-text-primary",
  "--color-text-secondary",
  "--color-accent",
  "--radius-container",
  "--radius-element",
];
const FRAME_CSS = `
  body {
    background: var(--color-background-body) !important;
    color: var(--color-text-primary) !important;
    font-family: Inter, system-ui, sans-serif !important;
  }
  .sx { max-width: 1100px !important; padding: 20px !important; }
  h1 { font-size: 22px !important; }
  fieldset, .importbox {
    border: 1px solid var(--color-border) !important;
    border-radius: var(--radius-container) !important;
    background: var(--color-background-surface) !important;
    padding: 18px !important;
  }
  input, select, textarea, .btn, button {
    min-height: 32px;
    border-radius: var(--radius-element) !important;
    border-color: var(--color-border-emphasized) !important;
    background: var(--color-background-muted) !important;
    color: var(--color-text-primary) !important;
    font-variant-numeric: tabular-nums;
  }
  .muted, .t, .lbl, legend { color: var(--color-text-secondary) !important; }
  a { color: var(--color-accent) !important; }
  .toplinks { display: none !important; }
  table { background: var(--color-background-surface) !important; }
  details, th, td { border-color: var(--color-border) !important; }
  @media (pointer: coarse) {
    input, select, textarea, .btn, button { min-height: 40px; }
  }
`;

const LEGACY_BASE = __LUMA_HALL_VERSION__ ? "" : "/legacy";

export function LegacyFrame({
  page = "settings.html",
  title,
  className = "",
}) {
  const { t } = useLanguage();
  return (
    <iframe
      className={`legacy-frame ${className}`}
      src={`${LEGACY_BASE}/${page}`}
      title={title ?? t("settings.legacy")}
      onLoad={(e) => {
        try {
          const doc = e.currentTarget.contentDocument;
          if (!doc.getElementById("luma-frame-style")) {
            const theme = getComputedStyle(e.currentTarget);
            const s = doc.createElement("style");
            s.id = "luma-frame-style";
            const tokens = FRAME_TOKENS.map((name) => `${name}: ${theme.getPropertyValue(name)};`).join("\n");
            s.textContent = `:root { color-scheme: dark; ${tokens} }\n${FRAME_CSS}`;
            doc.head.appendChild(s);
          }
        } catch {}
      }}
    />
  );
}

export const SAFETY_FLAGS = [
  "protect_desk",
  "allow_master",
  "allow_page_change",
  "allow_fixture_read",
  "allow_highlight",
  "allow_group_store",
  "allow_layout_import",
  "allow_show_load",
  "allow_show_save",
  "allow_patch",
  "allow_rdm",
];

export const SAFETY_PRESETS = [
  {
    id: "test",
    badgeVariant: "success",
    flags: Object.fromEntries(SAFETY_FLAGS.map((k) => [k, false])),
  },
  {
    id: "store",
    badgeVariant: "info",
    flags: {
      ...Object.fromEntries(SAFETY_FLAGS.map((k) => [k, false])),
      allow_fixture_read: true,
      allow_highlight: true,
      allow_group_store: true,
    },
  },
  {
    id: "full",
    badgeVariant: "warning",
    flags: {
      protect_desk: false,
      allow_master: true,
      allow_page_change: true,
      allow_fixture_read: true,
      allow_highlight: true,
      allow_group_store: true,
      allow_layout_import: true,
      allow_show_load: true,
      allow_show_save: true,
      allow_patch: true,
      allow_rdm: true,
    },
  },
];

function ClassicFallbackTools({ withEmbedded = false }) {
  const { t } = useLanguage();
  const [embedOpen, setEmbedOpen] = useState(false);
  const links = [
    { href: `${LEGACY_BASE}/index.html`, label: t("settings.proClassicPanel"), desc: t("settings.proClassicPanelDesc") },
    { href: `${LEGACY_BASE}/settings.html`, label: t("settings.proClassicSettings"), desc: t("settings.proClassicSettingsDesc") },
    { href: `${LEGACY_BASE}/diag.html`, label: t("settings.proClassicDiag"), desc: t("settings.proClassicDiagDesc") },
    { href: `${LEGACY_BASE}/log.html`, label: t("settings.proClassicLog"), desc: t("settings.proClassicLogDesc") },
  ];
  return (
      <Card variant="muted" padding={3} className="classic-tools-card">
        <Collapsible trigger={t("settings.backupClassicTools")} defaultIsOpen={false}>
          <div className="classic-tools-body">
            <p className="muted">{t("settings.proToolsHint")}</p>
            <div className="pro-tools-grid">
              {links.map((item) => (
                <a
                  key={item.href}
                  className="pro-tool-card"
                  href={item.href}
                  target="_blank"
                  rel="noopener noreferrer"
                >
                  <div>
                    <b>{item.label}</b>
                    <small>{item.desc}</small>
                  </div>
                  <Icon name="arrow" size={14} />
                </a>
              ))}
            </div>
            {withEmbedded && (
              <Collapsible
                trigger={t("settings.openEmbeddedClassic")}
                isOpen={embedOpen}
                onOpenChange={setEmbedOpen}
                className="classic-embed-collapsible"
              >
                {embedOpen && (
                  <div className="classic-embed-wrap">
                    <p className="muted">{t("settings.legacy")}</p>
                    <LegacyFrame page="index.html" title={t("settings.legacy")} />
                  </div>
                )}
              </Collapsible>
            )}
          </div>
        </Collapsible>
      </Card>
  );
}

function TabletAccessCard({ settingsData, isMock }) {
  const { t } = useLanguage();
  const [selected, setSelected] = useState(0);
  const [copied, setCopied] = useState(false);
  const rawNetwork = settingsData?.network;
  const network = rawNetwork && (!isMock || (Array.isArray(rawNetwork.lan_urls) && rawNetwork.lan_urls.length > 0))
    ? rawNetwork
    : (isMock ? { port: Number(window.location.port) || 5178, bind_host: "0.0.0.0", loopback_only: false, lan_urls: [window.location.origin + "/"] } : {});
  const urls = Array.isArray(network.lan_urls) ? network.lan_urls : [];
  const url = urls[selected] || urls[0];
  let qr = null;
  try { if (url) qr = qrSvgPath(url); } catch { /* URL too long for QR */ }
  return <Card variant="default" padding={4} className="prep-card"><h3>{t("settings.qrTitle")}</h3>
    {(network.loopback_only || !url) && <Banner status="warning" title={t("settings.qrUnavailable")} />}
    {url && <div className="qr-access-grid">{qr && <svg className="qr-plate" viewBox={`${-4} ${-4} ${qr.size + 8} ${qr.size + 8}`} shapeRendering="crispEdges" aria-label={t("settings.qrTitle")}><rect x="-4" y="-4" width={qr.size + 8} height={qr.size + 8} fill="white"/><path d={qr.d} fill="black"/></svg>}
      <div><div className="qr-url-row"><code>{url}</code><Button size="sm" variant="secondary" label={copied ? t("settings.qrCopied") : t("settings.qrCopy")} onClick={async () => { try { await navigator.clipboard.writeText(url); setCopied(true); } catch { setCopied(false); } }} /></div>
      {urls.length > 1 && <div className="qr-url-pills">{urls.map((item, index) => <button type="button" key={item} aria-pressed={index === selected} onClick={() => { setSelected(index); setCopied(false); }}>{item}</button>)}</div>}</div></div>}
    <TabletHelp />
  </Card>;
}

function ConnectionSafetySection({ state, settingsData, settingsError, isLocal, onSaved, onOpenWizard, section, setSection, onDirtyChange }) {
  const { t } = useLanguage();
  const hostId = useId();
  const portId = useId();
  const userId = useId();
  const passId = useId();

  const [draft, setDraft] = useState(null);
  const [openRestrictions, setOpenRestrictions] = useState(0);
  const invalidRange = useRef(null);
  useEffect(() => {
    if (section !== "permissions" || !invalidRange.current) return;
    const field = invalidRange.current;
    const frame = requestAnimationFrame(() => { document.querySelector(`[data-range-field="${field}"] input`)?.focus(); invalidRange.current = null; });
    return () => cancelAnimationFrame(frame);
  }, [openRestrictions, section]);
  const [password, setPassword] = useState("");
  const [passwordTouched, setPasswordTouched] = useState(false);
  const [clearPassword, setClearPassword] = useState(false);
  const [saving, setSaving] = useState(false);
  const [saveNotice, setSaveNotice] = useState("");
  const [saveError, setSaveError] = useState("");
  const [restartNeeded, setRestartNeeded] = useState(false);
  const runtime = useContext(RuntimeContext);
  const restarting = !!runtime.busy;
  const summary = runtime.summary || connectionStatus(state);
  const [restartError, setRestartError] = useState("");
  const [linkTesting, setLinkTesting] = useState(false);
  const [linkTestResult, setLinkTestResult] = useState(null);
  const [linkTestError, setLinkTestError] = useState("");
  const [linkBusy, setLinkBusy] = useState(false);

  const baseline = useRef(null);
  const baselineSettings = useRef(null);
  useEffect(() => {
    if (!settingsData?.settings) return;
    if (baseline.current && changedMa2Sections(draft, baseline.current, passwordTouched, clearPassword).length) return;
    const next = makeMa2Draft(settingsData);
    baseline.current = next;
    baselineSettings.current = structuredClone(settingsData.settings);
    setDraft(next);
    setPassword(""); setPasswordTouched(false); setClearPassword(false);
  }, [settingsData]);
  const changedSections = changedMa2Sections(draft, baseline.current, passwordTouched, clearPassword);
  const changes = ma2Diff(draft, baseline.current, passwordTouched, clearPassword);
  useEffect(() => { onDirtyChange(changedSections.length > 0); }, [changedSections.length, onDirtyChange]);

  const loginInfo = state.status?.login || null;
  const deskShow = state.status?.readiness?.show?.name || null;
  const showState = state.status?.readiness?.show?.state || "pending";
  const planShow = state.config?.show || "—";
  const fixtures = state.config?.fixtures || [];
  const scenes = state.config?.scenes || [];
  const connectBlock = bridge.blockReason("link_connect");
  const dropBlock = bridge.blockReason("link_drop");
  const identifyBlock = bridge.blockReason("show_identify");

  const fixturesCheck = draft ? parseFixtureRange(draft.allowed_fixtures_text) : { ok: true, values: [] };
  const scenesCheck = draft ? parseExecRange(draft.allowed_scenes_text) : { ok: true, values: [] };
  const storeCheck = draft ? parseExecRange(draft.store_execs_text) : { ok: true, values: [] };
  const showAllowlists = draft && (draft.mode === "test" || draft.mode === "store" || (openRestrictions > 0 && (!fixturesCheck.ok || !scenesCheck.ok || !storeCheck.ok)));
  const allowlistsHaveEmpty =
    Boolean(showAllowlists) &&
    ((fixturesCheck.ok && fixturesCheck.values.length === 0) ||
      (scenesCheck.ok && scenesCheck.values.length === 0) ||
      (draft.mode === "store" && storeCheck.ok && storeCheck.values.length === 0));

  async function runWsAction(payload) {
    setLinkBusy(true);
    try {
      await bridge.action(payload);
    } catch (e) {
      bridge.report(e);
    } finally {
      setLinkBusy(false);
    }
  }

  async function runLinkTest() {
    if (!isLocal) return;
    setLinkTesting(true);
    setLinkTestError("");
    try {
      const res = await fetch("/api/diag/link_test", { method: "POST" });
      if (res.status === 403) {
        throw new Error(t("settings.loopbackOnlyAction"));
      }
      const data = await res.json().catch(() => ({}));
      if (!res.ok || !data.ok) {
        throw new Error(data.err || `HTTP ${res.status}`);
      }
      setLinkTestResult(data);
    } catch (e) {
      setLinkTestError(e.message || String(e));
    } finally {
      setLinkTesting(false);
    }
  }

  async function restartBridge() {
    if (!isLocal || restarting) return;
    setRestartError("");
    setSaveNotice(t("settings.restartingBridge"));
    if (await runtime.restart()) {
      setRestartNeeded(false);
      setSaveNotice(t("settings.bridgeRestarted"));
      onSaved?.();
    } else {
      setSaveNotice("");
      setRestartError(t("connection.uncertain"));
    }
  }

  async function saveSettings(event) {
    event.preventDefault();
    if (!draft || !settingsData?.settings || saving || restarting) return;
    setSaving(true);
    setSaveNotice("");
    setSaveError("");
    setRestartError("");
    try {
      if (!draft.host.trim() || !draft.user.trim() || !Number.isInteger(Number(draft.port)) || Number(draft.port) < 1 || Number(draft.port) > 65535) {
        setSection("system");
        setTimeout(() => document.getElementById(!draft.host.trim() ? hostId : !draft.user.trim() ? userId : portId)?.focus(), 0);
        throw new Error(t("settings.invalidConnectionFields"));
      }
      const latestResponse = await fetch("/api/settings", { cache: "no-store" });
      if (!latestResponse.ok) throw new Error(`HTTP ${latestResponse.status}`);
      const latest = await latestResponse.json();
      if (JSON.stringify(latest.settings) !== JSON.stringify(baselineSettings.current)) throw new Error(t("settings.settingsChangedElsewhere"));
      const parsedFixtures = parseFixtureRange(draft.allowed_fixtures_text);
      if (!parsedFixtures.ok) {
        invalidRange.current = "fixtures"; setSection("permissions"); setOpenRestrictions(n => n + 1);
        throw new Error(t("settings.allowlistInvalidFixtures", { token: parsedFixtures.invalid }));
      }
      const parsedScenes = parseExecRange(draft.allowed_scenes_text);
      if (!parsedScenes.ok) {
        invalidRange.current = "scenes"; setSection("permissions"); setOpenRestrictions(n => n + 1);
        throw new Error(t("settings.allowlistInvalidScenes", { token: parsedScenes.invalid }));
      }
      const parsedStore = parseExecRange(draft.store_execs_text);
      if (!parsedStore.ok) {
        invalidRange.current = "store"; setSection("permissions"); setOpenRestrictions(n => n + 1);
        throw new Error(t("settings.allowlistInvalidStore", { token: parsedStore.invalid }));
      }

      const next = structuredClone(latest.settings);
      next.ma2 = {
        ...(next.ma2 || {}),
        host: draft.host.trim(),
        port: Number(draft.port),
        user: draft.user,
        auto_launch: Boolean(draft.auto_launch),
      };
      next.safety = {
        ...(next.safety || {}),
        mode: draft.mode,
        ...draft.flags,
        allowed_fixtures: parsedFixtures.values,
        allowed_scenes: parsedScenes.values,
        store_execs: parsedStore.values,
      };
      const body = { settings: next, clear_password: clearPassword };
      if (passwordTouched && password) body.password = password;
      const res = await fetch("/api/settings", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify(body),
      });
      const data = await res.json().catch(() => ({}));
      if (!res.ok || !data.ok) {
        throw new Error(data.err || `HTTP ${res.status}`);
      }
      setSaveNotice(t("settings.savedRestartNeeded"));
      setRestartNeeded(true);
      setPassword("");
      setPasswordTouched(false);
      setClearPassword(false);
      baseline.current = null;
      onSaved?.();
    } catch (e) {
      setSaveError(e.message || String(e));
    } finally {
      setSaving(false);
    }
  }

  const ma2BadgeClass = summary.tone === "success" ? "ok" : summary.tone === "error" ? "bad" : "warn";
  const showBadgeClass = showState === "matched" ? "ok" : showState === "pending" ? "warn" : "bad";

  return (
    <>
      <div hidden={section !== "system"}><div className="section-heading">
        <div>
          <h2>{t("settings.system")}</h2>
          <p>{t("settings.nativeSystemHint")}</p>
        </div>
      </div>
      <ModeSwitcherCard onOpen={onOpenWizard} />
      <section className="settings-section">
        <div className="settings-section-title">
          <Icon name="link" />
          <div>
            <h3>{t("settings.linkStatusTitle")}</h3>
            <p>{t("settings.linkStatusHint")}</p>
          </div>
        </div>
        <div className="native-status-grid">
          <div className="native-status-card">
            <small>{t("settings.statusTcpLogin")}</small>
            <strong className={`badge-${ma2BadgeClass}`}>
              {t(`connection.${summary.link}`)}
            </strong>
            <span>{settingsData?.settings?.ma2 ? `${settingsData.settings.ma2.host ?? "—"}:${settingsData.settings.ma2.port ?? "—"}` : "—"}</span>
          </div>
          <div className="native-status-card">
            <small>{t("settings.statusUser")}</small>
            <strong>{loginInfo?.USER || settingsData?.settings?.ma2?.user || "—"}</strong>
            <span>{loginInfo?.VERSION ? `MA2 ${loginInfo.VERSION}` : t("settings.statusNoVersion")}</span>
          </div>
          <div className="native-status-card">
            <small>{t("settings.statusShow")}</small>
            <strong className={`badge-${showBadgeClass}`}>{deskShow || t("settings.statusShowPending")}</strong>
            <span>{t("settings.statusLocalPlan", { plan: planShow })}</span>
          </div>
        </div>
        <div className="native-actions-row">
          <Action
            type="button"
            variant="primary"
            disabled={linkBusy || !!connectBlock}
            title={errorMessage(connectBlock, t)}
            onClick={() => runWsAction({ a: "link_connect" })}
          >
            <Icon name="reset" size={14} />
            {t("settings.reconnectMa2")}
          </Action>
          <Action
            type="button"
            disabled={linkBusy || !!dropBlock}
            title={errorMessage(dropBlock, t)}
            onClick={() => runWsAction({ a: "link_drop" })}
          >
            {t("settings.disconnectMa2")}
          </Action>
          <Action
            type="button"
            disabled={linkBusy || !!identifyBlock}
            title={errorMessage(identifyBlock, t)}
            onClick={() => runWsAction({ a: "show_identify" })}
          >
            {t("common.checkAgain")}
          </Action>
          <Action
            type="button"
            disabled={linkTesting || !isLocal}
            title={!isLocal ? t("settings.loopbackOnlyAction") : undefined}
            onClick={runLinkTest}
          >
            <Icon name="search" size={14} />
            {linkTesting ? t("settings.linkTesting") : t("settings.testLink")}
          </Action>
        </div>
        {linkTestError && <div className="record-scene-err" role="alert">{linkTestError}</div>}
        {linkTestResult && (
          <div className="link-test-result" role="status">
            <div>
              <b>{t("settings.linkTestResultTitle", { target: linkTestResult.target || "—" })}</b>
              <small>{linkTestResult.t} · {linkTestResult.state}</small>
            </div>
            <p>
              {typeof linkTestResult.bare_connect === "string"
                ? linkTestResult.bare_connect
                : linkTestResult.bare_connect
                  ? `${linkTestResult.bare_connect.end} (${linkTestResult.bare_connect.bytes ?? 0} B · ${linkTestResult.bare_connect.ms ?? 0} ms)`
                  : "OK"}
            </p>
          </div>
        )}
      </section>

      </div>
      {settingsError ? (
        <section className="settings-section">
          <Banner
            status={isLocal ? "warning" : "info"}
            title={settingsError}
          />
        </section>
      ) : draft && (
        <form noValidate onSubmit={saveSettings}>
          <section className="settings-section" hidden={section !== "system"}>
            <div className="settings-section-title">
              <Icon name="settings" />
              <div>
                <h3>{t("settings.ma2ConnectionTitle")}</h3>
                <p>{t("settings.ma2ConnectionHint")}</p>
              </div>
            </div>
            <div className="native-form-grid">
              <label htmlFor={hostId}>
                <span>{t("settings.ma2Host")}</span>
                <input
                  id={hostId}
                  type="text"
                  required
                  disabled={saving || restarting}
                  value={draft.host}
                  onChange={(e) => setDraft((d) => ({ ...d, host: e.target.value }))}
                />
              </label>
              <label htmlFor={portId}>
                <span>{t("settings.ma2Port")}</span>
                <input
                  id={portId}
                  type="number"
                  min={1}
                  max={65535}
                  step={1}
                  required
                  disabled={saving || restarting}
                  value={draft.port}
                  onChange={(e) => setDraft((d) => ({ ...d, port: e.target.value }))}
                />
              </label>
              <label htmlFor={userId}>
                <span>{t("settings.ma2User")}</span>
                <input
                  id={userId}
                  type="text"
                  required
                  disabled={saving || restarting}
                  value={draft.user}
                  onChange={(e) => setDraft((d) => ({ ...d, user: e.target.value }))}
                />
              </label>
              <label htmlFor={passId}>
                <span>
                  {t("settings.ma2Password")}{" "}
                  <small className="muted">
                    ({settingsData?.password_set ? t("settings.passwordSet") : t("settings.passwordNotSet")})
                  </small>
                </span>
                <input
                  id={passId}
                  type="password"
                  autoComplete="new-password"
                  disabled={saving || restarting || clearPassword}
                  placeholder={t("settings.ma2PasswordPlaceholder")}
                  value={password}
                  onChange={(e) => {
                    setPassword(e.target.value);
                    setPasswordTouched(true);
                  }}
                />
              </label>
            </div>
            <label className="native-checkbox-row">
              <input
                type="checkbox"
                disabled={saving || restarting}
                checked={clearPassword}
                onChange={(e) => setClearPassword(e.target.checked)}
              />
              <span>{t("settings.clearPassword")}</span>
            </label>
            <div className="settings-row settings-autolaunch-row">
              <div>
                <b>{t("settings.ma2AutoLaunch")}</b>
                <small>{t("settings.ma2AutoLaunchDesc")}</small>
              </div>
              <Switch
                value={Boolean(draft.auto_launch)}
                label={t("settings.ma2AutoLaunch")}
                isLabelHidden
                isDisabled={saving || restarting}
                onChange={(value) => setDraft((d) => ({ ...d, auto_launch: value }))}
              />
            </div>
          </section>

          <section className="settings-section hall-view-settings" hidden={section !== "permissions"}>
            <div className="settings-section-title">
              <Icon name="power" />
              <div>
                <h3>{t("settings.safetyTitle")}</h3>
                <p>{t("settings.safetyHint")}</p>
              </div>
            </div>
            {!matchingMa2Preset(draft, SAFETY_PRESETS) && <p>{t("settings.manualProfile")}</p>}
            <div className="safety-mode-cards" role="radiogroup" aria-label={t("settings.safetyMode")}>
              {SAFETY_PRESETS.map((preset) => {
                const selected = matchingMa2Preset(draft, SAFETY_PRESETS) === preset.id;
                return (
                  <SelectableCard
                    key={preset.id}
                    label={t(`settings.preset.${preset.id}.title`)}
                    isSelected={selected}
                    isDisabled={saving || restarting}
                    padding={3}
                    className="safety-mode-card"
                    onChange={(isSelected) => {
                      if (isSelected) {
                        setDraft((d) => ({
                          ...d,
                          mode: preset.id,
                          flags: { ...preset.flags },
                        }));
                      }
                    }}
                  >
                    <div className="safety-card-head">
                      <strong>{t(`settings.preset.${preset.id}.title`)}</strong>
                      <Badge
                        variant={preset.badgeVariant}
                        label={t(`settings.preset.${preset.id}.badge`)}
                      />
                    </div>
                    <p className="safety-card-desc">{t(`settings.preset.${preset.id}.desc`)}</p>
                  </SelectableCard>
                );
              })}
            </div>
            <Collapsible key={openRestrictions} trigger={t("settings.advancedRestrictions")} defaultIsOpen={openRestrictions > 0}><div className="safety-allowlists-inner">
            {showAllowlists && (
              <div className="access-scope-block">
                <div className="access-scope-head">
                  <strong>{t("settings.accessScopeTitle")}</strong>
                  <small>{t("settings.accessScopeHint")}</small>
                </div>
                <div className="access-scope-grid">
                  <div className="allowlist-field-group" data-range-field="fixtures">
                    <TextInput
                      label={t("settings.allowedFixtures")}
                      description={t("settings.allowedFixturesDesc")}
                      value={draft.allowed_fixtures_text}
                      onChange={(value) => setDraft((d) => ({ ...d, allowed_fixtures_text: value }))}
                      placeholder="1-20, 25"
                      isDisabled={saving || restarting}
                      status={
                        !fixturesCheck.ok
                          ? { type: "error", message: t("settings.allowlistInvalidFixtures", { token: fixturesCheck.invalid }) }
                          : undefined
                      }
                      size="md"
                      width="100%"
                    />
                    <Button
                      type="button"
                      label={t("settings.fillAllFromPlan")}
                      variant="secondary"
                      size="sm"
                      isDisabled={saving || restarting || fixtures.length === 0}
                      onClick={() =>
                        setDraft((d) => ({
                          ...d,
                          allowed_fixtures_text: formatFixtureRange(fixtures.map((f) => f.id)),
                        }))
                      }
                    />
                  </div>
                  <div className="allowlist-field-group" data-range-field="scenes">
                    <TextInput
                      label={t("settings.allowedScenes")}
                      description={t("settings.allowedScenesDesc")}
                      value={draft.allowed_scenes_text}
                      onChange={(value) => setDraft((d) => ({ ...d, allowed_scenes_text: value }))}
                      placeholder="1.101-1.110, 2.1"
                      isDisabled={saving || restarting}
                      status={
                        !scenesCheck.ok
                          ? { type: "error", message: t("settings.allowlistInvalidScenes", { token: scenesCheck.invalid }) }
                          : undefined
                      }
                      size="md"
                      width="100%"
                    />
                    <Button
                      type="button"
                      label={t("settings.fillAllFromPlan")}
                      variant="secondary"
                      size="sm"
                      isDisabled={saving || restarting || scenes.length === 0}
                      onClick={() =>
                        setDraft((d) => ({
                          ...d,
                          allowed_scenes_text: formatExecRange(scenes.map((s) => s.exec)),
                        }))
                      }
                    />
                  </div>
                  {(draft.mode === "store" || (openRestrictions > 0 && !storeCheck.ok)) && (
                    <div className="allowlist-field-group" data-range-field="store">
                      <TextInput
                        label={t("settings.storeExecs")}
                        description={t("settings.storeExecsDesc")}
                        value={draft.store_execs_text}
                        onChange={(value) => setDraft((d) => ({ ...d, store_execs_text: value }))}
                        placeholder="1.101-1.120"
                        isDisabled={saving || restarting}
                        status={
                          !storeCheck.ok
                            ? { type: "error", message: t("settings.allowlistInvalidStore", { token: storeCheck.invalid }) }
                            : undefined
                        }
                        size="md"
                        width="100%"
                      />
                    </div>
                  )}
                </div>
                {allowlistsHaveEmpty && (
                  <Banner
                    status="warning"
                    title={t("settings.allowlistEmptyTitle")}
                    description={t("settings.allowlistEmptyDesc")}
                  />
                )}
              </div>
            )}
            {draft.mode === "full" && (
              <div className="safety-full-banner">
                <Banner
                  status="warning"
                  title={t("settings.fullModeBannerTitle")}
                  description={t("settings.fullModeWarning")}
                />
              </div>
            )}

              <div className="safety-flags-grid">
                {SAFETY_FLAGS.map((flag) => (
                  <div className="settings-row" key={flag}>
                    <div>
                      <b>{t(`settings.flag.${flag}`)}</b>
                      <small>{t(`settings.flagDesc.${flag}`)}</small>
                    </div>
                    <Switch
                      value={Boolean(draft.flags[flag])}
                      label={t(`settings.flag.${flag}`)}
                      isLabelHidden
                      isDisabled={saving || restarting}
                      onChange={(value) =>
                        setDraft((d) => ({ ...d, flags: { ...d.flags, [flag]: value } }))
                      }
                    />
                  </div>
                ))}
              </div>
            </div></Collapsible>
          </section>

          {saveError && <Banner status="error" title={saveError} className="prep-banner" />}
          {restartError && <Banner status="error" title={restartError} className="prep-banner" />}
          {saveNotice && (
            <Banner
              status={restartNeeded ? "warning" : "success"}
              title={saveNotice}
              className="prep-banner"
              endContent={
                restartNeeded ? (
                  <Button
                    type="button"
                    label={t("settings.restartBridge")}
                    variant="primary"
                    size="sm"
                    isLoading={restarting}
                    isDisabled={restarting || !isLocal}
                    tooltip={!isLocal ? t("settings.loopbackOnlyAction") : undefined}
                    onClick={restartBridge}
                  />
                ) : undefined
              }
            />
          )}

          {changedSections.length > 0 && <div role="status"><p>{t("settings.changedSections")}: {changedSections.map(id => t(id === "system" ? "settings.system" : "settings.permissionsSection")).join(", ")}</p><ul>{changes.map(({key, before, after}) => <li key={key}>{SAFETY_FLAGS.includes(key) ? t(`settings.flag.${key}`) : ({mode: t("settings.safetyMode"), allowed_fixtures_text: t("settings.allowedFixtures"), allowed_scenes_text: t("settings.allowedScenes"), store_execs_text: t("settings.storeExecs")}[key] || key)}{key !== "password" && `: ${String(before)} → ${String(after)}`}</li>)}</ul></div>}
          <div className="native-save-bar">
            <Action type="submit" variant="primary" disabled={saving || restarting}>
              <Icon name="check" size={14} />
              {saving ? t("common.saving") : t("settings.saveBridgeSettings")}
            </Action>
            {settingsData?.path && <small className="muted">{settingsData.path}</small>}
          </div>
        </form>
      )}

    </>
  );
}

function DiagnosticsUploadCard({ isMock, isLocal }) {
  const { t } = useLanguage();
  const [localOnly403, setLocalOnly403] = useState(false);
  const [latest, setLatest] = useState(null);
  const [description, setDescription] = useState("");
  const [busy, setBusy] = useState(false);
  const [loading, setLoading] = useState(false);
  const [statusError, setStatusError] = useState("");
  const [awaitingReceipt, setAwaitingReceipt] = useState(() => {
    try {
      return (localStorage.getItem("ma2.diag-report-id") || "").startsWith("pending:");
    } catch {
      return false;
    }
  });
  const reportIdRef = useRef(null);
  const generationRef = useRef(0);
  const mountedRef = useRef(true);

  if (reportIdRef.current === null) {
    try {
      const saved = localStorage.getItem("ma2.diag-report-id") || "";
      reportIdRef.current = saved.startsWith("pending:") ? saved.slice(8) : saved;
    } catch {
      reportIdRef.current = "";
    }
  }

  useEffect(() => {
    mountedRef.current = true;
    return () => {
      mountedRef.current = false;
    };
  }, []);

  const rejectedBeforeSave = (data) =>
    !data?.report_id && ["collection", "size", "invalid", "busy"].includes(data?.error);

  const applyData = useCallback((raw, receipt = false) => {
    let data = raw || {};
    let waitingRec = awaitingReceipt;
    if (receipt && rejectedBeforeSave(data)) {
      waitingRec = false;
      setAwaitingReceipt(false);
      try {
        if (reportIdRef.current) localStorage.setItem("ma2.diag-report-id", reportIdRef.current);
      } catch {}
    }
    if (waitingRec && !receipt && data.ok && data.report_id !== reportIdRef.current) {
      data = { ok: true, configured: data.configured, state: "unconfirmed", report_id: reportIdRef.current };
    }
    if (data.report_id && data.state !== "unconfirmed") {
      reportIdRef.current = data.report_id;
      setAwaitingReceipt(false);
      try {
        localStorage.setItem("ma2.diag-report-id", data.report_id);
      } catch {}
    }
    setLatest(data);
    setStatusError("");
  }, [awaitingReceipt]);

  const loadStatus = useCallback(async () => {
    if (!isLocal || isMock || busy) return;
    setLoading(true);
    const started = generationRef.current;
    try {
      const res = await fetch("/api/diag/upload", { cache: "no-store" });
      if (!mountedRef.current || started !== generationRef.current) return;
      if (res.status === 403) {
        setLocalOnly403(true);
        return;
      }
      const data = await res.json().catch(() => ({}));
      if (!res.ok || (!data.ok && !data.report_id)) {
        throw new Error(data.err || `HTTP ${res.status}`);
      }
      applyData(data, false);
    } catch (error) {
      if (!mountedRef.current || started !== generationRef.current) return;
      setStatusError(error?.message || t("settings.diagUploadLoadError"));
    } finally {
      if (mountedRef.current) setLoading(false);
    }
  }, [applyData, busy, isLocal, isMock, t]);

  useEffect(() => {
    if (isLocal && !isMock) loadStatus();
  }, [isLocal, isMock, loadStatus]);

  async function sendReport() {
    if (!isLocal || isMock || busy) return;
    if (latest?.automatic && latest.state !== "sent") {
      loadStatus();
      return;
    }
    generationRef.current += 1;
    setBusy(true);
    setStatusError("");
    try {
      let id = reportIdRef.current;
      if (!id || (latest?.state === "sent" && !awaitingReceipt)) {
        id = crypto.randomUUID();
      }
      reportIdRef.current = id;
      try {
        localStorage.setItem("ma2.diag-report-id", `pending:${id}`);
      } catch {
        throw new Error(t("settings.diagUploadStorageError"));
      }
      setAwaitingReceipt(true);
      setLatest((prev) => ({ ...(prev || {}), state: "unconfirmed", report_id: id, automatic: false }));
      const res = await fetch("/api/diag/queue", {
        method: "POST",
        headers: { "Content-Type": "application/json", "X-Diag-Upload": "1" },
        body: JSON.stringify({ report_id: id, description }),
      });
      if (!mountedRef.current) return;
      if (res.status === 403) {
        setLocalOnly403(true);
        return;
      }
      const data = await res.json().catch(() => ({}));
      if (!res.ok) throw new Error(data.err || `HTTP ${res.status}`);
      applyData(data, true);
    } catch (error) {
      if (!mountedRef.current) return;
      setStatusError(error?.message || t("settings.diagUploadSendError"));
    } finally {
      if (mountedRef.current) setBusy(false);
    }
  }

  const waiting = Boolean(latest?.report_id && latest.state !== "sent");
  const cannotSend =
    !latest ||
    (latest.automatic && latest.state !== "sent") ||
    (!latest.ok && !latest.report_id && !rejectedBeforeSave(latest));

  const badgeVariant =
    latest?.state === "sent"
      ? "success"
      : latest?.state === "rejected" || statusError
        ? "error"
        : waiting
          ? "warning"
          : "neutral";

  const statusText = (() => {
    if (statusError) return statusError;
    if (!latest) return loading ? t("settings.diagUploadLoading") : t("settings.diagUploadLoadError");
    if (!latest.ok && !latest.report_id) return latest.err || t("settings.diagUploadLoadError");
    if (latest.state === "unconfirmed") return t("settings.diagUploadUnconfirmed");
    if (latest.state === "sent") return t("settings.diagUploadSent", { number: latest.number });
    if (latest.state === "accepted") return t("settings.diagUploadAccepted");
    if (!latest.configured) return latest.err || t("settings.diagUploadNotConfigured");
    if (latest.state === "pending") return t("settings.diagUploadPending");
    if (latest.state === "rejected" || (waiting && latest.error && latest.error !== "network")) {
      return latest.err || t("settings.diagUploadRejected");
    }
    if (waiting && latest.automatic) return t("settings.diagUploadQueued");
    if (latest.state === "prepared") return t("settings.diagUploadPrepared");
    if (latest.err) return latest.err;
    return t("settings.diagUploadIdle");
  })();

  const sendLabel =
    waiting && latest?.automatic
      ? t("settings.diagUploadSavedBtn")
      : latest?.state === "pending"
        ? t("settings.diagUploadCheckBtn")
        : latest?.state === "sent"
          ? t("settings.diagUploadSendNewBtn")
          : t("settings.diagUploadSendBtn");

  return (
    <Card variant="default" padding={4} className="prep-card">
      <div className="prep-card-head">
        <div className="settings-section-title">
          <Icon name="info" />
          <div>
            <h3>{t("settings.diagUploadTitle")}</h3>
            <p>{t("settings.diagUploadHint")}</p>
          </div>
        </div>
        {!isMock && isLocal && !localOnly403 && latest?.state && (
          <Badge variant={badgeVariant} label={latest.state === "sent" ? `#${latest.number}` : latest.state} />
        )}
      </div>

      {!isLocal || localOnly403 ? (
        <div className="update-card-body">
          <Banner
            status="info"
            title={t("settings.diagUploadLocalOnlyTitle")}
            description={t("settings.diagUploadLocalOnlyDesc")}
          />
          <div className="diag-actions-row">
            <a className="diag-download-btn" href="/api/diag.zip" download>
              <Icon name="download" size={14} />
              <span>{t("settings.diagDownloadZip")}</span>
            </a>
          </div>
        </div>
      ) : isMock ? (
        <div className="update-card-body">
          <Banner
            status="info"
            title={t("settings.diagUploadMockTitle")}
            description={t("settings.diagUploadMockDesc")}
          />
          <div className="diag-actions-row">
            <a className="diag-download-btn" href="/api/diag.zip" download>
              <Icon name="download" size={14} />
              <span>{t("settings.diagDownloadZip")}</span>
            </a>
          </div>
        </div>
      ) : (
        <div className="update-card-body">
          <TextArea
            label={t("settings.diagUploadDescLabel")}
            placeholder={t("settings.diagUploadDescPlaceholder")}
            value={description}
            onChange={setDescription}
            rows={2}
            width="100%"
            htmlMaxLength={1000}
            isOptional
            isDisabled={busy || waiting}
          />
          <Banner
            status={
              statusError || latest?.state === "rejected"
                ? "error"
                : latest?.state === "sent"
                  ? "success"
                  : waiting
                    ? "warning"
                    : "info"
            }
            title={statusText}
          />
          <div className="diag-actions-row">
            <Button
              type="button"
              variant="primary"
              size="sm"
              label={sendLabel}
              isLoading={busy}
              isDisabled={busy || cannotSend}
              onClick={sendReport}
            />
            <a className="diag-download-btn" href="/api/diag.zip" download>
              <Icon name="download" size={14} />
              <span>{t("settings.diagDownloadZip")}</span>
            </a>
            {(waiting || statusError) && (
              <Button
                type="button"
                variant="secondary"
                size="sm"
                label={t("settings.diagUploadRefreshBtn")}
                isLoading={loading}
                isDisabled={busy || loading}
                onClick={loadStatus}
              />
            )}
          </div>
        </div>
      )}
    </Card>
  );
}


export default function Settings({
  state,
  tools,
  setTools,
  top,
  setTop,
  beams,
  setBeams,
  ids,
  setIds,
  uiPrefs,
  onUpdateUiPrefs,
  onResetUiPrefs,
  onShortcuts,
  onOpenWizard,
  onNavigate,
  section: controlledSection,
  onSectionChange,
}) {
  const { t, language, changeLanguage } = useLanguage();
  const isLocal = LOCAL_HOSTNAMES.has(window.location.hostname);
  const [internalSection, setInternalSection] = useState("system");
  const section = controlledSection ?? internalSection;
  const setSection = onSectionChange ?? setInternalSection;
  const [settingsData, setSettingsData] = useState(null);
  const [hasUnsavedChanges, setHasUnsavedChanges] = useState(false);
  const [settingsError, setSettingsError] = useState("");
  const [bridgeVersion, setBridgeVersion] = useState("");
  const { mock, live_luma: liveLuma, hall_trial: hallTrial } = state.status || {};
  const [lastMode, setLastMode] = useState(null);
  const mode = state.status ? (mock ? "mock" : (liveLuma || hallTrial) ? "hall" : "legacy") : lastMode;
  const lastArtNet = useRef(false);
  if (state.status) lastArtNet.current = isArtNetDriver(state.status);
  const artNetMode = lastArtNet.current;
  // Keep the restart and update status polling mounted while the socket reconnects.
  useEffect(() => {
    if (mode !== null) setLastMode(mode);
  }, [mode]);

  const loadSettings = useCallback(() => {
    const abort = new AbortController();
    fetch("/api/settings", { signal: abort.signal, cache: "no-store" })
      .then(async (r) => {
        if (r.status === 403) {
          setSettingsError(t("settings.loopbackOnly"));
          return null;
        }
        if (!r.ok) throw new Error(`HTTP ${r.status}`);
        return r.json();
      })
      .then((d) => {
        if (d) {
          setSettingsData(d);
          setSettingsError("");
        }
      })
      .catch((e) => {
        if (e.name !== "AbortError") setSettingsError(e.message || String(e));
      });
    fetch("/api/diag", { signal: abort.signal, cache: "no-store" })
      .then((r) => (r.ok ? r.json() : null))
      .then((d) => {
        if (d?.version) setBridgeVersion(d.version);
      })
      .catch(() => {});
    return () => abort.abort();
  }, [t]);

  useEffect(() => loadSettings(), [loadSettings]);

  const settings = settingsData?.settings || null;
  const languagePicker = (
    <SegmentedControl value={language} onChange={changeLanguage} size="sm" label={t("settings.language")}>
      <SegmentedControlItem value="en" label="EN" />
      <SegmentedControlItem value="ru" label="RU" />
    </SegmentedControl>
  );
  if (mode !== "mock" && mode !== "hall")
    return (
      <div className="settings-content">
        {languagePicker}
        <div className="inline-notice">{t("settings.waitBridge")}</div>
      </div>
    );
  return (
    <SettingsShell section={section} onSectionChange={setSection} hasUnsavedChanges={hasUnsavedChanges}>
        {section === "interface" && <p>{t("settings.localScope")}</p>}
        {section === "interface" ? (
          <InterfaceSettings
            languagePicker={languagePicker}
            top={top}
            setTop={setTop}
            beams={beams}
            setBeams={setBeams}
            ids={ids}
            setIds={setIds}
            tools={tools}
            setTools={setTools}
            uiPrefs={uiPrefs}
            onUpdateUiPrefs={onUpdateUiPrefs}
            onResetUiPrefs={onResetUiPrefs}
            onShortcuts={onShortcuts}
            mode={mode}
            bridgeVersion={bridgeVersion}
          />
        ) : section === "tablet" ? (
          <TabletAccess settingsData={settingsData} />
        ) : section === "updates" ? (
          <ProgramUpdateCard isMock={mode === "mock"} bridgeVersion={bridgeVersion} isLocal={isLocal} />
        ) : section === "diagnostics" ? (
          <DiagnosticsPanel state={state} isLocal={isLocal} DiagnosticsUploadCard={DiagnosticsUploadCard} ClassicFallbackTools={ClassicFallbackTools} />
        ) : section === "preparation" ? (
          <><Card padding={4} className="prep-card"><h3>{t("settings.showsCurrent")}</h3><p>{t("settings.showsDesk")}: {state.status?.readiness?.show?.name || "—"} · {t("settings.showsPlan")}: {state.config?.show || "—"} · {t("settings.showsFixtures")}: {(state.config?.fixtures || []).length}</p><div className="shows-actions-row"><Button size="sm" variant="secondary" label={t("settings.goFixtures")} onClick={() => onNavigate?.("fixtures")} /><Button size="sm" variant="secondary" label={t("settings.goLayout")} onClick={() => onNavigate?.("layout")} /></div></Card>{artNetMode ? <ArtNetSettings state={state} section="shows" /> : <ShowsSettings state={state} isMock={mode === "mock"} isLocal={isLocal} />}</>
        ) : section === "permissions" && (mode === "mock" || artNetMode) ? (
          <Banner status="info" title={mode === "mock" ? t("connection.demoHelp") : `${t(`connection.${connectionStatus(state).link}`)} · ${state.status?.artnet?.protocol || "—"}`} description={mode !== "mock" && connectionStatus(state).writeBlock ? t("connection.recordBlocked") : undefined} />
        ) : section === "system" && mode === "mock" ? (
          <><ModeSwitcherCard onOpen={onOpenWizard} /><Banner status="info" title={t("connection.demo")} description={t("connection.demoHelp")} /></>
        ) : null}
        {artNetMode && <div hidden={section !== "system"}><ArtNetSettings state={state} section="connection" isLocal={isLocal} bridgeVersion={bridgeVersion} /></div>}
        {mode !== "mock" && !artNetMode && <div hidden={section !== "system" && section !== "permissions"}><ConnectionSafetySection state={state} settingsData={settingsData} settingsError={settingsError} isLocal={isLocal} onSaved={loadSettings} onOpenWizard={onOpenWizard} section={section} setSection={setSection} onDirtyChange={setHasUnsavedChanges} /></div>}
        {section === "interface" && settings?.port != null && (
          <p className="settings-port-note">
            {t("settings.bridgeFooter", { port: String(settings.port), safety: settings.safety?.mode ?? "—" })}
          </p>
        )}
    </SettingsShell>
  );
}
