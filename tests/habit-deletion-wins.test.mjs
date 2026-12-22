// Тесты правила «удаление привычки выигрывает у устройства, которое его не
// видело» (аудит 2026-12-16, №45: js/sync/merge.js — mergeHabitsById, ветка
// extra чужого снимка).
//
// Дефект: привычка из чужого снимка привозилась, если метка раздела habits
// снимка новее надгробия. Метка раздела — время публикации ВСЕГО раздела
// (syncBody), а не правки этой привычки, поэтому любое изменение привычек на
// другом устройстве, сделанное вслепую, возвращало удалённую привычку;
// applyMergedFromCloud следом снимал надгробие (pruneResolvedTombstones), и
// PUT публиковал привычку живой без надгробия — удаление стиралось везде.
//
// Решение владельца (20.12.2026): настоящее надгробие блокирует привоз всегда,
// независимо от метки раздела. Тот же запрет, что в adoptServerHabitsIfLocalEmpty.
//
// RED на коде без фикса: тесты «не возвращается» (прямые вызовы mergeHabitsById
// и обмен целиком). Остальные — приёмка-регрессия: старый снимок, снимок без
// надгробия и мусорная метка ведут себя как раньше; второе устройство принимает
// удаление.

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mergeHabitsById } from '../js/sync/merge.js';
import { loadApp } from './helpers/load-app.mjs';
import { habit } from './helpers/fixtures.mjs';

const SYNC_TS_KEY = 'youplanner.sync.ts';
const DELETED = habit({ id: 'hX', name: 'Удалённая на A' });
const KEPT = habit({ id: 'hY', name: 'Моя' });

// Через JSON: объекты из песочницы принадлежат другому realm, и строгий
// deepEqual сравнивает прототипы
function plain(value) {
  return JSON.parse(JSON.stringify(value));
}

function ids(list) {
  return plain(list).map(function (h) { return h.id; });
}

// Устройство с данным списком привычек, последней сверкой 1 и неотправленной
// правкой раздела habits (его ставит saveHabits)
function seedDevice(app, habits) {
  assert.equal(app.context.saveHabits(habits), true, 'saveHabits не удался');
  app.sandbox.localStorage.setItem(SYNC_TS_KEY, '1');
}

// Мини-модель RTDB: корень отдаёт снимок state.cloud с ETag, корневой PUT
// заменяет его и запоминает тело; соседние узлы пусты.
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
      json: function () { return Promise.resolve(plain(value)); },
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
  fetchImpl.rootPuts = rootPuts;
  return fetchImpl;
}

// ── Прямые вызовы mergeHabitsById ───────────────────────────────────────────

test('№45: надгробие блокирует привоз и тогда, когда метка раздела снимка новее его', () => {
  const opts = { tombstones: { hX: 1000 }, sectionTs: 9000 };
  assert.deepEqual(mergeHabitsById([], [habit({ id: 'hX' })], true, opts), [],
    'привычка возродилась: метка раздела снимка новее надгробия');
});

test('№45: под неотправленной правкой привычка, удалённая на другом устройстве, тоже не возвращается', () => {
  const merged = mergeHabitsById(
    [habit({ id: 'hY' })],
    [habit({ id: 'hY' }), habit({ id: 'hX' })],
    false,
    { tombstones: { hX: 1000 }, sectionTs: 9000 },
  );
  assert.deepEqual(merged.map(function (h) { return h.id; }), ['hY'],
    'ветка extra привезла привычку с надгробием');
});

test('№45: регрессия — старый снимок, снимок без надгробия и мусорная метка как раньше', () => {
  // Старый снимок (метка раздела не новее надгробия): не привозится, как и прежде
  assert.deepEqual(
    mergeHabitsById([], [habit({ id: 'hX' })], true, { tombstones: { hX: 1000 }, sectionTs: 500 }),
    [],
  );
  // Надгробия нет — привычка приезжает
  assert.deepEqual(
    mergeHabitsById([], [habit({ id: 'hX' })], true).map(function (h) { return h.id; }),
    ['hX'],
  );
  // Мусорная метка — не надгробие
  assert.deepEqual(
    mergeHabitsById([], [habit({ id: 'hX' })], true,
      { tombstones: { hX: 'мусор' }, sectionTs: 500 }).map(function (h) { return h.id; }),
    ['hX'],
  );
});

// ── Обмен целиком: слияние до PUT ───────────────────────────────────────────

test('№45: удалённая офлайн привычка не возвращается обменом устройства, которое удаления не видело', async () => {
  // Снимок устройства B: оно hX ещё живой и публиковало раздел ПОЗЖЕ удаления
  const snapshotOfB = {
    habits: [habit({ id: 'hX', name: 'Удалённая на A' }), habit({ id: 'hY', name: 'Моя' })],
    records: {},
    updatedAt: 2000,
    sectionTs: { habits: 2000, records: 2000 },
  };
  const fetchImpl = makeFetch(snapshotOfB);
  const app = loadApp({ fetchImpl });
  // Устройство A: удалило hX офлайн — надгробие 1000, правка не отправлена
  seedDevice(app, [plain(DELETED), plain(KEPT)]);
  assert.equal(app.context.removeHabit('hX'), true, 'removeHabit не удался');
  assert.equal(app.context.writeTombstone('hX', 1000), true, 'надгробие не записано');

  await app.context.syncToCloud();

  const body = fetchImpl.rootPuts[0];
  assert.ok(body, 'корневой PUT не ушёл');
  assert.deepEqual(ids(body.habits), ['hY'],
    'удалённая привычка уехала на сервер живой');
  assert.deepEqual(body.tombstones, { hX: 1000 },
    'надгробие снялось — удаление стёрто и для остальных устройств');
  assert.deepEqual(plain(app.context.loadTombstones()), { hX: 1000 },
    'надгробие исчезло из локального хранилища');
});

// ── Б-1: часы второго устройства не отменяют удаление ───────────────────────

// Общий сервер для двух устройств: ETag/If-Match → 412 и смена снимка.
function makeSharedServer(initial) {
  const state = { data: JSON.parse(JSON.stringify(initial)), etag: 1 };
  const puts = [];
  function response(status, etag, value) {
    return {
      ok: status >= 200 && status < 300,
      status: status,
      headers: {
        get: function (name) {
          return String(name).toLowerCase() === 'etag' ? etag : null;
        },
      },
      json: function () { return Promise.resolve(plain(value)); },
      text: function () { return Promise.resolve(JSON.stringify(value)); },
    };
  }
  const fetchImpl = function (url, opts) {
    const request = opts || {};
    const method = request.method || 'GET';
    const target = String(url);
    if (target.indexOf('-planner') !== -1) {
      return Promise.resolve(response(200, 'planner-1', null));
    }
    if (target.indexOf('-backups') !== -1) {
      return Promise.resolve(response(200, 'backups-1', method === 'PUT' ? null : []));
    }
    if (method === 'GET') return Promise.resolve(response(200, 'etag-' + state.etag, state.data));
    const ifMatch = (request.headers || {})['If-Match'];
    if (ifMatch && ifMatch !== 'etag-' + state.etag) {
      return Promise.resolve(response(412, 'etag-' + state.etag, null));
    }
    const body = JSON.parse(request.body);
    puts.push(body);
    state.data = body;
    state.etag += 1;
    return Promise.resolve(response(200, 'etag-' + state.etag, null));
  };
  fetchImpl.state = state;
  fetchImpl.puts = puts;
  return fetchImpl;
}

test('Б-1: часы B впереди на 3 часа — удаление A не теряется, привычка не воскресает', async () => {
  const T0 = 1800000000000;
  const T_A = T0;
  const T_B = T0 + 3 * 60 * 60 * 1000; // сдвиг больше часа (за пределами старого MARGIN)
  const server = makeSharedServer({
    habits: [habit({ id: 'hX', name: 'Удалённая на A' }), habit({ id: 'hY', name: 'Моя' })],
    records: {},
    tombstones: {},
    updatedAt: T0,
  });
  const appA = loadApp({ fetchImpl: server });
  const appB = loadApp({ fetchImpl: server });
  appA.run(`Date.now = function () { return ${T_A}; };`);
  appB.run(`Date.now = function () { return ${T_B}; };`);

  // Оба устройства видят исходный снимок.
  await appA.context.syncFromCloud();
  await appB.context.syncFromCloud();
  assert.deepEqual(ids(appA.context.loadHabits()), ['hX', 'hY']);
  assert.deepEqual(ids(appB.context.loadHabits()), ['hX', 'hY']);

  // B с часами вперёд публикует свою правку: его метка сверки = T_B > T_A.
  assert.equal(appB.context.saveRecords({ '2026-12-22': { hY: true } }), true);
  await appB.context.syncToCloud();
  assert.equal(server.state.data.updatedAt, T_B, 'B не опубликовал метку своих часов');

  // A (часы на 3 часа позади B) удаляет hX и публикует: надгробие остаётся
  // на сервере, а updatedAt обязан подняться выше снимка B, иначе B со своей
  // меткой сверки T_B не увидит удаление.
  assert.equal(appA.context.removeHabit('hX'), true);
  await appA.context.syncToCloud();
  const afterDelete = server.state.data;
  assert.deepEqual(ids(afterDelete.habits), ['hY']);
  assert.equal(afterDelete.tombstones.hX, T_A);
  assert.ok(afterDelete.updatedAt >= T_B + 1,
    'удаление A не подняло updatedAt выше снимка B: B не увидит удаление');

  // B, не зная об удалении, публикует ещё одну свою правку. Перед PUT снимок
  // сервера новее его метки сверки: слияние обязано убрать hX и принять
  // надгробие.
  assert.equal(appB.context.saveRecords({ '2026-12-22': { hY: true, hZ: true } }), true);
  await appB.context.syncToCloud();
  const afterB = server.state.data;
  assert.deepEqual(ids(afterB.habits), ['hY'], 'B вернул удалённую привычку на сервер');
  assert.equal(afterB.tombstones.hX, T_A, 'B стёр надгробие удаления');
  assert.deepEqual(ids(appB.context.loadHabits()), ['hY'], 'hX осталась в списке B');

  // A сверяется: hX не воскресает, надгробие на месте.
  await appA.context.syncFromCloud();
  assert.deepEqual(ids(appA.context.loadHabits()), ['hY'], 'A воскресил удалённую привычку');
  assert.equal(appA.context.loadTombstones().hX, T_A, 'A потерял надгробие');

  // Повторный обмен B не возвращает hX (нет пинг-понга).
  assert.equal(appB.context.saveRecords({ '2026-12-22': { hY: true, hZ: true, hW: true } }), true);
  await appB.context.syncToCloud();
  assert.deepEqual(ids(server.state.data.habits), ['hY'], 'повторный обмен B вернул hX');
  assert.equal(server.state.data.tombstones.hX, T_A);
  assert.deepEqual(ids(appB.context.loadHabits()), ['hY']);
});

test('Б-1 (часть 2): путь снимка не привозит привычку с локальным надгробием', async () => {
  // Снимок «старого клиента»: hX жива, метка сервера новее метки сверки A.
  const snapshot = {
    habits: [habit({ id: 'hX', name: 'Удалённая на A' }), habit({ id: 'hY', name: 'Моя' })],
    records: {},
    tombstones: {},
    updatedAt: 9000,
  };
  const app = loadApp({ fetchImpl: makeFetch(snapshot) });
  assert.equal(app.context.saveHabits([habit({ id: 'hY', name: 'Моя' })]), true);
  assert.equal(app.context.writeTombstone('hX', 5000), true);
  // Удаление A уже опубликовано: неотправленной правки habits нет, снимок
  // сервера (новее метки сверки) применяется.
  app.context.clearSyncPending();
  app.sandbox.localStorage.setItem(SYNC_TS_KEY, '1');

  await app.context.syncFromCloud();

  assert.deepEqual(ids(app.context.loadHabits()), ['hY'],
    'снимок воскресил привычку с локальным надгробием');
  assert.equal(app.context.loadTombstones().hX, 5000,
    'надгробие снято после приёма снимка');
});

test('Б-1 (часть 2): регрессия — снимок без надгробия привозит привычку как раньше', async () => {
  const snapshot = {
    habits: [habit({ id: 'hX', name: 'Пришла со снимка' })],
    records: {},
    tombstones: {},
    updatedAt: 9000,
  };
  const app = loadApp({ fetchImpl: makeFetch(snapshot) });
  assert.equal(app.context.saveHabits([habit({ id: 'hY', name: 'Моя' })]), true);
  app.context.clearSyncPending();
  app.sandbox.localStorage.setItem(SYNC_TS_KEY, '1');

  await app.context.syncFromCloud();

  assert.deepEqual(ids(app.context.loadHabits()), ['hX'],
    'снимок без надгробия перестал применяться как раньше');
});

test('Б-1: регрессия — при сдвиге часов меньше часа удаление тоже выигрывает', async () => {
  const T0 = 1800000000000;
  const server = makeSharedServer({
    habits: [habit({ id: 'hX', name: 'Удалённая на A' }), habit({ id: 'hY', name: 'Моя' })],
    records: {},
    tombstones: {},
    updatedAt: T0,
  });
  const appA = loadApp({ fetchImpl: server });
  const appB = loadApp({ fetchImpl: server });
  appA.run(`Date.now = function () { return ${T0}; };`);
  appB.run(`Date.now = function () { return ${T0 + 30 * 60 * 1000}; };`);

  await appA.context.syncFromCloud();
  await appB.context.syncFromCloud();
  appB.context.saveRecords({ '2026-12-22': { hY: true } });
  await appB.context.syncToCloud();
  appA.context.removeHabit('hX');
  await appA.context.syncToCloud();

  await appB.context.syncFromCloud();
  assert.deepEqual(ids(appB.context.loadHabits()), ['hY'], 'B не принял удаление');
  await appA.context.syncFromCloud();
  assert.deepEqual(ids(appA.context.loadHabits()), ['hY'], 'A воскресил привычку');
  assert.deepEqual(ids(server.state.data.habits), ['hY']);
  assert.equal(server.state.data.tombstones.hX, T0);
});

test('№45: второе устройство принимает удаление — привычка уходит и из его списка', async () => {
  // Снимок устройства A после публикации: hX нет, надгробие на месте
  const snapshotOfA = {
    habits: [habit({ id: 'hY', name: 'Моя' })],
    records: {},
    updatedAt: 3000,
    sectionTs: { habits: 3000, records: 3000 },
    tombstones: { hX: 1000 },
  };
  const fetchImpl = makeFetch(snapshotOfA);
  const app = loadApp({ fetchImpl });
  // Устройство B: hX ещё жива, своя правка офлайн
  seedDevice(app, [plain(DELETED), habit({ id: 'hY', name: 'Моя (правка на B)' })]);

  await app.context.syncToCloud();

  const body = fetchImpl.rootPuts[0];
  assert.ok(body, 'корневой PUT не ушёл');
  assert.deepEqual(ids(body.habits), ['hY'], 'B снова опубликовал удалённую привычку');
  assert.deepEqual(body.tombstones, { hX: 1000 }, 'B снял чужое надгробие');
  assert.deepEqual(ids(app.context.loadHabits()), ['hY'], 'hX осталась в списке B');
});
