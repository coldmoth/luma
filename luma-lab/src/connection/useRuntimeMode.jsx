import { createContext, useCallback, useEffect, useRef, useState } from "react";
import { bridge } from "../client.mjs";
import { driverMode, localComputer, resolveRestartComplete, resolveRuntimeModes } from "./status.mjs";

export const RuntimeContext = createContext({});
const resumeKey = "luma.connection.resume";
export function resumeTarget() {
  try { return sessionStorage.getItem(resumeKey); } catch { return null; }
}

async function request(path, signal, options = {}) {
  const response = await fetch(path, { cache: "no-store", ...options, signal: AbortSignal.any([signal, AbortSignal.timeout(4500)]) });
  if (!response.ok) throw Object.assign(new Error(), { status: response.status });
  const result = await response.json();
  if (result?.ok !== true) throw new Error();
  return result;
}

export function useRuntimeMode(state) {
  const isLocal = localComputer(window.location.hostname);
  const [info, setInfo] = useState(null);
  const [selectedMode, setSelectedMode] = useState(() => { try { return localStorage.getItem("luma.connection.selectedMode"); } catch { return null; } });
  const selectMode = mode => { setSelectedMode(mode); try { localStorage.setItem("luma.connection.selectedMode", mode); } catch {} };
  const [loading, setLoading] = useState(true);
  const [problem, setProblem] = useState("");
  const [feedback, setFeedback] = useState("");
  const [busy, setBusy] = useState(false);
  const [connectPending, setConnectPending] = useState(false);
  const [networkDirty, setNetworkDirty] = useState(false);
  const [resume] = useState(resumeTarget);
  const pending = useRef(null);
  const reading = useRef(null);
  const operation = useRef(null);

  useEffect(() => {
    try { sessionStorage.removeItem(resumeKey); } catch {}
    return () => { operation.current?.abort(); reading.current?.abort(); };
  }, []);

  const refresh = useCallback(async () => {
    if (operation.current) return;
    reading.current?.abort();
    const controller = reading.current = new AbortController();
    setLoading(true);
    try {
      const data = await request("/api/mode", controller.signal);
      if (controller.signal.aborted) return;
      if (!resolveRuntimeModes(data).activeMode || !Array.isArray(data.available_modes)) throw new Error();
      setInfo(data);
      setProblem("");
      if (pending.current && resolveRestartComplete(data, pending.current.base)) {
        const { target } = pending.current;
        pending.current = null;
        if (target === data.mode) reload(target);
        else setFeedback("connection.unexpected");
      }
    } catch (error) {
      if (controller.signal.aborted) return;
      setInfo(null);
      setProblem(error.status === 403 ? "connection.forbidden" : "connection.unavailable");
    } finally {
      if (!controller.signal.aborted) setLoading(false);
    }
  }, []);

  const driver = driverMode(state.status);
  useEffect(() => { refresh(); }, [driver, state.connected, refresh]);

  // Only resume a login explicitly requested by saving MA2 setup, even if its panel has closed.
  useEffect(() => {
    if (!connectPending || !state.connected || state.connectionStale || !state.status) return;
    if (driver !== "ma2" || state.status.ma2 === "logged_in") {
      setConnectPending(false);
      return;
    }
    if (bridge.blockReason("link_connect")) return;
    setConnectPending(false);
    bridge.action({ a: "link_connect" }).catch(error => bridge.report(error));
  }, [connectPending, driver, state.connected, state.connectionStale, state.status]);

  function reload(target) {
    try { sessionStorage.setItem(resumeKey, target); } catch {}
    window.location.reload();
  }

  // Owned by App, so changing the settings tab or closing a dialog cannot lose the watcher.
  async function restart({ target, setup = false, instance } = {}) {
    if (!isLocal || operation.current) return null;
    if (target && (!info?.instance || loading || !resolveRuntimeModes(info).availableModes.includes(target)
      || driverMode(bridge.state.status) !== info.mode || target === info.mode)) return null;
    const controller = operation.current = new AbortController();
    const { signal } = controller;
    reading.current?.abort();
    setLoading(false);
    setBusy(true);
    setConnectPending(false);
    setFeedback(target ? "settings.runtimeModeRestarting" : "settings.restartingBridge");
    let base = instance || info?.instance;
    try {
      if (target) pending.current = { target, base };
      const data = await request(target ? "/api/mode" : "/api/restart", signal, {
        method: "POST", headers: { "Content-Type": "application/json", "X-Stop": "1" },
        ...(target ? { body: JSON.stringify({ mode: target, restart: true }) } : {}),
      });
      if (target) selectMode(target);
      base = data.instance || base;
      if (target) {
        pending.current = { target, base };
        setInfo(old => ({ ...old, configured_mode: target }));
        if (data.restarting === false) {
          setFeedback("settings.runtimeModeSavedManualRestart");
          return null;
        }
        if (data.restarting !== true) throw new Error();
      }
      if (!base) throw new Error();
      const until = Date.now() + (target ? 20000 : 25000);
      while (!signal.aborted && Date.now() < until) {
        await new Promise(resolve => setTimeout(resolve, 800));
        if (signal.aborted) return null;
        try {
          const status = await request(setup ? "/api/setup" : "/api/restart/status", signal);
          if (!resolveRestartComplete(status, base)) continue;
          if (target) {
            const actual = await request("/api/mode", signal);
            if (actual.instance !== status.instance) continue;
            pending.current = null;
            if (actual.mode === target) reload(target);
            else { setInfo(actual); setFeedback("connection.unexpected"); }
          } else {
            if (setup && !status.mock && !status.ma2?.ready && (status.ma2?.state === "manual_off"
              || bridge.state.status?.manual || bridge.state.status?.ma2 === "manual_off")) setConnectPending(true);
            setFeedback("");
          }
          return status;
        } catch (error) {
          if (error.status === 403) throw error;
          // The old instance can disappear between any two reads.
        }
      }
      setFeedback(target ? "settings.runtimeModeRestartTimeout" : "wizard.step1.restartTimeout");
    } catch (error) {
      if (error.status === 403 || error.status === 409) pending.current = null;
      setFeedback(error.status === 403 ? "connection.forbidden" : error.status === 409 ? "connection.conflict" : "connection.uncertain");
    } finally {
      operation.current = null;
      setBusy(false);
    }
    return null;
  }

  return { selectedMode, selectMode, info, isLocal, loading, problem, feedback, busy, refresh, restart, networkDirty, setNetworkDirty, resume };
}
