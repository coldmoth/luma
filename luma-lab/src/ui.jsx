import React, { useEffect, useRef, useState } from "react";
import { Button } from "@astryxdesign/core/Button";
import { Dialog, DialogHeader } from "@astryxdesign/core/Dialog";
import { EmptyState } from "@astryxdesign/core/EmptyState";
import { Collapsible } from "@astryxdesign/core/Collapsible";
import { InternationalizationProvider } from "@astryxdesign/core/i18n";
import { StatusDot } from "@astryxdesign/core/StatusDot";
import { Icon } from "./Icons.jsx";
import { useLanguage } from "./Language.jsx";
import { errorDetails } from "./errors.mjs";

const EVIDENCE_VARIANT = {
  confirmed: "success",
  pending: "warning",
  unconfirmed: "warning",
  last: "accent",
  unknown: "neutral",
};

export function EvidenceDot({ evidence = "unknown", label, className = "" }) {
  const { t } = useLanguage();
  const text = label || t(`evidence.${evidence}`);
  return (
    <span className={`evidence-dot ${evidence} ${className}`.trim()} title={text}>
      <StatusDot
        variant={EVIDENCE_VARIANT[evidence] || "neutral"}
        label={text}
        tooltip={text}
        isPulsing={evidence === "pending"}
      />
    </span>
  );
}
export function useStored(key, initial) {
  const [value, set] = useState(() => {
    try {
      return JSON.parse(localStorage.getItem(`luma.${key}`)) ?? initial;
    } catch {
      return initial;
    }
  });
  function update(next) {
    set((v) => {
      const n = typeof next === "function" ? next(v) : next;
      try {
        localStorage.setItem(`luma.${key}`, JSON.stringify(n));
      } catch {}
      return n;
    });
  }
  return [value, update];
}
export function Action({
  children,
  onClick,
  disabled,
  variant = "secondary",
  className = "",
  ...props
}) {
  return (
    <Button
      className={`ax-btn ${className}`}
      variant={variant}
      size="sm"
      isDisabled={disabled}
      onClick={onClick}
      {...props}
    >
      <span className="button-content">{children}</span>
    </Button>
  );
}
const RANGE_KEYS = new Set([
  "ArrowLeft", "ArrowRight", "ArrowUp", "ArrowDown", "Home", "End", "PageUp", "PageDown",
]);

export function Range({
  label,
  value,
  min = 0,
  max = 100,
  step = 1,
  suffix = "%",
  formatValue,
  disabled,
  onCommit,
  evidence,
  title,
  inputRef,
  showCaption = true,
  keyboardBasis,
  live = 0,
}) {
  const { t } = useLanguage();
  const [draft, setDraft] = useState(null);
  const draftRef = useRef(null);
  const dragging = useRef(false);
  const keyBasis = useRef(null);
  const lastLiveSent = useRef({ at: 0, value: null });
  const liveTimer = useRef(null);
  const onCommitRef = useRef(onCommit);
  onCommitRef.current = onCommit;
  const disabledRef = useRef(disabled);
  disabledRef.current = disabled;

  const setDraftVal = (v) => {
    draftRef.current = v;
    setDraft(v);
  };

  useEffect(() => {
    if (!dragging.current) setDraftVal(null);
  }, [value, min, max, disabled]);

  const flushCommit = (basis = null) => {
    dragging.current = false;
    if (liveTimer.current) {
      clearTimeout(liveTimer.current);
      liveTimer.current = null;
    }
    const v = draftRef.current;
    if (v !== null && !disabledRef.current) {
      if (!live || lastLiveSent.current.value !== v) {
        onCommitRef.current(v, basis);
      }
      lastLiveSent.current = { at: 0, value: null };
      setDraftVal(null);
    } else {
      lastLiveSent.current = { at: 0, value: null };
    }
  };

  useEffect(() => {
    const handleWindowUp = () => {
      if (dragging.current) flushCommit();
    };
    const handleWindowCancel = () => {
      if (dragging.current) {
        dragging.current = false;
        if (liveTimer.current) {
          clearTimeout(liveTimer.current);
          liveTimer.current = null;
        }
        lastLiveSent.current = { at: 0, value: null };
        setDraftVal(null);
      }
    };
    window.addEventListener("pointerup", handleWindowUp);
    window.addEventListener("pointercancel", handleWindowCancel);
    return () => {
      window.removeEventListener("pointerup", handleWindowUp);
      window.removeEventListener("pointercancel", handleWindowCancel);
      if (liveTimer.current) clearTimeout(liveTimer.current);
    };
  }, [live]);

  const known = typeof value === "number",
    n = draft ?? (known ? value : min === 0 ? 0 : (min + max) / 2);
  const text =
    draft !== null || known
      ? formatValue?.(n) ?? `${t("shell.number", { value: Math.round(n * 10) / 10 })}${suffix}`
      : value === "mixed"
        ? t("common.mixed")
        : formatValue?.(null) ?? "—";

  const scheduleLive = (nextVal) => {
    if (!live || !dragging.current || disabledRef.current) return;
    const now = Date.now();
    const wait = live - (now - lastLiveSent.current.at);
    if (wait <= 0) {
      lastLiveSent.current = { at: now, value: nextVal };
      onCommitRef.current(nextVal, null);
    } else if (!liveTimer.current) {
      liveTimer.current = setTimeout(() => {
        liveTimer.current = null;
        if (!dragging.current || disabledRef.current) return;
        const latest = draftRef.current;
        if (latest !== null && latest !== lastLiveSent.current.value) {
          lastLiveSent.current = { at: Date.now(), value: latest };
          onCommitRef.current(latest, null);
        }
      }, wait);
    }
  };

  return (
    <label className={`range-field ${disabled ? "disabled" : ""}`} title={title}>
      {showCaption && <span className="field-top">
        <span>{label}</span>
        <span className="field-value-group">
          <output>{text}</output>
          {evidence && <EvidenceDot evidence={evidence} />}
        </span>
      </span>}
      <input
        ref={inputRef}
        aria-label={label}
        type="range"
        min={min}
        max={max}
        step={step}
        value={n}
        aria-valuetext={known || draft !== null || value === "mixed" ? text : t("common.unknownValue")}
        data-unknown={!known && draft === null}
        disabled={disabled}
        style={{ "--progress": `${((n - min) / (max - min)) * 100}%` }}
        onPointerDown={(e) => {
          keyBasis.current = null;
          lastLiveSent.current = { at: 0, value: null };
          setDraftVal(null);
          dragging.current = true;
          try { e.currentTarget.setPointerCapture?.(e.pointerId); } catch {}
        }}
        onChange={(e) => {
          const nextVal = Number(e.target.value);
          setDraftVal(nextVal);
          scheduleLive(nextVal);
        }}
        onPointerUp={() => {
          if (dragging.current) flushCommit();
        }}
        onKeyDown={(e) => {
          if (!keyboardBasis || !RANGE_KEYS.has(e.key)) return;
          const basis = keyboardBasis();
          if (!dragging.current && basis !== null && keyBasis.current === null && !e.repeat)
            keyBasis.current = basis;
          if (dragging.current || basis === null || keyBasis.current !== basis)
            e.preventDefault();
        }}
        onKeyUp={(e) => {
          if (!RANGE_KEYS.has(e.key) || (keyboardBasis && dragging.current)) return;
          const basis = keyBasis.current;
          keyBasis.current = null;
          if (!keyboardBasis || (basis !== null && keyboardBasis() === basis)) flushCommit(basis);
          else setDraftVal(null);
        }}
        onPointerCancel={() => {
          dragging.current = false;
          if (liveTimer.current) { clearTimeout(liveTimer.current); liveTimer.current = null; }
          lastLiveSent.current = { at: 0, value: null };
          setDraftVal(null);
        }}
        onBlur={() => {
          if (!dragging.current) {
            keyBasis.current = null;
            setDraftVal(null);
          }
        }}
      />
    </label>
  );
}
export function Modal({ title, onClose, children }) {
  const { t, language } = useLanguage();
  const onOpenChange = (open) => { if (!open) onClose(); };
  return <InternationalizationProvider locale={language} overrides={{ "@astryx.dialog.close": t("common.close") }}>
    <Dialog isOpen onOpenChange={onOpenChange} width={560} purpose="info">
      <DialogHeader title={title} onOpenChange={onOpenChange} hasDivider />
      <div className="modal-body">{children}</div>
    </Dialog>
  </InternationalizationProvider>;
}
export function Empty({ title, children }) {
  return <EmptyState title={title} description={typeof children === "string" ? children : undefined} icon={<Icon name="layers" size={32} />} actions={typeof children === "string" ? undefined : children} />;
}

export function ErrorDetails({ error }) {
  const { t } = useLanguage();
  const details = errorDetails(error);
  if (!details) return null;
  return (
    <Collapsible trigger={t("common.technicalDetails")} defaultIsOpen={false}>
      <pre style={{ whiteSpace: "pre-wrap", overflowWrap: "anywhere" }}>{JSON.stringify(details, null, 2)}</pre>
    </Collapsible>
  );
}
