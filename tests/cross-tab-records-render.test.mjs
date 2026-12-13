// Межвкладочная правка записей (аудит 2026-12-13): событие storage с ключом
// 'youplanner.records' обязано не только сбросить кэш записей, но и обновить
// то, что показывает видимый экран. Раньше перерисовка случалась лишь потому,
// что тот же обмен писал ещё и ключи qaza; при правке только records экран
// оставался со старыми ячейками до следующего действия пользователя.
//
// Сценарий — две vm-песочницы над общим localStorage (схема
// tests/cross-tab-storage.test.mjs). Наблюдаемый признак — снимок главного
// экрана (mainSnapshot): по нему main-table решает, какие ячейки переписать.

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { loadApp } from './helpers/load-app.mjs';

const RECORDS_KEY = 'youplanner.records';

function sharedStorage() {
  const storage = new Map();
  return {
    getItem: (key) => (storage.has(key) ? storage.get(key) : null),
    setItem: (key, value) => { storage.set(key, String(value)); },
    removeItem: (key) => { storage.delete(key); },
    clear: () => storage.clear(),
    get length() { return storage.size; },
    key: (i) => {
      const keys = Array.from(storage.keys());
      return Number.isInteger(i) && i >= 0 && i < keys.length ? keys[i] : null;
    },
  };
}

function loadTab(storage) {
  const app = loadApp();
  app.sandbox.localStorage = storage;
  app.sandbox.setInterval = () => 0;
  app.sandbox.setTimeout = () => 0;
  app.sandbox.requestAnimationFrame = () => 0;
  const handlers = {};
  app.sandbox.window.addEventListener = (type, fn) => {
    (handlers[type] = handlers[type] || []).push(fn);
  };
  return { app: app, handlers: handlers };
}

test('storage-событие records обновляет экран второй вкладки', () => {
  const storage = sharedStorage();

  // Привычка в общем хранилище: без неё таблице нечего показывать.
  storage.setItem('youplanner.habits', JSON.stringify([
    { id: 'h1', name: 'Тест', type: 'boolean' },
  ]));

  // Вкладка B открыта первой: её снимок экрана построен без отметки.
  const b = loadTab(storage);
  b.app.context.init();
  assert.ok(Array.isArray(b.handlers.storage) && b.handlers.storage.length > 0,
    'storage-слушатель не зарегистрирован при init');

  const today = b.app.run('toISODate(new Date())');
  const cellKey = today + '|h1';
  assert.equal(b.app.run('mainSnapshot.cells[' + JSON.stringify(cellKey) + ']'), null,
    'в снимке B до правки не должно быть отметки');

  // Вкладка A (другое окно) ставит отметку.
  const a = loadTab(storage);
  a.app.run('setRecord("' + today + '", "h1", 1)');
  assert.deepEqual(JSON.parse(storage.getItem(RECORDS_KEY)), { [today]: { h1: 1 } });

  // Событие storage из вкладки A: изменился только ключ записей.
  b.handlers.storage.forEach((fn) => fn({ key: RECORDS_KEY, newValue: '{}' }));

  assert.equal(b.app.run('mainSnapshot.cells[' + JSON.stringify(cellKey) + ']'), JSON.stringify([1, null]),
    'правка records из другой вкладки не попала в снимок экрана');
});

test('storage-событие чужого ключа не трогает снимок экрана', () => {
  const storage = sharedStorage();
  const b = loadTab(storage);
  b.app.context.init();

  const before = b.app.run('mainSnapshot');
  b.handlers.storage.forEach((fn) => fn({ key: 'youplanner.assistant.api.key', newValue: 'x' }));

  assert.equal(b.app.run('mainSnapshot'), before,
    'посторонний ключ не должен вызывать перерисовку');
});
