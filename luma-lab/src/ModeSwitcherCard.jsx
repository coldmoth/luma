import React, { useEffect, useRef, useState } from "react";
import { Badge } from "@astryxdesign/core/Badge";
import { Banner } from "@astryxdesign/core/Banner";
import { Button } from "@astryxdesign/core/Button";
import { Card } from "@astryxdesign/core/Card";
import { SegmentedControl, SegmentedControlItem } from "@astryxdesign/core/SegmentedControl";
import { isArtNetDriver } from "./client.mjs";
import { useLanguage } from "./Language.jsx";

const MODES = ["artnet", "ma2", "mock"];
const RESTART_STATUS_URL = "/api/restart/status";
const POLL_INTERVAL_MS = 800;
const POLL_REQUEST_TIMEOUT_MS = 3000;
const RESTART_TIMEOUT_MS = 20000;

export function resolveRuntimeModes(payload, status) {
  const fallbackMode = isArtNetDriver(status) ? "artnet" : status?.mock ? "mock" : "ma2";
  const activeMode = MODES.includes(payload?.mode) ? payload.mode : fallbackMode;
  const availableModes = Array.isArray(payload?.available_modes)
    ? [...new Set(payload.available_modes.filter((mode) => MODES.includes(mode)))]
    : [...MODES];
  return { activeMode, availableModes };
}

export function resolveRestartComplete(payload, baseInstance) {
  return Boolean(payload?.ok === true && baseInstance && payload.instance && payload.instance !== baseInstance);
}

export default function ModeSwitcherCard({ isLocal, state }) {
  const { t } = useLanguage();
  const [modeInfo, setModeInfo] = useState(null);
  const [selection, setSelection] = useState(null);
  const [switching, setSwitching] = useState(false);
  const [baseInstance, setBaseInstance] = useState(null);
  const [feedback, setFeedback] = useState(null);
  const switchRequest = useRef(null);

  const { activeMode, availableModes } = resolveRuntimeModes(modeInfo, state.status);
  const selectedMode = availableModes.includes(selection) ? selection : activeMode;
  const canSwitch = isLocal && !switching && selectedMode !== activeMode;

  useEffect(() => {
    const request = new AbortController();
    fetch("/api/mode", { cache: "no-store", signal: request.signal })
      .then((response) => response.ok ? response.json() : null)
      .then((data) => {
        if (!request.signal.aborted && data?.ok !== false) setModeInfo(data);
      })
      .catch(() => {
        // The standalone development server may have no mode endpoint.
      });
    return () => request.abort();
  }, []);

  useEffect(() => () => switchRequest.current?.abort(), []);

  useEffect(() => {
    if (!baseInstance) return;
    const request = new AbortController();
    let pollTimer = setTimeout(poll, POLL_INTERVAL_MS);
    const deadline = setTimeout(() => {
      stopPolling();
      setBaseInstance(null);
      setSwitching(false);
      setFeedback({ status: "error", key: "settings.runtimeModeRestartTimeout" });
    }, RESTART_TIMEOUT_MS);

    function stopPolling() {
      clearTimeout(pollTimer);
      clearTimeout(deadline);
      request.abort();
    }

    async function poll() {
      try {
        const response = await fetch(RESTART_STATUS_URL, {
          cache: "no-store",
          signal: AbortSignal.any([request.signal, AbortSignal.timeout(POLL_REQUEST_TIMEOUT_MS)]),
        });
        if (response.ok && resolveRestartComplete(await response.json(), baseInstance) && !request.signal.aborted) {
          stopPolling();
          try {
            globalThis.window?.location.reload();
          } catch {
            // Some test environments do not implement reload.
          }
          return;
        }
      } catch {
        // The server can be unreachable until its new process starts.
      }
      if (!request.signal.aborted) pollTimer = setTimeout(poll, POLL_INTERVAL_MS);
    }

    return stopPolling;
  }, [baseInstance]);

  async function switchMode() {
    if (!canSwitch || switchRequest.current) return;
    const request = new AbortController();
    switchRequest.current = request;
    setSwitching(true);
    setFeedback(null);
    try {
      const response = await fetch("/api/mode", {
        method: "POST",
        headers: { "Content-Type": "application/json", "X-Stop": "1" },
        body: JSON.stringify({ mode: selectedMode, restart: true }),
        signal: AbortSignal.any([request.signal, AbortSignal.timeout(RESTART_TIMEOUT_MS)]),
      });
      const data = await response.json();
      if (request.signal.aborted) return;
      if (!response.ok || data?.ok === false) {
        setFeedback({
          status: "error",
          key: "settings.runtimeModeSwitchError",
          detail: typeof data?.err === "string" ? data.err : data?.detail,
        });
      } else if (data?.restarting === false) {
        setFeedback({ status: "info", key: "settings.runtimeModeSavedManualRestart" });
      } else if (data?.restarting === true && data.instance) {
        setBaseInstance(data.instance);
        setFeedback({ status: "info", key: "settings.runtimeModeRestarting" });
        return;
      } else {
        throw new Error();
      }
    } catch {
      if (!request.signal.aborted) setFeedback({ status: "error", key: "settings.runtimeModeSwitchError" });
    } finally {
      switchRequest.current = null;
    }
    if (!request.signal.aborted) setSwitching(false);
  }

  return (
    <Card variant="default" padding={4} className="prep-card" data-runtime-mode-card="">
      <div className="prep-card-head">
        <div>
          <h3>{t("settings.runtimeModeTitle")}</h3>
          <p className="muted">{t("settings.runtimeModeHint")}</p>
        </div>
        <Badge variant="info" label={t(`settings.runtimeMode.${activeMode}`)} />
      </div>
      <SegmentedControl
        label={t("settings.runtimeModeTitle")}
        value={selectedMode}
        onChange={setSelection}
        isDisabled={!isLocal || switching}
        size="sm"
      >
        {availableModes.map((mode) => <SegmentedControlItem key={mode} value={mode} label={t(`settings.runtimeMode.${mode}`)} />)}
      </SegmentedControl>
      <div>
        <Button
          variant="primary"
          size="sm"
          label={t("settings.runtimeModeSwitch")}
          isLoading={switching}
          isDisabled={!canSwitch}
          onClick={switchMode}
        />
      </div>
      {!isLocal && <Banner status="info" title={t("settings.runtimeModeLocalOnly")} />}
      {feedback && (
        <Banner
          status={feedback.status}
          title={t(feedback.key)}
          description={typeof feedback.detail === "string" ? feedback.detail : undefined}
        />
      )}
    </Card>
  );
}
