import assert from "node:assert/strict";
import { test } from "node:test";
import {
  formatStrobeHz,
  STROBE_MAX_HZ,
  STROBE_MIN_HZ,
  strobeFlashFactor,
  strobeHzToPercent,
  strobePercentToHz,
} from "../src/strobe.mjs";

test("strobe percentages round to whole Hz and clamp to the supported range", () => {
  for (const value of [null, undefined, NaN, Infinity, -Infinity, -1, 0, "10"]) {
    assert.equal(strobePercentToHz(value), 0);
  }
  for (const [percent, hz] of [[0.1, 1], [1, 1], [5, 1], [7.49, 1], [7.5, 2], [10, 2], [100, 20], [110, 20]]) {
    assert.equal(strobePercentToHz(percent), hz);
  }
});

test("strobe frequencies round-trip through the percentage protocol", () => {
  for (const value of [null, undefined, NaN, Infinity, -Infinity, -1, 0, "10"]) {
    assert.equal(strobeHzToPercent(value), 0);
  }
  assert.equal(strobeHzToPercent(0.1), 5);
  assert.equal(strobeHzToPercent(1.5), 8);
  assert.equal(strobeHzToPercent(21), 100);
  for (let hz = STROBE_MIN_HZ; hz <= STROBE_MAX_HZ; hz += 1) {
    assert.equal(strobeHzToPercent(hz), hz * 5);
    assert.equal(strobePercentToHz(strobeHzToPercent(hz)), hz);
  }
});

test("strobe flash follows the period and duty cycle while retaining a dim phase", () => {
  assert.equal(strobeFlashFactor(0, 900), 1);
  assert.equal(strobeFlashFactor(-1, 900), 1);
  assert.equal(strobeFlashFactor(1, 349), 1);
  assert.equal(strobeFlashFactor(1, 350), 0.06);
  assert.equal(strobeFlashFactor(1, 999), 0.06);
  assert.equal(strobeFlashFactor(1, 1000), 1);
  assert.equal(strobeFlashFactor(20, 17), 1);
  assert.equal(strobeFlashFactor(20, 18), 0.06);
  assert.equal(strobeFlashFactor(20, 50), 1);
  assert.equal(strobeFlashFactor(1, 249, 0.25), 1);
  assert.equal(strobeFlashFactor(1, 250, 0.25), 0.06);
});

test("strobe label distinguishes missing values, off, and a localized frequency", () => {
  assert.equal(formatStrobeHz(null, "Выкл", "Гц"), "—");
  assert.equal(formatStrobeHz(undefined, "Off", "Hz"), "—");
  assert.equal(formatStrobeHz(0, "Выкл", "Гц"), "Выкл");
  assert.equal(formatStrobeHz(-1, "Off", "Hz"), "Off");
  assert.equal(formatStrobeHz(1, "Выкл", "Гц"), "1 Гц");
  assert.equal(formatStrobeHz(20, "Off", "Hz"), "20 Hz");
});
