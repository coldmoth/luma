import { test } from 'node:test';
import assert from 'node:assert/strict';
import { BridgeClient, isSupersededSliderReply, sceneLaunchAction, groupPlaybackScenes, reorderSceneIds } from '../src/client.mjs';
import { en, ru } from '../src/messages.mjs';

test('layers and chasers toggle and scenes are grouped in playback order', () => {
  assert.equal(sceneLaunchAction({kind:'layer'}, true), 'scene_off');
  assert.equal(sceneLaunchAction({kind:'layer'}, null), 'scene_go');
  assert.equal(sceneLaunchAction({kind:'chaser'}, true), 'scene_off');
  assert.equal(sceneLaunchAction({kind:'chaser'}, false), 'scene_go');
  assert.equal(sceneLaunchAction({kind:'chaser'}, null), 'scene_go');
  assert.equal(sceneLaunchAction({}, true), 'scene_go');
  assert.deepEqual(groupPlaybackScenes([{kind:'chaser'}, {}, {kind:'layer'}, {kind:'flash'}]).map(g => g.kind), ['scene','layer','flash','chaser']);
});
test('fader snapshots merge and clear on disconnect and plan change', () => {
  const client = new BridgeClient();
  client.receive({faders:{a:20}}); client.receive({faders:{b:30}});
  assert.deepEqual(client.state.faders, {a:20,b:30});
  client.disconnected(); assert.deepEqual(client.state.faders, {});
  client.receive({config:{show:'a', fixtures:[]}, faders:{a:10}});
  client.receive({config:{show:'b', fixtures:[]}});
  assert.deepEqual(client.state.faders, {});
});
test('playback translations exist in both languages', () => {
  for (const key of ['scenes.kindLayer','scenes.faders','scenes.faderLabel','inspector.pinTab','inspector.unpinTab']) for (const lang of [en,ru]) assert.ok(lang[key]);
});

test('desk banks clamp and pad eight channels', async () => {
  const { deskBankCount, sliceDeskBank } = await import('../src/client.mjs');
  assert.equal(deskBankCount(0), 1);
  assert.equal(deskBankCount(9), 2);
  assert.deepEqual(sliceDeskBank([1, 2, 3], 9), [1, 2, 3, null, null, null, null, null]);
  assert.deepEqual(sliceDeskBank(Array.from({length: 9}, (_, i) => i), 1), [8, null, null, null, null, null, null, null]);
});
test('desk translations exist', async () => {
  const { en, ru } = await import('../src/messages.mjs');
  for (const key of ['scenes.viewLabel', 'scenes.viewCards', 'scenes.viewDesk', 'scenes.bank', 'scenes.emptyChannel', 'scenes.stopAll']) {
    assert.ok(en[key]); assert.ok(ru[key]);
  }
});

test('superseded slider replies do not publish an error or reject', async () => {
  const client = new BridgeClient();
  const sent = [];
  client.socket = { readyState: 1, send(raw) { sent.push(JSON.parse(raw)); } };
  client.publish({
    bridgePhase: 'connected',
    status: {
      mock: true,
      ma2: 'logged_in',
      readiness: {
        connection: 'authenticated',
        show: { state: 'matched', name: 'Mock show' },
        actions: { light: { scene_fader: null, scene_go: null } },
      },
    },
    config: { revision: 'r1', fixtures: [], scenes: [{ id: 's1', exec: '1.1' }] },
  });

  const p1 = client.action({ a: 'scene_fader', id: 's1', v: 40 });
  const req1 = sent.at(-1);
  client.receive({
    request_id: req1.request_id,
    a: 'scene_fader',
    ok: false,
    outcome: 'failed',
    command_evidence: [],
    err: 'заменено более новым значением до отправки',
  });
  const res1 = await p1;
  assert.equal(res1.superseded, true);
  assert.equal(client.state.error, null);

  // Real errors or non-slider actions must still surface an error.
  assert.equal(
    isSupersededSliderReply('scene_go', { ok: false, outcome: 'failed', command_evidence: [], err: 'заменено более новым значением до отправки' }),
    false,
  );
  assert.equal(
    isSupersededSliderReply('scene_fader', { ok: false, outcome: 'failed', command_evidence: ['error'], err: 'заменено более новым значением до отправки' }),
    false,
  );
  const p2 = client.action({ a: 'scene_fader', id: 's1', v: 50 });
  const req2 = sent.at(-1);
  client.receive({
    request_id: req2.request_id,
    a: 'scene_fader',
    ok: false,
    outcome: 'failed',
    command_evidence: ['error'],
    err: 'Error #14',
  });
  await assert.rejects(p2);
  assert.ok(client.state.error);
});

test('reorder visible scenes in full order', () => {
 const all = Array.from({length: 10}, (_, id) => ({id}));
 assert.deepEqual(reorderSceneIds(all, all.map(x => x.id), 0, 1).slice(0, 3), [1, 0, 2]);
 assert.deepEqual(reorderSceneIds(all, all.map(x => x.id), 7, 1).slice(7, 9), [8, 7]);
 assert.deepEqual(reorderSceneIds(all, [1, 4], 1, 1).slice(0, 5), [0, 4, 2, 3, 1]);
 assert.equal(reorderSceneIds(all, [1, 4], 1, -1), null);
 for (const key of ['scenes.reorder','scenes.moveLeft','scenes.moveRight','scenes.colorTag','scenes.colorAuto','scenes.kindLabel']) for (const lang of [en, ru]) assert.ok(lang[key]);
});
