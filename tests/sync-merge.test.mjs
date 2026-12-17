// Тесты слияния снимков (js/sync/merge.js) — гонка бэкапов двух устройств,
// аудит 2026-10-31.
//
// Контракт: mergeCloudIntoLocal возвращает слитый снимок или null (сервер
// не новее последней сверки — сливать нечего). Коллекции с ключами (привычки
// по id, записи по дате, дни сна, тройки журнала каза) сливаются аддитивно;
// цельные разделы (qaza/prayer/fast/schedule, скаляры сна) применяются
// с сервера только при метке раздела строго новее локальной сверки и только
// без pending. При pending слияние консервативно: только «заполнение дыр».
// Интеграционная часть проверяет syncToCloudNow: перед PUT снимок сервера
// сливается и применяется локально, наверх уходит объединение.

import { test } from 'node:test';
import assert from 'node:assert/strict';
import {
  mergeCloudIntoLocal, mergeHabitsById, mergeQazaLogEntries,
  mergeRecordsByDay, mergeSleepHistories, sectionTsOf,
  unwrapSection, sectionEnvelopeWins,
} from '../js/sync/merge.js';
import { loadApp } from './helpers/load-app.mjs';
import { habit } from './helpers/fixtures.mjs';

const LOCAL_TS = 1000;
const CLOUD_TS = 5000;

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

// ── Сервер не новее: слияния нет ────────────────────────────────────────────

test('сервер не новее последней сверки — слияния нет', () => {
  assert.equal(merge(baseLocal(), baseCloud(), { localTs: CLOUD_TS }), null);
  assert.equal(merge(baseLocal(), { updatedAt: LOCAL_TS }), null);
  assert.equal(merge(baseLocal(), null), null);
});

// ── Записи по дням ──────────────────────────────────────────────────────────

test('записи: чужие дни приезжают, локальные остаются', () => {
  const merged = merge(baseLocal(), baseCloud());
  assert.deepEqual(Object.keys(merged.records).sort(), ['2026-10-20', '2026-10-25']);
  assert.deepEqual(merged.records['2026-10-20'], { h2: true });
  assert.deepEqual(merged.records['2026-10-25'], { h1: true });
});

test('записи: разошедшееся поле дня уходит серверу, локальные-only поля живут', () => {
  const local = baseLocal();
  local.records['2026-10-25'] = { h2: true, h8: { value: 3, level: 2 } };
  const cloud = baseCloud();
  cloud.records['2026-10-25'] = { h2: false };
  const merged = merge(local, cloud);
  assert.deepEqual(merged.records['2026-10-25'], { h2: false, h8: { value: 3, level: 2 } });
});

test('записи при pending: существующий день не трогается, новый приезжает', () => {
  const local = baseLocal();
  local.records['2026-10-25'] = { h2: false };
  const merged = merge(local, baseCloud(), { pendingSections: { records: true } });
  assert.deepEqual(merged.records['2026-10-25'], { h2: false }, 'pending-правку затёрло сервером');
  assert.deepEqual(merged.records['2026-10-20'], { h2: true });
});

// ── Привычки ────────────────────────────────────────────────────────────────

test('привычки: чужая дописывается в конец, порядок локального сохранён', () => {
  const local = baseLocal();
  local.habits = [habit({ id: 'h1' }), habit({ id: 'h2' })];
  const cloud = baseCloud();
  cloud.habits = [habit({ id: 'h3' }), habit({ id: 'h1', name: 'Серверное имя' })];
  const merged = merge(local, cloud);
  assert.deepEqual(merged.habits.map(function (h) { return h.id; }), ['h1', 'h2', 'h3']);
  assert.equal(merged.habits[0].name, 'Серверное имя', 'разошедшийся id должен уйти серверу без pending');
});

test('привычки при pending: совпадающий id остаётся локальным, чужой приезжает', () => {
  const local = baseLocal();
  local.habits = [habit({ id: 'h1', name: 'Локальное имя' })];
  const cloud = baseCloud();
  cloud.habits = [habit({ id: 'h1', name: 'Серверное имя' }), habit({ id: 'h9' })];
  const merged = merge(local, cloud, { pendingSections: { habits: true } });
  assert.equal(merged.habits[0].name, 'Локальное имя');
  assert.deepEqual(merged.habits.map(function (h) { return h.id; }), ['h1', 'h9']);
});

// ── Цельные разделы: LWW по метке раздела ───────────────────────────────────

test('цельные разделы применяются, когда метка раздела строго новее', () => {
  const merged = merge(baseLocal(), baseCloud());
  assert.equal(merged.qaza.cursor, 0, 'qaza не взят с сервера');
  assert.equal(merged.prayer.madhhab, 'shafi', 'prayer не взят с сервера');
  assert.equal(merged.fast.remaining, 9, 'fast не взят с сервера');
  assert.equal(merged.sleep.realSleepMin, 345, 'скаляры сна не взяты с сервера');
});

test('устаревший по метке раздел остаётся локальным', () => {
  const cloud = baseCloud();
  cloud.sectionTs.qaza = LOCAL_TS;
  cloud.sectionTs.prayer = LOCAL_TS - 1;
  const merged = merge(baseLocal(), cloud);
  assert.equal(merged.qaza.cursor, 3, 'qaza с равной меткой должен остаться локальным');
  assert.equal(merged.prayer.madhhab, 'hanafi', 'prayer со старой меткой должен остаться локальным');
});

test('без sectionTs меткой раздела считается updatedAt снимка', () => {
  const cloud = baseCloud();
  delete cloud.sectionTs;
  const merged = merge(baseLocal(), cloud);
  assert.equal(merged.qaza.cursor, 0);
  assert.equal(sectionTsOf(cloud, 'qaza', CLOUD_TS), CLOUD_TS);
  assert.equal(sectionTsOf({}, 'qaza', CLOUD_TS), CLOUD_TS);
});

test('цельные разделы при pending: локально правленный раздел не трогается', () => {
  // pending защищает раздел, у которого есть неотправленная локальная правка.
  // Признак правки — её метка записи (section-writes): её ставит saveX вне
  // нормализующего чтения. Раздел без метки — дефолт первого запуска, и
  // серверный конверт обязан приехать (см. qaza-clean-device.test.mjs).
  const sectionWrites = { qaza: LOCAL_TS + 1, prayer: LOCAL_TS + 1, fast: LOCAL_TS + 1 };
  const merged = merge(baseLocal(), baseCloud(), { pendingSections: { qaza: true, prayer: true, fast: true, sleep: true }, sectionWrites });
  assert.equal(merged.qaza.cursor, 3);
  assert.equal(merged.prayer.madhhab, 'hanafi');
  assert.equal(merged.fast.remaining, 2);
  assert.equal(merged.sleep.realSleepMin, null, 'скаляры сна затёрты при pending');
});

// ── LWW-конверты цельных разделов (P1-3) ────────────────────────────────────
// qaza/prayer/fast/schedule ходят в снимке в конвертах {v, ts}: v — полезные
// данные раздела, ts — часы отправителя на момент ЗАПИСИ раздела. Побеждает
// больший ts; при равенстве — локальная версия (детерминированно); раздел
// без конверта (старый клиент) считается ts=0: конверт побеждает его при
// первом же обмене, а он сам не затирает свежий конверт. Оба без конвертов —
// прежнее правило (метка раздела/снимка против последней сверки).

test('unwrapSection: конверт разворачивается, legacy-раздел читается с ts=0', () => {
  const payload = { version: 3, cursor: 0 };
  assert.deepEqual(unwrapSection({ v: payload, ts: 100 }), { v: payload, ts: 100 });
  assert.deepEqual(unwrapSection(payload), { v: payload, ts: 0 },
    'legacy-раздел без конверта должен читаться с нулевой меткой');
  assert.deepEqual(unwrapSection(null), { v: null, ts: 0 });
  assert.deepEqual(unwrapSection({ v: payload }), { v: { v: payload }, ts: 0 },
    'объект с v без числовой ts — не конверт');
  assert.deepEqual(unwrapSection({ v: payload, ts: 'завтра' }), { v: { v: payload, ts: 'завтра' }, ts: 0 },
    'не-числовая ts — не конверт');
});

test('sectionEnvelopeWins: больше ts — облако, равенство — локальное, 0 против 0 — прежнее правило', () => {
  assert.equal(sectionEnvelopeWins(300, 200), true);
  assert.equal(sectionEnvelopeWins(100, 200), false);
  assert.equal(sectionEnvelopeWins(200, 200), false,
    'при равенстве ts побеждает локальная версия');
  assert.equal(sectionEnvelopeWins(100, 0), true,
    'конверт побеждает legacy-раздел при первом же обмене');
  assert.equal(sectionEnvelopeWins(0, 200), false,
    'legacy-раздел не затирает локальный конверт');
  assert.equal(sectionEnvelopeWins(0, 0, true), true,
    'оба без конвертов — прежнее правило вызывающего');
  assert.equal(sectionEnvelopeWins(0, 0, false), false);
  assert.equal(sectionEnvelopeWins('300', 200), true, 'строковая метка приводится к числу');
});

test('конверт с меткой записи: новее локальной правки — применяется, старее — нет', () => {
  const cloud = baseCloud();
  cloud.qaza = { v: baseCloud().qaza, ts: CLOUD_TS + 5000 };

  const newer = merge(baseLocal(), cloud, { sectionWrites: { qaza: CLOUD_TS } });
  assert.equal(newer.qaza.cursor, 0, 'конверт новее локальной записи — должен примениться');

  const older = merge(baseLocal(), cloud, { sectionWrites: { qaza: CLOUD_TS + 9000 } });
  assert.equal(older.qaza.cursor, 3, 'локальная правка новее конверта затёрта быть не должна');
});

test('publish-метка sectionTs не отменяет сравнения конвертов', () => {
  const cloud = baseCloud();
  // Снимок опубликован позже (sectionTs.qaza = CLOUD_TS > localTs), но сам
  // раздел записан на отправителе давно: решает метка записи, не публикации
  cloud.qaza = { v: baseCloud().qaza, ts: LOCAL_TS - 500 };
  const merged = merge(baseLocal(), cloud, { sectionWrites: { qaza: LOCAL_TS } });
  assert.equal(merged.qaza.cursor, 3,
    'конверт старее локальной записи, хотя снимок опубликован позже — раздел затёрт');
});

test('legacy-раздел снимка не затирает локальный конверт; оба legacy — прежнее правило', () => {
  const cloud = baseCloud(); // qaza — «голый» раздел, как у старого клиента
  const kept = merge(baseLocal(), cloud, { sectionWrites: { qaza: CLOUD_TS + 1 } });
  assert.equal(kept.qaza.cursor, 3, 'голый раздел стёр локальный конверт');

  const legacyApplied = merge(baseLocal(), cloud, {});
  assert.equal(legacyApplied.qaza.cursor, 0,
    'оба раздела legacy — прежнее правило (метка раздела против последней сверки)');
});

test('конверт принимается устройством без локальной метки (первый обмен)', () => {
  const cloud = baseCloud();
  cloud.qaza = { v: baseCloud().qaza, ts: CLOUD_TS };
  const merged = merge(baseLocal(), cloud, { sectionWrites: {} });
  assert.equal(merged.qaza.cursor, 0,
    'новый формат должен побеждать legacy при первом же обмене');
});

// ── Сон: история ────────────────────────────────────────────────────────────

test('история сна: дни объединяются, разошедшийся день уходит серверу, сортировка по дате', () => {
  const cloud = baseCloud();
  cloud.sleep.history = [
    { date: '2026-10-20', bed: '22:00', fall: 10, wake: '05:00', actualWake: '05:00', sleepMin: 410 },
    { date: '2026-10-25', bed: '23:00', fall: 15, wake: '06:30', actualWake: '06:30', sleepMin: 435 },
  ];
  const merged = merge(baseLocal(), cloud);
  assert.deepEqual(merged.sleep.history.map(function (e) { return e.date; }), ['2026-10-20', '2026-10-25']);
  assert.equal(merged.sleep.history[0].bed, '22:00', 'разошедшийся день должен уйти серверу');
});

test('история сна при pending: только заполнение дыр', () => {
  const cloud = baseCloud();
  cloud.sleep.history = [
    { date: '2026-10-20', bed: '22:00', fall: 10, wake: '05:00', actualWake: '05:00', sleepMin: 410 },
    { date: '2026-10-25', bed: '23:00', fall: 15, wake: '06:30', actualWake: '06:30', sleepMin: 435 },
  ];
  const merged = merge(baseLocal(), cloud, { pendingSections: { sleep: true } });
  assert.equal(merged.sleep.history[0].bed, '23:30', 'существующий день затёрт при pending');
  assert.equal(merged.sleep.history.length, 2, 'недостающий день не приехал');
});

// ── Журнал каза ─────────────────────────────────────────────────────────────

test('журнал каза: записи объединяются, дубликаты не плодятся, since не переезжает', () => {
  const local = baseLocal();
  local.qazaLog.entries = [
    { date: '2026-10-02', namaz: 'fajr', source: 'done' },
    { date: '2026-10-03', namaz: 'zuhr', source: 'manual' },
  ];
  const cloud = baseCloud();
  cloud.qazaLog.entries = [
    { date: '2026-10-02', namaz: 'fajr', source: 'done' }, // тот же — уже есть
    { date: '2026-10-06', namaz: 'isha', source: 'done' },
  ];
  const merged = merge(local, cloud);
  assert.deepEqual(merged.qazaLog.entries, [
    { date: '2026-10-02', namaz: 'fajr', source: 'done' },
    { date: '2026-10-03', namaz: 'zuhr', source: 'manual' },
    { date: '2026-10-06', namaz: 'isha', source: 'done' },
  ]);
  assert.equal(merged.qazaLog.since, '2026-10-01', 'окно журнала переехало');
});

test('журнал каза при pending не трогается, без локального журнала — берётся серверный', () => {
  const merged = merge(baseLocal(), baseCloud(), { pendingSections: { qazaLog: true } });
  assert.deepEqual(merged.qazaLog.entries, [{ date: '2026-10-02', namaz: 'fajr', source: 'done' }]);

  const local = baseLocal();
  local.qazaLog = null;
  const adopted = merge(local, baseCloud());
  assert.equal(adopted.qazaLog.since, '2026-10-05');
});

test('mergeQazaLogEntries: одинаковые записи одной стороны не схлопываются', () => {
  const entry = { date: '2026-10-02', namaz: 'fajr', source: 'manual' };
  const merged = mergeQazaLogEntries([entry, entry], []);
  assert.equal(merged.length, 2, 'два ручных добавления — законная история');
});

// ── Архив ───────────────────────────────────────────────────────────────────

test('архив: месяцы объединяются, since уразы берётся минимум', () => {
  const local = baseLocal();
  local.archive = {
    version: 1,
    sleep: { months: { '2024-09': { days: 30, totalMin: 13000, excluded: 1 } } },
    fast: { months: { '2024-09': { done: 12, added: 3 } }, since: '2024-09-05' },
    qaza: { months: {} },
    records: { months: { '2024-09': { days: 28, habits: {} } } },
  };
  const cloud = baseCloud();
  cloud.archive = {
    version: 1,
    sleep: { months: {} },
    fast: { months: { '2024-10': { done: 5, added: 0 } }, since: '2024-10-01' },
    qaza: { months: { '2024-09': { done: 90, manual: 2 } } },
    records: { months: {} },
  };
  const merged = merge(local, cloud);
  assert.deepEqual(Object.keys(merged.archive.sleep.months), ['2024-09']);
  assert.deepEqual(Object.keys(merged.archive.fast.months).sort(), ['2024-09', '2024-10']);
  assert.equal(merged.archive.fast.since, '2024-09-05');
  assert.deepEqual(Object.keys(merged.archive.qaza.months), ['2024-09']);
  assert.deepEqual(Object.keys(merged.archive.records.months), ['2024-09']);
});

// ── Чистые помощники ────────────────────────────────────────────────────────

test('mergeRecordsByDay: битый день снимка пропускается', () => {
  const merged = mergeRecordsByDay({ '2026-10-20': { h2: true } }, { '2026-10-25': null }, true);
  assert.deepEqual(merged, { '2026-10-20': { h2: true } });
});

test('mergeHabitsById: битые элементы и дубликаты id пропускаются', () => {
  const merged = mergeHabitsById(
    [habit({ id: 'h1' }), null, habit({ id: 'h1', name: 'дубль' })],
    [habit({ id: 'h2' }), null, { id: null }],
    false
  );
  assert.deepEqual(merged.map(function (h) { return h.id; }), ['h1', 'h2']);
});

// ── Интеграция: syncToCloudNow сливает перед PUT ────────────────────────────

function makeMergeFetch(previousSnapshot) {
  const calls = [];
  const fetchImpl = function (url, opts) {
    const options = opts || {};
    const method = options.method || 'GET';
    calls.push({ url: String(url), method: method, body: options.body });
    if (method === 'GET' && String(url).includes('backups')) {
      return Promise.resolve({ ok: true, status: 200, json: function () { return Promise.resolve([]); } });
    }
    if (method === 'GET') {
      return Promise.resolve({ ok: true, status: 200, json: function () { return Promise.resolve(previousSnapshot); } });
    }
    return Promise.resolve({ ok: true, status: 200, json: function () { return Promise.resolve({}); } });
  };
  fetchImpl.calls = calls;
  fetchImpl.mainPut = function () {
    for (let i = 0; i < calls.length; i++) {
      const call = calls[i];
      if (call.method === 'PUT' && call.url.includes('firebaseio.com') && !call.url.includes('backups')) return call;
    }
    return null;
  };
  return fetchImpl;
}

test('syncToCloudNow: снимок сервера новее — PUT уезжает объединением, локальное обновлено', async () => {
  const previous = baseCloud();
  const fetchImpl = makeMergeFetch(previous);
  const app = loadApp({ fetchImpl: fetchImpl });

  // Локальное состояние и метка последней сверки старше снимка
  const seed = baseLocal();
  app.sandbox.localStorage.setItem('youplanner.habits', JSON.stringify(seed.habits));
  app.sandbox.localStorage.setItem('youplanner.records', JSON.stringify(seed.records));
  app.sandbox.localStorage.setItem('youplanner.sync.ts', String(LOCAL_TS));
  app.run("globalThis.__applied = 0;");
  app.run("bus.on('sync:applied', function () { globalThis.__applied++; });");

  await app.context.syncToCloudNow();

  const put = fetchImpl.mainPut();
  assert.ok(put, 'PUT не состоялся');
  const body = JSON.parse(put.body);
  assert.deepEqual(Object.keys(body.records).sort(), ['2026-10-20', '2026-10-25'],
    'PUT должен нести объединение записей, а не перезапись');
  assert.equal(body.sectionTs.records, previous.sectionTs.records,
    'нетронутые записи должны сохранить облачную метку раздела');
  assert.deepEqual(body.archive, previous.archive,
    'слитый архив (локального не было) должен уехать в PUT');
  // Слияние применено локально: чужой день уже в хранилище
  const localRecords = JSON.parse(app.sandbox.localStorage.getItem('youplanner.records'));
  assert.deepEqual(Object.keys(localRecords).sort(), ['2026-10-20', '2026-10-25']);
  // Метка сверки сдвинулась на время отправки
  assert.ok(Number(app.sandbox.localStorage.getItem('youplanner.sync.ts')) > LOCAL_TS,
    'SYNC_TS не записан после PUT');
  assert.equal(app.run('globalThis.__applied'), 1, 'sync:applied не эмитился на слиянии');
});

// ── B.2: гонка между первым GET и PUT закрывается условной записью ──────────
// Гонка двух устройств: между первым GET (внутри backupCloudSnapshot) и PUT
// другое устройство успевает отправить свой снимок — безусловный PUT стёр бы
// его безвозвратно. Контрольный GET перед PUT убран (Г1): гонку ловит сервер —
// PUT с устаревшим If-Match получает 412, цикл перечитывает снимок, сливает
// его (слияние в ветке 412) и повторяет PUT, наверх уезжает уже объединение
// с чужой правкой.

test('syncToCloudNow: чужой PUT между нашим GET и PUT — 412, слияние в ветке 412, повторный PUT несёт свежее', async () => {
  const oldSnapshot = baseCloud();
  const freshSnapshot = baseCloud();
  // Чужой PUT успел между нашим GET и нашим PUT: метка свежее, раздел records
  // получил день, которого не было в первом снимке
  const freshTs = CLOUD_TS + 1000;
  freshSnapshot.updatedAt = freshTs;
  Object.keys(freshSnapshot.sectionTs).forEach(function (key) {
    freshSnapshot.sectionTs[key] = freshTs;
  });
  freshSnapshot.records['2026-10-26'] = { h3: true };

  // Модель сервера — как makeCasServer в planner-sync.test.mjs: GET отдаёт
  // ETag, PUT с чужим If-Match → 412. Чужая запись применяется при первом
  // PUT, чтобы наш GET прошёл по старому ETag, а условный PUT получил 412.
  const state = { snapshot: oldSnapshot, etag: 'etag-1', etagSeq: 1, raceApplied: false, statuses: [] };
  const calls = [];
  const fetchImpl = function (url, opts) {
    const options = opts || {};
    const method = options.method || 'GET';
    const headers = options.headers || {};
    calls.push({ url: String(url), method, headers, body: options.body });
    if (method === 'GET' && String(url).includes('backups')) {
      return Promise.resolve({ ok: true, status: 200, json: function () { return Promise.resolve([]); } });
    }
    if (method === 'GET') {
      const etag = state.etag;
      return Promise.resolve({
        ok: true, status: 200,
        headers: { get: function (name) { return String(name).toLowerCase() === 'etag' ? etag : null; } },
        json: function () { return Promise.resolve(state.snapshot); },
      });
    }
    if (String(url).includes('backups')) {
      return Promise.resolve({ ok: true, status: 200, json: function () { return Promise.resolve({}); } });
    }
    // PUT корня: сначала отрабатывает чужой писатель (гонка), затем
    // условная запись по If-Match — как настоящий RTDB-REST
    if (!state.raceApplied) {
      state.raceApplied = true;
      state.snapshot = freshSnapshot;
      state.etagSeq += 1;
      state.etag = 'etag-' + state.etagSeq;
    }
    const match = headers['If-Match'];
    if (match && match !== state.etag) {
      state.statuses.push(412);
      return Promise.resolve({ ok: false, status: 412, json: function () { return Promise.resolve({ error: 'conflict' }); } });
    }
    state.snapshot = JSON.parse(options.body);
    state.etagSeq += 1;
    state.etag = 'etag-' + state.etagSeq;
    state.statuses.push(200);
    return Promise.resolve({ ok: true, status: 200, json: function () { return Promise.resolve({}); } });
  };
  fetchImpl.mainPuts = function () {
    return calls.filter(function (c) {
      return c.method === 'PUT' && c.url.includes('firebaseio.com') && !c.url.includes('backups');
    });
  };
  fetchImpl.mainGetCount = function () {
    return calls.filter(function (c) {
      return c.method === 'GET' && c.url.includes('firebaseio.com') && !c.url.includes('backups');
    }).length;
  };

  const app = loadApp({ fetchImpl: fetchImpl });
  const seed = baseLocal();
  app.sandbox.localStorage.setItem('youplanner.habits', JSON.stringify(seed.habits));
  app.sandbox.localStorage.setItem('youplanner.records', JSON.stringify(seed.records));
  app.sandbox.localStorage.setItem('youplanner.sync.ts', String(LOCAL_TS));

  await app.context.syncToCloudNow();

  // Контрольного GET перед PUT больше нет: основной GET один, второй —
  // перечитывание в ветке 412
  assert.equal(fetchImpl.mainGetCount(), 2, 'ожидается GET бэкапа и перечитывание после 412');
  const puts = fetchImpl.mainPuts();
  assert.equal(puts.length, 2, 'ожидается 412 на первом PUT и повторная попытка после слияния');
  assert.deepEqual(state.statuses, [412, 200], 'сервер должен был ответить 412, затем 200');
  assert.ok(puts[0].headers['If-Match'], 'первый PUT пошёл без If-Match при известном ETag');
  assert.notEqual(puts[1].headers['If-Match'], puts[0].headers['If-Match'],
    'повторный PUT обязан пойти по свежему ETag');
  const body = JSON.parse(puts[1].body);
  assert.deepEqual(Object.keys(body.records).sort(),
    ['2026-10-20', '2026-10-25', '2026-10-26'],
    'повторный PUT должен нести слияние со свежим снимком: день 2026-10-26 приехал перечитыванием после 412 и не должен быть затёрт');
  // Обе правки живы: чужой день в принятом сервером снимке и локально
  assert.ok(state.snapshot.records['2026-10-26'], 'чужая правка затёрта принятым снимком');
  const localRecords = JSON.parse(app.sandbox.localStorage.getItem('youplanner.records'));
  assert.deepEqual(Object.keys(localRecords).sort(), ['2026-10-20', '2026-10-25', '2026-10-26'],
    'слияние ветки 412 не применено локально');
});

test('syncToCloudNow: сервер не новее — слияния нет, PUT уходит как раньше', async () => {
  const previous = baseCloud();
  previous.updatedAt = LOCAL_TS;
  delete previous.sectionTs;
  const fetchImpl = makeMergeFetch(previous);
  const app = loadApp({ fetchImpl: fetchImpl });

  const seed = baseLocal();
  app.sandbox.localStorage.setItem('youplanner.habits', JSON.stringify(seed.habits));
  app.sandbox.localStorage.setItem('youplanner.records', JSON.stringify(seed.records));
  app.sandbox.localStorage.setItem('youplanner.sync.ts', String(LOCAL_TS));
  app.run("globalThis.__applied = 0;");
  app.run("bus.on('sync:applied', function () { globalThis.__applied++; });");

  await app.context.syncToCloudNow();

  const put = fetchImpl.mainPut();
  assert.ok(put, 'PUT не состоялся');
  const body = JSON.parse(put.body);
  assert.deepEqual(Object.keys(body.records), ['2026-10-20']);
  assert.equal(app.run('globalThis.__applied'), 0, 'sync:applied без слияния');
});

// ── plannerV1 (ТЗ Воркера 1): аддитивное подключение ────────────────────────
// Раздел plannerV1 сливается НЕ здесь (он живёт в локальном envelope и
// разрешается mergePlannerV1/planPlannerApply в js/sync/sync.js). Здесь
// закрепляется обратное: чужой/новый узел plannerV1 не влияет на прежние
// правила слияния разделов, а legacy-разделы не уходят в envelope-путь.

test('plannerV1: снимок с новым узлом не меняет слияние legacy-разделов', () => {
  const cloud = baseCloud();
  cloud.plannerV1 = {
    schemaVersion: 1,
    entries: { t1: { id: 't1', fields: { title: { value: 'Из planner', version: { counter: 1, actorId: 'a' } } } } },
    settings: {},
    tombstones: {},
  };
  const merged = merge(baseLocal(), cloud);
  assert.deepEqual(Object.keys(merged.records).sort(), ['2026-10-20', '2026-10-25'],
    'узел plannerV1 сдвинул слияние записей');
  assert.equal(merged.qaza.cursor, 0, 'узел plannerV1 сдвинул цельные разделы');
  assert.equal(merged.plannerV1, undefined,
    'mergeCloudIntoLocal не должен возвращать plannerV1 — у раздела свой путь через envelope');
});

test('plannerV1: отсутствие узла у старого снимка — прежнее поведение без изменений', () => {
  const old = baseCloud();
  delete old.plannerV1;
  const merged = merge(baseLocal(), old);
  assert.deepEqual(merged.habits.map(function (h) { return h.id; }), ['h1']);
});
