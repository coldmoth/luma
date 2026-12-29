const MODES = ["ma2", "artnet", "mock"];
export const localComputer = (host) => ["localhost", "127.0.0.1", "[::1]", "::1"].includes(host);

export function driverMode(status) {
  if (!status || (status.driver && !["artnet", "ma2"].includes(status.driver))) return null;
  if (status.driver === "artnet") return status.mock === true ? null : "artnet";
  if (status.mock === true) return "mock";
  return status.driver === "ma2" || status.ma2 || status.mock === false ? "ma2" : null;
}

export function resolveRuntimeModes(payload, status) {
  const available = Array.isArray(payload?.available_modes) ? payload.available_modes : [];
  return {
    activeMode: MODES.includes(payload?.mode) ? payload.mode : driverMode(status),
    availableModes: [...new Set(available.filter(mode => MODES.includes(mode)))],
  };
}

export function resolveRestartComplete(payload, baseInstance) {
  return Boolean(payload?.ok === true && baseInstance && payload.instance && payload.instance !== baseInstance);
}

export function protocolName(protocol) {
  if (protocol === "artnet") return "Art-Net";
  if (protocol === "sacn") return "sACN";
  return protocol === "both" ? "Art-Net / sACN" : null;
}

function ma2Link(status) {
  if (status.halted || status.recovering) return "connection_error";
  if (status.ma2 === "login_failed") return "login_failed";
  if (status.ma2 === "tcp") return "login_check";
  if (status.ma2 === "login_unknown") return "login_unconfirmed";
  if (status.ma2 === "manual_off" || status.manual) return "manual";
  const phase = status.readiness?.connection;
  if (["connecting", "connection_error", "login_unconfirmed", "bridge_disconnected", "disconnected"].includes(phase)) return phase;
  if (status.ma2 === "logged_in" && (!phase || phase === "authenticated")) return "authenticated";
  return "disconnected";
}

// Reasons are supplied by bridge.blockReason. This selector never authorizes commands.
export function connectionStatus(state, info, block = null, writeBlock = null) {
  const { status, config } = state;
  const { activeMode: mode, availableModes } = resolveRuntimeModes(info, status);
  const configured = MODES.includes(info?.configured_mode) ? info.configured_mode : null;
  const mismatch = !!mode && ((status && driverMode(status) !== mode)
    || (info?.driver && info.driver !== (mode === "artnet" ? "artnet" : "ma2"))
    || (typeof info?.mock === "boolean" && info.mock !== (mode === "mock")));
  const net = status?.artnet;
  const protocol = mode === "artnet" && !mismatch ? protocolName(net?.protocol) : null;
  let link;
  if (!status && !state.connectionStale && state.bridgePhase === "connecting") link = "checking";
  else if (state.connectionStale || !state.connected) link = mode === "artnet" ? "outputLost" : "bridge_disconnected";
  else if (!status || !mode || mismatch) link = "checking";
  else if (mode === "artnet") {
    if (net?.error || status.halted || status.recovering) link = "outputError";
    else if (net?.dry_run === true) link = "preview";
    else link = net?.dry_run === false && protocol ? "sending" : "unknown";
  } else link = mode === "mock" ? "demo" : ma2Link(status);
  const fresh = !["outputLost", "bridge_disconnected", "checking"].includes(link);
  const show = status?.readiness?.show;
  const planPending = mode === "ma2" && (show?.state !== "matched" || (show.name && show.name !== config?.show));
  const empty = !config?.fixtures?.some(f => !f.missing);
  const next = !fresh ? "refresh" : mode === "mock" ? "demo"
    : mode === "ma2" ? link !== "authenticated" ? "login" : planPending || block || empty ? "plan" : "hall"
    : empty ? "show" : link === "preview" || link === "sending" ? "output" : "network";
  const tone = ["authenticated", "sending"].includes(link) ? "success"
    : ["demo", "checking", "connecting"].includes(link) ? "neutral"
    : ["preview", "manual", "login_check", "login_unconfirmed", "unknown"].includes(link) ? "warning" : "error";
  return { mode, configured, availableModes, mismatch: !!mismatch, link, tone, protocol, fresh,
    input: fresh && mode === "artnet" && net?.merge_in?.enabled ? (net.merge_in.active ? "receiving" : "waiting") : null,
    block, writeBlock, planPending: !!planPending, empty, next };
}
