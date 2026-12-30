export const STROBE_MIN_HZ = 1;
export const STROBE_MAX_HZ = 20;

export function strobePercentToHz(percent) {
  if (!Number.isFinite(percent) || percent <= 0) return 0;
  return Math.max(STROBE_MIN_HZ, Math.min(STROBE_MAX_HZ, Math.round(percent / 5)));
}

export function strobeHzToPercent(hz) {
  if (!Number.isFinite(hz) || hz <= 0) return 0;
  return Math.round(Math.max(STROBE_MIN_HZ, Math.min(STROBE_MAX_HZ, hz)) * 5);
}

export function strobeFlashFactor(hz, nowMs, duty = 0.35) {
  if (!hz || hz <= 0) return 1;
  const phase = ((nowMs / 1000) * hz) % 1;
  return phase < duty ? 1 : 0.06;
}

export function formatStrobeHz(hz, offLabel, hzUnit) {
  if (hz == null) return "—";
  if (hz <= 0) return offLabel;
  return `${hz} ${hzUnit}`;
}
