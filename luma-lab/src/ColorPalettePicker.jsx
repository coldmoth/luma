import React, { useEffect, useRef, useState, useSyncExternalStore } from "react";
import { Button } from "@astryxdesign/core/Button";
import { Popover } from "@astryxdesign/core/Popover";
import { DEFAULT_COLOR_SWATCHES } from "./chaserPatterns.mjs";
import { useLanguage } from "./Language.jsx";
import { clamp, hexToHSV, hexToRGB, hsvToHex, rgbToHex } from "./model.mjs";
import "./color-picker.css";

const MAX_SHOW_COLORS = 24;
const STORAGE_KEY = "luma.savedColors";
const MIGRATION_KEY = "luma.savedColorsMigrated";
const SAVE_ACTION = "custom_colors_save";
const DEFAULT_HEX = "#aa87ff";
const stores = new WeakMap();
const fallbackBridge = {};

function normalizeHex(value) {
  if (typeof value !== "string") return null;
  const hex = value.trim().toLowerCase();
  return /^#?[0-9a-f]{6}$/.test(hex) ? `#${hex.replace(/^#/, "")}` : null;
}

export function normalizeShowColors(values) {
  if (!Array.isArray(values)) return [];
  return [...new Set(values.map(normalizeHex).filter(Boolean))].slice(0, MAX_SHOW_COLORS);
}

function readLocalColors() {
  try {
    const saved = localStorage.getItem(STORAGE_KEY) ?? localStorage.getItem("savedColors");
    return normalizeShowColors(JSON.parse(saved));
  } catch {
    return [];
  }
}

function localColorsMigrated() {
  try {
    return localStorage.getItem(MIGRATION_KEY) === "true";
  } catch {
    return false;
  }
}

function getStore(bridge) {
  if (!stores.has(bridge)) {
    const listeners = new Set();
    let snapshot = { local: readLocalColors(), edit: null };
    stores.set(bridge, {
      migrationAttempted: localColorsMigrated(),
      read: () => snapshot,
      subscribe(listener) {
        listeners.add(listener);
        return () => listeners.delete(listener);
      },
      update(changes) {
        snapshot = { ...snapshot, ...changes };
        for (const listener of listeners) listener();
      },
    });
  }
  return stores.get(bridge);
}

export function useShowColors(state, bridge = fallbackBridge) {
  const store = getStore(bridge);
  const { local, edit } = useSyncExternalStore(store.subscribe, store.read, store.read);
  const configured = state?.config?.custom_colors;
  const server = configured === undefined ? null : normalizeShowColors(configured);
  const base = server?.join(",") ?? null;
  const show = state?.config?.show;
  const supportsSave = typeof bridge.action === "function" && typeof bridge.blockReason === "function" &&
    !bridge.blockReason(SAVE_ACTION);

  function currentColors(snapshot) {
    const current = snapshot.edit;
    if (current && current.show === show && (current.pending || current.base === base)) {
      return current.colors;
    }
    return server ?? snapshot.local;
  }

  async function saveRemote(next) {
    const previous = store.read().edit;
    const pending = { show, base, colors: next, pending: true };
    store.update({ edit: pending });
    try {
      await bridge.action({ a: SAVE_ACTION, colors: next });
      try {
        localStorage.setItem(MIGRATION_KEY, "true");
      } catch {}
      if (store.read().edit === pending) store.update({ edit: { ...pending, pending: false } });
    } catch (error) {
      if (store.read().edit === pending) store.update({ edit: previous });
      bridge.report?.(error);
    }
  }

  const syncedLocalKey = useRef(null);

  useEffect(() => {
    if (edit && (edit.show !== show || (!edit.pending && edit.base !== base))) {
      if (store.read().edit === edit) store.update({ edit: null });
      return;
    }
    if (supportsSave && edit?.local && !edit.pending && edit.show === show && edit.base === base) {
      const key = `${show ?? ""}|${base ?? ""}|${edit.colors.join(",")}`;
      if (syncedLocalKey.current !== key) {
        syncedLocalKey.current = key;
        store.migrationAttempted = true;
        void saveRemote(edit.colors);
      }
      return;
    }
    if (!supportsSave || base || !local.length || store.read().edit || store.migrationAttempted) return;
    store.migrationAttempted = true;
    void saveRemote(local);
  }, [store, edit, show, base, local, supportsSave]);

  function updateColor(value, remove) {
    const hex = normalizeHex(value);
    const snapshot = store.read();
    if (!hex || snapshot.edit?.pending) return;
    const previous = currentColors(snapshot);
    const exists = previous.includes(hex);
    if (remove ? !exists : exists || previous.length >= MAX_SHOW_COLORS) return;
    const next = remove ? previous.filter((color) => color !== hex) : [...previous, hex];
    if (supportsSave) {
      store.migrationAttempted = true;
      void saveRemote(next);
      return;
    }
    try {
      localStorage.setItem(STORAGE_KEY, JSON.stringify(next));
    } catch {}
    store.update({ local: next, edit: server ? { show, base, colors: next, local: true } : null });
  }

  return {
    colors: currentColors({ local, edit }),
    canSave: !edit?.pending,
    addColor: (hex) => updateColor(hex, false),
    removeColor: (hex) => updateColor(hex, true),
  };
}

export function ColorWheel({ hex, disabled, onChange, onCommit, className = "" }) {
  const { t } = useLanguage();
  const pointer = useRef(null);
  const [hue, saturation] = hexToHSV(normalizeHex(hex) ?? DEFAULT_HEX);
  const angle = hue * Math.PI / 180;

  function pick(event, commit = false) {
    const rect = event.currentTarget.getBoundingClientRect();
    const x = event.clientX - rect.left - rect.width / 2;
    const y = event.clientY - rect.top - rect.height / 2;
    const h = (Math.atan2(y, x) * 180 / Math.PI + 360) % 360;
    const s = clamp(Math.hypot(x, y) / (rect.width / 2) * 100);
    const color = hsvToHex(h, s, 100);
    onChange(color);
    if (commit) onCommit?.(color);
  }

  return (
    <div
      className={`color-wheel ${className} ${disabled ? "disabled" : ""}`}
      role="group"
      aria-label={t("inspector.colorWheel")}
      aria-disabled={disabled}
      onPointerDown={(event) => {
        if (disabled || pointer.current !== null || event.button !== 0) return;
        event.currentTarget.setPointerCapture(event.pointerId);
        pointer.current = event.pointerId;
        pick(event);
      }}
      onPointerMove={(event) => {
        if (!disabled && pointer.current === event.pointerId) pick(event);
      }}
      onPointerUp={(event) => {
        if (pointer.current !== event.pointerId) return;
        pointer.current = null;
        if (!disabled) pick(event, true);
      }}
      onLostPointerCapture={(event) => {
        if (pointer.current === event.pointerId) pointer.current = null;
      }}
    >
      <span style={{
        left: `calc(50% - 5px + ${Math.cos(angle) * saturation * 0.46}%)`,
        top: `calc(50% - 5px + ${Math.sin(angle) * saturation * 0.46}%)`,
      }} />
    </div>
  );
}

function colorChoice(hex, { id = hex, label = hex.toUpperCase(), rgb = hexToRGB(hex), custom = false } = {}) {
  return { hex, rgb, label, id, custom };
}

export function ColorPalettePicker({
  state, bridge, swatches = DEFAULT_COLOR_SWATCHES, selectedRgb, selectedHex,
  disabled = false, addDisabled = false, onPick, showLabels = false, compact = false,
}) {
  const { t } = useLanguage();
  const { colors, canSave, addColor, removeColor } = useShowColors(state, bridge);
  const selected = normalizeHex(selectedHex) ?? (selectedRgb ? rgbToHex(selectedRgb) : null);
  const [open, setOpen] = useState(false);
  const [editing, setEditing] = useState(false);
  const [draft, setDraft] = useState(DEFAULT_HEX);
  const hex = normalizeHex(draft);
  const pickDisabled = disabled || addDisabled;
  const standard = swatches.map((swatch) => {
    const color = typeof swatch === "string" ? normalizeHex(swatch) : rgbToHex(swatch.rgb);
    return color && colorChoice(color, typeof swatch === "string" ? {} : {
      ...swatch,
      label: DEFAULT_COLOR_SWATCHES.includes(swatch) ? t(`chaser.swatch.${swatch.id}`) : swatch.label,
    });
  }).filter(Boolean);

  function swatchButton(color) {
    return (
      <button type="button" className="show-color-choice" aria-label={color.label} title={color.label}
        aria-pressed={selected === color.hex} disabled={pickDisabled} onClick={() => onPick(color)}>
        <span className="show-color-dot" style={{ backgroundColor: color.hex }} />
        {showLabels && <span>{color.label}</span>}
      </button>
    );
  }

  function choose(save) {
    if (!hex || pickDisabled) return;
    if (save) addColor(hex);
    onPick(colorChoice(hex, { custom: true }));
    setOpen(false);
  }

  return (
    <div className={`show-color-picker${compact ? " is-compact" : ""}`}>
      {standard.length > 0 && <div role="group" aria-label={t("colorPalette.standard")}>
        <small>{t("colorPalette.standard")}</small>
        <div className="show-color-row">
          {standard.map((color) => <React.Fragment key={color.id}>{swatchButton(color)}</React.Fragment>)}
        </div>
      </div>}
      <div role="group" aria-label={t("colorPalette.mine")}>
        <div className="show-color-heading">
          <small>{t("colorPalette.mine")}</small>
          {colors.length > 0 && (
            <button type="button" className="show-color-manage" disabled={disabled}
              aria-pressed={editing} onClick={() => setEditing(!editing)}>
              {t(editing ? "colorPalette.done" : "colorPalette.manage")}
            </button>
          )}
        </div>
        <div className="show-color-row">
          {colors.map((saved) => (
            <div className="show-color-saved" key={saved}>
              {swatchButton(colorChoice(saved, { custom: true }))}
              {editing && (
                <button type="button" className="show-color-remove" disabled={disabled || !canSave}
                  aria-label={t("colorPalette.remove", { color: saved.toUpperCase() })}
                  onClick={() => removeColor(saved)}>×</button>
              )}
            </div>
          ))}
          <Popover isOpen={open && !pickDisabled}
            onOpenChange={(next) => {
              if (next) setDraft(selected ?? DEFAULT_HEX);
              setOpen(next);
            }}
            isEnabled={!pickDisabled} placement="below" alignment="start" presentation="popover"
            padding={3} width={260} label={t("colorPalette.custom")}
            content={open && !pickDisabled && (
              <div className="show-color-popover">
                <ColorWheel hex={hex} onChange={setDraft} className="show-color-wheel" />
                <label className="show-color-entry">
                  <span className="show-color-dot" aria-hidden="true" style={{ backgroundColor: hex ?? "transparent" }} />
                  HEX
                  <input value={draft.toUpperCase()} placeholder="#RRGGBB" maxLength={7} spellCheck={false}
                    onChange={(event) => setDraft(event.target.value)} />
                </label>
                <Button type="button" label={t("colorPalette.savePick")} variant="primary" size="sm"
                  isDisabled={!hex || !canSave || (colors.length >= MAX_SHOW_COLORS && !colors.includes(hex))}
                  onClick={() => choose(true)} />
                <Button type="button" label={t("colorPalette.pick")} variant="secondary" size="sm"
                  isDisabled={!hex} onClick={() => choose(false)} />
              </div>
            )}>
            <button type="button" className="show-color-plus" aria-label={t("colorPalette.custom")}
              title={t("colorPalette.custom")} disabled={pickDisabled}>+</button>
          </Popover>
        </div>
      </div>
    </div>
  );
}
