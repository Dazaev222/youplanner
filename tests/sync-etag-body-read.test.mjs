// Регрессия №4 (P0): ETag присваивался до чтения тела ответа GET.
// При обрыве/ошибке response.json() lastCloudEtag уже указывал на новый
// серверный снимок, а lastCloudSnapshot оставался старым (или null). Гейт
// «нет метки — PUT отложен» не срабатывал, и следующий PUT уходил с If-Match
// по НОВОЙ метке и телом по СТАРОМУ снимку — сервер принимал его и терял
// чужие правки (включая diaryV1 и разделы, которых клиент не знает).
// Фикс: сначала json(), затем атомарно снимок и метка; при сбое пара
// «метка+снимок» остаётся от предыдущего успешного чтения.

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { loadApp } from './helpers/load-app.mjs';
import { habit } from './helpers/fixtures.mjs';

function clone(value) {
  return value === undefined ? undefined : JSON.parse(JSON.stringify(value));
}

function makeResponse(value, status, etag, failJson) {
  return {
    ok: status >= 200 && status < 300,
    status: status,
    headers: {
      get(name) { return String(name).toLowerCase() === 'etag' ? etag : null; },
    },
    json: async function () {
      if (failJson) throw new Error('обрыв чтения тела ответа');
      return clone(value);
    },
  };
}

function makeServer(initialRoot) {
  let root = clone(initialRoot);
  let etag = 'etag-root-1';
  let seq = 1;
  let failNextRootJson = false;
  const calls = [];
  const attempts = [];

  async function fetchImpl(url, opts) {
    const target = String(url);
    const options = opts || {};
    const method = options.method || 'GET';
    const headers = options.headers || {};
    calls.push({ url: target, method: method, headers: headers, body: options.body });

    if (target.includes('-planner') || target.includes('-backups')) {
      return makeResponse(null, 200, null, false);
    }
    if (method === 'GET') {
      if (failNextRootJson) {
        failNextRootJson = false;
        return makeResponse(null, 200, etag, true);
      }
      return makeResponse(root, 200, etag, false);
    }
    if (method !== 'PUT') return makeResponse(null, 405, null, false);

    const ifMatch = headers['If-Match'];
    if (ifMatch !== undefined && ifMatch !== etag) {
      attempts.push({ status: 412, ifMatch: ifMatch, body: JSON.parse(options.body) });
      return makeResponse({ error: 'conflict' }, 412, null, false);
    }
    root = JSON.parse(options.body);
    seq += 1;
    etag = 'etag-root-' + seq;
    attempts.push({ status: 200, ifMatch: ifMatch, body: clone(root) });
    return makeResponse(null, 200, etag, false);
  }

  fetchImpl.root = function () { return clone(root); };
  fetchImpl.putAttempts = function () { return attempts; };
  fetchImpl.foreignWrite = function (nextRoot) {
    root = clone(nextRoot);
    seq += 1;
    etag = 'etag-root-' + seq;
  };
  fetchImpl.failNextRootGetJson = function () { failNextRootJson = true; };
  fetchImpl.rootGets = function () {
    return calls.filter(function (c) {
      return c.method === 'GET' && !c.url.includes('-backups') && !c.url.includes('-planner');
    }).length;
  };
  return fetchImpl;
}

function snapshotA() {
  return {
    updatedAt: 1000,
    habits: [habit({ id: 'h1', name: 'Фаджр' })],
    diaryV1: { owner: 'diary-A', note: 'было до чужой правки' },
  };
}

function snapshotB() {
  return {
    updatedAt: 2000,
    habits: [habit({ id: 'h1', name: 'Фаджр' }), habit({ id: 'h2', name: 'Чужая привычка' })],
    diaryV1: { owner: 'diary-B', note: 'правка другого устройства' },
  };
}

test('обрыв response.json(): lastCloudEtag и lastCloudSnapshot остаются от прошлого успешного чтения', async () => {
  const server = makeServer(snapshotA());
  const app = loadApp({ fetchImpl: server });

  await app.context.syncFromCloud();
  assert.equal(app.run('lastCloudEtag'), 'etag-root-1');
  assert.deepEqual(app.run('lastCloudSnapshot'), snapshotA());

  server.foreignWrite(snapshotB());
  server.failNextRootGetJson();

  const failed = await app.context.syncFromCloud();
  assert.equal(failed.reachable, false, 'обрыв чтения тела должен считаться неудачным чтением');

  assert.equal(app.run('lastCloudEtag'), 'etag-root-1',
    'новая метка из ответа с оборванным телом не должна становиться lastCloudEtag');
  assert.deepEqual(app.run('lastCloudSnapshot'), snapshotA(),
    'снимок должен остаться от предыдущего успешного чтения');
});

test('после обрыва response.json() syncToCloud не шлёт PUT с новой меткой по старому снимку', async () => {
  const server = makeServer(snapshotA());
  const app = loadApp({ fetchImpl: server });

  await app.context.syncFromCloud();

  server.foreignWrite(snapshotB());
  server.failNextRootGetJson();

  await app.context.syncToCloud();

  const root = server.root();
  assert.equal(root.diaryV1 && root.diaryV1.owner, 'diary-B',
    'diaryV1 чужого снимка затёрт PUT-ом по старому снимку');
  assert.deepEqual(root.habits.map(function (h) { return h.id; }), ['h1', 'h2'],
    'чужая привычка потеряна: PUT ушёл без слияния со свежим снимком');

  const attempts = server.putAttempts();
  assert.ok(attempts.length >= 2 && attempts[0].status === 412 && attempts[attempts.length - 1].status === 200,
    'PUT по старой метке обязан получить 412, затем перечитать и слить снимок: ' +
    JSON.stringify(attempts.map(function (a) { return a.status; })));
  for (const put of attempts) {
    if (put.status === 200 && put.body && put.body.diaryV1) {
      assert.notEqual(put.body.diaryV1.owner, 'diary-A',
        'принятый PUT унёс старый diaryV1');
    }
  }
});
