// Старт приложения не должен переписывать qaza, если хранилище уже содержит
// нормализованное состояние (аудит 2026-12-13). loadQaza() на каждом старте
// вызывал saveQaza под saveNormalized: сериализация всего раздела, запись в
// localStorage и событие data:changed — даже когда нормализация ничего не
// меняла. На слабом устройстве это лишняя работа при каждом открытии.
//
// Инвариант, который нельзя потерять: если состояние действительно требует
// нормализации (например, в истории остались вчерашние записи), раздел обязан
// быть переписан — иначе стек отмены растёт бесконечно.

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { loadApp } from './helpers/load-app.mjs';

const QAZA_KEY = 'youplanner.qaza';

function trackWrites(app) {
  const base = app.sandbox.localStorage;
  const writes = [];
  app.sandbox.localStorage = {
    getItem: (key) => base.getItem(key),
    setItem: (key, value) => { writes.push(key); base.setItem(key, value); },
    removeItem: (key) => base.removeItem(key),
    clear: () => base.clear(),
    get length() { return base.length; },
    key: (i) => base.key(i),
  };
  return writes;
}

test('повторное чтение нормализованного qaza не пишет раздел и не шлёт data:changed', () => {
  const app = loadApp();
  const writes = trackWrites(app);

  // Первый старт: ключа нет, дефолт пишется — это ожидаемо.
  app.run('loadQaza()');
  assert.ok(writes.indexOf(QAZA_KEY) !== -1, 'первый старт обязан записать дефолт');

  writes.length = 0;
  app.run('globalThis.__changed = 0; bus.on("data:changed", function () { globalThis.__changed++; });');

  app.run('loadQaza()');

  assert.deepEqual(writes, [], 'старт переписал уже нормализованный раздел qaza');
  assert.equal(app.context.__changed, 0, 'старт без изменений не должен слать data:changed');
});

test('старт переписывает qaza, когда нормализация меняет данные', () => {
  const app = loadApp();
  const writes = trackWrites(app);

  app.run('loadQaza()');

  // Вчерашняя запись в истории: loadQaza обязан обрезать её до сегодня.
  const raw = JSON.parse(app.sandbox.localStorage.getItem(QAZA_KEY));
  raw.history = [{ date: '2020-01-01', namaz: 'fajr', source: 'manual' }];
  app.sandbox.localStorage.setItem(QAZA_KEY, JSON.stringify(raw));

  writes.length = 0;
  const qaza = app.run('loadQaza()');

  assert.ok(writes.indexOf(QAZA_KEY) !== -1,
    'изменённые при нормализации данные должны попасть в хранилище');
  assert.equal(qaza.history.length, 0, 'вчерашние записи стека отмены обрезаются');
});
