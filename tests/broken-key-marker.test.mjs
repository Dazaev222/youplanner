// Тесты признака «ключ битый» у записей и каза (аудит 2026-12-16, №48:
// js/data/records.js — loadRecords, js/data/qaza.js — loadQaza).
//
// Дефект: нечитаемый ключ раздела читался как «пусто», а первая же локальная
// запись перезаписывала его частичными данными. По самому ключу после этого
// поломку уже не увидеть, и корневой PUT унёс бы на сервер только новую
// отметку вместо всей истории (восстановление — js/sync/sync.js, syncBody).
//
// Решение владельца (20.12.2026): ключ-маркер в localStorage с исходным битым
// значением как есть. Живёт до восстановления раздела из серверного снимка:
// локальная запись и перезагрузка страницы его не сбрасывают. Попутно:
// массив вместо объекта у каза — тоже битое значение: прежде copyQaza разбирал
// его в нули, и loadQaza записывал нули поверх ключа.
//
// RED на коде без фикса: тесты «массив» (записываются нули); остальные на
// старом коде падают на отсутствии маркера.

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { loadApp } from './helpers/load-app.mjs';

const RECORDS_BROKEN_KEY = 'youplanner.records.broken';
const QAZA_BROKEN_KEY = 'youplanner.qaza.broken';

function recordsKey(app) {
  return app.run('STORAGE_KEYS.records');
}

function qazaKey(app) {
  return app.run('QAZA_STORAGE_KEY');
}

// «Перезагрузка страницы»: свежая песочница с той же панелью хранилища
function reloadPage(previous) {
  const next = loadApp();
  const dump = previous.sandbox.localStorage._dump();
  for (const key of Object.keys(dump)) {
    next.sandbox.localStorage.setItem(key, dump[key]);
  }
  return next;
}

test('№48: битый ключ records отмечается маркером, исходное значение хранится рядом', () => {
  const app = loadApp();
  const storage = app.sandbox.localStorage;
  storage.setItem(recordsKey(app), '{битый json');

  assert.deepEqual(JSON.parse(JSON.stringify(app.context.loadRecords())), {});
  assert.equal(app.context.recordsKeyBroken(), true, 'битый ключ не отмечен маркером');
  assert.equal(storage.getItem(RECORDS_BROKEN_KEY), '{битый json',
    'маркер обязан хранить исходное битое значение как есть');
  assert.equal(storage.getItem(recordsKey(app)), '{битый json',
    'чтение не должно писать в битый ключ');
});

test('№48: не-объект в ключе records — тоже битое значение', () => {
  const app = loadApp();
  const storage = app.sandbox.localStorage;
  storage.setItem(recordsKey(app), '["массив"]');

  assert.deepEqual(JSON.parse(JSON.stringify(app.context.loadRecords())), {});
  assert.equal(app.context.recordsKeyBroken(), true);
  assert.equal(storage.getItem(RECORDS_BROKEN_KEY), '["массив"]');
});

test('№48: локальная запись и перезагрузка страницы маркер records не сбрасывают', () => {
  const first = loadApp();
  first.sandbox.localStorage.setItem(recordsKey(first), '{битый json');
  first.context.loadRecords();

  // Отметка перезаписывает ключ частичными данными — маркер обязан выжить:
  // именно после него PUT уносил бы одну новую отметку вместо истории
  assert.equal(first.context.setRecord('2026-12-20', 'h1', true), true);
  assert.equal(first.sandbox.localStorage.getItem(recordsKey(first)), '{"2026-12-20":{"h1":true}}');
  assert.equal(first.context.recordsKeyBroken(), true,
    'локальная запись сбросила маркер — восстановление уже не отличить битый ключ от целого');

  const second = reloadPage(first);
  assert.equal(second.context.recordsKeyBroken(), true,
    'перезагрузка страницы стёрла маркер');

  second.context.recordsClearBroken();
  assert.equal(second.context.recordsKeyBroken(), false);
  assert.equal(second.sandbox.localStorage.getItem(RECORDS_BROKEN_KEY), null,
    'снятие маркера не удалило битое значение из хранилища');
});

test('№48: целый или отсутствующий ключ records маркер не ставит', () => {
  const app = loadApp();
  const storage = app.sandbox.localStorage;
  assert.deepEqual(JSON.parse(JSON.stringify(app.context.loadRecords())), {});
  assert.equal(app.context.recordsKeyBroken(), false, 'первый запуск принят за поломку');

  storage.setItem(recordsKey(app), '{"2026-12-20":{"h1":true}}');
  app.context.invalidateRecordsCache();
  assert.deepEqual(JSON.parse(JSON.stringify(app.context.loadRecords())), { '2026-12-20': { h1: true } });
  assert.equal(app.context.recordsKeyBroken(), false, 'целый ключ принят за поломку');
  assert.equal(storage.getItem(RECORDS_BROKEN_KEY), null);
});

test('№48: массив в ключе каза — битое значение, нули не записываются', () => {
  const app = loadApp();
  const storage = app.sandbox.localStorage;
  storage.setItem(qazaKey(app), '["не", "объект"]');

  const qaza = app.context.loadQaza();

  assert.equal(qaza.remaining.fajr, 305, 'при битом ключе чтение возвращает стартовую очередь');
  assert.equal(storage.getItem(qazaKey(app)), '["не", "объект"]',
    'чтение записало нули поверх ключа: стартовое состояние цементировано');
  assert.equal(app.context.qazaKeyBroken(), true);
  assert.equal(storage.getItem(QAZA_BROKEN_KEY), '["не", "объект"]');
});

test('№48: битый JSON каза отмечается маркером, локальная запись его не сбрасывает', () => {
  const first = loadApp();
  first.sandbox.localStorage.setItem(qazaKey(first), '{битый json');

  const qaza = first.context.loadQaza();
  assert.equal(first.context.qazaKeyBroken(), true);
  assert.equal(first.sandbox.localStorage.getItem(QAZA_BROKEN_KEY), '{битый json');

  // Отметка каза записывает в ключ состояние от стартовой очереди
  const today = first.context.kazaDayFor(new Date());
  assert.equal(first.context.markQazaDone(qaza, today), true, 'markQazaDone не удался');
  assert.equal(first.context.qazaKeyBroken(), true,
    'отметка каза сбросила маркер');

  const second = reloadPage(first);
  assert.equal(second.context.qazaKeyBroken(), true, 'перезагрузка страницы стёрла маркер');

  second.context.qazaClearBroken();
  assert.equal(second.context.qazaKeyBroken(), false);
  assert.equal(second.sandbox.localStorage.getItem(QAZA_BROKEN_KEY), null);
});
