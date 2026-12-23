// №15 (сверка CODE_AUDIT_2026-12-16, строка 15): archiveHistories игнорирует
// отказ saveArchive. Цитата аудита — js/data/archive.js:320-321 в координатах
// отчёта; в текущем дереве это блок `if (changed) { saveArchive(archive);
// bus.emit('data:changed'); }`.
//
// Контракт: сводки уходят в хранилище ТОЛЬКО если запись их удалась. Иначе
// детализация уже срезана из разделов (её записи прошли), а сводок нет —
// при следующем успехе месяцы задвоятся, а сейчас данные потеряны молча.
// Отказ saveArchive обязан отменить весь проход: changed=false, без
// data:changed, без записи архива.

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { loadApp } from './helpers/load-app.mjs';

const NOW = new Date(2026, 9, 31); // граница детализации — 2025-11-01

function seed(sandbox, sleepOnly) {
  const seedData = {
    'youplanner.sleep': JSON.stringify({
      version: 4, bed: '23:30', fall: 15, wake: '06:00', actualWake: '06:00',
      sleepMin: 375, realWake: null, realSleepMin: null, excluded: false,
      history: [
        { date: '2024-09-05', bed: '23:30', fall: 15, wake: '06:00', actualWake: '06:00', sleepMin: 375, realWake: '05:30', realSleepMin: 345 },
        { date: '2026-10-20', bed: '23:30', fall: 15, wake: '06:00', actualWake: '06:00', sleepMin: 375 },
      ],
    }),
  };
  if (!sleepOnly) {
    Object.assign(seedData, {
      'youplanner.qaza.fast': JSON.stringify({
        version: 1, remaining: 2,
        history: [
          { date: '2024-09-05', count: 3, source: 'done' },
          { date: '2026-10-01', count: 1, source: 'done' },
        ],
      }),
      'youplanner.records': JSON.stringify({
        '2024-09-05': { h1: true },
        '2026-10-20': { h2: true },
      }),
    });
  }
  const keys = Object.keys(seedData);
  for (let i = 0; i < keys.length; i++) sandbox.localStorage.setItem(keys[i], seedData[keys[i]]);
}

test('№15: отказ saveArchive — проход отменяется, детали не «сводятся в никуда»', () => {
  const app = loadApp();
  seed(app.sandbox);
  app.run("globalThis.__changed = 0;");
  app.run("bus.on('data:changed', function () { globalThis.__changed++; });");

  // Все срезы удачно пишутся, но ARCHIVE_KEY — под отказом квоты
  const original = app.sandbox.localStorage.setItem;
  app.sandbox.localStorage.setItem = function (key, value) {
    if (key === 'youplanner.archive') {
      const error = new Error('QuotaExceededError');
      error.name = 'QuotaExceededError';
      throw error;
    }
    return original.call(this, key, value);
  };

  const changed = app.context.archiveHistories(NOW);

  assert.equal(changed, false,
    'отказ saveArchive не учитывался: changed=true при невостребованных сводках');
  assert.equal(app.sandbox.localStorage.getItem('youplanner.archive'), null,
    'архив всё равно не записался — но изменённые разделы остались срезанными');
  assert.equal(app.run('globalThis.__changed'), 0,
    'data:changed эмититься не должен — наверх ушёл бы PUT с потерянными месяцами');

  // Детализация осталась ЦЕЛИком: следующий проход снова увидит полный месяц
  const sleep = JSON.parse(app.sandbox.localStorage.getItem('youplanner.sleep'));
  assert.deepEqual(sleep.history.map(e => e.date), ['2024-09-05', '2026-10-20'],
    'история сна срезана «в никуда»: сводки её не приняли');
  const records = JSON.parse(app.sandbox.localStorage.getItem('youplanner.records'));
  assert.deepEqual(Object.keys(records).sort(), ['2024-09-05', '2026-10-20'].sort(),
    'записи срезаны «в никуда»');
});

test('№15: после восстановления квоты проход завершается и не удваивает сводку', () => {
  const app = loadApp();
  seed(app.sandbox, true); // только сон — единственный срез
  const original = app.sandbox.localStorage.setItem;
  let failing = true;
  app.sandbox.localStorage.setItem = function (key, value) {
    if (failing && key === 'youplanner.archive') {
      const error = new Error('QuotaExceededError');
      error.name = 'QuotaExceededError';
      throw error;
    }
    return original.call(this, key, value);
  };

  assert.equal(app.context.archiveHistories(NOW), false);

  failing = false;
  assert.equal(app.context.archiveHistories(NOW), true,
    'после восстановления квоты проход обязан завершиться успешно');
  const archive = JSON.parse(app.sandbox.localStorage.getItem('youplanner.archive'));
  assert.deepEqual(archive.sleep.months['2024-09'], { days: 1, totalMin: 345, excluded: 0 });
  const sleep = JSON.parse(app.sandbox.localStorage.getItem('youplanner.sleep'));
  assert.deepEqual(sleep.history.map(e => e.date), ['2026-10-20']);
});