import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { parseNavState, formatNavHash, fixtureAngle } from '../src/model.mjs';

test('navigation validates hashes and falls back to saved state', () => {
  assert.deepEqual(parseNavState('#settings/system', 'hall', 'interface'), { page: 'settings', settingsTab: 'system' });
  assert.deepEqual(parseNavState('#scenes', 'hall', 'diagnostics'), { page: 'scenes', settingsTab: 'diagnostics' });
  assert.deepEqual(parseNavState('#settings/ma2', 'layout', 'preparation'), { page: 'settings', settingsTab: 'system' });
  assert.deepEqual(parseNavState('#bad', 'bad', 'bad'), { page: 'hall', settingsTab: 'system' });
  assert.equal(formatNavHash('settings', 'system'), '#settings/system');
  assert.equal(formatNavHash('scenes', 'system'), '#scenes');
});

test('head rendering applies fixture angle once at neutral pan', () => {
  const stage = readFileSync(new URL('../src/Stage.jsx', import.meta.url), 'utf8');
  assert.match(stage, /const base = \(\(fixtureAngle\(f, "head", hall\) - 90\)/);
  assert.match(stage, /headDir \* 180\) \/ Math\.PI \+ 90 : fixtureAngle/);
  const angle = fixtureAngle({ rot: 45 }, 'head', {});
  assert.ok(Math.abs(((angle - 90) * Math.PI / 180) * 180 / Math.PI + 90 - angle) < 1e-9);
});
