// Тесты восстановления раздела с битым ключом из серверного снимка (аудит
// 2026-12-16, №48: js/sync/sync.js — syncBody, recoverBrokenSections;
// js/data/qaza.js — replayQazaMarks).
//
// Дефект: раздел с нечитаемым локальным ключом уходил в корневой PUT как
// прочитался — пустым или одной новой отметкой, — и затирал серверную копию.
// Маркер битого ключа (js/data/records.js, js/data/qaza.js) живёт до
// восстановления; здесь — само восстановление: раздел собирается заново из
// снимка, прочитанного в этом же обмене, с локальными правками поверх, и
// устройство пишет себе ровно то, что отправляет.
//
// Решение владельца (20.12.2026) по казу: отметки, сделанные при битом ключе,
// накладываются на серверное состояние, а не отбрасываются.
//
// RED на коде без восстановления: тесты «PUT несёт» (серверные разделы,
// объединение записей, наложение отметок каза). Остальные — границы правила:
// неизвестный снимок, раздел вне валидатора, отказ записи восстановления,
// слияние при сверке как раньше.

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { loadApp } from './helpers/load-app.mjs';

const SYNC_TS_KEY = 'youplanner.sync.ts';
const RECORDS_BROKEN_KEY = 'youplanner.records.broken';
const QAZA_BROKEN_KEY = 'youplanner.qaza.broken';

const SERVER_QAZA = {
  version: 3, cursor: 3, remaining: { fajr: 42, zuhr: 17, asr: 9, maghrib: 5, isha: 0 }, history: [],
};

function cloudSnapshot() {
  return {
    records: { '2026-12-01': { h1: true } },
    qaza: { v: JSON.parse(JSON.stringify(SERVER_QAZA)), ts: 1700000000000 },
    updatedAt: 4000,
    sectionTs: { records: 4000, qaza: 4000 },
  };
}

function plain(value) {
  return JSON.parse(JSON.stringify(value));
}

function recordsKey(app) {
  return app.run('STORAGE_KEYS.records');
}

function qazaKey(app) {
  return app.run('QAZA_STORAGE_KEY');
}

// Мини-модель RTDB: корень отдаёт state.cloud с ETag, корневой PUT заменяет
// его и запоминает тело; соседние узлы пусты.
function makeFetch(cloud) {
  const state = { cloud: cloud };
  const rootPuts = [];
  function response(status, etag, value) {
    return {
      ok: status >= 200 && status < 300,
      status: status,
      headers: {
        get: function (name) {
          return String(name).toLowerCase() === 'etag' ? etag : null;
        },
      },
      json: function () { return Promise.resolve(plain(value === undefined ? null : value)); },
    };
  }
  const fetchImpl = function (url, opts) {
    const request = opts || {};
    const method = request.method || 'GET';
    const target = String(url);
    if (target.indexOf('-planner') !== -1 || target.indexOf('-backups') !== -1) {
      return Promise.resolve(response(200, null, null));
    }
    if (method === 'GET') return Promise.resolve(response(200, 'etag-root-1', state.cloud));
    const body = JSON.parse(request.body);
    rootPuts.push(body);
    state.cloud = body;
    return Promise.resolve(response(200, 'etag-root-1', null));
  };
  fetchImpl.state = state;
  fetchImpl.rootPuts = rootPuts;
  return fetchImpl;
}

// Устройство с битыми ключами records и qaza; последняя сверка новее снимка,
// поэтому сверка ничего не применяет — разделы остаются битыми до PUT
function deviceWithBrokenKeys(fetchImpl) {
  const app = loadApp({ fetchImpl: fetchImpl });
  const storage = app.sandbox.localStorage;
  storage.setItem(recordsKey(app), '{битый json');
  storage.setItem(qazaKey(app), '{битый json');
  storage.setItem(SYNC_TS_KEY, '5000');
  return app;
}

// «Перезагрузка страницы»: свежая песочница с той же панелью хранилища
function reloadPage(previous, fetchImpl) {
  const next = loadApp({ fetchImpl: fetchImpl });
  const dump = previous.sandbox.localStorage._dump();
  for (const key of Object.keys(dump)) {
    next.sandbox.localStorage.setItem(key, dump[key]);
  }
  return next;
}

// «Переполненный localStorage»: setItem бросает QuotaExceededError, когда в
// значении встречается маркер. disarm возвращает обычную запись.
function armQuota(app, marker) {
  const storage = app.sandbox.localStorage;
  const real = storage.setItem;
  const state = { armed: true };
  storage.setItem = function (key, value) {
    if (state.armed && String(value).indexOf(marker) !== -1) {
      const err = new Error('достигнут лимит localStorage (тест)');
      err.name = 'QuotaExceededError';
      throw err;
    }
    return real.call(storage, key, value);
  };
  state.disarm = function () {
    state.armed = false;
    storage.setItem = real;
  };
  return state;
}

function watchEvents(app, name, counter) {
  app.run('globalThis.' + counter + ' = 0; ' +
    'bus.on("' + name + '", function () { globalThis.' + counter + ' += 1; });');
}

// ── Восстановление из снимка ────────────────────────────────────────────────

test('№48: битые ключи, правок нет — PUT несёт серверные разделы, локально они восстановлены', async () => {
  const cloud = cloudSnapshot();
  const fetchImpl = makeFetch(cloud);
  const app = deviceWithBrokenKeys(fetchImpl);
  await app.context.syncFromCloud();

  const response = await app.context.syncToCloud();

  assert.equal(response && response.status, 200);
  const body = fetchImpl.rootPuts[0];
  assert.deepEqual(body.records, cloud.records, 'серверные записи затёрты пустотой');
  assert.deepEqual(body.qaza, cloud.qaza, 'серверный каза затёрт стартовой очередью');
  assert.deepEqual(JSON.parse(app.sandbox.localStorage.getItem(recordsKey(app))), cloud.records,
    'локальные записи не восстановлены: устройство пишет не то, что отправляет');
  assert.deepEqual(JSON.parse(app.sandbox.localStorage.getItem(qazaKey(app))), SERVER_QAZA,
    'локальный каза не восстановлен');
  assert.equal(app.context.recordsKeyBroken(), false, 'маркер records не снят после восстановления');
  assert.equal(app.context.qazaKeyBroken(), false, 'маркер каза не снят после восстановления');
  assert.equal(app.sandbox.localStorage.getItem(RECORDS_BROKEN_KEY), null);
  assert.equal(app.sandbox.localStorage.getItem(QAZA_BROKEN_KEY), null);
});

test('№48: отметка до PUT — записи объединяются, устройство пишет себе то же, что отправляет', async () => {
  const cloud = cloudSnapshot();
  const fetchImpl = makeFetch(cloud);
  const app = deviceWithBrokenKeys(fetchImpl);
  await app.context.syncFromCloud();
  watchEvents(app, 'sync:applied', '__applied');
  app.context.setRecord('2026-12-20', 'h1', true);

  await app.context.syncToCloud();

  const expected = { '2026-12-01': { h1: true }, '2026-12-20': { h1: true } };
  assert.deepEqual(fetchImpl.rootPuts[0].records, expected,
    'PUT унёс одну новую отметку вместо объединения с серверной историей');
  assert.deepEqual(JSON.parse(app.sandbox.localStorage.getItem(recordsKey(app))), expected,
    'локальный ключ расходится с отправленным');
  assert.equal(app.context.recordsKeyBroken(), false);
  assert.ok(app.run('globalThis.__applied') >= 1,
    'sync:applied не эмитился: интерфейс не узнаёт о восстановленных разделах');
});

test('№48: тот же день — поля сервера и локальной правки объединяются, в споре побеждает локальное', async () => {
  const cloud = cloudSnapshot();
  cloud.records = { '2026-12-20': { h2: true, h3: 1 } };
  const fetchImpl = makeFetch(cloud);
  const app = deviceWithBrokenKeys(fetchImpl);
  app.context.setRecord('2026-12-20', 'h3', 2);
  app.context.setRecord('2026-12-20', 'h1', true);

  await app.context.syncToCloud();

  assert.deepEqual(fetchImpl.rootPuts[0].records, { '2026-12-20': { h2: true, h3: 2, h1: true } },
    'день не собран из полей сервера и локальной правки');
});

test('№48: перезагрузка страницы не отменяет восстановления — маркер живёт в хранилище', async () => {
  const cloud = cloudSnapshot();
  const fetchImpl = makeFetch(cloud);
  const first = deviceWithBrokenKeys(fetchImpl);
  first.context.setRecord('2026-12-20', 'h1', true);
  // Ключ уже перезаписан частичными данными — по нему поломку не увидеть
  assert.equal(first.sandbox.localStorage.getItem(recordsKey(first)), '{"2026-12-20":{"h1":true}}');

  const second = reloadPage(first, fetchImpl);
  second.context.setRecord('2026-12-19', 'h1', true);
  await second.context.syncToCloud();

  assert.deepEqual(fetchImpl.rootPuts[0].records,
    { '2026-12-01': { h1: true }, '2026-12-20': { h1: true }, '2026-12-19': { h1: true } },
    'после перезагрузки PUT унёс только локальные отметки');
});

test('№48: каза — отметки при битом ключе накладываются на серверное состояние', async () => {
  const cloud = cloudSnapshot();
  const fetchImpl = makeFetch(cloud);
  const app = deviceWithBrokenKeys(fetchImpl);
  const today = app.context.kazaDayFor(new Date());
  // Отметки шли от стартовой очереди: выполнен Магриб, вручную добавлен Зухр
  const qaza = app.context.loadQaza();
  assert.equal(app.context.markQazaDone(qaza, today), true, 'markQazaDone не удался');
  assert.equal(app.context.addMissedQaza(qaza, 'zuhr', today), true, 'addMissedQaza не удался');

  await app.context.syncToCloud();

  const body = fetchImpl.rootPuts[0];
  assert.deepEqual(body.qaza.v.remaining, { fajr: 42, zuhr: 18, asr: 9, maghrib: 4, isha: 0 },
    'остатки не равны серверным с наложенными отметками');
  assert.deepEqual(body.qaza.v.history, [
    { namaz: 'maghrib', date: today, source: 'done' },
    { namaz: 'zuhr', date: today, source: 'manual' },
  ], 'история отметок не перенесена на серверное состояние');
  // За Магрибом по кругу идёт Иша (остаток 0) — курсор уходит на Фаджр
  assert.equal(body.qaza.v.cursor, 0, 'курсор не перевычислен по серверным остаткам');
  assert.deepEqual(JSON.parse(app.sandbox.localStorage.getItem(qazaKey(app))), body.qaza.v,
    'локальный каза расходится с отправленным');
  // Следы отметки в записях остаются при ней
  assert.deepEqual(body.records[today], { h6: 1 });
  assert.equal(app.context.qazaKeyBroken(), false);
});

test('№48: каза без отметок — конверт уходит как прочитан, локально восстановлен', async () => {
  const cloud = cloudSnapshot();
  const fetchImpl = makeFetch(cloud);
  const app = deviceWithBrokenKeys(fetchImpl);

  await app.context.syncToCloud();

  assert.deepEqual(fetchImpl.rootPuts[0].qaza, cloud.qaza, 'конверт серверного каза изменён');
  assert.deepEqual(JSON.parse(app.sandbox.localStorage.getItem(qazaKey(app))), SERVER_QAZA);
});

// ── Границы правила ─────────────────────────────────────────────────────────

test('№48: снимок неизвестен — маркер на месте, уходит локальное состояние', async () => {
  const fetchImpl = makeFetch(null);
  const app = deviceWithBrokenKeys(fetchImpl);

  await app.context.syncToCloud();

  assert.equal(app.context.recordsKeyBroken(), true,
    'без прочитанного снимка маркер снят — следующая запись затрёт сервер');
  assert.equal(app.context.qazaKeyBroken(), true);
  assert.deepEqual(fetchImpl.rootPuts[0].records, {});
});

test('№48: серверный раздел вне валидатора — уходит как прочитан, маркер остаётся', async () => {
  const cloud = cloudSnapshot();
  cloud.records = { 'не-дата': { h1: true } };
  cloud.qaza = { v: { version: 99 }, ts: 1 };
  const fetchImpl = makeFetch(cloud);
  const app = deviceWithBrokenKeys(fetchImpl);

  await app.context.syncToCloud();

  assert.deepEqual(fetchImpl.rootPuts[0].records, cloud.records,
    'непонятый раздел затёрт локальным состоянием');
  assert.deepEqual(fetchImpl.rootPuts[0].qaza, cloud.qaza,
    'непонятный каза затёрт локальным состоянием');
  assert.equal(app.context.recordsKeyBroken(), true);
  assert.equal(app.context.qazaKeyBroken(), true);
  assert.equal(app.sandbox.localStorage.getItem(recordsKey(app)), '{битый json',
    'локальный ключ изменён при отказе восстановления');
});

test('№48: в снимке нет раздела — защищать нечего, маркер снимается', async () => {
  const cloud = { updatedAt: 4000 };
  const fetchImpl = makeFetch(cloud);
  const app = deviceWithBrokenKeys(fetchImpl);

  await app.context.syncToCloud();

  assert.equal(app.context.recordsKeyBroken(), false);
  assert.equal(app.context.qazaKeyBroken(), false);
  assert.deepEqual(fetchImpl.rootPuts[0].records, {});
});

test('№48: отказ записи восстановления — тело несёт собранное, маркер остаётся, следующий обмен завершает', async () => {
  const cloud = cloudSnapshot();
  const fetchImpl = makeFetch(cloud);
  const app = deviceWithBrokenKeys(fetchImpl);
  watchEvents(app, 'storage:error', '__storageErrors');
  app.context.setRecord('2026-12-20', 'h1', true);
  const expected = { '2026-12-01': { h1: true }, '2026-12-20': { h1: true } };
  const quota = armQuota(app, '2026-12-01');

  await app.context.syncToCloud();

  assert.ok(app.run('globalThis.__storageErrors') >= 1, 'сценарий не сработал: отказа записи не было');
  assert.deepEqual(fetchImpl.rootPuts[0].records, expected,
    'при отказе записи тело не несёт собранное объединение');
  assert.equal(app.context.recordsKeyBroken(), true,
    'маркер снят при отказе записи — локальное состояние осталось частичным');

  quota.disarm();
  await app.context.syncToCloud();

  assert.equal(app.context.recordsKeyBroken(), false, 'повтор не завершил восстановление');
  assert.deepEqual(JSON.parse(app.sandbox.localStorage.getItem(recordsKey(app))), expected);
});

test('№48: снимок новее последней сверки лечит разделы при сверке, как раньше; PUT после этого не ломает', async () => {
  const cloud = cloudSnapshot();
  const fetchImpl = makeFetch(cloud);
  const app = deviceWithBrokenKeys(fetchImpl);
  app.sandbox.localStorage.setItem(SYNC_TS_KEY, '1000');

  await app.context.syncFromCloud();

  assert.deepEqual(JSON.parse(app.sandbox.localStorage.getItem(recordsKey(app))), cloud.records,
    'слияние при сверке перестало восстанавливать записи');
  assert.deepEqual(JSON.parse(app.sandbox.localStorage.getItem(qazaKey(app))), SERVER_QAZA);
  await app.context.syncToCloud();
  assert.deepEqual(fetchImpl.rootPuts[0].records, cloud.records);
  assert.deepEqual(fetchImpl.rootPuts[0].qaza, cloud.qaza);
  assert.equal(app.context.recordsKeyBroken(), false);
  assert.equal(app.context.qazaKeyBroken(), false);
});

// ── Б-3: h6 после наложения журнала каза при битом ключе ────────────────────
// replayQazaMarks переносит отметки в очередь и историю, но счётчик дня h6
// не пересчитывает. После восстановления recomputeQazaH6 считает h6 той же
// формулой, что markQazaDone/undoQazaDone (qazaDoneCount по неручным отметкам
// дня), и записи пишутся только если хоть один день изменился.

test('Б-3: битый ключ каза — h6 пересчитан по наложенному журналу (сервер + локальная отметка)', async () => {
  const cloud = cloudSnapshot();
  const fetchImpl = makeFetch(cloud);
  const app = deviceWithBrokenKeys(fetchImpl);
  const today = app.context.kazaDayFor(new Date());
  // На сервере сегодня уже выполнен один намаз: история и h6 записей согласованы
  cloud.qaza.v.history.push({ namaz: 'fajr', date: today, source: 'done' });
  cloud.records[today] = { h6: 1 };
  // Локально при битом ключе выполнена ещё одна отметка сегодня
  const qaza = app.context.loadQaza();
  assert.equal(app.context.markQazaDone(qaza, today), true, 'markQazaDone не удался');

  await app.context.syncToCloud();

  const body = fetchImpl.rootPuts[0];
  const doneToday = body.qaza.v.history.filter(function (m) {
    return m.date === today && m.source === 'done';
  });
  assert.equal(doneToday.length, 2,
    'в журнале после наложения не две неручные отметки дня');
  assert.equal(body.records[today].h6, 2,
    'h6 не пересчитан по наложенному журналу: серверная и локальная отметки должны сложиться');
  assert.equal(JSON.parse(app.sandbox.localStorage.getItem(recordsKey(app)))[today].h6, 2,
    'локальные записи расходятся с отправленными после пересчёта h6');
});

test('Б-3: recomputeQazaH6 — только ручные отметки: 0, записи и h6 не тронуты', () => {
  const app = loadApp();
  const records = { '2026-12-20': { h6: 7, h1: true } };
  const qaza = {
    version: 3, cursor: 0,
    remaining: { fajr: 5, zuhr: 5, asr: 5, maghrib: 5, isha: 5 },
    history: [{ namaz: 'zuhr', date: '2026-12-20', source: 'manual' }],
  };

  const changed = app.context.recomputeQazaH6(records, qaza,
    [{ namaz: 'zuhr', date: '2026-12-20', source: 'manual' }]);

  assert.equal(changed, 0, 'ручные отметки не должны считаться изменением h6');
  assert.deepEqual(JSON.parse(JSON.stringify(records)), { '2026-12-20': { h6: 7, h1: true } },
    'recomputeQazaH6 тронул записи при одних ручных отметках');
});

test('Б-3: recomputeQazaH6 без отметок — 0, записи не тронуты', () => {
  const app = loadApp();
  const records = { '2026-12-20': { h6: 3 } };
  const qaza = {
    version: 3, cursor: 0,
    remaining: { fajr: 5, zuhr: 5, asr: 5, maghrib: 5, isha: 5 },
    history: [],
  };

  assert.equal(app.context.recomputeQazaH6(records, qaza, []), 0);
  assert.equal(app.context.recomputeQazaH6(records, qaza, undefined), 0);
  assert.deepEqual(JSON.parse(JSON.stringify(records)), { '2026-12-20': { h6: 3 } },
    'recomputeQazaH6 тронул записи без отметок');
});

test('Б-3: битый ключ каза, только ручная отметка — h6 не меняется, записи не перезаписываются', async () => {
  const cloud = cloudSnapshot();
  const fetchImpl = makeFetch(cloud);
  const app = loadApp({ fetchImpl: fetchImpl });
  const storage = app.sandbox.localStorage;
  const today = app.context.kazaDayFor(new Date());
  cloud.qaza.v.history.push({ namaz: 'fajr', date: today, source: 'done' });
  cloud.records[today] = { h6: 1 };
  // Записи целы и уже несут h6; битый только ключ каза
  storage.setItem(recordsKey(app),
    JSON.stringify({ '2026-12-01': { h1: true }, [today]: { h6: 1 } }));
  storage.setItem(qazaKey(app), '{битый json');
  storage.setItem(SYNC_TS_KEY, '5000');
  const qaza = app.context.loadQaza();
  assert.equal(app.context.addMissedQaza(qaza, 'zuhr', today), true, 'addMissedQaza не удался');

  let recordWrites = 0;
  const realSet = storage.setItem;
  storage.setItem = function (key, value) {
    if (key === recordsKey(app)) recordWrites += 1;
    return realSet.call(storage, key, value);
  };

  await app.context.syncToCloud();

  const body = fetchImpl.rootPuts[0];
  assert.equal(recordWrites, 0, 'записи перезаписаны при одной ручной отметке');
  assert.equal(body.records[today].h6, 1, 'h6 изменился от ручной отметки');
  assert.deepEqual(JSON.parse(storage.getItem(recordsKey(app))),
    { '2026-12-01': { h1: true }, [today]: { h6: 1 } },
    'локальные записи изменились при одной ручной отметке');
  assert.equal(body.qaza.v.history.filter(function (m) {
    return m.date === today && m.source === 'manual';
  }).length, 1, 'ручная отметка не перенесена в журнал');
});

test('Б-3: битый ключ каза без локальных отметок — h6 и записи не меняются', async () => {
  const cloud = cloudSnapshot();
  const fetchImpl = makeFetch(cloud);
  const app = loadApp({ fetchImpl: fetchImpl });
  const storage = app.sandbox.localStorage;
  const today = app.context.kazaDayFor(new Date());
  cloud.qaza.v.history.push({ namaz: 'fajr', date: today, source: 'done' });
  cloud.records[today] = { h6: 1 };
  storage.setItem(recordsKey(app),
    JSON.stringify({ '2026-12-01': { h1: true }, [today]: { h6: 1 } }));
  storage.setItem(qazaKey(app), '{битый json');
  storage.setItem(SYNC_TS_KEY, '5000');

  let recordWrites = 0;
  const realSet = storage.setItem;
  storage.setItem = function (key, value) {
    if (key === recordsKey(app)) recordWrites += 1;
    return realSet.call(storage, key, value);
  };

  await app.context.syncToCloud();

  const body = fetchImpl.rootPuts[0];
  assert.equal(recordWrites, 0, 'записи перезаписаны без локальных отметок');
  assert.equal(body.records[today].h6, 1, 'h6 изменился без локальных отметок');
  assert.deepEqual(body.qaza, cloud.qaza, 'конверт серверного каза изменён без отметок');
  assert.deepEqual(JSON.parse(storage.getItem(recordsKey(app))),
    { '2026-12-01': { h1: true }, [today]: { h6: 1 } });
});
