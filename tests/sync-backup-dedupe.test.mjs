// Тесты копии в узел бэкапов при повторной загрузке страницы (аудит
// 2026-12-16, №71: js/sync/sync.js, backupCloudSnapshot).
//
// Дефект: метка троттлинга копий lastBackupAt живёт в памяти модуля и
// теряется при каждой загрузке страницы, поэтому первая копия снималась
// безусловно. Лимит узла — BACKUP_LIMIT копий: десять открытий подряд
// вытесняли всю прежнюю историю, даже если данные на сервере не менялись.
//
// RED на коде без фикса: тесты «та же версия сервера» — повторная загрузка
// делает PUT в узел копий. Остальные — приёмка-регрессия: изменившийся
// сервер копируется, сервер без ETag копируется по-старому, сорвавшаяся
// копия метку не запоминает.

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { loadApp } from './helpers/load-app.mjs';

const BACKUP_ETAG_KEY = 'youplanner.sync.backup-etag';

function clone(value) {
  return value === undefined ? undefined : JSON.parse(JSON.stringify(value));
}

// «Перезагрузка страницы»: свежая песочница (память модуля пуста) с той же
// панелью хранилища.
function reloadPage(previous, fetchImpl) {
  const next = loadApp({ fetchImpl: fetchImpl });
  const dump = previous.sandbox.localStorage._dump();
  for (const key of Object.keys(dump)) {
    next.sandbox.localStorage.setItem(key, dump[key]);
  }
  return next;
}

// Мини-модель RTDB: корень отвечает снимком snapshot и ETag (etag === null —
// сервер ETag не отдаёт), узел бэкапов — пустым списком ключей на shallow-GET
// и статусом state.copyStatus на PUT копии. Корневой PUT всегда успешен.
function makeFetch(snapshot, etag) {
  const state = {
    etag: etag === undefined ? 'etag-root-1' : etag,
    copyStatus: 200,
  };
  const calls = [];
  function response(status, statusEtag, value) {
    return {
      ok: status >= 200 && status < 300,
      status: status,
      headers: {
        get: function (name) {
          return String(name).toLowerCase() === 'etag' ? statusEtag : null;
        },
      },
      json: function () { return Promise.resolve(clone(value)); },
    };
  }
  const fetchImpl = function (url, opts) {
    const options = opts || {};
    const method = options.method || 'GET';
    const target = String(url);
    const isBackups = target.indexOf('-backups') !== -1;
    const isPlanner = target.indexOf('-planner') !== -1;
    calls.push({ url: target, method: method });
    if (isBackups) {
      // shallow-чтение ключей всегда доступно; сбоит только запись копии
      return Promise.resolve(response(method === 'GET' ? 200 : state.copyStatus, null, null));
    }
    if (isPlanner) return Promise.resolve(response(200, null, null));
    if (method === 'GET') return Promise.resolve(response(200, state.etag, snapshot));
    return Promise.resolve(response(200, state.etag, null));
  };
  fetchImpl.calls = calls;
  fetchImpl.state = state;
  fetchImpl.copyPuts = function () {
    return calls.filter(function (c) {
      return c.method === 'PUT' && c.url.indexOf('-backups') !== -1;
    });
  };
  fetchImpl.backupGets = function () {
    return calls.filter(function (c) {
      return c.method === 'GET' && c.url.indexOf('-backups') !== -1;
    });
  };
  fetchImpl.deletes = function () {
    return calls.filter(function (c) { return c.method === 'DELETE'; });
  };
  fetchImpl.rootPuts = function () {
    return calls.filter(function (c) {
      return c.method === 'PUT' && !c.url.includes('-backups') && !c.url.includes('-planner');
    });
  };
  return fetchImpl;
}

const SNAPSHOT = { updatedAt: 1000, habits: [] };

test('№71: повторная загрузка страницы при той же версии сервера не снимает копию', async () => {
  const fetch1 = makeFetch(SNAPSHOT);
  const first = loadApp({ fetchImpl: fetch1 });
  assert.deepEqual(await first.context.backupCloudSnapshot(), SNAPSHOT);
  assert.equal(fetch1.copyPuts().length, 1, 'первая копия должна сниматься как раньше');

  const fetch2 = makeFetch(SNAPSHOT);
  const second = reloadPage(first, fetch2);
  const copy = await second.context.backupCloudSnapshot();

  assert.equal(fetch2.copyPuts().length, 0,
    'повторная загрузка сняла копию неизменившегося сервера');
  assert.deepEqual(copy, SNAPSHOT, 'вызывающему снимок нужен и без копии');
  assert.equal(fetch2.backupGets().length, 0, 'список ключей копий читается без надобности');
  assert.equal(fetch2.deletes().length, 0, 'ротация запускается без новой копии');
  assert.equal(second.sandbox.localStorage.getItem(BACKUP_ETAG_KEY), 'etag-root-1');
  assert.notEqual(second.run('lastBackupAt'), null,
    'троттлинг должен действовать и тогда, когда копия пропущена');
});

test('№71: сервер изменился с прошлой копии — копия снимается, метка обновляется', async () => {
  const first = loadApp({ fetchImpl: makeFetch(SNAPSHOT) });
  await first.context.backupCloudSnapshot();

  const fetch2 = makeFetch(SNAPSHOT, 'etag-root-2');
  const second = reloadPage(first, fetch2);
  await second.context.backupCloudSnapshot();

  assert.equal(fetch2.copyPuts().length, 1, 'изменившийся сервер не скопирован');
  assert.equal(second.sandbox.localStorage.getItem(BACKUP_ETAG_KEY), 'etag-root-2',
    'метка не обновлена после копии новой версии');
});

test('№71: сервер не отдаёт ETag — копия снимается по-старому', async () => {
  const first = loadApp({ fetchImpl: makeFetch(SNAPSHOT, null) });
  await first.context.backupCloudSnapshot();

  const fetch2 = makeFetch(SNAPSHOT, null);
  const second = reloadPage(first, fetch2);
  await second.context.backupCloudSnapshot();

  assert.equal(fetch2.copyPuts().length, 1,
    'без ETag сравнить версии нечем — копия обязана сниматься');
  assert.equal(second.sandbox.localStorage.getItem(BACKUP_ETAG_KEY), null,
    'без ETag метку запоминать нечем');
});

test('№71: сорвавшаяся копия метку не запоминает — следующая попытка копирует', async () => {
  const fetchImpl = makeFetch(SNAPSHOT);
  const app = loadApp({ fetchImpl });
  fetchImpl.state.copyStatus = 500;
  await app.context.backupCloudSnapshot();
  assert.equal(fetchImpl.copyPuts().length, 1);
  assert.equal(app.sandbox.localStorage.getItem(BACKUP_ETAG_KEY), null,
    'неудачная копия записала метку — сервер остался бы без копии навсегда');
  assert.equal(app.run('lastBackupAt'), null);

  fetchImpl.state.copyStatus = 200;
  await app.context.backupCloudSnapshot();

  assert.equal(fetchImpl.copyPuts().length, 2, 'после сбоя копия не повторена');
  assert.equal(app.sandbox.localStorage.getItem(BACKUP_ETAG_KEY), 'etag-root-1');
});

test('№71: первый обмен после перезагрузки не трогает узел копий, корневой PUT уходит', async () => {
  const fetch1 = makeFetch(SNAPSHOT);
  const first = loadApp({ fetchImpl: fetch1 });
  const firstResponse = await first.context.syncToCloud();
  assert.equal(firstResponse && firstResponse.status, 200);
  assert.equal(fetch1.copyPuts().length, 1);

  const fetch2 = makeFetch(SNAPSHOT);
  const second = reloadPage(first, fetch2);
  const response = await second.context.syncToCloud();

  assert.equal(response && response.status, 200, 'корневой PUT после перезагрузки не ушёл');
  assert.equal(fetch2.rootPuts().length, 1);
  assert.equal(fetch2.copyPuts().length, 0,
    'первый обмен после перезагрузки снял копию неизменившегося сервера');
});
