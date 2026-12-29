import { artNetUniverseMapping } from "../artnetMapping.mjs";
import { protocolName } from "./status.mjs";

export function isLoopbackArtNetHost(host) {
  const clean = String(host ?? "").trim().toLowerCase().replace(/\.$/, "");
  if (!clean || /[\s/@?#\\]/.test(clean)) return true;
  try {
    const name = new URL(`http://${clean}`).hostname;
    return name === "localhost" || name.endsWith(".localhost") || name === "[::1]"
      || name === "[::]" || name === "0.0.0.0" || name.startsWith("127.") || name.startsWith("[::ffff:7f");
  } catch {
    return true;
  }
}

export function networkDraft(state, { host, protocol, offset, invalid, mergeChanged = false }, t) {
  const net = state.status?.artnet ?? {};
  const mapping = artNetUniverseMapping(state.config?.fixtures ?? [], protocol, offset, t);
  const invalidMapping = invalid || !Number.isInteger(offset) || offset < -16 || offset > 32767 || mapping.outOfRange;
  const unsavedNetwork = host.trim() !== net.host || protocol !== net.protocol
    || offset !== (net.universe_offset ?? 0) || mergeChanged;
  const localHost = isLoopbackArtNetHost(net.host);
  const valid = state.connected === true && !state.connectionStale && state.status?.driver === "artnet"
    && !state.status.mock && !state.status.halted && !state.status.recovering && !net.error
    && !!protocolName(protocol) && !localHost && !unsavedNetwork && !invalidMapping && Array.isArray(state.config?.fixtures);
  return { mapping, invalidMapping, unsavedNetwork, localHost,
    canEnable: valid && net.dry_run === true, canTest: valid && net.dry_run === false };
}
