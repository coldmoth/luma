import React, { useCallback, useEffect, useRef, useState } from "react";
import { Badge } from "@astryxdesign/core/Badge";
import { Banner } from "@astryxdesign/core/Banner";
import { Button } from "@astryxdesign/core/Button";
import { Card } from "@astryxdesign/core/Card";
import { Collapsible } from "@astryxdesign/core/Collapsible";
import { Dialog, DialogHeader } from "@astryxdesign/core/Dialog";
import { SegmentedControl, SegmentedControlItem } from "@astryxdesign/core/SegmentedControl";
import { Switch } from "@astryxdesign/core/Switch";
import { Icon } from "./Icons.jsx";
import { useLanguage } from "./Language.jsx";

const UPDATE_TERMINAL_PHASES = new Set(["idle", "completed", "rolled_back", "failed"]);
const UPDATE_KNOWN_PHASES = new Set([
  "idle",
  "manual",
  "downloading",
  "validated",
  "waiting",
  "installing",
  "starting",
  "verifying",
  "rolling_back",
  "completed",
  "rolled_back",
  "failed",
]);

function formatReleaseDate(value) {
  const date = new Date(value);
  return value && !Number.isNaN(date.getTime()) ? date.toISOString().slice(0, 10) : "";
}

export function ProgramUpdateCard({ isMock, bridgeVersion, isLocal }) {
  const { t } = useLanguage();

  const [localOnly403, setLocalOnly403] = useState(false);
  const [phase, setPhase] = useState("idle");
  const [currentVersion, setCurrentVersion] = useState(
    bridgeVersion || (typeof __LUMA_HALL_VERSION__ !== "undefined" ? __LUMA_HALL_VERSION__ : "") || "3.4.0",
  );
  const [phaseError, setPhaseError] = useState("");
  const [message, setMessage] = useState("");
  const [available, setAvailable] = useState(null);
  const [compatibleInstallation, setCompatibleInstallation] = useState(false);
  const [testUpdates, setTestUpdates] = useState(false);
  const [channelReady, setChannelReady] = useState(false);
  const [posting, setPosting] = useState(false);
  const [checking, setChecking] = useState(false);
  const [starting, setStarting] = useState(false);
  const [channelSaving, setChannelSaving] = useState(false);
  const [releases, setReleases] = useState([]);
  const [releasesLoaded, setReleasesLoaded] = useState(false);
  const [releasesLoading, setReleasesLoading] = useState(false);
  const [releasesError, setReleasesError] = useState("");
  const [releaseFilter, setReleaseFilter] = useState("all");
  const [confirmRelease, setConfirmRelease] = useState(null);

  const mountedRef = useRef(true);
  const pollTimerRef = useRef(null);
  const pollInFlightRef = useRef(false);
  const busyRef = useRef(false);

  useEffect(() => {
    if (bridgeVersion && !currentVersion) setCurrentVersion(bridgeVersion);
  }, [bridgeVersion, currentVersion]);

  const clearPoll = useCallback(() => {
    if (pollTimerRef.current) {
      clearTimeout(pollTimerRef.current);
      pollTimerRef.current = null;
    }
  }, []);

  const updateRequest = useCallback(async (url, post = false, body = undefined) => {
    const res = await fetch(
      url,
      post
        ? {
            method: "POST",
            headers: { "X-Update": "1", "Content-Type": "application/json" },
            body: body === undefined ? undefined : JSON.stringify(body),
          }
        : { cache: "no-store" },
    );
    if (res.status === 403) {
      const err = new Error(t("settings.updateLocalOnlyDesc"));
      err.status = 403;
      throw err;
    }
    const data = await res.json().catch(() => ({}));
    if (!res.ok || data.ok === false) {
      const err = new Error(data.err || `HTTP ${res.status}`);
      err.status = res.status;
      throw err;
    }
    return data;
  }, [t]);

  const pollStatus = useCallback(async () => {
    if (!mountedRef.current || pollInFlightRef.current) return;
    pollInFlightRef.current = true;
    try {
      const data = await updateRequest("/api/update/status");
      if (!mountedRef.current) return;
      const nextPhase = UPDATE_KNOWN_PHASES.has(data.phase) ? data.phase : "idle";
      const isBusy = !UPDATE_TERMINAL_PHASES.has(nextPhase);
      if (busyRef.current && nextPhase === "completed" && data.landing === "/") {
        window.location.assign("/");
        return;
      }
      busyRef.current = isBusy;
      setPhase(nextPhase);
      if (data.current) setCurrentVersion(data.current);
      setPhaseError(data.error ? String(data.error) : "");
      setMessage("");
      if (UPDATE_TERMINAL_PHASES.has(nextPhase)) {
        if (nextPhase === "completed" || nextPhase === "rolled_back") setReleasesLoaded(false);
        if (nextPhase !== "idle") setAvailable(null);
      }
      if (isBusy) {
        clearPoll();
        pollTimerRef.current = setTimeout(pollStatus, 1500);
      }
    } catch (error) {
      if (!mountedRef.current) return;
      if (error?.status === 403) {
        setLocalOnly403(true);
        busyRef.current = false;
        clearPoll();
        return;
      }
      if (busyRef.current) {
        setMessage(t("settings.updateWaitingReconnect"));
        clearPoll();
        // Never repeat POST /api/update/start after a lost response; poll persisted status only.
        pollTimerRef.current = setTimeout(pollStatus, 1500);
      } else {
        setPhaseError(error?.message || String(error));
      }
    } finally {
      pollInFlightRef.current = false;
    }
  }, [clearPoll, t, updateRequest]);

  useEffect(() => {
    mountedRef.current = true;
    if (!isLocal || isMock) {
      return () => {
        mountedRef.current = false;
        clearPoll();
      };
    }
    updateRequest("/api/update/channel")
      .then((data) => {
        if (!mountedRef.current) return;
        setTestUpdates(data.test_updates === true);
        setChannelReady(true);
      })
      .catch((error) => {
        if (!mountedRef.current) return;
        if (error?.status === 403) {
          setLocalOnly403(true);
        } else {
          setPhaseError(error?.message || String(error));
        }
      });
    pollStatus();
    return () => {
      mountedRef.current = false;
      clearPoll();
    };
  }, [clearPoll, isLocal, isMock, pollStatus, updateRequest]);

  const busy = !UPDATE_TERMINAL_PHASES.has(phase);
  const canStartUpdate =
    Boolean(compatibleInstallation) &&
    Boolean(available?.version) &&
    available.version !== currentVersion &&
    !busy &&
    !posting;

  async function handleChannelChange(checked) {
    if (busy || posting || !channelReady) return;
    const prev = testUpdates;
    setTestUpdates(checked);
    setPosting(true);
    setChannelSaving(true);
    setAvailable(null);
    setPhaseError("");
    setMessage("");
    try {
      await updateRequest("/api/update/channel", true, { test_updates: checked });
      if (!mountedRef.current) return;
      setMessage(t("settings.updateChannelSaved"));
    } catch (error) {
      if (!mountedRef.current) return;
      setTestUpdates(prev);
      if (error?.status === 403) {
        setLocalOnly403(true);
      } else {
        setPhaseError(error?.message || String(error));
      }
    } finally {
      if (mountedRef.current) {
        setPosting(false);
        setChannelSaving(false);
      }
    }
  }

  async function handleCheckUpdates() {
    if (busy || posting) return;
    setPosting(true);
    setChecking(true);
    setPhaseError("");
    setMessage("");
    try {
      const data = await updateRequest("/api/update/check", true);
      if (!mountedRef.current) return;
      if (data.current) setCurrentVersion(data.current);
      const found = data.available || null;
      const compatible = Boolean(data.compatible_installation);
      setAvailable(found);
      setCompatibleInstallation(compatible);
      if (!found) {
        setMessage(t("settings.updateUpToDate"));
      } else if (found.version === data.current) {
        setMessage(t("settings.updateUpToDate"));
      } else if (compatible) {
        setMessage(t("settings.updateReadyHint"));
      } else {
        setMessage(t("settings.updateIncompatibleHint"));
      }
    } catch (error) {
      if (!mountedRef.current) return;
      setAvailable(null);
      if (error?.status === 403) {
        setLocalOnly403(true);
      } else {
        setPhaseError(error?.message || String(error));
      }
    } finally {
      if (mountedRef.current) {
        setPosting(false);
        setChecking(false);
      }
    }
  }

  async function loadReleases() {
    if (busyRef.current || posting || releasesLoading) return;
    setReleasesLoading(true);
    setReleasesError("");
    try {
      const data = await updateRequest("/api/update/releases", true);
      if (!mountedRef.current) return;
      setReleases(Array.isArray(data.releases) ? data.releases : []);
      setCompatibleInstallation(Boolean(data.compatible_installation));
      if (data.current) setCurrentVersion(data.current);
      setReleasesLoaded(true);
    } catch (error) {
      if (!mountedRef.current) return;
      if (error?.status === 403) setLocalOnly403(true);
      else setReleasesError(error?.message || String(error));
    } finally {
      if (mountedRef.current) setReleasesLoading(false);
    }
  }
  function handleVersionsToggle(open) {
    if (open && !releasesLoaded && !releasesLoading) loadReleases();
  }
  const filteredReleases = releases.filter((rel) => releaseFilter === "all" || (releaseFilter === "beta" ? rel.prerelease : !rel.prerelease));
  const isDowngrade = confirmRelease?.relation === "older";
  async function handleInstallRelease(rel) {
    if (!rel || rel.is_current || !compatibleInstallation || busy || posting || busyRef.current) return;
    setConfirmRelease(null);
    await startUpdate(rel.version, true);
  }
  async function handleStartUpdate() {
    if (!canStartUpdate || !available?.version || busyRef.current) return;
    await startUpdate(available.version, false);
  }
  async function startUpdate(chosenVersion, allowDowngrade) {
    setPosting(true);
    setStarting(true);
    busyRef.current = true;
    setPhaseError("");
    setMessage("");
    try {
      const data = await updateRequest("/api/update/start", true, allowDowngrade ? { version: chosenVersion, allow_downgrade: true } : { version: chosenVersion });
      if (!mountedRef.current) return;
      const nextPhase = UPDATE_KNOWN_PHASES.has(data.phase) ? data.phase : "downloading";
      busyRef.current = !UPDATE_TERMINAL_PHASES.has(nextPhase);
      setPhase(nextPhase);
      if (nextPhase === "completed" || nextPhase === "rolled_back") setReleasesLoaded(false);
      if (data.current) setCurrentVersion(data.current);
      if (data.error) setPhaseError(String(data.error));
      if (busyRef.current) {
        clearPoll();
        pollTimerRef.current = setTimeout(pollStatus, 1500);
      }
    } catch (error) {
      if (!mountedRef.current) return;
      if (error?.status === 403) {
        busyRef.current = false;
        setLocalOnly403(true);
      } else if (error?.status === 400 || error?.status === 409) {
        busyRef.current = false;
        setPhaseError(error?.message || String(error));
      } else {
        // Never retry POST /api/update/start — only poll GET /api/update/status.
        setPhase("waiting");
        setMessage(t("settings.updateLostResponse"));
        clearPoll();
        pollTimerRef.current = setTimeout(pollStatus, 1500);
      }
    } finally {
      if (mountedRef.current) {
        setPosting(false);
        setStarting(false);
      }
    }
  }

  const phaseBadgeVariant =
    phase === "completed"
      ? "success"
      : phase === "failed"
        ? "error"
        : phase === "rolled_back" || phase === "rolling_back" || busy
          ? "warning"
          : "neutral";

  const statusText = message || t(`settings.updatePhase.${phase}`);

  return (
    <Card variant="default" padding={4} className="update-program-card">
      <div className="prep-card-head">
        <div className="settings-section-title">
          <Icon name="download" />
          <div>
            <h3>{t("settings.updateTitle")}</h3>
            <p>{t("settings.updateHint")}</p>
          </div>
        </div>
        <div className="update-card-badges">
          <Badge variant="neutral" label={t("settings.updateInstalledVersion", { version: currentVersion })} />
          {!isMock && isLocal && !localOnly403 && (
            <Badge variant={phaseBadgeVariant} label={t(`settings.updatePhaseBadge.${phase}`)} />
          )}
        </div>
      </div>

      {!isLocal || localOnly403 ? (
        <Banner
          status="info"
          title={t("settings.updateLocalOnlyTitle")}
          description={t("settings.updateLocalOnlyDesc")}
        />
      ) : isMock ? (
        <Banner
          status="info"
          title={t("settings.updateMockTitle")}
          description={t("settings.updateMockDesc")}
        />
      ) : (
        <div className="update-card-body">
          <div className="settings-row update-channel-row">
            <div>
              <b>{t("settings.updateTestChannel")}</b>
              <small>{t("settings.updateTestChannelDesc")}</small>
            </div>
            <Switch
              label={t("settings.updateTestChannel")}
              isLabelHidden
              value={testUpdates}
              isDisabled={busy || posting || !channelReady}
              isLoading={channelSaving}
              onChange={handleChannelChange}
            />
          </div>

          <p className="update-status-line" role="status">
            {statusText}
          </p>

          {phaseError && <Banner status="error" title={phaseError} />}

          {available && (
            <div className="update-available-box">
              <div className="update-available-head">
                <strong>{t("settings.updateAvailableVersion", { version: available.version })}</strong>
                <Badge
                  variant={available.version !== currentVersion ? "info" : "success"}
                  label={
                    available.version !== currentVersion
                      ? t("settings.updateNewBadge")
                      : t("settings.updateCurrentBadge")
                  }
                />
              </div>
              {available.notes && <p className="update-notes">{available.notes}</p>}
            </div>
          )}

          <div className="prep-actions-row">
            <Button
              type="button"
              label={t("settings.updateCheck")}
              variant="secondary"
              size="sm"
              isLoading={checking}
              isDisabled={busy || posting}
              onClick={handleCheckUpdates}
            />
            <Button
              type="button"
              label={t("settings.updateStart")}
              variant="primary"
              size="sm"
              isLoading={starting || busy}
              isDisabled={!canStartUpdate}
              onClick={handleStartUpdate}
            />
          </div>
          <Collapsible trigger={t("settings.updateVersionsTitle")} defaultIsOpen={false} onOpenChange={handleVersionsToggle} className="update-versions-collapsible">
            <div className="update-versions-content">
              <p className="update-versions-hint">{t("settings.updateVersionsHint")}</p>
              <div className="update-versions-toolbar">
                <SegmentedControl value={releaseFilter} onChange={setReleaseFilter} label={t("settings.updateVersionsFilterLabel")} layout="fill" size="sm">
                  <SegmentedControlItem value="all" label={t("settings.updateFilterAll")} />
                  <SegmentedControlItem value="stable" label={t("settings.updateFilterStable")} />
                  <SegmentedControlItem value="beta" label={t("settings.updateFilterBeta")} />
                </SegmentedControl>
                <Button type="button" label={t("settings.updateVersionsRefresh")} variant="secondary" size="sm" isLoading={releasesLoading} isDisabled={busy || posting || releasesLoading} onClick={loadReleases} />
              </div>
              {releasesError && <Banner status="error" title={releasesError} />}
              {releasesLoaded && !compatibleInstallation && <Banner status="warning" title={t("settings.updateIncompatibleHint")} />}
              {releasesLoading && releases.length === 0 ? <p>{t("settings.updateVersionsLoading")}</p> : releasesLoaded && filteredReleases.length === 0 ? <p>{t("settings.updateVersionsEmpty")}</p> : (
                <div className="update-versions-list">{filteredReleases.map((rel) => (
                  <div className={`update-version-row${rel.is_current ? " update-version-row--current" : ""}`} key={rel.version}>
                    <div className="update-version-info"><div className="update-version-meta"><strong>{rel.version}</strong><Badge variant={rel.prerelease ? "warning" : "success"} label={t(rel.prerelease ? "settings.updateBadgeBeta" : "settings.updateBadgeStable")} />{rel.is_current && <Badge variant="neutral" label={t("settings.updateCurrentBadge")} />}<span>{formatReleaseDate(rel.published_at)}</span></div>{rel.name && rel.name !== rel.version && <span className="update-version-name">{rel.name}</span>}</div>
                    <Button type="button" size="sm" variant={rel.relation === "older" ? "secondary" : "primary"} label={t(rel.is_current ? "settings.updateCurrentBadge" : rel.relation === "older" ? "settings.updateRollbackAction" : "settings.updateInstallAction")} isDisabled={rel.is_current || !compatibleInstallation || busy || posting} onClick={() => setConfirmRelease(rel)} />
                  </div>
                ))}</div>
              )}
            </div>
          </Collapsible>
          {confirmRelease && <Dialog isOpen={Boolean(confirmRelease)} onOpenChange={(open) => { if (!open && !starting) setConfirmRelease(null); }} width={480} purpose="form" className="update-confirm-dialog">
            <DialogHeader title={t(isDowngrade ? "settings.updateConfirmRollbackTitle" : "settings.updateConfirmInstallTitle")} subtitle={t("settings.updateConfirmTransition", { from: currentVersion, to: confirmRelease.version })} onOpenChange={(open) => { if (!open && !starting) setConfirmRelease(null); }} hasDivider />
            <div className="update-confirm-body">
              <div className="update-version-meta"><Badge variant={confirmRelease.prerelease ? "warning" : "success"} label={t(confirmRelease.prerelease ? "settings.updateBadgeBeta" : "settings.updateBadgeStable")} /><span>{formatReleaseDate(confirmRelease.published_at)}</span></div>
              {isDowngrade ? <Banner status="warning" title={t("settings.updateRollbackWarnTitle")} description={t("settings.updateRollbackWarnDesc")} /> : <Banner status="info" title={t("settings.updateReadyHint")} />}
              {confirmRelease.notes && <div className="update-confirm-notes">{confirmRelease.notes}</div>}
              <div className="update-confirm-actions"><Button type="button" label={t("common.cancel")} variant="secondary" size="sm" isDisabled={starting} onClick={() => setConfirmRelease(null)} /><Button type="button" label={t(isDowngrade ? "settings.updateConfirmRollbackBtn" : "settings.updateConfirmInstallBtn", { version: confirmRelease.version })} variant="primary" size="sm" isLoading={starting} isDisabled={busy || posting} onClick={() => handleInstallRelease(confirmRelease)} /></div>
            </div>
          </Dialog>}
        </div>
      )}
    </Card>
  );
}
