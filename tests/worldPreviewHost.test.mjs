import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { test } from 'node:test';
import {
  createWorldHostAdapter,
  projectWorldQuest,
  subscribeWorldQuest,
  WORLD_QUEST_IDS,
} from '../frontend/src/utils/world/previewHost.mjs';

const quest = (id) =>
  JSON.parse(
    readFileSync(
      new URL(
        '../frontend/src/pages/quests/json/' + id + '.json',
        import.meta.url
      )
    )
  );
const welcome = quest(WORLD_QUEST_IDS[0]);
const solar = quest(WORLD_QUEST_IDS[1]);
const smartPlug = 'a5395e29-1862-4eb7-8517-5d161635e032';
const battery = 'cfe87611-623a-45b0-9243-422cd8a73a16';
function source(initial) {
  let value = initial;
  const observers = new Set();
  return {
    subscribe(fn) {
      observers.add(fn);
      fn(value);
      return () => observers.delete(fn);
    },
    emit(next) {
      value = next;
      for (const fn of observers) fn(value);
    },
    size: () => observers.size,
  };
}

test('projection copies only known authorized canonical values and has no mutator', () => {
  const raw = {
    quests: { [welcome.id]: { stepId: 'start', secret: 'private' } },
    inventory: { [smartPlug]: 1, [battery]: 2, unrelated: 42 },
    settings: { apiKey: 'secret' },
  };
  const snapshot = projectWorldQuest(raw, welcome);
  assert.deepEqual(snapshot, {
    schemaVersion: 1,
    questId: welcome.id,
    status: 'available',
    dialogueStepId: 'start',
    items: [
      {
        itemId: smartPlug,
        assetId: 'smart-plug',
        count: 1,
        placement: 'unresolved',
      },
    ],
  });
  assert.equal(Object.isFrozen(snapshot.items[0]), true);
  raw.inventory[smartPlug] = 4;
  assert.equal(snapshot.items[0].count, 1);
  assert.doesNotMatch(
    JSON.stringify(snapshot),
    /secret|private|unrelated|apiKey/
  );
  assert.throws(
    () => projectWorldQuest(raw, { id: 'custom/quest' }),
    /Unsupported/
  );
});

test('locked quest suppresses counts and dialogue even on inconsistent imported save', () => {
  const raw = {
    quests: { [solar.id]: { finished: true, stepId: 'start' } },
    inventory: { [battery]: 1 },
  };
  assert.equal(projectWorldQuest(raw, solar).status, 'locked');
  assert.deepEqual(projectWorldQuest(raw, solar).items, []);
  assert.equal(projectWorldQuest(raw, solar).dialogueStepId, null);
});

test('two mounts receive initial and fresh snapshots independently, ignore irrelevant changes and dispose safely', () => {
  const initial = { quests: {}, inventory: {} };
  const store = source(initial);
  const a = [],
    b = [];
  const stopA = subscribeWorldQuest({
    source: store,
    quest: welcome,
    onSnapshot: (x) => a.push(x),
  });
  const stopB = subscribeWorldQuest({
    source: store,
    quest: solar,
    onSnapshot: (x) => b.push(x),
  });
  assert.equal(store.size(), 2);
  assert.deepEqual([a[0].revision, b[0].revision], [1, 1]);
  store.emit({ ...initial, settings: { irrelevant: true } });
  assert.deepEqual([a.length, b.length], [1, 1]);
  const updated = {
    quests: { [welcome.id]: { finished: true } },
    inventory: { [smartPlug]: 1, [battery]: 2 },
  };
  store.emit(updated);
  assert.equal(a[1].status, 'completed');
  assert.equal(b[1].status, 'available');
  assert.equal(b[1].items[0].count, 2);
  stopA();
  stopA();
  store.emit(initial); // reset or save switch, not an old cached projection
  assert.equal(a.length, 2);
  assert.equal(b[2].status, 'locked');
  assert.deepEqual(b[2].items, []);
  stopB();
  assert.equal(store.size(), 0);
});

test('reject prototype-sourced, nonfinite and zero item values; never invent placement identity', () => {
  const inv = Object.create({ [smartPlug]: 10 });
  for (const count of [undefined, 0, -1, Infinity, NaN, '2']) {
    if (count !== undefined) inv[smartPlug] = count;
    assert.deepEqual(projectWorldQuest({ inventory: inv }, welcome).items, []);
  }
  const snapshot = projectWorldQuest(
    { quests: { [welcome.id]: { stepId: 'forged' } } },
    welcome
  );
  assert.equal(snapshot.dialogueStepId, null);
});

test('client adapter delivers synchronous immutable snapshots and rotates opaque sessions', () => {
  const store = source({ quests: {}, inventory: {} });
  let epoch = 0;
  let session = 0;
  const snapshots = [];
  const adapter = createWorldHostAdapter({
    source: store,
    quest: welcome,
    mode: 'quest-preview',
    readEpoch: () => epoch,
    createSessionId: () => `opaque-${++session}`,
  });
  assert.deepEqual(Object.keys(adapter), ['subscribe']);
  assert.throws(
    () => adapter.subscribe(() => {}, { questId: solar.id }),
    /not authorized/
  );
  const stop = adapter.subscribe((value) => snapshots.push(value), {
    questId: welcome.id,
  });
  assert.equal(snapshots.length, 1);
  assert.equal(snapshots[0].sessionId, 'opaque-1');
  assert.equal(snapshots[0].revision, 1);
  assert.equal(snapshots[0].scene, undefined);
  store.emit({
    quests: {},
    inventory: { [smartPlug]: 1 },
    github: { token: 'private' },
  });
  assert.equal(snapshots[1].revision, 2);
  assert.equal(snapshots[1].items[0].itemId, smartPlug);
  assert.doesNotMatch(JSON.stringify(snapshots), /private|token/);
  epoch++;
  store.emit({ quests: {}, inventory: {} });
  assert.equal(snapshots[2].sessionId, 'opaque-2');
  assert.equal(snapshots[2].revision, 1);
  assert.deepEqual(snapshots[2].items, []);
  stop();
  stop();
  store.emit({ quests: {}, inventory: { [smartPlug]: 2 } });
  assert.equal(snapshots.length, 3);
  assert.equal(store.size(), 0);
});

test('immersive scene is explicitly read-only and restricted to welcome, independent of rewards', () => {
  const store = source({ quests: {}, inventory: {} });
  const config = {
    source: store,
    mode: 'immersive-preview',
    readEpoch: () => 0,
    createSessionId: () => 'opaque',
  };
  assert.throws(
    () => createWorldHostAdapter({ ...config, quest: solar }),
    /welcome homestead/
  );
  const snapshots = [];
  const adapter = createWorldHostAdapter({ ...config, quest: welcome });
  const unsubscribe = adapter.subscribe((x) => snapshots.push(x), {
    questId: welcome.id,
  });
  assert.deepEqual(snapshots[0].scene, {
    homesteadAllowed: true,
    revealOcean: false,
    openDoors: [],
  });
  store.emit({
    quests: { [welcome.id]: { finished: true } },
    inventory: { [smartPlug]: 1 },
    scene: { revealOcean: true, openDoors: ['fake'] },
  });
  assert.deepEqual(snapshots[1].scene, snapshots[0].scene);
  unsubscribe();
});

test('host renews the selected projection before the upstream retired-session limit', () => {
  const store = source({ quests: {}, inventory: {} });
  let epoch = 0;
  let nextSession = 0;
  let renewals = 0;
  const adapter = createWorldHostAdapter({
    source: store,
    quest: welcome,
    mode: 'quest-preview',
    readEpoch: () => epoch,
    createSessionId: () => `opaque-${++nextSession}`,
    onSessionLimit: () => renewals++,
  });
  const stop = adapter.subscribe(() => {}, { questId: welcome.id });
  for (let i = 0; i < 30; i++) {
    epoch++;
    store.emit({ quests: {}, inventory: {} });
  }
  assert.equal(renewals, 0);
  epoch++;
  store.emit({ quests: {}, inventory: {} });
  assert.equal(renewals, 1);
  stop();
});

test('unavailable secure session identity fails before registering canonical subscription', () => {
  const store = source({ quests: {}, inventory: {} });
  const adapter = createWorldHostAdapter({
    source: store,
    quest: welcome,
    mode: 'quest-preview',
    readEpoch: () => 0,
    createSessionId: () => {
      throw new Error('secure RNG unavailable');
    },
  });
  assert.throws(
    () => adapter.subscribe(() => {}, { questId: welcome.id }),
    /secure RNG/
  );
  assert.equal(store.size(), 0);
});
