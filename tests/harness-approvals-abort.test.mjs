// Потерянный ответ на решение approval (AbortError/таймаут PATCH) и защита
// сессии в index.js. Сеть — фейковый fetch; контроллер approvals, адаптер
// firebase.js и createApprovalIo из index.js — НАСТОЯЩИЙ код.
//
// Инвариант: по AbortError на PATCH исход неизвестен — запись могла дойти до
// сервера. UI обязан перечитать ТОТ ЖЕ approvalId (сверка), а не объявлять
// «не записано» и возвращать кнопки.

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { makeFakeTimers } from './helpers/fake-timers.mjs';

const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), '..');
const HARNESS = (name) => 'file://' + join(ROOT, 'js', 'harness', name);

const { createHarnessFirebase } = await import(HARNESS('firebase.js'));
const { createApprovalController } = await import(HARNESS('approvals.js'));
const indexModule = await import(HARNESS('index.js'));

const CONFIG = {
  apiKey: 'test-api-key',
  databaseURL: 'https://telegram-claude-tunnel-default-rtdb.europe-west1.firebasedatabase.app',
  authDomain: 'telegram-claude-tunnel.firebaseapp.com',
  projectId: 'telegram-claude-tunnel',
};

const STORAGE = {
  _map: new Map(),
  getItem(k) { return this._map.has(k) ? this._map.get(k) : null; },
  setItem(k, v) { this._map.set(k, String(v)); },
  removeItem(k) { this._map.delete(k); },
};

function stubResponse({ status = 200, data = null, etag = null } = {}) {
  return {
    ok: status >= 200 && status < 300,
    status,
    json: () => Promise.resolve(data),
    text: () => Promise.resolve(JSON.stringify(data)),
    headers: {
      get(name) {
        return String(name).toLowerCase() === 'etag' ? etag : null;
      },
    },
  };
}

function abortError() {
  const err = new Error('The operation was aborted');
  err.name = 'AbortError';
  return err;
}

function makeFirebase(handler) {
  const calls = [];
  const fetchImpl = async (url, options) => {
    const call = { url: String(url), method: (options && options.method) || 'GET' };
    calls.push(call);
    return handler(call, calls);
  };
  const fb = createHarnessFirebase({
    config: CONFIG, fetchImpl, storage: STORAGE, now: () => 1_000_000,
  });
  return { fb, calls };
}

function approvalItem(overrides = {}) {
  return Object.assign({
    approvalId: 'apr-1',
    commandId: 'cmd-1',
    actionId: 'step-3-rm-cache',
    attemptId: 'att-1',
    deviceId: 'pc-main-01',
    tool: 'fs_delete',
    params: { path: 'D:/work/repo/.cache' },
    digest: 'a'.repeat(64),
    schemaVersion: 1,
    createdAt: 1000,
    expiresAt: 61000,
  }, overrides);
}

function stubElement(extra = {}) {
  return Object.assign({
    textContent: '', hidden: true, disabled: false, open: false,
    showModal() { this.open = true; },
    close() { this.open = false; },
    focus() {}, style: {},
    addEventListener() {}, removeEventListener() {},
    setAttribute() {}, getAttribute() { return null; },
  }, extra);
}

function stubElements() {
  return {
    dialog: stubElement(), title: stubElement(), counter: stubElement(),
    summary: stubElement(), facts: stubElement(), arguments: stubElement(),
    stateLine: stubElement(),
    approveBtn: stubElement({ hidden: false }),
    rejectBtn: stubElement({ hidden: false }),
    collapseBtn: stubElement({ hidden: false }),
  };
}

// Сессия index.js: generation/destroyed меняются из теста.
function makeSession(adapter) {
  const session = { generation: 0, destroyed: false, connection: [] };
  session.io = indexModule.createApprovalIo({
    adapter: () => adapter,
    ownerUid: () => 'uid-owner',
    generation: () => session.generation,
    destroyed: () => session.destroyed,
    setConnection: (value) => session.connection.push(value),
  });
  return session;
}

function realAdapter(fb) {
  return {
    getAccessToken: async () => 'token',
    readApproval: (args) => fb.readApproval(args),
    decideApproval: (args) => fb.decideApproval(args),
    serverNow: () => fb.serverNow(),
  };
}

/* --- normalizeError: AbortError = исход неизвестен --------------------------- */

test('AbortError нормализуется в timeout, а не в network', () => {
  const { fb } = makeFirebase(() => stubResponse());
  const err = fb.normalizeError(abortError());
  assert.equal(err.code, 'timeout');
  assert.match(err.message, /результат неизвестен|исход неизвестен/i,
    'пользователь не должен читать это как «не записано»');
});

test('TypeError «Failed to fetch» остаётся network (запрос не дошёл)', () => {
  const { fb } = makeFirebase(() => stubResponse());
  assert.equal(fb.normalizeError(new TypeError('Failed to fetch')).code, 'network');
});

test('decideApproval: AbortError на PATCH → ошибка с code=timeout, без молчаливого повтора', async () => {
  const { fb, calls } = makeFirebase(() => { throw abortError(); });
  await assert.rejects(
    () => fb.decideApproval({ ownerUid: 'o', approvalId: 'apr-1', decision: 'approved', serverTime: 1 }),
    (err) => { assert.equal(err.code, 'timeout'); return true; },
  );
  assert.equal(calls.length, 1, 'адаптер не повторяет запись сам');
  assert.equal(calls[0].method, 'PATCH');
});

/* --- createApprovalIo (index.js): гвард сессии ------------------------------- */

test('createApprovalIo экспортируется из index.js', () => {
  assert.equal(typeof indexModule.createApprovalIo, 'function');
});

test('decide: сессия сменилась до записи → timeout и PATCH не уходит', async () => {
  const { fb, calls } = makeFirebase(() => stubResponse());
  const adapter = realAdapter(fb);
  const session = makeSession(adapter);
  adapter.getAccessToken = async () => { session.generation += 1; return 'token'; };
  await assert.rejects(
    () => session.io.decide({ approvalId: 'apr-1', decision: 'approved', etag: 'e' }),
    (err) => { assert.equal(err.code, 'timeout'); return true; },
  );
  assert.equal(calls.length, 0, 'запись чужой сессии не отправляется');
});

test('decide: сессия сменилась во время PATCH → timeout (исход неизвестен)', async () => {
  const { fb, calls } = makeFirebase((call) => {
    if (call.method === 'PATCH') session.destroyed = true;
    return stubResponse({ data: {} });
  });
  const session = makeSession(realAdapter(fb));
  await assert.rejects(
    () => session.io.decide({ approvalId: 'apr-1', decision: 'approved', etag: 'e' }),
    (err) => { assert.equal(err.code, 'timeout'); return true; },
  );
  assert.equal(calls.filter((c) => c.method === 'PATCH').length, 1,
    'PATCH ушёл — поэтому исход неизвестен, а не «не записано»');
});

test('decide: без смены сессии возвращает { ok: true }', async () => {
  const { fb } = makeFirebase(() => stubResponse({ data: {} }));
  const session = makeSession(realAdapter(fb));
  assert.deepEqual(
    await session.io.decide({ approvalId: 'apr-1', decision: 'approved', etag: 'e' }),
    { ok: true });
});

test('read: AbortError на GET тоже помечает связь как offline (поведение сохранено)', async () => {
  const { fb } = makeFirebase(() => { throw abortError(); });
  const session = makeSession(realAdapter(fb));
  const result = await session.io.read('apr-1');
  assert.equal(result.ok, false);
  assert.deepEqual(session.connection, ['offline']);
});

/* --- Сквозной сценарий: AbortError на PATCH → сверка чтением ------------------ */

test('AbortError на PATCH: контроллер перечитывает тот же approvalId и показывает итог сервера', async () => {
  let patched = false;
  const { fb, calls } = makeFirebase((call) => {
    if (call.method === 'PATCH') {
      patched = true;                     // запись дошла, ответ потерян
      throw abortError();
    }
    // GET: до PATCH — pending; после — запись с решением (сервер его принял)
    return stubResponse({
      etag: patched ? 'etag-v2' : 'etag-v1',
      data: patched
        ? approvalItem({ decision: 'approved', decidedAt: 5000 })
        : approvalItem(),
    });
  });
  const session = makeSession(realAdapter(fb));
  const timers = makeFakeTimers();
  const elements = stubElements();
  const announced = [];
  const ctrl = createApprovalController({
    elements,
    deps: {
      read: (id) => session.io.read(id),
      decide: (args) => session.io.decide(args),
      serverNow: () => 1000,
      timers: { setTimeout: timers.schedule, clearTimeout: timers.cancel },
      isVisible: () => true,
      announce: (text) => announced.push(text),
    },
  });
  ctrl.applySnapshot([approvalItem()]);

  await ctrl.decide('approved');

  const methods = calls.map((c) => c.method);
  assert.deepEqual(methods, ['GET', 'PATCH', 'GET'],
    'версия → запись → сверка: после потерянного ответа запись перечитана');
  assert.ok(calls.every((c) => /approvals_v2\/uid-owner\/apr-1\.json/.test(c.url)),
    'сверка читает ТОТ ЖЕ approvalId');
  assert.equal(ctrl.viewState(), 'approved',
    'показан итог сервера, а не «не записано» с возвратом кнопок');
  assert.equal(elements.approveBtn.hidden, true);
  assert.ok(announced.includes('Проверяем запись на сервере…'),
    'владельцу сказано, что идёт сверка');
  assert.equal(announced[announced.length - 1], 'Разрешено · ожидает выполнения',
    'последнее сообщение — итог сервера');
  assert.ok(!announced.some((text) => /не записан|ошибк|сбой/i.test(text)),
    'сообщения «не записано»/об ошибке нет');
});

test('AbortError на PATCH и запись НЕ дошла: сверка видит pending, решить можно заново', async () => {
  const { fb, calls } = makeFirebase((call) => {
    if (call.method === 'PATCH') throw abortError();
    return stubResponse({ etag: 'etag-v1', data: approvalItem() });
  });
  const session = makeSession(realAdapter(fb));
  const timers = makeFakeTimers();
  const elements = stubElements();
  const ctrl = createApprovalController({
    elements,
    deps: {
      read: (id) => session.io.read(id),
      decide: (args) => session.io.decide(args),
      serverNow: () => 1000,
      timers: { setTimeout: timers.schedule, clearTimeout: timers.cancel },
      isVisible: () => true,
    },
  });
  ctrl.applySnapshot([approvalItem()]);
  await ctrl.decide('approved');
  assert.deepEqual(calls.map((c) => c.method), ['GET', 'PATCH', 'GET']);
  assert.equal(ctrl.viewState(), 'pending');
  assert.equal(elements.approveBtn.disabled, false);
});
