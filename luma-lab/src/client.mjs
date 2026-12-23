import { BridgeError } from "./errors.mjs";
import { deskConfigSnapshot, groupMastersSnapshot } from "./model.mjs";

export const sceneLaunchAction = (s, active) => ["layer", "chaser"].includes(s.kind || "scene") && active === true ? "scene_off" : "scene_go";
export const groupPlaybackScenes = scenes => ["scene", "layer", "flash", "chaser"].map(kind => ({key: kind, kind, scenes: scenes.filter(s => (s.kind || "scene") === kind)})).filter(g => g.scenes.length);
const issue = (code) => ({ code });
export const isArtNetDriver = (status) => status?.driver === "artnet";
export const supportsLocalFlash = (status) => isArtNetDriver(status) || Boolean(status?.capabilities?.local_flash);
const deskSource = (status) => isArtNetDriver(status) ? "artnet" : "ma2";
const deskName = (status) => (isArtNetDriver(status) || status?.ma2 === "logged_in") &&
  status.show?.source === deskSource(status) ? status.show.name : null;
export const deskOnline = (status, socket = bridge.socket) =>
  (isArtNetDriver(status) ? socket?.readyState === 1 : status?.ma2 === "logged_in") &&
  !status.halted && !status.recovering;

class PlanChangedError extends BridgeError {
  constructor() {
    super({ code: "plan_context_changed" });
  }
}

const SLIDER_ACTIONS = new Set([
  "scene_fader",
  "group_master_set",
  "master",
  "dim",
  "color",
  "move",
  "jog",
  "zoom",
  "focus",
  "strobe",
  "focus_follow",
]);

export function isSupersededSliderReply(action, message) {
  if (!SLIDER_ACTIONS.has(action) || !message || message.ok) return false;
  if (message.outcome != null && message.outcome !== "failed") return false;
  if (Array.isArray(message.command_evidence) && message.command_evidence.length > 0) return false;
  return message.err === "заменено более новым значением до отправки";
}

export class BridgeClient {
  constructor() {
    this.state = {
      connected: false,
      connectionStale: false,
      staleAgeSec: 0,
      bridgePhase: "bridge_disconnected",
      status: null,
      config: null,
      ...deskConfigSnapshot(),
      ...groupMastersSnapshot(),
      history: {},
      actionHistory: [],
      sceneSlot: null,
      chaserDraft: null,
      dimSent: null,
      masterEvidence: {quality:"unknown"},
      faders: {},
      shown: {},
      live: {},
      running: {},
      running_meta: {},
      panel_running: {},
      values_meta: {},
      selected: [],
      selecting: false,
      error: null,
      feedback: null,
      master: null,
      bpm: null,
      speedMaster: "3.2",
      flashing: [],
      simulation: {},
    };
    this.lastMessageAt = null;
    this.receipts = { values_meta: new Map(), running_meta: new Map() };
    this.listeners = new Set();
    this.pending = new Map();
    this.observations = new Map();
    this.serial = 0;
    this.flashSerial = 0;
    this.context = 0;
    this.selectionSerial = 0;
    this.needsSelectionSync = false;
    this.selectionSyncPromise = null;
    this.dimReadbackFloor = -Infinity;
    this.lastReadbackAt = -Infinity;
    this.lastClientErrorAt = -Infinity;
    this.prefix = globalThis.crypto?.randomUUID?.() || String(Date.now());
  }
  reportClientError(code, err) {
    const now = Date.now();
    if (now - this.lastClientErrorAt < 30000) return;
    this.lastClientErrorAt = now;
    if (typeof fetch !== "function") return;
    try {
      Promise.resolve(
        fetch("/api/diag/client-error", {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({
            code,
            detail: String(err?.message || err).slice(0, 200),
          }),
        }),
      ).catch(() => {});
    } catch {}
  }
  getSnapshot = () => this.state;
  subscribe = (fn) => {
    this.listeners.add(fn);
    return () => this.listeners.delete(fn);
  };
  publish(patch = {}) {
    this.state = { ...this.state, ...patch };
    this.listeners.forEach((fn) => fn());
  }
  connectionKey() {
    const { status, bridgePhase } = this.state;
    if (status?.ma2 === "tcp") return "connection.login_check";
    if (status?.ma2 === "login_failed") return "connection.login_failed";
    const phase = status?.readiness?.connection ?? bridgePhase;
    return ["bridge_disconnected", "connecting", "disconnected", "login_unconfirmed", "authenticated", "connection_error"].includes(phase)
      ? `connection.${phase}` : "connection.connecting";
  }
  blockReason(action) {
    const { status, bridgePhase, blackoutPending } = this.state;
    if (this.state.connectionStale) return issue("bridge_stalled");
    if (this.socket?.readyState !== 1)
      return issue(bridgePhase);
    if (!status)
      return issue("connecting");
    if (status.mock !== true && status.live_luma !== true && status.hall_trial !== true)
      return issue("mock_only");
    const categories = status.readiness?.actions;
    const category = categories?.recovery && Object.hasOwn(categories.recovery, action)
      ? "recovery"
      : Object.keys(categories || {}).find((key) => Object.hasOwn(categories[key], action));
    if (!category) {
      if (!isArtNetDriver(status) && status.ma2 === "login_unknown")
        return issue("login_unconfirmed");
      return issue("readiness_unavailable");
    }
    const blocked = categories[category][action];
    if (blocked)
      return blocked.code === "recovering" && status.recovery_error
        ? { ...blocked, message: status.recovery_error } : blocked;
    if (category === "light" && isArtNetDriver(status)) {
      if (!deskOnline(status, this.socket)) return issue(status.recovering ? "recovering" : "halted");
      const show = status.readiness?.show;
      if ((status.show?.source ?? show?.source) !== "artnet" || (show?.state ?? status.show?.state) !== "matched")
        return issue("plan_sync");
    }
    if (category === "light" && status.plan_selection && status.readiness?.show?.state === "matched" &&
        this.state.config?.show !== status.readiness.show.name)
      return issue("plan_sync");
    if (blackoutPending && (category === "light" || category === "general"))
      return issue("blackout_pending");
    return null;
  }
  ready(action = "select_fixtures") {
    return this.blockReason(action) === null;
  }
  connect() {
    this.closed = false;
    clearInterval(this.evidenceTimer);
    this.evidenceTimer = setInterval(() => this.expireEvidence(), 1000);
    const socket = this.socket = new WebSocket(
      `${location.protocol === "https:" ? "wss" : "ws"}://${location.host}/ws`,
    );
    this.publish({ bridgePhase: "connecting" });
    socket.onopen = () => {
      if (this.socket === socket) {
        this.lastMessageAt = Date.now();
        this.publish({ connected: true, connectionStale: false, staleAgeSec: 0 });
      }
    };
    socket.onmessage = (e) => {
      if (this.socket !== socket) return;
      this.lastMessageAt = Date.now();
      let parsed;
      try {
        parsed = JSON.parse(e.data);
      } catch (err) {
        console.error("LUMA WS JSON parse error", err);
        this.reportClientError("ws_json_parse", err);
        this.publish({ error: new BridgeError(issue("response_invalid")) });
        return;
      }
      this.receive(parsed);
    };
    socket.onclose = () => {
      if (this.socket !== socket) return;
      this.disconnected(this.state.bridgePhase === "connection_error" ? "connection_error" : "bridge_disconnected");
      if (!this.closed) this.reconnect = setTimeout(() => this.connect(), 1500);
    };
    socket.onerror = () => {
      if (this.socket === socket) this.publish({ bridgePhase: "connection_error" });
    };
  }
  disconnect() {
    this.closed = true;
    clearTimeout(this.reconnect);
    const socket = this.socket;
    this.socket = null;
    socket?.close();
    this.disconnected();
  }
  disconnected(bridgePhase = "bridge_disconnected") {
    clearInterval(this.evidenceTimer);
    this.receipts = { values_meta: new Map(), running_meta: new Map() };
    this.context++;
    this.selectionSerial++;
    this.needsSelectionSync = this.state.selected.length > 0;
    this.selectionSyncPromise = null;
    this.valuesRevision = -1;
    this.dimReadbackFloor = this.lastReadbackAt;
    for (const p of this.pending.values()) {
      clearTimeout(p.timer);
      p.reject(new BridgeError({ code: "command_unknown", outcome: "unknown" }));
    }
    this.pending.clear();
    this.observations.clear();
    this.publish({
      connected: false,
      bridgePhase,
      ...groupMastersSnapshot(),
      blackoutPending: false,
      simulation: {},
      selecting: false,
      faders: {},
      shown: {},
      live: {},
      running: {},
      running_meta: {},
      panel_running: {},
      values_meta: {},
      history: this.staleHistory(),
      actionHistory: [],
      sceneSlot: null,
      chaserDraft: null,
      dimSent: null,
      masterEvidence: {...this.state.masterEvidence, quality: this.state.masterEvidence.value == null ? "unknown" : "last"},
      master: this.state.master,
      flashing: [],
      feedback: null,
      status: null,
    });
  }
  receive(message) {
    let receiveError = null;
    try {
      this._applyMessage(message);
    } catch (err) {
      receiveError = err;
    }
    if (message && typeof message === "object" && "ok" in message) {
      try {
        this._settleAck(message);
      } catch (err) {
        if (!receiveError) receiveError = err;
      }
    }
    if (receiveError) {
      console.error("LUMA WS receive error", receiveError);
      this.reportClientError("ws_receive_error", receiveError);
      try {
        this.publish({ error: new BridgeError(issue("response_invalid")) });
      } catch (pubErr) {
        console.error("LUMA WS error publish failed", pubErr);
      }
    }
  }
  _applyMessage(message) {
    if (!message || typeof message !== "object") {
      throw new TypeError("Invalid bridge message");
    }
    this.lastMessageAt = Date.now();
    if (this.state.connectionStale) this.publish({ connectionStale: false, staleAgeSec: 0, bridgePhase: "connecting" });
    const oldStatus = this.state.status;
    const context = this.context;
    if (message.status?.blackout_epoch < oldStatus?.blackout_epoch) return;
    if (message.config) {
      const [instance, revision] = (message.config.revision || "").split(":");
      const [oldInstance, oldRevision] = (this.state.config?.revision || "").split(":");
      if (instance === oldInstance && Number(revision) < Number(oldRevision)) return;
    }
    const localPlanChanged = message.config && this.state.config &&
      message.config.show !== this.state.config.show;
    if (localPlanChanged) {
      for (const [id, p] of this.pending) {
        if (!p.planBound) continue;
        clearTimeout(p.timer);
        this.pending.delete(id);
        p.reject(new PlanChangedError());
      }
      this.receipts = { values_meta: new Map(), running_meta: new Map() };
    }
    const patch = localPlanChanged
      ? { faders: {}, running: {}, running_meta: {}, panel_running: {}, feedback: null, error: null, simulation: {}, sceneSlot: null, chaserDraft: null }
      : {};
    if (message.simulation && this.state.status?.mock === true)
      patch.simulation = message.simulation;
    if (Array.isArray(message.history))
      patch.actionHistory = message.history;
    if (message.scene_slot && typeof message.scene_slot === "object")
      patch.sceneSlot = message.scene_slot;
    if ("chaser_draft" in message)
      patch.chaserDraft = message.chaser_draft && typeof message.chaser_draft === "object" ? message.chaser_draft : null;
    if (message.status) {
      const prev = this.state.status,
        s = message.status;
      patch.status = s;
      if (prev && (deskSource(prev) !== deskSource(s) || prev.mock !== s.mock))
        Object.assign(patch, groupMastersSnapshot());
      if (
        prev &&
        (prev.blackout_epoch !== s.blackout_epoch ||
          deskName(prev) !== deskName(s) ||
          deskOnline(prev, this.socket) && !deskOnline(s, this.socket))
      ) {
        this.context++;
        this.selectionSerial++;
        const switchedShow = Boolean(deskName(prev) && deskName(s) && deskName(prev) !== deskName(s));
        this.needsSelectionSync = !switchedShow && this.state.selected.length > 0;
        this.selectionSyncPromise = null;
        Object.assign(patch, {
          simulation: {},
          faders: {},
          ...(switchedShow ? { selected: [] } : {}),
          selecting: false,
          live: {},
          shown: {},
          running: {},
          running_meta: {},
          panel_running: {},
          values_meta: {},
          master: null,
          sceneSlot: null,
          chaserDraft: null,
        });
      }
    }
    if (message.config) {
      const old = this.state.config;
      const showSwitched = Boolean(old && old.show !== message.config.show);
      const fixturesChanged = Boolean(
        old &&
          JSON.stringify(
            old.fixtures?.map((f) => [f.id, f.type, f.address, f.missing]),
          ) !==
            JSON.stringify(
              message.config.fixtures?.map((f) => [
                f.id,
                f.type,
                f.address,
                f.missing,
              ]),
            ),
      );
      if (showSwitched || fixturesChanged) {
        this.context++;
        this.selectionSerial++;
        const validIds = new Set(
          (message.config.fixtures || []).filter((f) => !f.missing).map((f) => f.id),
        );
        const currentSelected = patch.selected ?? this.state.selected;
        const nextSelected = showSwitched
          ? []
          : currentSelected.filter((id) => validIds.has(id));
        this.needsSelectionSync = nextSelected.length > 0;
        this.selectionSyncPromise = null;
        Object.assign(patch, {
          selected: nextSelected,
          selecting: false,
          shown: {},
          live: {},
          values_meta: {},
        });
      }
      patch.config = message.config;
      Object.assign(patch, deskConfigSnapshot(message.config));
      if (showSwitched) patch.groupMasters = {};
    }
    if (
      message.values_revision === undefined ||
      message.values_revision > (this.valuesRevision ?? -1)
    ) {
      if (message.values_revision !== undefined)
        this.valuesRevision = message.values_revision;
      for (const key of ["shown", "live", "master", "tracked", "values_meta", "bpm"])
        if (key in message) patch[key] = message[key];
    }
    // Runtime masters can change without advancing the fixture-values revision.
    if ("group_masters" in message &&
        (message.values_revision === undefined || message.values_revision >= (this.valuesRevision ?? -1)))
      Object.assign(patch, groupMastersSnapshot(message.group_masters));
    if (message.faders && Object.getPrototypeOf(message.faders) === Object.prototype) patch.faders = { ...(patch.faders ?? this.state.faders), ...message.faders };
    if (typeof message.speed_master === "string" && message.speed_master)
      patch.speedMaster = message.speed_master;
    if (typeof message.speed_master_factor === "number" && Number.isFinite(message.speed_master_factor))
      patch.speedMasterFactor = message.speed_master_factor;
    if (Array.isArray(message.flashing))
      patch.flashing = message.flashing;
    for (const key of ["running", "running_meta"])
      if (message[key] && typeof message[key] === "object") patch[key] = { ...(patch[key] ?? this.state[key]), ...message[key] };
    if (message.running_meta && typeof message.running_meta === "object" && !isArtNetDriver(patch.status ?? oldStatus))
      for (const [id, meta] of Object.entries(message.running_meta)) {
        if (!meta || typeof meta !== "object") continue;
        if (meta.source === "artnet") patch.running_meta[id] = { ...meta, freshness: "stale" };
      }
    if (message.config && Array.isArray(message.config.scenes)) {
      const validSceneIds = new Set(
        message.config.scenes
          .filter((s) => s && s.id != null)
          .map((s) => String(s.id)),
      );
      for (const key of ["faders", "running", "running_meta"]) {
        const current = patch[key] ?? this.state[key];
        if (!current || typeof current !== "object") continue;
        const pruned = {};
        let changed = false;
        for (const [id, val] of Object.entries(current)) {
          if (validSceneIds.has(id)) pruned[id] = val;
          else {
            changed = true;
            if (key === "running_meta") this.receipts.running_meta.delete(id);
          }
        }
        if (changed) patch[key] = pruned;
      }
    }
    if (message.panel_running && Object.getPrototypeOf(message.panel_running) === Object.prototype)
      patch.panel_running = { ...message.panel_running };
    for (const key of ["values_meta", "running_meta"])
      if (patch[key] && typeof patch[key] === "object")
        for (const [id, meta] of Object.entries(patch[key])) {
          if (key === "values_meta" && (id === "live_at" || id === "live_age")) continue;
          if (!meta || typeof meta !== "object") continue;
          const old = this.receipts[key].get(id);
          if (!old || old.updated_at !== meta.updated_at)
            this.receipts[key].set(id, {
              updated_at: meta.updated_at,
              at: Date.now(),
            });
        }
    const confirmedShow = deskName(message.status);
    const showChanged = (message.config && this.state.config && message.config.show !== this.state.config.show)
      || (confirmedShow && this.lastDeskShow && confirmedShow !== this.lastDeskShow);
    if (confirmedShow) this.lastDeskShow = confirmedShow;
    const patchChanged = message.config && this.state.config && JSON.stringify(this.state.config.fixtures?.map(f=>[f.id,f.type,f.address])) !== JSON.stringify(message.config.fixtures?.map(f=>[f.id,f.type,f.address]));
    if (showChanged || patchChanged) {
      this.observations.clear();
      patch.history = {};
      patch.masterEvidence = {quality:"unknown"};
      if (showChanged) {
        this.needsSelectionSync = false;
        this.selectionSyncPromise = null;
        patch.selected = [];
        patch.selecting = false;
      }
    } else patch.history = this.staleHistory(false);
    const merged = {...this.state,...patch};
    const online = deskOnline(merged.status, this.socket);
    const source = deskSource(merged.status);
    const readback = patch.values_meta?.live;
    if (readback?.source === source && Number.isFinite(readback.updated_at))
      this.lastReadbackAt = Math.max(this.lastReadbackAt, readback.updated_at);
    if (this.context !== context) {
      // Ignore cached dimmer samples when the desk, plan or selection context is invalidated.
      this.dimReadbackFloor = this.lastReadbackAt;
      patch.dimSent = null;
      for (const attrs of Object.values(patch.history))
        if (attrs.dim?.quality === "confirmed") attrs.dim.quality = "last";
    }
    if (!online && !showChanged && !patchChanged) patch.history = this.staleHistory();
    if (patch.values_meta) for (const [id,attrs] of Object.entries(patch.history))
      for (const [key,entry] of Object.entries(attrs)) {
        const freshLive = online && patch.values_meta.live?.freshness === "fresh" && patch.values_meta.live.source === source && (patch.live || this.state.live)?.[id]?.[key] != null;
        const freshSent = online && patch.values_meta[`sent:${id}:${key}`]?.freshness === "fresh";
        if (!freshLive && !freshSent && entry.quality !== "pending") patch.history[id] = {...patch.history[id], [key]:{...entry,quality:entry.quality === "unconfirmed" ? "unconfirmed" : "last"}};
      }
    // Only observations in this message can create new evidence, never cached React state.
    const fadingColorKeys = new Set();
    if (patch.shown) {
      for (const request of this.pending.values())
        for (const key of request.liveColorKeys ?? []) fadingColorKeys.add(key);
    }
    for (const [id, attrs] of Object.entries(patch.shown || {})) {
      if (!attrs || typeof attrs !== "object") continue;
      for (const [key,value] of Object.entries(attrs)) {
        const sentKey = `sent:${id}:${key}`;
        const meta = merged.values_meta?.[sentKey];
        if (!meta || !this.newObservation(sentKey,meta,value)) continue;
        const prevEntry = patch.history[id]?.[key];
        // MA2 broadcasts each fade step as a sent value before acknowledging the request.
        if (prevEntry?.intent === "jog" || (fadingColorKeys.has(sentKey) && prevEntry?.quality !== "pending")) continue;
        patch.history[id] = {...patch.history[id], [key]: {value, quality:online && meta.freshness === "fresh" ? "pending" : "unconfirmed",sentAt:prevEntry?.sentAt ?? Date.now(),basisAt:Date.now(),intent:"absolute",requestId:prevEntry?.requestId,ackAt:prevEntry?.ackAt,ackReadbackAt:prevEntry?.ackReadbackAt}};
      }
    }
    if (patch.live && typeof patch.live === "object" && merged.values_meta?.live?.source === source) {
      const { live: sharedMeta, live_at: liveAt, live_age: liveAge } = merged.values_meta;
      const receiptAt = this.receipts.values_meta.get("live")?.at ?? Date.now();
      const liveTtlMs = Math.max(6000, Math.round((merged.status?.dmx_ttl || 6) * 1000));
      const cycleMs = Math.round((merged.status?.dmx_cycle_seconds || 0) * 1000);
      for (const [id,attrs] of Object.entries(patch.live)) {
        if (!attrs || typeof attrs !== "object") continue;
        // Only old servers omit live_at. A missing fixture in a new map has no evidence.
        const liveMeta = liveAt == null ? sharedMeta : { ...sharedMeta, updated_at: liveAt[id] };
        // Server timestamps order samples. Only elapsed time crosses the clock boundary.
        const stamp = liveMeta.updated_at;
        const shared = sharedMeta.updated_at;
        const sameScale = Number.isFinite(stamp) && Number.isFinite(shared) && (stamp >= 1e9) === (shared >= 1e9);
        const age = liveAge == null ? (sameScale ? shared - stamp : 0) : liveAge[id];
        const at = receiptAt - Math.max(0, age * 1000);
        const fresh = online && liveMeta.freshness === "fresh" && Number.isFinite(liveMeta.updated_at)
          && Date.now() - at <= liveTtlMs;
        for (const [key,value] of Object.entries(attrs)) {
          const observation = `live:${id}:${key}`;
          const cur = patch.history[id]?.[key];
          if (!fresh && cur?.quality === "confirmed") cur.quality = "last";
          if (!Number.isFinite(liveMeta.updated_at) ||
              liveMeta.updated_at <= (this.observations.get(observation)?.updated_at ?? -Infinity)) continue;
          // A sample seen during the ACK/grace interval cannot become evidence on replay.
          this.observations.set(observation, { updated_at: liveMeta.updated_at });
          if (key === "dim" && !(liveMeta.updated_at > this.dimReadbackFloor)) continue;
          if (cur?.quality === "pending") {
            if (!fresh) continue;
            // Ignore readback captured before our in-flight command was ACKed.
            if (cur.requestId && this.pending.has(cur.requestId)) continue;
            if (Number.isFinite(cur.ackReadbackAt) && !(liveMeta.updated_at > cur.ackReadbackAt)) continue;
            // Adaptive grace window after ACK for all controlled attributes so an in-flight pre-command DMX sample cannot bounce the slider back.
            const isPos = key === "pan" || key === "tilt";
            const isGuarded = ["dim", "rgb", "w", "zoom", "focus", "strobe"].includes(key) || (isPos && cur.intent !== "jog");
            const baseGrace = isPos ? 4500 : 3500;
            const graceMs = Math.min(10000, Math.max(baseGrace, cycleMs > 0 ? Math.round(cycleMs * 1.5 + 1500) : baseGrace));
            if (isGuarded && Date.now() - (cur.ackAt ?? cur.sentAt ?? 0) < graceMs) {
              const matches = key !== "rgb"
                ? typeof value === "number" && typeof cur.value === "number" && Math.abs(value - cur.value) <= (key === "dim" ? 1.5 : 1.0)
                : Array.isArray(value) && Array.isArray(cur.value) && value.length === 3 &&
                  value.every((c, i) => Math.abs(c - cur.value[i]) <= 2);
              if (!matches) continue;
            }
          }
          patch.history[id] = {...patch.history[id], [key]: {value, quality:fresh ? "confirmed" : "last",confirmedAt:at}};
        }
      }
    }
    const masterMeta = merged.values_meta?.master;
    if (typeof patch.master === "number" && this.newObservation("master",masterMeta,patch.master)) patch.masterEvidence = {value:patch.master, quality:online && masterMeta?.freshness === "fresh" ? (masterMeta.source === source ? "confirmed" : "pending") : "last"};
    else if (!showChanged && !patchChanged) patch.masterEvidence = {...this.state.masterEvidence, quality:(!online || ("master" in patch && patch.master == null) || (patch.values_meta && masterMeta?.freshness !== "fresh")) && this.state.masterEvidence.value != null ? "last" : this.state.masterEvidence.quality};
    this.publish(patch);
  }
  _settleAck(message) {
    const p = this.pending.get(message.request_id);
    if (!p) return;
    clearTimeout(p.timer);
    this.pending.delete(message.request_id);
    let publishErr = null;
    const safePublish = (patch) => {
      try {
        this.publish(patch);
      } catch (err) {
        if (!publishErr) publishErr = err;
      }
    };
    if (p.a === "blackout") safePublish({ blackoutPending: false });
    const uncertain =
      ["unknown", "partial", "failed"].includes(message.outcome) ||
      (message.command_evidence || []).some((v) => v !== "sent");
    if (p.a === "scene_go") {
      if (Array.isArray(message.skipped_off) && message.skipped_off.length) {
        safePublish({ skippedOff: message.skipped_off });
      } else if (message.ok && !uncertain) {
        safePublish({ skippedOff: [] });
      }
    }
    if (isSupersededSliderReply(p.a, message)) {
      p.resolve({ ...message, superseded: true });
      if (publishErr) throw publishErr;
      return;
    }
    try {
      if (!message.ok || uncertain) this.invalidateRequest(message.request_id);
      else this.markAckedRequest(message.request_id);
    } catch (err) {
      if (!publishErr) publishErr = err;
    }
    if (!message.ok || uncertain) {
      const code = message.code ?? message.reason?.code ?? (message.conflict ? "plan_revision" : undefined) ??
        (message.outcome === "unknown" || (message.command_evidence || []).includes("unknown") ? "command_unknown"
          : message.outcome === "partial" ? "command_partial" : undefined);
      const error = new BridgeError({ ...message, code });
      safePublish({ error, feedback: null });
      p.reject(error);
    } else {
      if (["plan_editing", "edit_begin", "edit_end", "highlight_ping", "scene_flash_ping"].includes(p.a)) {
        p.resolve(message);
        if (publishErr) throw publishErr;
        return;
      }
      safePublish({
        feedback: {
          a: message.a,
          text: "Обработка мостом завершена; состояние — по readback",
        },
        error: null,
      });
      p.resolve(message);
    }
    if (publishErr) throw publishErr;
  }
  nextFlashToken() {
    return `${this.prefix}:flash:${++this.flashSerial}`;
  }
  setGroupMaster(id, v) {
    return this.action({ a: "group_master_set", id, v });
  }
  resetGroupMasters() {
    return this.action({ a: "group_masters_reset" });
  }
  saveDeskPages(pages, configRevision) {
    return this.action({ a: "desk_pages_save", pages, config_revision: configRevision });
  }
  setScenePage(id, pageId) {
    return this.action({ a: "scene_page_set", id, page_id: pageId });
  }
  action(action) {
    const blocked = this.blockReason(action.a);
    if (blocked) return Promise.reject(new BridgeError(blocked));
    const request = {
      ...action,
      request_id: `${this.prefix}:${++this.serial}`,
      config_revision: action.config_revision ?? this.state.config?.revision,
      blackout_epoch: this.state.status.blackout_epoch,
    };
    if (action.a === "blackout" && action.target === undefined)
      request.target = this.state.status?.blackout?.phase === "active" ? "restore" : "blackout";
    const categories = this.state.status.readiness?.actions;
    const planBound = !["show_open_plan", "show_bind", "show_new"].includes(action.a) &&
      (Object.hasOwn(categories?.light || {}, action.a) ||
        Object.hasOwn(categories?.plan || {}, action.a) || ["clear", "undo"].includes(action.a));
    const keys = {dim:["dim"],color:action.w != null ? ["rgb","w"] : ["rgb"],aim:["pan","tilt"],jog:["pan","tilt"],zoom:["zoom"],focus:["focus"],strobe:["strobe"]}[action.a];
    const liveMeta = this.state.values_meta?.live;
    const liveTtlMs = Math.max(6000, Math.round((this.state.status?.dmx_ttl || 6) * 1000));
    const receiptAt = this.receipts.values_meta.get("live")?.at;
    const liveFresh = deskOnline(this.state.status, this.socket) &&
      liveMeta?.freshness === "fresh" && liveMeta.source === deskSource(this.state.status) &&
      (receiptAt == null || Date.now() - receiptAt <= liveTtlMs);
    const useLiveFor = (id, key) => action.a === "color" && Number(action.fade) > 0 &&
      liveFresh && this.state.live?.[id]?.[key] != null;
    const liveColorKeys = keys
      ? this.state.selected.flatMap((id) => keys.filter((key) => useLiveFor(id, key)).map((key) => `sent:${id}:${key}`))
      : [];
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => {
        this.pending.delete(request.request_id);
        this.invalidateRequest(request.request_id);
        if (action.a === "blackout") this.publish({ blackoutPending: false });
        const error = new BridgeError({ code: "command_unknown", outcome: "unknown" });
        this.publish({ error });
        reject(error);
      }, 45000);
      this.pending.set(request.request_id, {
        a: action.a,
        planBound,
        liveColorKeys: liveColorKeys.length ? liveColorKeys : undefined,
        resolve,
        reject,
        timer,
      });
      if (action.a === "blackout") this.publish({ blackoutPending: true });
      try {
        this.socket.send(JSON.stringify(request));
        if (action.a === "master") this.publish({masterEvidence:{value:action.v,quality:"pending"}});
        if (action.a === "bpm_set" && typeof action.bpm === "number") this.publish({bpm: action.bpm});
        if (keys) {
          const history = this.staleHistory(false);
          for (const id of this.state.selected) for (const key of keys) {
            if (useLiveFor(id, key)) {
              const prior = history[id]?.[key];
              if (prior?.quality === "pending") {
                history[id][key] = {
                  value: this.state.live?.[id]?.[key] ?? prior.value,
                  quality: "last",
                };
              }
              continue;
            }
            let value = key === "rgb" ? [action.r,action.g,action.b] : action[key] ?? action.v;
            if (action.a === "jog") {
              const prior=history[id]?.[key],spec=this.state.config?.attrs?.[key];
              const f=this.state.config?.fixtures?.find(f=>f.id===id);
              let delta=Math.round(action[key]*100)/100;
              if (!delta) continue;
              // Match backend per-fixture inversion and optional mirror, without constructing MA2 commands.
              const ordered=this.state.config.fixtures.filter(f=>this.state.selected.includes(f.id)).sort((a,b)=>(a.x??.5)-(b.x??.5)||a.id-b.id);
              const mirror=key==="pan" && action.mirror===true && ordered.slice(0,Math.floor(ordered.length/2)).some(f=>f.id===id);
              if ((f?.[`flip_${key}`]===true) !== mirror) delta=-delta;
              if (!spec || !(spec.max > spec.min)) continue;
              const base = typeof prior?.value === "number" ? prior.value : 50;
              value=Math.max(0,Math.min(100,base+delta*100/(spec.max-spec.min)));
            }
            if (action.a === "aim" && action[key] != null) {
              const spec = this.state.config.attrs?.[key];
              value = spec ? (action[key]-spec.min)/(spec.max-spec.min)*100 : undefined;
            }
            if (value !== undefined) history[id] = {...history[id],[key]:{value,quality:"pending",sentAt:Date.now(),basisAt:action.a === "jog" ? (history[id]?.[key]?.basisAt ?? Date.now()) : Date.now(),requestId:request.request_id,intent:action.a === "jog" ? "jog" : "absolute",confirmedAt:action.a === "jog" ? history[id]?.[key]?.confirmedAt : undefined}};
          }
          const dimSent = action.a === "dim"
            ? { value: action.v, selectionSerial: this.selectionSerial }
            : this.state.dimSent;
          this.publish({history, dimSent});
        }
      } catch (e) {
        clearTimeout(timer);
        this.pending.delete(request.request_id);
        this.invalidateRequest(request.request_id);
        if (action.a === "blackout") this.publish({ blackoutPending: false });
        reject(e);
      }
    });
  }
  forgetSelection() {
    ++this.selectionSerial;
    this.needsSelectionSync = false;
    this.selectionSyncPromise = null;
    this.publish({ selected: [], selecting: false });
  }
  async syncSelection(ids = this.state.selected, serial = this.selectionSerial) {
    const a = ids.length ? "select_fixtures" : "clear";
    const request = this.action(ids.length ? { a, ids } : { a });
    this.selectionSyncPromise = request;
    try {
      await request;
      if (serial === this.selectionSerial) this.needsSelectionSync = false;
    } catch (e) {
      if (serial === this.selectionSerial) this.needsSelectionSync = true;
      throw e;
    } finally {
      if (this.selectionSyncPromise === request) this.selectionSyncPromise = null;
    }
  }
  async select(ids, { confirm = false } = {}) {
    const fixtures = this.state.config?.fixtures;
    const next = [...new Set(ids)].filter(
      (id) => !fixtures || fixtures.some((f) => f.id === id && !f.missing),
    );
    const serial = ++this.selectionSerial;
    this.selectionSyncPromise = null;
    const a = next.length ? "select_fixtures" : "clear";
    const blocked = this.blockReason(a);
    if (confirm && !blocked) {
      this.publish({ selecting: true });
      try {
        await this.syncSelection(next, serial);
        if (serial === this.selectionSerial) this.publish({ selected: next });
      } finally {
        if (serial === this.selectionSerial) this.publish({ selecting: false });
      }
      return;
    }
    this.needsSelectionSync = blocked !== null;
    this.publish({ selected: next, selecting: false });
    if (blocked) return;
    await this.syncSelection(next, serial);
  }
  async control(action, validate) {
    const blocked = this.blockReason(action.a);
    if (blocked) throw new BridgeError(blocked);
    const ids = this.state.selected;
    const serial = this.selectionSerial;
    const context = this.context;
    const revision = this.state.config?.revision;
    const checkContext = () => {
      if (this.selectionSerial !== serial || this.context !== context ||
          this.state.config?.revision !== revision || (validate && !validate()))
        throw new BridgeError(issue("selection_pending"));
    };
    if (!ids.length) throw new BridgeError(issue("selection_pending"));
    if (this.selectionSyncPromise) {
      await this.selectionSyncPromise;
      checkContext();
    }
    if (this.needsSelectionSync) {
      await this.syncSelection(ids, serial);
    }
    checkContext();
    return this.action(action);
  }
  expireEvidence(now = Date.now()) {
    const patch = {};
    if (isArtNetDriver(this.state.status) && this.state.connected && this.lastMessageAt != null) {
      const age = now - this.lastMessageAt;
      if (age >= 6500) {
        patch.connectionStale = true;
        patch.staleAgeSec = Math.floor(age / 1000);
        patch.bridgePhase = "bridge_stalled";
        if (age >= 7000 && this.socket?.readyState === 1) this.socket.close();
      }
    }
    const liveTtlMs = Math.max(6000, Math.round((this.state.status?.dmx_ttl || 6) * 1000));
    const pendingTtlMs = Math.max(8000, liveTtlMs);
    for (const key of ["values_meta", "running_meta"]) {
      let changed = false;
      const next = { ...this.state[key] };
      for (const [id, meta] of Object.entries(next)) {
        if (key === "values_meta" && (id === "live_at" || id === "live_age")) continue;
        const ttlMs = key === "values_meta" && id === "live" ? liveTtlMs : 6000;
        if (
          meta?.freshness === "fresh" &&
          now - (this.receipts[key].get(id)?.at ?? now) > ttlMs
        ) {
          next[id] = { ...meta, freshness: "stale" };
          changed = true;
        }
      }
      if (changed) patch[key] = next;
    }
    const history=this.staleHistory(false);
    let expired=false;
    for(const attrs of Object.values(history)) for(const entry of Object.values(attrs)) {
      if(entry.quality==="confirmed" && now-(entry.confirmedAt??now)>liveTtlMs){entry.quality="last";expired=true;}
      if(entry.quality==="pending" && now-(entry.sentAt??now)>pendingTtlMs){entry.quality="unconfirmed";expired=true;}
    }
    if (Object.keys(patch).length || expired) {
      patch.history = history;
      patch.masterEvidence = {...this.state.masterEvidence, quality:this.state.masterEvidence.value == null ? "unknown" : "last"};
      this.publish(patch);
    }
  }
  newObservation(key,meta,value) {
    const token = JSON.stringify([meta?.updated_at ?? null,value]);
    const old=this.observations.get(key);
    if (old?.token === token || (meta?.updated_at != null && old?.updated_at != null && meta.updated_at < old.updated_at)) return false;
    this.observations.set(key,{token,updated_at:meta?.updated_at});
    return true;
  }
  staleHistory(stale = true) {
    return Object.fromEntries(Object.entries(this.state.history || {}).map(([id,attrs]) => [id,
      Object.fromEntries(Object.entries(attrs).map(([key,entry]) => [key,{...entry, quality:stale ? (["pending","unconfirmed"].includes(entry.quality) ? "unconfirmed" : "last") : entry.quality}]))]));
  }
  markAckedRequest(requestId) {
    const history = this.staleHistory(false);
    let changed = false;
    const ackAt = Date.now();
    const ackReadbackAt = this.lastReadbackAt;
    for (const attrs of Object.values(history))
      for (const entry of Object.values(attrs))
        if (entry.requestId === requestId && entry.quality === "pending") {
          entry.ackAt = ackAt;
          entry.ackReadbackAt = ackReadbackAt;
          changed = true;
        }
    if (changed) this.publish({ history });
  }
  invalidateRequest(requestId) {
    const history=this.staleHistory(false);
    for(const attrs of Object.values(history)) for(const entry of Object.values(attrs))
      if(entry.requestId===requestId && entry.quality==="pending") entry.quality="unconfirmed";
    this.publish({history});
  }
  report(error) {
    if (error instanceof PlanChangedError) return;
    this.publish({ error: error instanceof BridgeError ? error : new BridgeError(error) });
  }
}
export const bridge = new BridgeClient();

export function deskBankCount(total, size = 8) { return Math.max(1, Math.ceil(Math.max(0, total) / Math.max(1, size))); }
export function sliceDeskBank(items, bankIndex, size = 8) {
  size = Math.max(1, Math.floor(size));
  const index = Math.max(0, Math.min(deskBankCount(items.length, size) - 1, Math.floor(bankIndex) || 0));
  return Array.from({ length: size }, (_, i) => items[index * size + i] ?? null);
}

export function reorderSceneIds(allScenes, visibleIds, sceneId, delta) {
  const index = visibleIds.indexOf(sceneId);
  const neighbor = index + delta;
  if (index < 0 || !Number.isInteger(delta) || neighbor < 0 || neighbor >= visibleIds.length || neighbor === index) return null;
  const ids = allScenes.map((scene) => scene.id);
  const a = ids.indexOf(sceneId), b = ids.indexOf(visibleIds[neighbor]);
  if (a < 0 || b < 0) return null;
  [ids[a], ids[b]] = [ids[b], ids[a]];
  return ids;
}
