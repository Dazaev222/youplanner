// CAS без ETag (СТАТУС.md, «Баги» №2). Стратегия B:
//  1. чтение корня не удалось и метки ETag нет — корневой PUT не отправляется;
//  2. чтение удалось, но сервер не отдал ETag — CAS недоступен, PUT безусловный
//     по свежему снимку, причина пишется в диагностику (console.warn);
//  3. метка есть — If-Match как раньше.
// Транспорт — in-memory mock fetch, реальная сеть не используется.

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { loadApp } from './helpers/load-app.mjs';

function response(value, status = 200, etag = null) {
  return {
    ok: status >= 200 && status < 300,
    status,
    headers: { get: (name) => (String(name).toLowerCase() === 'etag' ? etag : null) },
    json: async () => JSON.parse(JSON.stringify(value === undefined ? null : value)),
  };
}

function makeServer({ rootGet, etag = null }) {
  const calls = [];
  async function fetchImpl(url, opts = {}) {
    const target = String(url);
    const method = opts.method || 'GET';
    calls.push({ url: target, method, headers: opts.headers || {}, body: opts.body });
    if (target.includes('-backups') || target.includes('-planner')) return response(null);
    if (method === 'GET') return rootGet(calls.filter((c) => c.method === 'GET').length);
    if (method === 'PUT') return response(null, 200, etag);
    return response(null, 405);
  }
  fetchImpl.rootPuts = () => calls.filter((c) => c.method === 'PUT' &&
    !c.url.includes('-backups') && !c.url.includes('-planner'));
  return fetchImpl;
}

function captureWarnings(fn) {
  const original = console.warn;
  const warnings = [];
  console.warn = (...args) => { warnings.push(args.map(String).join(' ')); };
  return fn(warnings).finally(() => { console.warn = original; });
}

test('чтение корня не удалось и метки нет: корневой PUT не отправляется', async () => {
  const server = makeServer({ rootGet: () => { throw new Error('сеть отвалилась на GET'); } });
  const app = loadApp({ fetchImpl: server });

  await app.context.syncToCloud();

  assert.equal(server.rootPuts().length, 0,
    'PUT ушёл вслепую, без прочитанного снимка и без If-Match');
});

test('провал чтения корня не считается успехом: SYNC_TS не пишется, дожим взведён', async () => {
  const server = makeServer({ rootGet: () => { throw new Error('сеть отвалилась на GET'); } });
  const app = loadApp({ fetchImpl: server });
  const before = app.sandbox.localStorage.getItem('youplanner.sync.ts');

  await app.context.syncToCloud();

  assert.equal(app.sandbox.localStorage.getItem('youplanner.sync.ts'), before,
    'метка успешной синхронизации записана после несостоявшегося PUT');
  assert.ok(app.run('casRetryTimer') !== null, 'фоновый дожим не взведён после провала обмена');
});

test('GET корня вернул 500 и метки нет: PUT не отправляется', async () => {
  const server = makeServer({ rootGet: () => response({ error: 'oops' }, 500) });
  const app = loadApp({ fetchImpl: server });

  await app.context.syncToCloud();

  assert.equal(server.rootPuts().length, 0);
});

test('чтение удалось, но ETag не отдан: PUT безусловный и причина в диагностике', async () => {
  const server = makeServer({ rootGet: () => response({ updatedAt: 1000 }, 200, null) });
  const app = loadApp({ fetchImpl: server });

  await captureWarnings(async (warnings) => {
    const result = await app.context.syncToCloud();

    assert.equal(result.status, 200);
    const puts = server.rootPuts();
    assert.equal(puts.length, 1);
    assert.equal(puts[0].headers['If-Match'], undefined, 'If-Match выдуман без ETag');
    assert.ok(warnings.some((w) => /ETag/.test(w)),
      'CAS недоступен, но в диагностике об этом нет: ' + JSON.stringify(warnings));
  });
});

test('диагностика об отсутствии ETag не повторяется на каждый обмен', async () => {
  const server = makeServer({ rootGet: () => response({ updatedAt: 1000 }, 200, null) });
  const app = loadApp({ fetchImpl: server });

  await captureWarnings(async (warnings) => {
    await app.context.syncToCloud();
    app.run('lastBackupAt = null');
    await app.context.syncToCloud();

    assert.equal(warnings.filter((w) => /ETag/.test(w)).length, 1,
      'предупреждение дублируется: ' + JSON.stringify(warnings));
  });
});

test('метка есть: If-Match уходит как раньше и предупреждения нет', async () => {
  const server = makeServer({ rootGet: () => response({ updatedAt: 1000 }, 200, 'etag-1'), etag: 'etag-2' });
  const app = loadApp({ fetchImpl: server });

  await captureWarnings(async (warnings) => {
    const result = await app.context.syncToCloud();

    assert.equal(result.status, 200);
    assert.equal(server.rootPuts()[0].headers['If-Match'], 'etag-1');
    assert.equal(warnings.some((w) => /ETag/.test(w)), false);
  });
});

test('после провала чтения следующий обмен с удачным GET отправляет PUT', async () => {
  let failFirst = true;
  const server = makeServer({
    rootGet: () => {
      if (failFirst) { failFirst = false; throw new Error('сеть'); }
      return response({ updatedAt: 1000 }, 200, 'etag-7');
    },
  });
  const app = loadApp({ fetchImpl: server });

  await app.context.syncToCloud();
  assert.equal(server.rootPuts().length, 0);
  await app.context.syncToCloud();

  const puts = server.rootPuts();
  assert.equal(puts.length, 1);
  assert.equal(puts[0].headers['If-Match'], 'etag-7');
});
