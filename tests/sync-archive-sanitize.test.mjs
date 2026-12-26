// №46: integration — applyCloudData через архивный раздел.
// Раньше archive-раздел отвергался ЦЕЛИКОМ при одном битом месяце (строгий
// validCloudArchive → validate вернул false → continue): серверные сводки не
// применялись, локальный архив оставался старым без единого сигнала. Теперь
// sanitizeCloudArchive фильтрует битое молча, валидные месяцы попадают в
// хранилище (emptyWins:'always' — раздел применяется всегда, даже пустой).

import assert from 'assert';
import { test } from 'node:test';
import { loadApp } from './helpers/load-app.mjs';
import { habit } from './helpers/fixtures.mjs';
import { ARCHIVE_KEY } from '../js/data/archive.js';
import { STORAGE_KEYS } from '../js/data/storage.js';
import { mergeCloudIntoLocal } from '../js/sync/merge.js';

const ARCHIVE_TS = 9000;

// Минимальный снимок: archive обязателен к проверке, остальные разделы валидны
// и непусты — так stage гарантированно собирается и пишет архив последним.
function snapshotWithArchive(archive) {
  return {
    updatedAt: ARCHIVE_TS,
    habits: [habit()],
    records: { '2026-12-25': { h1: true } },
    qaza: { version: 3, cursor: 0, remaining: { fajr: 4, zuhr: 4, asr: 4, maghrib: 4, isha: 4 }, history: [] },
    prayer: { lat: 43.38, lng: 45.83, madhhab: 'shafi', method: 'dum-chr' },
    fast: { version: 1, remaining: 3, history: [] },
    qazaLog: { version: 1, since: '2026-12-01', entries: [] },
    sleep: { version: 4, bed: '23:30', fall: 15, wake: '06:00', actualWake: '06:00', sleepMin: 375, realWake: '06:00', realSleepMin: 375, excluded: false, history: [] },
    schedule: { weekday: [], weekend: [], fasting: [], physical: [] },
    archive: archive,
  };
}

function fetchFor(snapshot) {
  const server = () => Promise.resolve({ ok: true, status: 200, json: () => Promise.resolve(snapshot) });
  return server;
}

test('applyCloudData: битый месяц не топит весь архив — валидный переживает', () => {
  const snapshot = snapshotWithArchive({
    version: 1,
    sleep: { months: { '2026-11': { days: 30, totalMin: 13000 } } },
    fast: { months: { 'broken!': { x: 1 }, '2026-11': { done: 12, added: 3 } }, since: '2026-11-01' },
    qaza: { months: { '2026-11': { done: 90 } } },
    records: { months: { '2026-11': { days: 28, habits: {} } } },
  });
  const app = loadApp({ fetchImpl: fetchFor(snapshot) });

  // Локальный архив до обмена — другой, чтобы применять было что менять.
  app.sandbox.localStorage.setItem(ARCHIVE_KEY, JSON.stringify({
    version: 1,
    sleep: { months: { '2026-01': { days: 31 } } },
    fast: { months: {} },
    qaza: { months: {} },
    records: { months: {} },
  }));

  const applied = app.context.applyCloudData(snapshot, ARCHIVE_TS);

  assert.equal(applied, true, 'снимок должен примениться');
  const stored = JSON.parse(app.sandbox.localStorage.getItem(ARCHIVE_KEY));
  assert.deepStrictEqual(Object.keys(stored.sleep.months), ['2026-11'],
    'валидный месяц сна пережил битых соседей');
  assert.deepStrictEqual(Object.keys(stored.fast.months), ['2026-11'],
    'битый ключ месяца отфильтрован, валидный сохранён');
  assert.equal(stored.fast.since, '2026-11-01');
});

test('applyCloudData: чужой version архива по-прежнему отвергает раздел целиком', () => {
  const snapshot = snapshotWithArchive({
    version: 999,
    sleep: { months: { '2026-11': { days: 30 } } },
    fast: { months: {} },
    qaza: { months: {} },
    records: { months: {} },
  });
  const app = loadApp({ fetchImpl: fetchFor(snapshot) });
  app.sandbox.localStorage.setItem(ARCHIVE_KEY, JSON.stringify({
    version: 1,
    sleep: { months: { '2026-01': { days: 31 } } },
    fast: { months: {} },
    qaza: { months: {} },
    records: { months: {} },
  }));

  app.context.applyCloudData(snapshot, ARCHIVE_TS);

  const stored = JSON.parse(app.sandbox.localStorage.getItem(ARCHIVE_KEY));
  assert.deepStrictEqual(Object.keys(stored.sleep.months), ['2026-01'],
    'архив чужой версии не должен затирать локальный');
});

// №46: merge-path — sanitize в merge.js до mergeArchive.
// Без санитизации битый ключ месяца попадает в merged.archive и может отравить
// PUT (loadArchive фильтрует при чтении, но mergeMonthsPart слепляет всё).
test('mergeCloudIntoLocal: битый месяц облака не контаминирует результат слияния', () => {
  // Локальный архив: только валидные месяцы.
  const local = {
    habits: [habit()],
    archive: {
      version: 1,
      sleep: { months: { '2026-10': { days: 31, totalMin: 14000 } } },
      fast: { months: { '2026-10': { done: 15, added: 7 } }, since: '2026-10-01' },
      qaza: { months: { '2026-10': { done: 60 } } },
      records: { months: { '2026-10': { days: 30, habits: {} } } },
    },
    updatedAt: 8000,
  };

  // Облачный архив: один валидный, один битый (ключ не парсится как YYYY-MM).
  const cloud = {
    habits: [habit()],
    archive: {
      version: 1,
      sleep: { months: { '2026-11': { days: 30, totalMin: 13000 }, 'broken!': { x: 1 } } },
      fast: { months: { '2026-11': { done: 12, added: 3 } }, since: '2026-11-01' },
      qaza: { months: { '2026-11': { done: 90 }, '@@': { y: 2 } } },
      records: { months: { '2026-11': { days: 28, habits: {} } } },
    },
    updatedAt: 9000,
  };

  // mergeCloudIntoLocal должен санитизировать cloud.archive перед mergeArchive.
  const merged = mergeCloudIntoLocal(local, cloud);

  // Проверка: битые ключи не попадают в результат.
  const keysSleep = Object.keys(merged.archive.sleep.months);
  assert.ok(keysSleep.includes('2026-11'), 'валидный сон из облака пережил битого соседа');
  assert.ok(!keysSleep.includes('broken!'), 'битый ключ сна отфильтрован в merge');

  const keysQaza = Object.keys(merged.archive.qaza.months);
  assert.ok(keysQaza.includes('2026-11'), 'валидный каза из облака пережил битого соседа');
  assert.ok(!keysQaza.includes('@@'), 'битый ключ казы отфильтрован в merge');

  // fast.since: merge берёт МИНИМУМ из local/cloud; локальный раньше — он и wins.
  assert.equal(merged.archive.fast.since, '2026-10-01');
});