import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { test } from 'node:test';
import {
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
