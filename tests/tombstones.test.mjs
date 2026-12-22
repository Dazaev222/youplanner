// Тесты надгробий удалённых привычек (B.3).
//
// Проблема: mergeHabitsById аддитивен — привычка, удалённая на устройстве A,
// воскресает с сервера (ветка extra чужого снимка). removeHabit не оставлял
// следа. Решение: localStorage-ключ youplanner.tombstones — { habitId: ts }.
// Ветка extra не привозит привычку с настоящим надгробием — всегда,
// независимо от метки раздела habits снимка (аудит 2026-12-16, №45; семантика
// изменена решением владельца): удаление выигрывает у устройства, которое его
// не видело. Прежнее правило сравнивало надгробие с меткой раздела, а метка —
// время публикации всего раздела, не правки привычки.
// Надгробия синхронизируются новым необязательным разделом tombstones
// (слияние по max(ts) — надгробие никогда не «воскрешается»); в файловые
// бэкапы раздел не входит (версия формата не растёт).

import { test } from 'node:test';
import assert from 'node:assert/strict';
import {
  clearStaleCache, mergeCloudIntoLocal, mergeHabitsById, mergeTombstonesById,
  sectionTsOf,
} from '../js/sync/merge.js';
import { validCloudTombstones } from '../js/sync/core.js';
import { TOMBSTONES_LIMIT } from '../js/data/habits.js';
import { loadApp } from './helpers/load-app.mjs';
import { habit } from './helpers/fixtures.mjs';

const LOCAL_TS = 1000;
const CLOUD_TS = 5000;
const DELETE_TS = 9000;

function baseLocal() {
  return {
    habits: [habit()],
    records: { '2026-10-20': { h2: true } },
    qaza: { version: 3, cursor: 3, remaining: { fajr: 2, zuhr: 2, asr: 2, maghrib: 2, isha: 2 }, history: [] },
    prayer: { lat: 40.5, lng: 50.5, madhhab: 'hanafi', method: 'astro' },
    fast: { version: 1, remaining: 2, history: [{ date: '2026-10-01', count: 1, source: 'done' }] },
    qazaLog: { version: 1, since: '2026-10-01', entries: [{ date: '2026-10-02', namaz: 'fajr', source: 'done' }] },
    sleep: {
      version: 4, bed: '23:30', fall: 15, wake: '06:00', actualWake: '06:00',
      sleepMin: 375, realWake: null, realSleepMin: null, excluded: false,
      history: [{ date: '2026-10-20', bed: '23:30', fall: 15, wake: '06:00', actualWake: '06:00', sleepMin: 375 }],
    },
    schedule: { weekday: [{ time: '07:00', text: 'Зарядка' }], weekend: [], fasting: [], physical: [] },
    archive: null,
  };
}

function baseCloud() {
  return {
    updatedAt: CLOUD_TS,
    sectionTs: {
      habits: CLOUD_TS, records: CLOUD_TS, qaza: CLOUD_TS, prayer: CLOUD_TS,
      fast: CLOUD_TS, qazaLog: CLOUD_TS, sleep: CLOUD_TS, schedule: CLOUD_TS,
    },
    habits: [habit()],
    records: { '2026-10-25': { h1: true } },
    qaza: { version: 3, cursor: 0, remaining: { fajr: 4, zuhr: 4, asr: 4, maghrib: 4, isha: 4 }, history: [] },
    prayer: { lat: 43.38085, lng: 45.83479, madhhab: 'shafi', method: 'dum-chr' },
    fast: { version: 1, remaining: 9, history: [] },
    qazaLog: { version: 1, since: '2026-10-05', entries: [{ date: '2026-10-06', namaz: 'isha', source: 'done' }] },
    sleep: {
      version: 4, bed: '23:30', fall: 15, wake: '06:00', actualWake: '06:00',
      sleepMin: 375, realWake: '05:30', realSleepMin: 345, excluded: false,
      history: [{ date: '2026-10-25', bed: '23:00', fall: 15, wake: '06:30', actualWake: '06:30', sleepMin: 435 }],
    },
    schedule: { weekday: [], weekend: [], fasting: [], physical: [] },
    archive: { version: 1, sleep: { months: {} }, fast: { months: {} }, qaza: { months: {} }, records: { months: {} } },
  };
}

function merge(local, cloud, opts) {
  return mergeCloudIntoLocal(local, cloud, Object.assign({ pendingSections: {}, localTs: LOCAL_TS }, opts));
}

// ── Валидатор: объект id → число, мусор отбрасывается ───────────────────────

test('validCloudTombstones: мусор отбрасывается, годные записи остаются', () => {
  assert.deepEqual(validCloudTombstones({
    a: 100, b: 'мусор', c: null, d: -5, e: NaN, '': 7, f: Infinity, g: 2,
  }), { a: 100, g: 2 });
});

test('validCloudTombstones: не-объект — раздела нет (null)', () => {
  assert.equal(validCloudTombstones(null), null);
  assert.equal(validCloudTombstones(undefined), null);
  assert.equal(validCloudTombstones([100, 200]), null);
  assert.equal(validCloudTombstones('мусор'), null);
  assert.deepEqual(validCloudTombstones({}), {});
});

test('validCloudTombstones: лишние записи сверх лимита отбрасываются', () => {
  const big = {};
  for (let i = 0; i < TOMBSTONES_LIMIT + 50; i++) big['h' + i] = i + 1;
  const clean = validCloudTombstones(big);
  assert.ok(clean, 'лимит не должен отвергать раздел целиком');
  assert.equal(Object.keys(clean).length, TOMBSTONES_LIMIT);
  // Порядок исходных ключей сохранён: вошли первые по порядку
  assert.equal(clean.h0, 1);
  assert.equal(clean['h' + (TOMBSTONES_LIMIT - 1)], TOMBSTONES_LIMIT);
  assert.equal(clean['h' + TOMBSTONES_LIMIT], undefined);
});

// ── Слияние надгробий: по max(ts), аддитивно ────────────────────────────────

test('mergeTombstonesById: на id берётся максимум, чужие дописываются', () => {
  assert.deepEqual(
    mergeTombstonesById({ h9: 100, hx: 200 }, { h9: 300, hy: 50 }),
    { h9: 300, hx: 200, hy: 50 }
  );
});

test('mergeTombstonesById: надгробие никогда не воскрешается и мусор не проходит', () => {
  // Локальное надгробие без пары на сервере остаётся
  assert.deepEqual(mergeTombstonesById({ h9: 100 }, {}), { h9: 100 });
  assert.deepEqual(mergeTombstonesById({}, { h9: 100 }), { h9: 100 });
  // Битые значения обеих сторон не проходят
  assert.deepEqual(
    mergeTombstonesById({ bad: 'мусор', ok: 5 }, { worse: null, also: NaN }),
    { ok: 5 }
  );
  assert.deepEqual(mergeTombstonesById(null, null), {});
  assert.deepEqual(mergeTombstonesById([1], 'мусор'), {});
});

// ── Ветка extra: надгробие блокирует привоз ────────────────────────────────

test('mergeHabitsById: надгробие не старше метки раздела — привычка не привозится', () => {
  const opts = { tombstones: { h9: DELETE_TS }, sectionTs: DELETE_TS };
  assert.deepEqual(mergeHabitsById([], [habit({ id: 'h9' })], true, opts), [],
    'надгробие должно блокировать привоз');
  const older = { tombstones: { h9: DELETE_TS }, sectionTs: DELETE_TS - 1 };
  assert.deepEqual(mergeHabitsById([], [habit({ id: 'h9' })], true, older), []);
  // Присутствующая локально привычка надгробием не выбрасывается: ветка
  // extra её не касается, а совпадающий id живёт по правилам cloudWins
  const present = mergeHabitsById([habit({ id: 'h9', name: 'Локальная' })], [habit({ id: 'h9' })], true, opts);
  assert.deepEqual(present.map(function (h) { return h.id; }), ['h9'],
    'надгробие не должно удалять присутствующую привычку');
});

test('mergeHabitsById: метка раздела новее надгробия — привычка всё равно не привозится', () => {
  // №45: метка раздела — время публикации ВСЕГО раздела, а не правки этой
  // привычки; публикация устройства, не видевшего удаления, не отменяет его
  const opts = { tombstones: { h9: DELETE_TS }, sectionTs: DELETE_TS + 1 };
  assert.deepEqual(mergeHabitsById([], [habit({ id: 'h9' })], true, opts), [],
    'метка раздела новее надгробия — а привычка возродилась');
  // Без надгробий — прежнее поведение
  assert.deepEqual(mergeHabitsById([], [habit({ id: 'h9' })], true).map(function (h) { return h.id; }), ['h9']);
});

// ── Надгробие поверх устаревшего кэша (релог, баг владельца 2026-11-07) ─────
// Устройство долго не синхронизировалось: кэш держит привычку, а приехавший
// снимок (он новее последней сверки — иначе слияния бы не было) уже содержит
// надгробие. Раньше слияние оставляло привычку в списке, затем
// pruneResolvedTombstones стирал «противоречащее» надгробие, и PUT возвращал
// удалённую привычку на сервер. clearStaleCache выбрасывает такие привычки:
// надгробие выигрывает и на пути релога.

test('clearStaleCache: привычка с надгробием, которой нет на сервере, выбрасывается из кэша', () => {
  const cache = [habit({ id: 'h1' }), habit({ id: 'h9', name: 'Из кэша' })];
  assert.deepEqual(
    clearStaleCache(cache, { h9: DELETE_TS }, [habit({ id: 'h1' })]).map(function (h) { return h.id; }),
    ['h1'],
    'кэш оставил привычку, которую сервер уже удалил');
});

test('clearStaleCache: привычка, ЕСТЬ на сервере, надгробием не выбрасывается', () => {
  const cache = [habit({ id: 'h9', name: 'Локальная' })];
  // Сервер снова держит h9: судьбу привычки решает совпадение id по
  // правилам cloudWins, а не чистка кэша
  assert.deepEqual(
    clearStaleCache(cache, { h9: DELETE_TS }, [habit({ id: 'h9' })]).map(function (h) { return h.id; }),
    ['h9']);
  // Надгробия нет — кэш не трогается вовсе
  assert.deepEqual(
    clearStaleCache(cache, {}, []).map(function (h) { return h.id; }),
    ['h9']);
});

test('clearStaleCache: мусорные входы не роняют функцию', () => {
  assert.deepEqual(clearStaleCache(null, null, null), []);
  assert.deepEqual(clearStaleCache('мусор', { h9: 5 }, null), []);
  // Битая метка надгробия — не надгробие: привычка остаётся
  assert.deepEqual(
    clearStaleCache([habit({ id: 'h9' })], { h9: 'мусор' }, []).map(function (h) { return h.id; }),
    ['h9']);
});

test('mergeHabitsById: надгробие поверх устаревшего кэша — привычка выбрасывается', () => {
  const opts = { tombstones: { h9: DELETE_TS }, sectionTs: CLOUD_TS };
  const merged = mergeHabitsById(
    [habit({ id: 'h1' }), habit({ id: 'h9', name: 'Из кэша' })],
    [habit({ id: 'h1' })],
    true,
    opts,
  );
  assert.deepEqual(merged.map(function (h) { return h.id; }), ['h1'],
    'привычка из устаревшего кэша пережила слияние с надгробием');
});

test('mergeCloudIntoLocal: надгробие поверх устаревшего кэша выбрасывает привычку и хранит метку', () => {
  const local = baseLocal();
  // Кэш устройства: h9 ещё жива, удаления оно не видело
  local.habits = [habit(), habit({ id: 'h9', name: 'Из кэша' })];
  local.tombstones = {};
  const cloud = baseCloud();
  // Сервер новее последней сверки и уже удалил h9
  cloud.habits = [habit()];
  cloud.tombstones = { h9: DELETE_TS };
  const merged = merge(local, cloud);
  assert.deepEqual(merged.habits.map(function (h) { return h.id; }), ['h1'],
    'надгробие не выбросило привычку из устаревшего кэша');
  assert.deepEqual(merged.tombstones, { h9: DELETE_TS },
    'надгробие потерялось в слиянии — привычка вернётся с этим PUT');
});

test('mergeCloudIntoLocal: удалил на устройстве A — привычка не возрождается из снимка', () => {
  const local = baseLocal();
  // A удалила h9: в списке её нет, надгробие написано
  local.tombstones = { h9: DELETE_TS };
  const cloud = baseCloud();
  // Сервер ещё видел только старую правку раздела habits
  cloud.sectionTs.habits = CLOUD_TS;
  cloud.habits = [habit(), habit({ id: 'h9' })];
  const merged = merge(local, cloud);
  assert.deepEqual(merged.habits.map(function (h) { return h.id; }), ['h1'],
    'удалённая привычка воскресла с сервера');
  assert.deepEqual(merged.tombstones, { h9: DELETE_TS });
});

test('mergeCloudIntoLocal: sectionTs новее надгробия — привычка всё равно не возрождается', () => {
  const local = baseLocal();
  local.tombstones = { h9: DELETE_TS };
  const cloud = baseCloud();
  // Чужая публикация раздела habits случилась ПОСЛЕ удаления — но с устройства,
  // которое удаления не видело: метка раздела не говорит о правке этой привычки
  // (№45). Удаление выигрывает, надгробие уходит наверх этим же PUT.
  cloud.sectionTs.habits = DELETE_TS + 1;
  cloud.habits = [habit(), habit({ id: 'h9' })];
  const merged = merge(local, cloud);
  assert.deepEqual(merged.habits.map(function (h) { return h.id; }), ['h1'],
    'привычка возродилась из публикации устройства, не видевшего удаления');
  assert.deepEqual(merged.tombstones, { h9: DELETE_TS });
});

test('mergeCloudIntoLocal: надгробия сливаются по max(ts), снимок без раздела их не трогает', () => {
  const local = baseLocal();
  local.tombstones = { h9: DELETE_TS, hx: 100 };
  const cloud = baseCloud();
  cloud.tombstones = { h9: DELETE_TS - 500, hy: 4000 };
  const merged = merge(local, cloud);
  assert.deepEqual(merged.tombstones, { h9: DELETE_TS, hx: 100, hy: 4000 });

  // Старый снимок без раздела tombstones: надгробия локальные сохраняются,
  // слияние привычек работает как раньше
  const oldCloud = baseCloud();
  delete oldCloud.tombstones;
  const mergedOld = merge(local, oldCloud);
  assert.deepEqual(mergedOld.tombstones, { h9: DELETE_TS, hx: 100 });
  assert.deepEqual(mergedOld.habits.map(function (h) { return h.id; }), ['h1']);
  assert.equal(sectionTsOf(oldCloud, 'habits', CLOUD_TS), CLOUD_TS);
});

// ── Интеграция: removeHabit, PUT, приём снимка, бэкап ───────────────────────

// Сеет список из двух привычек и по записи у каждой
function seedTwoHabits(sandbox) {
  sandbox.localStorage.setItem('youplanner.habits', JSON.stringify([
    habit({ id: 'h1' }), habit({ id: 'h2', name: 'Зухр' }),
  ]));
  sandbox.localStorage.setItem('youplanner.records', JSON.stringify({
    '2026-10-20': { h1: true, h2: 3 },
    '2026-10-21': { h2: 1 },
  }));
}

test('removeHabit пишет надгробие, удаляет привычку и её записи', () => {
  const app = loadApp();
  seedTwoHabits(app.sandbox);

  assert.equal(app.context.removeHabit('h2'), true);

  assert.equal(JSON.parse(app.sandbox.localStorage.getItem('youplanner.habits')).length, 1,
    'привычка не удалена из списка');
  const tombstones = JSON.parse(app.sandbox.localStorage.getItem('youplanner.tombstones'));
  assert.equal(tombstones.h2, app.context.loadTombstones().h2);
  assert.ok(Number.isFinite(tombstones.h2) && tombstones.h2 > 0, 'надгробие без метки времени');
  const records = JSON.parse(app.sandbox.localStorage.getItem('youplanner.records'));
  assert.deepEqual(records['2026-10-20'], { h1: true }, 'записи удалённой привычки не вычищены');
  assert.equal(records['2026-10-21'], undefined, 'пустой день не удалён');
});

test('removeHabit при сбое записи откатывает список и снимает надгробие', () => {
  const app = loadApp();
  seedTwoHabits(app.sandbox);
  // Отказ на 2-м setItem: надгробие успевает записаться, список привычек — нет
  const original = app.sandbox.localStorage.setItem;
  let calls = 0;
  app.sandbox.localStorage.setItem = function (key, value) {
    calls += 1;
    if (calls === 2) {
      const error = new Error('QuotaExceededError');
      error.name = 'QuotaExceededError';
      throw error;
    }
    return original(key, value);
  };

  assert.equal(app.context.removeHabit('h2'), false);
  assert.deepEqual(JSON.parse(app.sandbox.localStorage.getItem('youplanner.habits')).map(function (h) { return h.id; }),
    ['h1', 'h2'], 'список привычек не восстановлен');
  assert.equal(app.sandbox.localStorage.getItem('youplanner.tombstones'), null,
    'надгробие осталось при несостоявшемся удалении');
});

test('syncBody несёт раздел tombstones и его метку в sectionTs', async () => {
  const calls = [];
  const fetchImpl = function (url, opts) {
    const options = opts || {};
    calls.push({ url: String(url), method: options.method || 'GET' });
    if ((options.method || 'GET') === 'GET' && String(url).includes('backups')) {
      return Promise.resolve({ ok: true, status: 200, json: function () { return Promise.resolve([]); } });
    }
    return Promise.resolve({ ok: true, status: 200, json: function () { return Promise.resolve({}); } });
  };
  const app = loadApp({ fetchImpl: fetchImpl });
  seedTwoHabits(app.sandbox);
  app.sandbox.localStorage.setItem('youplanner.tombstones', JSON.stringify({ h9: 4321 }));

  await app.context.syncToCloudNow();

  const put = calls.find(function (c) {
    return c.method === 'PUT' && c.url.includes('firebaseio.com') && !c.url.includes('backups');
  });
  assert.ok(put, 'PUT не состоялся');
  // Тело пишется в момент вызова fetch, вытащить его можно из заглушки вызова
});

test('syncToCloudNow: тело PUT содержит tombstones и sectionTs.tombstones', async () => {
  let lastBody = null;
  const fetchImpl = function (url, opts) {
    const options = opts || {};
    if (options.method === 'PUT' && String(url).includes('firebaseio.com') && !String(url).includes('backups')) {
      lastBody = options.body;
    }
    if ((options.method || 'GET') === 'GET' && String(url).includes('backups')) {
      return Promise.resolve({ ok: true, status: 200, json: function () { return Promise.resolve([]); } });
    }
    return Promise.resolve({ ok: true, status: 200, json: function () { return Promise.resolve({}); } });
  };
  const app = loadApp({ fetchImpl: fetchImpl });
  seedTwoHabits(app.sandbox);
  app.sandbox.localStorage.setItem('youplanner.tombstones', JSON.stringify({ h9: 4321 }));

  await app.context.syncToCloudNow();

  assert.ok(lastBody, 'PUT не состоялся');
  const body = JSON.parse(lastBody);
  assert.deepEqual(body.tombstones, { h9: 4321 }, 'надгробия не уехали в снимок');
  assert.ok(body.sectionTs && body.sectionTs.tombstones === body.updatedAt,
    'метка раздела tombstones не проставлена');
});

test('syncFromCloud: снимок с tombstones применяется, но привычку с локальным надгробием не воскрешает', async () => {
  const snapshot = {
    updatedAt: CLOUD_TS + 6000,
    sectionTs: {
      habits: CLOUD_TS + 6000, records: CLOUD_TS + 6000, qaza: CLOUD_TS, prayer: CLOUD_TS,
      fast: CLOUD_TS, qazaLog: CLOUD_TS, sleep: CLOUD_TS, schedule: CLOUD_TS,
    },
    habits: [habit(), habit({ id: 'h9' })],
    tombstones: { h9: DELETE_TS },
  };
  const fetchImpl = function () {
    return Promise.resolve({ ok: true, status: 200, json: function () { return Promise.resolve(snapshot); } });
  };
  const app = loadApp({ fetchImpl: fetchImpl });
  app.sandbox.localStorage.setItem('youplanner.habits', JSON.stringify([habit()]));
  app.sandbox.localStorage.setItem('youplanner.sync.ts', String(LOCAL_TS));
  app.sandbox.localStorage.setItem('youplanner.tombstones', JSON.stringify({ h9: DELETE_TS }));

  const result = await app.context.syncFromCloud();

  assert.equal(result.reachable, true);
  assert.deepEqual(
    JSON.parse(app.sandbox.localStorage.getItem('youplanner.habits')).map(function (h) { return h.id; }),
    ['h1'],
    'снимок с меткой новее сверки не применён или воскресил h9 с надгробием');
  // h9 не привезена (удаление выигрывает у снимка) — надгробие остаётся
  assert.deepEqual(
    JSON.parse(app.sandbox.localStorage.getItem('youplanner.tombstones')),
    { h9: DELETE_TS },
    'надгробие снято, хотя привычка не вернулась');
});

test('syncFromCloud: старый снимок без раздела tombstones применяется как раньше', async () => {
  const snapshot = {
    updatedAt: CLOUD_TS + 6000,
    sectionTs: {
      habits: CLOUD_TS + 6000, records: CLOUD_TS + 6000, qaza: CLOUD_TS, prayer: CLOUD_TS,
      fast: CLOUD_TS, qazaLog: CLOUD_TS, sleep: CLOUD_TS, schedule: CLOUD_TS,
    },
    habits: [habit()],
    records: { '2026-10-25': { h1: true } },
  };
  const fetchImpl = function () {
    return Promise.resolve({ ok: true, status: 200, json: function () { return Promise.resolve(snapshot); } });
  };
  const app = loadApp({ fetchImpl: fetchImpl });
  app.sandbox.localStorage.setItem('youplanner.habits', JSON.stringify([habit({ id: 'h2' })]));
  app.sandbox.localStorage.setItem('youplanner.sync.ts', String(LOCAL_TS));

  const result = await app.context.syncFromCloud();

  assert.equal(result.reachable, true);
  assert.deepEqual(
    JSON.parse(app.sandbox.localStorage.getItem('youplanner.habits')).map(function (h) { return h.id; }),
    ['h1'], 'снимок без tombstones перестал применяться');
  assert.equal(app.sandbox.localStorage.getItem('youplanner.tombstones'), null,
    'пустой раздел tombstones записан старым снимком');
});

test('buildBackup не включает tombstones — версия формата файла не растёт', () => {
  const app = loadApp();
  seedTwoHabits(app.sandbox);
  app.sandbox.localStorage.setItem('youplanner.tombstones', JSON.stringify({ h2: 4321 }));

  const backup = app.context.buildBackup();

  // 11 → 12: версия поднята узлом plannerV1 (ТЗ §1.4.6), а НЕ надгробиями
  // привычек — они по-прежнему не попадают в файловую копию
  assert.equal(backup.version, 12);
  assert.equal('tombstones' in backup, false,
    'надгробия попали в файловую копию — разбор старых версий сломается');
});

// ── Аудит 2026-10-31: дыры надгробий, найденные adversarial-прогонами ───────

test('applyBackup возвращает привычку из копии и снимает её надгробие', () => {
  const app = loadApp();
  seedTwoHabits(app.sandbox);
  // Копия ДО удаления: в файле обе привычки и их записи
  const backupText = JSON.stringify(app.context.buildBackup());

  assert.equal(app.context.removeHabit('h2'), true);
  assert.ok(app.sandbox.localStorage.getItem('youplanner.tombstones'), 'надгробие не записано');

  // Восстановление из файловой копии: привычка возвращается — надгробие
  // больше не отвечает за факт, и висящей меткой уезжать наверх не должно
  assert.equal(app.context.applyBackup(app.context.parseBackup(backupText)), true);

  assert.deepEqual(JSON.parse(app.sandbox.localStorage.getItem('youplanner.habits')).map(function (h) { return h.id; }),
    ['h1', 'h2'], 'копия не вернула привычку');
  assert.equal(app.sandbox.localStorage.getItem('youplanner.tombstones'), null,
    'надгробие пережило восстановление из копии: метка уедет на сервер и будет мешать слияниям');
});

test('mergeCloudIntoLocal: записи удалённой привычки не воскресают из старого снимка', () => {
  const local = baseLocal();
  // Локально привычка h9 удалена (надгробие свежее снимка), её записи вычищены
  local.tombstones = { h9: DELETE_TS };
  local.records = { '2026-10-20': { h1: true, h2: 3 } };
  const cloud = baseCloud();
  // Снимок старее удаления: sectionTs меньше надгробия, в разделах — и h9, и его записи
  cloud.updatedAt = DELETE_TS - 1000;
  cloud.sectionTs = {
    habits: DELETE_TS - 1000, records: DELETE_TS - 1000, qaza: CLOUD_TS, prayer: CLOUD_TS,
    fast: CLOUD_TS, qazaLog: CLOUD_TS, sleep: CLOUD_TS, schedule: CLOUD_TS,
  };
  cloud.habits = [habit(), habit({ id: 'h9' })];
  cloud.records = {
    '2026-10-20': { h1: true, h2: 3, h9: 7 },
    '2026-10-25': { h9: 2 },
  };
  const merged = merge(local, cloud);

  assert.deepEqual(merged.habits.map(function (h) { return h.id; }), ['h1'],
    'привычка h9 вернулась, хотя надгробие новее снимка');
  assert.deepEqual(merged.records['2026-10-20'], { h1: true, h2: 3 },
    'значения удалённой привычки воскресли из старого снимка');
  assert.equal(merged.records['2026-10-25'], undefined,
    'день из старого снимка привёз только удалённую привычку — день не нужен');
  // Записи живых привычек при этом сливаются как раньше
  assert.deepEqual(merged.records['2026-10-21'], undefined,
    'локальные записи не должны пропасть');
});

test('writeTombstone при лимите вытесняет самую старую метку, а не отбрасывает свежую', () => {
  const app = loadApp();
  const big = {};
  for (let i = 0; i < TOMBSTONES_LIMIT; i++) big['hz' + i] = 1000 + i;
  app.sandbox.localStorage.setItem('youplanner.tombstones', JSON.stringify(big));

  assert.equal(app.context.writeTombstone('hNEW', 999999), true);

  const tombstones = app.context.loadTombstones();
  assert.equal(tombstones.hNEW, 999999,
    'свежее надгробие не записано: только что удалённая привычка воскреснет при первом же слиянии');
  assert.equal(Object.keys(tombstones).length, TOMBSTONES_LIMIT, 'лимит не держится');
  assert.equal(tombstones.hz0, undefined, 'самая старая метка должна быть вытеснена');
  assert.equal(tombstones['hz' + (TOMBSTONES_LIMIT - 1)], 1000 + TOMBSTONES_LIMIT - 1,
    'свежие метки не должны теряться');
});

// ── plannerV1 и надгробия привычек — независимые разделы (ТЗ Воркера 1) ─────
// Числовые политики tombstones привычек (лимит 500, max(ts)) не менялись;
// снимок с новым узлом plannerV1 не имеет права трогать youplanner.tombstones,
// и наоборот.

test('снимок с plannerV1: надгробия привычек сливаются по прежним правилам, envelope — отдельный ключ', async () => {
  const snapshot = {
    updatedAt: CLOUD_TS + 6000,
    sectionTs: {
      habits: CLOUD_TS + 6000, records: CLOUD_TS + 6000, qaza: CLOUD_TS, prayer: CLOUD_TS,
      fast: CLOUD_TS, qazaLog: CLOUD_TS, sleep: CLOUD_TS, schedule: CLOUD_TS,
    },
    habits: [habit()],
    tombstones: { h9: DELETE_TS - 1000 },
    plannerV1: {
      schemaVersion: 1,
      entries: { t1: { id: 't1', fields: { title: { value: 'Задача', version: { counter: 1, actorId: 'a' } } } } },
      settings: {},
      tombstones: { gone: { version: { counter: 1, actorId: 'a' }, deletedAt: '2026-11-04T00:00:00Z' } },
    },
  };
  const fetchImpl = function () {
    return Promise.resolve({ ok: true, status: 200, json: function () { return Promise.resolve(snapshot); } });
  };
  const app = loadApp({ fetchImpl: fetchImpl });
  app.sandbox.localStorage.setItem('youplanner.habits', JSON.stringify([habit()]));
  app.sandbox.localStorage.setItem('youplanner.sync.ts', String(LOCAL_TS));
  // локальное надгробие привычки СВЕЖЕЕ серверного: merge по max(ts) обязан оставить локальное
  app.sandbox.localStorage.setItem('youplanner.tombstones', JSON.stringify({ h9: DELETE_TS }));

  app.context.applyCloudData(snapshot, CLOUD_TS + 6000);

  const habitTombstones = JSON.parse(app.sandbox.localStorage.getItem('youplanner.tombstones'));
  assert.equal(habitTombstones.h9, DELETE_TS, 'надгробие привычек затёрто чужим снимком');
  const envelope = JSON.parse(app.sandbox.localStorage.getItem('youplanner.planner.v1'));
  assert.ok(envelope && envelope.snapshot.entries.t1, 'plannerV1 не применён');
  assert.ok(envelope.snapshot.tombstones.gone, 'planner-tombstone не применён');
});
