import { test } from 'node:test';
import assert from 'node:assert/strict';
import { loadApp } from './helpers/load-app.mjs';
import { habit } from './helpers/fixtures.mjs';
import { mergeCloudIntoLocal } from '../js/sync/merge.js';

const KEY = 'youplanner.sync.pending';
const pending = (app) => JSON.parse(JSON.stringify(app.context.loadSyncPending()));
const qaza = { version: 3, cursor: 0, remaining: { fajr: 1, zuhr: 2, asr: 3, maghrib: 4, isha: 5 }, history: [] };

function cloud() {
  return { updatedAt: 5000, habits: [habit({ name: 'Облако' })], records: { '2026-12-16': { h1: true } }, qaza };
}
function mockCloud(snapshot = cloud()) {
  const puts = [];
  const fetchImpl = async (url, opts = {}) => {
    let body = snapshot;
    if (String(url).includes('-planner')) body = null;
    if (String(url).includes('backups')) body = [];
    if (opts.method === 'PUT') {
      if (!String(url).includes('-planner') && !String(url).includes('backups')) puts.push(JSON.parse(opts.body));
      body = null;
    }
    return { ok: true, status: 200, headers: { get: () => '"v1"' }, json: async () => body, text: async () => JSON.stringify(body) };
  };
  return { fetchImpl, puts };
}

test('1. правка habits взводит pending только для habits', () => {
  const app = loadApp();
  assert.equal(app.context.saveHabits([habit()]), true);
  assert.deepEqual(pending(app), { habits: true });
  assert.throws(() => app.context.markSyncPending(), /section required/);
});

test('2. правка qaza взводит pending только для qaza', () => {
  const app = loadApp();
  assert.equal(app.context.saveQaza(qaza), true);
  assert.deepEqual(pending(app), { qaza: true });
});

test('3. несколько разделов накапливают pending и очищаются отдельно', () => {
  const app = loadApp();
  app.context.saveHabits([habit()]);
  app.context.saveRecords({});
  app.context.saveQaza(qaza);
  assert.deepEqual(pending(app), { habits: true, records: true, qaza: true });
  app.context.clearSyncPending('records');
  assert.deepEqual(pending(app), { habits: true, qaza: true });
  app.context.clearSyncPending();
  assert.equal(app.sandbox.localStorage.getItem(KEY), null);
  assert.equal(app.context.hasSyncPending(), false);
});

test('4. pending habits защищает привычку, остальные разделы сливаются', () => {
  const local = { habits: [habit({ name: 'Локально' })], records: {}, qaza: null };
  const merged = mergeCloudIntoLocal(local, cloud(), { localTs: 1, pendingSections: { habits: true } });
  assert.equal(merged.habits[0].name, 'Локально');
  assert.deepEqual(merged.records, cloud().records);
  assert.deepEqual(merged.qaza, qaza);
});

test('5. pending records сохраняет существующий день и принимает новый', () => {
  const local = { habits: [], records: { '2026-12-15': { h1: false } } };
  const remote = cloud();
  remote.records['2026-12-15'] = { h1: true };
  const merged = mergeCloudIntoLocal(local, remote, { localTs: 1, pendingSections: { records: true } });
  assert.deepEqual(merged.records['2026-12-15'], { h1: false });
  assert.deepEqual(merged.records['2026-12-16'], { h1: true });
});

test('6. перезагрузка читает pending из хранилища', () => {
  const first = loadApp();
  first.context.saveHabits([habit()]);
  const second = loadApp();
  second.sandbox.localStorage.setItem(KEY, first.sandbox.localStorage.getItem(KEY));
  assert.deepEqual(pending(second), { habits: true });
  assert.equal(second.context.hasSyncPending('habits'), true);
  assert.equal(second.context.hasSyncPending('records'), false);
});

test('7. первая сверка не затирает pending-раздел серверным снимком', async () => {
  const server = mockCloud();
  const app = loadApp(server);
  app.context.saveHabits([habit({ name: 'Локально' })]);
  await app.context.syncFromCloud();
  assert.equal(app.context.loadHabits()[0].name, 'Локально');
  assert.deepEqual(JSON.parse(JSON.stringify(app.context.loadRecords())), cloud().records);
  assert.equal(app.context.hasSyncPending('habits'), true);
});

test('9. успешный PUT очищает pending всех разделов', async () => {
  const server = mockCloud();
  const app = loadApp(server);
  app.context.saveHabits([habit({ name: 'Локально' })]);
  app.context.saveRecords({ '2026-12-15': { h1: false } });
  await app.context.syncToCloud();
  assert.equal(server.puts.length, 1);
  assert.equal(server.puts[0].habits[0].name, 'Локально');
  assert.equal(app.context.hasSyncPending(), false);
  assert.equal(app.sandbox.localStorage.getItem(KEY), null);
});

test('8. init сохраняет pending до подтверждения отправки', async () => {
  const app = loadApp(mockCloud());
  app.context.saveHabits([habit()]);
  app.run('syncToCloud = function () { globalThis.__pendingAtSend = hasSyncPending("habits"); };');
  app.sandbox.setInterval = () => 0;
  app.sandbox.setTimeout = () => 0;
  app.sandbox.requestAnimationFrame = () => 0;
  app.context.init();
  for (let i = 0; i < 100; i++) await Promise.resolve();
  assert.equal(app.run('globalThis.__pendingAtSend'), true);
  assert.equal(app.context.hasSyncPending('habits'), true);
});

test('10. отказ PUT сохраняет pending после перезагрузки', async () => {
  const server = mockCloud();
  const app = loadApp({ fetchImpl: async (url, opts = {}) => {
    if (opts.method === 'PUT' && !String(url).includes('backups') && !String(url).includes('-planner')) {
      return { ok: false, status: 503, headers: { get: () => null } };
    }
    return server.fetchImpl(url, opts);
  } });
  app.context.saveHabits([habit()]);
  await app.context.syncToCloud();
  assert.equal(app.context.hasSyncPending('habits'), true);
  const next = loadApp();
  next.sandbox.localStorage.setItem(KEY, app.sandbox.localStorage.getItem(KEY));
  assert.equal(next.context.hasSyncPending('habits'), true);
});

test('11. finalTs: Lamport-бамп безусловный — равенство, час, год вперёд и назад', async () => {
  // Б-1 (часть 1): updatedAt — версия, а не время. Раньше при отставании
  // сервера больше часа (MARGIN) бамп cloudTs + 1 не применялся, и публикация
  // устройства с отставшими часами могла уменьшить версию сервера. Теперь
  // bump безусловный при cloudTs > 0: finalTs = max(localNow, cloudTs + 1).
  const now = 1800000000000;
  const YEAR = 365 * 24 * 60 * 60 * 1000;
  for (const offset of [-1, 0, 1, 3600000, 3600001, YEAR, -YEAR]) {
    const server = mockCloud({ updatedAt: now + offset });
    const app = loadApp(server);
    app.run(`Date.now = function () { return ${now}; };`);
    app.context.saveHabits([habit()]);
    await app.context.syncToCloud();
    assert.equal(server.puts.length, 1);
    const expected = Math.max(now, now + offset + 1);
    assert.equal(server.puts[0].updatedAt, expected, `offset=${offset}`);
    assert.equal(app.context.syncTs(), expected);
  }
});

test('11b. часы устройства отстали на год — updatedAt не уменьшается (≥ cloudTs + 1)', async () => {
  const cloudTs = 1800000000000;
  const YEAR = 365 * 24 * 60 * 60 * 1000;
  const now = cloudTs - YEAR;
  const server = mockCloud({ updatedAt: cloudTs });
  const app = loadApp(server);
  app.run(`Date.now = function () { return ${now}; };`);
  app.context.saveHabits([habit()]);
  await app.context.syncToCloud();
  assert.equal(server.puts.length, 1);
  assert.equal(server.puts[0].updatedAt, cloudTs + 1,
    'публикация с отставшими часами уменьшила updatedAt сервера');
  assert.equal(app.context.syncTs(), cloudTs + 1);
});

test('12. после 412 finalTs пересчитывается по новому снимку', async () => {
  const now = 1800000000000;
  let snapshot = { updatedAt: now };
  const puts = [];
  const app = loadApp({ fetchImpl: async (url, opts = {}) => {
    let body = snapshot;
    if (String(url).includes('-planner')) body = null;
    if (String(url).includes('backups')) body = [];
    if (opts.method === 'PUT' && !String(url).includes('backups') && !String(url).includes('-planner')) {
      puts.push(JSON.parse(opts.body));
      if (puts.length === 1) {
        snapshot = { updatedAt: now + 100 };
        return { ok: false, status: 412, headers: { get: () => '"v2"' } };
      }
    }
    return { ok: true, status: 200, headers: { get: () => '"v2"' }, json: async () => body, text: async () => JSON.stringify(body) };
  } });
  app.run(`Date.now = function () { return ${now}; };`);
  app.context.saveHabits([habit()]);
  await app.context.syncToCloud();
  assert.equal(puts.length, 2);
  assert.equal(puts[0].updatedAt, now + 1);
  assert.equal(puts[1].updatedAt, now + 101);
  assert.equal(app.context.syncTs(), now + 101);
});

test('13. нетронутый раздел сохраняет облачную метку или ноль', async () => {
  const server = mockCloud({ updatedAt: 5000, sectionTs: { records: 42, sleep: 0 } });
  const app = loadApp(server);
  app.context.saveHabits([habit()]);
  await app.context.syncToCloud();
  const body = server.puts[0];
  assert.equal(body.sectionTs.habits, body.updatedAt);
  assert.equal(body.sectionTs.records, 42);
  assert.equal(body.sectionTs.sleep, 0);
  assert.equal(app.context.computeSectionTs('records', 999, undefined, 0), 0);
});

test('14. sectionTs сохраняет максимум облачной, локальной и отправляемой метки', () => {
  const app = loadApp();
  const compute = app.context.computeSectionTs;
  assert.equal(compute('qaza', 100, 300, 200), 300);
  assert.equal(compute('qaza', 100, 200, 400), 400);
  assert.equal(compute('qaza', 500, 200, 400), 500);
  assert.equal(compute('qaza', 500, 200, 0), 200);
  assert.equal(compute('qaza', 500, 200, '400'), 200);
});

test('15. pending четырёх разделов повышает их sectionTs', async () => {
  const now = 1800000000000;
  const server = mockCloud({ updatedAt: now - 100, sectionTs: { habits: 1, records: 2, qazaLog: 3, sleep: 4 } });
  const app = loadApp(server);
  app.run(`Date.now = function () { return ${now}; };`);
  for (const section of ['habits', 'records', 'qazaLog', 'sleep']) {
    app.context.markSyncPending(section);
  }
  await app.context.syncToCloud();
  assert.equal(server.puts.length, 1);
  for (const section of ['habits', 'records', 'qazaLog', 'sleep']) {
    assert.equal(server.puts[0].sectionTs[section], now, section);
  }
});

test('16. CAS не уменьшает finalTs при откате часов и меньшей метке перечитанного снимка', async () => {
  const now = 1800000000000;
  let snapshot = { updatedAt: now + 100 };
  const puts = [];
  let app;
  const server = mockCloud();
  app = loadApp({ fetchImpl: async (url, opts = {}) => {
    const root = !String(url).includes('backups') && !String(url).includes('-planner');
    if (!root) return server.fetchImpl(url, opts);
    if (opts.method === 'PUT') {
      puts.push(JSON.parse(opts.body));
      if (puts.length === 1) {
        snapshot = { updatedAt: now + 50 };
        app.run(`Date.now = function () { return ${now - 1000}; };`);
        return { ok: false, status: 412, headers: { get: () => '"v2"' } };
      }
    }
    return { ok: true, status: 200, headers: { get: () => '"v2"' }, json: async () => snapshot };
  } });
  app.run(`Date.now = function () { return ${now}; };`);
  app.context.saveHabits([habit()]);
  await app.context.syncToCloud();
  assert.equal(puts.length, 2);
  assert.equal(puts[0].updatedAt, now + 101);
  assert.equal(puts[1].updatedAt, now + 101);
  assert.equal(app.context.syncTs(), now + 101);
});
