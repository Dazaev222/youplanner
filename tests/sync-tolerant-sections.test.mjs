import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mergeCloudIntoLocal } from '../js/sync/merge.js';
import { loadApp } from './helpers/load-app.mjs';
import { habit } from './helpers/fixtures.mjs';

const LOCAL_TS = 1000;
const CLOUD_TS = 5000;

function localWithDeletedHabit() {
  return {
    habits: [habit({ id: 'hX', name: 'Удалённая привычка' })],
    records: {}, qaza: null, prayer: {}, fast: null,
    qazaLog: null, sleep: null, schedule: null, archive: null,
    tombstones: { hX: 9000 },
  };
}

function emptyCloud() {
  return { updatedAt: CLOUD_TS, habits: [], records: {}, tombstones: {} };
}

test('пустой облачный список применяет локальное надгробие и не возвращает привычку', () => {
  const merged = mergeCloudIntoLocal(localWithDeletedHabit(), emptyCloud(), {
    localTs: LOCAL_TS, pendingSections: {},
  });
  assert.deepEqual(merged.habits, []);
  assert.deepEqual(merged.tombstones, { hX: 9000 });
});

test('applyCloudData с пустым habits не снимает надгробие', () => {
  const app = loadApp();
  app.sandbox.localStorage.setItem('youplanner.habits', JSON.stringify([
    habit({ id: 'hX', name: 'Удалённая привычка' }),
  ]));
  app.sandbox.localStorage.setItem('youplanner.tombstones', JSON.stringify({ hX: 9000 }));
  const applied = app.context.applyCloudData(emptyCloud(), CLOUD_TS);
  assert.equal(applied, true);
  assert.deepEqual(JSON.parse(app.sandbox.localStorage.getItem('youplanner.habits')), []);
  assert.deepEqual(JSON.parse(app.sandbox.localStorage.getItem('youplanner.tombstones')), { hX: 9000 });
});

test('непустой облачный список сохраняет обычный сценарий', () => {
  const app = loadApp();
  const applied = app.context.applyCloudData(
    { ...emptyCloud(), habits: [habit({ id: 'hX' })] }, CLOUD_TS,
  );
  assert.equal(applied, true);
  assert.deepEqual(JSON.parse(app.sandbox.localStorage.getItem('youplanner.habits')).map((h) => h.id), ['hX']);
});

test('пустое облако не сеет дефолты после ранее удалённых привычек', () => {
  const app = loadApp();
  app.sandbox.localStorage.setItem('youplanner.habits', JSON.stringify([]));
  app.sandbox.localStorage.setItem('youplanner.habits.initialized', '1');
  app.sandbox.localStorage.setItem('youplanner.tombstones', JSON.stringify({ hX: 9000 }));
  app.context.settleHabitsAfterSync({ reachable: true, serverEmpty: true });
  assert.deepEqual(JSON.parse(app.sandbox.localStorage.getItem('youplanner.habits')), []);
});

test('первый подтверждённо пустой запуск сохраняет прежний засев дефолтов', () => {
  const app = loadApp();
  app.context.settleHabitsAfterSync({ reachable: true, serverEmpty: true });
  assert.ok(app.context.loadHabits().length > 0);
});
